import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { Hono } from 'hono';
import { LoginSessionManager } from './accounts/login-session.js';
import {
  AccountPool,
  AccountPoolError,
  type CliFailureKind,
  RATE_LIMIT_STDERR_REGEX,
  classifyCliError,
} from './accounts/pool.js';
import { buildProfileEnv, ensureProfileDirectories } from './accounts/profile-env.js';
import { AccountStore, type CliAccount } from './accounts/store.js';
import type { BridgeConfig } from './config/schema.js';
import { createBearerAuthMiddleware } from './core/auth.js';
import {
  chatCompletionRequestSchema,
  extractTextContent,
  findNonTextContentPart,
} from './core/chat-request-schema.js';
import { ConcurrencyLimitError, ConcurrencyLimiter } from './core/concurrency.js';
import { NdjsonStreamParser, estimateHeuristicUsage } from './core/ndjson-parser.js';
import { type CliProcessHandle, runCliProcess } from './core/process-runner.js';
import { type PromptMessage, formatPromptForStdin } from './core/prompt-formatter.js';
import {
  type ParsedToolCall,
  type ToolCallParserOptions,
  ToolCallStreamParser,
  formatToolCallSseDeltas,
  parseToolCallsFromText,
} from './core/tool-call-parser.js';
import {
  type SerializedToolPrompt,
  ToolSerializationError,
  buildToolRepairPrompt,
  serializeToolPrompt,
} from './core/tool-prompt-serializer.js';
import {
  type BridgeLogger,
  type BridgeStreamEvent,
  createBridgeLogger,
  isRecord,
  redactSecrets,
} from './core/types.js';
import { DriverRegistry, DriverRegistryError } from './drivers/registry.js';
import { InstallJobManager } from './installer/job-manager.js';
import { createBridgeAdminRoutes } from './routes/admin.js';

interface NodeServerBindings {
  outgoing?: ServerResponse;
}

export interface BridgeAppOptions {
  config: BridgeConfig;
  registry?: DriverRegistry;
  limiter?: ConcurrencyLimiter;
  accountStore?: AccountStore;
  accountPool?: AccountPool;
  installJobManager?: InstallJobManager;
  loginSessionManager?: LoginSessionManager;
  logger?: BridgeLogger;
  baseEnv?: NodeJS.ProcessEnv;
  startedAtMs?: number;
  activeRequests?: Set<AbortController>;
  tempRootDir?: string;
}

type OutboundToolStreamEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'reasoning_delta'; text: string }
  | { type: 'tool_call'; toolCall: ParsedToolCall };

const REQUIRED_REASONING_BUFFER_MAX_BYTES = 16384;
const AUTO_PREAMBLE_BUFFER_MAX_BYTES = 1024;
const HELD_AUTO_SUPPRESSED_MAX_BYTES = 65536;
const HELD_AUTO_SUPPRESSED_MAX_EVENTS = 200;

function openAIError(message: string, type: string, code: string, param: string | null = null) {
  return {
    error: {
      message,
      type,
      param,
      code,
    },
  };
}

function toolsNotSupportedResponse(param: string): Response {
  const message =
    param === 'messages'
      ? 'CLI Bridge tool calling is disabled for this driver and does not accept tool messages or tool_calls history.'
      : 'CLI Bridge tool calling is disabled (or legacy functions are not supported) for this driver.';
  return new Response(
    JSON.stringify(openAIError(message, 'invalid_request_error', 'tools_not_supported', param)),
    {
      status: 400,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    },
  );
}

function checkLegacyFunctionsRejection(rawBody: Record<string, unknown>): Response | null {
  if (Array.isArray(rawBody.functions) && rawBody.functions.length > 0) {
    return toolsNotSupportedResponse('functions');
  }
  if (Array.isArray(rawBody.messages)) {
    for (const msg of rawBody.messages) {
      if (!isRecord(msg)) {
        continue;
      }
      const role = typeof msg.role === 'string' ? msg.role : '';
      const hasFunctionCall = msg.function_call !== undefined && msg.function_call !== null;
      if (role === 'function' || hasFunctionCall) {
        return toolsNotSupportedResponse('messages');
      }
    }
  }
  return null;
}

function detectToolsFeatureParam(
  rawBody: Record<string, unknown>,
): 'tools' | 'tool_choice' | 'messages' | null {
  if (Array.isArray(rawBody.tools) && rawBody.tools.length > 0) {
    return 'tools';
  }
  if (rawBody.tool_choice !== undefined) {
    return 'tool_choice';
  }
  if (Array.isArray(rawBody.messages)) {
    for (const msg of rawBody.messages) {
      if (!isRecord(msg)) {
        continue;
      }
      const role = typeof msg.role === 'string' ? msg.role : '';
      const hasToolCalls = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
      if (role === 'tool' || hasToolCalls) {
        return 'messages';
      }
    }
  }
  return null;
}

function checkMultimodalRejection(rawBody: Record<string, unknown>): Response | null {
  const nonText = findNonTextContentPart(rawBody.messages);
  if (!nonText) {
    return null;
  }
  return new Response(
    JSON.stringify(
      openAIError(
        `CLI Bridge only supports text message parts and does not support content type "${nonText.partType}".`,
        'invalid_request_error',
        'multimodal_not_supported',
        'messages',
      ),
    ),
    {
      status: 400,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    },
  );
}

function combineErrorText(streamError: string | undefined, stderr: string): string {
  const a = streamError?.trim() ?? '';
  const b = stderr.trim();
  if (a && b && a !== b) {
    return `${a}\n${b}`;
  }
  return a || b;
}

function classifyProcessFailure(
  stderr: string,
  exitCode: number | null,
  abortReason: 'client' | 'timeout' | null,
  driverId: string,
  apiKey: string | undefined,
): { status: 429 | 502 | 504; type: string; code: string; message: string; retryAfter?: string } {
  const safeStderr = redactSecrets(stderr.trim(), apiKey ? [apiKey] : []);
  if (abortReason === 'timeout') {
    return {
      status: 504,
      type: 'api_error',
      code: 'cli_timeout',
      message: `CLI driver "${driverId}" timed out.`,
    };
  }

  if (RATE_LIMIT_STDERR_REGEX.test(safeStderr)) {
    return {
      status: 429,
      type: 'rate_limit_error',
      code: 'rate_limit_exceeded',
      message: safeStderr
        ? `CLI driver "${driverId}" rate limited: ${safeStderr.slice(0, 300)}`
        : `CLI driver "${driverId}" reported a rate limit or quota error.`,
      retryAfter: '30',
    };
  }

  return {
    status: 502,
    type: 'api_error',
    code: 'cli_execution_failed',
    message: safeStderr
      ? `CLI driver "${driverId}" exited with code ${exitCode ?? 'unknown'}: ${safeStderr.slice(0, 300)}`
      : `CLI driver "${driverId}" exited with code ${exitCode ?? 'unknown'}.`,
  };
}

