import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  MessageSquareCode,
  Send,
  Square,
  Trash2,
} from 'lucide-react';
import {
  type FormEvent,
  type KeyboardEvent,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Badge } from '../components/Badge';
import { MarkdownContent } from '../components/MarkdownContent';
import { ApiError, listAliases, listProviders } from '../lib/api';
import { formatCompactNumber, formatMs, formatUsd } from '../lib/format';
import {
  PLAYGROUND_TEMPERATURE_INITIAL,
  PLAYGROUND_TEMPERATURE_MAX,
  PLAYGROUND_TEMPERATURE_MIN,
  PLAYGROUND_TEMPERATURE_STEP,
  buildPlaygroundChatPayload,
  formatPlaygroundTemperature,
  parsePlaygroundTemperatureInput,
} from '../lib/playground';
import { streamPlaygroundChat } from '../lib/sse';
import type { AliasItem, PlaygroundMessage, PlaygroundMeta, ProviderItem } from '../lib/types';

interface TranscriptMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  reasoning?: string;
  meta?: PlaygroundMeta;
  error?: string;
  aborted?: boolean;
  streaming?: boolean;
}

const CUSTOM_MODEL_VALUE = '__custom__';

interface TranscriptItemProps {
  msg: TranscriptMessage;
  reasoningOpen: boolean;
  onToggleReasoning: (msgId: string) => void;
}

