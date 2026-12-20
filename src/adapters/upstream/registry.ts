import type { ProviderType } from '../../config/schema.js';
import { GatewayError } from '../../core/errors.js';
import { AnthropicUpstreamAdapter } from './anthropic.js';
import { GeminiUpstreamAdapter } from './gemini.js';
import { OpenAIUpstreamAdapter } from './openai.js';
import type { UpstreamAdapter } from './types.js';

export class UpstreamAdapterRegistry {
  private readonly adapters = new Map<ProviderType, UpstreamAdapter>();

  register(adapter: UpstreamAdapter): void {
    for (const type of adapter.supportedTypes) {
      this.adapters.set(type, adapter);
    }
  }

  has(type: ProviderType): boolean {
    return this.adapters.has(type);
  }

  get(type: ProviderType): UpstreamAdapter {
    const adapter = this.adapters.get(type);
    if (!adapter) {
      throw new GatewayError({
        message: `Provider adapter "${type}" is not implemented yet`,
        status: 501,
        type: 'api_error',
        code: 'unsupported_provider_type',
        failureKind: 'client_error',
      });
    }
    return adapter;
  }
}

export function createDefaultUpstreamRegistry(): UpstreamAdapterRegistry {
  const registry = new UpstreamAdapterRegistry();
  registry.register(new OpenAIUpstreamAdapter());
  registry.register(new AnthropicUpstreamAdapter());
  registry.register(new GeminiUpstreamAdapter());
  return registry;
}
