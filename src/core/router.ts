import type { GatewayConfig, ProviderType } from '../config/schema.js';
import { type AuthenticatedVirtualKey, isModelAllowed } from '../middleware/virtual-key-auth.js';
import { GatewayError } from './errors.js';

export interface ResolvedRouteTarget {
  providerId: string;
  providerType: ProviderType;
  model: string;
}

export interface ResolvedRoute {
  requestedModel: string;
  isAlias: boolean;
  targets: ResolvedRouteTarget[];
}

export interface OpenAIModelListItem {
  id: string;
  object: 'model';
  created: number;
  owned_by: string;
}

export class GatewayRouter {
  private readonly config: GatewayConfig;
  private readonly createdEpochSec: number;

  constructor(config: GatewayConfig, createdEpochSec: number = Math.floor(Date.now() / 1000)) {
    this.config = config;
    this.createdEpochSec = createdEpochSec;
  }

  resolveRoute(requestedModel: string, virtualKey?: AuthenticatedVirtualKey): ResolvedRoute {
    const trimmedModel = requestedModel.trim();
    if (trimmedModel.length === 0) {
      throw new GatewayError({
        message: 'Model must be a non-empty string',
        status: 400,
        type: 'invalid_request_error',
        code: 'invalid_model',
        param: 'model',
        failureKind: 'client_error',
      });
    }

    if (virtualKey && !isModelAllowed(virtualKey, trimmedModel)) {
      throw new GatewayError({
        message: `Virtual key is not allowed to access model "${trimmedModel}"`,
        status: 403,
        type: 'permission_error',
        code: 'model_not_allowed',
        param: 'model',
        failureKind: 'client_error',
      });
    }

    if (Object.hasOwn(this.config.aliases, trimmedModel)) {
      const alias = this.config.aliases[trimmedModel];
      if (alias) {
        const targets: ResolvedRouteTarget[] = [];
        for (const target of alias.targets) {
          const provider = this.config.providers[target.provider];
          if (!provider) {
            continue;
          }
          targets.push({
            providerId: target.provider,
            providerType: provider.type,
            model: target.model,
          });
        }
        if (targets.length === 0) {
          throw new GatewayError({
            message: `Alias "${trimmedModel}" has no configured providers`,
            status: 500,
            type: 'api_error',
            code: 'misconfigured_alias',
            param: 'model',
            failureKind: 'client_error',
          });
        }
        return {
          requestedModel: trimmedModel,
          isAlias: true,
          targets,
        };
      }
    }

    if (this.config.allowDirectProviderPrefix) {
      const slashIndex = trimmedModel.indexOf('/');
      if (slashIndex > 0) {
        const providerId = trimmedModel.slice(0, slashIndex);
        const model = trimmedModel.slice(slashIndex + 1);
        if (model.length > 0 && Object.hasOwn(this.config.providers, providerId)) {
          const provider = this.config.providers[providerId];
          if (provider) {
            return {
              requestedModel: trimmedModel,
              isAlias: false,
              targets: [
                {
                  providerId,
                  providerType: provider.type,
                  model,
                },
              ],
            };
          }
        }
      }
    }

    throw new GatewayError({
      message: `Model "${trimmedModel}" does not exist or is not configured`,
      status: 404,
      type: 'not_found_error',
      code: 'model_not_found',
      param: 'model',
      failureKind: 'client_error',
    });
  }

  listAvailableModels(virtualKey?: AuthenticatedVirtualKey): OpenAIModelListItem[] {
    const items = new Map<string, OpenAIModelListItem>();

    for (const aliasName of Object.keys(this.config.aliases)) {
      items.set(aliasName, {
        id: aliasName,
        object: 'model',
        created: this.createdEpochSec,
        owned_by: 'gateway',
      });
    }

    if (this.config.allowDirectProviderPrefix) {
      for (const alias of Object.values(this.config.aliases)) {
        for (const target of alias.targets) {
          if (!Object.hasOwn(this.config.providers, target.provider)) {
            continue;
          }
          const directId = `${target.provider}/${target.model}`;
          if (!items.has(directId)) {
            items.set(directId, {
              id: directId,
              object: 'model',
              created: this.createdEpochSec,
              owned_by: target.provider,
            });
          }
        }
      }

      if (virtualKey?.allowedModels) {
        for (const allowed of virtualKey.allowedModels) {
          if (items.has(allowed)) {
            continue;
          }
          const slashIndex = allowed.indexOf('/');
          if (slashIndex <= 0) {
            continue;
          }
          const providerId = allowed.slice(0, slashIndex);
          const model = allowed.slice(slashIndex + 1);
          if (model.length > 0 && Object.hasOwn(this.config.providers, providerId)) {
            items.set(allowed, {
              id: allowed,
              object: 'model',
              created: this.createdEpochSec,
              owned_by: providerId,
            });
          }
        }
      }
    }

    const result: OpenAIModelListItem[] = [];
    for (const item of items.values()) {
      if (!virtualKey || isModelAllowed(virtualKey, item.id)) {
        result.push(item);
      }
    }
    return result;
  }
}
