import {
  AlertCircle,
  CheckCircle2,
  ExternalLink,
  KeyRound,
  Loader2,
  Send,
  Square,
} from 'lucide-react';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { ApiError, cancelCliLogin, sendCliLoginInput, startCliLogin } from '../../lib/api';
import { formatShortHour } from '../../lib/format';
import { streamCliLoginSession } from '../../lib/sse';
import type { CliAccountItem, CliAccountStatus, CliLogEntry } from '../../lib/types';
import { Badge } from '../Badge';
import { Modal } from '../Modal';
import { CopyButton } from './CopyButton';

export interface LoginAccountModalProps {
  account: CliAccountItem | null;
  onClose: () => void;
  onCompleted: () => void;
}

type ModalPhase = 'starting' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export function LoginAccountModal({ account, onClose, onCompleted }: LoginAccountModalProps) {
  const [phase, setPhase] = useState<ModalPhase>('starting');
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [logs, setLogs] = useState<CliLogEntry[]>([]);
  const [authUrl, setAuthUrl] = useState<string | null>(null);
  const [deviceCode, setDeviceCode] = useState<string | null>(null);
  const [awaitingPrompt, setAwaitingPrompt] = useState<string | null>(null);
  const [codeInput, setCodeInput] = useState('');
  const [sendingCode, setSendingCode] = useState(false);
  const [codeSentCount, setCodeSentCount] = useState(0);
  const [cancelling, setCancelling] = useState(false);
  const [finalStatus, setFinalStatus] = useState<CliAccountStatus | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const logEndRef = useRef<HTMLDivElement | null>(null);
  const onCompletedRef = useRef(onCompleted);
  onCompletedRef.current = onCompleted;

  useEffect(() => {
    if (!account) {
      return;
    }

    setPhase('starting');
    setSessionId(null);
    setLogs([]);
    setAuthUrl(null);
    setDeviceCode(null);
    setAwaitingPrompt(null);
    setCodeInput('');
    setSendingCode(false);
    setCodeSentCount(0);
    setCancelling(false);
    setFinalStatus(null);
    setErrorMessage(null);

    const controller = new AbortController();
    let notifiedDone = false;

    const run = async () => {
      let activeSessionId = account.activeLoginSessionId;
      if (!activeSessionId) {
        try {
          const started = await startCliLogin(account.id);
          activeSessionId = started.sessionId;
        } catch (error) {
          if (controller.signal.aborted) {
            return;
          }
          if (error instanceof ApiError && error.status === 409 && error.sessionId) {
            activeSessionId = error.sessionId;
          } else {
            setPhase('failed');
            setErrorMessage(
              error instanceof ApiError ? error.message : 'Failed to start login session.',
            );
            return;
          }
        }
      }

      if (controller.signal.aborted || !activeSessionId) {
        return;
      }

      setSessionId(activeSessionId);
      setPhase('running');

      await streamCliLoginSession(account.id, activeSessionId, controller.signal, (evt) => {
        if (evt.event === 'log') {
          setLogs((prev) => {
            const next = [...prev, evt.data];
            return next.length > 500 ? next.slice(next.length - 500) : next;
          });
        } else if (evt.event === 'auth_url') {
          setAuthUrl(evt.data.url);
        } else if (evt.event === 'device_code') {
          setDeviceCode(evt.data.code);
        } else if (evt.event === 'awaiting_input') {
          setAwaitingPrompt(evt.data.prompt);
        } else if (evt.event === 'input_sent') {
          setCodeSentCount((c) => c + 1);
          setAwaitingPrompt(null);
        } else if (evt.event === 'error') {
          setErrorMessage(evt.data.message);
        } else if (evt.event === 'done') {
          setFinalStatus(evt.data.status);
          if (evt.data.cancelled) {
            setPhase('cancelled');
          } else if (evt.data.ok) {
            setPhase('succeeded');
          } else {
            setPhase('failed');
          }
          if (!notifiedDone) {
            notifiedDone = true;
            onCompletedRef.current();
          }
        }
      });
    };

    void run().catch((error: unknown) => {
      if (controller.signal.aborted) {
        return;
      }
      setPhase('failed');
      setErrorMessage(
        error instanceof ApiError ? error.message : 'Login stream closed unexpectedly.',
      );
    });

    return () => {
      controller.abort();
    };
  }, [account]);

  useEffect(() => {
    if (logs.length > 0) {
      logEndRef.current?.scrollIntoView({ block: 'end' });
    }
  }, [logs.length]);

  const handleSendCode = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!account || !sessionId || sendingCode || phase !== 'running') {
      return;
    }
    const trimmed = codeInput.trim();
    if (!trimmed) {
      return;
    }
    setSendingCode(true);
    setErrorMessage(null);
    // Clear input immediately so submitted authorization codes never linger in the DOM.
    setCodeInput('');
    try {
      await sendCliLoginInput(account.id, sessionId, trimmed);
    } catch (error) {
      setErrorMessage(
        error instanceof ApiError ? error.message : 'Failed to send authorization code.',
      );
    } finally {
      setSendingCode(false);
    }
  };

  const handleCancel = async () => {
    if (!account || !sessionId || cancelling || phase !== 'running') {
      return;
    }
    setCancelling(true);
    try {
      await cancelCliLogin(account.id, sessionId);
    } catch (error) {
      setErrorMessage(error instanceof ApiError ? error.message : 'Failed to cancel login.');
      setCancelling(false);
    }
  };

  const isRunning = phase === 'starting' || phase === 'running';

  return (
    <Modal
      open={account !== null}
      onClose={onClose}
      title={account ? `Sign in: ${account.driver}@${account.label}` : 'Sign in'}
      description="Complete the CLI's official sign-in flow. Authorization codes are sent directly to stdin and never logged."
      size="lg"
      footer={
        <>
          {phase === 'running' && sessionId ? (
            <button
              type="button"
              onClick={() => void handleCancel()}
              disabled={cancelling}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#fecaca] bg-white px-3.5 py-2 text-sm font-medium text-[#b91c1c] hover:bg-[#fef2f2] disabled:opacity-50"
            >
              <Square className="h-3.5 w-3.5 fill-current" />
              <span>{cancelling ? 'Cancelling...' : 'Cancel session'}</span>
            </button>
          ) : null}
          <button
            type="button"
            onClick={onClose}
            className={`rounded-lg px-3.5 py-2 text-sm font-medium ${
              phase === 'succeeded'
                ? 'bg-[#1d4ed8] text-white hover:bg-[#1e40af]'
                : 'border border-[#cbd2df] bg-white text-[#111827] hover:bg-[#eff1f5]'
            }`}
          >
            {phase === 'succeeded' ? 'Done' : 'Close'}
          </button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {phase === 'starting' ? (
              <Badge variant="info">
                <Loader2 className="h-3 w-3 animate-spin" />
                <span>Starting login...</span>
              </Badge>
            ) : phase === 'running' ? (
              <Badge variant="info">
                <Loader2 className="h-3 w-3 animate-spin" />
                <span>Waiting for sign-in</span>
              </Badge>
            ) : phase === 'succeeded' ? (
              <Badge variant="success">
                <CheckCircle2 className="h-3 w-3" />
                <span>Authenticated</span>
              </Badge>
            ) : phase === 'cancelled' ? (
              <Badge variant="neutral">Cancelled</Badge>
            ) : (
              <Badge variant="danger">Failed</Badge>
            )}
            {sessionId ? (
              <span className="font-mono-code text-xs text-[#6b7280]">{sessionId}</span>
            ) : null}
          </div>

          {finalStatus ? (
            <span className="text-xs text-[#4b5563]">Account status: {finalStatus}</span>
          ) : null}
        </div>

        {authUrl ? (
          <div className="flex flex-col gap-3 rounded-xl border border-[#bfdbfe] bg-[#eff6ff] p-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <div className="text-xs font-semibold text-[#1e40af]">Browser sign-in link ready</div>
              <p className="font-mono-code mt-0.5 truncate text-xs text-[#4b5563]" title={authUrl}>
                {authUrl}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <CopyButton value={authUrl} label="Copy URL" ariaLabel="Copy sign-in URL" />
              <a
                href={authUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#1d4ed8] px-3.5 py-2 text-xs font-medium text-white hover:bg-[#1e40af]"
              >
                <span>Open sign-in page</span>
                <ExternalLink className="h-3.5 w-3.5" />
              </a>
            </div>
          </div>
        ) : null}

        {deviceCode ? (
          <div className="flex flex-col gap-3 rounded-xl border border-[#cbd2df] bg-[#f7f8fa] p-4 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <div className="text-xs font-medium text-[#4b5563]">Device verification code</div>
              <div className="font-mono-code mt-1 text-2xl font-semibold tracking-wider text-[#111827]">
                {deviceCode}
              </div>
            </div>
            <CopyButton
              value={deviceCode}
              label="Copy code"
              ariaLabel="Copy device verification code"
              className="px-3 py-2"
            />
          </div>
        ) : null}

        {isRunning ? (
          <form
            onSubmit={(e) => void handleSendCode(e)}
            className={`rounded-xl border p-4 ${
              awaitingPrompt ? 'border-[#1d4ed8] bg-[#eff6ff]/50' : 'border-[#e2e6ee] bg-[#f7f8fa]'
            }`}
          >
            <div className="mb-2 flex items-center justify-between gap-2">
              <label
                htmlFor="login-auth-code"
                className="flex items-center gap-1.5 text-xs font-semibold text-[#111827]"
              >
                <KeyRound className="h-3.5 w-3.5 text-[#1d4ed8]" />
                <span>Paste authorization code</span>
              </label>
              {codeSentCount > 0 ? (
                <span className="text-xs font-medium text-[#047857]">
                  Code sent ({codeSentCount})
                </span>
              ) : null}
            </div>
            {awaitingPrompt ? (
              <p className="mb-2 text-xs text-[#1e40af]">{awaitingPrompt}</p>
            ) : null}
            <div className="flex gap-2">
              <input
                id="login-auth-code"
                type="password"
                autoComplete="off"
                spellCheck={false}
                value={codeInput}
                onChange={(event) => setCodeInput(event.target.value)}
                disabled={phase !== 'running' || sendingCode}
                placeholder="Paste code from browser here..."
                className="font-mono-code min-w-0 flex-1 rounded-lg border border-[#cbd2df] bg-white px-3 py-2 text-sm text-[#111827] placeholder:text-[#6b7280] focus:border-[#1d4ed8] focus:outline-none focus:ring-2 focus:ring-[#1d4ed8]/20 disabled:opacity-60"
              />
              <button
                type="submit"
                disabled={phase !== 'running' || sendingCode || codeInput.trim().length === 0}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-[#1d4ed8] px-3.5 py-2 text-sm font-medium text-white hover:bg-[#1e40af] disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Send className="h-3.5 w-3.5" />
                <span>{sendingCode ? 'Sending...' : 'Send code'}</span>
              </button>
            </div>
          </form>
        ) : null}

        {phase === 'succeeded' ? (
          <div className="flex items-center gap-2 rounded-lg border border-[#a7f3d0] bg-[#ecfdf5] px-3.5 py-2.5 text-sm text-[#047857]">
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            <span>Account authenticated and added to the healthy pool.</span>
          </div>
        ) : null}

        {errorMessage ? (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-lg border border-[#fecaca] bg-[#fef2f2] px-3.5 py-2.5 text-sm text-[#b91c1c]"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{errorMessage}</span>
          </div>
        ) : null}

        <div className="flex h-56 flex-col overflow-hidden rounded-xl border border-[#1e293b] bg-[#0f172a]">
          <div className="flex items-center justify-between border-b border-[#1e293b] px-4 py-1.5 text-xs text-[#94a3b8]">
            <span>CLI session output</span>
            <span className="tabular-nums-strict">{logs.length} lines</span>
          </div>
          <div className="font-mono-code min-h-0 flex-1 overflow-y-auto p-3.5 text-xs leading-relaxed">
            {logs.length === 0 ? (
              <div className="text-[#94a3b8]">
                {isRunning ? 'Waiting for CLI login output...' : 'No output captured.'}
              </div>
            ) : (
              logs.map((entry, idx) => (
                <div
                  key={`${entry.ts}-${idx}`}
                  className={`flex gap-3 whitespace-pre-wrap break-all ${
                    entry.stream === 'stderr' ? 'text-[#fca5a5]' : 'text-[#e2e8f0]'
                  }`}
                >
                  <span className="tabular-nums-strict shrink-0 select-none text-[#64748b]">
                    {formatShortHour(entry.ts)}
                  </span>
                  <span className="min-w-0 flex-1">{entry.line}</span>
                </div>
              ))
            )}
            <div ref={logEndRef} />
          </div>
        </div>
      </div>
    </Modal>
  );
}
