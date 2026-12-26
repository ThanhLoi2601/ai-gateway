import { describe, expect, it } from 'vitest';
import {
  CUSTOM_MODEL_OPTION_VALUE,
  buildUseInAliasHref,
  buildUseInAliasSearch,
  composeCliModelTarget,
  filterModelsForDriver,
  formatAccountOptionLabel,
  isCliBridgeProvider,
  parseCliModelTarget,
  parseProvidersDeepLink,
  partitionCliDriversForPicker,
  resolveModelPickerSelection,
  suggestAliasNameFromCliModel,
} from '../../web/src/lib/cli-model-target.js';
import type { CliToolInfo } from '../../web/src/lib/types.js';

describe('parseCliModelTarget & composeCliModelTarget', () => {
  it('parses all 4 canonical CLI model target syntaxes', () => {
    expect(parseCliModelTarget('codex')).toEqual({
      driver: 'codex',
      accountLabel: '',
      model: '',
    });

    expect(parseCliModelTarget('claude/sonnet')).toEqual({
      driver: 'claude',
      accountLabel: '',
      model: 'sonnet',
    });

    expect(parseCliModelTarget('codex@codex-1')).toEqual({
      driver: 'codex',
      accountLabel: 'codex-1',
      model: '',
    });

    expect(parseCliModelTarget('agy@work_team/gemini-2.5-pro')).toEqual({
      driver: 'agy',
      accountLabel: 'work_team',
      model: 'gemini-2.5-pro',
    });
  });

  it('preserves models containing nested slashes', () => {
    expect(parseCliModelTarget('opencode/anthropic/claude-3-5-sonnet')).toEqual({
      driver: 'opencode',
      accountLabel: '',
      model: 'anthropic/claude-3-5-sonnet',
    });

    expect(parseCliModelTarget('opencode@team-1/openrouter/google/gemini-2.5-pro')).toEqual({
      driver: 'opencode',
      accountLabel: 'team-1',
      model: 'openrouter/google/gemini-2.5-pro',
    });
  });

  it('returns null for empty, unknown drivers, or malformed strings', () => {
    expect(parseCliModelTarget('')).toBeNull();
    expect(parseCliModelTarget('   ')).toBeNull();
    expect(parseCliModelTarget('gpt-4o')).toBeNull();
    expect(parseCliModelTarget('unknown/model')).toBeNull();
    expect(parseCliModelTarget('claude/')).toBeNull();
    expect(parseCliModelTarget('claude@work/')).toBeNull();
    expect(parseCliModelTarget('claude@')).toBeNull();
    expect(parseCliModelTarget('claude@a@b')).toBeNull();
    expect(parseCliModelTarget('claude@-badlabel')).toBeNull();
    expect(parseCliModelTarget('claude@has space/sonnet')).toBeNull();
  });

  it('composes all 4 forms and round-trips cleanly when editing', () => {
    const cases = [
      {
        input: { driver: 'agy' as const, accountLabel: '', model: '' },
        expected: 'agy',
      },
      {
        input: { driver: 'claude' as const, accountLabel: '', model: 'sonnet' },
        expected: 'claude/sonnet',
      },
      {
        input: { driver: 'codex' as const, accountLabel: 'codex-1', model: '' },
        expected: 'codex@codex-1',
      },
      {
        input: {
          driver: 'opencode' as const,
          accountLabel: 'team-1',
          model: 'anthropic/claude-3-5-sonnet',
        },
        expected: 'opencode@team-1/anthropic/claude-3-5-sonnet',
      },
    ];

    for (const tc of cases) {
      const composed = composeCliModelTarget(tc.input);
      expect(composed).toBe(tc.expected);
      expect(parseCliModelTarget(composed)).toEqual(tc.input);
    }

    expect(composeCliModelTarget({ driver: '' })).toBe('');
  });
});

