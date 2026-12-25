import { cn } from '@/lib/utils';
import type { ElastAlertRuleSummary } from './types';

export type ThresholdKey =
  | 'num_events'
  | 'threshold'
  | 'max_threshold'
  | 'min_threshold'
  | 'min_percentage'
  | 'max_percentage'
  | 'spike_height';

export const METRIC_AGG_TYPES = ['avg', 'max', 'min', 'sum', 'cardinality', 'value_count', 'median'] as const;

export function inferThresholdKey(doc: Record<string, unknown>): ThresholdKey {
  if ('num_events' in doc) return 'num_events';
  if ('max_threshold' in doc) return 'max_threshold';
  if ('min_threshold' in doc) return 'min_threshold';
  if ('min_percentage' in doc) return 'min_percentage';
  if ('max_percentage' in doc) return 'max_percentage';
  if ('spike_height' in doc) return 'spike_height';
  return 'threshold';
}

export function buildIndexCatalogOptions(rules: ElastAlertRuleSummary[]) {
  const m = new Map<string, { sub: string; count: number }>();
  for (const r of rules) {
    const idx = (r.index_pattern || '').trim();
    if (!idx) continue;
    const prev = m.get(idx);
    m.set(idx, { sub: prev?.sub || [r.team, r.system, r.module].filter(Boolean).join(' / '), count: (prev?.count || 0) + 1 });
  }
  return Array.from(m.entries())
    .map(([value, v]) => ({ value, sub: v.sub, count: v.count }))
    .sort((a, b) => b.count - a.count);
}

export function RuleSentencePill({
  label,
  active,
  dirty,
  empty,
  tone = 'teal',
  onClick,
}: {
  label: string;
  active: boolean;
  dirty?: boolean;
  empty?: boolean;
  tone?: 'blue' | 'teal' | 'red';
  onClick: () => void;
}) {
  const styles = {
    blue: 'border-[var(--brand-blue)]/35 bg-[var(--brand-blue-soft)] text-[var(--brand-blue)] hover:border-[var(--brand-blue)]',
    teal: 'border-[var(--brand-teal)]/35 bg-[var(--brand-teal-soft)] text-[var(--brand-teal)] hover:border-[var(--brand-teal)]',
    red: 'border-[var(--brand-red)]/35 bg-[var(--brand-red-soft)] text-[var(--brand-red)] hover:border-[var(--brand-red)]',
  };
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'lg-press mx-1 inline-flex max-w-full items-center gap-1.5 rounded-lg border px-2.5 py-0.5 align-baseline font-semibold transition-all cursor-pointer',
        styles[tone],
        empty && 'border-dashed opacity-85',
        active && 'ring-2 ring-[var(--accent)]/40 brightness-95',
      )}
    >
      <span className="truncate">{label}</span>
      {dirty && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--brand-red)]" title="已修改" />}
    </button>
  );
}
