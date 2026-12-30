import {
  extractErrorMessage,
  extractGenericUsage,
  extractPolymorphicDelta,
  extractTextFromContentArray,
  recordUsageOnState,
} from '../core/ndjson-parser.js';
import {
  type BridgeStreamEvent,
  type CliDriver,
  type DriverParseState,
  type DriverRunOptions,
  isRecord,
} from '../core/types.js';

export const codexDriver: CliDriver = {
  id: 'codex',
  defaultBinary: 'codex',

  buildArgs(options: DriverRunOptions): string[] {
    const args = [
      'exec',
      '--json',
      '--sandbox',
      'read-only',
      '--skip-git-repo-check',
      '-c',
      'mcp_servers={}',
    ];

    if (options.model) {
      args.push('-m', options.model);
    }
    if (options.config.extraArgs.length > 0) {
      args.push(...options.config.extraArgs);
    }
    // Positional "-" tells codex exec to read the prompt from stdin.
    args.push('-');

    return args;
  },

  mapNdjsonEvent(parsed: Record<string, unknown>, state: DriverParseState): BridgeStreamEvent[] {
    const eventType = typeof parsed.type === 'string' ? parsed.type : '';
    const events: BridgeStreamEvent[] = [];

    if (
      eventType === 'thread.started' ||
      eventType === 'turn.started' ||
      eventType === 'item.started'
    ) {
      return [{ type: 'ignore' }];
    }

    if (eventType === 'turn.failed' || eventType === 'error') {
      return [{ type: 'error', message: extractErrorMessage(parsed) ?? 'codex CLI error' }];
    }

    if (eventType === 'response.output_text.delta' || eventType === 'item.delta') {
      const deltaText =
        typeof parsed.delta === 'string'
          ? parsed.delta
          : isRecord(parsed.delta) && typeof parsed.delta.text === 'string'
            ? parsed.delta.text
            : typeof parsed.text === 'string'
              ? parsed.text
              : '';
      if (deltaText.length > 0) {
        state.emittedDeltaText = true;
        return [{ type: 'text_delta', text: deltaText }];
      }
      return [{ type: 'ignore' }];
    }

    if (eventType === 'item.updated' && isRecord(parsed.item)) {
      const itemType = typeof parsed.item.type === 'string' ? parsed.item.type : '';
      if (
        (itemType === 'agent_message' || itemType === 'message') &&
        typeof parsed.delta === 'string' &&
        parsed.delta.length > 0
      ) {
        state.emittedDeltaText = true;
        return [{ type: 'text_delta', text: parsed.delta }];
      }
      return [{ type: 'ignore' }];
    }

    if (eventType === 'item.completed' && isRecord(parsed.item)) {
      const item = parsed.item;
      const itemType = typeof item.type === 'string' ? item.type : '';
      if (itemType === 'reasoning') {
        const reasoning =
          typeof item.text === 'string' ? item.text : extractTextFromContentArray(item.content);
        if (reasoning.length > 0) {
          return [{ type: 'reasoning_delta', text: reasoning }];
        }
        return [{ type: 'ignore' }];
      }

      if (itemType === 'agent_message' || itemType === 'message') {
        if (!state.emittedDeltaText && !state.emittedAssistantText) {
          const text =
            typeof item.text === 'string' ? item.text : extractTextFromContentArray(item.content);
          if (text.length > 0) {
            state.emittedAssistantText = true;
            return [{ type: 'text_delta', text }];
          }
        }
      }
      return [{ type: 'ignore' }];
    }

    if (eventType === 'turn.completed') {
      const usage = extractGenericUsage(parsed);
      if (usage) {
        events.push(recordUsageOnState(state, usage));
      }
      return events.length > 0 ? events : [{ type: 'ignore' }];
    }

    return extractPolymorphicDelta(parsed, state);
  },
};
