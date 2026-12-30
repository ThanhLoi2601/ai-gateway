import {
  extractErrorMessage,
  extractGenericUsage,
  extractPolymorphicDelta,
  recordUsageOnState,
} from '../core/ndjson-parser.js';
import {
  type BridgeStreamEvent,
  type CliDriver,
  type DriverParseState,
  type DriverRunOptions,
  type IsolatedTempFile,
  isRecord,
} from '../core/types.js';

const OPENCODE_ISOLATED_CONFIG_JSON = JSON.stringify(
  {
    tools: {
      '*': false,
    },
    mcp: {},
  },
  null,
  2,
);

export const opencodeDriver: CliDriver = {
  id: 'opencode',
  defaultBinary: 'opencode',

  buildArgs(options: DriverRunOptions): string[] {
    const args = ['run', '--format', 'json'];

    if (options.model) {
      args.push('-m', options.model);
    }
    if (options.config.extraArgs.length > 0) {
      args.push(...options.config.extraArgs);
    }

    return args;
  },

  buildEnv(): Record<string, string> {
    return {
      OPENCODE_PERMISSION: '{"edit":"deny","bash":"deny","write":"deny"}',
      OPENCODE_DISABLE_AUTOUPDATE: '1',
    };
  },

  buildTempFiles(): IsolatedTempFile[] {
    return [
      {
        relativePath: 'opencode.json',
        content: OPENCODE_ISOLATED_CONFIG_JSON,
      },
    ];
  },

  mapNdjsonEvent(parsed: Record<string, unknown>, state: DriverParseState): BridgeStreamEvent[] {
    const eventType = typeof parsed.type === 'string' ? parsed.type : '';
    const events: BridgeStreamEvent[] = [];

    if (
      eventType === 'step_start' ||
      eventType === 'session.started' ||
      eventType === 'session.idle'
    ) {
      return [{ type: 'ignore' }];
    }

    if (eventType === 'error') {
      return [{ type: 'error', message: extractErrorMessage(parsed) ?? 'opencode CLI error' }];
    }

    if (eventType === 'text') {
      const partText =
        isRecord(parsed.part) && typeof parsed.part.text === 'string'
          ? parsed.part.text
          : undefined;
      const text =
        partText ??
        (typeof parsed.text === 'string'
          ? parsed.text
          : typeof parsed.delta === 'string'
            ? parsed.delta
            : '');
      if (text.length > 0) {
        state.emittedDeltaText = true;
        events.push({ type: 'text_delta', text });
      }
      const usage = extractGenericUsage(parsed);
      if (usage) {
        events.push(recordUsageOnState(state, usage));
      }
      return events.length > 0 ? events : [{ type: 'ignore' }];
    }

    if (eventType === 'reasoning') {
      const partText =
        isRecord(parsed.part) && typeof parsed.part.text === 'string'
          ? parsed.part.text
          : undefined;
      const reasoning = partText ?? (typeof parsed.text === 'string' ? parsed.text : '');
      if (reasoning.length > 0) {
        return [{ type: 'reasoning_delta', text: reasoning }];
      }
      return [{ type: 'ignore' }];
    }

    if (eventType === 'step_finish') {
      const usage = extractGenericUsage(parsed);
      if (usage) {
        events.push(recordUsageOnState(state, usage));
      }
      return events.length > 0 ? events : [{ type: 'ignore' }];
    }

    return extractPolymorphicDelta(parsed, state);
  },
};
