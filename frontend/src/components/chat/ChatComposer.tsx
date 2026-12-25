import { useEffect, type RefObject } from 'react';
import { ArrowUp, Sparkles, Square, X } from 'lucide-react';
import { handleSpecularPointerMove } from '@/components/ui/LiquidGlass';
import { cn } from '@/lib/utils';

const DEFAULT_PLACEHOLDER =
  '直接描述排障、主机巡检、告警调优或 Nginx 需求，也可粘贴客诉原文/告警通知，系统会自动匹配专家处理…';

export interface ChatComposerProps {
  input: string;
  onChange: (val: string) => void;
  streaming: boolean;
  queue: string[];
  onRemoveQueueItem: (idx: number) => void;
  onClearQueue: () => void;
  onSend: () => void;
  onStop: () => void;
  composerRef: RefObject<HTMLTextAreaElement | null>;
  centered?: boolean;
}

export function ChatComposer({
  input,
  onChange,
  streaming,
  queue,
  onRemoveQueueItem,
  onClearQueue,
  onSend,
  onStop,
  composerRef,
  centered = false,
}: ChatComposerProps) {
  useEffect(() => {
    const el = composerRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const minH = centered ? 72 : 48;
    el.style.height = `${Math.min(180, Math.max(minH, el.scrollHeight))}px`;
  }, [input, centered, composerRef]);

  return (
    <div className="mx-auto w-full max-w-3xl space-y-2">
      {queue.length > 0 && (
        <div className="lg-pill lg-lens-refract lg-spring-pop flex flex-wrap items-center gap-1.5 rounded-2xl px-3.5 py-1.5 text-xs">
          <span className="text-[var(--text-subtle)]">待发送队列 ({queue.length})：</span>
          {queue.map((q, i) => (
            <span
              key={`${i}-${q}`}
              className="inline-flex items-center gap-1 rounded-full border border-slate-900/10 bg-slate-900/[0.045] px-2.5 py-0.5 text-[var(--text-muted)] dark:border-white/10 dark:bg-white/[0.06]"
            >
              <span className="max-w-44 truncate">{q}</span>
              <button type="button" aria-label="移除排队消息" onClick={() => onRemoveQueueItem(i)}>
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
          <button type="button" className="ml-auto text-[var(--danger)] hover:underline" onClick={onClearQueue}>
            清空
          </button>
        </div>
      )}

      <div
        onPointerMove={handleSpecularPointerMove}
        className={cn(
          'lg-overlay lg-lens-refract lg-prism lg-specular rounded-[24px] transition-all duration-200',
          'focus-within:ring-4 focus-within:ring-[var(--accent)]/14',
        )}
      >
        <textarea
          ref={composerRef}
          rows={centered ? 3 : 2}
          value={input}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              onSend();
            }
          }}
          placeholder={DEFAULT_PLACEHOLDER}
          className="block w-full resize-none bg-transparent px-4 pt-3.5 pb-2 text-sm leading-relaxed text-[var(--text)] placeholder:text-[var(--text-subtle)] focus:outline-none"
        />

        <div className="flex items-center justify-between gap-2 border-t border-[var(--border)]/60 px-3.5 py-2">
          <span className="inline-flex min-w-0 items-center gap-1.5 text-[11.5px] text-[var(--text-subtle)]">
            <Sparkles className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
            <span className="truncate">自动识别意图并匹配领域专家</span>
          </span>

          <div className="flex shrink-0 items-center gap-2">
            <span className="hidden whitespace-nowrap text-[11px] text-[var(--text-subtle)] sm:inline">
              {streaming ? 'Enter 排队' : 'Enter 发送 · Shift+Enter 换行'}
            </span>
            {streaming && (
              <button
                type="button"
                onClick={onStop}
                className="lg-press inline-flex h-8 items-center gap-1 rounded-full bg-[var(--danger)] px-3 text-xs font-medium text-white shadow-xs transition hover:opacity-90"
              >
                <Square className="h-3 w-3 fill-current" />停止
              </button>
            )}
            <button
              type="button"
              disabled={!input.trim()}
              onClick={onSend}
              className={cn(
                'lg-press inline-flex h-8 items-center gap-1 rounded-full px-3.5 text-xs font-medium transition-all',
                input.trim()
                  ? 'bg-[image:var(--brand-cta)] text-white shadow-[0_4px_12px_-3px_rgba(0,68,124,0.48),inset_0_1px_0_rgba(255,255,255,0.28)] dark:shadow-[0_4px_12px_-3px_rgba(0,68,124,0.5)] hover:brightness-110'
                  : 'cursor-not-allowed bg-slate-900/[0.055] text-[var(--text-subtle)] dark:bg-white/[0.06]',
              )}
            >
              <ArrowUp className="h-3.5 w-3.5" />
              <span>{streaming ? '排队' : '发送'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
