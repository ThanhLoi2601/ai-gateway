import { AlertCircle, Check, Clock, Copy, GitBranch, Info, Wrench, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { ApiError, getUsageLogDetail } from '../../lib/api';
import { formatDateTime, formatMs, formatNumber, formatUsd } from '../../lib/format';
import type { TraceAttemptOutcome, UsageLogDetail } from '../../lib/types';
import { Badge, type BadgeVariant } from '../Badge';

export interface LogDetailDrawerProps {
  logId: string | null;
  onClose: () => void;
}

const OUTCOME_BADGE: Record<TraceAttemptOutcome, { label: string; variant: BadgeVariant }> = {
  success: { label: 'Success', variant: 'success' },
  rotated_key: { label: 'Rotated key', variant: 'warning' },
  fallback_next: { label: 'Fallback next', variant: 'warning' },
  failed: { label: 'Failed', variant: 'danger' },
  aborted: { label: 'Aborted', variant: 'neutral' },
};

const OUTCOME_DOT: Record<TraceAttemptOutcome, string> = {
  success: 'bg-[#10b981]',
  rotated_key: 'bg-[#f59e0b]',
  fallback_next: 'bg-[#f59e0b]',
  failed: 'bg-[#ef4444]',
  aborted: 'bg-[#9ca3af]',
};

function formatUtcIso(epochMs: number): string {
  return new Date(epochMs)
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, ' UTC');
}

