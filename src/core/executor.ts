import {
  estimateAnthropicInputTokens,
  parseAnthropicMessagesRequest,
} from '../adapters/inbound/anthropic-messages.js';
import {
  buildAnthropicCountTokensUrl,
  buildAnthropicUrl,
  mapAnthropicErrorPayload,
  mapAnthropicHttpError,
} from '../adapters/upstream/anthropic.js';
import {
  MAX_ERROR_BODY_BYTES,
  createAttemptAbortState,
  isRecord,
  normalizeTransportError,
  readTextCapped,
  resolveProviderConnectTimeoutMs,
} from '../adapters/upstream/http-utils.js';
import type { UpstreamAdapterRegistry } from '../adapters/upstream/registry.js';
import type { GatewayConfig, ProviderType } from '../config/schema.js';
import type { UsageQueue, UsageSource } from '../db/usage-queue.js';
import type { AuthenticatedVirtualKey } from '../middleware/virtual-key-auth.js';
import { buildAnthropicErrorPayload } from '../routes/http-errors.js';
import type { Logger } from '../security/redaction.js';
import {
  type AnthropicClientHeaders,
  AnthropicSseUsageTap,
  buildAnthropicPassthroughHeaders,
  extractAnthropicNonStreamUsageFromParsed,
} from './anthropic-passthrough.js';
import type {
  CanonicalRequest,
  CanonicalResponse,
  CanonicalStreamEvent,
  CanonicalUsage,
} from './canonical.js';
import {
  GatewayError,
  classifyRetryability,
  isClientAbortError,
  mapUpstreamHttpError,
  toOpenAIErrorPayload,
} from './errors.js';
import type { KeyPool } from './key-pool.js';
import {
  OpenAIResponsesSseUsageTap,
  buildOpenAIResponsesHeaders,
  buildOpenAIResponsesUrl,
  extractOpenAIResponsesNonStreamUsageFromParsed,
  isProviderSupportedForResponses,
  mapOpenAIResponsesErrorPayload,
} from './openai-responses-passthrough.js';
import type { PricingCatalog, PricingService } from './pricing.js';
import type { GatewayRouter } from './router.js';
import type { EffectiveProviderConfig, GatewayRuntime } from './runtime.js';
import {
  type RequestTrace,
  type RequestTraceAttempt,
  type TraceEndpoint,
  type TraceProtocolMode,
  extractSafeToolNames,
  serializeSafeTrace,
} from './trace.js';

export interface ExecuteParams {
  canonicalRequest: CanonicalRequest;
  requestedModel: string;
  virtualKey?: AuthenticatedVirtualKey;
  usageSource?: UsageSource;
  traceEndpoint?: TraceEndpoint;
  signal: AbortSignal;
}

export interface NonStreamExecutionResult {
  response: CanonicalResponse;
  providerId: string;
  resolvedModel: string;
  credentialLabel: string;
  fallbackCount: number;
  latencyMs: number;
  costUsd: number;
}

export interface StreamExecutionMetrics {
  ttftMs: number | null;
  latencyMs: number;
  usage?: CanonicalUsage;
  costUsd: number;
}

export interface StreamExecutionResult {
  stream: AsyncIterable<CanonicalStreamEvent>;
  providerId: string;
  resolvedModel: string;
  credentialLabel: string;
  fallbackCount: number;
  getMetrics: () => StreamExecutionMetrics;
}

export interface ExecuteAnthropicMessagesParams {
  requestId: string;
  requestedModel: string;
  rawPayload: Record<string, unknown>;
  stream: boolean;
  clientHeaders: AnthropicClientHeaders;
  virtualKey?: AuthenticatedVirtualKey;
  usageSource?: UsageSource;
  signal: AbortSignal;
}

export type AnthropicExecutionResult =
  | {
      mode: 'passthrough_json';
      rawBody: string;
      contentType: string;
      providerId: string;
      resolvedModel: string;
      credentialLabel: string;
      fallbackCount: number;
      latencyMs: number;
      costUsd: number;
    }
  | {
      mode: 'passthrough_stream';
      body: ReadableStream<Uint8Array>;
      providerId: string;
      resolvedModel: string;
      credentialLabel: string;
      fallbackCount: number;
    }
  | {
      mode: 'canonical_json';
      response: CanonicalResponse;
      providerId: string;
      resolvedModel: string;
      credentialLabel: string;
      fallbackCount: number;
      latencyMs: number;
      costUsd: number;
    }
  | {
      mode: 'canonical_stream';
      stream: AsyncIterable<CanonicalStreamEvent>;
      providerId: string;
      resolvedModel: string;
      credentialLabel: string;
      fallbackCount: number;
      getMetrics: () => StreamExecutionMetrics;
    };

export interface ExecuteAnthropicCountTokensParams {
  requestId: string;
  requestedModel: string;
  rawPayload: Record<string, unknown>;
  clientHeaders: AnthropicClientHeaders;
  virtualKey?: AuthenticatedVirtualKey;
  signal: AbortSignal;
}

export type AnthropicCountTokensResult =
  | {
      mode: 'upstream';
      body: Record<string, unknown>;
      providerId: string;
      resolvedModel: string;
    }
  | {
      mode: 'heuristic';
      inputTokens: number;
      providerId: string;
      resolvedModel: string;
    };

export interface ExecuteOpenAIResponsesParams {
  requestId: string;
  requestedModel: string;
  rawPayload: Record<string, unknown>;
  stream: boolean;
  virtualKey?: AuthenticatedVirtualKey;
  usageSource?: UsageSource;
  signal: AbortSignal;
}

export type OpenAIResponsesExecutionResult =
  | {
      mode: 'passthrough_json';
      rawBody: string;
      contentType: string;
      providerId: string;
      resolvedModel: string;
      credentialLabel: string;
      fallbackCount: number;
      latencyMs: number;
      costUsd: number;
    }
  | {
      mode: 'passthrough_stream';
      body: ReadableStream<Uint8Array>;
      providerId: string;
      resolvedModel: string;
      credentialLabel: string;
      fallbackCount: number;
    };

export interface GatewayExecutorOptions {
  runtime?: GatewayRuntime;
  config?: GatewayConfig;
  router?: GatewayRouter;
  keyPool?: KeyPool;
  registry: UpstreamAdapterRegistry;
  pricing: PricingService;
  usageQueue: UsageQueue;
  logger: Logger;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

interface ExecutionSnapshot {
  config: GatewayConfig;
  router: GatewayRouter;
  keyPool: KeyPool;
  providers?: Map<string, EffectiveProviderConfig>;
  pricingCatalog?: PricingCatalog;
}

function createClientAbortError(providerId?: string, model?: string): GatewayError {
  return new GatewayError({
    message: 'Request aborted by client',
    status: 499 as GatewayError['status'],
    type: 'api_error',
    code: 'client_aborted',
    failureKind: 'client_abort',
    providerId,
    model,
  });
}

function normalizeUnexpectedError(error: unknown, providerId: string, model: string): GatewayError {
  if (error instanceof GatewayError) {
    return error;
  }
  const message = error instanceof Error ? error.message : 'Unexpected upstream execution failure';
  return new GatewayError({
    message,
    status: 502,
    type: 'api_error',
    code: 'upstream_execution_error',
    failureKind: 'server_error',
    providerId,
    model,
    cause: error,
  });
}

function isFirstTokenEvent(event: CanonicalStreamEvent): boolean {
  return (
    event.type === 'text_delta' ||
    event.type === 'reasoning_delta' ||
    event.type === 'tool_call_start'
  );
}

export class GatewayExecutor {
  private readonly runtime?: GatewayRuntime;
  private readonly staticSnapshot?: ExecutionSnapshot;
  private readonly registry: UpstreamAdapterRegistry;
  private readonly pricing: PricingService;
  private readonly usageQueue: UsageQueue;
  private readonly logger: Logger;
  private readonly fetchImpl?: typeof fetch;
  private readonly now: () => number;

  constructor(options: GatewayExecutorOptions) {
    this.runtime = options.runtime;
    if (!options.runtime) {
      if (!options.config || !options.router || !options.keyPool) {
        throw new Error(
          'GatewayExecutor requires either runtime or explicit { config, router, keyPool }',
        );
      }
      this.staticSnapshot = {
        config: options.config,
        router: options.router,
        keyPool: options.keyPool,
      };
    }
    this.registry = options.registry;
    this.pricing = options.pricing;
    this.usageQueue = options.usageQueue;
    this.logger = options.logger;
    this.fetchImpl = options.fetchImpl;
    this.now = options.now ?? (() => Date.now());
  }

  private captureSnapshot(): ExecutionSnapshot {
    if (this.runtime) {
      const snap = this.runtime.getSnapshot();
      return {
        config: snap.gatewayConfig,
        router: snap.router,
        keyPool: snap.keyPool,
        providers: snap.providers,
        pricingCatalog: snap.pricingCatalog,
      };
    }
    if (!this.staticSnapshot) {
      throw new Error('GatewayExecutor has no configured runtime snapshot');
    }
    return this.staticSnapshot;
  }

  private calculateCost(
    snapshot: ExecutionSnapshot,
    providerType: ProviderType,
    model: string,
    usage: CanonicalUsage,
    providerId?: string,
  ): number {
    if (snapshot.pricingCatalog) {
      return snapshot.pricingCatalog.calculateCost(providerType, model, usage, providerId);
    }
    return this.pricing.calculateCost(providerType, model, usage, providerId);
  }

  private buildTraceJson(trace: RequestTrace): string {
    return serializeSafeTrace(trace);
  }

