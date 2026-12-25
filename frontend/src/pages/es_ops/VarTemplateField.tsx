import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Braces } from 'lucide-react';
import { handleSpecularPointerMove } from '@/components/ui/LiquidGlass';
import { cn } from '@/lib/utils';
import type { UpstreamVarOption } from './upstreamVars';

interface TriggerState {
  startIdx: number; // index of opening `{{`
  endIdx: number;   // cursor position
  query: string;    // text typed after `{{`
}

function detectTrigger(text: string, cursor: number): TriggerState | null {
  const before = text.slice(0, cursor);
  const m = before.match(/\{\{([^}\n]*)$/);
  if (!m) return null;
  return { startIdx: cursor - m[0].length, endIdx: cursor, query: m[1].trim() };
}

function useVarAutocomplete(
  value: string,
  onChange: (next: string) => void,
  options: UpstreamVarOption[],
  elRef: React.RefObject<HTMLInputElement | HTMLTextAreaElement | null>,
) {
  const [trigger, setTrigger] = useState<TriggerState | null>(null);
  const [activeIdx, setActiveIdx] = useState(0);

  const filtered = useMemo(() => {
    if (!trigger) return [];
    const q = trigger.query.toLowerCase();
    if (!q) return options;
    return options.filter(
      (o) =>
        o.expr.toLowerCase().includes(q) ||
        o.group.toLowerCase().includes(q) ||
        o.desc.toLowerCase().includes(q),
    );
  }, [trigger, options]);

  useEffect(() => {
    setActiveIdx(0);
  }, [trigger?.query, filtered.length]);

  const syncFromEl = (nextVal?: string) => {
    const el = elRef.current;
    if (!el) return;
    const text = nextVal !== undefined ? nextVal : el.value;
    const pos = el.selectionStart ?? text.length;
    setTrigger(detectTrigger(text, pos));
  };

  const applyOption = (opt: UpstreamVarOption) => {
    const el = elRef.current;
    if (!trigger) return;
    // Also consume immediately following `}}` if user already typed closing braces
    let end = trigger.endIdx;
    if (value.slice(end, end + 2) === '}}') end += 2;
    const next = value.slice(0, trigger.startIdx) + opt.insertText + value.slice(end);
    const nextCursor = trigger.startIdx + opt.insertText.length;
    onChange(next);
    setTrigger(null);
    requestAnimationFrame(() => {
      if (el) {
        el.focus();
        el.setSelectionRange(nextCursor, nextCursor);
      }
    });
  };

  const insertManualTrigger = () => {
    const el = elRef.current;
    const pos = el?.selectionStart ?? value.length;
    const next = value.slice(0, pos) + '{{' + value.slice(pos);
    onChange(next);
    const nextPos = pos + 2;
    setTrigger({ startIdx: pos, endIdx: nextPos, query: '' });
    requestAnimationFrame(() => {
      if (el) {
        el.focus();
        el.setSelectionRange(nextPos, nextPos);
      }
    });
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!trigger) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      setTrigger(null);
      return;
    }
    if (filtered.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIdx((i) => (i + 1) % filtered.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIdx((i) => (i - 1 + filtered.length) % filtered.length);
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      applyOption(filtered[activeIdx] || filtered[0]);
    }
  };

  return { trigger, setTrigger, filtered, activeIdx, setActiveIdx, syncFromEl, applyOption, onKeyDown, insertManualTrigger };
}

