import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown } from 'lucide-react';
import type { PermissionGroup } from '@/api/types';
import { handleSpecularPointerMove } from '@/components/ui/LiquidGlass';
import { Badge } from '@/components/ui/primitives';
import { cn } from '@/lib/utils';

interface Props {
  value: string[];
  groups: PermissionGroup[];
  allLabel?: string;
  disabled?: boolean;
  align?: 'left' | 'right';
  className?: string;
  /** Called immediately on every toggle (useful for controlled forms) */
  onChange?: (next: string[]) => void;
  /** Called automatically when clicking outside to close if value changed */
  onCommit?: (next: string[]) => void;
}

function sameList(a: string[], b: string[]) {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((v, idx) => v === sb[idx]);
}

export function PermissionsMultiSelect({
  value,
  groups,
  allLabel = '全部权限（含系统设置与全局管理）',
  disabled = false,
  align = 'right',
  className,
  onChange,
  onCommit,
}: Props) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<string[]>(value);
  const [popoverPos, setPopoverPos] = useState<{ top: number; left: number; maxHeight: number } | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  const updatePopoverPosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const popoverWidth = 320;
    const margin = 8;
    const gap = 6;
    const vh = window.innerHeight || 800;
    const vw = window.innerWidth || 1280;
    const spaceBelow = vh - rect.bottom - margin - gap;
    const spaceAbove = rect.top - margin - gap;
    const estimatedHeight = popoverRef.current?.offsetHeight || 360;
    const openUpward = spaceBelow < Math.min(estimatedHeight, 260) && spaceAbove > spaceBelow;

    let left = align === 'right' ? rect.right - popoverWidth : rect.left;
    left = Math.max(margin, Math.min(left, vw - popoverWidth - margin));

    if (openUpward) {
      const avail = Math.max(160, Math.min(420, spaceAbove));
      const actualH = Math.min(estimatedHeight, avail);
      const top = Math.max(margin, rect.top - gap - actualH);
      setPopoverPos({ top, left, maxHeight: avail });
    } else {
      const avail = Math.max(160, Math.min(420, spaceBelow));
      const top = Math.min(rect.bottom + gap, vh - margin - Math.min(estimatedHeight, avail));
      setPopoverPos({ top: Math.max(margin, top), left, maxHeight: avail });
    }
  }, [align]);

  useLayoutEffect(() => {
    if (!open) {
      setPopoverPos(null);
      return;
    }
    updatePopoverPosition();
    const raf = window.requestAnimationFrame(updatePopoverPosition);
    return () => window.cancelAnimationFrame(raf);
  }, [open, updatePopoverPosition, groups.length]);

  useEffect(() => {
    if (!open) return;
    const onDocDown = (ev: MouseEvent) => {
      const target = ev.target as Node;
      const inRoot = rootRef.current?.contains(target);
      const inPopover = popoverRef.current?.contains(target);
      if (!inRoot && !inPopover) {
        setOpen(false);
        if (onCommit && !sameList(draft, value)) onCommit(draft);
      }
    };
    document.addEventListener('mousedown', onDocDown);
    window.addEventListener('resize', updatePopoverPosition);
    window.addEventListener('scroll', updatePopoverPosition, true);
    return () => {
      document.removeEventListener('mousedown', onDocDown);
      window.removeEventListener('resize', updatePopoverPosition);
      window.removeEventListener('scroll', updatePopoverPosition, true);
    };
  }, [open, draft, value, onCommit, updatePopoverPosition]);

  const active = open ? draft : value;
  const isAll = active.includes('*');

  const toggle = (code: string) => {
    let next: string[];
    if (code === '*') {
      next = isAll ? [] : ['*'];
    } else {
      const base = active.filter((c) => c !== '*');
      next = base.includes(code) ? base.filter((c) => c !== code) : [...base, code];
    }
    setDraft(next);
    onChange?.(next);
  };

  const handleTrigger = () => {
    if (disabled) return;
    if (open) {
      setOpen(false);
      if (onCommit && !sameList(draft, value)) onCommit(draft);
    } else {
      setDraft(value);
      setOpen(true);
    }
  };

  return (
    <div ref={rootRef} className={cn('relative', className)}>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        data-disabled={disabled ? 'true' : undefined}
        onClick={handleTrigger}
        className="lg-well flex h-8 min-w-[270px] w-full items-center justify-between gap-2 rounded-xl px-2.5 text-left text-xs text-[var(--text)] transition-all focus:outline-none disabled:opacity-50 cursor-pointer"
      >
        <span className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
          {isAll ? (
            <Badge tone="accent">全部权限（*）</Badge>
          ) : active.length === 0 ? (
            <span className="text-[var(--text-subtle)]">未分配场景权限</span>
          ) : (
            <>
              {active.slice(0, 3).map((code) => (
                <span key={code} className="truncate rounded border border-slate-900/10 bg-slate-900/[0.05] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-muted)] dark:border-white/12 dark:bg-white/[0.08]">
                  {code}
                </span>
              ))}
              {active.length > 3 && <span className="shrink-0 text-[11px] text-[var(--text-subtle)]">+{active.length - 3}</span>}
            </>
          )}
        </span>
        <ChevronDown className={cn('h-3.5 w-3.5 shrink-0 text-[var(--text-subtle)] transition-transform', open && 'rotate-180')} />
      </button>

      {open && typeof document !== 'undefined' && createPortal(
        <div
          ref={popoverRef}
          onPointerMove={handleSpecularPointerMove}
          style={{
            // Portal coordinates are viewport-relative. Glass effects otherwise set position: relative.
            position: 'fixed',
            top: popoverPos?.top ?? -9999,
            left: popoverPos?.left ?? -9999,
            maxHeight: popoverPos?.maxHeight,
          }}
          className="lg-overlay lg-lens-refract lg-prism lg-specular lg-spring-pop z-[120] flex w-80 max-w-[calc(100vw-16px)] flex-col rounded-2xl p-3 space-y-2.5"
        >
          <label className="flex shrink-0 items-center gap-2 rounded-lg border border-[var(--accent)]/25 bg-[var(--accent-soft)]/50 px-2.5 py-1.5 text-xs font-medium text-[var(--text)] cursor-pointer">
            <input type="checkbox" checked={isAll} onChange={() => toggle('*')} className="accent-[var(--accent)]" />
            <span><code className="font-mono text-[11px]">*</code> · {allLabel}</span>
          </label>
          <div className={cn('min-h-0 flex-1 max-h-72 overflow-y-auto space-y-2.5 pr-0.5', isAll && 'opacity-45 pointer-events-none')}>
            {groups.map((g) => (
              <div key={g.domain}>
                <div className="mb-1 px-1 text-[11px] font-semibold text-[var(--text-subtle)]">{g.label}</div>
                <div className="space-y-0.5">
                  {g.items.map((it) => (
                    <label key={it.code} className="flex items-center gap-2 rounded-lg px-2 py-1 text-xs text-[var(--text)] hover:bg-white/48 dark:hover:bg-white/[0.08] cursor-pointer">
                      <input type="checkbox" checked={isAll || active.includes(it.code)} onChange={() => toggle(it.code)} className="accent-[var(--accent)]" />
                      <span className="truncate"><code className="font-mono text-[11px] text-[var(--text-muted)]">{it.code}</code> · {it.label}</span>
                    </label>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
