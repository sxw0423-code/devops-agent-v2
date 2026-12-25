import React, { useEffect, useState } from 'react';
import { AlertCircle, ChevronDown, Loader2, RotateCcw, Save } from 'lucide-react';
import { Button } from '@/components/ui/primitives';
import { cn } from '@/lib/utils';
import { handleSpecularPointerMove } from '@/components/ui/LiquidGlass';

export function FormField({
  label,
  htmlFor,
  fieldId,
  labelExtra,
  hint,
  error,
  required,
  shakeKey = 0,
  className,
  children,
}: {
  label: string;
  htmlFor?: string;
  fieldId?: string;
  labelExtra?: React.ReactNode;
  hint?: string;
  error?: string;
  required?: boolean;
  shakeKey?: number;
  className?: string;
  children: React.ReactNode;
}) {
  const [shaking, setShaking] = useState(false);

  useEffect(() => {
    if (!shakeKey || !error) return;
    setShaking(false);
    const raf = window.requestAnimationFrame(() => setShaking(true));
    const timer = window.setTimeout(() => setShaking(false), 420);
    return () => {
      window.cancelAnimationFrame(raf);
      window.clearTimeout(timer);
    };
  }, [shakeKey, error]);

  return (
    <div
      data-field-id={fieldId}
      className={cn('space-y-1.5', shaking && 'lg-shake', className)}
    >
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={htmlFor} className="block text-xs font-medium text-[var(--text)]">
          {label}
          {required && <span className="ml-0.5 text-[var(--danger)]">*</span>}
        </label>
        {labelExtra && <div className="shrink-0">{labelExtra}</div>}
      </div>
      {children}
      {error ? (
        <p role="alert" className="flex items-center gap-1 text-xs font-medium text-[var(--danger)]">
          <AlertCircle className="h-3.5 w-3.5 shrink-0" />
          <span>{error}</span>
        </p>
      ) : hint ? (
        <p className="text-[11.5px] leading-relaxed text-[var(--text-subtle)]">{hint}</p>
      ) : null}
    </div>
  );
}