function VarPopup({
  open,
  anchorRef,
  items,
  activeIdx,
  onHover,
  onPick,
}: {
  open: boolean;
  anchorRef: React.RefObject<HTMLInputElement | HTMLTextAreaElement | null>;
  items: UpstreamVarOption[];
  activeIdx: number;
  onHover: (i: number) => void;
  onPick: (opt: UpstreamVarOption) => void;
}) {
  if (!open) return null;
  const groups: Array<{ title: string; entries: Array<{ opt: UpstreamVarOption; flatIdx: number }> }> = [];
  const gMap = new Map<string, Array<{ opt: UpstreamVarOption; flatIdx: number }>>();
  items.forEach((opt, flatIdx) => {
    let arr = gMap.get(opt.group);
    if (!arr) {
      arr = [];
      gMap.set(opt.group, arr);
      groups.push({ title: opt.group, entries: arr });
    }
    arr.push({ opt, flatIdx });
  });

  const rect = anchorRef.current?.getBoundingClientRect();
  const hasRect = Boolean(rect && (rect.width > 0 || rect.height > 0));
  const flipUp = hasRect && rect ? (window.innerHeight - rect.bottom < 260 && rect.top > 240) : false;
  const style: React.CSSProperties | undefined = hasRect && rect
    ? {
        position: 'fixed',
        left: Math.min(rect.left, Math.max(8, window.innerWidth - Math.max(rect.width, 300) - 8)),
        width: Math.max(rect.width, 300),
        zIndex: 9999,
        ...(flipUp ? { bottom: window.innerHeight - rect.top + 6 } : { top: rect.bottom + 6 }),
      }
    : undefined;

  const popupEl = (
    <div
      role="listbox"
      aria-label="上游可用变量补全"
      style={style}
      onPointerMove={handleSpecularPointerMove}
      className={cn(
        'lg-overlay lg-lens-refract lg-prism lg-specular flex flex-col overflow-hidden rounded-2xl',
        !hasRect && 'absolute left-0 right-0 top-full z-[9999] mt-1',
      )}
    >
      <div className="max-h-52 overflow-y-auto p-1.5">
        {items.length === 0 ? (
          <div className="px-2.5 py-3 text-center text-xs text-[var(--text-subtle)]">无匹配的上游变量</div>
        ) : (
          groups.map((grp) => (
            <div key={grp.title} className="mb-1 last:mb-0">
              <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-[var(--text-subtle)]">
                {grp.title}
              </div>
              {grp.entries.map(({ opt, flatIdx }) => (
                <button
                  key={opt.expr}
                  type="button"
                  role="option"
                  aria-selected={flatIdx === activeIdx}
                  onMouseDown={(e) => { e.preventDefault(); onPick(opt); }}
                  onMouseEnter={() => onHover(flatIdx)}
                  className={cn(
                    'flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors',
                    flatIdx === activeIdx
                      ? 'bg-[var(--brand-teal-soft)] text-[var(--brand-teal)]'
                      : 'text-[var(--text)] hover:bg-slate-900/[0.055] dark:hover:bg-white/[0.08]',
                  )}
                >
                  <span className="truncate font-mono font-medium">{`{{ ${opt.expr} }}`}</span>
                  <span className="shrink-0 text-[10.5px] text-[var(--text-subtle)]">{opt.desc}</span>
                </button>
              ))}
            </div>
          ))
        )}
      </div>
      <div className="shrink-0 border-t border-[var(--border)]/50 bg-white/30 px-2.5 py-1.5 text-[10px] text-[var(--text-muted)] dark:bg-white/[0.04]">
        ↑↓ 选择 · Enter/Tab 插入 · 支持管道 <code className="font-mono">| sm3</code> / <code className="font-mono">| base64_decode</code> / <code className="font-mono">| first</code>
      </div>
    </div>
  );

  return hasRect && typeof document !== 'undefined' ? createPortal(popupEl, document.body) : popupEl;
}

export function VarInput({
  value, onChange, variables, className, placeholder,
}: {
  value: string; onChange: (next: string) => void; variables: UpstreamVarOption[]; className?: string; placeholder?: string;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const ac = useVarAutocomplete(value, onChange, variables, ref);
  return (
    <div className="relative w-full">
      <input
        ref={ref}
        value={value}
        placeholder={placeholder}
        onChange={(e) => { onChange(e.target.value); ac.syncFromEl(e.target.value); }}
        onClick={() => ac.syncFromEl()}
        onKeyUp={(e) => { if (!['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(e.key)) ac.syncFromEl(); }}
        onKeyDown={ac.onKeyDown}
        onBlur={() => setTimeout(() => ac.setTrigger(null), 120)}
        className={cn(
          'lg-well h-9 w-full rounded-lg px-3 text-sm text-[var(--text)] placeholder:text-[var(--text-subtle)] focus:border-[var(--accent)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)]/20',
          className,
        )}
      />
      <VarPopup open={Boolean(ac.trigger)} anchorRef={ref} items={ac.filtered} activeIdx={ac.activeIdx} onHover={ac.setActiveIdx} onPick={ac.applyOption} />
    </div>
  );
}

export function VarTextarea({
  value, onChange, variables, className, placeholder, rows = 5,
}: {
  value: string; onChange: (next: string) => void; variables: UpstreamVarOption[]; className?: string; placeholder?: string; rows?: number;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const ac = useVarAutocomplete(value, onChange, variables, ref);
  return (
    <div className="relative w-full">
      <textarea
        ref={ref}
        rows={rows}
        value={value}
        placeholder={placeholder}
        onChange={(e) => { onChange(e.target.value); ac.syncFromEl(e.target.value); }}
        onClick={() => ac.syncFromEl()}
        onKeyUp={(e) => { if (!['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(e.key)) ac.syncFromEl(); }}
        onKeyDown={ac.onKeyDown}
        onBlur={() => setTimeout(() => ac.setTrigger(null), 120)}
        className={cn(
          'lg-well w-full rounded-lg px-3 py-2 pr-9 text-sm text-[var(--text)] placeholder:text-[var(--text-subtle)] focus:border-[var(--accent)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)]/20',
          className,
        )}
      />
      <button
        type="button"
        title="插入上游变量 ({{)"
        onMouseDown={(e) => { e.preventDefault(); ac.insertManualTrigger(); }}
        className="lg-pill lg-press absolute right-2 top-2 inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] hover:border-[var(--brand-teal)] hover:text-[var(--brand-teal)]"
      >
        <Braces className="h-3.5 w-3.5" />
      </button>
      <VarPopup open={Boolean(ac.trigger)} anchorRef={ref} items={ac.filtered} activeIdx={ac.activeIdx} onHover={ac.setActiveIdx} onPick={ac.applyOption} />
    </div>
  );
}
