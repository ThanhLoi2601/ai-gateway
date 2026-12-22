import { Check, Copy } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

export interface CopySecretBoxProps {
  label?: string;
  value: string;
  multiline?: boolean;
  className?: string;
}

export function CopySecretBox({
  label,
  value,
  multiline = false,
  className = '',
}: CopySecretBoxProps) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      timerRef.current = window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Fallback selection copy for restricted browser contexts.
      const area = document.createElement('textarea');
      area.value = value;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      document.execCommand('copy');
      document.body.removeChild(area);
      setCopied(true);
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      timerRef.current = window.setTimeout(() => setCopied(false), 1800);
    }
  };

  return (
    <div className={className}>
      {label ? (
        <div className="mb-1.5 flex items-center justify-between">
          <span className="text-xs font-medium text-[#4b5563]">{label}</span>
          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex items-center gap-1 rounded-md border border-[#cbd2df] bg-white px-2.5 py-1 text-xs font-medium text-[#111827] hover:bg-[#eff1f5]"
          >
            {copied ? (
              <>
                <Check className="h-3.5 w-3.5 text-[#047857]" />
                Copied
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5" />
                Copy
              </>
            )}
          </button>
        </div>
      ) : null}

      <div className="relative rounded-lg border border-[#e2e6ee] bg-[#f7f8fa]">
        {multiline ? (
          <pre className="overflow-x-auto p-3.5 text-xs leading-relaxed text-[#111827]">
            <code>{value}</code>
          </pre>
        ) : (
          <div className="flex items-center justify-between gap-2 px-3.5 py-2.5">
            <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap text-xs font-medium text-[#111827]">
              {value}
            </code>
            {!label ? (
              <button
                type="button"
                onClick={handleCopy}
                className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[#cbd2df] bg-white px-2.5 py-1 text-xs font-medium text-[#111827] hover:bg-[#eff1f5]"
              >
                {copied ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-[#047857]" />
                    Copied
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" />
                    Copy
                  </>
                )}
              </button>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}
