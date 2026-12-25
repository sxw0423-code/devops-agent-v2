import React, { useState } from 'react';
import { Eye, EyeOff, Lock, RotateCcw, ShieldAlert, Trash2, RefreshCw } from 'lucide-react';
import { cn } from '@/lib/utils';
import { WellInput, WellTextarea } from './WellInput';

export type SecretMode = 'empty' | 'saved' | 'replacing' | 'clearing';

export interface SecretValue {
  mode: SecretMode;
  value: string;
}

export function createSecretValue(hasSaved: boolean): SecretValue {
  return { mode: hasSaved ? 'saved' : 'empty', value: '' };
}

export function isSecretDirty(v: SecretValue): boolean {
  if (v.mode === 'clearing') return true;
  if (v.mode === 'replacing') return v.value.trim().length > 0;
  if (v.mode === 'empty') return v.value.trim().length > 0;
  return false;
}

export function hasEffectiveSecret(v: SecretValue): boolean {
  if (v.mode === 'saved') return true;
  if (v.mode === 'clearing') return false;
  return v.value.trim().length > 0;
}

export function toSecretPayload(v: SecretValue): { value: string | null; clear: boolean } {
  if (v.mode === 'clearing') return { value: null, clear: true };
  if ((v.mode === 'replacing' || v.mode === 'empty') && v.value.trim()) {
    return { value: v.value, clear: false };
  }
  return { value: null, clear: false };
}

export interface SecretInputProps {
  id?: string;
  value: SecretValue;
  onChange: (next: SecretValue) => void;
  onBlur?: () => void;
  placeholder?: string;
  savedLabel?: string;
  clearLabel?: string;
  multiline?: boolean;
  rows?: number;
  disabled?: boolean;
  invalid?: boolean;
  ariaLabel?: string;
  className?: string;
}