  async executeNonStream(params: ExecuteParams): Promise<NonStreamExecutionResult> {
    const startedAtMs = this.now();
    const snapshot = this.captureSnapshot();
    const endpoint: TraceEndpoint = params.traceEndpoint ?? '/v1/chat/completions';
    const toolNames = params.canonicalRequest.tools?.map((t) => t.name);
    const route = this.resolveRouteOrRecord(snapshot.router, params, false, startedAtMs, endpoint);
    const attempts: RequestTraceAttempt[] = [];
    const requestedAlias = route.isAlias ? params.requestedModel : undefined;

    const makeTraceJson = (clientAborted?: boolean): string =>
      this.buildTraceJson({
        endpoint,
        protocolMode: 'canonical_translation',
        requestedAlias,
        attempts,
        toolNames,
        clientAborted,
      });

    let lastError: GatewayError | undefined;
    let lastProviderId = route.targets[0]?.providerId ?? 'gateway';
    let lastModel = route.targets[0]?.model ?? params.requestedModel;
    let lastCredentialLabel: string | null = null;

    for (let targetIndex = 0; targetIndex < route.targets.length; targetIndex += 1) {
      const target = route.targets[targetIndex];
      if (!target) {
        continue;
      }
      const providerConfig = snapshot.config.providers[target.providerId];
      if (!providerConfig) {
        continue;
      }

      const adapter = this.getAdapterOrRecord(
        target.providerType,
        target.providerId,
        target.model,
        params,
        false,
        startedAtMs,
        targetIndex,
        makeTraceJson(),
      );

      const triedLabels = new Set<string>();
      let serverErrorRetries = 0;

      while (true) {
        if (params.signal.aborted) {
          this.recordUsageSafe({
            params,
            providerId: target.providerId,
            resolvedModel: target.model,
            credentialLabel: triedLabels.size === 0 ? null : lastCredentialLabel,
            isStream: false,
            statusCode: 499,
            errorCode: 'client_aborted',
            fallbackCount: targetIndex,
            latencyMs: this.now() - startedAtMs,
            ttftMs: null,
            traceJson: makeTraceJson(true),
          });
          throw createClientAbortError(target.providerId, target.model);
        }

        const credential = snapshot.keyPool.acquireKey(target.providerId, triedLabels);
        if (!credential) {
          if (triedLabels.size === 0) {
            lastProviderId = target.providerId;
            lastModel = target.model;
            lastCredentialLabel = null;
          }
          if (!lastError) {
            lastError = new GatewayError({
              message: `No healthy API keys available for provider "${target.providerId}"`,
              status: 503,
              type: 'api_error',
              code: 'no_available_keys',
              failureKind: 'no_available_keys',
              providerId: target.providerId,
              model: target.model,
            });
          }
          break;
        }

        triedLabels.add(credential.label);
        lastProviderId = target.providerId;
        lastModel = target.model;
        lastCredentialLabel = credential.label;

        const targetRequest: CanonicalRequest = {
          ...params.canonicalRequest,
          model: target.model,
          stream: false,
        };
        const attemptStartMs = this.now();

        try {
          const response = await adapter.invoke(targetRequest, {
            providerId: target.providerId,
            providerConfig,
            credential,
            serverConfig: snapshot.config.server,
            signal: params.signal,
            fetchImpl: this.fetchImpl,
          });

          const finishedAtMs = this.now();
          const latencyMs = finishedAtMs - startedAtMs;
          const attemptLatencyMs = finishedAtMs - attemptStartMs;
          snapshot.keyPool.recordSuccess(target.providerId, credential.label);

          attempts.push({
            attemptIndex: attempts.length,
            provider: target.providerId,
            model: target.model,
            credentialLabel: credential.label,
            statusCode: 200,
            latencyMs: attemptLatencyMs,
            ttftMs: attemptLatencyMs,
            errorCode: null,
            outcome: 'success',
          });

          const costUsd = this.calculateCost(
            snapshot,
            target.providerType,
            target.model,
            response.usage,
            target.providerId,
          );
          this.recordUsageSafe({
            params,
            providerId: target.providerId,
            resolvedModel: target.model,
            credentialLabel: credential.label,
            isStream: false,
            statusCode: 200,
            fallbackCount: targetIndex,
            latencyMs,
            ttftMs: latencyMs,
            usage: response.usage,
            costUsd,
            traceJson: makeTraceJson(),
          });

          return {
            response,
            providerId: target.providerId,
            resolvedModel: target.model,
            credentialLabel: credential.label,
            fallbackCount: targetIndex,
            latencyMs,
            costUsd,
          };
        } catch (error) {
          const attemptLatencyMs = this.now() - attemptStartMs;
          const decision = classifyRetryability(error, params.signal);
          if (decision.failureKind === 'client_abort') {
            attempts.push({
              attemptIndex: attempts.length,
              provider: target.providerId,
              model: target.model,
              credentialLabel: credential.label,
              statusCode: 499,
              latencyMs: attemptLatencyMs,
              ttftMs: null,
              errorCode: 'client_aborted',
              outcome: 'aborted',
            });
            this.recordUsageSafe({
              params,
              providerId: target.providerId,
              resolvedModel: target.model,
              credentialLabel: credential.label,
              isStream: false,
              statusCode: 499,
              errorCode: 'client_aborted',
              fallbackCount: targetIndex,
              latencyMs: this.now() - startedAtMs,
              ttftMs: null,
              traceJson: makeTraceJson(true),
            });
            throw createClientAbortError(target.providerId, target.model);
          }

          const gatewayError = normalizeUnexpectedError(error, target.providerId, target.model);
          lastError = gatewayError;
          this.updateKeyPoolOnError(
            snapshot.keyPool,
            target.providerId,
            credential.label,
            gatewayError,
            decision.failureKind,
          );

          if (!decision.retryable) {
            attempts.push({
              attemptIndex: attempts.length,
              provider: target.providerId,
              model: target.model,
              credentialLabel: credential.label,
              statusCode: gatewayError.upstreamStatus ?? gatewayError.status,
              latencyMs: attemptLatencyMs,
              ttftMs: null,
              errorCode: gatewayError.code,
              outcome: 'failed',
            });
            this.recordUsageSafe({
              params,
              providerId: target.providerId,
              resolvedModel: target.model,
              credentialLabel: credential.label,
              isStream: false,
              statusCode: gatewayError.status,
              errorCode: gatewayError.code,
              fallbackCount: targetIndex,
              latencyMs: this.now() - startedAtMs,
              ttftMs: null,
              traceJson: makeTraceJson(),
            });
            throw gatewayError;
          }

          this.logger.warn('upstream_attempt_failed_retrying', {
            requestId: params.canonicalRequest.requestId,
            providerId: target.providerId,
            model: target.model,
            credentialLabel: credential.label,
            failureKind: decision.failureKind,
            statusCode: gatewayError.upstreamStatus ?? gatewayError.status,
            fallbackCount: targetIndex,
          });

          const willBreakProvider =
            (decision.failureKind === 'server_error' || decision.failureKind === 'timeout') &&
            serverErrorRetries >= decision.maxSameProviderRetries;
          attempts.push({
            attemptIndex: attempts.length,
            provider: target.providerId,
            model: target.model,
            credentialLabel: credential.label,
            statusCode: gatewayError.upstreamStatus ?? gatewayError.status,
            latencyMs: attemptLatencyMs,
            ttftMs: null,
            errorCode: gatewayError.code,
            outcome: willBreakProvider ? 'fallback_next' : 'rotated_key',
          });

          if (decision.failureKind === 'server_error' || decision.failureKind === 'timeout') {
            if (serverErrorRetries >= decision.maxSameProviderRetries) {
              break;
            }
            serverErrorRetries += 1;
          }
        }
      }
      const lastAttempt = attempts[attempts.length - 1];
      if (lastAttempt && lastAttempt.outcome === 'rotated_key') {
        lastAttempt.outcome = 'fallback_next';
      }
    }

    const finalError = this.buildExhaustedError(lastError, route.targets.length);
    const lastAttempt = attempts[attempts.length - 1];
    if (
      lastAttempt &&
      (lastAttempt.outcome === 'rotated_key' || lastAttempt.outcome === 'fallback_next')
    ) {
      lastAttempt.outcome = 'failed';
    }
    this.recordUsageSafe({
      params,
      providerId: lastProviderId,
      resolvedModel: lastModel,
      credentialLabel: lastCredentialLabel,
      isStream: false,
      statusCode: finalError.status,
      errorCode: finalError.code,
      fallbackCount: Math.max(0, route.targets.length - 1),
      latencyMs: this.now() - startedAtMs,
      ttftMs: null,
      traceJson: makeTraceJson(),
    });
    throw finalError;
  }

  async executeStream(params: ExecuteParams): Promise<StreamExecutionResult> {
    const startedAtMs = this.now();
    const snapshot = this.captureSnapshot();
    const endpoint: TraceEndpoint = params.traceEndpoint ?? '/v1/chat/completions';
    const toolNames = params.canonicalRequest.tools?.map((t) => t.name);
    const route = this.resolveRouteOrRecord(snapshot.router, params, true, startedAtMs, endpoint);
    const attempts: RequestTraceAttempt[] = [];
    const requestedAlias = route.isAlias ? params.requestedModel : undefined;

    const makeTraceJson = (clientAborted?: boolean): string =>
      this.buildTraceJson({
        endpoint,
        protocolMode: 'canonical_translation',
        requestedAlias,
        attempts,
        toolNames,
        clientAborted,
      });

    let lastError: GatewayError | undefined;
    let lastProviderId = route.targets[0]?.providerId ?? 'gateway';
    let lastModel = route.targets[0]?.model ?? params.requestedModel;
    let lastCredentialLabel: string | null = null;

    for (let targetIndex = 0; targetIndex < route.targets.length; targetIndex += 1) {
      const target = route.targets[targetIndex];
      if (!target) {
        continue;
      }
      const providerConfig = snapshot.config.providers[target.providerId];
      if (!providerConfig) {
        continue;
      }

      const adapter = this.getAdapterOrRecord(
        target.providerType,
        target.providerId,
        target.model,
        params,
        true,
        startedAtMs,
        targetIndex,
        makeTraceJson(),
      );

      const triedLabels = new Set<string>();
      let serverErrorRetries = 0;

      while (true) {
        if (params.signal.aborted) {
          this.recordUsageSafe({
            params,
            providerId: target.providerId,
            resolvedModel: target.model,
            credentialLabel: triedLabels.size === 0 ? null : lastCredentialLabel,
            isStream: true,
            statusCode: 499,
            errorCode: 'client_aborted',
            fallbackCount: targetIndex,
            latencyMs: this.now() - startedAtMs,
            ttftMs: null,
            traceJson: makeTraceJson(true),
          });
          throw createClientAbortError(target.providerId, target.model);
        }

        const credential = snapshot.keyPool.acquireKey(target.providerId, triedLabels);
        if (!credential) {
          if (triedLabels.size === 0) {
            lastProviderId = target.providerId;
            lastModel = target.model;
            lastCredentialLabel = null;
          }
          if (!lastError) {
            lastError = new GatewayError({
              message: `No healthy API keys available for provider "${target.providerId}"`,
              status: 503,
              type: 'api_error',
              code: 'no_available_keys',
              failureKind: 'no_available_keys',
              providerId: target.providerId,
              model: target.model,
            });
          }
          break;
        }

        triedLabels.add(credential.label);
        lastProviderId = target.providerId;
        lastModel = target.model;
        lastCredentialLabel = credential.label;

        const targetRequest: CanonicalRequest = {
          ...params.canonicalRequest,
          model: target.model,
          stream: true,
        };
        const attemptStartMs = this.now();

        let iterator: AsyncIterator<CanonicalStreamEvent> | undefined;
        let firstEvent: CanonicalStreamEvent;

        try {
          const rawStream = await adapter.invokeStream(targetRequest, {
            providerId: target.providerId,
            providerConfig,
            credential,
            serverConfig: snapshot.config.server,
            signal: params.signal,
            fetchImpl: this.fetchImpl,
          });

          iterator = rawStream[Symbol.asyncIterator]();
          const first = await iterator.next();

          if (first.done) {
            throw new GatewayError({
              message: 'Upstream closed stream before emitting any events',
              status: 502,
              type: 'api_error',
              code: 'upstream_empty_stream',
              failureKind: 'server_error',
              providerId: target.providerId,
              model: target.model,
              credentialLabel: credential.label,
            });
          }

          if (first.value.type === 'error') {
            throw new GatewayError({
              message: first.value.message,
              status: 502,
              type: 'api_error',
              code: first.value.code,
              failureKind: 'server_error',
              providerId: target.providerId,
              model: target.model,
              credentialLabel: credential.label,
            });
          }

          firstEvent = first.value;
        } catch (error) {
          if (iterator) {
            try {
              await iterator.return?.();
            } catch {
              // Ignore teardown errors during pre-first-byte retry.
            }
          }

          const attemptLatencyMs = this.now() - attemptStartMs;
          const decision = classifyRetryability(error, params.signal);
          if (decision.failureKind === 'client_abort') {
            attempts.push({
              attemptIndex: attempts.length,
              provider: target.providerId,
              model: target.model,
              credentialLabel: credential.label,
              statusCode: 499,
              latencyMs: attemptLatencyMs,
              ttftMs: null,
              errorCode: 'client_aborted',
              outcome: 'aborted',
            });
            this.recordUsageSafe({
              params,
              providerId: target.providerId,
              resolvedModel: target.model,
              credentialLabel: credential.label,
              isStream: true,
              statusCode: 499,
              errorCode: 'client_aborted',
              fallbackCount: targetIndex,
              latencyMs: this.now() - startedAtMs,
              ttftMs: null,
              traceJson: makeTraceJson(true),
            });
            throw createClientAbortError(target.providerId, target.model);
          }

          const gatewayError = normalizeUnexpectedError(error, target.providerId, target.model);
          lastError = gatewayError;
          this.updateKeyPoolOnError(
            snapshot.keyPool,
            target.providerId,
            credential.label,
            gatewayError,
            decision.failureKind,
          );

          if (!decision.retryable) {
            attempts.push({
              attemptIndex: attempts.length,
              provider: target.providerId,
              model: target.model,
              credentialLabel: credential.label,
              statusCode: gatewayError.upstreamStatus ?? gatewayError.status,
              latencyMs: attemptLatencyMs,
              ttftMs: null,
              errorCode: gatewayError.code,
              outcome: 'failed',
            });
            this.recordUsageSafe({
              params,
              providerId: target.providerId,
              resolvedModel: target.model,
              credentialLabel: credential.label,
              isStream: true,
              statusCode: gatewayError.status,
              errorCode: gatewayError.code,
              fallbackCount: targetIndex,
              latencyMs: this.now() - startedAtMs,
              ttftMs: null,
              traceJson: makeTraceJson(),
            });
            throw gatewayError;
          }

          this.logger.warn('upstream_stream_pre_first_byte_failed', {
            requestId: params.canonicalRequest.requestId,
            providerId: target.providerId,
            model: target.model,
            credentialLabel: credential.label,
            failureKind: decision.failureKind,
            statusCode: gatewayError.upstreamStatus ?? gatewayError.status,
            fallbackCount: targetIndex,
          });

          const willBreakProvider =
            (decision.failureKind === 'server_error' || decision.failureKind === 'timeout') &&
            serverErrorRetries >= decision.maxSameProviderRetries;
          attempts.push({
            attemptIndex: attempts.length,
            provider: target.providerId,
            model: target.model,
            credentialLabel: credential.label,
            statusCode: gatewayError.upstreamStatus ?? gatewayError.status,
            latencyMs: attemptLatencyMs,
            ttftMs: null,
            errorCode: gatewayError.code,
            outcome: willBreakProvider ? 'fallback_next' : 'rotated_key',
          });

          if (decision.failureKind === 'server_error' || decision.failureKind === 'timeout') {
            if (serverErrorRetries >= decision.maxSameProviderRetries) {
              break;
            }
            serverErrorRetries += 1;
          }
          continue;
        }

        // First-byte boundary crossed: NEVER retry or fallback past this point.
        const firstEventAtMs = this.now();
        const committedIterator = iterator;
        const committedProviderId = target.providerId;
        const committedProviderType = target.providerType;
        const committedModel = target.model;
        const committedLabel = credential.label;
        const committedFallbackCount = targetIndex;

        const wrapped = this.wrapCommittedStream({
          snapshot,
          keyPool: snapshot.keyPool,
          iterator: committedIterator,
          firstEvent,
          firstEventAtMs,
          startedAtMs,
          attemptStartMs,
          providerId: committedProviderId,
          providerType: committedProviderType,
          resolvedModel: committedModel,
          credentialLabel: committedLabel,
          fallbackCount: committedFallbackCount,
          params,
          traceContext: {
            endpoint,
            protocolMode: 'canonical_translation',
            requestedAlias,
            priorAttempts: attempts,
            toolNames,
          },
        });

        return {
          stream: wrapped.stream,
          providerId: committedProviderId,
          resolvedModel: committedModel,
          credentialLabel: committedLabel,
          fallbackCount: committedFallbackCount,
          getMetrics: wrapped.getMetrics,
        };
      }
      const lastAttempt = attempts[attempts.length - 1];
      if (lastAttempt && lastAttempt.outcome === 'rotated_key') {
        lastAttempt.outcome = 'fallback_next';
      }
    }

    const finalError = this.buildExhaustedError(lastError, route.targets.length);
    const lastAttempt = attempts[attempts.length - 1];
    if (
      lastAttempt &&
      (lastAttempt.outcome === 'rotated_key' || lastAttempt.outcome === 'fallback_next')
    ) {
      lastAttempt.outcome = 'failed';
    }
    this.recordUsageSafe({
      params,
      providerId: lastProviderId,
      resolvedModel: lastModel,
      credentialLabel: lastCredentialLabel,
      isStream: true,
      statusCode: finalError.status,
      errorCode: finalError.code,
      fallbackCount: Math.max(0, route.targets.length - 1),
      latencyMs: this.now() - startedAtMs,
      ttftMs: null,
      traceJson: makeTraceJson(),
    });
    throw finalError;
  }

