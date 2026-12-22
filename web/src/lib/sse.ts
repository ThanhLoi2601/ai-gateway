import { notifyUnauthorized, parseApiError } from './api';
import type { PlaygroundChatRequest, PlaygroundMeta, PlaygroundSseEvent } from './types';

function dispatchFrame(
  eventName: string,
  dataLines: string[],
  onEvent: (event: PlaygroundSseEvent) => void,
): void {
  if (dataLines.length === 0) {
    return;
  }
  const raw = dataLines.join('\n').trim();
  if (raw.length === 0) {
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== 'object') {
    return;
  }

  const record = parsed as Record<string, unknown>;
  if (eventName === 'delta') {
    if (
      (record.type === 'text' || record.type === 'reasoning') &&
      typeof record.text === 'string'
    ) {
      onEvent({
        event: 'delta',
        data: { type: record.type, text: record.text },
      });
    }
    return;
  }

  if (eventName === 'meta') {
    onEvent({ event: 'meta', data: record as unknown as PlaygroundMeta });
    return;
  }

  if (eventName === 'error') {
    onEvent({
      event: 'error',
      data: {
        code: typeof record.code === 'string' ? record.code : 'stream_error',
        message: typeof record.message === 'string' ? record.message : 'Playground stream error',
      },
    });
    return;
  }

  if (eventName === 'done') {
    onEvent({
      event: 'done',
      data: {
        finishReason: typeof record.finishReason === 'string' ? record.finishReason : 'stop',
      },
    });
  }
}

export async function streamPlaygroundChat(
  payload: PlaygroundChatRequest,
  signal: AbortSignal,
  onEvent: (event: PlaygroundSseEvent) => void,
): Promise<void> {
  const response = await fetch('/admin/playground/chat', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Requested-With': 'fetch',
    },
    body: JSON.stringify({ ...payload, stream: true }),
    credentials: 'include',
    signal,
  });

  if (!response.ok) {
    const error = await parseApiError(response);
    if (error.status === 401) {
      notifyUnauthorized();
    }
    throw error;
  }

  if (!response.body) {
    throw new Error('Playground returned an empty stream body');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let currentEvent = 'message';
  let dataLines: string[] = [];

  const processLine = (line: string): void => {
    if (line.length === 0) {
      dispatchFrame(currentEvent, dataLines, onEvent);
      currentEvent = 'message';
      dataLines = [];
      return;
    }
    if (line.startsWith(':')) {
      return;
    }
    const colonIdx = line.indexOf(':');
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
    if (value.startsWith(' ')) {
      value = value.slice(1);
    }
    if (field === 'event') {
      currentEvent = value;
    } else if (field === 'data') {
      dataLines.push(value);
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });

      let start = 0;
      for (let i = 0; i < buffer.length; i += 1) {
        const ch = buffer[i];
        if (ch === '\n') {
          processLine(buffer.slice(start, i));
          start = i + 1;
        } else if (ch === '\r') {
          if (i + 1 === buffer.length) {
            break;
          }
          processLine(buffer.slice(start, i));
          if (buffer[i + 1] === '\n') {
            i += 1;
          }
          start = i + 1;
        }
      }
      buffer = buffer.slice(start);
    }

    buffer += decoder.decode();
    if (buffer.length > 0) {
      const finalLine = buffer.endsWith('\r') ? buffer.slice(0, -1) : buffer;
      processLine(finalLine);
    }
    processLine('');
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Stream may already be completed or aborted.
    }
    try {
      reader.releaseLock();
    } catch {
      // Lock may already be released.
    }
  }
}
