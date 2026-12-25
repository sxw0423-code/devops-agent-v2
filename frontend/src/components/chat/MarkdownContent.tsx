import { isValidElement, useState, type ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Check, Copy } from 'lucide-react';
import { cn } from '@/lib/utils';

function extractCodeInfo(children: ReactNode): { code: string; lang: string } {
  if (isValidElement<{ className?: string; children?: ReactNode }>(children)) {
    const cls = String(children.props.className || '');
    const m = /language-([\w-]+)/.exec(cls);
    const raw = children.props.children;
    const text = Array.isArray(raw) ? raw.join('') : String(raw ?? '');
    return { code: text.replace(/\n$/, ''), lang: m ? m[1] : '' };
  }
  return { code: String(children ?? '').replace(/\n$/, ''), lang: '' };
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const [copied, setCopied] = useState(false);
  const { code, lang } = extractCodeInfo(children);

  function handleCopy() {
    if (!code) return;
    void navigator.clipboard?.writeText(code).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    });
  }

  return (
    <div className="lg-well not-prose my-2.5 overflow-hidden rounded-xl">
      <div className="flex items-center justify-between border-b border-[var(--border)]/70 bg-[#00447C]/[0.04] px-3 py-1.5 text-[11px] text-[var(--text-subtle)] dark:bg-white/[0.04]">
        <span className="font-mono uppercase tracking-wide">{lang || 'code'}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="lg-press inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-[var(--text-muted)] transition hover:bg-slate-900/[0.06] hover:text-[var(--text)] dark:hover:bg-white/10"
        >
          {copied ? <Check className="h-3 w-3 text-[var(--success)]" /> : <Copy className="h-3 w-3" />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre className="m-0 overflow-x-auto bg-transparent p-3 font-mono text-xs leading-relaxed text-[var(--text)]">
        {children}
      </pre>
    </div>
  );
}

export function MarkdownContent({
  content,
  className,
}: {
  content: string;
  className?: string;
}) {
  return (
    <div
      className={cn(
        'chat-markdown prose prose-sm dark:prose-invert max-w-none break-words text-sm leading-relaxed text-[var(--text)]',
        className,
      )}
    >
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          table: ({ children }) => (
            <div className="lg-card-dense not-prose my-2.5 w-full overflow-x-auto rounded-xl">
              <table className="m-0 w-full border-collapse text-left text-xs">{children}</table>
            </div>
          ),
          thead: ({ children }) => (
            <thead className="bg-[#00447C]/[0.045] text-[11px] font-semibold text-[var(--text)] dark:bg-white/[0.045]">
              {children}
            </thead>
          ),
          tbody: ({ children }) => <tbody className="divide-y divide-[var(--border)]">{children}</tbody>,
          tr: ({ children }) => (
            <tr className="transition-colors even:bg-[var(--surface-muted)]/20 hover:bg-[var(--accent-soft)]/30">
              {children}
            </tr>
          ),
          th: ({ children }) => (
            <th className="whitespace-nowrap border-b border-r border-[var(--border)] px-3 py-2 font-semibold text-[var(--text)] last:border-r-0">
              {children}
            </th>
          ),
          td: ({ children }) => (
            <td className="border-r border-[var(--border)] px-3 py-2 align-top text-[var(--text)] last:border-r-0">
              {children}
            </td>
          ),
          pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
          a: ({ href, children }) => (
            <a
              href={href}
              target="_blank"
              rel="noreferrer noopener"
              className="font-medium text-[var(--accent)] underline decoration-[var(--accent)]/40 underline-offset-2 hover:decoration-[var(--accent)]"
            >
              {children}
            </a>
          ),
          input: ({ type, checked, ...rest }) =>
            type === 'checkbox' ? (
              <input
                type="checkbox"
                checked={Boolean(checked)}
                readOnly
                className="mr-1.5 h-3.5 w-3.5 translate-y-[2px] rounded border-[var(--border-strong)] accent-[var(--accent)]"
                {...rest}
              />
            ) : (
              <input type={type} {...rest} />
            ),
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}
