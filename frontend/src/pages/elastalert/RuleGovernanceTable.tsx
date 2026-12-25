import { useEffect, useMemo, useState, type UIEventHandler } from 'react';
import { Activity, AlertTriangle, BellRing, ChevronLeft, ChevronRight, CopyPlus, FilterX, Moon, RefreshCw, Search } from 'lucide-react';

import { Badge, Button, Card, Input, NativeSelect } from '@/components/ui/primitives';
import { cn } from '@/lib/utils';
import { MultiSelectFilter } from './MultiSelectFilter';
import type { DailyStatsOverviewResponse, ElastAlertRuleSummary } from './types';

function SparkBars({ daily, highlight }: { daily?: Array<{ date: string; count: number }>; highlight?: boolean }) {
  const items = daily && daily.length > 0 ? daily : [];
  if (items.length === 0) return <span className="text-[10px] text-[var(--text-subtle)]">—</span>;
  const max = Math.max(1, ...items.map((d) => d.count));
  return (
    <div className="inline-flex h-5 items-end gap-[2px]" aria-label="近7日触发趋势">
      {items.map((d, i) => {
        const h = d.count === 0 ? 2 : Math.max(4, Math.round((d.count / max) * 18));
        const isLast = i === items.length - 1;
        return (
          <span
            key={d.date}
            title={`${d.date}：触发 ${d.count} 次`}
            style={{ height: `${h}px` }}
            className={cn(
              'w-1.5 rounded-t-[2px] transition-all',
              d.count === 0
                ? 'bg-[var(--border)]'
                : highlight
                  ? 'bg-[var(--brand-red)]'
                  : isLast
                    ? 'bg-[var(--brand-teal)]'
                    : 'bg-[var(--brand-blue)]/75',
            )}
          />
        );
      })}
    </div>
  );
}

export type RiskFilter =
  | 'high_sensitivity'
  | 'missing_notify'
  | 'fired_yesterday'
  | 'noisy_7d'
  | 'silent_7d'
  | 'has_errors';

export type RuleSortBy = 'path' | 'total_7d' | 'yesterday';

export interface RuleTableFilters {
  search: string;
  systemFilters: string[];
  personFilters: string[];
  typeFilters: string[];
  riskFilters: RiskFilter[];
  sortBy: RuleSortBy;
}

const DEFAULT_RULE_TABLE_FILTERS: RuleTableFilters = {
  search: '',
  systemFilters: [],
  personFilters: [],
  typeFilters: [],
  riskFilters: [],
  sortBy: 'total_7d',
};

interface Props {
  rules: ElastAlertRuleSummary[];
  loading?: boolean;
  statsOverview?: DailyStatsOverviewResponse;
  filters: RuleTableFilters;
  onFiltersChange: (updater: RuleTableFilters | ((prev: RuleTableFilters) => RuleTableFilters)) => void;
  onSyncStats?: () => void;
  syncingStats?: boolean;
  onOpenRule: (ruleId: string) => void;
  onCloneRule: (ruleId: string) => void;
  onOpenLogCreate: () => void;
  onContentScroll?: UIEventHandler<HTMLDivElement>;
}

