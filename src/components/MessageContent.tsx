import React, { useState } from 'react';
import { Check, Copy } from 'lucide-react';

interface MessageContentProps {
  content: string;
}

function renderInline(text: string): React.ReactNode[] {
  const tokens = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  return tokens.map((token, idx) => {
    if (token.startsWith('`') && token.endsWith('`') && token.length >= 2) {
      return (
        <code
          key={idx}
          className="rounded bg-slate-800/90 px-1.5 py-0.5 font-mono text-[13px] text-cyan-300"
        >
          {token.slice(1, -1)}
        </code>
      );
    }
    if (token.startsWith('**') && token.endsWith('**') && token.length >= 4) {
      return (
        <strong key={idx} className="font-semibold text-slate-50">
          {token.slice(2, -2)}
        </strong>
      );
    }
    return <React.Fragment key={idx}>{token}</React.Fragment>;
  });
}

const CodeBlock: React.FC<{ language: string; code: string }> = ({ language, code }) => {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // clipboard unavailable
    }
  };

  return (
    <div className="my-3 overflow-hidden rounded-lg border border-slate-800 bg-[#070B13]">
      <div className="flex items-center justify-between border-b border-slate-800/80 px-3 py-1.5 text-xs text-slate-400">
        <span className="font-mono">{language || 'text'}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1.5 rounded px-2 py-0.5 text-xs text-slate-400 transition-colors hover:bg-slate-800 hover:text-slate-100"
        >
          {copied ? <Check className="h-3.5 w-3.5 text-cyan-400" /> : <Copy className="h-3.5 w-3.5" />}
          <span>{copied ? 'Copied' : 'Copy'}</span>
        </button>
      </div>
      <pre className="overflow-x-auto p-3 font-mono text-[13px] leading-relaxed text-slate-200">
        <code>{code}</code>
      </pre>
    </div>
  );
};

export const MessageContent: React.FC<MessageContentProps> = ({ content }) => {
  const segments = content.split(/(```[\s\S]*?```)/g);

  return (
    <div className="space-y-2 text-[15px] leading-relaxed text-slate-200">
      {segments.map((segment, segIdx) => {
        if (segment.startsWith('```') && segment.endsWith('```')) {
          const inner = segment.slice(3, -3);
          const firstNewline = inner.indexOf('\n');
          const language = firstNewline === -1 ? '' : inner.slice(0, firstNewline).trim();
          const code = firstNewline === -1 ? inner : inner.slice(firstNewline + 1).replace(/\n$/, '');
          return <CodeBlock key={segIdx} language={language} code={code} />;
        }

        const blocks = segment.split(/\n{2,}/).filter((b) => b.trim().length > 0);
        return blocks.map((block, bIdx) => {
          const lines = block.split('\n');
          const isBulletList = lines.every((line) => /^\s*[-*]\s+/.test(line));
          const isNumberedList = lines.every((line) => /^\s*\d+\.\s+/.test(line));

          if (isBulletList) {
            return (
              <ul key={`${segIdx}-${bIdx}`} className="list-disc space-y-1 pl-5 text-slate-200">
                {lines.map((line, lIdx) => (
                  <li key={lIdx}>{renderInline(line.replace(/^\s*[-*]\s+/, ''))}</li>
                ))}
              </ul>
            );
          }

          if (isNumberedList) {
            return (
              <ol key={`${segIdx}-${bIdx}`} className="list-decimal space-y-1 pl-5 text-slate-200">
                {lines.map((line, lIdx) => (
                  <li key={lIdx}>{renderInline(line.replace(/^\s*\d+\.\s+/, ''))}</li>
                ))}
              </ol>
            );
          }

          if (lines.length === 1 && /^#{1,3}\s+/.test(lines[0])) {
            const headingText = lines[0].replace(/^#{1,3}\s+/, '');
            return (
              <h4 key={`${segIdx}-${bIdx}`} className="font-display text-base font-semibold text-slate-50">
                {renderInline(headingText)}
              </h4>
            );
          }

          return (
            <p key={`${segIdx}-${bIdx}`} className="whitespace-pre-wrap">
              {renderInline(block)}
            </p>
          );
        });
      })}
    </div>
  );
};