const TranscriptItem = memo(function TranscriptItem({
  msg,
  reasoningOpen,
  onToggleReasoning,
}: TranscriptItemProps) {
  if (msg.role === 'user') {
    return (
      <div className="flex justify-end">
        <div className="max-w-[82%] whitespace-pre-wrap break-words rounded-xl bg-[#1d4ed8] px-4 py-2.5 text-sm leading-relaxed text-white">
          {msg.content}
        </div>
      </div>
    );
  }

  return (
    <div className="min-w-0 space-y-2">
      <div className="min-w-0 rounded-xl border border-[#e2e6ee] bg-[#f7f8fa] px-4 py-3">
        {msg.reasoning ? (
          <div className="mb-2.5 min-w-0 overflow-hidden rounded-lg border border-[#e2e6ee] bg-white">
            <button
              type="button"
              onClick={() => onToggleReasoning(msg.id)}
              aria-expanded={reasoningOpen}
              className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left text-xs font-medium text-[#4b5563] hover:text-[#111827]"
            >
              {reasoningOpen ? (
                <ChevronDown className="h-3.5 w-3.5 shrink-0" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5 shrink-0" />
              )}
              Reasoning
            </button>
            {reasoningOpen ? (
              <div className="min-w-0 border-t border-[#e2e6ee] px-3 py-2">
                <MarkdownContent content={msg.reasoning} compact />
              </div>
            ) : null}
          </div>
        ) : null}

        {msg.content ? (
          <MarkdownContent content={msg.content} />
        ) : msg.streaming ? (
          <div className="text-sm text-[#6b7280]">Waiting for first token...</div>
        ) : msg.aborted ? (
          <div className="text-sm text-[#6b7280]">Generation stopped.</div>
        ) : null}

        {msg.error ? (
          <div className="mt-2 flex items-start gap-2 rounded-lg border border-[#fecaca] bg-[#fef2f2] px-3 py-2 text-xs text-[#b91c1c]">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{msg.error}</span>
          </div>
        ) : null}

        {msg.aborted && msg.content ? (
          <div className="mt-2">
            <Badge variant="warning">Stopped</Badge>
          </div>
        ) : null}
      </div>

      {msg.meta ? (
        <div className="tabular-nums-strict flex flex-wrap items-center gap-x-4 gap-y-1 px-1 text-[11px] text-[#4b5563]">
          <span>
            Provider:{' '}
            <span className="font-mono-code font-medium text-[#111827]">{msg.meta.provider}</span>
          </span>
          <span>
            Model:{' '}
            <span className="font-mono-code font-medium text-[#111827]">
              {msg.meta.resolvedModel}
            </span>
          </span>
          <span>
            Fallbacks:{' '}
            <span
              className={`font-medium ${
                msg.meta.fallbackCount > 0 ? 'text-[#b45309]' : 'text-[#111827]'
              }`}
            >
              {msg.meta.fallbackCount}
            </span>
          </span>
          <span>TTFT: {formatMs(msg.meta.ttftMs)}</span>
          <span>Total: {formatMs(msg.meta.latencyMs)}</span>
          {msg.meta.usage ? (
            <span>
              Tokens: {formatCompactNumber(msg.meta.usage.inputTokens ?? 0)} in /{' '}
              {formatCompactNumber(msg.meta.usage.outputTokens ?? 0)} out
              {(msg.meta.usage.cacheReadTokens ?? 0) > 0
                ? ` / ${formatCompactNumber(msg.meta.usage.cacheReadTokens ?? 0)} cache`
                : ''}
            </span>
          ) : null}
          <span className="font-medium text-[#111827]">{formatUsd(msg.meta.costUsd)}</span>
        </div>
      ) : null}
    </div>
  );
});

export function PlaygroundPage() {
  const [aliases, setAliases] = useState<AliasItem[]>([]);
  const [providers, setProviders] = useState<ProviderItem[]>([]);
  const [loadingConfig, setLoadingConfig] = useState(true);

  const [selectedModel, setSelectedModel] = useState('');
  const [customModel, setCustomModel] = useState('');
  const [protocol, setProtocol] = useState<'openai' | 'anthropic'>('openai');
  const [systemPrompt, setSystemPrompt] = useState('');
  const [temperature, setTemperature] = useState<number | null>(null);
  const [maxTokens, setMaxTokens] = useState('1024');

  const [messages, setMessages] = useState<TranscriptMessage[]>([]);
  const [draft, setDraft] = useState('');
  const [isStreaming, setIsStreaming] = useState(false);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [openReasoningIds, setOpenReasoningIds] = useState<Record<string, boolean>>({});

  const abortRef = useRef<AbortController | null>(null);
  const transcriptScrollRef = useRef<HTMLDivElement | null>(null);
  const shouldAutoScrollRef = useRef(true);
  const prevMessageCountRef = useRef(0);
  const idCounterRef = useRef(0);

  const nextId = useCallback((prefix: string): string => {
    idCounterRef.current += 1;
    return `${prefix}-${Date.now()}-${idCounterRef.current}`;
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    Promise.all([listAliases(controller.signal), listProviders(controller.signal)])
      .then(([aliasRes, provRes]) => {
        if (controller.signal.aborted) {
          return;
        }
        const activeAliases = aliasRes.filter((item) => item.isActive);
        setAliases(activeAliases);
        setProviders(provRes.filter((item) => item.isActive));
        if (activeAliases[0]) {
          setSelectedModel(activeAliases[0].alias);
        } else {
          setSelectedModel(CUSTOM_MODEL_VALUE);
        }
      })
      .catch((error) => {
        if (!controller.signal.aborted) {
          setGlobalError(
            error instanceof ApiError ? error.message : 'Failed to load active models.',
          );
          setSelectedModel(CUSTOM_MODEL_VALUE);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoadingConfig(false);
        }
      });

    return () => {
      controller.abort();
    };
  }, []);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const handleTranscriptScroll = useCallback(() => {
    const el = transcriptScrollRef.current;
    if (!el) {
      return;
    }
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    shouldAutoScrollRef.current = distanceFromBottom < 80;
  }, []);

  useEffect(() => {
    const countIncreased = messages.length > prevMessageCountRef.current;
    prevMessageCountRef.current = messages.length;
    if (messages.length === 0) {
      shouldAutoScrollRef.current = true;
      return;
    }
    if (countIncreased) {
      shouldAutoScrollRef.current = true;
    }
    if (shouldAutoScrollRef.current) {
      const el = transcriptScrollRef.current;
      if (el) {
        el.scrollTop = el.scrollHeight;
      }
    }
  }, [messages]);

  const effectiveModel = useMemo(() => {
    return selectedModel === CUSTOM_MODEL_VALUE ? customModel.trim() : selectedModel;
  }, [selectedModel, customModel]);

  const toggleReasoning = useCallback((msgId: string) => {
    setOpenReasoningIds((prev) => ({
      ...prev,
      [msgId]: !prev[msgId],
    }));
  }, []);

  const handleStop = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  const handleClear = useCallback(() => {
    if (isStreaming) {
      abortRef.current?.abort();
    }
    setMessages([]);
    setGlobalError(null);
  }, [isStreaming]);

  const sendMessage = useCallback(async () => {
    const text = draft.trim();
    if (!text || isStreaming) {
      return;
    }
    if (!effectiveModel) {
      setGlobalError('Select an alias or enter a provider/model string before sending.');
      return;
    }

    if (
      temperature !== null &&
      (!Number.isFinite(temperature) ||
        temperature < PLAYGROUND_TEMPERATURE_MIN ||
        temperature > PLAYGROUND_TEMPERATURE_MAX)
    ) {
      setGlobalError(
        `Temperature must be between ${PLAYGROUND_TEMPERATURE_MIN} and ${PLAYGROUND_TEMPERATURE_MAX}.`,
      );
      return;
    }

    const parsedMaxTokens =
      maxTokens.trim().length > 0 ? Number.parseInt(maxTokens.trim(), 10) : undefined;
    if (
      parsedMaxTokens !== undefined &&
      (!Number.isFinite(parsedMaxTokens) || parsedMaxTokens <= 0)
    ) {
      setGlobalError('Max tokens must be a positive integer.');
      return;
    }

    const userMsg: TranscriptMessage = {
      id: nextId('user'),
      role: 'user',
      content: text,
    };
    const assistantId = nextId('assistant');
    const assistantPlaceholder: TranscriptMessage = {
      id: assistantId,
      role: 'assistant',
      content: '',
      streaming: true,
    };

    const history: PlaygroundMessage[] = [
      ...messages
        .filter((msg) => msg.content.length > 0 && !msg.error)
        .map((msg) => ({ role: msg.role, content: msg.content })),
      { role: 'user', content: text },
    ];

    setGlobalError(null);
    setDraft('');
    setMessages((prev) => [...prev, userMsg, assistantPlaceholder]);
    setIsStreaming(true);

    const controller = new AbortController();
    abortRef.current = controller;

    const payload = buildPlaygroundChatPayload({
      model: effectiveModel,
      messages: history,
      system: systemPrompt,
      stream: true,
      temperature,
      maxTokens: parsedMaxTokens,
      protocol,
    });

    try {
      await streamPlaygroundChat(payload, controller.signal, (evt) => {
        if (evt.event === 'delta') {
          setMessages((prev) =>
            prev.map((msg) => {
              if (msg.id !== assistantId) {
                return msg;
              }
              if (evt.data.type === 'reasoning') {
                return { ...msg, reasoning: (msg.reasoning ?? '') + evt.data.text };
              }
              return { ...msg, content: msg.content + evt.data.text };
            }),
          );
        } else if (evt.event === 'meta') {
          setMessages((prev) =>
            prev.map((msg) => (msg.id === assistantId ? { ...msg, meta: evt.data } : msg)),
          );
        } else if (evt.event === 'error') {
          setMessages((prev) =>
            prev.map((msg) =>
              msg.id === assistantId
                ? { ...msg, error: `${evt.data.code}: ${evt.data.message}`, streaming: false }
                : msg,
            ),
          );
        } else if (evt.event === 'done') {
          setMessages((prev) =>
            prev.map((msg) => (msg.id === assistantId ? { ...msg, streaming: false } : msg)),
          );
        }
      });

      setMessages((prev) =>
        prev.map((msg) => (msg.id === assistantId ? { ...msg, streaming: false } : msg)),
      );
    } catch (error) {
      if (controller.signal.aborted) {
        setMessages((prev) =>
          prev.map((msg) =>
            msg.id === assistantId ? { ...msg, aborted: true, streaming: false } : msg,
          ),
        );
      } else {
        const message =
          error instanceof ApiError || error instanceof Error
            ? error.message
            : 'Playground request failed.';
        setMessages((prev) =>
          prev.map((msg) =>
            msg.id === assistantId ? { ...msg, error: message, streaming: false } : msg,
          ),
        );
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      setIsStreaming(false);
    }
  }, [
    draft,
    isStreaming,
    effectiveModel,
    temperature,
    maxTokens,
    messages,
    systemPrompt,
    protocol,
    nextId,
  ]);

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void sendMessage();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void sendMessage();
    }
  };

  return (
    <div className="flex min-h-[calc(100vh-3.5rem)] flex-col lg:h-screen lg:min-h-0 lg:flex-row">
      {/* Main transcript workbench */}
      <div className="flex min-h-[380px] min-w-0 flex-1 flex-col bg-white lg:min-h-0">
        <div className="flex items-center justify-between border-b border-[#e2e6ee] px-5 py-3.5">
          <div>
            <h1 className="text-base font-semibold tracking-tight text-[#111827]">
              Chat playground
            </h1>
            <p className="text-xs text-[#6b7280]">
              Routes through live KeyPool and Executor; logged under{' '}
              <span className="font-mono-code">source=playground</span>.
            </p>
          </div>
          <button
            type="button"
            onClick={handleClear}
            disabled={messages.length === 0 && !isStreaming}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#cbd2df] bg-white px-3 py-1.5 text-xs font-medium text-[#111827] hover:bg-[#eff1f5] disabled:opacity-40"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Clear chat
          </button>
        </div>

        <div
          ref={transcriptScrollRef}
          onScroll={handleTranscriptScroll}
          className="min-h-[240px] flex-1 overflow-y-auto px-5 py-5 lg:min-h-0"
        >
          {messages.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center text-center">
              <div className="flex h-10 w-10 items-center justify-center rounded-lg border border-[#e2e6ee] bg-[#f7f8fa] text-[#4b5563]">
                <MessageSquareCode className="h-5 w-5" />
              </div>
              <h2 className="mt-3 text-sm font-semibold text-[#111827]">Ready to stream</h2>
              <p className="mt-1 max-w-sm text-sm text-[#4b5563]">
                Pick a model alias or direct route on the right, then send a message to verify
                streaming, TTFT, fallback count, and cancellation.
              </p>
            </div>
          ) : (
            <div className="mx-auto max-w-3xl space-y-5">
              {messages.map((msg) => (
                <TranscriptItem
                  key={msg.id}
                  msg={msg}
                  reasoningOpen={openReasoningIds[msg.id] ?? false}
                  onToggleReasoning={toggleReasoning}
                />
              ))}
            </div>
          )}
        </div>

        {/* Composer */}
        <form
          onSubmit={handleSubmit}
          className="border-t border-[#e2e6ee] bg-[#f7f8fa] px-5 py-3.5"
        >
          {globalError ? (
            <div
              role="alert"
              className="mb-2.5 flex items-center gap-2 rounded-lg border border-[#fecaca] bg-[#fef2f2] px-3 py-2 text-xs text-[#b91c1c]"
            >
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              <span>{globalError}</span>
            </div>
          ) : null}

          <div className="mx-auto flex max-w-3xl items-end gap-2">
            <textarea
              aria-label="Message prompt"
              rows={2}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={handleKeyDown}
              placeholder="Write a prompt (Enter to send, Shift+Enter for newline)"
              className="min-h-[44px] max-h-40 min-w-0 flex-1 resize-y rounded-lg border border-[#cbd2df] bg-white px-3.5 py-2.5 text-sm text-[#111827] placeholder:text-[#6b7280]"
            />
            {isStreaming ? (
              <button
                type="button"
                onClick={handleStop}
                className="inline-flex h-[44px] shrink-0 items-center gap-1.5 rounded-lg bg-[#b91c1c] px-4 text-sm font-medium text-white hover:bg-[#991b1b]"
              >
                <Square className="h-3.5 w-3.5 fill-current" />
                Stop
              </button>
            ) : (
              <button
                type="submit"
                disabled={draft.trim().length === 0 || !effectiveModel}
                className="inline-flex h-[44px] shrink-0 items-center gap-1.5 rounded-lg bg-[#1d4ed8] px-4 text-sm font-medium text-white hover:bg-[#1e40af] disabled:opacity-50"
              >
                <Send className="h-3.5 w-3.5" />
                Send
              </button>
            )}
          </div>
        </form>
      </div>

      {/* Right parameter rail */}
      <aside className="w-full shrink-0 border-t border-[#e2e6ee] bg-[#f7f8fa] p-4 lg:w-[300px] lg:overflow-y-auto lg:border-l lg:border-t-0">
        <h2 className="text-sm font-semibold text-[#111827]">Parameters</h2>

        <div className="mt-4 space-y-4">
          <div>
            <label
              htmlFor="pg-model-select"
              className="mb-1.5 block text-xs font-medium text-[#4b5563]"
            >
              Model or alias
            </label>
            <select
              id="pg-model-select"
              value={selectedModel}
              disabled={loadingConfig}
              onChange={(event) => setSelectedModel(event.target.value)}
              className="font-mono-code w-full rounded-lg border border-[#cbd2df] bg-white px-2.5 py-2 text-xs text-[#111827]"
            >
              {aliases.map((alias) => (
                <option key={alias.alias} value={alias.alias}>
                  {alias.alias}
                </option>
              ))}
              <option value={CUSTOM_MODEL_VALUE}>Custom provider/model...</option>
            </select>

            {selectedModel === CUSTOM_MODEL_VALUE ? (
              <div className="mt-2">
                <input
                  type="text"
                  aria-label="Custom model route"
                  value={customModel}
                  onChange={(event) => setCustomModel(event.target.value)}
                  placeholder="e.g. openai/gpt-4o-mini"
                  className="font-mono-code w-full rounded-lg border border-[#cbd2df] bg-white px-2.5 py-2 text-xs text-[#111827]"
                />
                {providers.length > 0 ? (
                  <p className="mt-1 text-[11px] text-[#6b7280]">
                    Active providers: {providers.map((p) => p.id).join(', ')}
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>

          <div>
            <span className="mb-1.5 block text-xs font-medium text-[#4b5563]">Protocol</span>
            <div className="grid grid-cols-2 rounded-lg border border-[#e2e6ee] bg-[#eff1f5] p-0.5">
              <button
                type="button"
                onClick={() => setProtocol('openai')}
                className={`rounded-md py-1.5 text-xs font-medium ${
                  protocol === 'openai'
                    ? 'bg-white text-[#111827] shadow-xs'
                    : 'text-[#4b5563] hover:text-[#111827]'
                }`}
              >
                OpenAI
              </button>
              <button
                type="button"
                onClick={() => setProtocol('anthropic')}
                className={`rounded-md py-1.5 text-xs font-medium ${
                  protocol === 'anthropic'
                    ? 'bg-white text-[#111827] shadow-xs'
                    : 'text-[#4b5563] hover:text-[#111827]'
                }`}
              >
                Anthropic
              </button>
            </div>
          </div>

          <div>
            <label htmlFor="pg-system" className="mb-1.5 block text-xs font-medium text-[#4b5563]">
              System prompt
            </label>
            <textarea
              id="pg-system"
              rows={4}
              value={systemPrompt}
              onChange={(event) => setSystemPrompt(event.target.value)}
              placeholder="Optional instructions for the assistant"
              className="w-full resize-y rounded-lg border border-[#cbd2df] bg-white px-2.5 py-2 text-xs text-[#111827] placeholder:text-[#6b7280]"
            />
          </div>

          <div>
            <div className="mb-1.5 flex items-center justify-between gap-2">
              {temperature !== null ? (
                <label htmlFor="pg-temp" className="text-xs font-medium text-[#4b5563]">
                  Temperature
                </label>
              ) : (
                <span className="text-xs font-medium text-[#4b5563]">Temperature</span>
              )}
              <div className="flex items-center gap-2">
                <span
                  className={`tabular-nums-strict font-mono-code text-xs ${
                    temperature === null ? 'text-[#6b7280]' : 'font-medium text-[#111827]'
                  }`}
                >
                  {formatPlaygroundTemperature(temperature)}
                </span>
                {temperature === null ? (
                  <button
                    type="button"
                    onClick={() => setTemperature(PLAYGROUND_TEMPERATURE_INITIAL)}
                    className="rounded border border-[#cbd2df] bg-white px-1.5 py-0.5 text-[11px] font-medium text-[#1d4ed8] hover:bg-[#eff1f5]"
                  >
                    Set
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => setTemperature(null)}
                    aria-label="Reset temperature to Default"
                    className="rounded border border-[#cbd2df] bg-white px-1.5 py-0.5 text-[11px] font-medium text-[#4b5563] hover:bg-[#eff1f5] hover:text-[#111827]"
                  >
                    Reset
                  </button>
                )}
              </div>
            </div>
            {temperature !== null ? (
              <div>
                <input
                  id="pg-temp"
                  type="range"
                  min={PLAYGROUND_TEMPERATURE_MIN}
                  max={PLAYGROUND_TEMPERATURE_MAX}
                  step={PLAYGROUND_TEMPERATURE_STEP}
                  value={temperature}
                  onChange={(event) => {
                    const next = parsePlaygroundTemperatureInput(event.target.value);
                    if (next !== null) {
                      setTemperature(next);
                    }
                  }}
                  className="w-full accent-[#1d4ed8]"
                />
                <div className="tabular-nums-strict font-mono-code mt-0.5 flex items-center justify-between text-[10px] text-[#6b7280]">
                  <span>1.0</span>
                  <span>2.0</span>
                </div>
              </div>
            ) : (
              <p className="text-[11px] text-[#6b7280]">
                Uses model/provider default (omitted from request).
              </p>
            )}
          </div>

          <div>
            <label
              htmlFor="pg-max-tokens"
              className="mb-1.5 block text-xs font-medium text-[#4b5563]"
            >
              Max tokens
            </label>
            <input
              id="pg-max-tokens"
              type="number"
              min={1}
              step={1}
              value={maxTokens}
              onChange={(event) => setMaxTokens(event.target.value)}
              className="tabular-nums-strict w-full rounded-lg border border-[#cbd2df] bg-white px-2.5 py-2 text-xs text-[#111827]"
            />
          </div>
        </div>
      </aside>
    </div>
  );
}
