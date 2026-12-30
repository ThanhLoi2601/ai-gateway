import { describe, expect, it } from 'vitest';
import {
  PLAYGROUND_TEMPERATURE_INITIAL,
  PLAYGROUND_TEMPERATURE_MAX,
  PLAYGROUND_TEMPERATURE_MIN,
  PLAYGROUND_TEMPERATURE_STEP,
  buildPlaygroundChatPayload,
  clampPlaygroundTemperature,
  formatPlaygroundTemperature,
  parsePlaygroundTemperatureInput,
} from '../../web/src/lib/playground.js';

describe('playground temperature helpers & payload builder', () => {
  it('defines min=1, max=2, step=0.1, and initial=1.0 constraints', () => {
    expect(PLAYGROUND_TEMPERATURE_MIN).toBe(1);
    expect(PLAYGROUND_TEMPERATURE_MAX).toBe(2);
    expect(PLAYGROUND_TEMPERATURE_STEP).toBe(0.1);
    expect(PLAYGROUND_TEMPERATURE_INITIAL).toBe(1);
  });

  it('omits temperature key when temperature is null or undefined (Default)', () => {
    const withNull = buildPlaygroundChatPayload({
      model: 'smart',
      messages: [{ role: 'user', content: 'hello' }],
      temperature: null,
      protocol: 'openai',
    });
    expect('temperature' in withNull).toBe(false);
    expect(Object.keys(withNull)).not.toContain('temperature');
    expect(JSON.stringify(withNull)).not.toContain('temperature');

    const withUndefined = buildPlaygroundChatPayload({
      model: 'smart',
      messages: [{ role: 'user', content: 'hello' }],
      protocol: 'anthropic',
    });
    expect('temperature' in withUndefined).toBe(false);
    expect(JSON.stringify(withUndefined)).not.toContain('temperature');
  });

  it('omits temperature key when temperature is NaN or Infinity', () => {
    const withNaN = buildPlaygroundChatPayload({
      model: 'smart',
      messages: [{ role: 'user', content: 'hello' }],
      temperature: Number.NaN,
      protocol: 'openai',
    });
    expect('temperature' in withNaN).toBe(false);

    const withInfinity = buildPlaygroundChatPayload({
      model: 'smart',
      messages: [{ role: 'user', content: 'hello' }],
      temperature: Number.POSITIVE_INFINITY,
      protocol: 'openai',
    });
    expect('temperature' in withInfinity).toBe(false);
  });

  it('includes temperature >= 1 when explicitly set and clamps out-of-range values', () => {
    const atMin = buildPlaygroundChatPayload({
      model: 'smart',
      messages: [{ role: 'user', content: 'hello' }],
      temperature: 1,
      protocol: 'openai',
    });
    expect(atMin.temperature).toBe(1);

    const belowMin = buildPlaygroundChatPayload({
      model: 'smart',
      messages: [{ role: 'user', content: 'hello' }],
      temperature: 0.7,
      protocol: 'openai',
    });
    expect(belowMin.temperature).toBe(1);

    const atZero = buildPlaygroundChatPayload({
      model: 'smart',
      messages: [{ role: 'user', content: 'hello' }],
      temperature: 0,
      protocol: 'openai',
    });
    expect(atZero.temperature).toBe(1);

    const inRange = buildPlaygroundChatPayload({
      model: 'smart',
      messages: [{ role: 'user', content: 'hello' }],
      temperature: 1.4,
      protocol: 'anthropic',
    });
    expect(inRange.temperature).toBe(1.4);

    const aboveMax = buildPlaygroundChatPayload({
      model: 'smart',
      messages: [{ role: 'user', content: 'hello' }],
      temperature: 3.5,
      protocol: 'openai',
    });
    expect(aboveMax.temperature).toBe(2);
  });

  it('omits empty system prompt and preserves trimmed system, maxTokens, stream, and protocol', () => {
    const withoutSystem = buildPlaygroundChatPayload({
      model: '  smart  ',
      messages: [{ role: 'user', content: 'hi' }],
      system: '   ',
      stream: true,
      temperature: null,
      maxTokens: 1024,
      protocol: 'openai',
    });
    expect(withoutSystem).toEqual({
      model: 'smart',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
      maxTokens: 1024,
      protocol: 'openai',
    });
    expect('system' in withoutSystem).toBe(false);
    expect('temperature' in withoutSystem).toBe(false);

    const withSystem = buildPlaygroundChatPayload({
      model: 'smart',
      messages: [{ role: 'user', content: 'hi' }],
      system: '  Be concise.  ',
      stream: false,
      temperature: 1.2000000000000002,
      protocol: 'anthropic',
    });
    expect(withSystem).toEqual({
      model: 'smart',
      messages: [{ role: 'user', content: 'hi' }],
      system: 'Be concise.',
      stream: false,
      temperature: 1.2,
      protocol: 'anthropic',
    });
    expect('maxTokens' in withSystem).toBe(false);
  });

  it('clamps, parses, and formats temperature values consistently', () => {
    expect(clampPlaygroundTemperature(-5)).toBe(1);
    expect(clampPlaygroundTemperature(0.7)).toBe(1);
    expect(clampPlaygroundTemperature(1)).toBe(1);
    expect(clampPlaygroundTemperature(1.3000000000000003)).toBe(1.3);
    expect(clampPlaygroundTemperature(2.5)).toBe(2);
    expect(clampPlaygroundTemperature(Number.NaN)).toBe(1);

    expect(parsePlaygroundTemperatureInput('')).toBeNull();
    expect(parsePlaygroundTemperatureInput('   ')).toBeNull();
    expect(parsePlaygroundTemperatureInput('not-a-number')).toBeNull();
    expect(parsePlaygroundTemperatureInput('0.5')).toBe(1);
    expect(parsePlaygroundTemperatureInput('1.0')).toBe(1);
    expect(parsePlaygroundTemperatureInput('1.6')).toBe(1.6);
    expect(parsePlaygroundTemperatureInput('2.8')).toBe(2);

    expect(formatPlaygroundTemperature(null)).toBe('Default');
    expect(formatPlaygroundTemperature(1)).toBe('1.0');
    expect(formatPlaygroundTemperature(0.7)).toBe('1.0');
    expect(formatPlaygroundTemperature(1.5)).toBe('1.5');
    expect(formatPlaygroundTemperature(2)).toBe('2.0');
  });
});
