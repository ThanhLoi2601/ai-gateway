import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  KeyRound,
  Loader2,
  RotateCw,
  Send,
  Terminal,
} from 'lucide-react';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { ApiError, cancelCliLogin, sendCliLoginInput, startCliLogin } from '../../lib/api';
import { validateSafeHttpUrl } from '../../lib/cli-accounts';
import { formatShortHour } from '../../lib/format';
import { streamCliLoginSession } from '../../lib/sse';
import type { CliAccountItem, CliLogEntry } from '../../lib/types';
import { Modal } from '../Modal';
import { CopyButton } from './CopyButton';

export interface ActiveLoginTarget {
  account: CliAccountItem;
  displayName: string;
  autoCreated: boolean;
}

export interface LoginAccountModalProps {
  target: ActiveLoginTarget | null;
  onClose: (result: { authenticated: boolean }) => void;
  onAuthenticated: (account: CliAccountItem) => void;
}

type ModalPhase = 'starting' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export function LoginAccountModal({ target, onClose, onAuthenticated }: LoginAccountModalProps) {
  const [phase, setPhase] = useState<ModalPhase>('starting');
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [logs, setLogs] = useState<CliLogEntry[]>([]);
  const [authUrl, setAuthUrl] = useState<string | null>(null);
  const [deviceCode, setDeviceCode] = useState<string | null>(null);
  const [awaitingPrompt, setAwaitingPrompt] = useState<string | null>(null);
  const [showCodeForm, setShowCodeForm] = useState(false);
  const [codeInput, setCodeInput] = useState('');
  const [sendingCode, setSendingCode] = useState(false);
  const [codeSentCount, setCodeSentCount] = useState(0);
  const [logsExpanded, setLogsExpanded] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);

  const logEndRef = useRef<HTMLDivElement | null>(null);
  const didAuthenticateRef = useRef(false);
  const onAuthenticatedRef = useRef(onAuthenticated);
  onAuthenticatedRef.current = onAuthenticated;

  const accountId = target?.account.id ?? null;
  const initialSessionId = target?.account.activeLoginSessionId ?? null;

  useEffect(() => {
    if (!accountId) {
      return;
    }

    didAuthenticateRef.current = false;
    setPhase('starting');
    setSessionId(null);
    setLogs([]);
    setAuthUrl(null);
    setDeviceCode(null);
    setAwaitingPrompt(null);
    setShowCodeForm(false);
    setCodeInput('');
    setSendingCode(false);
    setCodeSentCount(0);
    setLogsExpanded(false);
    setCancelling(false);
    setErrorMessage(null);

    const controller = new AbortController();
    let receivedDone = false;

    const run = async () => {
      let activeSessionId = retryNonce === 0 ? initialSessionId : null;
      if (!activeSessionId) {
        try {
          const started = await startCliLogin(accountId);
          activeSessionId = started.sessionId;
        } catch (error) {
          if (controller.signal.aborted) {
            return;
          }
          if (error instanceof ApiError && error.status === 409 && error.sessionId) {
            activeSessionId = error.sessionId;
          } else {
            setPhase('failed');
            setErrorMessage(error instanceof ApiError ? error.message : 'Could not start sign-in.');
            setLogsExpanded(true);
            return;
          }
        }
      }

      if (controller.signal.aborted || !activeSessionId) {
        return;
      }

      setSessionId(activeSessionId);
      setPhase('running');

      await streamCliLoginSession(accountId, activeSessionId, controller.signal, (evt) => {
        if (evt.event === 'log') {
          setLogs((prev) => {
            const next = [...prev, evt.data];
            return next.length > 500 ? next.slice(next.length - 500) : next;
          });
        } else if (evt.event === 'auth_url') {
          const safe = validateSafeHttpUrl(evt.data.url);
          if (safe) {
            setAuthUrl(safe);
          }
        } else if (evt.event === 'device_code') {
          setDeviceCode(evt.data.code);
        } else if (evt.event === 'awaiting_input') {
          setAwaitingPrompt(evt.data.prompt);
          setShowCodeForm(true);
        } else if (evt.event === 'input_sent') {
          setCodeSentCount((count) => count + 1);
          setAwaitingPrompt(null);
        } else if (evt.event === 'error') {
          setErrorMessage(evt.data.message);
          setLogsExpanded(true);
        } else if (evt.event === 'done') {
          const alreadyDone = receivedDone;
          receivedDone = true;
          if (evt.data.cancelled) {
            setPhase('cancelled');
          } else if (evt.data.ok || evt.data.status === 'authenticated') {
            setPhase('succeeded');
            didAuthenticateRef.current = true;
            if (!alreadyDone) {
              onAuthenticatedRef.current(evt.data.account);
            }
          } else {
            setPhase('failed');
            setLogsExpanded(true);
          }
        }
      });

      if (!controller.signal.aborted && !receivedDone) {
        setPhase('failed');
        setErrorMessage('Sign-in connection closed unexpectedly before completing.');
        setLogsExpanded(true);
      }
    };

    void run().catch((error: unknown) => {
      if (controller.signal.aborted) {
        return;
      }
      setPhase('failed');
      setErrorMessage(
        error instanceof ApiError ? error.message : 'Sign-in stream disconnected unexpectedly.',
      );
      setLogsExpanded(true);
    });

    return () => {
      controller.abort();
    };
  }, [accountId, initialSessionId, retryNonce]);

  useEffect(() => {
    if (logsExpanded && logs.length > 0) {
      logEndRef.current?.scrollIntoView({ block: 'end' });
    }
  }, [logs.length, logsExpanded]);

  const handleClose = () => {
    onClose({ authenticated: didAuthenticateRef.current });
  };

  const handleSendCode = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!target || !sessionId || sendingCode || phase !== 'running') {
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
      await sendCliLoginInput(target.account.id, sessionId, trimmed);
    } catch (error) {
      setErrorMessage(error instanceof ApiError ? error.message : 'Failed to submit code.');
      setLogsExpanded(true);
    } finally {
      setSendingCode(false);
    }
  };

  const handleCancel = async () => {
    if (!target) {
      return;
    }
    // For a brand-new auto-created account, cancelling closes the modal and cleans up the unused profile.
    if (target.autoCreated && !didAuthenticateRef.current) {
      handleClose();
      return;
    }
    if (!sessionId || cancelling || phase !== 'running') {
      handleClose();
      return;
    }
    setCancelling(true);
    try {
      await cancelCliLogin(target.account.id, sessionId);
    } catch (error) {
      setErrorMessage(error instanceof ApiError ? error.message : 'Failed to cancel sign-in.');
      setCancelling(false);
    }
  };

  const safeAuthUrl = validateSafeHttpUrl(authUrl);
  const isRunning = phase === 'starting' || phase === 'running';
  const hasBrowserAction = Boolean(safeAuthUrl || deviceCode);
  const isCodeInputVisible = showCodeForm || awaitingPrompt !== null;

  return (
    <Modal
      open={target !== null}
      onClose={handleClose}
      title={target ? `Sign in to ${target.displayName}` : 'Sign in'}
      description={target ? `Account: ${target.account.label}` : undefined}
      size="md"
      footer={
        isRunning ? (
          <button
            type="button"
            onClick={() => void handleCancel()}
            disabled={cancelling}
            className="rounded-lg border border-[#cbd2df] bg-white px-4 py-2 text-sm font-medium text-[#111827] hover:bg-[#eff1f5] disabled:opacity-50"
          >
            {cancelling ? 'Cancelling...' : 'Cancel'}
          </button>
        ) : phase === 'succeeded' ? (
          <button
            type="button"
            onClick={handleClose}
            className="rounded-lg bg-[#1d4ed8] px-4 py-2 text-sm font-medium text-white hover:bg-[#1e40af]"
          >
            Done
          </button>
        ) : (
          <>
            <button
              type="button"
              onClick={handleClose}
              className="rounded-lg border border-[#cbd2df] bg-white px-4 py-2 text-sm font-medium text-[#111827] hover:bg-[#eff1f5]"
            >
              Close
            </button>
            <button
              type="button"
              onClick={() => setRetryNonce((n) => n + 1)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#1d4ed8] px-4 py-2 text-sm font-medium text-white hover:bg-[#1e40af]"
            >
              <RotateCw className="h-3.5 w-3.5" />
              <span>Try again</span>
            </button>
          </>
        )
      }
    >
      <div className="space-y-4">
        {phase === 'succeeded' ? (
          <div className="flex items-start gap-3 rounded-xl border border-[#a7f3d0] bg-[#ecfdf5] p-4">
            <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-[#047857]" />
            <div>
              <div className="text-sm font-semibold text-[#047857]">Signed in!</div>
              <p className="mt-0.5 text-sm text-[#065f46]">
                {target ? `${target.account.label} is ready to use.` : 'Your account is ready.'}
              </p>
            </div>
          </div>
        ) : phase === 'failed' ? (
          <div
            role="alert"
            className="flex items-start gap-3 rounded-xl border border-[#fecaca] bg-[#fef2f2] p-4"
          >
            <AlertCircle className="mt-0.5 h-5 w-5 shrink-0 text-[#b91c1c]" />
            <div className="min-w-0">
              <div className="text-sm font-semibold text-[#b91c1c]">Sign-in did not complete</div>
              <p className="mt-0.5 text-sm text-[#991b1b]">
                {errorMessage ?? 'Check the logs below for details and try again.'}
              </p>
            </div>
          </div>
        ) : phase === 'cancelled' ? (
          <div className="rounded-xl border border-[#e2e6ee] bg-[#f7f8fa] p-4 text-sm text-[#4b5563]">
            Sign-in was cancelled.
          </div>
        ) : (
          <div className="flex items-start gap-3 rounded-xl border border-[#e2e6ee] bg-[#f7f8fa] p-4">
            <Loader2 className="mt-0.5 h-5 w-5 shrink-0 animate-spin text-[#1d4ed8]" />
            <div>
              <div className="text-sm font-semibold text-[#111827]">
                {hasBrowserAction ? 'Waiting for browser sign-in...' : 'Starting sign-in...'}
              </div>
              <p className="mt-0.5 text-xs text-[#4b5563]">
                {hasBrowserAction
                  ? 'Finish signing in using your browser, then return here.'
                  : 'Preparing your sign-in link.'}
              </p>
            </div>
          </div>
        )}

        {isRunning && deviceCode ? (
          <div className="flex flex-col gap-3 rounded-xl border border-[#cbd2df] bg-white p-4 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <div className="text-xs font-medium text-[#4b5563]">
                Enter this code in your browser
              </div>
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

        {isRunning && safeAuthUrl ? (
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <a
              href={safeAuthUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex flex-1 items-center justify-center gap-2 rounded-lg bg-[#1d4ed8] px-4 py-2.5 text-sm font-medium text-white hover:bg-[#1e40af]"
            >
              <span>Open sign-in page</span>
              <ExternalLink className="h-4 w-4" />
            </a>
            <CopyButton
              value={safeAuthUrl}
              label="Copy link"
              ariaLabel="Copy sign-in link"
              className="justify-center px-3 py-2.5 text-sm"
            />
          </div>
        ) : null}

        {isRunning && errorMessage ? (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-lg border border-[#fecaca] bg-[#fef2f2] px-3.5 py-2.5 text-xs text-[#b91c1c]"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{errorMessage}</span>
          </div>
        ) : null}

        {isRunning ? (
          isCodeInputVisible ? (
            <form
              onSubmit={(e) => void handleSendCode(e)}
              className={`rounded-xl border p-4 ${
                awaitingPrompt
                  ? 'border-[#1d4ed8] bg-[#eff6ff]/50'
                  : 'border-[#e2e6ee] bg-[#f7f8fa]'
              }`}
            >
              <div className="mb-2 flex items-center justify-between gap-2">
                <label
                  htmlFor="login-auth-code"
                  className="flex items-center gap-1.5 text-xs font-semibold text-[#111827]"
                >
                  <KeyRound className="h-3.5 w-3.5 text-[#1d4ed8]" />
                  <span>Paste code</span>
                </label>
                {codeSentCount > 0 ? (
                  <span className="text-xs font-medium text-[#047857]">Code submitted</span>
                ) : !awaitingPrompt ? (
                  <button
                    type="button"
                    onClick={() => setShowCodeForm(false)}
                    className="text-xs text-[#6b7280] hover:text-[#111827]"
                  >
                    Hide
                  </button>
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
                  placeholder="Paste code from browser..."
                  className="font-mono-code min-w-0 flex-1 rounded-lg border border-[#cbd2df] bg-white px-3 py-2 text-sm text-[#111827] placeholder:text-[#6b7280] focus:border-[#1d4ed8] focus:outline-none focus:ring-2 focus:ring-[#1d4ed8]/20 disabled:opacity-60"
                />
                <button
                  type="submit"
                  disabled={phase !== 'running' || sendingCode || codeInput.trim().length === 0}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-[#1d4ed8] px-3.5 py-2 text-sm font-medium text-white hover:bg-[#1e40af] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <Send className="h-3.5 w-3.5" />
                  <span>{sendingCode ? 'Sending...' : 'Submit'}</span>
                </button>
              </div>
            </form>
          ) : phase === 'running' ? (
            <div>
              <button
                type="button"
                onClick={() => setShowCodeForm(true)}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-[#4b5563] hover:text-[#111827]"
              >
                <KeyRound className="h-3.5 w-3.5" />
                <span>Paste authorization code</span>
              </button>
            </div>
          ) : null
        ) : null}

        <div className="border-t border-[#eff1f5] pt-3">
          <button
            type="button"
            onClick={() => setLogsExpanded((prev) => !prev)}
            aria-expanded={logsExpanded}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-[#4b5563] hover:text-[#111827]"
          >
            {logsExpanded ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5" />
            )}
            <Terminal className="h-3.5 w-3.5" />
            <span>{logsExpanded ? 'Hide logs' : 'Show logs'}</span>
            {logs.length > 0 ? (
              <span className="tabular-nums-strict text-[#6b7280]">({logs.length})</span>
            ) : null}
          </button>

          {logsExpanded ? (
            <div className="mt-2.5 flex max-h-52 flex-col overflow-hidden rounded-xl border border-[#1e293b] bg-[#0f172a]">
              <div className="font-mono-code min-h-0 flex-1 overflow-y-auto p-3.5 text-xs leading-relaxed">
                {logs.length === 0 ? (
                  <div className="text-[#94a3b8]">
                    {isRunning ? 'Waiting for CLI output...' : 'No output recorded.'}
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
          ) : null}
        </div>
      </div>
    </Modal>
  );
}
