import {
  type BridgeStreamEvent,
  type CliDriver,
  type DriverParseState,
  type OutputMode,
  isRecord,
} from './types.js';

export interface EstimatedUsage {
  promptTokens: number;
  completionTokens: number;
}

export function estimateHeuristicUsage(promptChars: number, outputChars: number): EstimatedUsage {
  return {
    promptTokens: Math.max(0, Math.ceil(promptChars / 4)),
    completionTokens: Math.max(0, Math.ceil(outputChars / 4)),
  };
}

export function createDriverParseState(): DriverParseState {
  return {
    emittedDeltaText: false,
    emittedAssistantText: false,
    inputTokens: 0,
    outputTokens: 0,
    nativeToolAttemptSuppressed: false,
    suppressedNativeToolKinds: [],
  };
}

export class IncrementalLineDecoder {
  private readonly decoder = new TextDecoder('utf-8');
  private buffer = '';

  push(chunk: Uint8Array): string[] {
    this.buffer += this.decoder.decode(chunk, { stream: true });
    return this.drainLines();
  }

  flush(): string[] {
    this.buffer += this.decoder.decode();
    const lines = this.drainLines();
    if (this.buffer.length > 0) {
      lines.push(this.buffer);
      this.buffer = '';
    }
    return lines;
  }

  private drainLines(): string[] {
    const lines: string[] = [];
    let newlineIndex = this.buffer.indexOf('\n');
    while (newlineIndex >= 0) {
      let line = this.buffer.slice(0, newlineIndex);
      if (line.endsWith('\r')) {
        line = line.slice(0, -1);
      }
      lines.push(line);
      this.buffer = this.buffer.slice(newlineIndex + 1);
      newlineIndex = this.buffer.indexOf('\n');
    }
    return lines;
  }
}

function readFiniteNonNegativeNumber(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return value;
}

export function extractGenericUsage(
  obj: Record<string, unknown>,
): { inputTokens: number; outputTokens: number } | null {
  const candidates: Array<Record<string, unknown>> = [];

  if (isRecord(obj.usage)) {
    candidates.push(obj.usage);
  }
  if (isRecord(obj.stats)) {
    candidates.push(obj.stats);
  }
  if (isRecord(obj.part) && isRecord(obj.part.tokens)) {
    candidates.push(obj.part.tokens);
  }
  if (isRecord(obj.message) && isRecord(obj.message.usage)) {
    candidates.push(obj.message.usage);
  }
  if (isRecord(obj.event)) {
    if (isRecord(obj.event.usage)) {
      candidates.push(obj.event.usage);
    }
    if (isRecord(obj.event.message) && isRecord(obj.event.message.usage)) {
      candidates.push(obj.event.message.usage);
    }
  }
  if (isRecord(obj.tokens)) {
    candidates.push(obj.tokens);
  }

  for (const candidate of candidates) {
    const input =
      readFiniteNonNegativeNumber(candidate.input_tokens) ??
      readFiniteNonNegativeNumber(candidate.prompt_tokens) ??
      readFiniteNonNegativeNumber(candidate.inputTokens) ??
      readFiniteNonNegativeNumber(candidate.input);
    const output =
      readFiniteNonNegativeNumber(candidate.output_tokens) ??
      readFiniteNonNegativeNumber(candidate.completion_tokens) ??
      readFiniteNonNegativeNumber(candidate.outputTokens) ??
      readFiniteNonNegativeNumber(candidate.output);

    if (input !== undefined || output !== undefined) {
      return {
        inputTokens: input ?? 0,
        outputTokens: output ?? 0,
      };
    }
  }

  return null;
}

export function extractTextFromContentArray(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  const parts: string[] = [];
  for (const block of content) {
    if (isRecord(block) && typeof block.text === 'string' && block.text.length > 0) {
      if (block.type === undefined || block.type === 'text' || block.type === 'output_text') {
        parts.push(block.text);
      }
    }
  }
  return parts.join('');
}