export function LogDetailDrawer({ logId, onClose }: LogDetailDrawerProps) {
  const [detail, setDetail] = useState<UsageLogDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [copiedReqId, setCopiedReqId] = useState(false);

  useEffect(() => {
    if (!logId) {
      setDetail(null);
      setErrorMessage(null);
      return;
    }

    const controller = new AbortController();
    setLoading(true);
    setErrorMessage(null);
    setDetail(null);

    getUsageLogDetail(logId, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) {
          setDetail(res);
        }
      })
      .catch((error) => {
        if (!controller.signal.aborted) {
          setErrorMessage(
            error instanceof ApiError ? error.message : 'Failed to load request log details.',
          );
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      });

    return () => controller.abort();
  }, [logId]);

  useEffect(() => {
    if (!logId) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [logId, onClose]);

  if (!logId) {
    return null;
  }

  const handleCopyRequestId = async (requestId: string) => {
    try {
      await navigator.clipboard.writeText(requestId);
      setCopiedReqId(true);
      window.setTimeout(() => setCopiedReqId(false), 1800);
    } catch {
      // Ignore clipboard failures.
    }
  };

  const isOk = detail ? detail.statusCode >= 200 && detail.statusCode < 400 : false;
  const totalTokens = detail ? detail.inputTokens + detail.outputTokens : 0;

  return (
    <dialog
      open
      aria-label="Request log details"
      className="fixed inset-0 z-50 m-0 flex h-screen w-screen max-w-none max-h-none justify-end border-0 bg-transparent p-0"
    >
      <button
        type="button"
        aria-label="Close drawer"
        onClick={onClose}
        className="fixed inset-0 bg-[#111827]/35"
      />

      <aside className="relative z-10 flex h-full w-full max-w-xl flex-col border-l border-[#e2e6ee] bg-white shadow-2xl">
        <div className="flex items-start justify-between gap-3 border-b border-[#e2e6ee] px-5 py-4">
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-[#111827]">Request trace detail</h2>
            {detail ? (
              <div className="mt-1 flex items-center gap-2">
                <code className="font-mono-code truncate text-xs text-[#4b5563]">
                  {detail.requestId}
                </code>
                <button
                  type="button"
                  onClick={() => void handleCopyRequestId(detail.requestId)}
                  className="inline-flex shrink-0 items-center gap-1 rounded border border-[#cbd2df] bg-white px-2 py-0.5 text-[11px] font-medium text-[#111827] hover:bg-[#eff1f5]"
                >
                  {copiedReqId ? (
                    <>
                      <Check className="h-3 w-3 text-[#047857]" />
                      <span className="text-[#047857]">Copied!</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3 w-3 text-[#6b7280]" />
                      <span>Copy</span>
                    </>
                  )}
                </button>
              </div>
            ) : null}
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close detail drawer"
            className="rounded-md p-1.5 text-[#6b7280] hover:bg-[#eff1f5] hover:text-[#111827]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5">
          {loading ? (
            <div className="py-12 text-center text-sm text-[#6b7280]">
              Loading request detail...
            </div>
          ) : errorMessage ? (
            <div
              role="alert"
              className="flex items-center gap-2 rounded-lg border border-[#fecaca] bg-[#fef2f2] px-4 py-3 text-sm text-[#b91c1c]"
            >
              <AlertCircle className="h-4 w-4 shrink-0" />
              <span>{errorMessage}</span>
            </div>
          ) : detail ? (
            <div className="space-y-6">
              {/* Overview Section */}
              <section>
                <h3 className="mb-2.5 text-xs font-semibold text-[#4b5563]">Overview</h3>
                <div className="grid grid-cols-2 gap-3 rounded-lg border border-[#e2e6ee] bg-[#f7f8fa] p-3.5 text-xs">
                  <div>
                    <div className="text-[#6b7280]">Status</div>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5">
                      <Badge variant={isOk ? 'success' : 'danger'}>{detail.statusCode}</Badge>
                      {detail.errorCode ? (
                        <span className="font-mono-code text-[11px] text-[#b91c1c]">
                          {detail.errorCode}
                        </span>
                      ) : null}
                      {detail.trace?.clientAborted ? (
                        <Badge variant="neutral">Client aborted</Badge>
                      ) : null}
                    </div>
                  </div>

                  <div>
                    <div className="text-[#6b7280]">Timestamp</div>
                    <div className="tabular-nums-strict mt-1 font-medium text-[#111827]">
                      {formatDateTime(detail.createdAt)}
                    </div>
                    <div className="tabular-nums-strict text-[11px] text-[#6b7280]">
                      {formatUtcIso(detail.createdAt)}
                    </div>
                  </div>

                  <div>
                    <div className="text-[#6b7280]">Endpoint</div>
                    <div className="font-mono-code mt-1 text-[#111827]">
                      {detail.trace?.endpoint ?? '—'}
                    </div>
                  </div>

                  <div>
                    <div className="text-[#6b7280]">Protocol mode</div>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5">
                      {detail.trace?.protocolMode === 'native_passthrough' ? (
                        <Badge variant="info">Native pass-through</Badge>
                      ) : detail.trace?.protocolMode === 'canonical_translation' ? (
                        <Badge variant="neutral">Canonical translation</Badge>
                      ) : (
                        <span className="text-[#6b7280]">—</span>
                      )}
                      {detail.isStream ? <Badge variant="neutral">SSE</Badge> : null}
                    </div>
                  </div>

                  <div>
                    <div className="text-[#6b7280]">Virtual key</div>
                    <div className="mt-1 font-medium text-[#111827]">
                      {detail.virtualKeyName ?? detail.virtualKeyId}
                    </div>
                    <div className="mt-0.5 text-[11px] text-[#6b7280]">
                      Source: {detail.source === 'playground' ? 'Admin Playground' : 'API'}
                    </div>
                  </div>

                  <div>
                    <div className="text-[#6b7280]">Credential</div>
                    <div className="mt-1 font-medium text-[#111827]">
                      {detail.credentialLabel ?? '—'}
                    </div>
                  </div>

                  <div className="col-span-2 border-t border-[#e2e6ee] pt-2.5">
                    <div className="text-[#6b7280]">Model resolution</div>
                    <div className="font-mono-code mt-1 flex flex-wrap items-center gap-1.5 text-xs text-[#111827]">
                      <span className="rounded bg-white px-1.5 py-0.5 ring-1 ring-[#e2e6ee]">
                        {detail.requestedModel}
                      </span>
                      <span className="text-[#6b7280]">→</span>
                      <span className="rounded bg-white px-1.5 py-0.5 ring-1 ring-[#e2e6ee]">
                        {detail.resolvedProvider}/{detail.resolvedModel}
                      </span>
                    </div>
                  </div>

                  {detail.trace?.rejectionReason ? (
                    <div className="col-span-2 rounded-md border border-[#fecaca] bg-[#fef2f2] px-2.5 py-1.5 text-xs text-[#b91c1c]">
                      Rejected before upstream:{' '}
                      <code className="font-mono-code">{detail.trace.rejectionReason}</code>
                    </div>
                  ) : null}
                </div>
              </section>

              {/* Token & Cost Breakdown */}
              <section>
                <h3 className="mb-2.5 text-xs font-semibold text-[#4b5563]">
                  Tokens, latency, and cost
                </h3>
                <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
                  <div className="rounded-lg border border-[#e2e6ee] bg-white p-3">
                    <div className="text-[11px] text-[#6b7280]">Input tokens</div>
                    <div className="tabular-nums-strict mt-1 text-sm font-semibold text-[#111827]">
                      {formatNumber(detail.inputTokens)}
                    </div>
                  </div>
                  <div className="rounded-lg border border-[#e2e6ee] bg-white p-3">
                    <div className="text-[11px] text-[#6b7280]">Output tokens</div>
                    <div className="tabular-nums-strict mt-1 text-sm font-semibold text-[#111827]">
                      {formatNumber(detail.outputTokens)}
                    </div>
                  </div>
                  <div className="rounded-lg border border-[#e2e6ee] bg-white p-3">
                    <div className="text-[11px] text-[#6b7280]">Total tokens</div>
                    <div className="tabular-nums-strict mt-1 text-sm font-semibold text-[#111827]">
                      {formatNumber(totalTokens)}
                    </div>
                  </div>
                  <div className="rounded-lg border border-[#e2e6ee] bg-white p-3">
                    <div className="text-[11px] text-[#6b7280]">Cache read / write</div>
                    <div className="tabular-nums-strict mt-1 text-sm font-semibold text-[#111827]">
                      {formatNumber(detail.cacheReadTokens)} /{' '}
                      {formatNumber(detail.cacheWriteTokens)}
                    </div>
                  </div>
                  <div className="rounded-lg border border-[#e2e6ee] bg-white p-3">
                    <div className="text-[11px] text-[#6b7280]">TTFT / Total</div>
                    <div className="tabular-nums-strict mt-1 text-sm font-semibold text-[#111827]">
                      {formatMs(detail.ttftMs)} / {formatMs(detail.latencyMs)}
                    </div>
                  </div>
                  <div className="rounded-lg border border-[#e2e6ee] bg-white p-3">
                    <div className="text-[11px] text-[#6b7280]">Estimated cost</div>
                    <div className="tabular-nums-strict mt-1 text-sm font-semibold text-[#1d4ed8]">
                      {formatUsd(detail.costUsd)}
                    </div>
                  </div>
                </div>
              </section>

              {/* Fallback & Attempt Timeline */}
              <section>
                <div className="mb-2.5 flex items-center justify-between">
                  <h3 className="flex items-center gap-1.5 text-xs font-semibold text-[#4b5563]">
                    <GitBranch className="h-3.5 w-3.5" />
                    Fallback and attempt timeline
                  </h3>
                  {detail.trace ? (
                    <span className="tabular-nums-strict text-xs text-[#6b7280]">
                      {detail.trace.attempts.length}{' '}
                      {detail.trace.attempts.length === 1 ? 'attempt' : 'attempts'}
                    </span>
                  ) : null}
                </div>

                {detail.trace === null ? (
                  <div className="flex items-start gap-2.5 rounded-lg border border-[#e2e6ee] bg-[#f7f8fa] px-3.5 py-3 text-xs text-[#4b5563]">
                    <Info className="mt-0.5 h-4 w-4 shrink-0 text-[#6b7280]" />
                    <span>
                      Detailed attempt trace is not available for this log (recorded before v1.5
                      trace metadata was enabled).
                    </span>
                  </div>
                ) : detail.trace.attempts.length === 0 ? (
                  <div className="rounded-lg border border-[#e2e6ee] bg-[#f7f8fa] px-3.5 py-3 text-xs text-[#4b5563]">
                    No upstream attempts were made for this request.
                  </div>
                ) : (
                  <ol className="relative space-y-3 border-l border-[#e2e6ee] pl-4 ml-2">
                    {detail.trace.attempts.map((attempt) => {
                      const badge = OUTCOME_BADGE[attempt.outcome];
                      const dotClass = OUTCOME_DOT[attempt.outcome];
                      return (
                        <li
                          key={`${attempt.attemptIndex}-${attempt.provider}-${attempt.model}`}
                          className="relative rounded-lg border border-[#e2e6ee] bg-white p-3 text-xs"
                        >
                          <span
                            aria-hidden="true"
                            className={`absolute -left-[21px] top-4 h-2.5 w-2.5 rounded-full ring-2 ring-white ${dotClass}`}
                          />
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                              <span className="tabular-nums-strict font-semibold text-[#111827]">
                                Attempt #{attempt.attemptIndex + 1}
                              </span>
                              <Badge variant={badge.variant}>{badge.label}</Badge>
                              {attempt.statusCode !== null ? (
                                <span className="tabular-nums-strict font-mono-code text-[11px] text-[#4b5563]">
                                  HTTP {attempt.statusCode}
                                </span>
                              ) : null}
                            </div>

                            <span className="tabular-nums-strict inline-flex items-center gap-1 text-[11px] text-[#6b7280]">
                              <Clock className="h-3 w-3" />
                              {formatMs(attempt.latencyMs)}
                              {attempt.ttftMs !== null ? ` (TTFT ${formatMs(attempt.ttftMs)})` : ''}
                            </span>
                          </div>

                          <div className="font-mono-code mt-2 text-[#111827]">
                            {attempt.provider}/{attempt.model}
                          </div>

                          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[#6b7280]">
                            <span>Credential: {attempt.credentialLabel ?? '—'}</span>
                            {attempt.errorCode ? (
                              <span className="font-mono-code text-[#b91c1c]">
                                error: {attempt.errorCode}
                              </span>
                            ) : null}
                          </div>
                        </li>
                      );
                    })}
                  </ol>
                )}
              </section>

              {/* Safe Tool Names */}
              {detail.trace?.toolNames && detail.trace.toolNames.length > 0 ? (
                <section>
                  <h3 className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-[#4b5563]">
                    <Wrench className="h-3.5 w-3.5" />
                    Tool names ({detail.trace.toolNames.length})
                  </h3>
                  <div className="flex flex-wrap gap-1.5 rounded-lg border border-[#e2e6ee] bg-[#f7f8fa] p-3">
                    {detail.trace.toolNames.map((toolName) => (
                      <span
                        key={toolName}
                        className="font-mono-code rounded border border-[#e2e6ee] bg-white px-2 py-0.5 text-[11px] text-[#111827]"
                      >
                        {toolName}
                      </span>
                    ))}
                  </div>
                </section>
              ) : null}
            </div>
          ) : null}
        </div>
      </aside>
    </dialog>
  );
}