  async executeAnthropicMessages(
    params: ExecuteAnthropicMessagesParams,
  ): Promise<AnthropicExecutionResult> {
    const startedAtMs = this.now();
    const snapshot = this.captureSnapshot();
    const endpoint: TraceEndpoint = '/v1/messages';
    const toolNames = extractSafeToolNames(params.rawPayload.tools);
    const route = this.resolveRouteByFieldsOrRecord(snapshot.router, {
      requestId: params.requestId,
      requestedModel: params.requestedModel,
      virtualKey: params.virtualKey,
      usageSource: params.usageSource,
      isStream: params.stream,
      startedAtMs,
      endpoint,
    });
    const attempts: RequestTraceAttempt[] = [];
    const requestedAlias = route.isAlias ? params.requestedModel : undefined;

    const makeTraceJson = (protocolMode: TraceProtocolMode, clientAborted?: boolean): string =>
      this.buildTraceJson({
        endpoint,
        protocolMode,
        requestedAlias,
        attempts,
        toolNames,
        clientAborted,
      });

    const recordUsage = (input: {
      providerId: string;
      resolvedModel: string;
      credentialLabel: string | null;
      statusCode: number;
      errorCode?: string | null;
      fallbackCount: number;
      latencyMs: number;
      ttftMs: number | null;
      usage?: CanonicalUsage;
      costUsd?: number;
      protocolMode?: TraceProtocolMode;
      clientAborted?: boolean;
    }): void => {
      if (!params.virtualKey) {
        return;
      }
      this.usageQueue.enqueue({
        requestId: params.requestId,
        virtualKeyId: params.virtualKey.id,
        requestedModel: params.requestedModel,
        resolvedProvider: input.providerId,
        resolvedModel: input.resolvedModel,
        credentialLabel: input.credentialLabel,
        isStream: params.stream,
        statusCode: input.statusCode,
        errorCode: input.errorCode ?? null,
        fallbackCount: input.fallbackCount,
        latencyMs: input.latencyMs,
        ttftMs: input.ttftMs,
        inputTokens: input.usage?.inputTokens ?? 0,
        outputTokens: input.usage?.outputTokens ?? 0,
        cacheReadTokens: input.usage?.cacheReadTokens ?? 0,
        cacheWriteTokens: input.usage?.cacheWriteTokens ?? 0,
        costUsd: input.costUsd ?? 0,
        source: params.usageSource ?? 'api',
        traceJson: makeTraceJson(input.protocolMode ?? 'native_passthrough', input.clientAborted),
        createdAt: this.now(),
      });
    };

    const fetchFn = this.fetchImpl ?? fetch;
    let parsedCanonical: CanonicalRequest | undefined;
    let lastError: GatewayError | undefined;
    let lastProviderId = route.targets[0]?.providerId ?? 'gateway';
    let lastModel = route.targets[0]?.model ?? params.requestedModel;
    let lastCredentialLabel: string | null = null;

    for (let targetIndex = 0; targetIndex < route.targets.length; targetIndex += 1) {
      const target = route.targets[targetIndex];
      if (!target) {
        continue;
      }
      const providerConfig = snapshot.config.providers[target.providerId];
      if (!providerConfig) {
        continue;
      }

      if (target.providerType === 'anthropic') {
        const triedLabels = new Set<string>();
        let serverErrorRetries = 0;

        while (true) {
          if (params.signal.aborted) {
            recordUsage({
              providerId: target.providerId,
              resolvedModel: target.model,
              credentialLabel: triedLabels.size === 0 ? null : lastCredentialLabel,
              statusCode: 499,
              errorCode: 'client_aborted',
              fallbackCount: targetIndex,
              latencyMs: this.now() - startedAtMs,
              ttftMs: null,
            });
            throw createClientAbortError(target.providerId, target.model);
          }

          const credential = snapshot.keyPool.acquireKey(target.providerId, triedLabels);
          if (!credential) {
            if (triedLabels.size === 0) {
              lastProviderId = target.providerId;
              lastModel = target.model;
              lastCredentialLabel = null;
            }
            if (!lastError) {
              lastError = new GatewayError({
                message: `No healthy API keys available for provider "${target.providerId}"`,
                status: 503,
                type: 'overloaded_error',
                code: 'no_available_keys',
                failureKind: 'no_available_keys',
                providerId: target.providerId,
                model: target.model,
              });
            }
            break;
          }

          triedLabels.add(credential.label);
          lastProviderId = target.providerId;
          lastModel = target.model;
          lastCredentialLabel = credential.label;

          const connectTimeoutMs = resolveProviderConnectTimeoutMs(
            providerConfig,
            snapshot.config.server,
          );
          const abortState = createAttemptAbortState(
            params.signal,
            connectTimeoutMs,
            params.stream ? undefined : snapshot.config.server.requestTimeoutMs,
          );
          let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

          const attemptStartMs = this.now();

          try {
            const upstreamBody: Record<string, unknown> = {
              ...params.rawPayload,
              model: target.model,
            };
            const response = await fetchFn(buildAnthropicUrl(providerConfig.baseUrl), {
              method: 'POST',
              headers: buildAnthropicPassthroughHeaders(
                providerConfig,
                credential.apiKey,
                params.clientHeaders,
                params.stream,
              ),
              body: JSON.stringify(upstreamBody),
              signal: abortState.controller.signal,
            });

            abortState.clearConnectTimer();

            if (!response.ok) {
              const bodyText = await readTextCapped(response, MAX_ERROR_BODY_BYTES);
              abortState.cleanup();
              throw mapAnthropicHttpError({
                status: response.status,
                bodyText,
                retryAfterHeader: response.headers.get('retry-after'),
                providerId: target.providerId,
                model: target.model,
                credentialLabel: credential.label,
              });
            }

            if (!params.stream) {
              const rawBody = await response.text();
              abortState.cleanup();

              let parsedBody: unknown;
              try {
                parsedBody = JSON.parse(rawBody);
              } catch (parseErr) {
                throw new GatewayError({
                  message: 'Anthropic returned invalid JSON response',
                  status: 502,
                  type: 'api_error',
                  code: 'upstream_invalid_json',
                  failureKind: 'server_error',
                  providerId: target.providerId,
                  model: target.model,
                  credentialLabel: credential.label,
                  cause: parseErr,
                });
              }

              const finishedAtMs = this.now();
              const latencyMs = finishedAtMs - startedAtMs;
              const attemptLatencyMs = finishedAtMs - attemptStartMs;
              const usage = extractAnthropicNonStreamUsageFromParsed(parsedBody);
              const costUsd = usage
                ? this.calculateCost(snapshot, 'anthropic', target.model, usage, target.providerId)
                : 0;
              snapshot.keyPool.recordSuccess(target.providerId, credential.label);
              attempts.push({
                attemptIndex: attempts.length,
                provider: target.providerId,
                model: target.model,
                credentialLabel: credential.label,
                statusCode: 200,
                latencyMs: attemptLatencyMs,
                ttftMs: attemptLatencyMs,
                errorCode: null,
                outcome: 'success',
              });
              recordUsage({
                providerId: target.providerId,
                resolvedModel: target.model,
                credentialLabel: credential.label,
                statusCode: 200,
                fallbackCount: targetIndex,
                latencyMs,
                ttftMs: latencyMs,
                usage,
                costUsd,
                protocolMode: 'native_passthrough',
              });

              return {
                mode: 'passthrough_json',
                rawBody,
                contentType: response.headers.get('content-type') ?? 'application/json',
                providerId: target.providerId,
                resolvedModel: target.model,
                credentialLabel: credential.label,
                fallbackCount: targetIndex,
                latencyMs,
                costUsd,
              };
            }

            if (!response.body) {
              abortState.cleanup();
              throw new GatewayError({
                message: 'Anthropic returned an empty streaming response body',
                status: 502,
                type: 'api_error',
                code: 'upstream_empty_body',
                failureKind: 'server_error',
                providerId: target.providerId,
                model: target.model,
                credentialLabel: credential.label,
              });
            }

            reader = response.body.getReader();
            const firstChunk = await reader.read();
            if (firstChunk.done) {
              throw new GatewayError({
                message: 'Upstream closed stream before emitting any events',
                status: 502,
                type: 'api_error',
                code: 'upstream_empty_stream',
                failureKind: 'server_error',
                providerId: target.providerId,
                model: target.model,
                credentialLabel: credential.label,
              });
            }

            const tap = new AnthropicSseUsageTap();
            const firstChunkAtMs = this.now();
            tap.feed(firstChunk.value, firstChunkAtMs);

            if (tap.sawError && !tap.sawMessageStart && !tap.sawContent) {
              throw mapAnthropicErrorPayload(
                tap.errorPayload ?? {},
                target.providerId,
                target.model,
                credential.label,
              );
            }

            // First-byte boundary crossed: NEVER retry or fallback past this point.
            const committedReader = reader;
            const committedAbortState = abortState;
            const committedKeyPool = snapshot.keyPool;
            const committedProviderId = target.providerId;
            const committedModel = target.model;
            const committedLabel = credential.label;
            const committedFallbackCount = targetIndex;
            const getNow = this.now;
            const updateKeyPoolWithError = (
              pool: KeyPool,
              provId: string,
              label: string,
              err: GatewayError,
              kind: string,
            ): void => {
              this.updateKeyPoolOnError(pool, provId, label, err, kind);
            };
            const encoder = new TextEncoder();

            let firstChunkEmitted = false;
            let completedCleanly = false;
            let statusCode = 200;
            let errorCode: string | null = null;
            let finalized = false;
            let finalizePromise: Promise<void> | null = null;
            let controllerClosed = false;

            const finalize = (): Promise<void> => {
              if (finalizePromise) {
                return finalizePromise;
              }
              finalized = true;
              params.signal.removeEventListener('abort', onClientAbort);

              finalizePromise = (async () => {
                committedAbortState.cleanup();
                tap.finish(getNow());

                try {
                  await committedReader.cancel();
                } catch {
                  // Ignore cancel errors during teardown.
                }
                try {
                  committedReader.releaseLock();
                } catch {
                  // Ignore already released lock.
                }

                if (tap.sawError && errorCode === null) {
                  statusCode = 502;
                  errorCode = 'upstream_stream_error';
                }
                if (completedCleanly && !params.signal.aborted && errorCode === null) {
                  committedKeyPool.recordSuccess(committedProviderId, committedLabel);
                }
                if ((!completedCleanly || params.signal.aborted) && errorCode === null) {
                  statusCode = 499;
                  errorCode = 'client_aborted';
                }

                const finishedAtMs = getNow();
                const latencyMs = finishedAtMs - startedAtMs;
                const ttftMs = (tap.firstTokenAtMs ?? firstChunkAtMs) - startedAtMs;
                const costUsd = tap.usage
                  ? this.calculateCost(
                      snapshot,
                      'anthropic',
                      committedModel,
                      tap.usage,
                      committedProviderId,
                    )
                  : 0;
                const aborted = statusCode === 499 || params.signal.aborted;
                attempts.push({
                  attemptIndex: attempts.length,
                  provider: committedProviderId,
                  model: committedModel,
                  credentialLabel: committedLabel,
                  statusCode,
                  latencyMs: finishedAtMs - attemptStartMs,
                  ttftMs: (tap.firstTokenAtMs ?? firstChunkAtMs) - attemptStartMs,
                  errorCode,
                  outcome: aborted ? 'aborted' : errorCode === null ? 'success' : 'failed',
                });

                recordUsage({
                  providerId: committedProviderId,
                  resolvedModel: committedModel,
                  credentialLabel: committedLabel,
                  statusCode,
                  errorCode,
                  fallbackCount: committedFallbackCount,
                  latencyMs,
                  ttftMs,
                  usage: tap.usage,
                  costUsd,
                  protocolMode: 'native_passthrough',
                  clientAborted: aborted || undefined,
                });
              })();

              return finalizePromise;
            };

            const onClientAbort = (): void => {
              if (!completedCleanly && errorCode === null) {
                statusCode = 499;
                errorCode = 'client_aborted';
              }
              void finalize();
            };

            params.signal.addEventListener('abort', onClientAbort, { once: true });
            if (params.signal.aborted) {
              onClientAbort();
            }

            const body = new ReadableStream<Uint8Array>({
              async pull(controller) {
                if (controllerClosed || finalized) {
                  if (!controllerClosed) {
                    controllerClosed = true;
                    controller.close();
                  }
                  return;
                }
                if (params.signal.aborted) {
                  controllerClosed = true;
                  await finalize();
                  controller.close();
                  return;
                }

                if (!firstChunkEmitted) {
                  firstChunkEmitted = true;
                  controller.enqueue(firstChunk.value);
                  return;
                }

                try {
                  const step = await committedReader.read();
                  if (params.signal.aborted) {
                    controllerClosed = true;
                    await finalize();
                    controller.close();
                    return;
                  }
                  if (step.done) {
                    completedCleanly = true;
                    controllerClosed = true;
                    await finalize();
                    controller.close();
                    return;
                  }
                  tap.feed(step.value, getNow());
                  controller.enqueue(step.value);
                } catch (streamError) {
                  if (controllerClosed) {
                    return;
                  }
                  controllerClosed = true;
                  if (isClientAbortError(streamError, params.signal)) {
                    statusCode = 499;
                    errorCode = 'client_aborted';
                    await finalize();
                    controller.close();
                    return;
                  }

                  const normalized = normalizeTransportError(
                    streamError,
                    params.signal,
                    committedAbortState.didTimeout(),
                    committedProviderId,
                    committedModel,
                    committedLabel,
                  );
                  statusCode = normalized.status;
                  errorCode = normalized.code;
                  const errDecision = classifyRetryability(normalized, params.signal);
                  updateKeyPoolWithError(
                    committedKeyPool,
                    committedProviderId,
                    committedLabel,
                    normalized,
                    errDecision.failureKind,
                  );
                  await finalize();
                  const errFrame = `event: error\ndata: ${JSON.stringify(
                    buildAnthropicErrorPayload(normalized.status, {
                      message: normalized.message,
                      type: normalized.type,
                      code: normalized.code,
                    }),
                  )}\n\n`;
                  controller.enqueue(encoder.encode(errFrame));
                  controller.close();
                }
              },
              async cancel() {
                controllerClosed = true;
                if (!completedCleanly && errorCode === null) {
                  statusCode = 499;
                  errorCode = 'client_aborted';
                }
                await finalize();
              },
            });

            return {
              mode: 'passthrough_stream',
              body,
              providerId: committedProviderId,
              resolvedModel: committedModel,
              credentialLabel: committedLabel,
              fallbackCount: committedFallbackCount,
            };
          } catch (error) {
            if (reader) {
              try {
                await reader.cancel();
              } catch {
                // Ignore cancel errors during pre-first-byte retry.
              }
              try {
                reader.releaseLock();
              } catch {
                // Ignore already released lock.
              }
            }
            abortState.cleanup();

            const attemptLatencyMs = this.now() - attemptStartMs;
            const normalized = normalizeTransportError(
              error,
              params.signal,
              abortState.didTimeout(),
              target.providerId,
              target.model,
              credential.label,
            );
            const decision = classifyRetryability(normalized, params.signal);
            if (decision.failureKind === 'client_abort') {
              attempts.push({
                attemptIndex: attempts.length,
                provider: target.providerId,
                model: target.model,
                credentialLabel: credential.label,
                statusCode: 499,
                latencyMs: attemptLatencyMs,
                ttftMs: null,
                errorCode: 'client_aborted',
                outcome: 'aborted',
              });
              recordUsage({
                providerId: target.providerId,
                resolvedModel: target.model,
                credentialLabel: credential.label,
                statusCode: 499,
                errorCode: 'client_aborted',
                fallbackCount: targetIndex,
                latencyMs: this.now() - startedAtMs,
                ttftMs: null,
                protocolMode: 'native_passthrough',
                clientAborted: true,
              });
              throw createClientAbortError(target.providerId, target.model);
            }

            lastError = normalized;
            this.updateKeyPoolOnError(
              snapshot.keyPool,
              target.providerId,
              credential.label,
              normalized,
              decision.failureKind,
            );

            if (!decision.retryable) {
              attempts.push({
                attemptIndex: attempts.length,
                provider: target.providerId,
                model: target.model,
                credentialLabel: credential.label,
                statusCode: normalized.upstreamStatus ?? normalized.status,
                latencyMs: attemptLatencyMs,
                ttftMs: null,
                errorCode: normalized.code,
                outcome: 'failed',
              });
              recordUsage({
                providerId: target.providerId,
                resolvedModel: target.model,
                credentialLabel: credential.label,
                statusCode: normalized.status,
                errorCode: normalized.code,
                fallbackCount: targetIndex,
                latencyMs: this.now() - startedAtMs,
                ttftMs: null,
                protocolMode: 'native_passthrough',
              });
              throw normalized;
            }

            this.logger.warn('upstream_anthropic_passthrough_failed_retrying', {
              requestId: params.requestId,
              providerId: target.providerId,
              model: target.model,
              credentialLabel: credential.label,
              failureKind: decision.failureKind,
              statusCode: normalized.upstreamStatus ?? normalized.status,
              fallbackCount: targetIndex,
            });

            const willBreakProvider =
              (decision.failureKind === 'server_error' || decision.failureKind === 'timeout') &&
              serverErrorRetries >= decision.maxSameProviderRetries;
            attempts.push({
              attemptIndex: attempts.length,
              provider: target.providerId,
              model: target.model,
              credentialLabel: credential.label,
              statusCode: normalized.upstreamStatus ?? normalized.status,
              latencyMs: attemptLatencyMs,
              ttftMs: null,
              errorCode: normalized.code,
              outcome: willBreakProvider ? 'fallback_next' : 'rotated_key',
            });

            if (decision.failureKind === 'server_error' || decision.failureKind === 'timeout') {
              if (serverErrorRetries >= decision.maxSameProviderRetries) {
                break;
              }
              serverErrorRetries += 1;
            }
          }
        }
        const lastPassAttempt = attempts[attempts.length - 1];
        if (lastPassAttempt && lastPassAttempt.outcome === 'rotated_key') {
          lastPassAttempt.outcome = 'fallback_next';
        }
        continue;
      }

      // Branch 2: Cross-provider translation via Canonical IR
      if (!parsedCanonical) {
        try {
          parsedCanonical = parseAnthropicMessagesRequest(
            params.rawPayload,
            params.requestId,
          ).canonicalRequest;
        } catch (parseError) {
          const gatewayError =
            parseError instanceof GatewayError
              ? parseError
              : normalizeUnexpectedError(parseError, target.providerId, target.model);
          recordUsage({
            providerId: target.providerId,
            resolvedModel: target.model,
            credentialLabel: null,
            statusCode: gatewayError.status,
            errorCode: gatewayError.code,
            fallbackCount: targetIndex,
            latencyMs: this.now() - startedAtMs,
            ttftMs: null,
          });
          throw gatewayError;
        }
      }

      const executeParams: ExecuteParams = {
        canonicalRequest: parsedCanonical,
        requestedModel: params.requestedModel,
        virtualKey: params.virtualKey,
        usageSource: params.usageSource,
        signal: params.signal,
      };

      const adapter = this.getAdapterOrRecord(
        target.providerType,
        target.providerId,
        target.model,
        executeParams,
        params.stream,
        startedAtMs,
        targetIndex,
      );

      const triedLabels = new Set<string>();
      let serverErrorRetries = 0;

      while (true) {
        if (params.signal.aborted) {
          recordUsage({
            providerId: target.providerId,
            resolvedModel: target.model,
            credentialLabel: triedLabels.size === 0 ? null : lastCredentialLabel,
            statusCode: 499,
            errorCode: 'client_aborted',
            fallbackCount: targetIndex,
            latencyMs: this.now() - startedAtMs,
            ttftMs: null,
          });
          throw createClientAbortError(target.providerId, target.model);
        }

        const credential = snapshot.keyPool.acquireKey(target.providerId, triedLabels);
        if (!credential) {
          if (triedLabels.size === 0) {
            lastProviderId = target.providerId;
            lastModel = target.model;
            lastCredentialLabel = null;
          }
          if (!lastError) {
            lastError = new GatewayError({
              message: `No healthy API keys available for provider "${target.providerId}"`,
              status: 503,
              type: 'overloaded_error',
              code: 'no_available_keys',
              failureKind: 'no_available_keys',
              providerId: target.providerId,
              model: target.model,
            });
          }
          break;
        }

        triedLabels.add(credential.label);
        lastProviderId = target.providerId;
        lastModel = target.model;
        lastCredentialLabel = credential.label;

        const targetRequest: CanonicalRequest = {
          ...parsedCanonical,
          model: target.model,
          stream: params.stream,
        };
        const attemptStartMs = this.now();

        if (!params.stream) {
          try {
            const response = await adapter.invoke(targetRequest, {
              providerId: target.providerId,
              providerConfig,
              credential,
              serverConfig: snapshot.config.server,
              signal: params.signal,
              fetchImpl: this.fetchImpl,
            });

            const finishedAtMs = this.now();
            const latencyMs = finishedAtMs - startedAtMs;
            const attemptLatencyMs = finishedAtMs - attemptStartMs;
            snapshot.keyPool.recordSuccess(target.providerId, credential.label);
            const costUsd = this.calculateCost(
              snapshot,
              target.providerType,
              target.model,
              response.usage,
              target.providerId,
            );
            attempts.push({
              attemptIndex: attempts.length,
              provider: target.providerId,
              model: target.model,
              credentialLabel: credential.label,
              statusCode: 200,
              latencyMs: attemptLatencyMs,
              ttftMs: attemptLatencyMs,
              errorCode: null,
              outcome: 'success',
            });
            recordUsage({
              providerId: target.providerId,
              resolvedModel: target.model,
              credentialLabel: credential.label,
              statusCode: 200,
              fallbackCount: targetIndex,
              latencyMs,
              ttftMs: latencyMs,
              usage: response.usage,
              costUsd,
              protocolMode: 'canonical_translation',
            });

            return {
              mode: 'canonical_json',
              response,
              providerId: target.providerId,
              resolvedModel: target.model,
              credentialLabel: credential.label,
              fallbackCount: targetIndex,
              latencyMs,
              costUsd,
            };
          } catch (error) {
            const attemptLatencyMs = this.now() - attemptStartMs;
            const decision = classifyRetryability(error, params.signal);
            if (decision.failureKind === 'client_abort') {
              attempts.push({
                attemptIndex: attempts.length,
                provider: target.providerId,
                model: target.model,
                credentialLabel: credential.label,
                statusCode: 499,
                latencyMs: attemptLatencyMs,
                ttftMs: null,
                errorCode: 'client_aborted',
                outcome: 'aborted',
              });
              recordUsage({
                providerId: target.providerId,
                resolvedModel: target.model,
                credentialLabel: credential.label,
                statusCode: 499,
                errorCode: 'client_aborted',
                fallbackCount: targetIndex,
                latencyMs: this.now() - startedAtMs,
                ttftMs: null,
                protocolMode: 'canonical_translation',
                clientAborted: true,
              });
              throw createClientAbortError(target.providerId, target.model);
            }

            const gatewayError = normalizeUnexpectedError(error, target.providerId, target.model);
            lastError = gatewayError;
            this.updateKeyPoolOnError(
              snapshot.keyPool,
              target.providerId,
              credential.label,
              gatewayError,
              decision.failureKind,
            );

            if (!decision.retryable) {
              attempts.push({
                attemptIndex: attempts.length,
                provider: target.providerId,
                model: target.model,
                credentialLabel: credential.label,
                statusCode: gatewayError.upstreamStatus ?? gatewayError.status,
                latencyMs: attemptLatencyMs,
                ttftMs: null,
                errorCode: gatewayError.code,
                outcome: 'failed',
              });
              recordUsage({
                providerId: target.providerId,
                resolvedModel: target.model,
                credentialLabel: credential.label,
                statusCode: gatewayError.status,
                errorCode: gatewayError.code,
                fallbackCount: targetIndex,
                latencyMs: this.now() - startedAtMs,
                ttftMs: null,
                protocolMode: 'canonical_translation',
              });
              throw gatewayError;
            }

            const willBreakProvider =
              (decision.failureKind === 'server_error' || decision.failureKind === 'timeout') &&
              serverErrorRetries >= decision.maxSameProviderRetries;
            attempts.push({
              attemptIndex: attempts.length,
              provider: target.providerId,
              model: target.model,
              credentialLabel: credential.label,
              statusCode: gatewayError.upstreamStatus ?? gatewayError.status,
              latencyMs: attemptLatencyMs,
              ttftMs: null,
              errorCode: gatewayError.code,
              outcome: willBreakProvider ? 'fallback_next' : 'rotated_key',
            });

            if (decision.failureKind === 'server_error' || decision.failureKind === 'timeout') {
              if (serverErrorRetries >= decision.maxSameProviderRetries) {
                break;
              }
              serverErrorRetries += 1;
            }
          }
          continue;
        }

        // Branch 2 streaming
        let iterator: AsyncIterator<CanonicalStreamEvent> | undefined;
        let firstEvent: CanonicalStreamEvent;

        try {
          const rawStream = await adapter.invokeStream(targetRequest, {
            providerId: target.providerId,
            providerConfig,
            credential,
            serverConfig: snapshot.config.server,
            signal: params.signal,
            fetchImpl: this.fetchImpl,
          });

          iterator = rawStream[Symbol.asyncIterator]();
          const first = await iterator.next();

          if (first.done) {
            throw new GatewayError({
              message: 'Upstream closed stream before emitting any events',
              status: 502,
              type: 'api_error',
              code: 'upstream_empty_stream',
              failureKind: 'server_error',
              providerId: target.providerId,
              model: target.model,
              credentialLabel: credential.label,
            });
          }

          if (first.value.type === 'error') {
            throw new GatewayError({
              message: first.value.message,
              status: 502,
              type: 'api_error',
              code: first.value.code,
              failureKind: 'server_error',
              providerId: target.providerId,
              model: target.model,
              credentialLabel: credential.label,
            });
          }

          firstEvent = first.value;
        } catch (error) {
          if (iterator) {
            try {
              await iterator.return?.();
            } catch {
              // Ignore teardown errors during pre-first-byte retry.
            }
          }

          const attemptLatencyMs = this.now() - attemptStartMs;
          const decision = classifyRetryability(error, params.signal);
          if (decision.failureKind === 'client_abort') {
            attempts.push({
              attemptIndex: attempts.length,
              provider: target.providerId,
              model: target.model,
              credentialLabel: credential.label,
              statusCode: 499,
              latencyMs: attemptLatencyMs,
              ttftMs: null,
              errorCode: 'client_aborted',
              outcome: 'aborted',
            });
            recordUsage({
              providerId: target.providerId,
              resolvedModel: target.model,
              credentialLabel: credential.label,
              statusCode: 499,
              errorCode: 'client_aborted',
              fallbackCount: targetIndex,
              latencyMs: this.now() - startedAtMs,
              ttftMs: null,
              protocolMode: 'canonical_translation',
              clientAborted: true,
            });
            throw createClientAbortError(target.providerId, target.model);
          }

          const gatewayError = normalizeUnexpectedError(error, target.providerId, target.model);
          lastError = gatewayError;
          this.updateKeyPoolOnError(
            snapshot.keyPool,
            target.providerId,
            credential.label,
            gatewayError,
            decision.failureKind,
          );

          if (!decision.retryable) {
            attempts.push({
              attemptIndex: attempts.length,
              provider: target.providerId,
              model: target.model,
              credentialLabel: credential.label,
              statusCode: gatewayError.upstreamStatus ?? gatewayError.status,
              latencyMs: attemptLatencyMs,
              ttftMs: null,
              errorCode: gatewayError.code,
              outcome: 'failed',
            });
            recordUsage({
              providerId: target.providerId,
              resolvedModel: target.model,
              credentialLabel: credential.label,
              statusCode: gatewayError.status,
              errorCode: gatewayError.code,
              fallbackCount: targetIndex,
              latencyMs: this.now() - startedAtMs,
              ttftMs: null,
              protocolMode: 'canonical_translation',
            });
            throw gatewayError;
          }

          const willBreakProvider =
            (decision.failureKind === 'server_error' || decision.failureKind === 'timeout') &&
            serverErrorRetries >= decision.maxSameProviderRetries;
          attempts.push({
            attemptIndex: attempts.length,
            provider: target.providerId,
            model: target.model,
            credentialLabel: credential.label,
            statusCode: gatewayError.upstreamStatus ?? gatewayError.status,
            latencyMs: attemptLatencyMs,
            ttftMs: null,
            errorCode: gatewayError.code,
            outcome: willBreakProvider ? 'fallback_next' : 'rotated_key',
          });

          if (decision.failureKind === 'server_error' || decision.failureKind === 'timeout') {
            if (serverErrorRetries >= decision.maxSameProviderRetries) {
              break;
            }
            serverErrorRetries += 1;
          }
          continue;
        }

        const wrapped = this.wrapCommittedStream({
          snapshot,
          keyPool: snapshot.keyPool,
          iterator,
          firstEvent,
          firstEventAtMs: this.now(),
          startedAtMs,
          attemptStartMs,
          providerId: target.providerId,
          providerType: target.providerType,
          resolvedModel: target.model,
          credentialLabel: credential.label,
          fallbackCount: targetIndex,
          params: executeParams,
          traceContext: {
            endpoint,
            protocolMode: 'canonical_translation',
            requestedAlias,
            priorAttempts: attempts,
            toolNames,
          },
        });

        return {
          mode: 'canonical_stream',
          stream: wrapped.stream,
          providerId: target.providerId,
          resolvedModel: target.model,
          credentialLabel: credential.label,
          fallbackCount: targetIndex,
          getMetrics: wrapped.getMetrics,
        };
      }
    }

    const finalError = this.buildExhaustedError(lastError, route.targets.length);
    recordUsage({
      providerId: lastProviderId,
      resolvedModel: lastModel,
      credentialLabel: lastCredentialLabel,
      statusCode: finalError.status,
      errorCode: finalError.code,
      fallbackCount: Math.max(0, route.targets.length - 1),
      latencyMs: this.now() - startedAtMs,
      ttftMs: null,
    });
    throw finalError;
  }

