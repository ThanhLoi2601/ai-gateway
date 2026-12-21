import type { UpstreamAdapterRegistry } from '../adapters/upstream/registry.js';
import type { GatewayConfig, ProviderType } from '../config/schema.js';
import type { UsageQueue, UsageSource } from '../db/usage-queue.js';
import type { AuthenticatedVirtualKey } from '../middleware/virtual-key-auth.js';
import type { Logger } from '../security/redaction.js';
import type {
  CanonicalRequest,
  CanonicalResponse,
  CanonicalStreamEvent,
  CanonicalUsage,
} from './canonical.js';
import { GatewayError, classifyRetryability, isClientAbortError } from './errors.js';
import type { KeyPool } from './key-pool.js';
import type { PricingService } from './pricing.js';
import type { GatewayRouter } from './router.js';
import type { GatewayRuntime } from './runtime.js';

export interface ExecuteParams {
  canonicalRequest: CanonicalRequest;
  requestedModel: string;
  virtualKey?: AuthenticatedVirtualKey;
  usageSource?: UsageSource;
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
      };
    }
    if (!this.staticSnapshot) {
      throw new Error('GatewayExecutor has no configured runtime snapshot');
    }
    return this.staticSnapshot;
  }

  async executeNonStream(params: ExecuteParams): Promise<NonStreamExecutionResult> {
    const startedAtMs = this.now();
    const snapshot = this.captureSnapshot();
    const route = this.resolveRouteOrRecord(snapshot.router, params, false, startedAtMs);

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

        try {
          const response = await adapter.invoke(targetRequest, {
            providerId: target.providerId,
            providerConfig,
            credential,
            serverConfig: snapshot.config.server,
            signal: params.signal,
            fetchImpl: this.fetchImpl,
          });

          const latencyMs = this.now() - startedAtMs;
          snapshot.keyPool.recordSuccess(target.providerId, credential.label);

          const costUsd = this.pricing.calculateCost(
            target.providerType,
            target.model,
            response.usage,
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
          const decision = classifyRetryability(error, params.signal);
          if (decision.failureKind === 'client_abort') {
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

          if (decision.failureKind === 'server_error' || decision.failureKind === 'timeout') {
            if (serverErrorRetries >= decision.maxSameProviderRetries) {
              break;
            }
            serverErrorRetries += 1;
          }
        }
      }
    }

    const finalError = this.buildExhaustedError(lastError, route.targets.length);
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
    });
    throw finalError;
  }

  async executeStream(params: ExecuteParams): Promise<StreamExecutionResult> {
    const startedAtMs = this.now();
    const snapshot = this.captureSnapshot();
    const route = this.resolveRouteOrRecord(snapshot.router, params, true, startedAtMs);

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

          const decision = classifyRetryability(error, params.signal);
          if (decision.failureKind === 'client_abort') {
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
          keyPool: snapshot.keyPool,
          iterator: committedIterator,
          firstEvent,
          firstEventAtMs,
          startedAtMs,
          providerId: committedProviderId,
          providerType: committedProviderType,
          resolvedModel: committedModel,
          credentialLabel: committedLabel,
          fallbackCount: committedFallbackCount,
          params,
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
    }

    const finalError = this.buildExhaustedError(lastError, route.targets.length);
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
    });
    throw finalError;
  }

  private wrapCommittedStream(args: {
    keyPool: KeyPool;
    iterator: AsyncIterator<CanonicalStreamEvent>;
    firstEvent: CanonicalStreamEvent;
    firstEventAtMs: number;
    startedAtMs: number;
    providerId: string;
    providerType: ProviderType;
    resolvedModel: string;
    credentialLabel: string;
    fallbackCount: number;
    params: ExecuteParams;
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
        ? this.pricing.calculateCost(args.providerType, args.resolvedModel, latestUsage)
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

        const latencyMs = this.now() - args.startedAtMs;
        finalizedLatencyMs = latencyMs;
        const ttftMs = firstEventConsumed
          ? (firstTokenAtMs ?? args.firstEventAtMs) - args.startedAtMs
          : null;
        const costUsd = latestUsage
          ? this.pricing.calculateCost(args.providerType, args.resolvedModel, latestUsage)
          : 0;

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
  ) {
    try {
      return router.resolveRoute(params.requestedModel, params.virtualKey);
    } catch (error) {
      const gatewayError =
        error instanceof GatewayError
          ? error
          : normalizeUnexpectedError(error, 'gateway', params.requestedModel);
      this.recordUsageSafe({
        params,
        providerId: 'gateway',
        resolvedModel: params.requestedModel,
        credentialLabel: null,
        isStream,
        statusCode: gatewayError.status,
        errorCode: gatewayError.code,
        fallbackCount: 0,
        latencyMs: this.now() - startedAtMs,
        ttftMs: null,
      });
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
    });
  }
}
