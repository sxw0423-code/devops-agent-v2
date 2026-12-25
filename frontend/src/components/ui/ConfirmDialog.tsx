import { useId, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, X } from 'lucide-react';
import { Button } from './primitives';
import { useModalFocusTrap, useOverlayLayer } from './overlayStack';

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description?: ReactNode;
  targetLabel?: string;
  tone?: 'danger' | 'warning' | 'primary';
  confirmVariant?: 'danger' | 'primary';
  confirmLabel?: string;
  cancelLabel?: string;
  loading?: boolean;
  loadingLabel?: string;
  children?: ReactNode;
  onCancel: () => void;
  onConfirm: () => void;
}

const tones = {
  danger: 'bg-[var(--danger-soft)] text-[var(--danger)]',
  warning: 'bg-[var(--warning-soft)] text-[var(--warning)]',
  primary: 'bg-[var(--accent-soft)] text-[var(--accent)]',
};

export function ConfirmDialog({
  open, title, description, targetLabel, tone = 'danger',
  confirmVariant = tone === 'primary' ? 'primary' : 'danger',
  confirmLabel = '确认', cancelLabel = '取消', loading = false, loadingLabel = '处理中…',
  children, onCancel, onConfirm,
}: ConfirmDialogProps) {
  const titleId = useId();
  const descriptionId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  useOverlayLayer(open, onCancel, loading);
  useModalFocusTrap(open, panelRef);
  if (!open) return null;

  const modal = (
    <div
      role="alertdialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={targetLabel || description ? descriptionId : undefined}
      aria-busy={loading}
      className="fixed inset-0 z-[90] flex items-center justify-center bg-slate-950/24 p-4 backdrop-blur-[4px]"
      onClick={loading ? undefined : onCancel}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        className="lg-overlay lg-lens-refract lg-prism lg-spring-pop w-full max-w-[400px] max-h-full overflow-y-auto rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="brand-bar h-[2px] w-full" />
        <div className="p-5">
          <div className="flex items-start gap-3">
            <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${tones[tone]}`}>
              <AlertTriangle className="h-4.5 w-4.5" />
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex items-start justify-between gap-2">
                <h2
                  id={titleId}
                  className="text-sm font-semibold tracking-tight text-[var(--text)]"
                >
                  {title}
                </h2>
                <button
                  type="button"
                  aria-label="关闭"
                  disabled={loading}
                  onClick={onCancel}
                  className="-mr-1 -mt-1 inline-flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-subtle)] transition hover:bg-[var(--surface-muted)] hover:text-[var(--text)] cursor-pointer"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <div id={descriptionId}>
                {targetLabel && (
                  <span className="mt-2 inline-block max-w-full break-all rounded-lg bg-[var(--surface-muted)] px-2 py-1 font-mono text-xs text-[var(--text)]">
                    {targetLabel}
                  </span>
                )}
                {description && (
                  <div className="mt-1.5 text-xs leading-relaxed text-[var(--text-muted)]">{description}</div>
                )}
              </div>
            </div>
          </div>

          {children}
          <div className="mt-5 flex items-center justify-end gap-2">
            <Button variant="outline" size="sm" disabled={loading} onClick={onCancel}>
              {cancelLabel}
            </Button>
            <Button variant={confirmVariant} size="sm" disabled={loading} onClick={onConfirm}>
              {loading ? loadingLabel : confirmLabel}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );

  return createPortal(modal, document.body);
}