  async executeAnthropicCountTokens(
    params: ExecuteAnthropicCountTokensParams,
  ): Promise<AnthropicCountTokensResult> {
    const snapshot = this.captureSnapshot();
    const route = snapshot.router.resolveRoute(params.requestedModel, params.virtualKey);
    const target = route.targets[0];
    if (!target) {
      throw new GatewayError({
        message: 'No upstream targets available for requested model',
        status: 503,
        type: 'overloaded_error',
        code: 'no_available_keys',
        failureKind: 'no_available_keys',
      });
    }

    if (target.providerType !== 'anthropic') {
      return {
        mode: 'heuristic',
        inputTokens: estimateAnthropicInputTokens(params.rawPayload),
        providerId: target.providerId,
        resolvedModel: target.model,
      };
    }

    const providerConfig = snapshot.config.providers[target.providerId];
    if (!providerConfig) {
      throw new GatewayError({
        message: `Provider "${target.providerId}" is not configured`,
        status: 503,
        type: 'overloaded_error',
        code: 'no_available_keys',
        failureKind: 'no_available_keys',
      });
    }

    const fetchFn = this.fetchImpl ?? fetch;
    const triedLabels = new Set<string>();
    let serverErrorRetries = 0;
    let lastError: GatewayError | undefined;

    while (true) {
      if (params.signal.aborted) {
        throw createClientAbortError(target.providerId, target.model);
      }

      const credential = snapshot.keyPool.acquireKey(target.providerId, triedLabels);
      if (!credential) {
        throw this.buildExhaustedError(lastError, 1);
      }
      triedLabels.add(credential.label);

      const connectTimeoutMs = resolveProviderConnectTimeoutMs(
        providerConfig,
        snapshot.config.server,
      );
      const abortState = createAttemptAbortState(
        params.signal,
        connectTimeoutMs,
        snapshot.config.server.requestTimeoutMs,
      );

      try {
        const response = await fetchFn(buildAnthropicCountTokensUrl(providerConfig.baseUrl), {
          method: 'POST',
          headers: buildAnthropicPassthroughHeaders(
            providerConfig,
            credential.apiKey,
            params.clientHeaders,
            false,
          ),
          body: JSON.stringify({
            ...params.rawPayload,
            model: target.model,
          }),
          signal: abortState.controller.signal,
        });

        abortState.clearConnectTimer();

        if (!response.ok) {
          const bodyText = await readTextCapped(response, MAX_ERROR_BODY_BYTES);
          throw mapAnthropicHttpError({
            status: response.status,
            bodyText,
            retryAfterHeader: response.headers.get('retry-after'),
            providerId: target.providerId,
            model: target.model,
            credentialLabel: credential.label,
          });
        }

        let parsed: unknown;
        try {
          parsed = await response.json();
        } catch (parseErr) {
          throw new GatewayError({
            message: 'Anthropic count_tokens returned invalid JSON response',
            status: 502,
            type: 'api_error',
            code: 'upstream_invalid_json',
            failureKind: 'server_error',
            providerId: target.providerId,
            model: target.model,
            credentialLabel: credential.label,
            cause: parseErr,
          });
        }

        if (!isRecord(parsed)) {
          throw new GatewayError({
            message: 'Anthropic count_tokens returned malformed JSON response',
            status: 502,
            type: 'api_error',
            code: 'upstream_invalid_response',
            failureKind: 'server_error',
            providerId: target.providerId,
            model: target.model,
            credentialLabel: credential.label,
          });
        }

        snapshot.keyPool.recordSuccess(target.providerId, credential.label);
        return {
          mode: 'upstream',
          body: parsed,
          providerId: target.providerId,
          resolvedModel: target.model,
        };
      } catch (error) {
        const normalized = normalizeTransportError(
          error,
          params.signal,
          abortState.didTimeout(),
          target.providerId,
          target.model,
          credential.label,
        );
        const decision = classifyRetryability(normalized, params.signal);
        if (decision.failureKind === 'client_abort') {
          throw createClientAbortError(target.providerId, target.model);
        }

        lastError = normalized;
        this.updateKeyPoolOnError(
          snapshot.keyPool,
          target.providerId,
          credential.label,
          normalized,
          decision.failureKind,
        );

        if (!decision.retryable) {
          throw normalized;
        }

        if (decision.failureKind === 'server_error' || decision.failureKind === 'timeout') {
          if (serverErrorRetries >= decision.maxSameProviderRetries) {
            throw this.buildExhaustedError(lastError, 1);
          }
          serverErrorRetries += 1;
        }
      } finally {
        abortState.cleanup();
      }
    }
  }

