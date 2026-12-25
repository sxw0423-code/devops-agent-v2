import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Eye,
  FilterX,
  Inbox,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  XCircle,
} from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/api/client';
import { UnifiedDiffView } from '@/components/cards/CardRenderer';
import { useScrolledHeader } from '@/components/ui/LiquidGlass';
import { Badge, Button, Card, Field, Input, NativeSelect, Sheet } from '@/components/ui/primitives';
import { useAuth } from '@/hooks/useAuth';
import { cn, formatTime } from '@/lib/utils';
import { MultiSelectFilter } from '@/pages/elastalert/MultiSelectFilter';

export interface ApprovalItem {
  id: string;
  domain: string;
  action: string;
  title: string;
  target_ref: string;
  reason: string;
  status: string;
  requester: string;
  approver?: string | null;
  version: number;
  preview_digest?: string;
  diff_summary?: {
    unified_diff?: string;
    semantic_diff?: Array<{ op?: string; path?: string; field?: string; before?: unknown; after?: unknown }>;
    simulation?: { risk_level?: string; total_hits?: number; advice?: string } | null;
  };
  result?: (Record<string, unknown> & { rollback_attempt?: { message?: string } }) | null;
  can_review?: boolean;
  can_delete?: boolean;
  created_at: string;
}

type ApprovalSortBy = 'created_desc' | 'pending_first' | 'created_asc';

const DOMAIN_LABELS: Record<string, string> = {
  elastalert: 'ElastAlert',
  host_ops: '主机运维',
  nginx: 'Nginx',
};

const STATUS_META: Record<string, { label: string; tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' }> = {
  pending: { label: '待审批', tone: 'warning' },
  applying: { label: '执行中', tone: 'accent' },
  applied: { label: '已生效', tone: 'success' },
  rejected: { label: '已驳回', tone: 'danger' },
  failed: { label: '执行失败', tone: 'danger' },
  rolled_back: { label: '已回滚', tone: 'neutral' },
};

const STATUS_ORDER = ['pending', 'applying', 'applied', 'rejected', 'failed', 'rolled_back'];

function domainLabel(domain: string): string {
  return DOMAIN_LABELS[domain] || domain;
}

function executionWarning(item: ApprovalItem | null): string {
  const warnings = item?.result?.warnings;
  return [item?.result?.rollback_attempt?.message, ...(Array.isArray(warnings) ? warnings : [])]
    .filter(w => typeof w === 'string').join(' ');
}

