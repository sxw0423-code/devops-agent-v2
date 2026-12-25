import { cn } from '@/lib/utils';

interface ToggleSwitchProps {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  ariaLabel?: string;
  size?: 'sm' | 'md';
}

export function ToggleSwitch({
  checked,
  onChange,
  disabled = false,
  ariaLabel,
  size = 'md',
}: ToggleSwitchProps) {
  const track = size === 'sm' ? 'h-4 w-7' : 'h-5 w-9';
  const knob = size === 'sm' ? 'h-3 w-3' : 'h-3.5 w-3.5';
  const shift = size === 'sm' ? 'translate-x-3' : 'translate-x-4';

  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        'lg-press relative inline-flex shrink-0 items-center rounded-full p-0.5 transition-colors duration-200 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)] disabled:cursor-not-allowed disabled:opacity-50',
        track,
        checked
          ? 'bg-[image:var(--brand-cta)] shadow-[inset_0_1px_0_rgba(255,255,255,0.28)]'
          : 'border border-slate-900/12 bg-slate-900/14 shadow-[inset_0_1px_2px_rgba(15,28,46,0.14)] dark:border-white/14 dark:bg-white/[0.12]',
      )}
    >
      <span
        className={cn(
          'pointer-events-none inline-block rounded-full bg-white/95 shadow-[0_1px_4px_rgba(15,28,46,0.30),inset_0_1px_0_rgba(255,255,255,1)] transition-transform duration-200',
          knob,
          checked ? shift : 'translate-x-0',
        )}
      />
    </button>
  );
}
