import { Check, Copy } from 'lucide-react';
import {
  type ComponentPropsWithoutRef,
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import Markdown, { type Components, type ExtraProps } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  type HastElementLike,
  extractCodeBlockFromPreNode,
  sanitizeMarkdownHref,
  sanitizeMarkdownImageSrc,
  transformMarkdownUrl,
} from '../lib/markdown';

const REMARK_PLUGINS = [remarkGfm];

interface CodeBlockProps {
  code: string;
  language: string | null;
}

function CodeBlock({ code, language }: CodeBlockProps) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(code);
    } catch {
      const area = document.createElement('textarea');
      area.value = code;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      document.execCommand('copy');
      document.body.removeChild(area);
    }

    setCopied(true);
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => setCopied(false), 1800);
  }, [code]);

  return (
    <div className="my-3 first:mt-0 last:mb-0 min-w-0 overflow-hidden rounded-lg border border-[#e2e6ee] bg-white">
      <div className="flex items-center justify-between gap-2 border-b border-[#e2e6ee] bg-[#eff1f5]/75 px-3 py-1.5">
        {language ? (
          <span className="font-mono-code rounded border border-[#e2e6ee] bg-white px-1.5 py-0.5 text-[11px] font-medium text-[#4b5563]">
            {language}
          </span>
        ) : (
          <span aria-hidden="true" />
        )}
        <button
          type="button"
          onClick={handleCopy}
          aria-label={copied ? 'Copied code block' : 'Copy code block'}
          className="inline-flex items-center gap-1 rounded-md border border-[#cbd2df] bg-white px-2 py-0.5 text-[11px] font-medium text-[#374151] transition-colors hover:bg-[#f7f8fa] hover:text-[#111827]"
        >
          {copied ? (
            <>
              <Check className="h-3 w-3 text-[#047857]" />
              Copied
            </>
          ) : (
            <>
              <Copy className="h-3 w-3" />
              Copy
            </>
          )}
        </button>
      </div>
      <pre className="overflow-x-auto p-3.5 text-xs leading-relaxed text-[#111827]">
        <code className="font-mono-code block whitespace-pre">{code}</code>
      </pre>
    </div>
  );
}

function renderPre({ node, children }: ComponentPropsWithoutRef<'pre'> & ExtraProps) {
  const extracted = extractCodeBlockFromPreNode(node as HastElementLike | undefined);
  if (extracted) {
    return <CodeBlock code={extracted.code} language={extracted.language} />;
  }

  return (
    <pre className="my-3 first:mt-0 last:mb-0 overflow-x-auto rounded-lg border border-[#e2e6ee] bg-white p-3.5 text-xs leading-relaxed text-[#111827]">
      {children}
    </pre>
  );
}

function renderAnchor({ href, children }: ComponentPropsWithoutRef<'a'> & ExtraProps) {
  const safeHref = sanitizeMarkdownHref(href);
  if (!safeHref) {
    return <span className="text-[#4b5563]">{children}</span>;
  }

  return (
    <a
      href={safeHref}
      target="_blank"
      rel="noopener noreferrer"
      className="font-medium text-[#1d4ed8] underline decoration-[#1d4ed8]/35 underline-offset-2 transition-colors hover:text-[#1e40af] hover:decoration-[#1e40af]"
    >
      {children}
    </a>
  );
}

function renderImage({ src, alt }: ComponentPropsWithoutRef<'img'> & ExtraProps) {
  const safeSrc = sanitizeMarkdownImageSrc(src);
  if (!safeSrc) {
    return alt ? <span className="text-xs text-[#6b7280]">{alt}</span> : null;
  }

  return (
    <img
      src={safeSrc}
      alt={alt ?? ''}
      loading="lazy"
      className="my-2.5 max-w-full rounded-lg border border-[#e2e6ee]"
    />
  );
}

