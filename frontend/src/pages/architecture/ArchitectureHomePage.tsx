import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowRight,
  BellRing,
  ChevronDown,
  ChevronRight,
  Download,
  FilterX,
  GitBranch,
  Layers,
  LayoutGrid,
  List,
  Network,
  Plus,
  Search,
  Settings2,
  Upload,
  Users,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/api/client';
import type { ArchReleaseTask, ArchSystem } from '@/api/types';
import { SlidingSegmented, useScrolledHeader } from '@/components/ui/LiquidGlass';
import { Badge, Button, Card, Field, Input, NativeSelect, Sheet, Textarea } from '@/components/ui/primitives';
import { useAuth } from '@/hooks/useAuth';
import { withBasePath } from '@/lib/basePath';
import { cn } from '@/lib/utils';
import { ArchImportDialog } from './ArchImportDialog';
import { ArchPoolManager } from './ArchPoolManager';
import { RELEASE_IMPACT_META, RELEASE_STATUS_META } from './archReleaseMeta';

type ArchStatusFilter = 'all' | 'editable' | 'published' | 'unpublished' | 'draft' | 'missing';
type ArchSortBy = 'updated' | 'pending' | 'name' | 'nodes';
type ArchViewMode = 'list' | 'cards';

const VIEW_MODE_STORAGE_KEY = 'arch.home.viewMode';

