import React from 'react';
import { createPortal } from 'react-dom';
import { useModalFocusTrap, useOverlayLayer } from './overlayStack';
import { X } from 'lucide-react';
import { FormField } from '@/components/ui/form-kit/FormLayoutKit';
import { WellInput, WellSelect, WellTextarea } from '@/components/ui/form-kit/WellInput';
import { cn } from '@/lib/utils';
import { useScrolledHeader } from '@/components/ui/LiquidGlass';

type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'outline';
type ButtonSize = 'sm' | 'md' | 'icon';

const BTN_VARIANTS: Record<ButtonVariant, string> = {
  primary:
    'lg-press bg-[image:var(--brand-cta)] text-white hover:brightness-110 shadow-[0_4px_14px_-3px_rgba(0,68,124,0.48),inset_0_1px_0_rgba(255,255,255,0.28)] dark:shadow-[0_4px_16px_-3px_rgba(0,68,124,0.52)]',
  secondary:
    'lg-press border border-slate-900/[0.12] bg-slate-900/[0.045] text-[var(--text)] hover:bg-slate-900/[0.085] dark:border-white/[0.14] dark:bg-white/[0.07] dark:hover:bg-white/[0.13]',
  outline:
    'lg-press border border-slate-900/[0.13] bg-slate-900/[0.035] text-[var(--text)] hover:border-[var(--brand-teal)]/55 hover:bg-slate-900/[0.075] dark:border-white/[0.15] dark:bg-white/[0.06] dark:hover:border-[var(--brand-teal)]/55 dark:hover:bg-white/[0.12]',
  ghost:
    'lg-press text-[var(--text-muted)] hover:text-[var(--text)] hover:bg-slate-900/[0.055] dark:hover:bg-white/[0.08]',
  danger:
    'lg-press bg-[var(--brand-red)] text-white hover:brightness-110 shadow-[0_4px_12px_-3px_rgba(226,24,54,0.45),inset_0_1px_0_rgba(255,255,255,0.25)] dark:shadow-[0_4px_14px_-3px_rgba(242,67,92,0.42)]',
};

const BTN_SIZES: Record<ButtonSize, string> = {
  sm: 'h-8 px-2.5 text-xs gap-1.5 rounded-xl',
  md: 'h-9 px-3.5 text-sm gap-2 rounded-xl',
  icon: 'h-8 w-8 p-0 rounded-xl justify-center',
};

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant = 'primary', size = 'md', type = 'button', ...props }, ref) => (
    <button
      ref={ref}
      type={type}
      className={cn(
        'inline-flex items-center font-medium transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]',
        BTN_VARIANTS[variant],
        BTN_SIZES[size],
        className,
      )}
      {...props}
    />
  ),
);
Button.displayName = 'Button';

type BadgeTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger';
const BADGE_TONES: Record<BadgeTone, string> = {
  neutral: 'bg-slate-900/[0.055] text-[var(--text-muted)] border-slate-900/[0.10] dark:bg-white/[0.08] dark:border-white/[0.12]',
  accent: 'bg-[var(--accent-soft)]/85 text-[var(--accent)] border-transparent',
  success: 'bg-[var(--success-soft)]/85 text-[var(--success)] border-transparent',
  warning: 'bg-[var(--warning-soft)]/85 text-[var(--warning)] border-transparent',
  danger: 'bg-[var(--danger-soft)]/85 text-[var(--danger)] border-transparent',
};

export function Badge({
  children,
  tone = 'neutral',
  className,
}: {
  children: React.ReactNode;
  tone?: BadgeTone;
  className?: string;
}) {
  return (
    <span className={cn('inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium', BADGE_TONES[tone], className)}>
      {children}
    </span>
  );
}

export function Card({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <div className={cn('lg-card rounded-2xl', className)}>
      {children}
    </div>
  );
}

export const Input = WellInput;
export const Textarea = WellTextarea;
export const NativeSelect = WellSelect;
export const Field = FormField;

export function Sheet({
  open,
  onClose,
  closeDisabled = false,
  title,
  description,
  footer,
  widthClass = 'max-w-lg',
  children,
}: {
  open: boolean;
  onClose: () => void;
  closeDisabled?: boolean;
  title: string;
  description?: string;
  footer?: React.ReactNode;
  widthClass?: string;
  children: React.ReactNode;
}) {
  const { scrolled, onScroll, containerRef } = useScrolledHeader(8);
  const panelRef = React.useRef<HTMLDivElement>(null);
  useOverlayLayer(open, onClose, closeDisabled);
  useModalFocusTrap(open, panelRef);
  if (!open) return null;
  const dialog = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      className="fixed inset-0 z-50 flex justify-end bg-slate-950/12 p-2.5 backdrop-blur-[2px]"
      onClick={closeDisabled ? undefined : onClose}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        className={cn('lg-sheet-surface lg-lens-refract lg-sheet-slide relative flex h-full w-full flex-col overflow-hidden rounded-2xl', widthClass)}
        onClick={(e) => e.stopPropagation()}
      >
        <div aria-hidden="true" className="lg-sheet-aurora" />
        <div
          className={cn(
            'relative z-10 flex items-start justify-between border-b border-slate-900/10 px-5 py-4 backdrop-blur-xl transition-all duration-200 dark:border-white/10',
            scrolled
              ? 'bg-slate-900/[0.055] shadow-[0_8px_22px_-12px_rgba(15,28,46,0.18)] dark:bg-slate-950/52 dark:shadow-[0_10px_26px_-12px_rgba(0,0,0,0.6)]'
              : 'bg-transparent shadow-none dark:bg-transparent dark:shadow-none',
          )}
        >
          <div>
            <h2 className="text-base font-semibold tracking-tight text-[var(--text)]">{title}</h2>
            {description && <p className="mt-0.5 text-xs text-[var(--text-muted)]">{description}</p>}
          </div>
          <Button variant="ghost" size="icon" aria-label="关闭" disabled={closeDisabled} onClick={onClose}>
            <X className="h-4 w-4" />
          </Button>
        </div>
        <div ref={containerRef} onScroll={onScroll} className="relative z-10 flex-1 overflow-y-auto px-5 py-4">{children}</div>
        {footer && (
          <div className="relative z-10 flex items-center justify-end gap-2 border-t border-slate-900/10 bg-slate-900/[0.025] px-5 py-3.5 dark:border-white/10 dark:bg-slate-950/22">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
  return typeof document !== 'undefined' ? createPortal(dialog, document.body) : dialog;
}
