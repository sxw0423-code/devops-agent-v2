import React, { useId, useRef, useState } from 'react';
import { Check, X } from 'lucide-react';
import { cn } from '@/lib/utils';

export interface ChipOption {
  value: string;
  label: string;
  description?: string;
  icon?: React.ReactNode;
  disabled?: boolean;
}

export function ChipMultiSelect({
  options,
  value,
  onChange,
  disabled = false,
  columns,
  className,
}: {
  options: ChipOption[];
  value: string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
  columns?: 2 | 3;
  className?: string;
}) {
  const toggle = (item: string) => {
    if (disabled) return;
    if (value.includes(item)) {
      onChange(value.filter((v) => v !== item));
    } else {
      onChange([...value, item]);
    }
  };

  return (
    <div
      className={cn(
        columns === 3
          ? 'grid grid-cols-1 gap-2 sm:grid-cols-3'
          : columns === 2
            ? 'grid grid-cols-1 gap-2 sm:grid-cols-2'
            : 'flex flex-wrap gap-2',
        className,
      )}
    >
      {options.map((opt) => {
        const selected = value.includes(opt.value);
        const isDisabled = disabled || opt.disabled;
        return (
          <button
            key={opt.value}
            type="button"
            disabled={isDisabled}
            aria-pressed={selected}
            onClick={() => toggle(opt.value)}
            className={cn(
              'lg-press group relative flex items-start gap-2 rounded-xl border px-3 py-2 text-left backdrop-blur-sm transition-all duration-200 cursor-pointer disabled:cursor-not-allowed disabled:opacity-50',
              selected
                ? 'border-[var(--brand-blue)]/60 bg-[var(--accent-soft)]/78 text-[var(--accent)] shadow-[0_3px_12px_-5px_rgba(0,68,124,0.26),inset_0_1px_0_rgba(255,255,255,0.86)] dark:border-sky-400/50 dark:bg-[var(--brand-blue)]/25 dark:text-sky-200 dark:shadow-none'
                : 'border-slate-900/11 bg-slate-900/[0.045] text-[var(--text-muted)] shadow-[inset_0_1px_0_rgba(255,255,255,0.82)] hover:border-[var(--accent)]/40 hover:bg-slate-900/[0.085] hover:text-[var(--text)] dark:border-white/[0.11] dark:bg-white/[0.07] dark:shadow-none dark:hover:bg-white/[0.12]',
            )}
          >
            <span
              className={cn(
                'mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-md border transition-colors',
                selected
                  ? 'border-transparent bg-[image:var(--brand-cta)] text-white shadow-xs'
                  : 'border-slate-900/18 bg-slate-900/[0.045] text-transparent hover:bg-slate-900/[0.085] dark:border-white/20 dark:bg-white/[0.07] dark:hover:bg-white/[0.12]',
              )}
            >
              <Check className="h-2.5 w-2.5 stroke-[3]" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-1.5 text-xs font-semibold leading-tight text-inherit">
                {opt.icon}
                <span className="truncate">{opt.label}</span>
              </span>
              {opt.description && (
                <span
                  className={cn(
                    'mt-0.5 block text-[11px] leading-snug',
                    selected
                      ? 'text-[var(--accent)]/85 dark:text-sky-200/80'
                      : 'text-[var(--text-subtle)]',
                  )}
                >
                  {opt.description}
                </span>
              )}
            </span>
          </button>
        );
      })}
    </div>
  );
}

const EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