export function ApprovalsPage() {
  const qc = useQueryClient();
  const { user } = useAuth();
  const { scrolled, onScroll } = useScrolledHeader();
  const [search, setSearch] = useState('');
  const [domainFilters, setDomainFilters] = useState<string[]>([]);
  const [statusFilters, setStatusFilters] = useState<string[]>([]);
  const [requesterFilters, setRequesterFilters] = useState<string[]>([]);
  const [sortBy, setSortBy] = useState<ApprovalSortBy>('created_desc');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [selected, setSelected] = useState<ApprovalItem | null>(null);
  const selectedWarning = executionWarning(selected);
  const [deleteTarget, setDeleteTarget] = useState<ApprovalItem | null>(null);
  const [comment, setComment] = useState('');

  const { data: items = [], isPending, isFetching, refetch } = useQuery({
    queryKey: ['approvals'],
    queryFn: () => apiFetch<ApprovalItem[]>('/api/v2/approvals?limit=500'),
  });

  const refreshAll = (updated?: ApprovalItem | null) => {
    qc.invalidateQueries({ queryKey: ['approvals'] });
    qc.invalidateQueries({ queryKey: ['settings-health'] });
    qc.invalidateQueries({ queryKey: ['elastalert-rules'] });
    qc.invalidateQueries({ queryKey: ['nginx-instances'] });
    qc.invalidateQueries({ queryKey: ['nginx-topology'] });
    qc.invalidateQueries({ queryKey: ['nginx-history'] });
    if (updated !== undefined) setSelected(updated);
    setComment('');
  };

  const showExecutionResult = (res: ApprovalItem) => {
    refreshAll(selected?.id === res.id ? res : undefined);
    const title = res.status === 'rolled_back' ? '已回滚' : '审批通过，变更已生效';
    const warning = executionWarning(res);
    if (warning) toast.warning(title, { description: warning });
    else toast.success(title);
  };

  const approveMut = useMutation({
    mutationFn: (item: ApprovalItem) =>
      apiFetch<ApprovalItem>(`/api/v2/approvals/${item.id}/approve`, {
        method: 'POST',
        body: JSON.stringify({ expected_version: item.version, comment: comment.trim() || '审批通过并执行' }),
      }),
    onSuccess: showExecutionResult,
    onError: (e: Error) => toast.error(e.message),
  });

  const rejectMut = useMutation({
    mutationFn: (item: ApprovalItem) =>
      apiFetch<ApprovalItem>(`/api/v2/approvals/${item.id}/reject`, {
        method: 'POST',
        body: JSON.stringify({ expected_version: item.version, comment: comment.trim() || '审批人拒绝' }),
      }),
    onSuccess: (res) => {
      refreshAll(selected?.id === res.id ? res : undefined);
      toast.success('已拒绝该变更提案');
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const rollbackMut = useMutation({
    mutationFn: (item: ApprovalItem) =>
      apiFetch<ApprovalItem>(`/api/v2/approvals/${item.id}/rollback`, {
        method: 'POST',
        body: JSON.stringify({ expected_version: item.version, comment: comment.trim() || '一键回滚变更' }),
      }),
    onSuccess: showExecutionResult,
    onError: async (e: Error, item) => {
      toast.error(e.message);
      qc.invalidateQueries({ queryKey: ['nginx-topology'] });
      const { data } = await refetch();
      const latest = data?.find(row => row.id === item.id);
      if (latest) setSelected(current => current?.id === item.id ? latest : current);
    },
  });

  const deleteMut = useMutation({
    mutationFn: (item: ApprovalItem) =>
      apiFetch<{ ok: boolean; id: string }>(`/api/v2/approvals/${item.id}`, { method: 'DELETE' }),
    onSuccess: (_res, item) => {
      setDeleteTarget(null);
      refreshAll(selected?.id === item.id ? null : undefined);
      toast.success('审批记录已删除');
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const busy = approveMut.isPending || rejectMut.isPending || rollbackMut.isPending || deleteMut.isPending;

  const facets = useMemo(() => {
    const domCount = new Map<string, number>();
    const stCount = new Map<string, number>();
    const reqCount = new Map<string, number>();
    let pending = 0;
    let applied = 0;
    let rejectedOrFailed = 0;

    for (const a of items) {
      if (a.domain) domCount.set(a.domain, (domCount.get(a.domain) || 0) + 1);
      if (a.status) stCount.set(a.status, (stCount.get(a.status) || 0) + 1);
      if (a.requester) reqCount.set(a.requester, (reqCount.get(a.requester) || 0) + 1);
      if (a.status === 'pending') pending++;
      if (a.status === 'applied') applied++;
      if (a.status === 'rejected' || a.status === 'failed') rejectedOrFailed++;
    }
    return {
      domains: Array.from(domCount.entries()).sort((a, b) => b[1] - a[1]),
      statuses: STATUS_ORDER.filter((s) => stCount.has(s)).map((s) => [s, stCount.get(s) || 0] as const),
      requesters: Array.from(reqCount.entries()).sort((a, b) => b[1] - a[1]),
      pending,
      applied,
      rejectedOrFailed,
    };
  }, [items]);

  const filtered = useMemo(() => {
    const kw = search.trim().toLowerCase();
    const list = items.filter((a) => {
      if (domainFilters.length > 0 && !domainFilters.includes(a.domain)) return false;
      if (statusFilters.length > 0 && !statusFilters.includes(a.status)) return false;
      if (requesterFilters.length > 0 && !requesterFilters.includes(a.requester)) return false;
      if (kw) {
        const hay = [
          a.id, a.title, a.domain, domainLabel(a.domain), a.action,
          a.target_ref, a.reason, a.requester, a.approver || '',
          STATUS_META[a.status]?.label || a.status,
        ].join(' ').toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    });
    if (sortBy === 'pending_first') {
      return [...list].sort((a, b) => {
        const ap = a.status === 'pending' ? 0 : 1;
        const bp = b.status === 'pending' ? 0 : 1;
        if (ap !== bp) return ap - bp;
        return b.created_at.localeCompare(a.created_at);
      });
    }
    if (sortBy === 'created_asc') {
      return [...list].sort((a, b) => a.created_at.localeCompare(b.created_at));
    }
    return [...list].sort((a, b) => b.created_at.localeCompare(a.created_at));
  }, [items, search, domainFilters, statusFilters, requesterFilters, sortBy]);

  useEffect(() => {
    setPage(1);
  }, [search, domainFilters, statusFilters, requesterFilters, sortBy, pageSize, items.length]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const pagedItems = useMemo(
    () => filtered.slice((safePage - 1) * pageSize, safePage * pageSize),
    [filtered, safePage, pageSize],
  );
  const pageNumbers = useMemo(() => {
    const start = Math.max(1, safePage - 2);
    const end = Math.min(totalPages, start + 4);
    const adjStart = Math.max(1, end - 4);
    return Array.from({ length: end - adjStart + 1 }, (_, i) => adjStart + i);
  }, [safePage, totalPages]);

  const hasFilters = Boolean(
    search || domainFilters.length > 0 || statusFilters.length > 0 || requesterFilters.length > 0 || sortBy !== 'created_desc',
  );
  const clearFilters = () => {
    setSearch('');
    setDomainFilters([]);
    setStatusFilters([]);
    setRequesterFilters([]);
    setSortBy('created_desc');
  };
  const toggleRequester = (reqName: string) => {
    setRequesterFilters((prev) => (prev.includes(reqName) ? prev.filter((r) => r !== reqName) : [...prev, reqName]));
  };

  const sameSet = (a: string[], b: string[]) => a.length === b.length && b.every((x) => a.includes(x));
  const toggleKpiStatus = (target: string[]) => {
    setStatusFilters((prev) => (sameSet(prev, target) ? [] : target));
  };

  return (
    <div className="flex h-full flex-col overflow-hidden bg-transparent">
      {/* Floating Liquid Glass Header */}
      <header
        className={cn(
          'lg-chrome lg-lens-refract mx-4 mt-3 mb-2 flex min-h-[52px] shrink-0 flex-wrap items-center justify-between gap-2 rounded-2xl px-4 py-2 transition-shadow',
          scrolled && 'lg-header-scrolled',
        )}
      >
        <div className="flex items-center gap-2">
          <Inbox className="h-[18px] w-[18px] shrink-0 text-[var(--brand-blue)]" />
          <h1 className="text-[15px] leading-6 font-semibold tracking-tight text-[var(--text)]">统一审批中心</h1>
          <Badge tone={facets.pending > 0 ? 'warning' : 'neutral'}>待审批 {facets.pending}</Badge>
        </div>
        <Button variant="outline" size="sm" onClick={() => refetch()} disabled={isFetching}>
          <RefreshCw className={cn('h-3.5 w-3.5', isFetching && 'animate-spin')} />刷新
        </Button>
      </header>

      {/* KPI Ribbon */}
      <div className="grid shrink-0 grid-cols-2 gap-3 px-4 pt-2 pb-2 lg:grid-cols-4">
        <button
          type="button"
          onClick={() => setStatusFilters([])}
          className={cn(
            'lg-card lg-hover-lift lg-press flex items-center justify-between rounded-2xl p-3.5 text-left transition-all cursor-pointer',
            statusFilters.length === 0 && 'ring-1 ring-[var(--brand-blue)]/40 bg-[var(--brand-blue-soft)]/35 dark:bg-[var(--brand-blue)]/18 dark:ring-sky-400/35',
          )}
        >
          <div className="min-w-0">
            <div className="text-[11px] leading-4 text-[var(--text-subtle)]">全部审批单</div>
            <div className="mt-1 flex items-baseline gap-2">
              <span className="text-xl leading-7 font-semibold tabular-nums text-[var(--text)]">{items.length}</span>
              <span className="truncate text-xs text-[var(--text-muted)]">{facets.domains.length} 领域 · {facets.requesters.length} 人</span>
            </div>
          </div>
          <Inbox className="h-5 w-5 shrink-0 text-[var(--brand-blue)]" />
        </button>

        <button
          type="button"
          onClick={() => toggleKpiStatus(['pending'])}
          className={cn(
            'lg-card lg-hover-lift lg-press flex items-center justify-between rounded-2xl p-3.5 text-left transition-all cursor-pointer',
            sameSet(statusFilters, ['pending']) && 'ring-1 ring-amber-500/45 bg-amber-500/12 dark:bg-amber-950/35',
          )}
        >
          <div className="min-w-0">
            <div className="text-[11px] leading-4 text-[var(--text-subtle)]">待审批</div>
            <div className="mt-1 text-xl leading-7 font-semibold tabular-nums text-amber-600 dark:text-amber-400">{facets.pending}</div>
          </div>
          <Clock className="h-5 w-5 shrink-0 text-amber-500" />
        </button>

        <button
          type="button"
          onClick={() => toggleKpiStatus(['applied'])}
          className={cn(
            'lg-card lg-hover-lift lg-press flex items-center justify-between rounded-2xl p-3.5 text-left transition-all cursor-pointer',
            sameSet(statusFilters, ['applied']) && 'ring-1 ring-[var(--brand-teal)]/45 bg-[var(--brand-teal-soft)]/50',
          )}
        >
          <div className="min-w-0">
            <div className="text-[11px] leading-4 text-[var(--text-subtle)]">已生效</div>
            <div className="mt-1 text-xl leading-7 font-semibold tabular-nums text-[var(--brand-teal)]">{facets.applied}</div>
          </div>
          <CheckCircle2 className="h-5 w-5 shrink-0 text-[var(--brand-teal)]" />
        </button>

        <button
          type="button"
          onClick={() => toggleKpiStatus(['rejected', 'failed'])}
          className={cn(
            'lg-card lg-hover-lift lg-press flex items-center justify-between rounded-2xl p-3.5 text-left transition-all cursor-pointer',
            sameSet(statusFilters, ['rejected', 'failed']) && 'ring-1 ring-[var(--brand-red)]/45 bg-[var(--brand-red-soft)]/55',
          )}
        >
          <div className="min-w-0">
            <div className="text-[11px] leading-4 text-[var(--text-subtle)]">已驳回 / 执行失败</div>
            <div className="mt-1 text-xl leading-7 font-semibold tabular-nums text-[var(--brand-red)]">{facets.rejectedOrFailed}</div>
          </div>
          <AlertTriangle className="h-5 w-5 shrink-0 text-[var(--brand-red)]" />
        </button>
      </div>

      {/* Facet Filter Bar */}
      <div className="shrink-0 px-4 py-1.5">
        <div className="lg-pill flex flex-wrap items-center gap-2 rounded-2xl px-3 py-2">
          <div className="relative min-w-56 max-w-sm flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-[var(--text-subtle)]" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索标题、审批单号、目标对象、提案人、事由..."
              className="h-8 pl-8 text-xs"
            />
          </div>
          <MultiSelectFilter
            ariaLabel="按领域筛选"
            placeholder={`全部领域 (${facets.domains.length})`}
            options={facets.domains.map(([d, cnt]) => ({ value: d, label: domainLabel(d), count: cnt }))}
            selected={domainFilters}
            onChange={setDomainFilters}
            className="w-36"
          />
          <MultiSelectFilter
            ariaLabel="按状态筛选"
            placeholder="全部状态"
            options={facets.statuses.map(([s, cnt]) => ({ value: s, label: STATUS_META[s]?.label || s, count: cnt }))}
            selected={statusFilters}
            onChange={setStatusFilters}
            className="w-36"
          />
          <MultiSelectFilter
            ariaLabel="按提案人筛选"
            placeholder={`全部提案人 (${facets.requesters.length})`}
            options={facets.requesters.map(([u, cnt]) => ({ value: u, label: u, count: cnt }))}
            selected={requesterFilters}
            onChange={setRequesterFilters}
            className="w-40"
          />
          <NativeSelect
            aria-label="排序方式"
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as ApprovalSortBy)}
            className="h-8 w-36 text-xs"
          >
            <option value="created_desc">按提交时间倒序</option>
            <option value="pending_first">待审批优先</option>
            <option value="created_asc">按提交时间正序</option>
          </NativeSelect>
          {hasFilters && (
            <Button variant="ghost" size="sm" onClick={clearFilters}>
              <FilterX className="h-3.5 w-3.5" />清空 ({filtered.length}/{items.length})
            </Button>
          )}
        </div>
      </div>

      {/* Paginated Approval Table */}
      <div onScroll={onScroll} className="flex-1 overflow-y-auto px-4 pt-1.5 pb-4">
        {isPending ? (
          <Card className="divide-y divide-[var(--border)] overflow-hidden">
            {Array.from({ length: 5 }).map((_, idx) => (
              <div key={idx} className="flex items-center justify-between gap-4 px-4 py-3">
                <div className="h-4 w-56 animate-pulse rounded bg-[var(--surface-muted)]" />
                <div className="h-4 w-28 animate-pulse rounded bg-[var(--surface-muted)]" />
                <div className="h-4 w-36 animate-pulse rounded bg-[var(--surface-muted)]" />
                <div className="h-4 w-28 animate-pulse rounded bg-[var(--surface-muted)]" />
              </div>
            ))}
          </Card>
        ) : filtered.length === 0 ? (
          <Card className="py-16 text-center">
            <Inbox className="mx-auto mb-2.5 h-8 w-8 text-[var(--text-subtle)]" />
            <div className="text-xs font-medium text-[var(--text-muted)]">
              {items.length === 0 ? '当前暂无可见审批单' : '没有匹配的审批单，请调整搜索或筛选条件'}
            </div>
          </Card>
        ) : (
          <Card className="overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-[var(--border)]/70 bg-[#00447C]/[0.045] text-[11px] font-semibold text-[var(--text-muted)] dark:bg-white/[0.045]">
                    <th className="px-3.5 py-2.5">审批单与变更事由</th>
                    <th className="px-3 py-2.5">领域 / 动作</th>
                    <th className="px-3 py-2.5">目标对象</th>
                    <th className="px-3 py-2.5">提案人 / 审批人</th>
                    <th className="px-3 py-2.5">提交时间</th>
                    <th className="px-3.5 py-2.5 text-right">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border)]">
                  {pagedItems.map((a) => {
                    const st = STATUS_META[a.status] || { label: a.status, tone: 'neutral' as const };
                    return (
                      <tr
                        key={a.id}
                        onClick={() => setSelected(a)}
                        className="cursor-pointer transition-colors hover:bg-[var(--accent-soft)]/35"
                      >
                        <td className="max-w-[280px] px-3.5 py-2.5">
                          <div className="flex items-center gap-1.5">
                            <Badge tone={st.tone} className="shrink-0 whitespace-nowrap">{st.label}</Badge>
                            <span className="min-w-0 truncate font-semibold text-[var(--text)]" title={a.title}>{a.title}</span>
                          </div>
                          <div className="mt-0.5 flex items-center gap-2 text-[11px] text-[var(--text-subtle)]">
                            <span className="shrink-0 font-mono text-[10px]">{a.id} · v{a.version}</span>
                            {a.reason && <span className="truncate" title={a.reason}>· {a.reason}</span>}
                          </div>
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5">
                          <div className="flex items-center gap-1.5">
                            <Badge tone="accent">{domainLabel(a.domain)}</Badge>
                            <Badge tone="neutral">{a.action}</Badge>
                          </div>
                        </td>
                        <td className="max-w-[180px] px-3 py-2.5">
                          <div className="truncate font-mono text-[11px] text-[var(--text)]" title={a.target_ref || '-'}>
                            {a.target_ref || '—'}
                          </div>
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5" onClick={(e) => e.stopPropagation()}>
                          <div className="flex flex-col gap-0.5">
                            <button
                              type="button"
                              onClick={() => toggleRequester(a.requester)}
                              className={cn(
                                'w-fit rounded-md px-1.5 py-0.5 font-mono text-[10.5px] transition-colors',
                                requesterFilters.includes(a.requester)
                                  ? 'bg-[var(--brand-blue)] text-white'
                                  : 'bg-[var(--surface-muted)] text-[var(--text-muted)] hover:bg-[var(--brand-teal-soft)] hover:text-[var(--brand-teal)]',
                              )}
                            >
                              {a.requester}
                            </button>
                            {a.approver && (
                              <span className="text-[10.5px] text-[var(--text-subtle)]">审批：{a.approver}</span>
                            )}
                          </div>
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 font-mono text-[11px] text-[var(--text-muted)]">
                          {formatTime(a.created_at)}
                        </td>
                        <td className="whitespace-nowrap px-3.5 py-2.5 text-right" onClick={(e) => e.stopPropagation()}>
                          <div className="inline-flex items-center justify-end gap-1">
                            <Button variant="ghost" size="icon" title="查看详情 / Diff" aria-label={`查看 ${a.title}`} onClick={() => setSelected(a)}>
                              <Eye className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                            </Button>
                            {a.status === 'pending' && a.can_review !== false && (
                              <>
                                <Button size="sm" disabled={busy} onClick={() => approveMut.mutate(a)}>
                                  <CheckCircle2 className="h-3.5 w-3.5" />通过
                                </Button>
                                <Button variant="outline" size="sm" disabled={busy} onClick={() => rejectMut.mutate(a)}>
                                  <XCircle className="h-3.5 w-3.5 text-[var(--danger)]" />拒绝
                                </Button>
                              </>
                            )}
                            {a.status === 'applied' && (a.domain === 'elastalert' || a.domain === 'nginx') && a.can_review !== false && (
                              <Button variant="outline" size="sm" disabled={busy} onClick={() => rollbackMut.mutate(a)}>
                                <RotateCcw className="h-3.5 w-3.5 text-[var(--brand-red)]" />回滚
                              </Button>
                            )}
                            {a.can_delete && (
                              <Button
                                variant="ghost"
                                size="icon"
                                disabled={busy}
                                title="删除审批记录"
                                aria-label={`删除 ${a.title}`}
                                onClick={() => setDeleteTarget(a)}
                              >
                                <Trash2 className="h-3.5 w-3.5 text-[var(--danger)]" />
                              </Button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border)]/65 bg-white/25 px-4 py-2.5 text-xs text-[var(--text-muted)] dark:bg-white/[0.03]">
              <div className="flex items-center gap-2">
                <span>
                  共 <strong className="text-[var(--text)]">{filtered.length}</strong> 条审批单 · 第 {safePage}/{totalPages} 页
                </span>
                <div className="w-28">
                  <NativeSelect
                    aria-label="每页条数"
                    value={String(pageSize)}
                    onChange={(e) => setPageSize(Number(e.target.value) || 20)}
                    className="h-7 text-xs"
                  >
                    <option value="10">10 条/页</option>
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

      {/* Detail / Diff Sheet */}
      <Sheet
        open={Boolean(selected)}
        onClose={() => setSelected(null)}
        title={selected?.title || '审批单详情'}
        description={selected ? `${selected.id} · ${selected.target_ref || '-'} · 版本 v${selected.version}` : ''}
        widthClass="max-w-2xl"
        footer={
          selected && (
            <>
              <Button variant="ghost" onClick={() => setSelected(null)}>关闭</Button>
              {selected.can_delete && (
                <Button variant="outline" disabled={busy} onClick={() => setDeleteTarget(selected)}>
                  <Trash2 className="h-3.5 w-3.5 text-[var(--danger)]" />删除
                </Button>
              )}
              {selected.status === 'pending' && selected.can_review !== false && (
                <>
                  <Button variant="outline" disabled={busy} onClick={() => rejectMut.mutate(selected)}>
                    <XCircle className="h-3.5 w-3.5 text-[var(--danger)]" />拒绝
                  </Button>
                  <Button disabled={busy} onClick={() => approveMut.mutate(selected)}>
                    <CheckCircle2 className="h-3.5 w-3.5" />通过并原子下发
                  </Button>
                </>
              )}
              {selected.status === 'applied' && (selected.domain === 'elastalert' || selected.domain === 'nginx') && selected.can_review !== false && (
                <Button variant="danger" disabled={busy} onClick={() => rollbackMut.mutate(selected)}>
                  <RotateCcw className="h-3.5 w-3.5" />一键回滚至生效前版本
                </Button>
              )}
            </>
          )
        }
      >
        {selected && (
          <div className="space-y-4">
            <div className="lg-well grid grid-cols-2 gap-3 rounded-xl p-3 text-xs">
              <div><span className="text-[var(--text-subtle)]">领域 / 动作：</span><span className="font-mono font-medium">{domainLabel(selected.domain)} / {selected.action}</span></div>
              <div><span className="text-[var(--text-subtle)]">状态：</span><Badge tone={(STATUS_META[selected.status]?.tone) || 'neutral'}>{STATUS_META[selected.status]?.label || selected.status}</Badge></div>
              <div><span className="text-[var(--text-subtle)]">提案人：</span>{selected.requester}</div>
              <div><span className="text-[var(--text-subtle)]">审批人：</span>{selected.approver || '待处理'}</div>
              <div className="col-span-2"><span className="text-[var(--text-subtle)]">事由：</span>{selected.reason || '—'}</div>
            </div>

            {selected.status === 'pending' && selected.can_review === false && (
              <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
                {selected.domain === 'host_ops' && selected.requester === user?.username
                  ? '主机受控变更仅允许管理员审批，操作本人无权确认审批。'
                  : selected.domain === 'host_ops'
                    ? '主机受控变更仅允许管理员审批。'
                    : selected.requester === user?.username
                      ? '操作本人无权确认审批，请由其他审批人处理。'
                      : '当前账号无权审批此变更提案。'}
              </div>
            )}

            {selected.diff_summary?.semantic_diff && selected.diff_summary.semantic_diff.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-xs font-semibold text-[var(--text)]">语义变更摘要</div>
                <div className="flex flex-wrap gap-1.5">
                  {selected.diff_summary.semantic_diff.map((d, idx) => (
                    <span key={idx} className="rounded-md border border-slate-900/10 bg-white/45 px-2 py-0.5 font-mono text-[11px] dark:border-white/10 dark:bg-white/[0.06]">
                      {d.op ? `[${d.op}] ` : ''}{d.path || d.field}: {JSON.stringify(d.before)} → {JSON.stringify(d.after)}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {selected.diff_summary?.simulation && (
              <div className="rounded-lg border border-[var(--brand-teal)]/30 bg-[var(--brand-teal-soft)]/50 p-3 text-xs">
                <div className="font-semibold text-[var(--brand-teal)]">24h ES 回测摘要 · {selected.diff_summary.simulation.risk_level}（命中 {selected.diff_summary.simulation.total_hits ?? 0} 条）</div>
                {selected.diff_summary.simulation.advice && <p className="mt-1 text-[var(--text-muted)]">{selected.diff_summary.simulation.advice}</p>}
              </div>
            )}

            <div className="space-y-1.5">
              <div className="text-xs font-semibold text-[var(--text)]">Unified Diff（保注释源码对比）</div>
              <UnifiedDiffView diffText={selected.diff_summary?.unified_diff || '(无 Diff 文本)'} />
            </div>

            {selected.result && (
              <div className="space-y-1.5">
                <div className="text-xs font-semibold text-[var(--text)]">执行 / 回滚回执</div>
                {selectedWarning && (
                  <div role="alert" className="flex items-start gap-2 rounded-lg bg-amber-500/10 p-2.5 text-xs text-amber-800 dark:text-amber-200">
                    <AlertTriangle className="h-4 w-4 shrink-0" />{selectedWarning}
                  </div>
                )}
                <pre className="lg-well max-h-40 overflow-auto rounded-lg p-2.5 font-mono text-[11px] text-[var(--text-muted)]">
                  {JSON.stringify(selected.result, null, 2)}
                </pre>
              </div>
            )}

            {(selected.status === 'pending' || selected.status === 'applied') && (
              <Field label={selected.status === 'pending' ? '审批意见（可选）' : '回滚说明（可选）'}>
                <Input value={comment} onChange={(e) => setComment(e.target.value)} placeholder="记录审批、拒绝或回滚备注..." />
              </Field>
            )}
          </div>
        )}
      </Sheet>

      {/* Delete Confirmation Sheet */}
      <Sheet
        open={Boolean(deleteTarget)}
        onClose={() => !deleteMut.isPending && setDeleteTarget(null)}
        title="确认删除审批记录"
        description={deleteTarget ? `${deleteTarget.id} · ${STATUS_META[deleteTarget.status]?.label || deleteTarget.status}` : ''}
        widthClass="max-w-md"
        footer={
          deleteTarget && (
            <>
              <Button variant="ghost" disabled={deleteMut.isPending} onClick={() => setDeleteTarget(null)}>取消</Button>
              <Button variant="danger" disabled={deleteMut.isPending} onClick={() => deleteMut.mutate(deleteTarget)}>
                <Trash2 className="h-3.5 w-3.5" />{deleteMut.isPending ? '删除中…' : '确认删除'}
              </Button>
            </>
          )
        }
      >
        {deleteTarget && (
          <div className="space-y-2 text-xs text-[var(--text-muted)]">
            <p>确认删除审批单 <strong className="text-[var(--text)]">{deleteTarget.title}</strong>？</p>
            <p className="text-[var(--text-subtle)]">
              删除操作仅移除审批列表中的该条记录，不会撤回已生效的线上变更；删除行为将记入审计日志。
            </p>
          </div>
        )}
      </Sheet>
    </div>
  );
}
