import type { PlaygroundChatRequest, PlaygroundMessage } from './types.js';

export const PLAYGROUND_TEMPERATURE_MIN = 1;
export const PLAYGROUND_TEMPERATURE_MAX = 2;
export const PLAYGROUND_TEMPERATURE_STEP = 0.1;
export const PLAYGROUND_TEMPERATURE_INITIAL = 1;

export interface BuildPlaygroundChatPayloadInput {
  model: string;
  messages: PlaygroundMessage[];
  system?: string;
  stream?: boolean;
  /** Explicit temperature override (>= 1), or null/undefined to use provider/model default. */
  temperature?: number | null;
  maxTokens?: number;
  protocol: 'openai' | 'anthropic';
}

/**
 * Clamps a numeric temperature to the playground's allowed range [1, 2]
 * rounded to a single decimal place to match the 0.1 slider step.
 */
export function clampPlaygroundTemperature(value: number): number {
  if (!Number.isFinite(value)) {
    return PLAYGROUND_TEMPERATURE_INITIAL;
  }
  const clamped = Math.min(PLAYGROUND_TEMPERATURE_MAX, Math.max(PLAYGROUND_TEMPERATURE_MIN, value));
  return Math.round(clamped * 10) / 10;
}

/**
 * Parses a raw input string for playground temperature.
 * Returns null for empty or non-numeric strings; otherwise clamps to [1, 2].
 */
export function parsePlaygroundTemperatureInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) {
    return null;
  }
  return clampPlaygroundTemperature(parsed);
}

/**
 * Formats the current playground temperature setting for display.
 * Unset temperature renders as "Default".
 */
export function formatPlaygroundTemperature(value: number | null): string {
  if (value === null) {
    return 'Default';
  }
  return clampPlaygroundTemperature(value).toFixed(1);
}

/**
 * Builds the JSON request payload for POST /admin/playground/chat.
 * Omits `temperature` completely when unset (Default) so the upstream
 * provider/model uses its own default, and enforces >= 1 when explicitly set.
 */
export function buildPlaygroundChatPayload(
  input: BuildPlaygroundChatPayloadInput,
): PlaygroundChatRequest {
  const payload: PlaygroundChatRequest = {
    model: input.model.trim(),
    messages: input.messages,
    stream: input.stream ?? true,
    protocol: input.protocol,
  };

  const trimmedSystem = input.system?.trim();
  if (trimmedSystem && trimmedSystem.length > 0) {
    payload.system = trimmedSystem;
  }

  if (
    input.temperature !== null &&
    input.temperature !== undefined &&
    Number.isFinite(input.temperature)
  ) {
    payload.temperature = clampPlaygroundTemperature(input.temperature);
  }

  if (input.maxTokens !== undefined) {
    payload.maxTokens = input.maxTokens;
  }

  return payload;
}
