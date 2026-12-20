export interface SseFrame {
  event?: string;
  data: string;
}

function createAbortError(reason: unknown): Error {
  if (reason instanceof Error) {
    return reason;
  }
  const error = new Error(typeof reason === 'string' ? reason : 'The operation was aborted');
  error.name = 'AbortError';
  return error;
}

export async function* parseSseStream(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncIterable<SseFrame> {
  if (signal?.aborted) {
    throw createAbortError(signal.reason);
  }

  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: false });
  let buffer = '';
  let currentEvent: string | undefined;
  let dataLines: string[] = [];

  const onAbort = (): void => {
    void reader.cancel(signal?.reason).catch(() => {
      // Cancellation errors are expected during abort teardown.
    });
  };

  signal?.addEventListener('abort', onAbort, { once: true });

  const processLine = (line: string): SseFrame | null => {
    if (line.length === 0) {
      if (dataLines.length === 0 && currentEvent === undefined) {
        return null;
      }
      const frame: SseFrame = {
        data: dataLines.join('\n'),
      };
      if (currentEvent !== undefined) {
        frame.event = currentEvent;
      }
      currentEvent = undefined;
      dataLines = [];
      return frame;
    }

    if (line.startsWith(':')) {
      return null;
    }

    const colonIndex = line.indexOf(':');
    const field = colonIndex === -1 ? line : line.slice(0, colonIndex);
    let value = colonIndex === -1 ? '' : line.slice(colonIndex + 1);
    if (value.startsWith(' ')) {
      value = value.slice(1);
    }

    if (field === 'event') {
      currentEvent = value;
    } else if (field === 'data') {
      dataLines.push(value);
    }

    return null;
  };

  const drainBuffer = (isFinal: boolean): SseFrame[] => {
    const frames: SseFrame[] = [];
    let start = 0;

    for (let i = 0; i < buffer.length; i += 1) {
      const ch = buffer[i];
      if (ch === '\n') {
        const line = buffer.slice(start, i);
        const frame = processLine(line);
        if (frame) {
          frames.push(frame);
        }
        start = i + 1;
      } else if (ch === '\r') {
        if (i + 1 === buffer.length && !isFinal) {
          // Wait for next chunk in case this is a split CRLF.
          break;
        }
        const line = buffer.slice(start, i);
        const frame = processLine(line);
        if (frame) {
          frames.push(frame);
        }
        if (buffer[i + 1] === '\n') {
          i += 1;
        }
        start = i + 1;
      }
    }

    buffer = buffer.slice(start);

    if (isFinal) {
      if (buffer.length > 0) {
        const frame = processLine(buffer);
        if (frame) {
          frames.push(frame);
        }
        buffer = '';
      }
      const trailing = processLine('');
      if (trailing) {
        frames.push(trailing);
      }
    }

    return frames;
  };

  try {
    while (true) {
      if (signal?.aborted) {
        throw createAbortError(signal.reason);
      }

      const { done, value } = await reader.read();
      if (signal?.aborted) {
        throw createAbortError(signal.reason);
      }

      if (done) {
        buffer += decoder.decode();
        for (const frame of drainBuffer(true)) {
          yield frame;
        }
        return;
      }

      buffer += decoder.decode(value, { stream: true });
      for (const frame of drainBuffer(false)) {
        yield frame;
      }
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    try {
      await reader.cancel();
    } catch {
      // Stream may already be closed or errored.
    }
    try {
      reader.releaseLock();
    } catch {
      // Reader lock may already be released.
    }
  }
}
