import { AlertCircle, Eye, EyeOff, Lock } from 'lucide-react';
import { type FormEvent, useEffect, useState } from 'react';
import { ApiError, loginWithAdminKey } from '../lib/api';

export interface LoginPageProps {
  onSuccess: () => void;
}

export function LoginPage({ onSuccess }: LoginPageProps) {
  const [adminKey, setAdminKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [retryAfterSec, setRetryAfterSec] = useState(0);

  useEffect(() => {
    if (retryAfterSec <= 0) {
      return;
    }
    const id = window.setInterval(() => {
      setRetryAfterSec((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => window.clearInterval(id);
  }, [retryAfterSec]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = adminKey.trim();
    if (!trimmed || submitting || retryAfterSec > 0) {
      return;
    }
    setSubmitting(true);
    setErrorMessage(null);
    try {
      await loginWithAdminKey(trimmed);
      setAdminKey('');
      onSuccess();
    } catch (error) {
      if (error instanceof ApiError) {
        if (error.status === 401) {
          setErrorMessage(
            'Invalid admin master key. Check ADMIN_MASTER_KEY in your server environment.',
          );
        } else if (error.status === 429) {
          const wait = error.retryAfterSec ?? 60;
          setRetryAfterSec(wait);
          setErrorMessage(`Too many failed attempts. Wait ${wait}s before trying again.`);
        } else {
          setErrorMessage(error.message);
        }
      } else {
        setErrorMessage('Could not reach the gateway server. Verify it is running and try again.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const disabled = submitting || retryAfterSec > 0 || adminKey.trim().length === 0;

  return (
    <div className="login-grid-bg flex min-h-screen items-center justify-center px-4 py-12">
      <div className="w-full max-w-[420px] rounded-xl border border-[#e2e6ee] bg-white p-8 shadow-sm">
        <div className="flex items-center gap-3">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-[#111827] text-xs font-semibold tracking-tight text-white">
            AG
          </div>
          <div>
            <h1 className="text-lg font-semibold leading-tight text-[#111827]">
              Unified AI Gateway
            </h1>
            <p className="text-xs text-[#6b7280]">Admin control plane</p>
          </div>
        </div>

        <p className="mt-6 text-sm leading-relaxed text-[#4b5563]">
          Enter your{' '}
          <code className="rounded bg-[#eff1f5] px-1.5 py-0.5 text-xs text-[#111827]">
            ADMIN_MASTER_KEY
          </code>{' '}
          to start an HttpOnly session. Your key is never stored in browser storage.
        </p>

        <form onSubmit={handleSubmit} className="mt-5 space-y-4">
          <div>
            <label
              htmlFor="admin-master-key"
              className="mb-1.5 block text-sm font-medium text-[#111827]"
            >
              Admin master key
            </label>
            <div className="relative">
              <div className="pointer-events-none absolute inset-y-0 left-0 flex items-center pl-3 text-[#6b7280]">
                <Lock className="h-4 w-4" />
              </div>
              <input
                id="admin-master-key"
                name="adminMasterKey"
                type={showKey ? 'text' : 'password'}
                autoComplete="current-password"
                value={adminKey}
                onChange={(event) => setAdminKey(event.target.value)}
                placeholder="Paste ADMIN_MASTER_KEY"
                className="font-mono-code w-full rounded-lg border border-[#cbd2df] bg-white py-2.5 pl-9 pr-10 text-sm text-[#111827] placeholder:text-[#6b7280] focus:border-[#1d4ed8] focus:outline-none focus:ring-2 focus:ring-[#1d4ed8]/20"
              />
              <button
                type="button"
                onClick={() => setShowKey((prev) => !prev)}
                aria-label={showKey ? 'Hide key' : 'Show key'}
                className="absolute inset-y-0 right-0 flex items-center pr-3 text-[#6b7280] hover:text-[#111827]"
              >
                {showKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
          </div>

          {errorMessage ? (
            <div
              role="alert"
              className="flex items-start gap-2.5 rounded-lg border border-[#fecaca] bg-[#fef2f2] px-3.5 py-2.5 text-sm text-[#b91c1c]"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>
                {retryAfterSec > 0
                  ? `Too many failed attempts. Wait ${retryAfterSec}s before trying again.`
                  : errorMessage}
              </span>
            </div>
          ) : null}

          <button
            type="submit"
            disabled={disabled}
            className="w-full rounded-lg bg-[#1d4ed8] px-4 py-2.5 text-sm font-medium text-white hover:bg-[#1e40af] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {submitting
              ? 'Signing in...'
              : retryAfterSec > 0
                ? `Retry in ${retryAfterSec}s`
                : 'Sign in'}
          </button>
        </form>

        <div className="mt-6 border-t border-[#e2e6ee] pt-4 text-xs text-[#6b7280]">
          Session cookie is <span className="font-mono-code text-[#4b5563]">HttpOnly</span>,{' '}
          <span className="font-mono-code text-[#4b5563]">SameSite=Strict</span>, and valid for 12
          hours.
        </div>
      </div>
    </div>
  );
}
