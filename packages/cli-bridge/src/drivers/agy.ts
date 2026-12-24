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
  MODEL_ID_REGEX,
  isRecord,
} from '../core/types.js';

export const agyDriver: CliDriver = {
  id: 'agy',
  defaultBinary: 'agy',
  modelsArgs: ['models'],

  buildArgs(options: DriverRunOptions): string[] {
    const timeoutSec = Math.max(1, Math.ceil(options.timeoutMs / 1000));
    const args = [
      '--print',
      '--output-format',
      'stream-json',
      '--disable-slash-commands',
      '--sandbox',
      '--mode',
      'plan',
      '--print-timeout',
      `${timeoutSec}s`,
    ];

    if (options.model) {
      args.push('--model', options.model);
    }
    if (options.config.effort) {
      args.push('--effort', options.config.effort);
    }
    if (options.config.extraArgs.length > 0) {
      args.push(...options.config.extraArgs);
    }

    return args;
  },

  parseModelsOutput(stdout: string): string[] {
    const models = new Set<string>();
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.length === 0) {
        continue;
      }
      if (/^(fetching|loading|usage|available|error)\b/i.test(line)) {
        continue;
      }
      let candidate: string | undefined;
      if (line.includes('\t')) {
        candidate = line.split('\t')[0]?.trim();
      } else if (!/\s/.test(line)) {
        candidate = line;
      }
      if (candidate && MODEL_ID_REGEX.test(candidate)) {
        models.add(candidate);
      }
    }
    return Array.from(models);
  },

  mapNdjsonEvent(parsed: Record<string, unknown>, state: DriverParseState): BridgeStreamEvent[] {
    const eventType = typeof parsed.type === 'string' ? parsed.type : '';
    const events: BridgeStreamEvent[] = [];

    if (
      eventType === 'system' ||
      eventType === 'init' ||
      eventType === 'status' ||
      eventType === 'ping'
    ) {
      return [{ type: 'ignore' }];
    }

    if (eventType === 'error') {
      return [{ type: 'error', message: extractErrorMessage(parsed) ?? 'agy CLI error' }];
    }

    if (eventType === 'stream_event' && isRecord(parsed.event)) {
      const inner = parsed.event;
      const innerType = typeof inner.type === 'string' ? inner.type : '';
      if (innerType === 'content_block_delta' && isRecord(inner.delta)) {
        if (
          (inner.delta.type === 'thinking_delta' || inner.delta.type === 'reasoning_delta') &&
          typeof inner.delta.thinking === 'string' &&
          inner.delta.thinking.length > 0
        ) {
          events.push({ type: 'reasoning_delta', text: inner.delta.thinking });
        } else if (typeof inner.delta.text === 'string' && inner.delta.text.length > 0) {
          state.emittedDeltaText = true;
          events.push({ type: 'text_delta', text: inner.delta.text });
        }
      } else if (innerType === 'content_block_start' && isRecord(inner.content_block)) {
        const block = inner.content_block;
        if (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
          state.emittedDeltaText = true;
          events.push({ type: 'text_delta', text: block.text });
        } else if (
          block.type === 'thinking' &&
          typeof block.thinking === 'string' &&
          block.thinking.length > 0
        ) {
          events.push({ type: 'reasoning_delta', text: block.thinking });
        }
      }
      const usage = extractGenericUsage(inner) ?? extractGenericUsage(parsed);
      if (usage) {
        events.push(recordUsageOnState(state, usage));
      }
      return events.length > 0 ? events : [{ type: 'ignore' }];
    }

    if (eventType === 'reasoning_delta' || eventType === 'thinking_delta') {
      const reasoning =
        typeof parsed.text === 'string'
          ? parsed.text
          : typeof parsed.delta === 'string'
            ? parsed.delta
            : typeof parsed.thinking === 'string'
              ? parsed.thinking
              : '';
      if (reasoning.length > 0) {
        return [{ type: 'reasoning_delta', text: reasoning }];
      }
      return [{ type: 'ignore' }];
    }

    if (eventType === 'text_delta' || eventType === 'delta' || eventType === 'chunk') {
      return extractPolymorphicDelta(parsed, state);
    }

    if (eventType === 'assistant' && isRecord(parsed.message)) {
      const reasoning = extractReasoningFromContentArray(parsed.message.content);
      if (reasoning.length > 0 && !state.emittedDeltaText) {
        events.push({ type: 'reasoning_delta', text: reasoning });
      }
      const text = extractTextFromContentArray(parsed.message.content);
      if (text.length > 0 && !state.emittedDeltaText && !state.emittedAssistantText) {
        state.emittedAssistantText = true;
        events.push({ type: 'text_delta', text });
      }
      const usage = extractGenericUsage(parsed);
      if (usage) {
        events.push(recordUsageOnState(state, usage));
      }
      return events.length > 0 ? events : [{ type: 'ignore' }];
    }

    if (eventType === 'result') {
      if (parsed.is_error === true || parsed.status === 'error') {
        events.push({
          type: 'error',
          message: extractErrorMessage(parsed) ?? 'agy CLI returned an error result',
        });
        return events;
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