export function splitTagTokens(raw: string, pattern = /[,，;；\n]+/): string[] {
  return raw
    .split(pattern)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function splitEmailTokens(raw: string): string[] {
  return splitTagTokens(raw, /[,，;；\n\s]+/);
}

export interface TagChipInputProps {
  id?: string;
  value: string[];
  onChange: (next: string[]) => void;
  onBlur?: () => void;
  placeholder?: string;
  morePlaceholder?: string;
  ariaLabel?: string;
  disabled?: boolean;
  invalid?: boolean;
  mono?: boolean;
  tone?: 'accent' | 'neutral';
  splitPattern?: RegExp;
  commitOnSpaceTab?: boolean;
  validateToken?: (token: string) => boolean;
  invalidMessage?: (invalidTokens: string[]) => string;
  className?: string;
}

export function TagChipInput({
  id,
  value,
  onChange,
  onBlur,
  placeholder = '输入网段或标签后按回车 / 逗号添加，支持批量粘贴',
  morePlaceholder = '继续添加…',
  ariaLabel,
  disabled = false,
  invalid = false,
  mono = true,
  tone = 'accent',
  splitPattern = /[,，;；\n]+/,
  commitOnSpaceTab = false,
  validateToken,
  invalidMessage,
  className,
}: TagChipInputProps) {
  const autoId = useId();
  const inputId = id || autoId;
  const inputRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');

  const commit = (raw: string) => {
    const tokens = splitTagTokens(raw, splitPattern);
    if (tokens.length === 0) {
      setDraft('');
      setError('');
      return;
    }
    const existing = new Set(value.map((t) => t.toLowerCase()));
    const added: string[] = [];
    const bad: string[] = [];
    for (const token of tokens) {
      if (validateToken && !validateToken(token)) {
        bad.push(token);
        continue;
      }
      const low = token.toLowerCase();
      if (!existing.has(low)) {
        existing.add(low);
        added.push(token);
      }
    }
    if (added.length > 0) {
      onChange([...value, ...added]);
    }
    if (bad.length > 0) {
      setDraft(bad.join(', '));
      setError(invalidMessage ? invalidMessage(bad) : `格式无效：${bad.slice(0, 2).join('、')}${bad.length > 2 ? ' 等' : ''}`);
    } else {
      setDraft('');
      setError('');
    }
  };

  const removeAt = (idx: number) => {
    onChange(value.filter((_, i) => i !== idx));
  };

  const chipTone =
    tone === 'accent'
      ? 'border-[var(--accent)]/24 bg-[var(--accent-soft)]/75 text-[var(--accent)] dark:border-sky-400/25 dark:bg-[var(--brand-blue)]/25 dark:text-sky-200'
      : 'border-slate-900/12 bg-slate-900/[0.045] text-[var(--text)] hover:bg-slate-900/[0.085] dark:border-white/12 dark:bg-white/[0.07] dark:hover:bg-white/[0.12]';

  return (
    <div className={cn(error && 'space-y-1', className)}>
      <div
        data-invalid={invalid || error ? 'true' : undefined}
        data-disabled={disabled ? 'true' : undefined}
        onClick={() => !disabled && inputRef.current?.focus()}
        className={cn(
          'lg-well flex min-h-9 flex-wrap items-center gap-1.5 rounded-xl px-2.5 py-1.5 cursor-text',
          disabled && 'cursor-not-allowed',
        )}
      >
        {value.map((tag, idx) => (
          <span
            key={tag}
            className={cn(
              'inline-flex max-w-full items-center gap-1 rounded-lg border px-2 py-0.5 text-[11.5px] font-medium backdrop-blur-sm',
              chipTone,
              mono && 'font-mono',
            )}
          >
            <span className="truncate">{tag}</span>
            {!disabled && (
              <button
                type="button"
                aria-label={`移除 ${tag}`}
                onClick={(e) => {
                  e.stopPropagation();
                  removeAt(idx);
                }}
                className="lg-press inline-flex h-3.5 w-3.5 items-center justify-center rounded text-current/70 transition hover:bg-black/10 hover:text-current dark:hover:bg-white/15 cursor-pointer"
              >
                <X className="h-2.5 w-2.5" />
              </button>
            )}
          </span>
        ))}
        <input
          ref={inputRef}
          id={inputId}
          type="text"
          aria-label={ariaLabel}
          disabled={disabled}
          value={draft}
          onChange={(e) => {
            const next = e.target.value;
            if (error) setError('');
            if (/[,，;；]$/.test(next)) {
              commit(next);
            } else {
              setDraft(next);
            }
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || (commitOnSpaceTab && (e.key === ' ' || e.key === 'Tab'))) {
              if (draft.trim()) {
                if (e.key !== 'Tab') e.preventDefault();
                commit(draft);
              }
            } else if (e.key === 'Backspace' && !draft && value.length > 0) {
              removeAt(value.length - 1);
            }
          }}
          onPaste={(e) => {
            const pasted = e.clipboardData.getData('text');
            if (pasted && splitPattern.test(pasted)) {
              e.preventDefault();
              commit(draft ? `${draft},${pasted}` : pasted);
            }
          }}
          onBlur={() => {
            if (draft.trim()) commit(draft);
            onBlur?.();
          }}
          placeholder={value.length === 0 ? placeholder : morePlaceholder}
          className={cn(
            'h-6 min-w-[120px] flex-1 bg-transparent px-0.5 text-xs text-[var(--text)] placeholder:font-sans placeholder:text-[var(--text-subtle)] focus:outline-none disabled:cursor-not-allowed',
            mono && 'font-mono',
          )}
        />
      </div>
      {error && <p className="text-xs text-[var(--danger)]">{error}</p>}
    </div>
  );
}

export function EmailChipInput(props: Omit<TagChipInputProps, 'splitPattern' | 'commitOnSpaceTab' | 'validateToken' | 'invalidMessage' | 'morePlaceholder'>) {
  return (
    <TagChipInput
      placeholder="输入邮箱后按回车或逗号添加，支持批量粘贴"
      morePlaceholder="添加更多邮箱…"
      splitPattern={/[,，;；\n\s]+/}
      commitOnSpaceTab
      validateToken={(t) => EMAIL_RE.test(t)}
      invalidMessage={(bad) => `邮箱格式无效：${bad.slice(0, 2).join('、')}${bad.length > 2 ? ' 等' : ''}`}
      {...props}
    />
  );
}