  async executeOpenAIResponses(
    params: ExecuteOpenAIResponsesParams,
  ): Promise<OpenAIResponsesExecutionResult> {
    const startedAtMs = this.now();
    const snapshot = this.captureSnapshot();
    const endpoint: TraceEndpoint = '/v1/responses';
    const toolNames = extractSafeToolNames(params.rawPayload.tools);
    const route = this.resolveRouteByFieldsOrRecord(snapshot.router, {
      requestId: params.requestId,
      requestedModel: params.requestedModel,
      virtualKey: params.virtualKey,
      usageSource: params.usageSource,
      isStream: params.stream,
      startedAtMs,
      endpoint,
    });
    const attempts: RequestTraceAttempt[] = [];
    const requestedAlias = route.isAlias ? params.requestedModel : undefined;

    const recordUsage = (input: {
      providerId: string;
      resolvedModel: string;
      credentialLabel: string | null;
      statusCode: number;
      errorCode?: string | null;
      fallbackCount: number;
      latencyMs: number;
      ttftMs: number | null;
      usage?: CanonicalUsage;
      costUsd?: number;
      clientAborted?: boolean;
    }): void => {
      if (!params.virtualKey) {
        return;
      }
      this.usageQueue.enqueue({
        requestId: params.requestId,
        virtualKeyId: params.virtualKey.id,
        requestedModel: params.requestedModel,
        resolvedProvider: input.providerId,
        resolvedModel: input.resolvedModel,
        credentialLabel: input.credentialLabel,
        isStream: params.stream,
        statusCode: input.statusCode,
        errorCode: input.errorCode ?? null,
        fallbackCount: input.fallbackCount,
        latencyMs: input.latencyMs,
        ttftMs: input.ttftMs,
        inputTokens: input.usage?.inputTokens ?? 0,
        outputTokens: input.usage?.outputTokens ?? 0,
        cacheReadTokens: input.usage?.cacheReadTokens ?? 0,
        cacheWriteTokens: input.usage?.cacheWriteTokens ?? 0,
        costUsd: input.costUsd ?? 0,
        source: params.usageSource ?? 'api',
        traceJson: this.buildTraceJson({
          endpoint,
          protocolMode: 'native_passthrough',
          requestedAlias,
          attempts,
          toolNames,
          clientAborted: input.clientAborted,
        }),
        createdAt: this.now(),
      });
    };

    const fetchFn = this.fetchImpl ?? fetch;
    let lastError: GatewayError | undefined;
    let unsupportedError: GatewayError | undefined;
    let lastProviderId = route.targets[0]?.providerId ?? 'gateway';
    let lastModel = route.targets[0]?.model ?? params.requestedModel;
    let lastCredentialLabel: string | null = null;

    for (let targetIndex = 0; targetIndex < route.targets.length; targetIndex += 1) {
      const target = route.targets[targetIndex];
      if (!target) {
        continue;
      }
      const providerConfig = snapshot.config.providers[target.providerId];
      if (!providerConfig) {
        continue;
      }

      const effectiveProvider = snapshot.providers?.get(target.providerId);
      if (
        !isProviderSupportedForResponses(
          target.providerType,
          target.providerId,
          effectiveProvider?.presetId,
        )
      ) {
        if (!unsupportedError) {
          unsupportedError = new GatewayError({
            message: `Provider "${target.providerId}" (${effectiveProvider?.presetId === 'host-cli-bridge' ? 'host-cli-bridge' : target.providerType}) does not support /v1/responses`,
            status: 400,
            type: 'invalid_request_error',
            code: 'unsupported_provider_for_responses',
            param: 'model',
            failureKind: 'client_error',
            providerId: target.providerId,
            model: target.model,
          });
        }
        continue;
      }

      const triedLabels = new Set<string>();
      let serverErrorRetries = 0;

      while (true) {
        if (params.signal.aborted) {
          recordUsage({
            providerId: target.providerId,
            resolvedModel: target.model,
            credentialLabel: triedLabels.size === 0 ? null : lastCredentialLabel,
            statusCode: 499,
            errorCode: 'client_aborted',
            fallbackCount: targetIndex,
            latencyMs: this.now() - startedAtMs,
            ttftMs: null,
          });
          throw createClientAbortError(target.providerId, target.model);
        }

        const credential = snapshot.keyPool.acquireKey(target.providerId, triedLabels);
        if (!credential) {
          if (triedLabels.size === 0) {
            lastProviderId = target.providerId;
            lastModel = target.model;
            lastCredentialLabel = null;
          }
          if (!lastError) {
            lastError = new GatewayError({
              message: `No healthy API keys available for provider "${target.providerId}"`,
              status: 503,
              type: 'api_error',
              code: 'no_available_keys',
              failureKind: 'no_available_keys',
              providerId: target.providerId,
              model: target.model,
            });
          }
          break;
        }

        triedLabels.add(credential.label);
        lastProviderId = target.providerId;
        lastModel = target.model;
        lastCredentialLabel = credential.label;

        const connectTimeoutMs = resolveProviderConnectTimeoutMs(
          providerConfig,
          snapshot.config.server,
        );
        const abortState = createAttemptAbortState(
          params.signal,
          connectTimeoutMs,
          params.stream ? undefined : snapshot.config.server.requestTimeoutMs,
        );
        let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

        const attemptStartMs = this.now();

        try {
          const upstreamBody: Record<string, unknown> = {
            ...params.rawPayload,
            model: target.model,
          };
          const response = await fetchFn(buildOpenAIResponsesUrl(providerConfig.baseUrl), {
            method: 'POST',
            headers: buildOpenAIResponsesHeaders(providerConfig, credential.apiKey, params.stream),
            body: JSON.stringify(upstreamBody),
            signal: abortState.controller.signal,
          });

          abortState.clearConnectTimer();

          if (!response.ok) {
            const bodyText = await readTextCapped(response, MAX_ERROR_BODY_BYTES);
            abortState.cleanup();
            throw mapUpstreamHttpError({
              status: response.status,
              bodyText,
              retryAfterHeader: response.headers.get('retry-after'),
              providerId: target.providerId,
              model: target.model,
              credentialLabel: credential.label,
            });
          }

          if (!params.stream) {
            const rawBody = await response.text();
            abortState.cleanup();

            let parsedBody: unknown;
            try {
              parsedBody = JSON.parse(rawBody);
            } catch (parseErr) {
              throw new GatewayError({
                message: 'Upstream returned invalid JSON response',
                status: 502,
                type: 'api_error',
                code: 'upstream_invalid_json',
                failureKind: 'server_error',
                providerId: target.providerId,
                model: target.model,
                credentialLabel: credential.label,
                cause: parseErr,
              });
            }

            const finishedAtMs = this.now();
            const latencyMs = finishedAtMs - startedAtMs;
            const attemptLatencyMs = finishedAtMs - attemptStartMs;
            const usage = extractOpenAIResponsesNonStreamUsageFromParsed(parsedBody);
            const costUsd = usage
              ? this.calculateCost(
                  snapshot,
                  target.providerType,
                  target.model,
                  usage,
                  target.providerId,
                )
              : 0;
            snapshot.keyPool.recordSuccess(target.providerId, credential.label);
            attempts.push({
              attemptIndex: attempts.length,
              provider: target.providerId,
              model: target.model,
              credentialLabel: credential.label,
              statusCode: 200,
              latencyMs: attemptLatencyMs,
              ttftMs: attemptLatencyMs,
              errorCode: null,
              outcome: 'success',
            });
            recordUsage({
              providerId: target.providerId,
              resolvedModel: target.model,
              credentialLabel: credential.label,
              statusCode: 200,
              fallbackCount: targetIndex,
              latencyMs,
              ttftMs: latencyMs,
              usage,
              costUsd,
            });

            return {
              mode: 'passthrough_json',
              rawBody,
              contentType: response.headers.get('content-type') ?? 'application/json',
              providerId: target.providerId,
              resolvedModel: target.model,
              credentialLabel: credential.label,
              fallbackCount: targetIndex,
              latencyMs,
              costUsd,
            };
          }

          if (!response.body) {
            abortState.cleanup();
            throw new GatewayError({
              message: 'Upstream returned an empty streaming response body',
              status: 502,
              type: 'api_error',
              code: 'upstream_empty_body',
              failureKind: 'server_error',
              providerId: target.providerId,
              model: target.model,
              credentialLabel: credential.label,
            });
          }

          reader = response.body.getReader();
          const firstChunk = await reader.read();
          if (firstChunk.done) {
            throw new GatewayError({
              message: 'Upstream closed stream before emitting any events',
              status: 502,
              type: 'api_error',
              code: 'upstream_empty_stream',
              failureKind: 'server_error',
              providerId: target.providerId,
              model: target.model,
              credentialLabel: credential.label,
            });
          }

          const tap = new OpenAIResponsesSseUsageTap();
          const firstChunkAtMs = this.now();
          tap.feed(firstChunk.value, firstChunkAtMs);

          if (tap.sawError && !tap.sawResponseCreated && !tap.sawContent) {
            throw mapOpenAIResponsesErrorPayload(
              tap.errorPayload ?? {},
              target.providerId,
              target.model,
              credential.label,
            );
          }

          // First-byte boundary crossed: NEVER retry or fallback past this point.
          const committedReader = reader;
          const committedAbortState = abortState;
          const committedKeyPool = snapshot.keyPool;
          const committedProviderId = target.providerId;
          const committedProviderType = target.providerType;
          const committedModel = target.model;
          const committedLabel = credential.label;
          const committedFallbackCount = targetIndex;
          const getNow = this.now;
          const updateKeyPoolWithError = (
            pool: KeyPool,
            provId: string,
            label: string,
            err: GatewayError,
            kind: string,
          ): void => {
            this.updateKeyPoolOnError(pool, provId, label, err, kind);
          };
          const encoder = new TextEncoder();

          let firstChunkEmitted = false;
          let completedCleanly = false;
          let statusCode = 200;
          let errorCode: string | null = null;
          let finalized = false;
          let finalizePromise: Promise<void> | null = null;
          let controllerClosed = false;

          const finalize = (): Promise<void> => {
            if (finalizePromise) {
              return finalizePromise;
            }
            finalized = true;
            params.signal.removeEventListener('abort', onClientAbort);

            finalizePromise = (async () => {
              committedAbortState.cleanup();
              tap.finish(getNow());

              try {
                await committedReader.cancel();
              } catch {
                // Ignore cancel errors during teardown.
              }
              try {
                committedReader.releaseLock();
              } catch {
                // Ignore already released lock.
              }

              if (tap.sawError && errorCode === null) {
                statusCode = 502;
                errorCode = 'upstream_stream_error';
              }
              if (completedCleanly && !params.signal.aborted && errorCode === null) {
                committedKeyPool.recordSuccess(committedProviderId, committedLabel);
              }
              if ((!completedCleanly || params.signal.aborted) && errorCode === null) {
                statusCode = 499;
                errorCode = 'client_aborted';
              }

              const finishedAtMs = getNow();
              const latencyMs = finishedAtMs - startedAtMs;
              const ttftMs = (tap.firstTokenAtMs ?? firstChunkAtMs) - startedAtMs;
              const costUsd = tap.usage
                ? this.calculateCost(
                    snapshot,
                    committedProviderType,
                    committedModel,
                    tap.usage,
                    committedProviderId,
                  )
                : 0;
              const aborted = statusCode === 499 || params.signal.aborted;
              attempts.push({
                attemptIndex: attempts.length,
                provider: committedProviderId,
                model: committedModel,
                credentialLabel: committedLabel,
                statusCode,
                latencyMs: finishedAtMs - attemptStartMs,
                ttftMs: (tap.firstTokenAtMs ?? firstChunkAtMs) - attemptStartMs,
                errorCode,
                outcome: aborted ? 'aborted' : errorCode === null ? 'success' : 'failed',
              });

              recordUsage({
                providerId: committedProviderId,
                resolvedModel: committedModel,
                credentialLabel: committedLabel,
                statusCode,
                errorCode,
                fallbackCount: committedFallbackCount,
                latencyMs,
                ttftMs,
                usage: tap.usage,
                costUsd,
                clientAborted: aborted || undefined,
              });
            })();

            return finalizePromise;
          };

          const onClientAbort = (): void => {
            if (!completedCleanly && errorCode === null) {
              statusCode = 499;
              errorCode = 'client_aborted';
            }
            void finalize();
          };

          params.signal.addEventListener('abort', onClientAbort, { once: true });
          if (params.signal.aborted) {
            onClientAbort();
          }

          const body = new ReadableStream<Uint8Array>({
            async pull(controller) {
              if (controllerClosed || finalized) {
                if (!controllerClosed) {
                  controllerClosed = true;
                  controller.close();
                }
                return;
              }
              if (params.signal.aborted) {
                controllerClosed = true;
                await finalize();
                controller.close();
                return;
              }

              if (!firstChunkEmitted) {
                firstChunkEmitted = true;
                controller.enqueue(firstChunk.value);
                return;
              }

              try {
                const step = await committedReader.read();
                if (params.signal.aborted) {
                  controllerClosed = true;
                  await finalize();
                  controller.close();
                  return;
                }
                if (step.done) {
                  completedCleanly = true;
                  controllerClosed = true;
                  await finalize();
                  controller.close();
                  return;
                }
                tap.feed(step.value, getNow());
                controller.enqueue(step.value);
              } catch (streamError) {
                if (controllerClosed) {
                  return;
                }
                controllerClosed = true;
                if (isClientAbortError(streamError, params.signal)) {
                  statusCode = 499;
                  errorCode = 'client_aborted';
                  await finalize();
                  controller.close();
                  return;
                }

                const normalized = normalizeTransportError(
                  streamError,
                  params.signal,
                  committedAbortState.didTimeout(),
                  committedProviderId,
                  committedModel,
                  committedLabel,
                );
                statusCode = normalized.status;
                errorCode = normalized.code;
                const errDecision = classifyRetryability(normalized, params.signal);
                updateKeyPoolWithError(
                  committedKeyPool,
                  committedProviderId,
                  committedLabel,
                  normalized,
                  errDecision.failureKind,
                );
                await finalize();
                const errFrame = `event: error\ndata: ${JSON.stringify(
                  toOpenAIErrorPayload(normalized),
                )}\n\n`;
                controller.enqueue(encoder.encode(errFrame));
                controller.close();
              }
            },
            async cancel() {
              controllerClosed = true;
              if (!completedCleanly && errorCode === null) {
                statusCode = 499;
                errorCode = 'client_aborted';
              }
              await finalize();
            },
          });

          return {
            mode: 'passthrough_stream',
            body,
            providerId: committedProviderId,
            resolvedModel: committedModel,
            credentialLabel: committedLabel,
            fallbackCount: committedFallbackCount,
          };
        } catch (error) {
          if (reader) {
            try {
              await reader.cancel();
            } catch {
              // Ignore cancel errors during pre-first-byte retry.
            }
            try {
              reader.releaseLock();
            } catch {
              // Ignore already released lock.
            }
          }
          abortState.cleanup();

          const attemptLatencyMs = this.now() - attemptStartMs;
          const normalized = normalizeTransportError(
            error,
            params.signal,
            abortState.didTimeout(),
            target.providerId,
            target.model,
            credential.label,
          );
          const decision = classifyRetryability(normalized, params.signal);
          if (decision.failureKind === 'client_abort') {
            attempts.push({
              attemptIndex: attempts.length,
              provider: target.providerId,
              model: target.model,
              credentialLabel: credential.label,
              statusCode: 499,
              latencyMs: attemptLatencyMs,
              ttftMs: null,
              errorCode: 'client_aborted',
              outcome: 'aborted',
            });
            recordUsage({
              providerId: target.providerId,
              resolvedModel: target.model,
              credentialLabel: credential.label,
              statusCode: 499,
              errorCode: 'client_aborted',
              fallbackCount: targetIndex,
              latencyMs: this.now() - startedAtMs,
              ttftMs: null,
              clientAborted: true,
            });
            throw createClientAbortError(target.providerId, target.model);
          }

          lastError = normalized;
          this.updateKeyPoolOnError(
            snapshot.keyPool,
            target.providerId,
            credential.label,
            normalized,
            decision.failureKind,
          );

          if (!decision.retryable) {
            attempts.push({
              attemptIndex: attempts.length,
              provider: target.providerId,
              model: target.model,
              credentialLabel: credential.label,
              statusCode: normalized.upstreamStatus ?? normalized.status,
              latencyMs: attemptLatencyMs,
              ttftMs: null,
              errorCode: normalized.code,
              outcome: 'failed',
            });
            recordUsage({
              providerId: target.providerId,
              resolvedModel: target.model,
              credentialLabel: credential.label,
              statusCode: normalized.status,
              errorCode: normalized.code,
              fallbackCount: targetIndex,
              latencyMs: this.now() - startedAtMs,
              ttftMs: null,
            });
            throw normalized;
          }

          this.logger.warn('upstream_openai_responses_passthrough_failed_retrying', {
            requestId: params.requestId,
            providerId: target.providerId,
            model: target.model,
            credentialLabel: credential.label,
            failureKind: decision.failureKind,
            statusCode: normalized.upstreamStatus ?? normalized.status,
            fallbackCount: targetIndex,
          });

          const willBreakProvider =
            (decision.failureKind === 'server_error' || decision.failureKind === 'timeout') &&
            serverErrorRetries >= decision.maxSameProviderRetries;
          attempts.push({
            attemptIndex: attempts.length,
            provider: target.providerId,
            model: target.model,
            credentialLabel: credential.label,
            statusCode: normalized.upstreamStatus ?? normalized.status,
            latencyMs: attemptLatencyMs,
            ttftMs: null,
            errorCode: normalized.code,
            outcome: willBreakProvider ? 'fallback_next' : 'rotated_key',
          });

          if (decision.failureKind === 'server_error' || decision.failureKind === 'timeout') {
            if (serverErrorRetries >= decision.maxSameProviderRetries) {
              break;
            }
            serverErrorRetries += 1;
          }
        }
      }
      const lastRespAttempt = attempts[attempts.length - 1];
      if (lastRespAttempt && lastRespAttempt.outcome === 'rotated_key') {
        lastRespAttempt.outcome = 'fallback_next';
      }
    }

    const lastExhaustedAttempt = attempts[attempts.length - 1];
    if (
      lastExhaustedAttempt &&
      (lastExhaustedAttempt.outcome === 'rotated_key' ||
        lastExhaustedAttempt.outcome === 'fallback_next')
    ) {
      lastExhaustedAttempt.outcome = 'failed';
    }

    if (!lastError && unsupportedError) {
      recordUsage({
        providerId: unsupportedError.providerId ?? lastProviderId,
        resolvedModel: unsupportedError.model ?? lastModel,
        credentialLabel: null,
        statusCode: unsupportedError.status,
        errorCode: unsupportedError.code,
        fallbackCount: Math.max(0, route.targets.length - 1),
        latencyMs: this.now() - startedAtMs,
        ttftMs: null,
      });
      throw unsupportedError;
    }

    const finalError = this.buildExhaustedError(lastError, route.targets.length);
    recordUsage({
      providerId: lastProviderId,
      resolvedModel: lastModel,
      credentialLabel: lastCredentialLabel,
      statusCode: finalError.status,
      errorCode: finalError.code,
      fallbackCount: Math.max(0, route.targets.length - 1),
      latencyMs: this.now() - startedAtMs,
      ttftMs: null,
    });
    throw finalError;
  }