export function extractReasoningFromContentArray(content: unknown): string {
  if (!Array.isArray(content)) {
    return '';
  }
  const parts: string[] = [];
  for (const block of content) {
    if (!isRecord(block)) {
      continue;
    }
    if (block.type === 'thinking' && typeof block.thinking === 'string') {
      parts.push(block.thinking);
    } else if (block.type === 'reasoning' && typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  return parts.join('');
}

export function recordUsageOnState(
  state: DriverParseState,
  usage: { inputTokens: number; outputTokens: number },
): BridgeStreamEvent {
  if (usage.inputTokens > state.inputTokens) {
    state.inputTokens = usage.inputTokens;
  }
  if (usage.outputTokens > state.outputTokens) {
    state.outputTokens = usage.outputTokens;
  }
  return {
    type: 'usage',
    inputTokens: state.inputTokens,
    outputTokens: state.outputTokens,
  };
}

export function extractErrorMessage(obj: Record<string, unknown>): string | null {
  if (typeof obj.error === 'string' && obj.error.length > 0) {
    return obj.error;
  }
  if (
    isRecord(obj.error) &&
    typeof obj.error.message === 'string' &&
    obj.error.message.length > 0
  ) {
    return obj.error.message;
  }
  if (typeof obj.message === 'string' && obj.message.length > 0) {
    return obj.message;
  }
  if (typeof obj.result === 'string' && obj.result.length > 0) {
    return obj.result;
  }
  return null;
}

export function extractPolymorphicDelta(
  obj: Record<string, unknown>,
  state: DriverParseState,
): BridgeStreamEvent[] {
  const events: BridgeStreamEvent[] = [];

  if (isRecord(obj.delta)) {
    if (
      (obj.delta.type === 'thinking_delta' || obj.delta.type === 'reasoning_delta') &&
      typeof obj.delta.thinking === 'string' &&
      obj.delta.thinking.length > 0
    ) {
      events.push({ type: 'reasoning_delta', text: obj.delta.thinking });
    } else if (typeof obj.delta.text === 'string' && obj.delta.text.length > 0) {
      state.emittedDeltaText = true;
      events.push({ type: 'text_delta', text: obj.delta.text });
    }
  } else if (typeof obj.delta === 'string' && obj.delta.length > 0) {
    state.emittedDeltaText = true;
    events.push({ type: 'text_delta', text: obj.delta });
  } else if (typeof obj.text === 'string' && obj.text.length > 0) {
    state.emittedDeltaText = true;
    events.push({ type: 'text_delta', text: obj.text });
  } else if (typeof obj.content === 'string' && obj.content.length > 0) {
    state.emittedDeltaText = true;
    events.push({ type: 'text_delta', text: obj.content });
  } else if (isRecord(obj.message)) {
    const contentText = extractTextFromContentArray(obj.message.content);
    if (contentText.length > 0 && !state.emittedDeltaText && !state.emittedAssistantText) {
      state.emittedAssistantText = true;
      events.push({ type: 'text_delta', text: contentText });
    }
  }

  const usage = extractGenericUsage(obj);
  if (usage) {
    events.push(recordUsageOnState(state, usage));
  }

  return events.length > 0 ? events : [{ type: 'ignore' }];
}

const NATIVE_TOOL_EVENT_TYPES: ReadonlySet<string> = new Set([
  'tool_use',
  'tool_call',
  'tool_result',
  'tool',
  'function_call',
  'functioncall',
  'command_execution',
  'mcp_tool_call',
  'tool_use_delta',
  'input_json_delta',
]);

const NATIVE_TOOL_ITEM_TYPES: ReadonlySet<string> = new Set([
  'command_execution',
  'mcp_tool_call',
  'tool_use',
  'tool_call',
  'tool_result',
  'function_call',
  'functioncall',
  'file_change',
  'web_search',
]);

const AGY_NATIVE_TOOL_STEP_TYPES: ReadonlySet<string> = new Set([
  'run_command',
  'read_file',
  'write_file',
  'edit_file',
  'multi_replace_file_content',
  'replace_file_content',
  'grep_search',
  'find_by_name',
  'list_dir',
  'search_web',
  'read_url_content',
  'browser_subagent',
  'invoke_subagent',
  'run_workflow',
  'call_mcp_tool',
]);

const MAX_TRACKED_SUPPRESSED_KINDS = 16;

const NATIVE_TOOL_CONTENT_BLOCK_TYPES: ReadonlySet<string> = new Set([
  'tool_use',
  'server_tool_use',
  'mcp_tool_use',
  'tool_call',
  'function_call',
  'functioncall',
  'command_execution',
]);

export interface NativeToolDetectionResult {
  suppressed: boolean;
  dropEntireEvent: boolean;
  eventKind: string;
}

function contentArrayHasNativeTool(content: unknown): string | null {
  if (!Array.isArray(content)) {
    return null;
  }
  for (const block of content) {
    if (!isRecord(block)) {
      continue;
    }
    if (
      typeof block.type === 'string' &&
      NATIVE_TOOL_CONTENT_BLOCK_TYPES.has(block.type.toLowerCase())
    ) {
      return block.type;
    }
    if (isRecord(block.functionCall) || isRecord(block.function_call)) {
      return 'functionCall';
    }
  }
  return null;
}

export function detectNativeToolEvent(
  parsed: Record<string, unknown>,
): NativeToolDetectionResult | null {
  const topType = typeof parsed.type === 'string' ? parsed.type : '';
  const topTypeLower = topType.toLowerCase();

  if (topTypeLower.length > 0 && NATIVE_TOOL_EVENT_TYPES.has(topTypeLower)) {
    return { suppressed: true, dropEntireEvent: true, eventKind: topType };
  }

  if (isRecord(parsed.functionCall) || isRecord(parsed.function_call)) {
    return { suppressed: true, dropEntireEvent: true, eventKind: 'functionCall' };
  }

  if (isRecord(parsed.tool_use) || isRecord(parsed.command_execution)) {
    return {
      suppressed: true,
      dropEntireEvent: true,
      eventKind: isRecord(parsed.command_execution) ? 'command_execution' : 'tool_use',
    };
  }

  // Claude stream_event wrappers (content_block_start tool_use / content_block_delta input_json_delta)
  if (topType === 'stream_event' && isRecord(parsed.event)) {
    const inner = parsed.event;
    const innerType = typeof inner.type === 'string' ? inner.type : '';
    if (innerType === 'content_block_start' && isRecord(inner.content_block)) {
      const blockType =
        typeof inner.content_block.type === 'string' ? inner.content_block.type : '';
      if (NATIVE_TOOL_CONTENT_BLOCK_TYPES.has(blockType.toLowerCase())) {
        return { suppressed: true, dropEntireEvent: true, eventKind: blockType };
      }
    }
    if (innerType === 'content_block_delta' && isRecord(inner.delta)) {
      const deltaType = typeof inner.delta.type === 'string' ? inner.delta.type : '';
      if (deltaType === 'input_json_delta') {
        return { suppressed: true, dropEntireEvent: true, eventKind: 'input_json_delta' };
      }
    }
  }

  // Agy step_update native tool steps
  if (parsed.event === 'step_update' && isRecord(parsed.step_update)) {
    const stepType =
      typeof parsed.step_update.step_type === 'string' ? parsed.step_update.step_type : '';
    const stepTypeLower = stepType.toLowerCase();
    if (
      stepTypeLower.length > 0 &&
      (NATIVE_TOOL_ITEM_TYPES.has(stepTypeLower) ||
        AGY_NATIVE_TOOL_STEP_TYPES.has(stepTypeLower) ||
        stepTypeLower.includes('tool'))
    ) {
      return { suppressed: true, dropEntireEvent: true, eventKind: stepType };
    }
  }

  // Codex item.* events (command_execution, mcp_tool_call, file_change, etc.)
  if (isRecord(parsed.item) && typeof parsed.item.type === 'string') {
    const itemType = parsed.item.type;
    if (NATIVE_TOOL_ITEM_TYPES.has(itemType.toLowerCase())) {
      return { suppressed: true, dropEntireEvent: true, eventKind: itemType };
    }
  }

  // OpenCode part events with tool invocations
  if (isRecord(parsed.part) && typeof parsed.part.type === 'string') {
    const partType = parsed.part.type;
    const partTypeLower = partType.toLowerCase();
    if (
      partTypeLower === 'tool' ||
      partTypeLower === 'tool-invocation' ||
      NATIVE_TOOL_EVENT_TYPES.has(partTypeLower)
    ) {
      return { suppressed: true, dropEntireEvent: true, eventKind: partType };
    }
  }

  // Composite assistant/message payloads that may contain both text and native tool_use/functionCall blocks
  const msgContentKind =
    (isRecord(parsed.message) ? contentArrayHasNativeTool(parsed.message.content) : null) ??
    contentArrayHasNativeTool(parsed.content) ??
    contentArrayHasNativeTool(parsed.parts);
  if (msgContentKind) {
    return { suppressed: true, dropEntireEvent: false, eventKind: msgContentKind };
  }

  return null;
}

export class NdjsonStreamParser {
  private readonly driver: Pick<CliDriver, 'mapNdjsonEvent'>;
  private readonly outputMode: OutputMode;
  private readonly state: DriverParseState = createDriverParseState();
  private readonly lineDecoder = new IncrementalLineDecoder();
  private readonly rawTextDecoder = new TextDecoder('utf-8');
  private emittedPlainTextLine = false;

  constructor(driver: Pick<CliDriver, 'mapNdjsonEvent'>, outputMode: OutputMode = 'auto') {
    this.driver = driver;
    this.outputMode = outputMode;
  }

  push(chunk: Uint8Array): BridgeStreamEvent[] {
    if (this.outputMode === 'text') {
      const text = this.rawTextDecoder.decode(chunk, { stream: true });
      return text.length > 0 ? [{ type: 'text_delta', text }] : [];
    }
    const lines = this.lineDecoder.push(chunk);
    return this.processLines(lines);
  }

  flush(): BridgeStreamEvent[] {
    if (this.outputMode === 'text') {
      const text = this.rawTextDecoder.decode();
      return text.length > 0 ? [{ type: 'text_delta', text }] : [];
    }
    const lines = this.lineDecoder.flush();
    return this.processLines(lines);
  }

  getState(): DriverParseState {
    return this.state;
  }

  private processLines(lines: readonly string[]): BridgeStreamEvent[] {
    const events: BridgeStreamEvent[] = [];

    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.length === 0) {
        continue;
      }

      let parsed: unknown;
      let parsedAsObject = false;
      if (trimmed.startsWith('{')) {
        try {
          parsed = JSON.parse(trimmed);
          parsedAsObject = isRecord(parsed);
        } catch {
          parsedAsObject = false;
        }
      }

      if (parsedAsObject && isRecord(parsed)) {
        const nativeTool = detectNativeToolEvent(parsed);
        if (nativeTool) {
          this.state.nativeToolAttemptSuppressed = true;
          if (
            this.state.suppressedNativeToolKinds.length < MAX_TRACKED_SUPPRESSED_KINDS &&
            !this.state.suppressedNativeToolKinds.includes(nativeTool.eventKind)
          ) {
            this.state.suppressedNativeToolKinds.push(nativeTool.eventKind);
          }
          events.push({
            type: 'native_tool_suppressed',
            eventKind: nativeTool.eventKind,
          });
          if (nativeTool.dropEntireEvent) {
            continue;
          }
        }
        const mapped = this.driver.mapNdjsonEvent(parsed, this.state);
        for (const event of mapped) {
          if (event.type !== 'ignore') {
            events.push(event);
          }
        }
        continue;
      }

      if (this.outputMode === 'ndjson') {
        continue;
      }

      const prefix = this.emittedPlainTextLine ? '\n' : '';
      this.emittedPlainTextLine = true;
      this.state.emittedDeltaText = true;
      events.push({ type: 'text_delta', text: `${prefix}${line}` });
    }

    return events;
  }
}