describe('isCliBridgeProvider', () => {
  it('matches host-cli-bridge by id, presetId, port 8790, or hostname', () => {
    expect(isCliBridgeProvider('host-cli-bridge')).toBe(true);
    expect(
      isCliBridgeProvider('my-bridge', {
        id: 'my-bridge',
        presetId: 'host-cli-bridge',
        baseUrl: 'http://127.0.0.1:9999/v1',
      }),
    ).toBe(true);
    expect(
      isCliBridgeProvider('local-cli', {
        id: 'local-cli',
        presetId: null,
        baseUrl: 'http://host.docker.internal:8790/v1',
      }),
    ).toBe(true);
    expect(
      isCliBridgeProvider('remote-bridge', {
        id: 'remote-bridge',
        presetId: null,
        baseUrl: 'https://cli-bridge.internal/v1',
      }),
    ).toBe(true);
    expect(
      isCliBridgeProvider('openai', {
        id: 'openai',
        presetId: 'openai',
        baseUrl: 'https://api.openai.com/v1',
      }),
    ).toBe(false);
  });
});

describe('filterModelsForDriver & resolveModelPickerSelection', () => {
  it('filters models by driver, strips driver prefix, omits bare driver default, and deduplicates', () => {
    const models = [
      { id: 'agy', driver: 'agy', model: null },
      { id: 'agy/gemini-2.5-pro', driver: 'agy', model: 'gemini-2.5-pro' },
      { id: 'agy/gemini-2.5-pro', driver: 'agy', model: 'gemini-2.5-pro' },
      { id: 'claude', driver: 'claude', model: null },
      { id: 'claude/sonnet', driver: 'claude', model: 'sonnet' },
      {
        id: 'opencode/anthropic/claude-3-5-sonnet',
        driver: 'opencode',
        model: 'anthropic/claude-3-5-sonnet',
      },
    ];

    expect(filterModelsForDriver(models, 'agy')).toEqual(['gemini-2.5-pro']);
    expect(filterModelsForDriver(models, 'claude')).toEqual(['sonnet']);
    expect(filterModelsForDriver(models, 'opencode')).toEqual(['anthropic/claude-3-5-sonnet']);
    expect(filterModelsForDriver(models, 'codex')).toEqual([]);
  });

  it('selects CLI default, known live model, or Custom model mode accurately', () => {
    const known = ['sonnet', 'opus'];
    expect(resolveModelPickerSelection('', known)).toEqual({ selectValue: '', isCustom: false });
    expect(resolveModelPickerSelection('sonnet', known)).toEqual({
      selectValue: 'sonnet',
      isCustom: false,
    });
    expect(resolveModelPickerSelection('claude-4-sonnet-preview', known)).toEqual({
      selectValue: CUSTOM_MODEL_OPTION_VALUE,
      isCustom: true,
    });
    expect(resolveModelPickerSelection('claude-4-sonnet-preview', [], { loading: true })).toEqual({
      selectValue: 'claude-4-sonnet-preview',
      isCustom: false,
    });
    expect(resolveModelPickerSelection('', known, { forceCustom: true })).toEqual({
      selectValue: CUSTOM_MODEL_OPTION_VALUE,
      isCustom: true,
    });
  });
});