  private wrapCommittedStream(args: {
    snapshot: ExecutionSnapshot;
    keyPool: KeyPool;
    iterator: AsyncIterator<CanonicalStreamEvent>;
    firstEvent: CanonicalStreamEvent;
    firstEventAtMs: number;
    startedAtMs: number;
    attemptStartMs: number;
    providerId: string;
    providerType: ProviderType;
    resolvedModel: string;
    credentialLabel: string;
    fallbackCount: number;
    params: ExecuteParams;
    traceContext: {
      endpoint: TraceEndpoint;
      protocolMode: TraceProtocolMode;
      requestedAlias?: string;
      priorAttempts: RequestTraceAttempt[];
      toolNames?: string[];
    };
  }): {
    stream: AsyncIterable<CanonicalStreamEvent>;
    getMetrics: () => StreamExecutionMetrics;
  } {
    let firstEventConsumed = false;
    let firstTokenAtMs: number | undefined;
    let latestUsage: CanonicalUsage | undefined;
    let statusCode = 200;
    let errorCode: string | null = null;
    let completedCleanly = false;
    let terminalErrorDelivered = false;
    let finalized = false;
    let finalizePromise: Promise<void> | null = null;
    let finalizedLatencyMs: number | null = null;

    const getMetrics = (): StreamExecutionMetrics => {
      const latencyMs = finalizedLatencyMs ?? this.now() - args.startedAtMs;
      const ttftMs = firstEventConsumed
        ? (firstTokenAtMs ?? args.firstEventAtMs) - args.startedAtMs
        : null;
      const costUsd = latestUsage
        ? this.calculateCost(
            args.snapshot,
            args.providerType,
            args.resolvedModel,
            latestUsage,
            args.providerId,
          )
        : 0;
      return {
        ttftMs,
        latencyMs,
        usage: latestUsage,
        costUsd,
      };
    };

    const observeEvent = (event: CanonicalStreamEvent, timestampMs: number): void => {
      if (firstTokenAtMs === undefined && isFirstTokenEvent(event)) {
        firstTokenAtMs = timestampMs;
      }
      if (event.type === 'usage') {
        latestUsage = event.usage;
      }
      if (event.type === 'error') {
        statusCode = 502;
        errorCode = event.code;
      }
    };

    const onAbort = (): void => {
      if (!completedCleanly && errorCode === null) {
        statusCode = 499;
        errorCode = 'client_aborted';
      }
      void finalize();
    };

    const finalize = (): Promise<void> => {
      if (finalizePromise) {
        return finalizePromise;
      }
      finalized = true;
      args.params.signal.removeEventListener('abort', onAbort);

      finalizePromise = (async () => {
        try {
          await args.iterator.return?.();
        } catch {
          // Ignore teardown errors when stream closes or client cancels.
        }

        if (completedCleanly && !args.params.signal.aborted && errorCode === null) {
          args.keyPool.recordSuccess(args.providerId, args.credentialLabel);
        }

        if ((!completedCleanly || args.params.signal.aborted) && errorCode === null) {
          statusCode = 499;
          errorCode = 'client_aborted';
        }

        const finishedAtMs = this.now();
        const latencyMs = finishedAtMs - args.startedAtMs;
        finalizedLatencyMs = latencyMs;
        const ttftMs = firstEventConsumed
          ? (firstTokenAtMs ?? args.firstEventAtMs) - args.startedAtMs
          : null;
        const costUsd = latestUsage
          ? this.calculateCost(
              args.snapshot,
              args.providerType,
              args.resolvedModel,
              latestUsage,
              args.providerId,
            )
          : 0;
        const aborted = statusCode === 499 || args.params.signal.aborted;
        const finalAttempts: RequestTraceAttempt[] = [
          ...args.traceContext.priorAttempts,
          {
            attemptIndex: args.traceContext.priorAttempts.length,
            provider: args.providerId,
            model: args.resolvedModel,
            credentialLabel: args.credentialLabel,
            statusCode,
            latencyMs: finishedAtMs - args.attemptStartMs,
            ttftMs: firstEventConsumed
              ? (firstTokenAtMs ?? args.firstEventAtMs) - args.attemptStartMs
              : null,
            errorCode,
            outcome: aborted ? 'aborted' : errorCode === null ? 'success' : 'failed',
          },
        ];

        this.recordUsageSafe({
          params: args.params,
          providerId: args.providerId,
          resolvedModel: args.resolvedModel,
          credentialLabel: args.credentialLabel,
          isStream: true,
          statusCode,
          errorCode,
          fallbackCount: args.fallbackCount,
          latencyMs,
          ttftMs,
          usage: latestUsage,
          costUsd,
          traceJson: this.buildTraceJson({
            endpoint: args.traceContext.endpoint,
            protocolMode: args.traceContext.protocolMode,
            requestedAlias: args.traceContext.requestedAlias,
            attempts: finalAttempts,
            toolNames: args.traceContext.toolNames,
            clientAborted: aborted || undefined,
          }),
        });
      })();

      return finalizePromise;
    };

    args.params.signal.addEventListener('abort', onAbort, { once: true });
    if (args.params.signal.aborted) {
      onAbort();
    }

    const stream: AsyncIterable<CanonicalStreamEvent> = {
      [Symbol.asyncIterator]: (): AsyncIterator<CanonicalStreamEvent> => ({
        next: async (): Promise<IteratorResult<CanonicalStreamEvent>> => {
          if (args.params.signal.aborted) {
            await finalize();
            throw createClientAbortError(args.providerId, args.resolvedModel);
          }

          if (finalized || terminalErrorDelivered) {
            return { value: undefined, done: true };
          }

          if (!firstEventConsumed) {
            firstEventConsumed = true;
            observeEvent(args.firstEvent, args.firstEventAtMs);
            return { value: args.firstEvent, done: false };
          }

          try {
            const step = await args.iterator.next();
            if (args.params.signal.aborted) {
              await finalize();
              throw createClientAbortError(args.providerId, args.resolvedModel);
            }

            if (step.done) {
              if (errorCode === null) {
                completedCleanly = true;
              }
              await finalize();
              return { value: undefined, done: true };
            }

            observeEvent(step.value, this.now());
            return { value: step.value, done: false };
          } catch (error) {
            if (isClientAbortError(error, args.params.signal)) {
              statusCode = 499;
              errorCode = 'client_aborted';
              await finalize();
              throw createClientAbortError(args.providerId, args.resolvedModel);
            }

            const gatewayError = normalizeUnexpectedError(
              error,
              args.providerId,
              args.resolvedModel,
            );
            statusCode = gatewayError.status;
            errorCode = gatewayError.code;
            const decision = classifyRetryability(gatewayError, args.params.signal);
            this.updateKeyPoolOnError(
              args.keyPool,
              args.providerId,
              args.credentialLabel,
              gatewayError,
              decision.failureKind,
            );

            this.logger.warn('upstream_stream_post_first_byte_error', {
              requestId: args.params.canonicalRequest.requestId,
              providerId: args.providerId,
              model: args.resolvedModel,
              credentialLabel: args.credentialLabel,
              errorCode: gatewayError.code,
            });

            terminalErrorDelivered = true;
            await finalize();
            return {
              value: {
                type: 'error',
                code: gatewayError.code,
                message: gatewayError.message,
              },
              done: false,
            };
          }
        },
        return: async (): Promise<IteratorResult<CanonicalStreamEvent>> => {
          if (!completedCleanly && errorCode === null) {
            statusCode = 499;
            errorCode = 'client_aborted';
          }
          await finalize();
          return { value: undefined, done: true };
        },
      }),
    };

    return { stream, getMetrics };
  }

