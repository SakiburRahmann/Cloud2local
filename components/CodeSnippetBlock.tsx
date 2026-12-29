'use client';

import { useState } from 'react';
import { Check, Copy } from 'lucide-react';

interface CodeSnippetBlockProps {
  code: string;
  label?: string;
  ariaLabel?: string;
  maxHeightClass?: string;
  wrapLongLines?: boolean;
}

export function CodeSnippetBlock({
  code,
  label,
  ariaLabel,
  maxHeightClass = 'max-h-72',
  wrapLongLines = false,
}: CodeSnippetBlockProps) {
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Fallback for restricted clipboard contexts
      const textarea = document.createElement('textarea');
      textarea.value = code;
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }
  }

  return (
    <div className="border border-[#E2E6EC] dark:border-[#1E293B] rounded-lg overflow-hidden bg-[#F8FAFC] dark:bg-[#0F172A]">
      <div className="flex items-center justify-between gap-4 px-3.5 py-2 border-b border-[#E2E6EC] dark:border-[#1E293B] bg-white dark:bg-[#111827]">
        <span className="text-xs font-medium text-[#475569] dark:text-[#94A3B8] truncate">
          {label || 'Snippet'}
        </span>
        <button
          type="button"
          onClick={handleCopy}
          aria-label={ariaLabel || `Copy ${label || 'snippet'}`}
          className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-[#0F172A] dark:text-[#E2E8F0] hover:bg-[#F1F5F9] dark:hover:bg-[#1E293B] rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
        >
          {copied ? (
            <>
              <Check className="w-3.5 h-3.5 text-[#16A34A]" aria-hidden="true" />
              Copied
            </>
          ) : (
            <>
              <Copy className="w-3.5 h-3.5" aria-hidden="true" />
              Copy
            </>
          )}
        </button>
      </div>
      <pre
        className={`p-3.5 text-xs leading-relaxed font-mono text-[#0F172A] dark:text-[#E2E8F0] overflow-auto ${
          wrapLongLines ? 'whitespace-pre-wrap break-words' : ''
        } ${maxHeightClass}`}
      >
        <code>{code}</code>
      </pre>
    </div>
  );
}
