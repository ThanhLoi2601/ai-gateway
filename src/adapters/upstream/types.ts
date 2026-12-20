import type { GatewayConfig, ProviderConfig, ProviderType } from '../../config/schema.js';
import type {
  CanonicalRequest,
  CanonicalResponse,
  CanonicalStreamEvent,
} from '../../core/canonical.js';

export interface ResolvedCredential {
  label: string;
  apiKey: string;
}

export interface UpstreamAdapterContext {
  providerId: string;
  providerConfig: ProviderConfig;
  credential: ResolvedCredential;
  serverConfig: GatewayConfig['server'];
  signal: AbortSignal;
  fetchImpl?: typeof fetch;
}

export interface UpstreamAdapter {
  readonly supportedTypes: readonly ProviderType[];
  invoke(request: CanonicalRequest, context: UpstreamAdapterContext): Promise<CanonicalResponse>;
  invokeStream(
    request: CanonicalRequest,
    context: UpstreamAdapterContext,
  ): Promise<AsyncIterable<CanonicalStreamEvent>>;
}