function readStoredViewMode(): ArchViewMode {
  try {
    return window.localStorage.getItem(VIEW_MODE_STORAGE_KEY) === 'cards' ? 'cards' : 'list';
  } catch {
    return 'list';
  }
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function highlightText(text: string, tokens: string[]): ReactNode {
  if (!text || tokens.length === 0) return text;
  const pattern = [...tokens].sort((a, b) => b.length - a.length).map(escapeRegExp).join('|');
  if (!pattern) return text;
  const parts = text.split(new RegExp(`(${pattern})`, 'ig'));
  if (parts.length <= 1) return text;
  return parts.map((part, idx) =>
    idx % 2 === 1 ? (
      <mark key={idx} className="rounded bg-amber-300/45 px-0.5 text-inherit dark:bg-amber-400/30">
        {part}
      </mark>
    ) : (
      part
    ),
  );
}

function matchedListItems(items: string[] | undefined, tokens: string[]): string[] {
  if (!items?.length || tokens.length === 0) return [];
  return items.filter((item) => {
    const low = item.toLowerCase();
    return tokens.some((tok) => low.includes(tok));
  });
}

function systemUpdatedMs(sys: ArchSystem): number {
  const ts = Date.parse(sys.updated_at || '');
  return Number.isFinite(ts) ? ts : 0;
}

export function ArchitectureHomePage() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { hasPerm } = useAuth();
  const canCreate = hasPerm('arch:edit') || hasPerm('arch:manage');
  const { scrolled, onScroll } = useScrolledHeader();

  const [tab, setTab] = useState<'systems' | 'pool'>('systems');
  const [releaseFilter, setReleaseFilter] = useState<'all' | 'pending'>('all');
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<ArchStatusFilter>('all');
  const [ownerFilter, setOwnerFilter] = useState('');
  const [sortBy, setSortBy] = useState<ArchSortBy>('updated');
  const [viewMode, setViewMode] = useState<ArchViewMode>(readStoredViewMode);
  const [unmatchedExpanded, setUnmatchedExpanded] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [editTarget, setEditTarget] = useState<ArchSystem | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [importSysId, setImportSysId] = useState<string | undefined>(undefined);
  const [form, setForm] = useState({ code: '', name: '', aliases: '', description: '', collaborators: '' });
  const searchInputRef = useRef<HTMLInputElement>(null);
  const splitList = (raw: string) => raw.split(/[,\uFF0C\u3001]+/).map((s) => s.trim()).filter(Boolean);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (tab !== 'systems' || createOpen || editTarget || importOpen) return;
      if (event.metaKey || event.ctrlKey || event.altKey || event.key !== '/') return;
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return;
      event.preventDefault();
      searchInputRef.current?.focus();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [tab, createOpen, editTarget, importOpen]);

  const handleViewModeChange = (next: ArchViewMode) => {
    setViewMode(next);
    try {
      window.localStorage.setItem(VIEW_MODE_STORAGE_KEY, next);
    } catch {
      // Ignore storage quota or restricted mode failures.
    }
  };

  const { data: systems = [], isLoading } = useQuery({
    queryKey: ['arch-systems'],
    queryFn: () => apiFetch<ArchSystem[]>('/api/v2/architecture/systems'),
  });

  const { data: unmatchedTasks = [] } = useQuery({
    queryKey: ['arch-release-tasks', 'unmatched'],
    queryFn: () => apiFetch<ArchReleaseTask[]>('/api/v2/architecture/release-tasks?unmatched_only=true'),
  });

  const safeSystems = useMemo(() => (Array.isArray(systems) ? systems : []), [systems]);
  const unmatchedOpenTasks = useMemo(
    () => (Array.isArray(unmatchedTasks) ? unmatchedTasks.filter((t) => t.status === 'pending' || t.status === 'in_update') : []),
    [unmatchedTasks],
  );
  const pendingSystemsCount = useMemo(
    () => safeSystems.filter((s) => (s.pending_release_count ?? 0) > 0).length,
    [safeSystems],
  );
  const ownerOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const s of safeSystems) {
      if (!s.owner_username) continue;
      counts.set(s.owner_username, (counts.get(s.owner_username) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }, [safeSystems]);
  const searchTokens = useMemo(
    () => Array.from(new Set(search.trim().toLowerCase().split(/\s+/).filter(Boolean))),
    [search],
  );
  const hasActiveFilters = Boolean(
    search.trim() || releaseFilter !== 'all' || statusFilter !== 'all' || ownerFilter,
  );
  const clearFilters = () => {
    setSearch('');
    setReleaseFilter('all');
    setStatusFilter('all');
    setOwnerFilter('');
  };
  const displayedSystems = useMemo(() => {
    const filtered = safeSystems.filter((sys) => {
      if (releaseFilter === 'pending' && (sys.pending_release_count ?? 0) <= 0) return false;
      if (ownerFilter && sys.owner_username !== ownerFilter) return false;
      if (statusFilter === 'editable' && !sys.can_edit) return false;
      if (statusFilter === 'published' && sys.published_version <= 0) return false;
      if (statusFilter === 'unpublished' && sys.published_version > 0) return false;
      if (statusFilter === 'draft' && !sys.has_unpublished_changes) return false;
      if (statusFilter === 'missing' && (sys.stats?.missing_count ?? 0) <= 0) return false;
      if (searchTokens.length > 0) {
        const haystack = [
          sys.name,
          sys.code,
          ...(sys.aliases || []),
          sys.description,
          sys.owner_username,
          ...(sys.collaborators || []),
          sys.latest_pending_release?.llm_summary || '',
        ]
          .join(' ')
          .toLowerCase();
        if (!searchTokens.every((tok) => haystack.includes(tok))) return false;
      }
      return true;
    });
    return [...filtered].sort((a, b) => {
      if (sortBy === 'pending') {
        const diff = (b.pending_release_count ?? 0) - (a.pending_release_count ?? 0);
        return diff !== 0 ? diff : systemUpdatedMs(b) - systemUpdatedMs(a);
      }
      if (sortBy === 'name') {
        return a.name.localeCompare(b.name, 'zh-CN');
      }
      if (sortBy === 'nodes') {
        const diff = (b.stats?.node_count ?? 0) - (a.stats?.node_count ?? 0);
        return diff !== 0 ? diff : a.name.localeCompare(b.name, 'zh-CN');
      }
      return systemUpdatedMs(b) - systemUpdatedMs(a);
    });
  }, [safeSystems, releaseFilter, ownerFilter, statusFilter, searchTokens, sortBy]);

  const createMut = useMutation({
    mutationFn: () =>
      apiFetch<ArchSystem>('/api/v2/architecture/systems', {
        method: 'POST',
        body: JSON.stringify({
          code: form.code,
          name: form.name,
          aliases: splitList(form.aliases),
          description: form.description,
          collaborators: splitList(form.collaborators),
        }),
      }),
    onSuccess: (sys) => {
      toast.success(`已创建业务系统「${sys.name}」`);
      qc.invalidateQueries({ queryKey: ['arch-systems'] });
      qc.invalidateQueries({ queryKey: ['arch-linkable-systems'] });
      setCreateOpen(false);
      setForm({ code: '', name: '', aliases: '', description: '', collaborators: '' });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const updateMut = useMutation({
    mutationFn: () => {
      if (!editTarget) throw new Error('未选择系统');
      return apiFetch<ArchSystem>(`/api/v2/architecture/systems/${editTarget.id}`, {
        method: 'PUT',
        body: JSON.stringify({
          code: form.code,
          name: form.name,
          aliases: splitList(form.aliases),
          description: form.description,
          collaborators: splitList(form.collaborators),
        }),
      });
    },
    onSuccess: () => {
      toast.success('系统信息与协作者已更新');
      qc.invalidateQueries({ queryKey: ['arch-systems'] });
      qc.invalidateQueries({ queryKey: ['arch-linkable-systems'] });
      setEditTarget(null);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const openEdit = (sys: ArchSystem) => {
    setEditTarget(sys);
    setForm({
      code: sys.code,
      name: sys.name,
      aliases: (sys.aliases || []).join(', '),
      description: sys.description,
      collaborators: (sys.collaborators || []).join(', '),
    });
  };

  const renderMatchHints = (sys: ArchSystem) => {
    const hitAliases = matchedListItems(sys.aliases, searchTokens);
    const hitCollabs = matchedListItems(sys.collaborators, searchTokens);
    if (hitAliases.length === 0 && hitCollabs.length === 0) return null;
    return (
      <div className="mt-1 flex flex-wrap gap-1.5 text-[10px]">
        {hitAliases.length > 0 && (
          <span className="rounded bg-amber-500/10 px-1.5 py-0.5 text-amber-800 dark:text-amber-300">
            别名：{highlightText(hitAliases.join('、'), searchTokens)}
          </span>
        )}
        {hitCollabs.length > 0 && (
          <span className="rounded bg-[var(--brand-blue-soft)] px-1.5 py-0.5 text-[var(--brand-blue)]">
            协作者：{highlightText(hitCollabs.join('、'), searchTokens)}
          </span>
        )}
      </div>
    );
  };

  const renderSystemActions = (sys: ArchSystem) => (
    <div className="inline-flex items-center gap-1">
      {sys.can_edit && (
        <>
          <Button variant="ghost" size="icon" title="导入 Excel" onClick={() => { setImportSysId(sys.id); setImportOpen(true); }}>
            <Upload className="h-3.5 w-3.5" />
          </Button>
          <Button variant="ghost" size="icon" title="编辑系统与协作者" onClick={() => openEdit(sys)}>
            <Settings2 className="h-3.5 w-3.5" />
          </Button>
        </>
      )}
      <a
        href={withBasePath(`/api/v2/architecture/systems/${sys.id}/export`)}
        title="导出该系统资源 Excel"
        className="lg-press inline-flex h-8 w-8 items-center justify-center rounded-lg text-[var(--text-muted)] hover:bg-slate-900/[0.06] hover:text-[var(--text)] dark:hover:bg-white/[0.08]"
      >
        <Download className="h-3.5 w-3.5" />
      </a>
      <Button size="sm" onClick={() => navigate(`/architecture/${sys.id}`)}>
        {sys.can_edit ? '进入画布' : '只读查看'}
        <ArrowRight className="h-3.5 w-3.5" />
      </Button>
    </div>
  );

  return (
    <div className="flex h-full flex-col overflow-hidden bg-transparent">
      <header
        className={cn(
          'lg-chrome lg-lens-refract mx-4 mt-3 mb-2 flex min-h-[52px] shrink-0 flex-wrap items-center justify-between gap-2 rounded-2xl px-4 py-2 transition-shadow',
          scrolled && 'lg-header-scrolled',
        )}
      >
        <div className="flex items-center gap-2">
          <Network className="h-[18px] w-[18px] shrink-0 text-[var(--brand-blue)]" />
          <h1 className="text-[15px] leading-6 font-semibold tracking-tight text-[var(--text)]">系统架构部署台</h1>
        </div>
        {canCreate && (
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={systems.filter((s) => s.can_edit).length === 0}
              onClick={() => {
                setImportSysId(systems.find((s) => s.can_edit)?.id);
                setImportOpen(true);
              }}
            >
              <Upload className="h-3.5 w-3.5" />导入资源台账
            </Button>
            <Button
              size="sm"
              onClick={() => {
                setForm({ code: '', name: '', aliases: '', description: '', collaborators: '' });
                setCreateOpen(true);
              }}
            >
              <Plus className="h-3.5 w-3.5" />新建业务系统
            </Button>
          </div>
        )}
      </header>

      <div className="flex min-h-0 w-full flex-1 flex-col gap-3 overflow-hidden px-4 pt-1 pb-4">
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-3">
          <SlidingSegmented
            variant="underline"
            value={tab}
            onChange={setTab}
            options={[
              {
                id: 'systems',
                label: (
                  <>
                    <GitBranch className="h-3.5 w-3.5" />
                    业务系统架构 ({systems.length})
                  </>
                ),
              },
              {
                id: 'pool',
                label: (
                  <>
                    <Layers className="h-3.5 w-3.5" />
                    全局生产资源池
                  </>
                ),
              },
            ]}
          />
          {tab === 'systems' && (
            <SlidingSegmented
              value={releaseFilter}
              onChange={setReleaseFilter}
              options={[
                { id: 'all', label: `全部 (${systems.length})` },
                { id: 'pending', label: `仅看未确认更新 (${pendingSystemsCount})` },
              ]}
            />
          )}
        </div>

      {tab === 'systems' ? (
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto pb-2" onScroll={onScroll}>
          <div className="lg-pill flex shrink-0 flex-wrap items-center gap-2 rounded-2xl px-3 py-2">
            <div className="relative min-w-48 max-w-md flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-[var(--text-subtle)]" />
              <Input
                ref={searchInputRef}
                aria-label="搜索业务系统"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索系统名、编码、别名、负责人或描述…（按 / 聚焦）"
                className="h-8 pl-8 pr-7 text-xs"
              />
              {search && (
                <button
                  type="button"
                  aria-label="清除搜索关键词"
                  onClick={() => setSearch('')}
                  className="absolute right-2 top-2 rounded p-0.5 text-[var(--text-subtle)] hover:text-[var(--text)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
            <NativeSelect
              aria-label="按状态筛选"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as ArchStatusFilter)}
              className="h-8 w-32 text-xs"
            >
              <option value="all">全部状态</option>
              <option value="editable">我可编辑</option>
              <option value="published">已发布</option>
              <option value="unpublished">未发布</option>
              <option value="draft">有未发布草稿</option>
              <option value="missing">疑似下线</option>
            </NativeSelect>
            <NativeSelect
              aria-label="按负责人筛选"
              value={ownerFilter}
              onChange={(e) => setOwnerFilter(e.target.value)}
              className="h-8 w-36 text-xs"
            >
              <option value="">全部负责人 ({ownerOptions.length})</option>
              {ownerOptions.map(([owner, count]) => (
                <option key={owner} value={owner}>
                  {owner} ({count})
                </option>
              ))}
            </NativeSelect>
            <NativeSelect
              aria-label="系统排序"
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as ArchSortBy)}
              className="h-8 w-36 text-xs"
            >
              <option value="updated">按最近更新</option>
              <option value="pending">待确认更新优先</option>
              <option value="name">按名称排序</option>
              <option value="nodes">按节点规模</option>
            </NativeSelect>
            <Button
              variant="ghost"
              size="sm"
              className="shrink-0 whitespace-nowrap px-2 tabular-nums"
              disabled={!hasActiveFilters}
              onClick={clearFilters}
            >
              <FilterX className="h-3.5 w-3.5" />清空 ({displayedSystems.length}/{safeSystems.length})
            </Button>
            <SlidingSegmented
              value={viewMode}
              onChange={handleViewModeChange}
              options={[
                { id: 'list', label: <><List className="h-3.5 w-3.5" />列表</> },
                { id: 'cards', label: <><LayoutGrid className="h-3.5 w-3.5" />卡片</> },
              ]}
            />
          </div>

          {unmatchedOpenTasks.length > 0 && (
            <Card className="border-amber-500/30 bg-amber-500/[0.07] p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => setUnmatchedExpanded((v) => !v)}
                  className="flex items-center gap-2 text-left text-xs font-medium text-[var(--text)] cursor-pointer"
                >
                  {unmatchedExpanded ? <ChevronDown className="h-4 w-4 text-amber-600" /> : <ChevronRight className="h-4 w-4 text-amber-600" />}
                  <BellRing className="h-3.5 w-3.5 text-amber-600" />
                  <span>本周有 {unmatchedOpenTasks.length} 个发版系统尚未建立部署拓扑图</span>
                </button>
                <Button variant="outline" size="sm" onClick={() => setUnmatchedExpanded((v) => !v)}>
                  {unmatchedExpanded ? '收起列表' : '查看并建图'}
                </Button>
              </div>
              {unmatchedExpanded && (
                <div className="mt-3 grid grid-cols-1 gap-2 md:grid-cols-2">
                  {unmatchedOpenTasks.map((t) => {
                    const impact = RELEASE_IMPACT_META[t.llm_impact_level] || RELEASE_IMPACT_META.unknown;
                    return (
                      <div
                        key={t.id}
                        className="lg-card-dense flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs"
                      >
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate font-semibold text-[var(--text)]">{t.excel_system_name}</span>
                            <Badge tone={impact.tone}>{impact.shortLabel}</Badge>
                          </div>
                          <div className="mt-0.5 truncate text-[11px] text-[var(--text-muted)]">
                            发版 {t.release_date || t.week_key} · 负责人：{t.owner_names.join('、') || '-'}
                          </div>
                        </div>
                        <Button size="sm" variant="outline" onClick={() => navigate(`/architecture/release-entry?task_id=${encodeURIComponent(t.id)}`)}>
                          去建图 / 关联
                        </Button>
                      </div>
                    );
                  })}
                </div>
              )}
            </Card>
          )}

          {isLoading ? (
            <div className="py-12 text-center text-xs text-[var(--text-subtle)]">正在加载业务系统…</div>
          ) : displayedSystems.length === 0 ? (
            <Card className="p-10 text-center">
              <p className="text-sm font-medium text-[var(--text)]">
                {hasActiveFilters
                  ? (releaseFilter === 'pending' && !search.trim() && statusFilter === 'all' && !ownerFilter
                      ? '当前没有待确认发版更新的业务系统'
                      : '没有匹配的业务系统')
                  : '尚未建立业务系统架构'}
              </p>
              <p className="mt-1 text-xs text-[var(--text-muted)]">
                {hasActiveFilters
                  ? (releaseFilter === 'pending' && !search.trim() && statusFilter === 'all' && !ownerFilter
                      ? '可切换回「全部」查看所有业务系统架构图。'
                      : '请尝试减少关键词或清空筛选条件。')
                  : '点击右上角「新建业务系统」，随后导入生产资源 Excel 即可在画布上拖拽绘制实时架构图。'}
              </p>
              {hasActiveFilters && (
                <div className="mt-3">
                  <Button variant="outline" size="sm" onClick={clearFilters}>
                    <FilterX className="h-3.5 w-3.5" />清空筛选条件
                  </Button>
                </div>
              )}
            </Card>
          ) : viewMode === 'list' ? (
            <Card className="lg-card overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[780px] text-left text-xs">
                  <thead className="border-b border-[var(--border)] bg-slate-900/[0.025] text-[11px] font-medium text-[var(--text-subtle)] dark:bg-white/[0.03]">
                    <tr>
                      <th className="px-4 py-2.5">业务系统</th>
                      <th className="px-3 py-2.5">版本与发版状态</th>
                      <th className="px-3 py-2.5">拓扑规模</th>
                      <th className="px-3 py-2.5">负责人</th>
                      <th className="px-4 py-2.5 text-right">操作</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border)]">
                    {displayedSystems.map((sys) => {
                      const pendingRelease = sys.latest_pending_release;
                      const pendingCount = sys.pending_release_count ?? 0;
                      const impact = pendingRelease ? (RELEASE_IMPACT_META[pendingRelease.llm_impact_level] || RELEASE_IMPACT_META.unknown) : null;
                      const relStatus = pendingRelease ? (RELEASE_STATUS_META[pendingRelease.status] || RELEASE_STATUS_META.pending) : null;
                      return (
                        <tr key={sys.id} className="transition-colors hover:bg-[var(--accent-soft)]/35">
                          <td className="max-w-[360px] px-4 py-2.5 align-middle">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => navigate(`/architecture/${sys.id}`)}
                                className="cursor-pointer text-left text-[13px] font-semibold text-[var(--text)] hover:text-[var(--accent)] hover:underline"
                              >
                                {highlightText(sys.name, searchTokens)}
                              </button>
                              <span className="lg-pill shrink-0 rounded-md px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                                {highlightText(sys.code, searchTokens)}
                              </span>
                            </div>
                            <p className="mt-0.5 line-clamp-1 text-[11px] text-[var(--text-muted)]">
                              {sys.description ? highlightText(sys.description, searchTokens) : '暂无系统描述'}
                            </p>
                            {renderMatchHints(sys)}
                          </td>
                          <td className="px-3 py-2.5 align-middle">
                            <div className="flex flex-wrap items-center gap-1">
                              <Badge tone={sys.published_version > 0 ? 'success' : 'neutral'}>
                                {sys.published_version > 0 ? `v${sys.published_version}` : '未发布'}
                              </Badge>
                              {pendingCount > 0 && (
                                <Badge tone={pendingRelease?.llm_impact_level === 'high' ? 'danger' : (relStatus?.tone || 'warning')}>
                                  {relStatus?.label || '未确认更新'}
                                </Badge>
                              )}
                              {sys.has_unpublished_changes && <Badge tone="warning">有未发布草稿</Badge>}
                              {(sys.stats?.missing_count ?? 0) > 0 && <Badge tone="danger">疑似下线 {sys.stats?.missing_count}</Badge>}
                            </div>
                            {pendingRelease && (
                              <div className="mt-1 flex flex-wrap items-center gap-1 text-[11px] text-[var(--text-muted)]">
                                <span>发版 {pendingRelease.release_date || pendingRelease.week_key}</span>
                                {impact && <Badge tone={impact.tone}>{impact.shortLabel}</Badge>}
                              </div>
                            )}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 align-middle tabular-nums text-[11px] text-[var(--text-muted)]">
                            <div className="flex flex-wrap gap-1">
                              <Badge tone="neutral">节点 {sys.stats?.node_count ?? 0}</Badge>
                              <Badge tone="neutral">虚机 {sys.stats?.host_count ?? 0}</Badge>
                              {(sys.stats?.container_count ?? 0) > 0 && (
                                <Badge tone="neutral">容器 {sys.stats?.container_count}</Badge>
                              )}
                              <Badge tone="neutral">中间件 {sys.stats?.middleware_count ?? 0}</Badge>
                            </div>
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 align-middle text-[11px] text-[var(--text-subtle)]">
                            <div className="flex items-center gap-1">
                              <Users className="h-3.5 w-3.5 shrink-0" />
                              <span>{highlightText(sys.owner_username, searchTokens)}</span>
                              {sys.collaborators.length > 0 && <span>+{sys.collaborators.length}</span>}
                            </div>
                          </td>
                          <td className="whitespace-nowrap px-4 py-2.5 text-right align-middle">
                            {renderSystemActions(sys)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </Card>
          ) : (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
              {displayedSystems.map((sys) => {
                const pendingRelease = sys.latest_pending_release;
                const pendingCount = sys.pending_release_count ?? 0;
                const impact = pendingRelease ? (RELEASE_IMPACT_META[pendingRelease.llm_impact_level] || RELEASE_IMPACT_META.unknown) : null;
                const relStatus = pendingRelease ? (RELEASE_STATUS_META[pendingRelease.status] || RELEASE_STATUS_META.pending) : null;
                return (
                <Card key={sys.id} className="lg-card lg-hover-lift flex flex-col justify-between p-4 hover:border-[var(--accent)]/35 hover:shadow-[0_10px_28px_-12px_rgba(0,68,124,0.18)]">
                  <div>
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => navigate(`/architecture/${sys.id}`)}
                            className="cursor-pointer text-left text-sm font-semibold text-[var(--text)] hover:text-[var(--accent)] hover:underline"
                          >
                            {highlightText(sys.name, searchTokens)}
                          </button>
                          <span className="lg-pill shrink-0 rounded-md px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                            {highlightText(sys.code, searchTokens)}
                          </span>
                        </div>
                        <p className="mt-1 line-clamp-2 text-xs text-[var(--text-muted)]">
                          {sys.description ? highlightText(sys.description, searchTokens) : '暂无系统描述'}
                        </p>
                        {renderMatchHints(sys)}
                      </div>
                      <div className="flex shrink-0 flex-wrap items-center justify-end gap-1 whitespace-nowrap">
                        {pendingCount > 0 && (
                          <Badge tone={pendingRelease?.llm_impact_level === 'high' ? 'danger' : (relStatus?.tone || 'warning')}>
                            {relStatus?.label || '未确认更新'}
                          </Badge>
                        )}
                        <Badge tone={sys.published_version > 0 ? 'success' : 'neutral'}>
                          {sys.published_version > 0 ? `v${sys.published_version}` : '未发布'}
                        </Badge>
                      </div>
                    </div>

                    {pendingRelease && (
                      <div className="mt-2.5 rounded-xl border border-amber-500/25 bg-amber-500/[0.08] px-2.5 py-2 text-[11px]">
                        <div className="flex flex-wrap items-center justify-between gap-1">
                          <span className="font-medium text-[var(--text)]">
                            发版 {pendingRelease.release_date || pendingRelease.week_key}
                          </span>
                          {impact && <Badge tone={impact.tone}>{impact.shortLabel}</Badge>}
                        </div>
                        {pendingRelease.llm_summary && (
                          <p className="mt-1 line-clamp-1 text-[var(--text-muted)]">{highlightText(pendingRelease.llm_summary, searchTokens)}</p>
                        )}
                      </div>
                    )}

                    <div className="mt-3 flex flex-wrap gap-1.5 text-[11px]">
                      <Badge tone="neutral">节点 {sys.stats?.node_count ?? 0}</Badge>
                      <Badge tone="neutral">虚机 {sys.stats?.host_count ?? 0}</Badge>
                      {(sys.stats?.container_count ?? 0) > 0 && (
                        <Badge tone="neutral">容器 {sys.stats?.container_count}</Badge>
                      )}
                      <Badge tone="neutral">中间件 {sys.stats?.middleware_count ?? 0}</Badge>
                      {sys.has_unpublished_changes && <Badge tone="warning">有未发布草稿</Badge>}
                      {(sys.stats?.missing_count ?? 0) > 0 && <Badge tone="danger">疑似下线 {sys.stats?.missing_count}</Badge>}
                    </div>
                  </div>

                  <div className="mt-4 flex items-center justify-between border-t border-[var(--border)] pt-3">
                    <div className="flex items-center gap-1 text-[11px] text-[var(--text-subtle)]">
                      <Users className="h-3.5 w-3.5" />
                      <span>{highlightText(sys.owner_username, searchTokens)}</span>
                      {sys.collaborators.length > 0 && <span>+{sys.collaborators.length}</span>}
                    </div>
                    {renderSystemActions(sys)}
                  </div>
                </Card>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <ArchPoolManager
          systems={systems}
          canEditAny={systems.some((s) => s.can_edit) || canCreate}
          onOpenImport={() => {
            setImportSysId(systems.find((s) => s.can_edit)?.id);
            setImportOpen(true);
          }}
        />
      )}
      </div>

      <Sheet
        open={createOpen || Boolean(editTarget)}
        onClose={() => { setCreateOpen(false); setEditTarget(null); }}
        title={editTarget ? `编辑系统：${editTarget.name}` : '新建业务系统'}
        footer={
          <>
            <Button variant="ghost" onClick={() => { setCreateOpen(false); setEditTarget(null); }}>取消</Button>
            <Button
              disabled={createMut.isPending || updateMut.isPending}
              onClick={() => (editTarget ? updateMut.mutate() : createMut.mutate())}
            >
              {editTarget ? '保存修改' : '创建系统'}
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <Field label="系统编码 / 简称（唯一英文/数字标识）" required>
            <Input value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value })} placeholder="例如 order_api" />
          </Field>
          <Field label="业务系统名称" required>
            <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="例如 订单中心系统" />
          </Field>
          <Field label="系统别名（逗号分隔，用于发版表匹配）">
            <Input value={form.aliases} onChange={(e) => setForm({ ...form, aliases: e.target.value })} placeholder="例如 客票系统, 订单中心" />
          </Field>
          <Field label="系统描述">
            <Textarea rows={3} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} placeholder="简述业务定位与核心链路…" />
          </Field>
          <Field label="协作者用户名（逗号分隔）">
            <Input value={form.collaborators} onChange={(e) => setForm({ ...form, collaborators: e.target.value })} placeholder="zhangsan, lisi" />
          </Field>
        </div>
      </Sheet>

      <ArchImportDialog
        open={importOpen}
        onClose={() => setImportOpen(false)}
        systems={systems}
        defaultSystemId={importSysId}
      />
    </div>
  );
}
