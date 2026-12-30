import {
  extractErrorMessage,
  extractGenericUsage,
  extractPolymorphicDelta,
  extractReasoningFromContentArray,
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

export const claudeDriver: CliDriver = {
  id: 'claude',
  defaultBinary: 'claude',

  buildArgs(options: DriverRunOptions): string[] {
    const args = [
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--tools',
      '',
      '--strict-mcp-config',
      '--permission-mode',
      'plan',
      '--max-turns',
      '1',
      '--no-session-persistence',
    ];

    if (options.model) {
      args.push('--model', options.model);
    }
    if (options.config.extraArgs.length > 0) {
      args.push(...options.config.extraArgs);
    }

    return args;
  },

  mapNdjsonEvent(parsed: Record<string, unknown>, state: DriverParseState): BridgeStreamEvent[] {
    const eventType = typeof parsed.type === 'string' ? parsed.type : '';
    const events: BridgeStreamEvent[] = [];

    if (eventType === 'system' || eventType === 'init' || eventType === 'ping') {
      return [{ type: 'ignore' }];
    }

    if (eventType === 'error') {
      return [{ type: 'error', message: extractErrorMessage(parsed) ?? 'claude CLI error' }];
    }

    if (eventType === 'stream_event' && isRecord(parsed.event)) {
      const inner = parsed.event;
      const innerType = typeof inner.type === 'string' ? inner.type : '';

      if (innerType === 'message_start' && isRecord(inner.message)) {
        const usage = extractGenericUsage(inner);
        if (usage) {
          events.push(recordUsageOnState(state, usage));
        }
        return events.length > 0 ? events : [{ type: 'ignore' }];
      }

      if (innerType === 'content_block_delta' && isRecord(inner.delta)) {
        if (
          inner.delta.type === 'thinking_delta' &&
          typeof inner.delta.thinking === 'string' &&
          inner.delta.thinking.length > 0
        ) {
          events.push({ type: 'reasoning_delta', text: inner.delta.thinking });
        } else if (
          inner.delta.type === 'text_delta' &&
          typeof inner.delta.text === 'string' &&
          inner.delta.text.length > 0
        ) {
          state.emittedDeltaText = true;
          events.push({ type: 'text_delta', text: inner.delta.text });
        } else if (typeof inner.delta.text === 'string' && inner.delta.text.length > 0) {
          state.emittedDeltaText = true;
          events.push({ type: 'text_delta', text: inner.delta.text });
        }
        return events.length > 0 ? events : [{ type: 'ignore' }];
      }

      if (innerType === 'message_delta') {
        const usage = extractGenericUsage(inner);
        if (usage) {
          events.push(recordUsageOnState(state, usage));
        }
        return events.length > 0 ? events : [{ type: 'ignore' }];
      }

      return [{ type: 'ignore' }];
    }

    if (eventType === 'assistant' && isRecord(parsed.message)) {
      if (!state.emittedDeltaText && !state.emittedAssistantText) {
        const reasoning = extractReasoningFromContentArray(parsed.message.content);
        if (reasoning.length > 0) {
          events.push({ type: 'reasoning_delta', text: reasoning });
        }
        const text = extractTextFromContentArray(parsed.message.content);
        if (text.length > 0) {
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
      if (parsed.is_error === true || parsed.subtype === 'error') {
        return [
          {
            type: 'error',
            message: extractErrorMessage(parsed) ?? 'claude CLI returned an error result',
          },
        ];
      }
      if (
        typeof parsed.result === 'string' &&
        parsed.result.length > 0 &&
        !state.emittedDeltaText &&
        !state.emittedAssistantText
      ) {
        state.emittedAssistantText = true;
        events.push({ type: 'text_delta', text: parsed.result });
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
