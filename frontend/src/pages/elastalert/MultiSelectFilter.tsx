import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Search, X } from 'lucide-react';
import { handleSpecularPointerMove } from '@/components/ui/LiquidGlass';
import { cn } from '@/lib/utils';

export interface MultiSelectOption {
  value: string;
  label: string;
  count?: number;
}

interface Props {
  ariaLabel: string;
  placeholder: string;
  options: MultiSelectOption[];
  selected: string[];
  onChange: (next: string[]) => void;
  className?: string;
  searchable?: boolean;
}

export function MultiSelectFilter({
  ariaLabel,
  placeholder,
  options,
  selected,
  onChange,
  className,
  searchable,
}: Props) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listId = useId();

  useLayoutEffect(() => {
    const trigger = triggerRef.current;
    const list = listRef.current;
    if (!open || !trigger || !list) return;
    const place = () => {
      const rect = trigger.getBoundingClientRect();
      const above = rect.top - 14;
      const below = window.innerHeight - rect.bottom - 14;
      const up = below < 320 && above > below;
      list.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - list.offsetWidth - 8))}px`;
      list.style.top = up ? 'auto' : `${rect.bottom + 6}px`;
      list.style.bottom = up ? `${window.innerHeight - rect.top + 6}px` : 'auto';
      list.style.maxHeight = `${Math.max(0, up ? above : below)}px`;
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) {
      setQuery('');
      return;
    }
    const handleMouseDown = (e: MouseEvent) => {
      if (!triggerRef.current?.contains(e.target as Node) && !listRef.current?.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  const mergedOptions = useMemo(() => {
    const known = new Set(options.map((o) => o.value));
    const extras: MultiSelectOption[] = selected
      .filter((v) => !known.has(v))
      .map((v) => ({ value: v, label: v, count: 0 }));
    return [...extras, ...options];
  }, [options, selected]);

  const visibleOptions = useMemo(() => {
    const kw = query.trim().toLowerCase();
    if (!kw) return mergedOptions;
    return mergedOptions.filter(
      (o) => o.label.toLowerCase().includes(kw) || o.value.toLowerCase().includes(kw),
    );
  }, [mergedOptions, query]);

  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const labelMap = useMemo(() => new Map(mergedOptions.map((o) => [o.value, o.label])), [mergedOptions]);

  const toggleValue = (val: string) => {
    if (selectedSet.has(val)) {
      onChange(selected.filter((v) => v !== val));
    } else {
      onChange([...selected, val]);
    }
  };

  const selectedLabels = selected.map((v) => labelMap.get(v) || v);
  const triggerLabel =
    selected.length === 0
      ? placeholder
      : selected.length === 1
        ? selectedLabels[0]
        : `${selectedLabels[0]} +${selected.length - 1}`;
  const showSearch = searchable ?? mergedOptions.length > 6;

  return (
    <div className={className}>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        title={selected.length > 0 ? selectedLabels.join('、') : placeholder}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(event) => {
          if (open && event.key === 'ArrowDown') {
            event.preventDefault();
            listRef.current?.querySelector<HTMLElement>('input, [role="option"]')?.focus();
          }
        }}
        data-state={open ? 'open' : undefined}
        className={cn(
          'lg-well inline-flex h-8 w-full cursor-pointer items-center justify-between gap-1.5 rounded-xl px-2.5 text-xs transition-all focus:outline-none',
          selected.length > 0
            ? 'ring-1 ring-[var(--brand-blue)]/45 bg-[var(--brand-blue-soft)]/35 font-medium text-[var(--text)]'
            : 'text-[var(--text)]',
        )}
      >
        <span className="truncate whitespace-nowrap text-left">{triggerLabel}</span>
        <ChevronDown className={cn('h-3.5 w-3.5 shrink-0 text-[var(--text-subtle)] transition-transform', open && 'rotate-180')} />
      </button>

      {open && createPortal(
        <div
          id={listId}
          ref={listRef}
          role="listbox"
          aria-label={ariaLabel}
          aria-multiselectable="true"
          onPointerMove={handleSpecularPointerMove}
          // The glass effects set position: relative. Keep this layer out of the filter row.
          style={{ position: 'fixed' }}
          className="lg-overlay lg-lens-refract lg-prism lg-specular lg-spring-pop z-[70] flex w-60 max-w-[calc(100vw-16px)] flex-col rounded-2xl p-1.5 text-[var(--text)]"
        >
          {showSearch && (
            <div className="relative mb-1.5">
              <Search className="pointer-events-none absolute left-2 top-2 h-3.5 w-3.5 text-[var(--text-subtle)]" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="筛选候选项..."
                className="lg-well h-7 w-full rounded-lg pl-7 pr-2 text-xs text-[var(--text)] placeholder:text-[var(--text-subtle)] focus:outline-none"
              />
            </div>
          )}

          {selected.length > 0 && (
            <div className="mb-1 flex items-center justify-between border-b border-[var(--border)]/65 px-2 pb-1 text-[11px] text-[var(--text-muted)]">
              <span>已选 {selected.length} 项</span>
              <button
                type="button"
                onClick={() => onChange([])}
                className="inline-flex cursor-pointer items-center gap-0.5 text-[var(--brand-blue)] hover:underline"
              >
                <X className="h-3 w-3" />清空
              </button>
            </div>
          )}

          <div className="min-h-0 max-h-60 space-y-0.5 overflow-y-auto">
            {visibleOptions.length === 0 ? (
              <div className="px-2 py-3 text-center text-[11px] text-[var(--text-subtle)]">无匹配项</div>
            ) : (
              visibleOptions.map((opt) => {
                const checked = selectedSet.has(opt.value);
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="option"
                    aria-selected={checked}
                    onClick={() => toggleValue(opt.value)}
                    className={cn(
                      'flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors',
                      checked
                        ? 'bg-[var(--accent-soft)]/70 font-medium text-[var(--accent)]'
                        : 'text-[var(--text)] hover:bg-slate-900/[0.055] dark:hover:bg-white/[0.08]',
                    )}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <span
                        className={cn(
                          'flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border',
                          checked
                            ? 'border-[var(--accent)] bg-[var(--accent)] text-white'
                            : 'border-[var(--border-strong)] bg-white/50 dark:bg-white/[0.06]',
                        )}
                      >
                        {checked && <Check className="h-2.5 w-2.5" />}
                      </span>
                      <span className="truncate">{opt.label}</span>
                    </span>
                    {opt.count !== undefined && (
                      <span className="shrink-0 font-mono text-[10.5px] text-[var(--text-subtle)]">{opt.count}</span>
                    )}
                  </button>
                );
              })
            )}
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