  private resolveRouteOrRecord(
    router: GatewayRouter,
    params: ExecuteParams,
    isStream: boolean,
    startedAtMs: number,
    endpoint: TraceEndpoint = '/v1/chat/completions',
  ) {
    return this.resolveRouteByFieldsOrRecord(router, {
      requestId: params.canonicalRequest.requestId,
      requestedModel: params.requestedModel,
      virtualKey: params.virtualKey,
      usageSource: params.usageSource,
      isStream,
      startedAtMs,
      endpoint,
    });
  }

  private resolveRouteByFieldsOrRecord(
    router: GatewayRouter,
    fields: {
      requestId: string;
      requestedModel: string;
      virtualKey?: AuthenticatedVirtualKey;
      usageSource?: UsageSource;
      isStream: boolean;
      startedAtMs: number;
      endpoint?: TraceEndpoint;
    },
  ) {
    try {
      return router.resolveRoute(fields.requestedModel, fields.virtualKey);
    } catch (error) {
      const gatewayError =
        error instanceof GatewayError
          ? error
          : normalizeUnexpectedError(error, 'gateway', fields.requestedModel);
      if (fields.virtualKey) {
        this.usageQueue.enqueue({
          requestId: fields.requestId,
          virtualKeyId: fields.virtualKey.id,
          requestedModel: fields.requestedModel,
          resolvedProvider: 'gateway',
          resolvedModel: fields.requestedModel,
          credentialLabel: null,
          isStream: fields.isStream,
          statusCode: gatewayError.status,
          errorCode: gatewayError.code,
          fallbackCount: 0,
          latencyMs: this.now() - fields.startedAtMs,
          ttftMs: null,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: 0,
          source: fields.usageSource ?? 'api',
          traceJson: this.buildTraceJson({
            endpoint: fields.endpoint ?? '/v1/chat/completions',
            attempts: [],
          }),
          createdAt: this.now(),
        });
      }
      throw gatewayError;
    }
  }

