import { notifyUnauthorized, parseApiError } from './api';
import { validateSafeHttpUrl } from './cli-accounts';
import type {
  CliAccountItem,
  CliAccountStatus,
  CliDriverId,
  CliInstallJobStatus,
  CliInstallSseEvent,
  CliLogEntry,
  CliLoginSseEvent,
  CliToolInfo,
  PlaygroundChatRequest,
  PlaygroundMeta,
  PlaygroundSseEvent,
} from './types';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function parseJsonFrame(dataLines: string[]): Record<string, unknown> | null {
  if (dataLines.length === 0) {
    return null;
  }
  const raw = dataLines.join('\n').trim();
  if (raw.length === 0) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseLogEntry(record: Record<string, unknown>): CliLogEntry | null {
  const stream =
    record.stream === 'stderr' ? 'stderr' : record.stream === 'stdout' ? 'stdout' : null;
  if (!stream || typeof record.line !== 'string') {
    return null;
  }
  return {
    stream,
    line: record.line,
    ts: typeof record.ts === 'number' ? record.ts : Date.now(),
  };
}

function isInstallJobStatus(value: unknown): value is CliInstallJobStatus {
  return (
    value === 'running' || value === 'succeeded' || value === 'failed' || value === 'cancelled'
  );
}

function isDriverId(value: unknown): value is CliDriverId {
  return (
    value === 'agy' ||
    value === 'claude' ||
    value === 'gemini' ||
    value === 'codex' ||
    value === 'opencode'
  );
}

function isAccountStatus(value: unknown): value is CliAccountStatus {
  return (
    value === 'pending' || value === 'authenticated' || value === 'expired' || value === 'error'
  );
}

async function consumeSseResponse(
  response: Response,
  emptyErrorMessage: string,
  onFrame: (eventName: string, dataLines: string[]) => void,
): Promise<void> {
  if (!response.ok) {
    const error = await parseApiError(response);
    if (error.status === 401) {
      notifyUnauthorized();
    }
    throw error;
  }

  if (!response.body) {
    throw new Error(emptyErrorMessage);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let currentEvent = 'message';
  let dataLines: string[] = [];

  const processLine = (line: string): void => {
    if (line.length === 0) {
      onFrame(currentEvent, dataLines);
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

function dispatchPlaygroundFrame(
  eventName: string,
  dataLines: string[],
  onEvent: (event: PlaygroundSseEvent) => void,
): void {
  const record = parseJsonFrame(dataLines);
  if (!record) {
    return;
  }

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

function dispatchInstallFrame(
  eventName: string,
  dataLines: string[],
  onEvent: (event: CliInstallSseEvent) => void,
): void {
  const record = parseJsonFrame(dataLines);
  if (!record) {
    return;
  }

  if (eventName === 'log') {
    const entry = parseLogEntry(record);
    if (entry) {
      onEvent({ event: 'log', data: entry });
    }
    return;
  }

  if (eventName === 'status') {
    if (
      typeof record.jobId === 'string' &&
      isDriverId(record.driver) &&
      isInstallJobStatus(record.status)
    ) {
      onEvent({
        event: 'status',
        data: {
          jobId: record.jobId,
          driver: record.driver,
          status: record.status,
          ts: typeof record.ts === 'number' ? record.ts : Date.now(),
        },
      });
    }
    return;
  }

  if (eventName === 'done') {
    if (
      typeof record.jobId === 'string' &&
      isDriverId(record.driver) &&
      typeof record.ok === 'boolean' &&
      isInstallJobStatus(record.status) &&
      isRecord(record.cli) &&
      isDriverId(record.cli.driver) &&
      (record.cli.status === 'detected' || record.cli.status === 'missing')
    ) {
      onEvent({
        event: 'done',
        data: {
          jobId: record.jobId,
          driver: record.driver,
          ok: record.ok,
          exitCode: typeof record.exitCode === 'number' ? record.exitCode : null,
          status: record.status,
          ...(typeof record.error === 'string' ? { error: record.error } : {}),
          cli: record.cli as Partial<CliToolInfo> & {
            driver: CliDriverId;
            status: 'detected' | 'missing';
          },
        },
      });
    }
  }
}

function dispatchLoginFrame(
  eventName: string,
  dataLines: string[],
  onEvent: (event: CliLoginSseEvent) => void,
): void {
  const record = parseJsonFrame(dataLines);
  if (!record) {
    return;
  }

  if (eventName === 'log') {
    const entry = parseLogEntry(record);
    if (entry) {
      onEvent({ event: 'log', data: entry });
    }
    return;
  }

  if (eventName === 'auth_url') {
    const safeUrl = typeof record.url === 'string' ? validateSafeHttpUrl(record.url) : null;
    if (safeUrl) {
      onEvent({
        event: 'auth_url',
        data: {
          url: safeUrl,
          ts: typeof record.ts === 'number' ? record.ts : Date.now(),
        },
      });
    }
    return;
  }

  if (eventName === 'device_code') {
    if (typeof record.code === 'string' && record.code.trim().length > 0) {
      onEvent({
        event: 'device_code',
        data: {
          code: record.code,
          ts: typeof record.ts === 'number' ? record.ts : Date.now(),
        },
      });
    }
    return;
  }

  if (eventName === 'awaiting_input') {
    onEvent({
      event: 'awaiting_input',
      data: {
        prompt: typeof record.prompt === 'string' ? record.prompt : 'Paste authorization code',
        ts: typeof record.ts === 'number' ? record.ts : Date.now(),
      },
    });
    return;
  }

  if (eventName === 'input_sent') {
    onEvent({
      event: 'input_sent',
      data: {
        ok: true,
        ts: typeof record.ts === 'number' ? record.ts : Date.now(),
      },
    });
    return;
  }

  if (eventName === 'error') {
    onEvent({
      event: 'error',
      data: {
        code: typeof record.code === 'string' ? record.code : 'login_error',
        message: typeof record.message === 'string' ? record.message : 'Login session error',
        ts: typeof record.ts === 'number' ? record.ts : Date.now(),
      },
    });
    return;
  }

  if (eventName === 'done') {
    if (
      typeof record.ok === 'boolean' &&
      isAccountStatus(record.status) &&
      isRecord(record.account)
    ) {
      onEvent({
        event: 'done',
        data: {
          ok: record.ok,
          exitCode: typeof record.exitCode === 'number' ? record.exitCode : null,
          status: record.status,
          ...(record.cancelled === true ? { cancelled: true } : {}),
          account: record.account as unknown as CliAccountItem,
        },
      });
    }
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

  await consumeSseResponse(response, 'Playground returned an empty stream body', (name, lines) =>
    dispatchPlaygroundFrame(name, lines, onEvent),
  );
}

export async function streamCliInstallJob(
  jobId: string,
  signal: AbortSignal,
  onEvent: (event: CliInstallSseEvent) => void,
): Promise<void> {
  const response = await fetch(`/admin/cli-bridge/clis/jobs/${encodeURIComponent(jobId)}/stream`, {
    method: 'GET',
    headers: {
      Accept: 'text/event-stream',
    },
    credentials: 'include',
    signal,
  });

  await consumeSseResponse(response, 'Install job returned an empty stream body', (name, lines) =>
    dispatchInstallFrame(name, lines, onEvent),
  );
}

export async function streamCliLoginSession(
  accountId: string,
  sessionId: string,
  signal: AbortSignal,
  onEvent: (event: CliLoginSseEvent) => void,
): Promise<void> {
  const response = await fetch(
    `/admin/cli-bridge/accounts/${encodeURIComponent(accountId)}/login/${encodeURIComponent(sessionId)}/stream`,
    {
      method: 'GET',
      headers: {
        Accept: 'text/event-stream',
      },
      credentials: 'include',
      signal,
    },
  );

  await consumeSseResponse(response, 'Login session returned an empty stream body', (name, lines) =>
    dispatchLoginFrame(name, lines, onEvent),
  );
}
