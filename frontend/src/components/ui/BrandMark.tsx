import { cn } from '@/lib/utils';

/**
 * DevOps Agent V2 neutral geometric brand mark.
 */
export function BrandMark({ size = 28, className }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 36 36"
      fill="none"
      aria-hidden="true"
      className={cn('shrink-0', className)}
    >
      <rect width="36" height="36" rx="9" fill="var(--surface)" stroke="var(--border)" strokeWidth="1.2" />
      <path
        d="M18 6.5L28 12.2V23.8L18 29.5L8 23.8V12.2L18 6.5Z"
        stroke="var(--brand-blue)"
        strokeWidth="2.1"
        strokeLinejoin="round"
      />
      <circle cx="18" cy="18" r="3.4" fill="var(--brand-teal)" />
      <path d="M18 11.2V14.6M18 21.4V24.8M12.2 14.8L15.1 16.4M20.9 19.6L23.8 21.2" stroke="var(--brand-blue)" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}
