import React, { useState } from 'react';
import * as RadixSelect from '@radix-ui/react-select';
import { Check, ChevronDown, Copy } from 'lucide-react';
import { cn } from '@/lib/utils';
import { handleSpecularPointerMove } from '@/components/ui/LiquidGlass';

export interface WellInputProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'prefix' | 'size'> {
  prefix?: React.ReactNode;
  suffix?: React.ReactNode;
  invalid?: boolean;
  mono?: boolean;
  controlSize?: 'sm' | 'md';
  containerClassName?: string;
}

export const WellInput = React.forwardRef<HTMLInputElement, WellInputProps>(
  (
    {
      className,
      containerClassName,
      prefix,
      suffix,
      invalid = false,
      mono = false,
      controlSize = 'md',
      disabled,
      ...props
    },
    ref,
  ) => (
    <div
      data-invalid={invalid ? 'true' : undefined}
      data-disabled={disabled ? 'true' : undefined}
      className={cn(
        'lg-well flex w-full items-center gap-2 rounded-xl px-3 text-[var(--text)]',
        controlSize === 'sm' ? 'h-8 text-xs' : 'h-9 text-sm',
        containerClassName,
      )}
    >
      {prefix !== undefined && prefix !== null && (
        <span className="inline-flex shrink-0 items-center text-xs text-[var(--text-subtle)] select-none">
          {prefix}
        </span>
      )}
      <input
        ref={ref}
        disabled={disabled}
        aria-invalid={invalid || undefined}
        className={cn(
          'h-full min-w-0 flex-1 bg-transparent text-inherit placeholder:text-[var(--text-subtle)] focus:outline-none disabled:cursor-not-allowed',
          mono && 'font-mono',
          className,
        )}
        {...props}
      />
      {suffix !== undefined && suffix !== null && (
        <span className="inline-flex shrink-0 items-center text-xs text-[var(--text-subtle)]">
          {suffix}
        </span>
      )}
    </div>
  ),
);
WellInput.displayName = 'WellInput';

export interface WellTextareaProps extends React.TextareaHTMLAttributes<HTMLTextAreaElement> {
  invalid?: boolean;
  mono?: boolean;
}

export const WellTextarea = React.forwardRef<HTMLTextAreaElement, WellTextareaProps>(
  ({ className, invalid = false, mono = false, disabled, ...props }, ref) => (
    <textarea
      ref={ref}
      disabled={disabled}
      aria-invalid={invalid || undefined}
      data-invalid={invalid ? 'true' : undefined}
      data-disabled={disabled ? 'true' : undefined}
      className={cn(
        'lg-well w-full rounded-xl px-3 py-2 text-sm text-[var(--text)] placeholder:text-[var(--text-subtle)] focus:outline-none disabled:cursor-not-allowed',
        mono && 'font-mono text-xs leading-relaxed',
        className,
      )}
      {...props}
    />
  ),
);
WellTextarea.displayName = 'WellTextarea';

const EMPTY_SELECT_SENTINEL = '__FK_EMPTY__';

interface ParsedOption {
  value: string;
  label: React.ReactNode;
  disabled?: boolean;
}

function extractOptions(children: React.ReactNode): ParsedOption[] {
  const out: ParsedOption[] = [];
  React.Children.forEach(children, (child) => {
    if (!React.isValidElement(child)) return;
    if (child.type === 'option') {
      const p = child.props as React.OptionHTMLAttributes<HTMLOptionElement>;
      out.push({
        value: p.value !== undefined ? String(p.value) : String(p.children ?? ''),
        label: p.children,
        disabled: p.disabled,
      });
    } else if (child.type === React.Fragment) {
      out.push(...extractOptions((child.props as { children?: React.ReactNode }).children));
    }
  });
  return out;
}

export interface WellSelectProps extends Omit<React.SelectHTMLAttributes<HTMLSelectElement>, 'size'> {
  invalid?: boolean;
  controlSize?: 'sm' | 'md';
}