describe('partitionCliDriversForPicker & formatAccountOptionLabel', () => {
  it('prioritizes installed enabled CLIs before missing or disabled CLIs', () => {
    const clis: CliToolInfo[] = [
      {
        driver: 'agy',
        displayName: 'Antigravity',
        status: 'missing',
        binaryPath: null,
        version: null,
        activeProcesses: 0,
        installMethod: 'manual',
        packageName: null,
        manualInstallUrl: null,
        multiAccountSupport: 'isolated',
        activeJobId: null,
        accounts: { total: 0, authenticated: 0, healthy: 0 },
      },
      {
        driver: 'codex',
        displayName: 'Codex CLI',
        status: 'detected',
        binaryPath: '/usr/bin/codex',
        version: '1.0.0',
        activeProcesses: 0,
        installMethod: 'npm',
        packageName: '@openai/codex',
        manualInstallUrl: null,
        multiAccountSupport: 'isolated',
        activeJobId: null,
        accounts: { total: 1, authenticated: 1, healthy: 1 },
      },
      {
        driver: 'claude',
        displayName: 'Claude Code',
        status: 'detected',
        binaryPath: '/usr/bin/claude',
        version: '1.0.0',
        activeProcesses: 0,
        disabled: true,
        installMethod: 'npm',
        packageName: '@anthropic-ai/claude-code',
        manualInstallUrl: null,
        multiAccountSupport: 'isolated',
        activeJobId: null,
        accounts: { total: 0, authenticated: 0, healthy: 0 },
      },
    ];

    const partitioned = partitionCliDriversForPicker(clis);
    expect(partitioned.installed.map((item) => item.driver)).toEqual(['codex']);
    expect(partitioned.unavailable.map((item) => `${item.driver}:${item.statusLabel}`)).toEqual([
      'agy:Not installed',
      'claude:Disabled',
      'gemini:Not installed',
      'opencode:Not installed',
    ]);
  });

  it('formats account status labels for ready, cooldown, paused, and pending accounts', () => {
    const now = 1_700_000_000_000;
    expect(
      formatAccountOptionLabel(
        {
          label: 'codex-1',
          status: 'authenticated',
          isActive: true,
          health: 'healthy',
          cooldownUntil: null,
        },
        now,
      ),
    ).toBe('codex-1 (ready)');

    expect(
      formatAccountOptionLabel(
        {
          label: 'agy-1',
          status: 'authenticated',
          isActive: true,
          health: 'cooldown',
          cooldownUntil: now + 30_000,
        },
        now,
      ),
    ).toBe('agy-1 (cooldown)');

    expect(
      formatAccountOptionLabel(
        {
          label: 'claude-1',
          status: 'authenticated',
          isActive: false,
          health: 'healthy',
          cooldownUntil: null,
        },
        now,
      ),
    ).toBe('claude-1 (paused)');

    expect(
      formatAccountOptionLabel(
        {
          label: 'gemini-1',
          status: 'pending',
          isActive: true,
          health: 'healthy',
          cooldownUntil: null,
        },
        now,
      ),
    ).toBe('gemini-1 (pending)');
  });
});

describe('suggestAliasNameFromCliModel & deep-link helpers', () => {
  it('suggests concise alias names and avoids collisions', () => {
    expect(suggestAliasNameFromCliModel('agy')).toBe('agy-cli');
    expect(suggestAliasNameFromCliModel('claude/sonnet')).toBe('claude-sonnet');
    expect(suggestAliasNameFromCliModel('gemini/gemini-2.5-pro')).toBe('gemini-2.5-pro');
    expect(suggestAliasNameFromCliModel('codex@codex-1')).toBe('codex-1');
    expect(suggestAliasNameFromCliModel('codex@work')).toBe('codex-work');
    expect(suggestAliasNameFromCliModel('claude@work/sonnet')).toBe('claude-work-sonnet');
    expect(suggestAliasNameFromCliModel('opencode/anthropic/claude-3-5-sonnet')).toBe(
      'opencode-anthropic-claude-3-5-sonnet',
    );
    expect(suggestAliasNameFromCliModel('codex@codex-1', ['codex-1', 'CODEX-1-2'])).toBe(
      'codex-1-3',
    );
  });

  it('builds and parses Use in alias deep links', () => {
    const href = buildUseInAliasHref('codex@codex-1');
    expect(href).toBe(
      '/ui/providers?tab=aliases&newAliasProvider=host-cli-bridge&newAliasModel=codex%40codex-1',
    );

    const search = buildUseInAliasSearch('claude/sonnet');
    expect(parseProvidersDeepLink(search)).toEqual({
      tab: 'aliases',
      newAliasProvider: 'host-cli-bridge',
      newAliasModel: 'claude/sonnet',
    });

    expect(parseProvidersDeepLink('')).toBeNull();
    expect(parseProvidersDeepLink('?unrelated=1')).toBeNull();
  });
});