export const SecretInput = React.forwardRef<HTMLInputElement | HTMLTextAreaElement, SecretInputProps>(
  (
    {
      id,
      value,
      onChange,
      onBlur,
      placeholder = '请输入加密凭据…',
      savedLabel = '已加密保存',
      clearLabel = '保存后将清除现有凭据',
      multiline = false,
      rows = 3,
      disabled = false,
      invalid = false,
      ariaLabel,
      className,
    },
    ref,
  ) => {
    const [visible, setVisible] = useState(false);

    if (value.mode === 'saved') {
      return (
        <div
          id={id}
          data-secret-mode="saved"
          className={cn(
            'lg-well flex min-h-9 flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-1.5',
            disabled && 'opacity-55',
            className,
          )}
        >
          <div className="flex min-w-0 items-center gap-2">
            <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-[var(--success-soft)] text-[var(--success)]">
              <Lock className="h-3 w-3" />
            </span>
            <span className="truncate text-xs font-medium text-[var(--text)]">{savedLabel}</span>
            <span className="hidden font-mono text-[11px] tracking-widest text-[var(--text-subtle)] sm:inline">
              ••••••••
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              disabled={disabled}
              onClick={() => {
                setVisible(false);
                onChange({ mode: 'replacing', value: '' });
              }}
              className="lg-press inline-flex h-6 items-center gap-1 rounded-lg border border-slate-900/12 bg-slate-900/[0.045] px-2 text-[11px] font-medium text-[var(--text)] transition hover:border-[var(--accent)]/50 hover:bg-slate-900/[0.085] hover:text-[var(--accent)] disabled:cursor-not-allowed dark:border-white/12 dark:bg-white/[0.07] dark:hover:bg-white/[0.12] cursor-pointer"
            >
              <RefreshCw className="h-2.5 w-2.5" />
              更换
            </button>
            <button
              type="button"
              disabled={disabled}
              onClick={() => onChange({ mode: 'clearing', value: '' })}
              className="lg-press inline-flex h-6 items-center gap-1 rounded-lg border border-transparent px-2 text-[11px] font-medium text-[var(--text-muted)] transition hover:bg-[var(--danger-soft)] hover:text-[var(--danger)] disabled:cursor-not-allowed cursor-pointer"
            >
              <Trash2 className="h-2.5 w-2.5" />
              清除
            </button>
          </div>
        </div>
      );
    }

    if (value.mode === 'clearing') {
      return (
        <div
          id={id}
          data-secret-mode="clearing"
          className={cn(
            'flex min-h-9 flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--danger)]/55 bg-[var(--danger-soft)]/58 px-3 py-1.5 text-xs backdrop-blur-md dark:bg-[var(--danger-soft)]/30',
            className,
          )}
        >
          <div className="flex min-w-0 items-center gap-2 text-[var(--danger)]">
            <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate font-medium">{clearLabel}</span>
          </div>
          <button
            type="button"
            disabled={disabled}
            onClick={() => onChange({ mode: 'saved', value: '' })}
            className="lg-press inline-flex h-6 shrink-0 items-center gap-1 rounded-lg border border-[var(--danger)]/35 bg-slate-900/[0.045] px-2 text-[11px] font-medium text-[var(--danger)] transition hover:bg-slate-900/[0.085] disabled:cursor-not-allowed dark:bg-white/[0.07] dark:hover:bg-white/[0.12] cursor-pointer"
          >
            <RotateCcw className="h-2.5 w-2.5" />
            撤销
          </button>
        </div>
      );
    }

    const isReplacing = value.mode === 'replacing';

    if (multiline) {
      return (
        <div data-secret-mode={value.mode} className={cn('space-y-1.5', className)}>
          <WellTextarea
            ref={ref as React.Ref<HTMLTextAreaElement>}
            id={id}
            rows={rows}
            mono
            disabled={disabled}
            invalid={invalid}
            aria-label={ariaLabel}
            autoComplete="off"
            spellCheck={false}
            value={value.value}
            onChange={(e) => onChange({ ...value, value: e.target.value })}
            onBlur={onBlur}
            placeholder={placeholder}
          />
          {isReplacing && (
            <div className="flex items-center justify-between text-[11px] text-[var(--text-subtle)]">
              <span>粘贴新的私钥内容将覆盖已保存的私钥</span>
              <button
                type="button"
                disabled={disabled}
                onClick={() => onChange({ mode: 'saved', value: '' })}
                className="lg-press inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-medium text-[var(--accent)] hover:bg-[var(--accent-soft)] cursor-pointer"
              >
                <RotateCcw className="h-2.5 w-2.5" />
                取消更换
              </button>
            </div>
          )}
        </div>
      );
    }

    return (
      <div data-secret-mode={value.mode} className={cn('space-y-1', className)}>
        <WellInput
          ref={ref as React.Ref<HTMLInputElement>}
          id={id}
          type={visible ? 'text' : 'password'}
          mono
          disabled={disabled}
          invalid={invalid}
          aria-label={ariaLabel}
          autoComplete="new-password"
          value={value.value}
          onChange={(e) => onChange({ ...value, value: e.target.value })}
          onBlur={onBlur}
          placeholder={placeholder}
          suffix={
            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={disabled}
                aria-label={visible ? '隐藏凭据' : '显示凭据'}
                onClick={() => setVisible((v) => !v)}
                className="lg-press inline-flex h-6 w-6 items-center justify-center rounded-lg text-[var(--text-subtle)] transition hover:bg-white/50 hover:text-[var(--text)] dark:hover:bg-white/[0.09] cursor-pointer"
              >
                {visible ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
              </button>
              {isReplacing && (
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => {
                    setVisible(false);
                    onChange({ mode: 'saved', value: '' });
                  }}
                  className="lg-press inline-flex h-6 items-center gap-1 rounded-lg px-1.5 text-[11px] font-medium text-[var(--text-muted)] transition hover:bg-white/50 hover:text-[var(--text)] dark:hover:bg-white/[0.09] cursor-pointer"
                >
                  取消
                </button>
              )}
            </div>
          }
        />
      </div>
    );
  },
);
SecretInput.displayName = 'SecretInput';