export const WellSelect = React.forwardRef<HTMLButtonElement, WellSelectProps>(
  ({ className, value, defaultValue, onChange, disabled, invalid = false, controlSize = 'md', children, 'aria-label': ariaLabel, id }, ref) => {
    const options = extractOptions(children);
    const controlled = value !== undefined;
    const toRadix = (v: unknown) => {
      const s = String(v ?? '');
      return s === '' ? EMPTY_SELECT_SENTINEL : s;
    };

    const handleChange = (next: string) => {
      const actual = next === EMPTY_SELECT_SENTINEL ? '' : next;
      onChange?.({ target: { value: actual }, currentTarget: { value: actual } } as React.ChangeEvent<HTMLSelectElement>);
    };

    return (
      <RadixSelect.Root
        value={controlled ? toRadix(value) : undefined}
        defaultValue={!controlled && defaultValue !== undefined ? toRadix(defaultValue) : undefined}
        onValueChange={handleChange}
        disabled={disabled}
      >
        <RadixSelect.Trigger
          ref={ref}
          id={id}
          aria-label={ariaLabel}
          aria-invalid={invalid || undefined}
          data-invalid={invalid ? 'true' : undefined}
          data-disabled={disabled ? 'true' : undefined}
          className={cn(
            'lg-well inline-flex w-full items-center justify-between gap-2 rounded-xl px-3 text-[var(--text)] focus:outline-none disabled:cursor-not-allowed cursor-pointer',
            controlSize === 'sm' ? 'h-8 text-xs' : 'h-9 text-sm',
            className,
          )}
        >
          <span className="truncate whitespace-nowrap text-left">
            <RadixSelect.Value />
          </span>
          <RadixSelect.Icon asChild>
            <ChevronDown className="h-4 w-4 shrink-0 text-[var(--text-subtle)]" />
          </RadixSelect.Icon>
        </RadixSelect.Trigger>
        <RadixSelect.Portal>
          <RadixSelect.Content
            position="popper"
            sideOffset={6}
            onPointerMove={handleSpecularPointerMove}
            className="lg-overlay lg-lens-refract lg-prism lg-specular lg-spring-pop z-[80] max-h-64 min-w-[var(--radix-select-trigger-width)] overflow-hidden rounded-2xl p-1.5 text-[var(--text)]"
          >
            <RadixSelect.Viewport className="space-y-0.5">
              {options.map((opt) => (
                <RadixSelect.Item
                  key={opt.value === '' ? EMPTY_SELECT_SENTINEL : opt.value}
                  value={opt.value === '' ? EMPTY_SELECT_SENTINEL : opt.value}
                  disabled={opt.disabled}
                  className="relative flex cursor-pointer select-none items-center rounded-lg py-1.5 pl-8 pr-3 text-xs text-[var(--text)] outline-none data-[highlighted]:bg-[var(--accent-soft)] data-[highlighted]:text-[var(--accent)] data-[disabled]:opacity-40"
                >
                  <span className="absolute left-2.5 flex h-3.5 w-3.5 items-center justify-center">
                    <RadixSelect.ItemIndicator>
                      <Check className="h-3.5 w-3.5 text-[var(--accent)]" />
                    </RadixSelect.ItemIndicator>
                  </span>
                  <RadixSelect.ItemText>{opt.label}</RadixSelect.ItemText>
                </RadixSelect.Item>
              ))}
            </RadixSelect.Viewport>
          </RadixSelect.Content>
        </RadixSelect.Portal>
      </RadixSelect.Root>
    );
  },
);
WellSelect.displayName = 'WellSelect';

export interface NumberRangeRule {
  min?: number;
  max?: number;
  integer?: boolean;
  required?: boolean;
  unit?: string;
}

/** Validate a raw numeric string without mutating user input. */
export function validateNumberRange(raw: string, rule: NumberRangeRule): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return rule.required ? '不能为空' : '';
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) {
    return '请输入有效数字';
  }
  if (rule.integer && !Number.isInteger(parsed)) {
    return '请输入整数';
  }
  const suffix = rule.unit ? ` ${rule.unit}` : '';
  if (rule.min !== undefined && rule.max !== undefined && (parsed < rule.min || parsed > rule.max)) {
    return `允许范围：${rule.min} ~ ${rule.max}${suffix}`;
  }
  if (rule.min !== undefined && parsed < rule.min) {
    return `不能小于 ${rule.min}${suffix}`;
  }
  if (rule.max !== undefined && parsed > rule.max) {
    return `不能大于 ${rule.max}${suffix}`;
  }
  return '';
}

export interface NumberInputProps
  extends Omit<WellInputProps, 'type' | 'value' | 'onChange' | 'suffix' | 'mono'> {
  value: string;
  onValueChange: (nextRaw: string) => void;
  unit?: string;
  min?: number;
  max?: number;
  step?: number | string;
}

export const NumberInput = React.forwardRef<HTMLInputElement, NumberInputProps>(
  ({ value, onValueChange, unit, className, min, max, step, ...props }, ref) => (
    <WellInput
      ref={ref}
      type="text"
      inputMode="decimal"
      mono
      value={value}
      onChange={(e) => onValueChange(e.target.value)}
      min={min}
      max={max}
      step={step}
      className={cn('lg-number-input tabular-nums', className)}
      suffix={
        unit ? (
          <span className="rounded-md border border-slate-900/10 bg-white/36 px-1.5 py-0.5 text-[11px] font-medium text-[var(--text-muted)] shadow-[inset_0_1px_0_rgba(255,255,255,0.75)] backdrop-blur-sm dark:border-white/10 dark:bg-white/[0.06] dark:shadow-none select-none">
            {unit}
          </span>
        ) : undefined
      }
      {...props}
    />
  ),
);
NumberInput.displayName = 'NumberInput';

export function ReadOnlyValue({
  value,
  mono = true,
  copyable = true,
  placeholder = '未设置',
  className,
}: {
  value?: string | null;
  mono?: boolean;
  copyable?: boolean;
  placeholder?: string;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  const text = (value ?? '').trim();

  const handleCopy = async () => {
    if (!text) return;
    try {
      await navigator.clipboard?.writeText(text);
    } catch {
      // Fallback ignored in restricted contexts
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };

  return (
    <div
      className={cn(
        'lg-well-readonly flex min-h-9 items-center justify-between gap-2 rounded-xl px-3 py-1.5 text-sm',
        className,
      )}
    >
      <span
        className={cn(
          'min-w-0 flex-1 truncate',
          text ? 'text-[var(--text)]' : 'text-[var(--text-subtle)] italic',
          mono && text && 'font-mono text-xs',
        )}
        title={text || undefined}
      >
        {text || placeholder}
      </span>
      {copyable && text && (
        <button
          type="button"
          onClick={() => void handleCopy()}
          aria-label="复制值"
          className="lg-press inline-flex h-6 shrink-0 items-center gap-1 rounded-lg px-1.5 text-[11px] font-medium text-[var(--text-muted)] transition hover:bg-white/50 hover:text-[var(--accent)] dark:hover:bg-white/[0.09] cursor-pointer"
        >
          {copied ? (
            <>
              <Check className="h-3 w-3 text-[var(--success)]" />
              <span className="text-[var(--success)]">已复制</span>
            </>
          ) : (
            <>
              <Copy className="h-3 w-3" />
              <span>复制</span>
            </>
          )}
        </button>
      )}
    </div>
  );
}
