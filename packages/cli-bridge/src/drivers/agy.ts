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
    // NOTE: `agy --print` (`-p`) takes a string prompt argument, not a boolean flag.
    // Omitting `--print` with `--output-format stream-json` and piped stdin runs
    // non-interactive print mode reading the full prompt from stdin.
    const args = [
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
    const agyEvent = typeof parsed.event === 'string' ? parsed.event : '';
    const eventType = typeof parsed.type === 'string' ? parsed.type : '';
    const events: BridgeStreamEvent[] = [];

    if (agyEvent.length > 0) {
      if (
        agyEvent === 'init' ||
        agyEvent === 'system' ||
        agyEvent === 'status' ||
        agyEvent === 'ping'
      ) {
        return [{ type: 'ignore' }];
      }

      if (agyEvent === 'error') {
        return [{ type: 'error', message: extractErrorMessage(parsed) ?? 'agy CLI error' }];
      }

      if (agyEvent === 'step_update' && isRecord(parsed.step_update)) {
        const stepUpdate = parsed.step_update;
        const stepType = typeof stepUpdate.step_type === 'string' ? stepUpdate.step_type : '';
        const stepState = typeof stepUpdate.state === 'string' ? stepUpdate.state : '';

        if (
          stepState.toUpperCase() === 'ERROR' ||
          (typeof stepUpdate.error === 'string' && stepUpdate.error.length > 0)
        ) {
          return [
            {
              type: 'error',
              message:
                extractErrorMessage(stepUpdate) ??
                extractErrorMessage(parsed) ??
                'agy CLI step error',
            },
          ];
        }

        if (stepType !== 'user_input') {
          const thinkingDelta =
            typeof stepUpdate.thinking_delta === 'string'
              ? stepUpdate.thinking_delta
              : typeof stepUpdate.reasoning_delta === 'string'
                ? stepUpdate.reasoning_delta
                : typeof stepUpdate.thought_delta === 'string'
                  ? stepUpdate.thought_delta
                  : '';
          if (thinkingDelta.length > 0) {
            events.push({ type: 'reasoning_delta', text: thinkingDelta });
          }

          if (typeof stepUpdate.text_delta === 'string' && stepUpdate.text_delta.length > 0) {
            if (stepType === 'thinking' || stepType === 'thought' || stepType === 'reasoning') {
              events.push({ type: 'reasoning_delta', text: stepUpdate.text_delta });
            } else {
              state.emittedDeltaText = true;
              events.push({ type: 'text_delta', text: stepUpdate.text_delta });
            }
          }
        }

        const usage = extractGenericUsage(stepUpdate) ?? extractGenericUsage(parsed);
        if (usage) {
          events.push(recordUsageOnState(state, usage));
        }
        return events.length > 0 ? events : [{ type: 'ignore' }];
      }

      if (agyEvent === 'result') {
        const resObj = isRecord(parsed.result) ? parsed.result : parsed;
        const status = typeof resObj.status === 'string' ? resObj.status.toUpperCase() : '';
        const finishedReason =
          typeof resObj.finished_reason === 'string' ? resObj.finished_reason.toLowerCase() : '';
        const hasErrorField = typeof resObj.error === 'string' && resObj.error.length > 0;

        if (
          status === 'ERROR' ||
          resObj.is_error === true ||
          finishedReason === 'error' ||
          hasErrorField
        ) {
          return [
            {
              type: 'error',
              message:
                extractErrorMessage(resObj) ??
                extractErrorMessage(parsed) ??
                'agy CLI returned an error result',
            },
          ];
        }

        const fallbackText =
          typeof resObj.response === 'string'
            ? resObj.response
            : typeof resObj.result === 'string'
              ? resObj.result
              : '';
        if (fallbackText.length > 0 && !state.emittedDeltaText && !state.emittedAssistantText) {
          state.emittedAssistantText = true;
          events.push({ type: 'text_delta', text: fallbackText });
        }

        const usage = extractGenericUsage(resObj) ?? extractGenericUsage(parsed);
        if (usage) {
          events.push(recordUsageOnState(state, usage));
        }
        return events.length > 0 ? events : [{ type: 'ignore' }];
      }
    }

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