function formatSseData(payload: unknown): Uint8Array {
  return new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`);
}

const SSE_DONE_BYTES = new TextEncoder().encode('data: [DONE]\n\n');

function wireRequestAbort(
  reqSignal: AbortSignal,
  outgoing: ServerResponse | undefined,
  activeRequests: Set<AbortController>,
): { controller: AbortController; cleanup: () => void } {
  const controller = new AbortController();
  activeRequests.add(controller);

  const onReqAbort = (): void => {
    controller.abort(reqSignal.reason);
  };

  if (reqSignal.aborted) {
    controller.abort(reqSignal.reason);
  } else {
    reqSignal.addEventListener('abort', onReqAbort, { once: true });
  }

  const onOutgoingClose = (): void => {
    if (outgoing && !outgoing.writableEnded) {
      controller.abort();
    }
  };

  if (outgoing) {
    outgoing.once('close', onOutgoingClose);
  }

  return {
    controller,
    cleanup: () => {
      activeRequests.delete(controller);
      reqSignal.removeEventListener('abort', onReqAbort);
      if (outgoing) {
        outgoing.removeListener('close', onOutgoingClose);
      }
    },
  };
}

export function createBridgeApp(options: BridgeAppOptions): Hono<{ Bindings: NodeServerBindings }> {
  const { config } = options;
  const startedAtMs = options.startedAtMs ?? Date.now();
  const baseEnv = options.baseEnv ?? process.env;
  const apiKey = config.server.apiKey;
  const logger =
    options.logger ?? createBridgeLogger(config.server.logLevel, apiKey ? [apiKey] : []);
  const registry =
    options.registry ??
    new DriverRegistry({
      config,
      baseEnv,
    });
  const limiter =
    options.limiter ??
    new ConcurrencyLimiter({
      maxConcurrency: config.server.maxConcurrency,
      maxQueueSize: config.server.maxQueueSize,
      queueTimeoutMs: config.server.queueTimeoutMs,
    });
  const activeRequests = options.activeRequests ?? new Set<AbortController>();
  const accountStore =
    options.accountStore ??
    new AccountStore({
      profilesDir: config.server.profilesDir,
    });
  const accountPool =
    options.accountPool ??
    new AccountPool({
      store: accountStore,
    });
  const installJobManager =
    options.installJobManager ??
    new InstallJobManager({
      registry,
      toolsDir: config.server.toolsDir,
      baseEnv,
      logger,
      extraSecrets: apiKey ? [apiKey] : [],
    });
  const loginSessionManager =
    options.loginSessionManager ??
    new LoginSessionManager({
      registry,
      store: accountStore,
      baseEnv,
      logger,
      extraSecrets: apiKey ? [apiKey] : [],
      tempRootDir: options.tempRootDir,
    });

  const app = new Hono<{ Bindings: NodeServerBindings }>();

  app.get('/healthz', async (c) => {
    const refreshParam = c.req.query('refresh');
    if (refreshParam === '1' || refreshParam === 'true') {
      await registry.refreshIfAllowed();
    }
    const uptimeSec = Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000));
    return c.json(
      {
        status: 'ok',
        uptimeSec,
        concurrency: limiter.getStats(),
        drivers: registry.getAvailabilitySnapshot(),
      },
      200,
    );
  });

  app.use('/admin/*', createBearerAuthMiddleware(apiKey));
  app.route(
    '/admin',
    createBridgeAdminRoutes({
      registry,
      jobManager: installJobManager,
      accountStore,
      loginManager: loginSessionManager,
    }),
  );

  app.use('/v1/*', createBearerAuthMiddleware(apiKey));

  app.get('/v1/models', async (c) => {
    const data = await registry.listModels();
    return c.json({ object: 'list', data }, 200);
  });

  app.post('/v1/chat/completions', async (c) => {
    const requestStartedAtMs = Date.now();
    let rawJson: unknown;
    try {
      rawJson = await c.req.json();
    } catch {
      return c.json(
        openAIError('Invalid JSON request body.', 'invalid_request_error', 'invalid_json'),
        400,
      );
    }

    if (!isRecord(rawJson)) {
      return c.json(
        openAIError('Request body must be a JSON object.', 'invalid_request_error', 'invalid_body'),
        400,
      );
    }

    const legacyFunctionsRejection = checkLegacyFunctionsRejection(rawJson);
    if (legacyFunctionsRejection) {
      return legacyFunctionsRejection;
    }

    const multimodalRejection = checkMultimodalRejection(rawJson);
    if (multimodalRejection) {
      return multimodalRejection;
    }

    const toolsFeatureParam = detectToolsFeatureParam(rawJson);
    if (toolsFeatureParam !== null && !config.toolCalling.enabled) {
      return toolsNotSupportedResponse(toolsFeatureParam);
    }

    const parsedBody = chatCompletionRequestSchema.safeParse(rawJson);
    if (!parsedBody.success) {
      const issue = parsedBody.error.issues[0];
      const param = issue?.path.join('.') || null;
      return c.json(
        openAIError(
          issue ? `${param ?? 'body'}: ${issue.message}` : 'Invalid chat completions request.',
          'invalid_request_error',
          'invalid_request_body',
          param,
        ),
        400,
      );
    }

    let target: ReturnType<DriverRegistry['parseModelTarget']>;
    try {
      target = registry.parseModelTarget(parsedBody.data.model);
    } catch (error) {
      if (error instanceof DriverRegistryError) {
        return c.json(
          openAIError(error.message, error.type, error.code, error.param),
          error.status,
        );
      }
      throw error;
    }

    if (toolsFeatureParam !== null && !config.toolCalling.perDriver[target.driverId]) {
      return toolsNotSupportedResponse(toolsFeatureParam);
    }

    let selection: ReturnType<AccountPool['selectCandidates']>;
    try {
      selection = accountPool.selectCandidates(target.driverId, target.accountLabel);
    } catch (error) {
      if (error instanceof AccountPoolError) {
        if (error.retryAfterSec !== undefined) {
          c.header('Retry-After', String(error.retryAfterSec));
        }
        return c.json(openAIError(error.message, error.type, error.code, 'model'), error.status);
      }
      throw error;
    }

    const candidates: Array<CliAccount | null> =
      selection.mode === 'system-default' ? [null] : selection.accounts;

    let prompt: string;
    let promptChars: number;
    let serializedTools: SerializedToolPrompt | null = null;
    const parallelToolCalls = parsedBody.data.parallel_tool_calls ?? true;

    if (toolsFeatureParam !== null) {
      try {
        serializedTools = serializeToolPrompt({
          messages: parsedBody.data.messages,
          tools: parsedBody.data.tools,
          toolChoice: parsedBody.data.tool_choice,
          parallelToolCalls,
          tagName: config.toolCalling.tagName,
          maxToolSchemaBytes: config.toolCalling.maxToolSchemaBytes,
          hardMaxToolSchemaBytes: config.toolCalling.hardMaxToolSchemaBytes,
          maxToolDescriptionChars: config.toolCalling.maxToolDescriptionChars,
        });
      } catch (error) {
        if (error instanceof ToolSerializationError) {
          return c.json(
            openAIError(error.message, error.type, error.code, error.param),
            error.status,
          );
        }
        throw error;
      }
      prompt = serializedTools.prompt;
      promptChars = serializedTools.promptChars;
    } else {
      const promptMessages: PromptMessage[] = parsedBody.data.messages.map((msg) => ({
        role: msg.role === 'tool' ? 'user' : msg.role,
        content: extractTextContent(msg.content),
      }));
      const formatted = formatPromptForStdin(promptMessages);
      prompt = formatted.prompt;
      promptChars = formatted.promptChars;
    }

    const toolCallingActive = serializedTools?.toolCallingActive === true;
    const effectiveToolChoice = serializedTools?.effectiveToolChoice ?? 'none';
    const allowedToolNames = serializedTools?.allowedToolNames ?? [];
    const forcedToolName = serializedTools?.forcedToolName;
    const toolsCount = serializedTools?.toolsCount ?? 0;

    const toolParserOptions: ToolCallParserOptions = {
      tagName: config.toolCalling.tagName,
      allowedToolNames,
      forcedToolName,
      toolChoice: effectiveToolChoice,
      parallelToolCalls,
      maxSingleToolCallBytes: config.toolCalling.maxSingleToolCallBytes,
    };

    const requestId = randomUUID();
    const completionId = `chatcmpl-cli-${requestId}`;
    const created = Math.floor(Date.now() / 1000);
    const includeUsage = parsedBody.data.stream_options?.include_usage === true;

    const outgoing = c.env?.outgoing;
    const abortHandle = wireRequestAbort(c.req.raw.signal, outgoing, activeRequests);

    let releaseSlot: (() => void) | undefined;
    try {
      releaseSlot = await limiter.acquire(abortHandle.controller.signal);
    } catch (error) {
      abortHandle.cleanup();
      if (error instanceof ConcurrencyLimitError) {
        c.header('Retry-After', '5');
        return c.json(openAIError(error.message, error.type, error.code), 429);
      }
      if (abortHandle.controller.signal.aborted) {
        return new Response(null, { status: 499 });
      }
      throw error;
    }

    let cleanedUp = false;
    let activeIncremented = false;
    const decrementActiveIfNeeded = (): void => {
      if (activeIncremented) {
        activeIncremented = false;
        registry.decrementActive(target.driverId);
      }
    };
    const cleanupResources = (): void => {
      if (cleanedUp) {
        return;
      }
      cleanedUp = true;
      decrementActiveIfNeeded();
      releaseSlot?.();
      abortHandle.cleanup();
    };

    const setBridgeHeaders = (account: CliAccount | null, rotations: number): void => {
      c.header('X-Cli-Bridge-Driver', target.driverId);
      c.header('X-Cli-Bridge-Account', account ? account.label : 'system-default');
      c.header('X-Cli-Bridge-Rotations', String(rotations));
    };

    const logNativeToolSuppressed = (account: CliAccount | null, eventKind: string): void => {
      logger.warn('native_tool_attempt_suppressed', {
        requestId,
        driver: target.driverId,
        accountLabel: account?.label ?? 'system-default',
        eventKind,
      });
    };

    const spawnDriverRun = async (
      account: CliAccount | null,
      promptText: string,
    ): Promise<{ proc: CliProcessHandle; ndjsonParser: NdjsonStreamParser }> => {
      const profileEnv = account ? buildProfileEnv(target.driverId, account.profileDir) : undefined;
      const driverRunOptions = {
        model: target.upstreamModel,
        timeoutMs: target.driverConfig.timeoutMs,
        requestId,
        signal: abortHandle.controller.signal,
        config: target.driverConfig,
        prompt: promptText,
        envOverrides: profileEnv,
      };
      const args = target.driver.buildArgs(driverRunOptions);
      const driverEnv = target.driver.buildEnv?.(driverRunOptions);
      const tempFiles = target.driver.buildTempFiles?.(driverRunOptions);
      const envOverrides =
        driverEnv || profileEnv ? { ...(driverEnv ?? {}), ...(profileEnv ?? {}) } : undefined;

      registry.incrementActive(target.driverId);
      activeIncremented = true;

      try {
        const proc = await runCliProcess({
          binaryPath: target.binaryPath,
          args,
          prompt: promptText,
          requestId,
          timeoutMs: target.driverConfig.timeoutMs,
          signal: abortHandle.controller.signal,
          envOverrides,
          baseEnv,
          extraSecrets: apiKey ? [apiKey] : [],
          tempRootDir: options.tempRootDir,
          tempFiles,
        });
        const ndjsonParser = new NdjsonStreamParser(target.driver, target.driverConfig.outputMode);
        return { proc, ndjsonParser };
      } catch (error) {
        decrementActiveIfNeeded();
        throw error;
      }
    };

    const collectNonStreamRun = async (account: CliAccount | null, promptText: string) => {
      const { proc, ndjsonParser } = await spawnDriverRun(account, promptText);
      const textParts: string[] = [];
      const reasoningParts: string[] = [];
      let streamError: string | undefined;

      for await (const chunk of proc.stdout) {
        for (const event of ndjsonParser.push(chunk)) {
          if (event.type === 'text_delta') {
            textParts.push(event.text);
          } else if (event.type === 'reasoning_delta') {
            reasoningParts.push(event.text);
          } else if (event.type === 'native_tool_suppressed') {
            logNativeToolSuppressed(account, event.eventKind);
          } else if (event.type === 'error') {
            streamError = event.message;
          }
        }
      }
      for (const event of ndjsonParser.flush()) {
        if (event.type === 'text_delta') {
          textParts.push(event.text);
        } else if (event.type === 'reasoning_delta') {
          reasoningParts.push(event.text);
        } else if (event.type === 'native_tool_suppressed') {
          logNativeToolSuppressed(account, event.eventKind);
        } else if (event.type === 'error') {
          streamError = event.message;
        }
      }

      const result = await proc.done;
      decrementActiveIfNeeded();
      return {
        rawOutput: textParts.join(''),
        reasoningText: reasoningParts.join(''),
        streamError,
        result,
        state: ndjsonParser.getState(),
      };
    };

    const drainToolStreamUntilFirstByte = async (
      account: CliAccount | null,
      proc: CliProcessHandle,
      ndjsonParser: NdjsonStreamParser,
      toolParser: ToolCallStreamParser,
      holdAutoPreamble: boolean,
    ) => {
      const stdoutIterator = proc.stdout[Symbol.asyncIterator]();
      const outboundQueue: OutboundToolStreamEvent[] = [];
      const heldAutoEvents: OutboundToolStreamEvent[] = [];
      let holdingAutoPreamble = holdAutoPreamble;
      let heldAutoBytes = 0;
      let bufferedReasoning = '';
      let bufferedReasoningBytes = 0;
      let rawText = '';
      let preFirstByteError: string | undefined;
      let stdoutExhausted = false;

      const flushHeldAutoToOutbound = (): void => {
        holdingAutoPreamble = false;
        if (heldAutoEvents.length > 0) {
          outboundQueue.push(...heldAutoEvents);
          heldAutoEvents.length = 0;
          heldAutoBytes = 0;
        }
      };

      const pushOutboundOrHold = (event: OutboundToolStreamEvent): void => {
        if (event.type === 'tool_call') {
          flushHeldAutoToOutbound();
          outboundQueue.push(event);
          return;
        }
        if (holdingAutoPreamble) {
          const nextBytes = heldAutoBytes + Buffer.byteLength(event.text, 'utf8');
          const nextEvents = heldAutoEvents.length + 1;
          const maxBytes = ndjsonParser.getState().nativeToolAttemptSuppressed
            ? HELD_AUTO_SUPPRESSED_MAX_BYTES
            : AUTO_PREAMBLE_BUFFER_MAX_BYTES;
          if (nextBytes <= maxBytes && nextEvents <= HELD_AUTO_SUPPRESSED_MAX_EVENTS) {
            heldAutoEvents.push(event);
            heldAutoBytes = nextBytes;
            return;
          }
          flushHeldAutoToOutbound();
        }
        outboundQueue.push(event);
      };

      const flushBufferedReasoningToOutbound = (): void => {
        if (bufferedReasoning.length > 0) {
          pushOutboundOrHold({ type: 'reasoning_delta', text: bufferedReasoning });
          bufferedReasoning = '';
          bufferedReasoningBytes = 0;
        }
      };

      const handleNdjsonEvent = (event: BridgeStreamEvent): void => {
        if (event.type === 'error') {
          preFirstByteError = event.message;
          if (heldAutoEvents.length > 0 && !ndjsonParser.getState().nativeToolAttemptSuppressed) {
            flushHeldAutoToOutbound();
          }
          return;
        }
        if (event.type === 'native_tool_suppressed') {
          logNativeToolSuppressed(account, event.eventKind);
          return;
        }
        if (event.type === 'reasoning_delta') {
          if (toolParser.isBufferingForRequired()) {
            const nextBytes = bufferedReasoningBytes + Buffer.byteLength(event.text, 'utf8');
            if (nextBytes <= REQUIRED_REASONING_BUFFER_MAX_BYTES) {
              bufferedReasoning += event.text;
              bufferedReasoningBytes = nextBytes;
            } else {
              flushBufferedReasoningToOutbound();
              pushOutboundOrHold({ type: 'reasoning_delta', text: event.text });
            }
          } else {
            pushOutboundOrHold({ type: 'reasoning_delta', text: event.text });
          }
          return;
        }
        if (event.type === 'text_delta') {
          rawText += event.text;
          for (const tpEvent of toolParser.push(event.text)) {
            if (tpEvent.type === 'text_delta') {
              flushBufferedReasoningToOutbound();
              pushOutboundOrHold({ type: 'text_delta', text: tpEvent.text });
            } else if (tpEvent.type === 'tool_call') {
              flushBufferedReasoningToOutbound();
              pushOutboundOrHold({ type: 'tool_call', toolCall: tpEvent.toolCall });
            }
          }
        }
      };

      while (outboundQueue.length === 0 && !preFirstByteError && !stdoutExhausted) {
        const next = await stdoutIterator.next();
        if (next.done) {
          stdoutExhausted = true;
          for (const event of ndjsonParser.flush()) {
            handleNdjsonEvent(event);
            if (preFirstByteError) {
              break;
            }
          }
          if (!preFirstByteError) {
            for (const tpEvent of toolParser.flush()) {
              if (tpEvent.type === 'text_delta') {
                flushBufferedReasoningToOutbound();
                pushOutboundOrHold({ type: 'text_delta', text: tpEvent.text });
              } else if (tpEvent.type === 'tool_call') {
                flushBufferedReasoningToOutbound();
                pushOutboundOrHold({ type: 'tool_call', toolCall: tpEvent.toolCall });
              }
            }
            const nativeSuppressedWithoutCall =
              ndjsonParser.getState().nativeToolAttemptSuppressed &&
              toolParser.getToolCalls().length === 0;
            if (!nativeSuppressedWithoutCall) {
              flushHeldAutoToOutbound();
            }
          }
          break;
        }
        for (const event of ndjsonParser.push(next.value)) {
          handleNdjsonEvent(event);
          if (preFirstByteError) {
            break;
          }
        }
      }

      return {
        stdoutIterator,
        outboundQueue,
        rawText,
        preFirstByteError,
        stdoutExhausted,
      };
    };

    let rotations = 0;
    let sawRateLimit = false;
    let lastFailure: {
      status: 429 | 502 | 503 | 504;
      type: string;
      code: string;
      message: string;
      retryAfter?: string;
    } | null = null;

    try {
      for (let attemptIdx = 0; attemptIdx < candidates.length; attemptIdx += 1) {
        if (abortHandle.controller.signal.aborted) {
          cleanupResources();
          return new Response(null, { status: 499 });
        }

        const account = candidates[attemptIdx] ?? null;
        if (account) {
          ensureProfileDirectories(target.driverId, account.profileDir);
        }

        if (!parsedBody.data.stream) {
          const run1 = await collectNonStreamRun(account, prompt);

          if (run1.result.abortReason === 'client') {
            cleanupResources();
            return new Response(null, { status: 499 });
          }

          if (
            run1.result.abortReason === 'timeout' ||
            run1.result.exitCode !== 0 ||
            run1.streamError
          ) {
            const rawErrText = combineErrorText(run1.streamError, run1.result.stderr);
            const kind: CliFailureKind = classifyCliError(
              rawErrText,
              run1.result.exitCode,
              run1.result.abortReason,
            );
            const failure = classifyProcessFailure(
              rawErrText,
              run1.result.exitCode,
              run1.result.abortReason,
              target.driverId,
              apiKey,
            );
            lastFailure =
              selection.mode === 'pinned' && kind === 'auth_expired'
                ? {
                    status: 503,
                    type: 'api_error',
                    code: 'account_auth_expired',
                    message: failure.message,
                  }
                : failure;

            if (kind === 'rate_limit') {
              sawRateLimit = true;
              if (account) {
                accountPool.recordRateLimit(account.id);
              }
            } else if (kind === 'auth_expired' && account) {
              accountPool.recordAuthExpired(account.id);
            }

            logger.warn('cli_request_failed', {
              requestId,
              driver: target.driverId,
              accountLabel: account?.label ?? 'system-default',
              kind,
              status: lastFailure.status,
              exitCode: run1.result.exitCode,
              abortReason: run1.result.abortReason,
              latencyMs: Date.now() - requestStartedAtMs,
            });

            if (
              selection.mode === 'pool' &&
              (kind === 'rate_limit' || kind === 'auth_expired') &&
              attemptIdx < candidates.length - 1
            ) {
              rotations += 1;
              continue;
            }
            break;
          }

          if (!toolCallingActive) {
            if (account) {
              accountPool.recordSuccess(account.id);
            }
            cleanupResources();

            const hasReportedUsage = run1.state.inputTokens > 0 || run1.state.outputTokens > 0;
            const usage = hasReportedUsage
              ? { promptTokens: run1.state.inputTokens, completionTokens: run1.state.outputTokens }
              : estimateHeuristicUsage(
                  promptChars,
                  run1.rawOutput.length + run1.reasoningText.length,
                );

            const message: Record<string, unknown> = {
              role: 'assistant',
              content: run1.rawOutput,
            };
            if (run1.reasoningText.length > 0) {
              message.reasoning_content = run1.reasoningText;
            }

            setBridgeHeaders(account, rotations);
            logger.info('cli_request_completed', {
              requestId,
              driver: target.driverId,
              accountLabel: account?.label ?? 'system-default',
              rotations,
              model: target.responseModel,
              stream: false,
              promptTokens: usage.promptTokens,
              completionTokens: usage.completionTokens,
              toolsCount,
              latencyMs: Date.now() - requestStartedAtMs,
            });

            return c.json(
              {
                id: completionId,
                object: 'chat.completion',
                created,
                model: target.responseModel,
                choices: [
                  {
                    index: 0,
                    message,
                    finish_reason: 'stop',
                  },
                ],
                usage: {
                  prompt_tokens: usage.promptTokens,
                  completion_tokens: usage.completionTokens,
                  total_tokens: usage.promptTokens + usage.completionTokens,
                },
              },
              200,
            );
          }

          // Tool-calling active non-stream path with optional 1-turn repair
          let finalParsed = parseToolCallsFromText(run1.rawOutput, toolParserOptions);
          let finalRawOutput = run1.rawOutput;
          let finalReasoningText = run1.reasoningText;
          let repairAttempted = false;
          let totalPromptTokens = run1.state.inputTokens;
          let totalCompletionTokens = run1.state.outputTokens;
          let totalPromptChars = promptChars;
          let totalOutputChars = run1.rawOutput.length + run1.reasoningText.length;

          const nativeToolSuppressedWithoutCall =
            finalParsed.toolCalls.length === 0 && run1.state.nativeToolAttemptSuppressed;
          const needsRepair =
            finalParsed.toolCalls.length === 0 &&
            (effectiveToolChoice === 'required' ||
              effectiveToolChoice === 'forced' ||
              finalParsed.parseErrors.length > 0 ||
              nativeToolSuppressedWithoutCall);

          if (needsRepair && config.toolCalling.maxRepairAttempts >= 1) {
            if (abortHandle.controller.signal.aborted) {
              cleanupResources();
              return new Response(null, { status: 499 });
            }
            repairAttempted = true;
            const repairPrompt = buildToolRepairPrompt({
              originalPrompt: prompt,
              previousOutput: run1.rawOutput,
              errors: finalParsed.parseErrors,
              allowedToolNames,
              forcedToolName,
              effectiveToolChoice: effectiveToolChoice === 'none' ? 'auto' : effectiveToolChoice,
              parallelToolCalls,
              tagName: config.toolCalling.tagName,
              nativeToolSuppressedKinds: nativeToolSuppressedWithoutCall
                ? run1.state.suppressedNativeToolKinds
                : undefined,
            });
            totalPromptChars += repairPrompt.promptChars;

            const repairRun = await collectNonStreamRun(account, repairPrompt.prompt);

            if (repairRun.result.abortReason === 'client') {
              cleanupResources();
              return new Response(null, { status: 499 });
            }

            if (
              repairRun.result.abortReason === 'timeout' ||
              repairRun.result.exitCode !== 0 ||
              repairRun.streamError
            ) {
              const rawErrText = combineErrorText(repairRun.streamError, repairRun.result.stderr);
              const kind: CliFailureKind = classifyCliError(
                rawErrText,
                repairRun.result.exitCode,
                repairRun.result.abortReason,
              );
              const failure = classifyProcessFailure(
                rawErrText,
                repairRun.result.exitCode,
                repairRun.result.abortReason,
                target.driverId,
                apiKey,
              );
              if (kind === 'rate_limit' && account) {
                accountPool.recordRateLimit(account.id);
              } else if (kind === 'auth_expired' && account) {
                accountPool.recordAuthExpired(account.id);
              }
              const repairFailure =
                selection.mode === 'pinned' && kind === 'auth_expired'
                  ? {
                      status: 503 as const,
                      type: 'api_error',
                      code: 'account_auth_expired',
                      message: failure.message,
                    }
                  : failure;
              logger.warn('cli_repair_failed', {
                requestId,
                driver: target.driverId,
                accountLabel: account?.label ?? 'system-default',
                kind,
                status: repairFailure.status,
                exitCode: repairRun.result.exitCode,
                abortReason: repairRun.result.abortReason,
                repairAttempted: true,
                latencyMs: Date.now() - requestStartedAtMs,
              });
              cleanupResources();
              setBridgeHeaders(account, rotations);
              if ('retryAfter' in repairFailure && repairFailure.retryAfter) {
                c.header('Retry-After', repairFailure.retryAfter);
              }
              return c.json(
                openAIError(repairFailure.message, repairFailure.type, repairFailure.code),
                repairFailure.status,
              );
            }

            totalPromptTokens += repairRun.state.inputTokens;
            totalCompletionTokens += repairRun.state.outputTokens;
            totalOutputChars += repairRun.rawOutput.length + repairRun.reasoningText.length;
            finalRawOutput = repairRun.rawOutput;
            finalReasoningText = repairRun.reasoningText;
            finalParsed = parseToolCallsFromText(repairRun.rawOutput, toolParserOptions);
          }

          if (finalParsed.toolCalls.length === 0) {
            if (effectiveToolChoice === 'required' || effectiveToolChoice === 'forced') {
              logger.warn('tool_call_parse_failed', {
                requestId,
                driver: target.driverId,
                accountLabel: account?.label ?? 'system-default',
                toolsCount,
                parsedToolCallsCount: 0,
                toolChoice: effectiveToolChoice,
                errorCodes: finalParsed.parseErrors.map((err) => err.code),
                repairAttempted,
                latencyMs: Date.now() - requestStartedAtMs,
              });
              cleanupResources();
              setBridgeHeaders(account, rotations);
              return c.json(
                openAIError(
                  finalParsed.parseErrors[0]?.message ??
                    'CLI model did not emit a valid tool call while tool_choice required one.',
                  'api_error',
                  'tool_choice_not_satisfied',
                ),
                502,
              );
            }

            if (finalParsed.parseErrors.length > 0) {
              logger.warn('tool_call_parse_failed', {
                requestId,
                driver: target.driverId,
                accountLabel: account?.label ?? 'system-default',
                toolsCount,
                parsedToolCallsCount: 0,
                toolChoice: effectiveToolChoice,
                errorCodes: finalParsed.parseErrors.map((err) => err.code),
                repairAttempted,
                latencyMs: Date.now() - requestStartedAtMs,
              });
            }

            if (account) {
              accountPool.recordSuccess(account.id);
            }
            cleanupResources();

            // Safe auto-mode fallback: never swallow the message when 0 valid tool calls & 0 parsed text.
            const fallbackContent =
              finalParsed.text.length > 0
                ? finalParsed.text
                : finalRawOutput.length > 0
                  ? finalRawOutput
                  : run1.rawOutput;

            const hasReportedUsage = totalPromptTokens > 0 || totalCompletionTokens > 0;
            const usage = hasReportedUsage
              ? { promptTokens: totalPromptTokens, completionTokens: totalCompletionTokens }
              : estimateHeuristicUsage(totalPromptChars, totalOutputChars);

            const message: Record<string, unknown> = {
              role: 'assistant',
              content: fallbackContent,
            };
            if (finalReasoningText.length > 0) {
              message.reasoning_content = finalReasoningText;
            }

            setBridgeHeaders(account, rotations);
            logger.info('cli_request_completed', {
              requestId,
              driver: target.driverId,
              accountLabel: account?.label ?? 'system-default',
              rotations,
              model: target.responseModel,
              stream: false,
              promptTokens: usage.promptTokens,
              completionTokens: usage.completionTokens,
              toolsCount,
              parsedToolCallsCount: 0,
              toolNames: [],
              repairAttempted,
              latencyMs: Date.now() - requestStartedAtMs,
            });

            return c.json(
              {
                id: completionId,
                object: 'chat.completion',
                created,
                model: target.responseModel,
                choices: [
                  {
                    index: 0,
                    message,
                    finish_reason: 'stop',
                  },
                ],
                usage: {
                  prompt_tokens: usage.promptTokens,
                  completion_tokens: usage.completionTokens,
                  total_tokens: usage.promptTokens + usage.completionTokens,
                },
              },
              200,
            );
          }

          if (finalParsed.parseErrors.length > 0) {
            logger.warn('tool_call_parse_failed', {
              requestId,
              driver: target.driverId,
              accountLabel: account?.label ?? 'system-default',
              toolsCount,
              parsedToolCallsCount: finalParsed.toolCalls.length,
              toolChoice: effectiveToolChoice,
              errorCodes: finalParsed.parseErrors.map((err) => err.code),
              repairAttempted,
              latencyMs: Date.now() - requestStartedAtMs,
            });
          }

          if (account) {
            accountPool.recordSuccess(account.id);
          }
          cleanupResources();

          const hasReportedUsage = totalPromptTokens > 0 || totalCompletionTokens > 0;
          const usage = hasReportedUsage
            ? { promptTokens: totalPromptTokens, completionTokens: totalCompletionTokens }
            : estimateHeuristicUsage(totalPromptChars, totalOutputChars);

          const toolNames = finalParsed.toolCalls.map((tc) => tc.function.name);
          const message: Record<string, unknown> = {
            role: 'assistant',
            content: finalParsed.text.trim().length > 0 ? finalParsed.text : null,
            tool_calls: finalParsed.toolCalls.map((tc) => ({
              id: tc.id,
              type: 'function',
              function: {
                name: tc.function.name,
                arguments: tc.function.arguments,
              },
            })),
          };
          if (finalReasoningText.length > 0) {
            message.reasoning_content = finalReasoningText;
          }

          setBridgeHeaders(account, rotations);
          logger.info('cli_request_completed', {
            requestId,
            driver: target.driverId,
            accountLabel: account?.label ?? 'system-default',
            rotations,
            model: target.responseModel,
            stream: false,
            promptTokens: usage.promptTokens,
            completionTokens: usage.completionTokens,
            toolsCount,
            parsedToolCallsCount: finalParsed.toolCalls.length,
            toolNames,
            repairAttempted,
            latencyMs: Date.now() - requestStartedAtMs,
          });

          return c.json(
            {
              id: completionId,
              object: 'chat.completion',
              created,
              model: target.responseModel,
              choices: [
                {
                  index: 0,
                  message,
                  finish_reason: 'tool_calls',
                },
              ],
              usage: {
                prompt_tokens: usage.promptTokens,
                completion_tokens: usage.completionTokens,
                total_tokens: usage.promptTokens + usage.completionTokens,
              },
            },
            200,
          );
        }

        // Streaming mode: plain text / tool_choice="none" path
        if (!toolCallingActive) {
          const { proc, ndjsonParser } = await spawnDriverRun(account, prompt);
          const stdoutIterator = proc.stdout[Symbol.asyncIterator]();
          const pendingEvents: BridgeStreamEvent[] = [];
          let stdoutExhausted = false;
          let firstEvent: BridgeStreamEvent | undefined;
          let preFirstByteError: string | undefined;
          let outputChars = 0;

          while (!firstEvent && !preFirstByteError) {
            while (pendingEvents.length > 0) {
              const event = pendingEvents.shift();
              if (!event) {
                continue;
              }
              if (event.type === 'native_tool_suppressed') {
                logNativeToolSuppressed(account, event.eventKind);
                continue;
              }
              if (event.type === 'text_delta' || event.type === 'reasoning_delta') {
                firstEvent = event;
                break;
              }
              if (event.type === 'error') {
                preFirstByteError = event.message;
                break;
              }
            }
            if (firstEvent || preFirstByteError || stdoutExhausted) {
              break;
            }
            const next = await stdoutIterator.next();
            if (next.done) {
              stdoutExhausted = true;
              pendingEvents.push(...ndjsonParser.flush());
            } else {
              pendingEvents.push(...ndjsonParser.push(next.value));
            }
          }

          if (!firstEvent) {
            const result = await proc.done;
            decrementActiveIfNeeded();

            if (result.abortReason === 'client') {
              cleanupResources();
              return new Response(null, { status: 499 });
            }

            if (result.abortReason === 'timeout' || result.exitCode !== 0 || preFirstByteError) {
              const rawErrText = combineErrorText(preFirstByteError, result.stderr);
              const kind: CliFailureKind = classifyCliError(
                rawErrText,
                result.exitCode,
                result.abortReason,
              );
              const failure = classifyProcessFailure(
                rawErrText,
                result.exitCode,
                result.abortReason,
                target.driverId,
                apiKey,
              );
              lastFailure =
                selection.mode === 'pinned' && kind === 'auth_expired'
                  ? {
                      status: 503,
                      type: 'api_error',
                      code: 'account_auth_expired',
                      message: failure.message,
                    }
                  : failure;

              if (kind === 'rate_limit') {
                sawRateLimit = true;
                if (account) {
                  accountPool.recordRateLimit(account.id);
                }
              } else if (kind === 'auth_expired' && account) {
                accountPool.recordAuthExpired(account.id);
              }

              logger.warn('cli_stream_pre_first_byte_failed', {
                requestId,
                driver: target.driverId,
                accountLabel: account?.label ?? 'system-default',
                kind,
                status: lastFailure.status,
                exitCode: result.exitCode,
                abortReason: result.abortReason,
                latencyMs: Date.now() - requestStartedAtMs,
              });

              if (
                selection.mode === 'pool' &&
                (kind === 'rate_limit' || kind === 'auth_expired') &&
                attemptIdx < candidates.length - 1
              ) {
                rotations += 1;
                continue;
              }
              break;
            }
          }

          let cancelled = false;
          const sseBody = new ReadableStream<Uint8Array>({
            async start(streamController) {
              let emittedRole = false;
              let streamError: string | undefined;

              const enqueueSafe = (bytes: Uint8Array): void => {
                if (cancelled) {
                  return;
                }
                try {
                  streamController.enqueue(bytes);
                } catch {
                  cancelled = true;
                }
              };

              const emitDelta = (event: BridgeStreamEvent): void => {
                if (event.type === 'native_tool_suppressed') {
                  logNativeToolSuppressed(account, event.eventKind);
                } else if (event.type === 'text_delta') {
                  outputChars += event.text.length;
                  const delta: Record<string, unknown> = { content: event.text };
                  if (!emittedRole) {
                    emittedRole = true;
                    delta.role = 'assistant';
                  }
                  enqueueSafe(
                    formatSseData({
                      id: completionId,
                      object: 'chat.completion.chunk',
                      created,
                      model: target.responseModel,
                      choices: [{ index: 0, delta, finish_reason: null }],
                    }),
                  );
                } else if (event.type === 'reasoning_delta') {
                  outputChars += event.text.length;
                  const delta: Record<string, unknown> = { reasoning_content: event.text };
                  if (!emittedRole) {
                    emittedRole = true;
                    delta.role = 'assistant';
                  }
                  enqueueSafe(
                    formatSseData({
                      id: completionId,
                      object: 'chat.completion.chunk',
                      created,
                      model: target.responseModel,
                      choices: [{ index: 0, delta, finish_reason: null }],
                    }),
                  );
                } else if (event.type === 'error') {
                  streamError = event.message;
                }
              };

              try {
                if (firstEvent) {
                  emitDelta(firstEvent);
                }
                while (pendingEvents.length > 0 && !cancelled && !streamError) {
                  const event = pendingEvents.shift();
                  if (event) {
                    emitDelta(event);
                  }
                }

                while (!stdoutExhausted && !cancelled && !streamError) {
                  const next = await stdoutIterator.next();
                  if (next.done) {
                    stdoutExhausted = true;
                    for (const event of ndjsonParser.flush()) {
                      emitDelta(event);
                      if (streamError) {
                        break;
                      }
                    }
                    break;
                  }
                  for (const event of ndjsonParser.push(next.value)) {
                    emitDelta(event);
                    if (streamError) {
                      break;
                    }
                  }
                }

                const result = await proc.done;
                if (cancelled || result.abortReason === 'client') {
                  return;
                }

                if (result.abortReason === 'timeout' || result.exitCode !== 0 || streamError) {
                  const failure = classifyProcessFailure(
                    combineErrorText(streamError, result.stderr),
                    result.exitCode,
                    result.abortReason,
                    target.driverId,
                    apiKey,
                  );
                  enqueueSafe(
                    formatSseData(openAIError(failure.message, failure.type, failure.code)),
                  );
                  enqueueSafe(SSE_DONE_BYTES);
                  return;
                }

                if (account) {
                  accountPool.recordSuccess(account.id);
                }

                if (!emittedRole) {
                  enqueueSafe(
                    formatSseData({
                      id: completionId,
                      object: 'chat.completion.chunk',
                      created,
                      model: target.responseModel,
                      choices: [
                        {
                          index: 0,
                          delta: { role: 'assistant', content: '' },
                          finish_reason: null,
                        },
                      ],
                    }),
                  );
                }

                enqueueSafe(
                  formatSseData({
                    id: completionId,
                    object: 'chat.completion.chunk',
                    created,
                    model: target.responseModel,
                    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
                  }),
                );

                const state = ndjsonParser.getState();
                const hasReportedUsage = state.inputTokens > 0 || state.outputTokens > 0;
                const usage = hasReportedUsage
                  ? { promptTokens: state.inputTokens, completionTokens: state.outputTokens }
                  : estimateHeuristicUsage(promptChars, outputChars);

                if (includeUsage) {
                  enqueueSafe(
                    formatSseData({
                      id: completionId,
                      object: 'chat.completion.chunk',
                      created,
                      model: target.responseModel,
                      choices: [],
                      usage: {
                        prompt_tokens: usage.promptTokens,
                        completion_tokens: usage.completionTokens,
                        total_tokens: usage.promptTokens + usage.completionTokens,
                      },
                    }),
                  );
                }

                enqueueSafe(SSE_DONE_BYTES);
                logger.info('cli_request_completed', {
                  requestId,
                  driver: target.driverId,
                  accountLabel: account?.label ?? 'system-default',
                  rotations,
                  model: target.responseModel,
                  stream: true,
                  promptTokens: usage.promptTokens,
                  completionTokens: usage.completionTokens,
                  toolsCount,
                  latencyMs: Date.now() - requestStartedAtMs,
                });
              } finally {
                cleanupResources();
                if (!cancelled) {
                  try {
                    streamController.close();
                  } catch {
                    // Stream already closed or cancelled.
                  }
                }
              }
            },
            cancel() {
              cancelled = true;
              abortHandle.controller.abort();
            },
          });

          return new Response(sseBody, {
            status: 200,
            headers: {
              'Content-Type': 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-cache',
              Connection: 'keep-alive',
              'X-Accel-Buffering': 'no',
              'X-Request-Id': requestId,
              'X-Cli-Bridge-Driver': target.driverId,
              'X-Cli-Bridge-Account': account ? account.label : 'system-default',
              'X-Cli-Bridge-Rotations': String(rotations),
            },
          });
        }

        // Streaming mode: tool-calling active (state-machine parser + BUFFERED_FOR_REQUIRED + 1-turn pre-first-byte repair)
        const primaryRun = await spawnDriverRun(account, prompt);
        const primaryToolParser = new ToolCallStreamParser(toolParserOptions);
        const holdAutoPreamble =
          effectiveToolChoice === 'auto' && config.toolCalling.maxRepairAttempts >= 1;
        const primaryDrain = await drainToolStreamUntilFirstByte(
          account,
          primaryRun.proc,
          primaryRun.ndjsonParser,
          primaryToolParser,
          holdAutoPreamble,
        );

        let activeProc = primaryRun.proc;
        let activeNdjsonParser = primaryRun.ndjsonParser;
        let activeToolParser = primaryToolParser;
        let activeDrain = primaryDrain;
        let repairAttempted = false;
        let priorInputTokens = 0;
        let priorOutputTokens = 0;
        let totalPromptChars = promptChars;
        let priorOutputChars = 0;
        const initialRawOutput = primaryDrain.rawText;

        if (activeDrain.outboundQueue.length === 0) {
          const primaryResult = await primaryRun.proc.done;
          decrementActiveIfNeeded();

          if (primaryResult.abortReason === 'client') {
            cleanupResources();
            return new Response(null, { status: 499 });
          }

          if (
            primaryResult.abortReason === 'timeout' ||
            primaryResult.exitCode !== 0 ||
            primaryDrain.preFirstByteError
          ) {
            const rawErrText = combineErrorText(
              primaryDrain.preFirstByteError,
              primaryResult.stderr,
            );
            const kind: CliFailureKind = classifyCliError(
              rawErrText,
              primaryResult.exitCode,
              primaryResult.abortReason,
            );
            const failure = classifyProcessFailure(
              rawErrText,
              primaryResult.exitCode,
              primaryResult.abortReason,
              target.driverId,
              apiKey,
            );
            lastFailure =
              selection.mode === 'pinned' && kind === 'auth_expired'
                ? {
                    status: 503,
                    type: 'api_error',
                    code: 'account_auth_expired',
                    message: failure.message,
                  }
                : failure;

            if (kind === 'rate_limit') {
              sawRateLimit = true;
              if (account) {
                accountPool.recordRateLimit(account.id);
              }
            } else if (kind === 'auth_expired' && account) {
              accountPool.recordAuthExpired(account.id);
            }

            logger.warn('cli_stream_pre_first_byte_failed', {
              requestId,
              driver: target.driverId,
              accountLabel: account?.label ?? 'system-default',
              kind,
              status: lastFailure.status,
              exitCode: primaryResult.exitCode,
              abortReason: primaryResult.abortReason,
              latencyMs: Date.now() - requestStartedAtMs,
            });

            if (
              selection.mode === 'pool' &&
              (kind === 'rate_limit' || kind === 'auth_expired') &&
              attemptIdx < candidates.length - 1
            ) {
              rotations += 1;
              continue;
            }
            break;
          }

          // CLI succeeded (exitCode 0) before first-byte, yet produced 0 outbound events.
          const primaryState = primaryRun.ndjsonParser.getState();
          const primaryNativeToolSuppressedWithoutCall =
            primaryState.nativeToolAttemptSuppressed &&
            primaryToolParser.getToolCalls().length === 0;
          const canRepair =
            config.toolCalling.maxRepairAttempts >= 1 &&
            (effectiveToolChoice === 'required' ||
              effectiveToolChoice === 'forced' ||
              primaryToolParser.getParseErrors().length > 0 ||
              primaryNativeToolSuppressedWithoutCall);

          if (canRepair) {
            if (abortHandle.controller.signal.aborted) {
              cleanupResources();
              return new Response(null, { status: 499 });
            }
            repairAttempted = true;
            priorInputTokens += primaryState.inputTokens;
            priorOutputTokens += primaryState.outputTokens;
            priorOutputChars += primaryDrain.rawText.length;

            const repairPrompt = buildToolRepairPrompt({
              originalPrompt: prompt,
              previousOutput: primaryDrain.rawText,
              errors: primaryToolParser.getParseErrors(),
              allowedToolNames,
              forcedToolName,
              effectiveToolChoice: effectiveToolChoice === 'none' ? 'auto' : effectiveToolChoice,
              parallelToolCalls,
              tagName: config.toolCalling.tagName,
              nativeToolSuppressedKinds: primaryNativeToolSuppressedWithoutCall
                ? primaryState.suppressedNativeToolKinds
                : undefined,
            });
            totalPromptChars += repairPrompt.promptChars;

            const repairRun = await spawnDriverRun(account, repairPrompt.prompt);
            const repairToolParser = new ToolCallStreamParser(toolParserOptions);
            const repairDrain = await drainToolStreamUntilFirstByte(
              account,
              repairRun.proc,
              repairRun.ndjsonParser,
              repairToolParser,
              false,
            );

            activeProc = repairRun.proc;
            activeNdjsonParser = repairRun.ndjsonParser;
            activeToolParser = repairToolParser;
            activeDrain = repairDrain;

            if (repairDrain.outboundQueue.length === 0) {
              const repairResult = await repairRun.proc.done;
              decrementActiveIfNeeded();

              if (repairResult.abortReason === 'client') {
                cleanupResources();
                return new Response(null, { status: 499 });
              }

              if (
                repairResult.abortReason === 'timeout' ||
                repairResult.exitCode !== 0 ||
                repairDrain.preFirstByteError
              ) {
                const rawErrText = combineErrorText(
                  repairDrain.preFirstByteError,
                  repairResult.stderr,
                );
                const kind: CliFailureKind = classifyCliError(
                  rawErrText,
                  repairResult.exitCode,
                  repairResult.abortReason,
                );
                const failure = classifyProcessFailure(
                  rawErrText,
                  repairResult.exitCode,
                  repairResult.abortReason,
                  target.driverId,
                  apiKey,
                );
                if (kind === 'rate_limit' && account) {
                  accountPool.recordRateLimit(account.id);
                } else if (kind === 'auth_expired' && account) {
                  accountPool.recordAuthExpired(account.id);
                }
                const repairFailure =
                  selection.mode === 'pinned' && kind === 'auth_expired'
                    ? {
                        status: 503 as const,
                        type: 'api_error',
                        code: 'account_auth_expired',
                        message: failure.message,
                      }
                    : failure;
                logger.warn('cli_repair_failed', {
                  requestId,
                  driver: target.driverId,
                  accountLabel: account?.label ?? 'system-default',
                  kind,
                  status: repairFailure.status,
                  exitCode: repairResult.exitCode,
                  abortReason: repairResult.abortReason,
                  repairAttempted: true,
                  latencyMs: Date.now() - requestStartedAtMs,
                });
                cleanupResources();
                setBridgeHeaders(account, rotations);
                if ('retryAfter' in repairFailure && repairFailure.retryAfter) {
                  c.header('Retry-After', repairFailure.retryAfter);
                }
                return c.json(
                  openAIError(repairFailure.message, repairFailure.type, repairFailure.code),
                  repairFailure.status,
                );
              }
            }
          }

          // Still 0 outbound events after (optional) repair -> either 502 (required/forced) or safe auto text fallback.
          if (activeDrain.outboundQueue.length === 0) {
            const finalErrors = activeToolParser.getParseErrors();
            if (effectiveToolChoice === 'required' || effectiveToolChoice === 'forced') {
              logger.warn('tool_call_parse_failed', {
                requestId,
                driver: target.driverId,
                accountLabel: account?.label ?? 'system-default',
                toolsCount,
                parsedToolCallsCount: 0,
                toolChoice: effectiveToolChoice,
                errorCodes: finalErrors.map((err) => err.code),
                repairAttempted,
                latencyMs: Date.now() - requestStartedAtMs,
              });
              cleanupResources();
              setBridgeHeaders(account, rotations);
              return c.json(
                openAIError(
                  finalErrors[0]?.message ??
                    'CLI model did not emit a valid tool call while tool_choice required one.',
                  'api_error',
                  'tool_choice_not_satisfied',
                ),
                502,
              );
            }

            if (finalErrors.length > 0) {
              logger.warn('tool_call_parse_failed', {
                requestId,
                driver: target.driverId,
                accountLabel: account?.label ?? 'system-default',
                toolsCount,
                parsedToolCallsCount: 0,
                toolChoice: effectiveToolChoice,
                errorCodes: finalErrors.map((err) => err.code),
                repairAttempted,
                latencyMs: Date.now() - requestStartedAtMs,
              });
            }

            if (account) {
              accountPool.recordSuccess(account.id);
            }

            const fallbackText =
              activeDrain.rawText.length > 0 ? activeDrain.rawText : initialRawOutput;
            const finalState = activeNdjsonParser.getState();
            const reportedInput = priorInputTokens + finalState.inputTokens;
            const reportedOutput = priorOutputTokens + finalState.outputTokens;
            const usage =
              reportedInput > 0 || reportedOutput > 0
                ? { promptTokens: reportedInput, completionTokens: reportedOutput }
                : estimateHeuristicUsage(totalPromptChars, priorOutputChars + fallbackText.length);

            cleanupResources();

            const fallbackChunks: Uint8Array[] = [
              formatSseData({
                id: completionId,
                object: 'chat.completion.chunk',
                created,
                model: target.responseModel,
                choices: [
                  {
                    index: 0,
                    delta: { role: 'assistant', content: fallbackText },
                    finish_reason: null,
                  },
                ],
              }),
              formatSseData({
                id: completionId,
                object: 'chat.completion.chunk',
                created,
                model: target.responseModel,
                choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
              }),
            ];
            if (includeUsage) {
              fallbackChunks.push(
                formatSseData({
                  id: completionId,
                  object: 'chat.completion.chunk',
                  created,
                  model: target.responseModel,
                  choices: [],
                  usage: {
                    prompt_tokens: usage.promptTokens,
                    completion_tokens: usage.completionTokens,
                    total_tokens: usage.promptTokens + usage.completionTokens,
                  },
                }),
              );
            }
            fallbackChunks.push(SSE_DONE_BYTES);

            logger.info('cli_request_completed', {
              requestId,
              driver: target.driverId,
              accountLabel: account?.label ?? 'system-default',
              rotations,
              model: target.responseModel,
              stream: true,
              promptTokens: usage.promptTokens,
              completionTokens: usage.completionTokens,
              toolsCount,
              parsedToolCallsCount: 0,
              toolNames: [],
              repairAttempted,
              latencyMs: Date.now() - requestStartedAtMs,
            });

            const fallbackBody = new ReadableStream<Uint8Array>({
              start(controller) {
                for (const chunk of fallbackChunks) {
                  controller.enqueue(chunk);
                }
                controller.close();
              },
            });

            return new Response(fallbackBody, {
              status: 200,
              headers: {
                'Content-Type': 'text/event-stream; charset=utf-8',
                'Cache-Control': 'no-cache',
                Connection: 'keep-alive',
                'X-Accel-Buffering': 'no',
                'X-Request-Id': requestId,
                'X-Cli-Bridge-Driver': target.driverId,
                'X-Cli-Bridge-Account': account ? account.label : 'system-default',
                'X-Cli-Bridge-Rotations': String(rotations),
              },
            });
          }
        }

        // We have at least one valid outbound event ready -> start live SSE stream!
        let cancelled = false;
        const sseBody = new ReadableStream<Uint8Array>({
          async start(streamController) {
            let emittedRole = false;
            let streamError: string | undefined;
            let outputChars = priorOutputChars;

            const enqueueSafe = (bytes: Uint8Array): void => {
              if (cancelled) {
                return;
              }
              try {
                streamController.enqueue(bytes);
              } catch {
                cancelled = true;
              }
            };

            const emitOutbound = (event: OutboundToolStreamEvent): void => {
              if (event.type === 'text_delta') {
                outputChars += event.text.length;
                const delta: Record<string, unknown> = { content: event.text };
                if (!emittedRole) {
                  emittedRole = true;
                  delta.role = 'assistant';
                }
                enqueueSafe(
                  formatSseData({
                    id: completionId,
                    object: 'chat.completion.chunk',
                    created,
                    model: target.responseModel,
                    choices: [{ index: 0, delta, finish_reason: null }],
                  }),
                );
              } else if (event.type === 'reasoning_delta') {
                outputChars += event.text.length;
                const delta: Record<string, unknown> = { reasoning_content: event.text };
                if (!emittedRole) {
                  emittedRole = true;
                  delta.role = 'assistant';
                }
                enqueueSafe(
                  formatSseData({
                    id: completionId,
                    object: 'chat.completion.chunk',
                    created,
                    model: target.responseModel,
                    choices: [{ index: 0, delta, finish_reason: null }],
                  }),
                );
              } else if (event.type === 'tool_call') {
                outputChars +=
                  event.toolCall.function.name.length + event.toolCall.function.arguments.length;
                const includeRole = !emittedRole;
                emittedRole = true;
                const [headerDelta, argsDelta] = formatToolCallSseDeltas(
                  event.toolCall,
                  includeRole,
                );
                enqueueSafe(
                  formatSseData({
                    id: completionId,
                    object: 'chat.completion.chunk',
                    created,
                    model: target.responseModel,
                    choices: [{ index: 0, delta: headerDelta, finish_reason: null }],
                  }),
                );
                enqueueSafe(
                  formatSseData({
                    id: completionId,
                    object: 'chat.completion.chunk',
                    created,
                    model: target.responseModel,
                    choices: [{ index: 0, delta: argsDelta, finish_reason: null }],
                  }),
                );
              }
            };

            const processStreamNdjsonEvent = (event: BridgeStreamEvent): void => {
              if (event.type === 'native_tool_suppressed') {
                logNativeToolSuppressed(account, event.eventKind);
                return;
              }
              if (event.type === 'error') {
                streamError = event.message;
                return;
              }
              if (event.type === 'reasoning_delta') {
                emitOutbound({ type: 'reasoning_delta', text: event.text });
                return;
              }
              if (event.type === 'text_delta') {
                for (const tpEvent of activeToolParser.push(event.text)) {
                  if (tpEvent.type === 'text_delta') {
                    emitOutbound({ type: 'text_delta', text: tpEvent.text });
                  } else if (tpEvent.type === 'tool_call') {
                    emitOutbound({ type: 'tool_call', toolCall: tpEvent.toolCall });
                  }
                }
              }
            };

            try {
              while (activeDrain.outboundQueue.length > 0 && !cancelled && !streamError) {
                const event = activeDrain.outboundQueue.shift();
                if (event) {
                  emitOutbound(event);
                }
              }

              if (!streamError && activeDrain.preFirstByteError) {
                streamError = activeDrain.preFirstByteError;
              }

              let exhausted = activeDrain.stdoutExhausted;
              while (!exhausted && !cancelled && !streamError) {
                const next = await activeDrain.stdoutIterator.next();
                if (next.done) {
                  exhausted = true;
                  for (const event of activeNdjsonParser.flush()) {
                    processStreamNdjsonEvent(event);
                    if (streamError) {
                      break;
                    }
                  }
                  if (!streamError) {
                    for (const tpEvent of activeToolParser.flush()) {
                      if (tpEvent.type === 'text_delta') {
                        emitOutbound({ type: 'text_delta', text: tpEvent.text });
                      } else if (tpEvent.type === 'tool_call') {
                        emitOutbound({ type: 'tool_call', toolCall: tpEvent.toolCall });
                      }
                    }
                  }
                  break;
                }
                for (const event of activeNdjsonParser.push(next.value)) {
                  processStreamNdjsonEvent(event);
                  if (streamError) {
                    break;
                  }
                }
              }

              const result = await activeProc.done;
              if (cancelled || result.abortReason === 'client') {
                return;
              }

              if (result.abortReason === 'timeout' || result.exitCode !== 0 || streamError) {
                const failure = classifyProcessFailure(
                  combineErrorText(streamError, result.stderr),
                  result.exitCode,
                  result.abortReason,
                  target.driverId,
                  apiKey,
                );
                enqueueSafe(
                  formatSseData(openAIError(failure.message, failure.type, failure.code)),
                );
                enqueueSafe(SSE_DONE_BYTES);
                return;
              }

              if (account) {
                accountPool.recordSuccess(account.id);
              }

              const emittedCalls = activeToolParser.getToolCalls();
              const parseErrors = activeToolParser.getParseErrors();
              if (parseErrors.length > 0) {
                logger.warn('tool_call_parse_failed', {
                  requestId,
                  driver: target.driverId,
                  accountLabel: account?.label ?? 'system-default',
                  toolsCount,
                  parsedToolCallsCount: emittedCalls.length,
                  toolChoice: effectiveToolChoice,
                  errorCodes: parseErrors.map((err) => err.code),
                  repairAttempted,
                  latencyMs: Date.now() - requestStartedAtMs,
                });
              }

              const finishReason = activeToolParser.getFinishReason();
              enqueueSafe(
                formatSseData({
                  id: completionId,
                  object: 'chat.completion.chunk',
                  created,
                  model: target.responseModel,
                  choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
                }),
              );

              const state = activeNdjsonParser.getState();
              const reportedInput = priorInputTokens + state.inputTokens;
              const reportedOutput = priorOutputTokens + state.outputTokens;
              const hasReportedUsage = reportedInput > 0 || reportedOutput > 0;
              const usage = hasReportedUsage
                ? { promptTokens: reportedInput, completionTokens: reportedOutput }
                : estimateHeuristicUsage(totalPromptChars, outputChars);

              if (includeUsage) {
                enqueueSafe(
                  formatSseData({
                    id: completionId,
                    object: 'chat.completion.chunk',
                    created,
                    model: target.responseModel,
                    choices: [],
                    usage: {
                      prompt_tokens: usage.promptTokens,
                      completion_tokens: usage.completionTokens,
                      total_tokens: usage.promptTokens + usage.completionTokens,
                    },
                  }),
                );
              }

              enqueueSafe(SSE_DONE_BYTES);
              logger.info('cli_request_completed', {
                requestId,
                driver: target.driverId,
                accountLabel: account?.label ?? 'system-default',
                rotations,
                model: target.responseModel,
                stream: true,
                promptTokens: usage.promptTokens,
                completionTokens: usage.completionTokens,
                toolsCount,
                parsedToolCallsCount: emittedCalls.length,
                toolNames: emittedCalls.map((tc) => tc.function.name),
                repairAttempted,
                latencyMs: Date.now() - requestStartedAtMs,
              });
            } finally {
              cleanupResources();
              if (!cancelled) {
                try {
                  streamController.close();
                } catch {
                  // Stream already closed or cancelled.
                }
              }
            }
          },
          cancel() {
            cancelled = true;
            abortHandle.controller.abort();
          },
        });

        return new Response(sseBody, {
          status: 200,
          headers: {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
            'X-Request-Id': requestId,
            'X-Cli-Bridge-Driver': target.driverId,
            'X-Cli-Bridge-Account': account ? account.label : 'system-default',
            'X-Cli-Bridge-Rotations': String(rotations),
          },
        });
      }

      cleanupResources();
      if (selection.mode === 'pool') {
        if (sawRateLimit) {
          c.header('Retry-After', '60');
          return c.json(
            openAIError(
              lastFailure?.message ??
                `All available accounts for driver "${target.driverId}" were rate-limited.`,
              'rate_limit_error',
              'all_accounts_rate_limited',
            ),
            429,
          );
        }
        return c.json(
          openAIError(
            lastFailure?.message ??
              `All available accounts for driver "${target.driverId}" failed.`,
            'api_error',
            'all_accounts_failed',
          ),
          503,
        );
      }

      const fallbackFailure = lastFailure ?? {
        status: 502 as const,
        type: 'api_error',
        code: 'cli_execution_failed',
        message: `CLI driver "${target.driverId}" failed.`,
      };
      if (fallbackFailure.retryAfter) {
        c.header('Retry-After', fallbackFailure.retryAfter);
      }
      return c.json(
        openAIError(fallbackFailure.message, fallbackFailure.type, fallbackFailure.code),
        fallbackFailure.status,
      );
    } catch (error) {
      cleanupResources();
      if (abortHandle.controller.signal.aborted) {
        return new Response(null, { status: 499 });
      }
      logger.error('cli_request_unexpected_error', {
        requestId,
        driver: target.driverId,
        error: error instanceof Error ? error.message : String(error),
      });
      return c.json(
        openAIError(
          error instanceof Error
            ? redactSecrets(error.message, apiKey ? [apiKey] : [])
            : 'Internal CLI Bridge error.',
          'api_error',
          'cli_internal_error',
        ),
        502,
      );
    }
  });

  return app;
}