  private getAdapterOrRecord(
    providerType: ProviderType,
    providerId: string,
    model: string,
    params: ExecuteParams,
    isStream: boolean,
    startedAtMs: number,
    fallbackCount: number,
    traceJson?: string | null,
  ) {
    try {
      return this.registry.get(providerType);
    } catch (error) {
      const gatewayError =
        error instanceof GatewayError ? error : normalizeUnexpectedError(error, providerId, model);
      this.recordUsageSafe({
        params,
        providerId,
        resolvedModel: model,
        credentialLabel: null,
        isStream,
        statusCode: gatewayError.status,
        errorCode: gatewayError.code,
        fallbackCount,
        latencyMs: this.now() - startedAtMs,
        ttftMs: null,
        traceJson,
      });
      throw gatewayError;
    }
  }

  private updateKeyPoolOnError(
    keyPool: KeyPool,
    providerId: string,
    credentialLabel: string,
    error: GatewayError,
    failureKind: string,
  ): void {
    if (failureKind === 'rate_limit') {
      keyPool.recordRateLimit(providerId, credentialLabel, error.retryAfterMs);
    } else if (failureKind === 'auth_error') {
      keyPool.recordAuthError(providerId, credentialLabel, error.upstreamStatus);
    } else if (failureKind === 'server_error' || failureKind === 'timeout') {
      keyPool.recordServerError(providerId, credentialLabel, error.upstreamStatus);
    }
  }

  private buildExhaustedError(
    lastError: GatewayError | undefined,
    targetCount: number,
  ): GatewayError {
    if (lastError?.failureKind === 'rate_limit') {
      return new GatewayError({
        message: 'Upstream provider rate limited after all fallback targets failed',
        status: 429,
        type: 'rate_limit_error',
        code: 'upstream_rate_limited',
        failureKind: 'rate_limit',
        retryAfterMs: lastError.retryAfterMs,
        providerId: lastError.providerId,
        model: lastError.model,
        upstreamStatus: lastError.upstreamStatus,
        cause: lastError,
      });
    }

    if (lastError) {
      return lastError;
    }

    return new GatewayError({
      message:
        targetCount === 0
          ? 'No upstream targets available for requested model'
          : 'No healthy upstream keys available for requested model',
      status: 503,
      type: 'api_error',
      code: 'no_available_keys',
      failureKind: 'no_available_keys',
    });
  }

  private recordUsageSafe(input: {
    params: ExecuteParams;
    providerId: string;
    resolvedModel: string;
    credentialLabel: string | null;
    isStream: boolean;
    statusCode: number;
    errorCode?: string | null;
    fallbackCount: number;
    latencyMs: number;
    ttftMs: number | null;
    usage?: CanonicalUsage;
    costUsd?: number;
    traceJson?: string | null;
  }): void {
    const virtualKey = input.params.virtualKey;
    if (!virtualKey) {
      return;
    }

    this.usageQueue.enqueue({
      requestId: input.params.canonicalRequest.requestId,
      virtualKeyId: virtualKey.id,
      requestedModel: input.params.requestedModel,
      resolvedProvider: input.providerId,
      resolvedModel: input.resolvedModel,
      credentialLabel: input.credentialLabel,
      isStream: input.isStream,
      statusCode: input.statusCode,
      errorCode: input.errorCode ?? null,
      fallbackCount: input.fallbackCount,
      latencyMs: input.latencyMs,
      ttftMs: input.ttftMs,
      inputTokens: input.usage?.inputTokens ?? 0,
      outputTokens: input.usage?.outputTokens ?? 0,
      cacheReadTokens: input.usage?.cacheReadTokens ?? 0,
      cacheWriteTokens: input.usage?.cacheWriteTokens ?? 0,
      costUsd: input.costUsd ?? 0,
      source: input.params.usageSource ?? 'api',
      traceJson: input.traceJson ?? null,
      createdAt: this.now(),
    });
  }
}
