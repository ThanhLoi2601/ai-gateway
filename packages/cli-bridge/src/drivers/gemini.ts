import {
  extractErrorMessage,
  extractGenericUsage,
  extractPolymorphicDelta,
  extractTextFromContentArray,
  recordUsageOnState,
} from '../core/ndjson-parser.js';
import type {
  BridgeStreamEvent,
  CliDriver,
  DriverParseState,
  DriverRunOptions,
  IsolatedTempFile,
} from '../core/types.js';

const GEMINI_ISOLATED_SETTINGS_JSON = JSON.stringify(
  {
    mcpServers: {},
    tools: {
      exclude: ['*'],
    },
  },
  null,
  2,
);

export const geminiDriver: CliDriver = {
  id: 'gemini',
  defaultBinary: 'gemini',

  buildArgs(options: DriverRunOptions): string[] {
    const args = ['-p', '', '--output-format', 'stream-json', '--sandbox'];

    if (options.model) {
      args.push('-m', options.model);
    }
    if (options.config.extraArgs.length > 0) {
      args.push(...options.config.extraArgs);
    }

    return args;
  },

  buildTempFiles(): IsolatedTempFile[] {
    return [
      {
        relativePath: '.gemini/settings.json',
        content: GEMINI_ISOLATED_SETTINGS_JSON,
      },
    ];
  },

  mapNdjsonEvent(parsed: Record<string, unknown>, state: DriverParseState): BridgeStreamEvent[] {
    const eventType = typeof parsed.type === 'string' ? parsed.type : '';
    const events: BridgeStreamEvent[] = [];

    if (eventType === 'init' || eventType === 'system' || eventType === 'tool_use') {
      return [{ type: 'ignore' }];
    }

    if (eventType === 'error') {
      return [{ type: 'error', message: extractErrorMessage(parsed) ?? 'gemini CLI error' }];
    }

    if (eventType === 'message') {
      const role = typeof parsed.role === 'string' ? parsed.role.toLowerCase() : undefined;
      if (role === 'user' || role === 'system') {
        return [{ type: 'ignore' }];
      }
      const text =
        typeof parsed.content === 'string'
          ? parsed.content
          : extractTextFromContentArray(parsed.content);
      if (text.length > 0) {
        if (parsed.delta === true) {
          state.emittedDeltaText = true;
          events.push({ type: 'text_delta', text });
        } else if (!state.emittedDeltaText && !state.emittedAssistantText) {
          state.emittedAssistantText = true;
          events.push({ type: 'text_delta', text });
        }
      }
      const usage = extractGenericUsage(parsed);
      if (usage) {
        events.push(recordUsageOnState(state, usage));
      }
      return events.length > 0 ? events : [{ type: 'ignore' }];
    }

    if (eventType === 'result') {
      if (parsed.status === 'error' || parsed.is_error === true) {
        return [
          {
            type: 'error',
            message: extractErrorMessage(parsed) ?? 'gemini CLI returned an error result',
          },
        ];
      }
      if (
        typeof parsed.response === 'string' &&
        parsed.response.length > 0 &&
        !state.emittedDeltaText &&
        !state.emittedAssistantText
      ) {
        state.emittedAssistantText = true;
        events.push({ type: 'text_delta', text: parsed.response });
      }
      const usage = extractGenericUsage(parsed);
      if (usage) {
        events.push(recordUsageOnState(state, usage));
      }
      return events.length > 0 ? events : [{ type: 'ignore' }];
    }

    return extractPolymorphicDelta(parsed, state);
  },
};
