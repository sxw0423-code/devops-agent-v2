import { useEffect, useRef } from 'react';
import { Bot, Send, Sparkles, Square, Trash2, X } from 'lucide-react';
import type { ArtifactCardData } from '@/api/types';
import { CardRenderer } from '@/components/cards/CardRenderer';
import { ExecutionTrace } from '@/components/chat/ExecutionTrace';
import { useKnowledgeDrafts } from '@/components/chat/knowledgeDrafts';
import { MarkdownContent } from '@/components/chat/MarkdownContent';
import { Button, Textarea } from '@/components/ui/primitives';
import type { DrawerChatMsg } from '@/hooks/useDrawerChatStream';

export interface QuickPromptItem {
  label: string;
  prompt: string;
}

export function DomainAiDrawer({
  open = true,
  ariaLabel,
  title,
  subtitle,
  intro,
  quickPromptHeading,
  quickPrompts,
  showFooterPills = false,
  placeholder,
  asideClassName,
  iconToneClassName,
  cardSurfaceClassName = 'lg-card',
  messages,
  input,
  setInput,
  busy,
  onSend,
  onStop,
  onClear,
  onClose,
  filterCards,
  inputRef,
  scrollOnAnyMessage = false,
}: {
  open?: boolean;
  ariaLabel?: string;
  title: string;
  subtitle: string;
  intro: string;
  quickPromptHeading?: string;
  quickPrompts: QuickPromptItem[];
  showFooterPills?: boolean;
  placeholder: string;
  asideClassName: string;
  iconToneClassName: string;
  cardSurfaceClassName?: string;
  messages: DrawerChatMsg[];
  input: string;
  setInput: (v: string) => void;
  busy: boolean;
  onSend: (override?: string) => void;
  onStop: () => void;
  onClear?: () => void;
  onClose: () => void;
  filterCards?: (cards: ArtifactCardData[]) => ArtifactCardData[];
  inputRef?: React.RefObject<HTMLTextAreaElement | null>;
  scrollOnAnyMessage?: boolean;
}) {
  const timeline = useKnowledgeDrafts(messages);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (scrollOnAnyMessage || timeline.at(-1)?.knowledgeDrafts?.length) {
      el.scrollTop = el.scrollHeight;
    }
  }, [timeline, scrollOnAnyMessage]);

  return (
    <aside aria-label={ariaLabel} className={open ? asideClassName : 'hidden'}>
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border)]/60 px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-lg ${iconToneClassName}`}>
            <Sparkles className="h-3.5 w-3.5" />
          </span>
          <div className="min-w-0">
            <div className="text-xs font-semibold text-[var(--text)]">{title}</div>
            <div className="max-w-[240px] truncate font-mono text-[10.5px] text-[var(--text-subtle)]" title={subtitle}>
              {subtitle}
            </div>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {onClear && messages.length > 0 && (
            <Button variant="ghost" size="sm" className="h-7 px-2 text-[11px]" onClick={onClear}>
              <Trash2 className="h-3 w-3" />清空
            </Button>
          )}
          <Button variant="ghost" size="icon" aria-label="收起 AI 助手" onClick={onClose}>
            <X className="h-4 w-4" />
          </Button>
        </div>
      </div>

      <div ref={scrollRef} className="flex-1 space-y-3 overflow-y-auto p-3.5">
        {messages.length === 0 ? (
          <div className="space-y-2.5 pt-1">
            <div className="lg-well flex items-start gap-2 rounded-xl p-3 text-xs leading-relaxed text-[var(--text-muted)]">
              <Bot className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent)]" />
              <span>{intro}</span>
            </div>
            <div className="space-y-1.5">
              {quickPromptHeading && (
                <div className="px-0.5 text-[11px] font-medium text-[var(--text-subtle)]">{quickPromptHeading}</div>
              )}
              {quickPrompts.map((item) => (
                <button
                  key={item.label}
                  type="button"
                  onClick={() => onSend(item.prompt)}
                  className={`${cardSurfaceClassName} lg-press block w-full rounded-xl px-3 py-2 text-left text-xs text-[var(--text)] transition-colors hover:bg-[var(--accent-soft)]/40 cursor-pointer`}
                >
                  {item.prompt}
                </button>
              ))}
            </div>
          </div>
        ) : (
          timeline.map((m) => (
            <div key={m.id} className={m.role === 'user' ? 'flex justify-end' : 'space-y-2'}>
              {m.role === 'user' ? (
                <div className="max-w-[88%] rounded-2xl rounded-tr-sm bg-[image:var(--brand-cta)] px-3 py-2 text-xs leading-relaxed text-white shadow-xs">
                  {m.content}
                </div>
              ) : (
                <div className="space-y-1.5">
                  <ExecutionTrace thoughts={m.thoughts} tools={m.tools} planLabel={m.planLabel} activeTool={m.activeTool} streaming={m.streaming} />
                  {m.content && (
                    <div className={`${cardSurfaceClassName} rounded-xl px-3 py-2`}>
                      <MarkdownContent content={m.content} className="text-xs" />
                    </div>
                  )}
                  {(filterCards ? filterCards(m.cards) : m.cards).map((c, idx) => (
                    <CardRenderer key={idx} card={c} />
                  ))}
                  {m.knowledgeDrafts?.map((card) => (
                    <CardRenderer key={String(card.payload.source_ref || m.id)} card={card} />
                  ))}
                </div>
              )}
            </div>
          ))
        )}
      </div>

      <div className="shrink-0 space-y-2 border-t border-[var(--border)]/50 p-3">
        {showFooterPills && messages.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {quickPrompts.slice(0, 2).map((item) => (
              <button
                key={item.label}
                type="button"
                disabled={busy}
                onClick={() => onSend(item.prompt)}
                className="lg-pill lg-press max-w-[175px] truncate rounded-full px-2.5 py-0.5 text-[10.5px] text-[var(--text-muted)] transition hover:text-[var(--text)] cursor-pointer"
                title={item.prompt}
              >
                {item.label}
              </button>
            ))}
          </div>
        )}
        <div className="flex items-end gap-2">
          <Textarea
            ref={inputRef}
            rows={2}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                onSend();
              }
            }}
            placeholder={placeholder}
            className="text-xs"
          />
          {busy ? (
            <Button variant="danger" size="icon" aria-label="停止" onClick={onStop}>
              <Square className="h-3.5 w-3.5" />
            </Button>
          ) : (
            <Button size="icon" aria-label="发送" disabled={!input.trim()} onClick={() => onSend()}>
              <Send className="h-3.5 w-3.5" />
            </Button>
          )}
        </div>
      </div>
    </aside>
  );
}