export function RuleGovernanceTable({
  rules,
  loading,
  statsOverview,
  filters,
  onFiltersChange,
  onSyncStats,
  syncingStats,
  onOpenRule,
  onCloneRule,
  onContentScroll,
}: Props) {
  const { search, systemFilters, personFilters, typeFilters, riskFilters, sortBy } = filters;
  const updateFilters = (patch: Partial<RuleTableFilters>) => {
    onFiltersChange((prev) => ({ ...prev, ...patch }));
  };
  const toggleRiskFilter = (risk: RiskFilter) => {
    onFiltersChange((prev) => ({
      ...prev,
      riskFilters: prev.riskFilters.includes(risk)
        ? prev.riskFilters.filter((r) => r !== risk)
        : [...prev.riskFilters, risk],
    }));
  };
  const togglePersonFilter = (person: string) => {
    onFiltersChange((prev) => ({
      ...prev,
      personFilters: prev.personFilters.includes(person)
        ? prev.personFilters.filter((p) => p !== person)
        : [...prev.personFilters, person],
    }));
  };

  const facets = useMemo(() => {
    const sysCount = new Map<string, number>();
    const personCount = new Map<string, number>();
    const typeCount = new Map<string, number>();
    let highSens = 0;
    let missingNotify = 0;
    let silent7d = 0;

    for (const r of rules) {
      if (r.system) sysCount.set(r.system, (sysCount.get(r.system) || 0) + 1);
      if (r.rule_type) typeCount.set(r.rule_type, (typeCount.get(r.rule_type) || 0) + 1);
      for (const p of r.notify || []) personCount.set(p, (personCount.get(p) || 0) + 1);
      if (r.health_flags?.includes('high_sensitivity')) highSens++;
      if (r.health_flags?.includes('missing_notify')) missingNotify++;
      if ((r.stats?.total_7d ?? 0) === 0) silent7d++;
    }
    return {
      systems: Array.from(sysCount.entries()).sort((a, b) => b[1] - a[1]),
      people: Array.from(personCount.entries()).sort((a, b) => b[1] - a[1]),
      types: Array.from(typeCount.entries()).sort((a, b) => b[1] - a[1]),
      highSens,
      missingNotify,
      silent7d,
    };
  }, [rules]);

  const filtered = useMemo(() => {
    const kw = search.trim().toLowerCase();
    const list = rules.filter((r) => {
      if (systemFilters.length > 0 && !systemFilters.includes(r.system)) return false;
      if (personFilters.length > 0 && !(r.notify || []).some((p) => personFilters.includes(p))) return false;
      if (typeFilters.length > 0 && !typeFilters.includes(r.rule_type)) return false;
      for (const rf of riskFilters) {
        if (rf === 'high_sensitivity' && !(r.health_flags || []).includes('high_sensitivity')) return false;
        if (rf === 'missing_notify' && !(r.health_flags || []).includes('missing_notify')) return false;
        if (rf === 'fired_yesterday' && (r.stats?.yesterday ?? 0) <= 0) return false;
        if (rf === 'noisy_7d' && (r.stats?.total_7d ?? 0) < 10) return false;
        if (rf === 'silent_7d' && (r.stats?.total_7d ?? 0) > 0) return false;
        if (rf === 'has_errors' && (r.stats?.error_7d ?? 0) <= 0) return false;
      }
      if (kw) {
        const hay = [
          r.alert_subject, r.rule_name, r.system, r.team, r.module, r.cluster_name,
          r.index_pattern, r.normalized_path, r.filter_preview, ...(r.notify || []),
          r.is_ump ? 'ump' : '', r.is_im_notify ? 'im_notify' : '', r.ump_app || '',
        ].join(' ').toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    });
    if (sortBy === 'total_7d') {
      return [...list].sort((a, b) => (b.stats?.total_7d ?? 0) - (a.stats?.total_7d ?? 0) || (b.stats?.yesterday ?? 0) - (a.stats?.yesterday ?? 0));
    }
    if (sortBy === 'yesterday') {
      return [...list].sort((a, b) => (b.stats?.yesterday ?? 0) - (a.stats?.yesterday ?? 0) || (b.stats?.total_7d ?? 0) - (a.stats?.total_7d ?? 0));
    }
    return list;
  }, [rules, search, systemFilters, personFilters, typeFilters, riskFilters, sortBy]);

  const hasFilters = Boolean(
    search || systemFilters.length > 0 || personFilters.length > 0 || typeFilters.length > 0 || riskFilters.length > 0 || sortBy !== 'total_7d',
  );
  const clearFilters = () => {
    onFiltersChange({ ...DEFAULT_RULE_TABLE_FILTERS });
  };

  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  useEffect(() => {
    setPage(1);
  }, [search, systemFilters, personFilters, typeFilters, riskFilters, sortBy, pageSize, rules.length]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const pagedRules = useMemo(
    () => filtered.slice((safePage - 1) * pageSize, safePage * pageSize),
    [filtered, safePage, pageSize],
  );
  const pageNumbers = useMemo(() => {
    const start = Math.max(1, safePage - 2);
    const end = Math.min(totalPages, start + 4);
    const adjStart = Math.max(1, end - 4);
    return Array.from({ length: end - adjStart + 1 }, (_, i) => adjStart + i);
  }, [safePage, totalPages]);

  return (
    <div className="flex h-full flex-col overflow-hidden bg-transparent">
      {/* KPI & Daily Trigger Stats Ribbon */}
      <div className="grid shrink-0 grid-cols-2 gap-3 px-4 pt-2 pb-2.5 lg:grid-cols-4">
        <button
          type="button"
          onClick={() => updateFilters({ riskFilters: [] })}
          className={cn(
            'lg-card lg-hover-lift lg-press flex items-center justify-between rounded-2xl p-3.5 text-left transition-all cursor-pointer',
            riskFilters.length === 0 && 'ring-1 ring-[var(--brand-blue)]/40 bg-[var(--brand-blue-soft)]/45 dark:ring-sky-400/30',
          )}
        >
          <div className="min-w-0">
            <div className="text-[11px] leading-4 text-[var(--text-subtle)]">全部纳管规则</div>
            <div className="mt-1 flex items-baseline gap-2">
              <span className="text-xl leading-7 font-semibold tabular-nums text-[var(--text)]">{rules.length}</span>
              <span className="truncate text-xs text-[var(--text-muted)]">{facets.systems.length} 系统 · {facets.people.length} 人</span>
            </div>
          </div>
          <BellRing className="h-5 w-5 shrink-0 text-[var(--brand-blue)]" />
        </button>

        <button
          type="button"
          onClick={() => toggleRiskFilter('fired_yesterday')}
          className={cn(
            'lg-card lg-hover-lift lg-press flex items-center justify-between gap-2 rounded-2xl p-3.5 text-left transition-all cursor-pointer',
            riskFilters.includes('fired_yesterday') && 'ring-1 ring-[var(--brand-teal)]/45 bg-[var(--brand-teal-soft)]/50',
          )}
        >
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 text-[11px] leading-4 text-[var(--text-subtle)]">
              <span>昨日告警触发</span>
              {statsOverview?.has_data && <span className="font-mono text-[10px] text-[var(--brand-teal)]">7日 {statsOverview.window_triggers}</span>}
            </div>
            <div className="mt-1 flex items-baseline gap-2">
              <span className="text-xl leading-7 font-semibold tabular-nums text-[var(--text)]">{statsOverview?.has_data ? statsOverview.yesterday_triggers : '—'}</span>
              <span className="truncate text-xs text-[var(--text-muted)]">
                {statsOverview?.has_data ? `今日 ${statsOverview.today_triggers} · 活跃 ${statsOverview.active_rules_count} 条` : '点刷新同步 writeback'}
              </span>
            </div>
          </div>
          {statsOverview?.has_data ? (
            <SparkBars daily={statsOverview.daily_totals} />
          ) : (
            <Activity className="h-5 w-5 shrink-0 text-[var(--brand-teal)]" />
          )}
        </button>

        <button
          type="button"
          onClick={() => toggleRiskFilter('silent_7d')}
          className={cn(
            'lg-card lg-hover-lift lg-press flex items-center justify-between rounded-2xl p-3.5 text-left transition-all cursor-pointer',
            riskFilters.includes('silent_7d') && 'ring-1 ring-[var(--brand-blue)]/40 bg-[var(--brand-blue-soft)]/50',
          )}
        >
          <div className="min-w-0">
            <div className="text-[11px] leading-4 text-[var(--text-subtle)]">近 7 日零触发休眠</div>
            <div className="mt-1 flex items-baseline gap-1.5">
              <span className="text-xl leading-7 font-semibold tabular-nums text-[var(--text)]">
                {statsOverview?.has_data ? facets.silent7d : '—'}
              </span>
              {statsOverview?.has_data && (
                <span className="text-xs text-[var(--text-muted)]">/ {rules.length}</span>
              )}
            </div>
          </div>
          <Moon className="h-5 w-5 shrink-0 text-[var(--text-subtle)]" />
        </button>

        <button
          type="button"
          onClick={() => toggleRiskFilter('high_sensitivity')}
          className={cn(
            'lg-card lg-hover-lift lg-press flex items-center justify-between rounded-2xl p-3.5 text-left transition-all cursor-pointer',
            riskFilters.includes('high_sensitivity') && 'ring-1 ring-[var(--brand-red)]/45 bg-[var(--brand-red-soft)]/55',
          )}
        >
          <div className="min-w-0">
            <div className="text-[11px] leading-4 text-[var(--text-subtle)]">高敏防风暴提醒 (1m/1次无静默)</div>
            <div className="mt-1 text-xl leading-7 font-semibold tabular-nums text-[var(--brand-red)]">{facets.highSens}</div>
          </div>
          <AlertTriangle className="h-5 w-5 shrink-0 text-[var(--brand-red)]" />
        </button>
      </div>

      {/* Facet Filter Bar */}
      <div className="lg-pill mx-4 mb-2 flex shrink-0 flex-wrap items-center gap-2 rounded-2xl px-3 py-2">
        <div className="relative min-w-40 max-w-sm flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-[var(--text-subtle)]" />
          <Input value={search} onChange={(e) => updateFilters({ search: e.target.value })} placeholder="搜索告警标题、系统、索引、通知人..." className="h-8 pl-8 text-xs" />
        </div>
        <MultiSelectFilter
          ariaLabel="按系统筛选"
          placeholder={`全部系统 (${facets.systems.length})`}
          options={facets.systems.map(([sys, cnt]) => ({ value: sys, label: sys, count: cnt }))}
          selected={systemFilters}
          onChange={(next) => updateFilters({ systemFilters: next })}
          className="min-w-32 max-w-40 flex-1"
        />
        <MultiSelectFilter
          ariaLabel="按通知人检索"
          placeholder={`按通知人检索 (${facets.people.length})`}
          options={facets.people.map(([p, cnt]) => ({ value: p, label: p, count: cnt }))}
          selected={personFilters}
          onChange={(next) => updateFilters({ personFilters: next })}
          className="min-w-32 max-w-40 flex-1"
        />
        <MultiSelectFilter
          ariaLabel="按规则类型筛选"
          placeholder="全部类型"
          options={facets.types.map(([t, cnt]) => ({ value: t, label: t, count: cnt }))}
          selected={typeFilters}
          onChange={(next) => updateFilters({ typeFilters: next })}
          className="min-w-28 max-w-36 flex-1"
        />
        <NativeSelect aria-label="触发热度与排序" value={sortBy} onChange={(e) => updateFilters({ sortBy: e.target.value as RuleSortBy })} className="h-8 w-36 text-xs">
          <option value="total_7d">按 7 日触发倒序</option>
          <option value="yesterday">按昨日触发倒序</option>
          <option value="path">按文件路径排序</option>
        </NativeSelect>
        {onSyncStats && (
          <Button variant="outline" size="sm" onClick={onSyncStats} disabled={syncingStats} title="从生产 Gateway 零侵入聚合 writeback_index 每日触发数据">
            <RefreshCw className={cn('h-3.5 w-3.5', syncingStats && 'animate-spin')} />刷新触发统计
          </Button>
        )}
        <Button variant="ghost" size="sm" className="w-28 shrink-0 justify-center whitespace-nowrap px-1 tabular-nums"
          disabled={!hasFilters} onClick={clearFilters}>
          <FilterX className="h-3.5 w-3.5" />清空 ({filtered.length}/{rules.length})
        </Button>
      </div>

      {/* High-Density Business Rule Table */}
      <div className="flex-1 overflow-y-auto px-4 py-2" onScroll={onContentScroll}>
        {loading ? (
          <Card className="divide-y divide-[var(--border)] overflow-hidden">
            {Array.from({ length: 6 }).map((_, idx) => (
              <div key={idx} className="flex items-center justify-between gap-4 px-4 py-3">
                <div className="h-4 w-48 animate-pulse rounded bg-[var(--surface-muted)]" />
                <div className="h-4 w-40 animate-pulse rounded bg-[var(--surface-muted)]" />
                <div className="h-4 w-28 animate-pulse rounded bg-[var(--surface-muted)]" />
                <div className="h-4 w-24 animate-pulse rounded bg-[var(--surface-muted)]" />
              </div>
            ))}
          </Card>
        ) : filtered.length === 0 ? (
          <Card className="py-14 text-center text-xs text-[var(--text-muted)]">没有匹配的告警规则，请调整筛选条件或同步数据。</Card>
        ) : (
          <Card className="overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-[var(--border)]/60 bg-[#00447C]/[0.045] text-[11px] font-semibold text-[var(--text-muted)] dark:bg-white/[0.045]">
                    <th className="px-3.5 py-2.5">告警标题与业务归属</th>
                    <th className="px-3 py-2.5">监控索引与过滤摘要</th>
                    <th className="px-3 py-2.5">触发条件</th>
                    <th className="px-3 py-2.5">昨日 / 7 日触发</th>
                    <th className="px-3 py-2.5">通知接收人</th>
                    <th className="px-3.5 py-2.5 text-right">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border)]">
                  {pagedRules.map((r) => (
                    <tr
                      key={r.id}
                      onClick={() => onOpenRule(r.id)}
                      className="cursor-pointer transition-colors hover:bg-[var(--accent-soft)]/35"
                    >
                      <td className="max-w-[205px] px-3.5 py-2.5">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate font-semibold text-[var(--text)]">{r.alert_subject || r.rule_name}</span>
                          {r.is_ump && <Badge tone="accent">{r.ump_app ? `UMP · ${r.ump_app}` : 'UMP'}</Badge>}
                          {r.health_flags?.includes('high_sensitivity') && <Badge tone="danger">高敏</Badge>}
                          {r.health_flags?.includes('missing_notify') && <Badge tone="warning">缺通知人</Badge>}
                        </div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-subtle)]">
                          {r.system && <span className="font-medium text-[var(--brand-blue)]">{r.system}</span>}
                          {r.module && <span>· {r.module}</span>}
                          {r.team && <span>· {r.team}</span>}
                        </div>
                      </td>
                      <td className="max-w-[215px] px-3 py-2.5">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate font-mono text-[11px] font-medium text-[var(--text)]">{r.index_pattern}</span>
                          {r.cluster_name && (
                            <span className="shrink-0 rounded bg-[var(--brand-blue-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--brand-blue)]" title={r.cluster_name}>
                              {r.cluster_name.length > 8 ? `${r.cluster_name.slice(0, 8)}…` : r.cluster_name}
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 truncate font-mono text-[10.5px] text-[var(--text-subtle)]" title={r.filter_preview}>
                          {r.filter_preview || '*'}
                        </div>
                      </td>
                      <td className="max-w-[170px] px-3 py-2.5">
                        <div className="truncate font-medium text-[var(--text)]" title={r.trigger_summary || r.rule_type}>{r.trigger_summary || r.rule_type}</div>
                        <div className="mt-0.5 font-mono text-[10px] text-[var(--text-subtle)]">{r.rule_type}</div>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5">
                        {statsOverview?.has_data && r.stats ? (
                          <div className="flex items-center gap-2">
                            <SparkBars daily={r.stats.daily} highlight={r.stats.total_7d >= 20} />
                            <div className="text-[11px] leading-tight">
                              <div className="flex items-center gap-1 font-mono">
                                <span className={r.stats.yesterday > 0 ? 'font-semibold text-[var(--brand-red)]' : 'text-[var(--text-subtle)]'}>昨 {r.stats.yesterday}</span>
                                <span className="text-[var(--text-subtle)]">/</span>
                                <span className={r.stats.total_7d > 0 ? 'font-medium text-[var(--text)]' : 'text-[var(--text-subtle)]'}>7日 {r.stats.total_7d}</span>
                              </div>
                              <div className="mt-0.5 flex items-center gap-1 text-[10px]">
                                {r.stats.total_7d === 0 && <span className="text-[var(--text-subtle)]">休眠</span>}
                                {r.stats.total_7d >= 20 && <span className="font-semibold text-[var(--brand-red)]">高频</span>}
                                {r.stats.error_7d > 0 && <span className="font-semibold text-[var(--danger)]">报错 {r.stats.error_7d}</span>}
                              </div>
                            </div>
                          </div>
                        ) : (
                          <span className="text-[11px] text-[var(--text-subtle)]">待同步</span>
                        )}
                      </td>
                      <td className="max-w-[160px] px-3 py-2.5" onClick={(e) => e.stopPropagation()}>
                        <div className="flex flex-wrap gap-1">
                          {(r.notify || []).slice(0, 4).map((p) => (
                            <button
                              key={p}
                              type="button"
                              onClick={() => togglePersonFilter(p)}
                              className={cn(
                                'rounded-md px-1.5 py-0.5 font-mono text-[10.5px] transition-colors',
                                personFilters.includes(p)
                                  ? 'bg-[var(--brand-blue)] text-white'
                                  : 'bg-[var(--surface-muted)] text-[var(--text-muted)] hover:bg-[var(--brand-teal-soft)] hover:text-[var(--brand-teal)]',
                              )}
                            >
                              {p}
                            </button>
                          ))}
                          {(r.notify || []).length > 4 && (
                            <span className="px-1 text-[10.5px] text-[var(--text-subtle)]">+{(r.notify || []).length - 4}</span>
                          )}
                        </div>
                      </td>
                      <td className="whitespace-nowrap px-4 py-2.5 text-right" onClick={(e) => e.stopPropagation()}>
                        <div className="inline-flex items-center gap-1">
                          <Button variant="ghost" size="icon" title="按此句裂变克隆新规则" aria-label="按句克隆" onClick={() => onCloneRule(r.id)}>
                            <CopyPlus className="h-3.5 w-3.5 text-[var(--brand-teal)]" />
                          </Button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border)]/60 bg-white/25 px-4 py-2.5 text-xs text-[var(--text-muted)] dark:bg-white/[0.03]">
              <div className="flex items-center gap-2">
                <span>
                  共 <strong className="text-[var(--text)]">{filtered.length}</strong> 条规则 · 第 {safePage}/{totalPages} 页
                </span>
                <div className="w-24">
                  <NativeSelect
                    aria-label="每页条数"
                    value={String(pageSize)}
                    onChange={(e) => setPageSize(Number(e.target.value) || 20)}
                    className="h-7 text-xs"
                  >
                    <option value="20">20 条/页</option>
                    <option value="50">50 条/页</option>
                    <option value="100">100 条/页</option>
                  </NativeSelect>
                </div>
              </div>
              {totalPages > 1 && (
                <div className="flex items-center gap-1">
                  <Button variant="outline" size="sm" disabled={safePage <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))} aria-label="上一页">
                    <ChevronLeft className="h-3.5 w-3.5" />
                  </Button>
                  {pageNumbers.map((pn) => (
                    <Button
                      key={pn}
                      variant={pn === safePage ? 'primary' : 'ghost'}
                      size="sm"
                      onClick={() => setPage(pn)}
                      className="min-w-7 px-2"
                    >
                      {pn}
                    </Button>
                  ))}
                  <Button variant="outline" size="sm" disabled={safePage >= totalPages} onClick={() => setPage((p) => Math.min(totalPages, p + 1))} aria-label="下一页">
                    <ChevronRight className="h-3.5 w-3.5" />
                  </Button>
                </div>
              )}
            </div>
          </Card>
        )}
      </div>
    </div>
  );
}
