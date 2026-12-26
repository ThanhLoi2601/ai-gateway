import { AlertCircle } from 'lucide-react';
import { type FormEvent, useEffect, useState } from 'react';
import { ApiError, createCliAccount } from '../../lib/api';
import type { CliAccountItem, CliDriverId, CliToolInfo } from '../../lib/types';
import { Modal } from '../Modal';

const ACCOUNT_LABEL_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/;

export interface AddAccountModalProps {
  open: boolean;
  clis: CliToolInfo[];
  defaultDriver?: CliDriverId;
  onClose: () => void;
  onCreated: (account: CliAccountItem) => void;
}

export function AddAccountModal({
  open,
  clis,
  defaultDriver = 'agy',
  onClose,
  onCreated,
}: AddAccountModalProps) {
  const [driver, setDriver] = useState<CliDriverId>(defaultDriver);
  const [label, setLabel] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setDriver(defaultDriver);
      setLabel('');
      setErrorMessage(null);
      setSubmitting(false);
    }
  }, [open, defaultDriver]);

  const trimmedLabel = label.trim();
  const isLabelValid = ACCOUNT_LABEL_REGEX.test(trimmedLabel);
  const showValidationHint = trimmedLabel.length > 0 && !isLabelValid;
  const selectedCli = clis.find((item) => item.driver === driver);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!isLabelValid || submitting) {
      return;
    }
    setSubmitting(true);
    setErrorMessage(null);
    try {
      const created = await createCliAccount({ driver, label: trimmedLabel });
      onCreated(created);
    } catch (error) {
      setErrorMessage(
        error instanceof ApiError ? error.message : 'Failed to create account profile.',
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Add CLI account"
      description="Create an isolated profile directory for a CLI driver. No tokens or passwords are stored in accounts.json."
      size="sm"
      footer={
        <>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="rounded-lg border border-[#cbd2df] bg-white px-3.5 py-2 text-sm font-medium text-[#111827] hover:bg-[#eff1f5] disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="submit"
            form="add-cli-account-form"
            disabled={!isLabelValid || submitting}
            className="rounded-lg bg-[#1d4ed8] px-3.5 py-2 text-sm font-medium text-white hover:bg-[#1e40af] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {submitting ? 'Creating...' : 'Create account'}
          </button>
        </>
      }
    >
      <form id="add-cli-account-form" onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
        <div>
          <label
            htmlFor="cli-account-driver"
            className="mb-1.5 block text-sm font-medium text-[#111827]"
          >
            CLI driver
          </label>
          <select
            id="cli-account-driver"
            value={driver}
            onChange={(event) => setDriver(event.target.value as CliDriverId)}
            className="w-full rounded-lg border border-[#cbd2df] bg-white px-3 py-2 text-sm text-[#111827] focus:border-[#1d4ed8] focus:outline-none focus:ring-2 focus:ring-[#1d4ed8]/20"
          >
            {clis.map((item) => (
              <option key={item.driver} value={item.driver}>
                {item.displayName} ({item.driver})
              </option>
            ))}
          </select>
          {selectedCli?.multiAccountSupport === 'single-or-isolated' ? (
            <p className="mt-1.5 text-xs text-[#6b7280]">
              Note: on Windows, <code className="text-[#111827]">agy</code> may share a global
              Credential Manager entry across profiles.
            </p>
          ) : null}
        </div>

        <div>
          <label
            htmlFor="cli-account-label"
            className="mb-1.5 block text-sm font-medium text-[#111827]"
          >
            Account label
          </label>
          <input
            id="cli-account-label"
            type="text"
            value={label}
            onChange={(event) => setLabel(event.target.value)}
            placeholder="personal or work-2"
            autoComplete="off"
            spellCheck={false}
            className={`font-mono-code w-full rounded-lg border bg-white px-3 py-2 text-sm text-[#111827] placeholder:text-[#6b7280] focus:outline-none focus:ring-2 ${
              showValidationHint
                ? 'border-[#b91c1c] focus:border-[#b91c1c] focus:ring-[#b91c1c]/20'
                : 'border-[#cbd2df] focus:border-[#1d4ed8] focus:ring-[#1d4ed8]/20'
            }`}
          />
          <p
            className={`mt-1.5 text-xs ${showValidationHint ? 'text-[#b91c1c]' : 'text-[#6b7280]'}`}
          >
            Starts with a letter or digit; letters, digits, <code>_</code>, and <code>-</code> only
            (max 32 chars). Used in pinned syntax:{' '}
            <code className="text-[#111827]">
              {driver}@{isLabelValid ? trimmedLabel : 'label'}
            </code>
          </p>
        </div>

        {errorMessage ? (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-lg border border-[#fecaca] bg-[#fef2f2] px-3 py-2.5 text-xs text-[#b91c1c]"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{errorMessage}</span>
          </div>
        ) : null}
      </form>
    </Modal>
  );
}