export function FormSection({
  title,
  description,
  icon,
  badge,
  action,
  collapsible = false,
  defaultOpen = true,
  open: controlledOpen,
  onOpenChange,
  collapsedSummary,
  className,
  children,
}: {
  title: string;
  description?: string;
  icon?: React.ReactNode;
  badge?: React.ReactNode;
  action?: React.ReactNode;
  collapsible?: boolean;
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (next: boolean) => void;
  collapsedSummary?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const isOpen = controlledOpen !== undefined ? controlledOpen : uncontrolledOpen;

  const toggleOpen = () => {
    if (!collapsible) return;
    const next = !isOpen;
    if (controlledOpen === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };

  return (
    <section
      onPointerMove={handleSpecularPointerMove}
      className={cn(
        'lg-card lg-form-section lg-prism lg-specular rounded-2xl',
        className,
      )}
    >
      <div
        onClick={collapsible ? toggleOpen : undefined}
        role={collapsible ? 'button' : undefined}
        tabIndex={collapsible ? 0 : undefined}
        aria-expanded={collapsible ? isOpen : undefined}
        onKeyDown={
          collapsible
            ? (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  toggleOpen();
                }
              }
            : undefined
        }
        className={cn(
          'flex items-center justify-between gap-3 px-4 py-3',
          isOpen && 'border-b border-slate-900/10 dark:border-white/10',
          collapsible && 'cursor-pointer select-none transition-colors hover:bg-white/36 dark:hover:bg-white/[0.055] rounded-t-2xl',
          collapsible && !isOpen && 'rounded-b-2xl',
        )}
      >
        <div className="flex min-w-0 items-center gap-2.5">
          {icon && (
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-xl border border-[var(--accent)]/15 bg-[var(--accent-soft)]/70 text-[var(--accent)] shadow-[inset_0_1px_0_rgba(255,255,255,0.85)] backdrop-blur-md dark:border-sky-400/20 dark:bg-sky-400/15 dark:text-sky-300 dark:shadow-[inset_0_1px_0_rgba(186,224,255,0.14)]">
              {icon}
            </span>
          )}
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-xs font-semibold tracking-tight text-[var(--text)]">{title}</h3>
              {badge}
              {!isOpen && collapsedSummary && (
                <span className="text-[11px] text-[var(--text-subtle)]">{collapsedSummary}</span>
              )}
            </div>
            {description && (
              <p className="mt-0.5 text-[11px] text-[var(--text-subtle)]">{description}</p>
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2" onClick={(e) => e.stopPropagation()}>
          {action}
          {collapsible && (
            <button
              type="button"
              aria-label={isOpen ? `折叠 ${title}` : `展开 ${title}`}
              onClick={toggleOpen}
              className="lg-press inline-flex h-6 w-6 items-center justify-center rounded-lg text-[var(--text-subtle)] transition hover:bg-white/45 hover:text-[var(--text)] dark:hover:bg-white/[0.08] cursor-pointer"
            >
              <ChevronDown
                className={cn(
                  'h-4 w-4 transition-transform duration-200',
                  isOpen ? 'rotate-180' : 'rotate-0',
                )}
              />
            </button>
          )}
        </div>
      </div>
      {isOpen && <div className="space-y-4 p-4">{children}</div>}
    </section>
  );
}

export function SettingRow({
  title,
  description,
  badge,
  control,
  className,
}: {
  title: React.ReactNode;
  description?: string;
  badge?: React.ReactNode;
  control: React.ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        'flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-900/10 bg-slate-900/[0.03] px-3.5 py-2.5 transition hover:bg-slate-900/[0.055] dark:border-white/10 dark:bg-white/[0.03] dark:hover:bg-white/[0.06]',
        className,
      )}
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2 text-xs font-medium text-[var(--text)]">
          <span>{title}</span>
          {badge}
        </div>
        {description && (
          <p className="mt-0.5 text-[11px] text-[var(--text-subtle)]">{description}</p>
        )}
      </div>
      <div className="shrink-0">{control}</div>
    </div>
  );
}

export function FloatingSaveBar({
  dirtyCount,
  summary,
  saving = false,
  shakeNonce = 0,
  onDiscard,
  onSave,
  saveLabel = '保存更改',
  discardLabel = '放弃',
}: {
  dirtyCount: number;
  summary?: string;
  saving?: boolean;
  shakeNonce?: number;
  onDiscard: () => void;
  onSave: () => void;
  saveLabel?: string;
  discardLabel?: string;
}) {
  const [shaking, setShaking] = useState(false);

  useEffect(() => {
    if (!shakeNonce || dirtyCount <= 0) return;
    setShaking(false);
    const raf = window.requestAnimationFrame(() => setShaking(true));
    const timer = window.setTimeout(() => setShaking(false), 420);
    return () => {
      window.cancelAnimationFrame(raf);
      window.clearTimeout(timer);
    };
  }, [shakeNonce, dirtyCount]);

  if (dirtyCount <= 0) return null;

  return (
    <div className="pointer-events-none sticky bottom-5 z-30 flex justify-center px-2 pt-2">
      <div
        role="region"
        aria-label="未保存更改操作条"
        className={cn(
          'pointer-events-auto lg-pill lg-lens-refract lg-prism lg-dock-enter flex flex-wrap items-center gap-3 rounded-2xl px-4 py-2.5',
          shaking && 'lg-shake',
        )}
      >
        <div className="flex items-center gap-2 pr-1">
          <span className="relative flex h-2.5 w-2.5 shrink-0">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[var(--brand-blue)] opacity-45" />
            <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-[var(--brand-blue)] dark:bg-sky-400" />
          </span>
          <span className="text-xs font-medium text-[var(--text)]">
            {summary || `有 ${dirtyCount} 项未保存更改`}
          </span>
        </div>
        <div className="h-4 w-px bg-[var(--border)]/80" />
        <div className="flex items-center gap-1.5">
          <Button variant="ghost" size="sm" disabled={saving} onClick={onDiscard}>
            <RotateCcw className="h-3.5 w-3.5" />
            {discardLabel}
          </Button>
          <Button variant="primary" size="sm" disabled={saving} onClick={onSave}>
            {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
            {saving ? '保存中…' : saveLabel}
          </Button>
        </div>
      </div>
    </div>
  );
}