const MARKDOWN_COMPONENTS: Components = {
  h1: ({ children }) => (
    <h1 className="mt-4 mb-2 first:mt-0 text-lg font-semibold tracking-tight text-[#111827]">
      {children}
    </h1>
  ),
  h2: ({ children }) => (
    <h2 className="mt-4 mb-1.5 first:mt-0 text-base font-semibold tracking-tight text-[#111827]">
      {children}
    </h2>
  ),
  h3: ({ children }) => (
    <h3 className="mt-3.5 mb-1 first:mt-0 text-sm font-semibold text-[#111827]">{children}</h3>
  ),
  h4: ({ children }) => (
    <h4 className="mt-3 mb-1 first:mt-0 text-xs font-semibold text-[#374151]">{children}</h4>
  ),
  h5: ({ children }) => (
    <h5 className="mt-2.5 mb-1 first:mt-0 text-xs font-semibold text-[#4b5563]">{children}</h5>
  ),
  h6: ({ children }) => (
    <h6 className="mt-2.5 mb-1 first:mt-0 text-xs font-medium text-[#4b5563]">{children}</h6>
  ),
  p: ({ children }) => <p className="my-2.5 first:mt-0 last:mb-0 leading-relaxed">{children}</p>,
  strong: ({ children }) => <strong className="font-semibold text-[#111827]">{children}</strong>,
  em: ({ children }) => <em className="italic">{children}</em>,
  del: ({ children }) => <del className="line-through text-[#6b7280]">{children}</del>,
  ul: ({ children }) => (
    <ul className="my-2.5 first:mt-0 last:mb-0 list-disc space-y-1 pl-5 marker:text-[#6b7280]">
      {children}
    </ul>
  ),
  ol: ({ children }) => (
    <ol className="my-2.5 first:mt-0 last:mb-0 list-decimal space-y-1 pl-5 marker:text-[#6b7280]">
      {children}
    </ol>
  ),
  li: ({ children }) => (
    <li className="leading-relaxed [&>ol]:mt-1 [&>p:first-child]:mt-0 [&>p:last-child]:mb-0 [&>p]:my-1 [&>ul]:mt-1">
      {children}
    </li>
  ),
  code: ({ children }) => (
    <code className="font-mono-code rounded border border-[#e2e6ee] bg-[#eff1f5] px-1.5 py-0.5 text-[0.8125rem] text-[#111827] break-words">
      {children}
    </code>
  ),
  pre: renderPre,
  blockquote: ({ children }) => (
    <blockquote className="my-3 first:mt-0 last:mb-0 rounded-r-md border-l-2 border-[#1d4ed8]/60 bg-white/75 py-1.5 pr-3 pl-3.5 text-[#4b5563] [&>p:first-child]:mt-0 [&>p:last-child]:mb-0">
      {children}
    </blockquote>
  ),
  hr: () => <hr className="my-4 border-0 border-t border-[#e2e6ee]" />,
  table: ({ children }) => (
    <div className="my-3 first:mt-0 last:mb-0 min-w-0 overflow-x-auto rounded-lg border border-[#e2e6ee] bg-white">
      <table className="w-full border-collapse text-left text-xs">{children}</table>
    </div>
  ),
  thead: ({ children }) => (
    <thead className="border-b border-[#e2e6ee] bg-[#eff1f5] text-[#4b5563]">{children}</thead>
  ),
  tbody: ({ children }) => <tbody className="divide-y divide-[#e2e6ee]">{children}</tbody>,
  tr: ({ children }) => <tr className="transition-colors hover:bg-[#f7f8fa]/70">{children}</tr>,
  th: ({ children }) => (
    <th className="whitespace-nowrap px-3 py-2 font-semibold text-[#111827]">{children}</th>
  ),
  td: ({ children }) => <td className="px-3 py-2 align-top text-[#111827]">{children}</td>,
  a: renderAnchor,
  img: renderImage,
  input: ({ type, checked }) => {
    if (type === 'checkbox') {
      return (
        <input
          type="checkbox"
          checked={Boolean(checked)}
          readOnly
          tabIndex={-1}
          aria-label="Task list item"
          className="mr-1.5 align-middle accent-[#1d4ed8]"
        />
      );
    }
    return null;
  },
};

export interface MarkdownContentProps {
  content: string;
  compact?: boolean;
  className?: string;
}

export const MarkdownContent = memo(function MarkdownContent({
  content,
  compact = false,
  className = '',
}: MarkdownContentProps) {
  const baseClass = compact
    ? 'min-w-0 break-words text-xs leading-relaxed text-[#4b5563]'
    : 'min-w-0 break-words text-sm leading-relaxed text-[#111827]';

  return (
    <div className={className ? `${baseClass} ${className}` : baseClass}>
      <Markdown
        remarkPlugins={REMARK_PLUGINS}
        components={MARKDOWN_COMPONENTS}
        urlTransform={transformMarkdownUrl}
      >
        {content}
      </Markdown>
    </div>
  );
});
