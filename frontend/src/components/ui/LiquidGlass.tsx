import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { cn } from '@/lib/utils';

/**
 * Lightweight pointer-tracking specular sheen handler.
 * Mutates CSS custom properties directly on the DOM node (zero React re-renders).
 */
export function handleSpecularPointerMove(e: React.PointerEvent<HTMLElement>) {
  const el = e.currentTarget;
  const rect = el.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const x = e.clientX - rect.left;
  const y = e.clientY - rect.top;
  el.style.setProperty('--mx', `${Math.round(x)}px`);
  el.style.setProperty('--my', `${Math.round(y)}px`);
}

/**
 * Detects whether a scroll container has scrolled past `threshold` px (default 8px)
 * so sticky/floating glass headers can thicken into `.lg-header-scrolled`.
 */
export function useScrolledHeader(threshold = 8) {
  const [scrolled, setScrolled] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const onScroll = useCallback(
    (e: React.UIEvent<HTMLElement>) => {
      const next = e.currentTarget.scrollTop > threshold;
      setScrolled((prev) => (prev === next ? prev : next));
    },
    [threshold],
  );

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const handle = () => {
      const next = el.scrollTop > threshold;
      setScrolled((prev) => (prev === next ? prev : next));
    };
    handle();
    el.addEventListener('scroll', handle, { passive: true });
    return () => el.removeEventListener('scroll', handle);
  }, [threshold]);

  return { scrolled, onScroll, containerRef };
}

export interface SegmentedOption<T extends string> {
  id: T;
  label: React.ReactNode;
  ariaLabel?: string;
  title?: string;
  disabled?: boolean;
}

export function SlidingSegmented<T extends string>({
  value,
  options,
  onChange,
  disabled = false,
  size = 'sm',
  fullWidth = false,
  variant = 'segmented',
  className,
}: {
  /** With null, highlight the first action without announcing a toggle state. */
  value: T | null;
  options: ReadonlyArray<SegmentedOption<T>>;
  onChange: (next: T) => void;
  disabled?: boolean;
  size?: 'xs' | 'sm';
  fullWidth?: boolean;
  variant?: 'segmented' | 'underline';
  className?: string;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const btnRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [indicator, setIndicator] = useState<{ left: number; width: number; ready: boolean }>({
    left: 0,
    width: 0,
    ready: false,
  });

  const highlighted = value ?? options[0]?.id;
  const measure = useCallback(() => {
    const activeBtn = btnRefs.current[highlighted];
    if (!activeBtn) return;
    const width = activeBtn.offsetWidth;
    if (width > 0) {
      setIndicator(
        variant === 'underline'
          ? { left: activeBtn.offsetLeft + 10, width: Math.max(20, width - 20), ready: true }
          : { left: activeBtn.offsetLeft, width, ready: true },
      );
    }
  }, [highlighted, variant]);

  useLayoutEffect(() => {
    measure();
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => measure());
    ro.observe(el);
    return () => ro.disconnect();
  }, [measure, options.length]);

  const activePillClass =
    'bg-[image:var(--brand-cta)] shadow-[0_3px_10px_-2px_rgba(0,68,124,0.40)] dark:shadow-[0_3px_10px_-2px_rgba(0,0,0,0.48)]';

  return (
    <div
      ref={containerRef}
      className={cn(
        variant === 'underline'
          ? 'relative flex min-w-0 items-center gap-1 overflow-x-auto overflow-y-hidden border-b border-[var(--border)] pb-0.5 select-none [scrollbar-width:none] [&::-webkit-scrollbar]:hidden'
          : 'relative inline-flex shrink-0 items-center rounded-xl border border-slate-900/[0.085] bg-slate-900/[0.055] p-0.5 shadow-[inset_0_1px_2px_rgba(15,28,46,0.06)] select-none dark:border-white/[0.12] dark:bg-white/[0.055] dark:shadow-[inset_0_1px_2px_rgba(0,0,0,0.35)]',
        fullWidth && (variant === 'underline' ? 'w-full' : 'flex w-full'),
        variant === 'segmented' && (size === 'xs' ? 'text-[10.5px]' : 'text-xs'),
        className,
      )}
    >
      {indicator.ready && (
        <span
          aria-hidden="true"
          style={{
            transform: `translateX(${indicator.left}px)`,
            width: `${indicator.width}px`,
            transition: 'transform 260ms cubic-bezier(0.22, 1.15, 0.36, 1), width 260ms cubic-bezier(0.22, 1.15, 0.36, 1)',
          }}
          className={cn(
            'pointer-events-none absolute left-0',
            variant === 'underline'
              ? 'bottom-0 h-[2.5px] rounded-full bg-[linear-gradient(90deg,var(--brand-blue),var(--brand-teal))] shadow-[0_0_8px_rgba(0,123,132,0.38)]'
              : cn('bottom-0.5 top-0.5 rounded-[10px]', activePillClass),
          )}
        />
      )}
      {options.map((opt) => {
        const active = opt.id === highlighted;
        const isDisabled = disabled || opt.disabled;
        return (
          <button
            key={opt.id}
            ref={(node) => {
              btnRefs.current[opt.id] = node;
            }}
            type="button"
            disabled={isDisabled}
            title={opt.title}
            aria-label={opt.ariaLabel}
            aria-pressed={value === null ? undefined : active}
            onClick={() => onChange(opt.id)}
            className={cn(
              'relative z-10 inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap font-medium transition-colors duration-200 cursor-pointer disabled:cursor-not-allowed disabled:opacity-50',
              fullWidth && 'flex-1 justify-center',
              variant === 'underline'
                ? 'rounded-lg px-3.5 py-2 text-xs'
                : cn('rounded-[10px]', size === 'xs' ? 'px-2.5 py-0.5' : 'px-2.5 py-1.5'),
              active
                ? variant === 'underline'
                  ? 'font-semibold text-[var(--accent)]'
                  : cn('text-white font-semibold', !indicator.ready && activePillClass)
                : variant === 'underline'
                  ? 'text-[var(--text-muted)] hover:bg-slate-900/[0.045] hover:text-[var(--text)] dark:hover:bg-white/[0.05]'
                  : 'text-[var(--text-muted)] hover:text-[var(--text)]',
            )}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}
