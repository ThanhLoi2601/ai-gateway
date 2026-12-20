import { describe, expect, it } from 'vitest';
import type { GatewayConfig } from '../../src/config/schema.js';
import { GatewayError } from '../../src/core/errors.js';
import { GatewayRouter } from '../../src/core/router.js';
import type { AuthenticatedVirtualKey } from '../../src/middleware/virtual-key-auth.js';

function createConfig(allowDirectProviderPrefix = true): GatewayConfig {
  return {
    server: { requestTimeoutMs: 10000, connectTimeoutMs: 5000, defaultMaxTokens: 4096 },
    resilience: {
      rateLimitCooldownMs: 30000,
      maxCooldownMs: 300000,
      consecutiveErrorsToTrip: 3,
      circuitOpenMs: 30000,
    },
    providers: {
      openai: {
        type: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        keys: [{ label: 'p1', apiKey: 'k1' }],
      },
      openrouter: {
        type: 'openai_compat',
        baseUrl: 'https://openrouter.ai/api/v1',
        keys: [{ label: 'r1', apiKey: 'k2' }],
      },
    },
    aliases: {
      smart: {
        targets: [
          { provider: 'openai', model: 'gpt-4.1' },
          { provider: 'openrouter', model: 'anthropic/claude-3.5-sonnet' },
        ],
      },
      fast: {
        targets: [{ provider: 'openai', model: 'gpt-4.1-mini' }],
      },
    },
    allowDirectProviderPrefix,
  };
}

describe('GatewayRouter', () => {
  it('resolves aliases in configured target order', () => {
    const router = new GatewayRouter(createConfig(), 1700000000);
    const route = router.resolveRoute('smart');
    expect(route).toEqual({
      requestedModel: 'smart',
      isAlias: true,
      targets: [
        { providerId: 'openai', providerType: 'openai', model: 'gpt-4.1' },
        {
          providerId: 'openrouter',
          providerType: 'openai_compat',
          model: 'anthropic/claude-3.5-sonnet',
        },
      ],
    });
  });

  it('resolves <provider>/<model> direct prefixes including nested slashes when enabled', () => {
    const enabledRouter = new GatewayRouter(createConfig(true));
    const route = enabledRouter.resolveRoute('openrouter/anthropic/claude-3.5-sonnet');
    expect(route.isAlias).toBe(false);
    expect(route.targets).toEqual([
      {
        providerId: 'openrouter',
        providerType: 'openai_compat',
        model: 'anthropic/claude-3.5-sonnet',
      },
    ]);

    const disabledRouter = new GatewayRouter(createConfig(false));
    expect(() => disabledRouter.resolveRoute('openai/gpt-4.1')).toThrow(GatewayError);
  });

  it('enforces virtual key allowedModels and filters listed models', () => {
    const router = new GatewayRouter(createConfig(true), 1700000000);
    const restrictedKey: AuthenticatedVirtualKey = {
      id: 'vk-1',
      name: 'restricted',
      keyPrefix: 'vkey_1234567',
      allowedModels: ['fast', 'openrouter/openai/gpt-4o-mini'],
      rateLimitRpm: null,
      monthlyBudgetUsd: null,
    };

    expect(router.resolveRoute('fast', restrictedKey).requestedModel).toBe('fast');
    expect(() => router.resolveRoute('smart', restrictedKey)).toThrow(GatewayError);
    try {
      router.resolveRoute('smart', restrictedKey);
    } catch (error) {
      expect((error as GatewayError).status).toBe(403);
      expect((error as GatewayError).code).toBe('model_not_allowed');
    }

    const listed = router.listAvailableModels(restrictedKey);
    expect(listed.map((item) => item.id).sort()).toEqual(['fast', 'openrouter/openai/gpt-4o-mini']);
  });

  it('returns 404 for unknown models and 400 for blank model names', () => {
    const router = new GatewayRouter(createConfig(true));
    try {
      router.resolveRoute('   ');
      expect.unreachable('Expected error');
    } catch (error) {
      expect((error as GatewayError).status).toBe(400);
    }

    try {
      router.resolveRoute('unknown-provider/model-x');
      expect.unreachable('Expected error');
    } catch (error) {
      expect((error as GatewayError).status).toBe(404);
    }
  });
});
