import { useEffect, useMemo, useRef } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Compass,
  Keyboard,
  Layers,
  Loader2,
  Lock,
  MessageSquare,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  UserCheck,
  X,
} from 'lucide-react';
import { apiFetch } from '@/api/client';
import type { CapabilitiesOverviewResponse, CapabilityModuleItem, OnboardingStatus } from '@/api/types';
import { SlidingSegmented, useScrolledHeader } from '@/components/ui/LiquidGlass';
import { Button, Card, Input } from '@/components/ui/primitives';
import { useAuth } from '@/hooks/useAuth';
import { patchOnboardingPrefs } from '@/lib/onboarding';
import { cn } from '@/lib/utils';
import { CapabilityModuleCard } from './CapabilityModuleCard';

type FilterTab = 'all' | 'everyday' | 'advanced' | 'accessible' | 'locked';

const VALID_TABS = new Set<FilterTab>(['all', 'everyday', 'advanced', 'accessible', 'locked']);

const ROLE_LABELS: Record<string, string> = {
  admin: '平台管理员',
  approver: '审批人员',
  operator: '运维操作员',
  viewer: '只读访客',
};

const DEFAULT_SELF_INTRO_PROMPT =
  '完整列出我当前账号可以使用的所有运维模块、全部已发布排查剧本和全部主机运维能力（含只读巡检与受控变更，不要省略），并说明如何发起受控变更操作。';

function moduleMatchesQuery(m: CapabilityModuleItem, q: string): { matched: boolean; matchedDetails: boolean } {
  if (!q) return { matched: true, matchedDetails: false };
  const primaryText = [m.name, m.subtitle, m.safety_tag, m.access_summary || ''].join(' ').toLowerCase();
  const detailText = [
    ...m.highlights,
    ...m.required_permissions,
    ...m.samples.map((s) => `${s.label} ${s.meta} ${s.action_id || ''} ${s.description || ''}`),
    ...m.prompts.map((p) => p.label),
  ]
    .join(' ')
    .toLowerCase();
  const inPrimary = primaryText.includes(q);
  const inDetails = detailText.includes(q);
  return { matched: inPrimary || inDetails, matchedDetails: inDetails && !inPrimary };
}

export function CapabilitiesPage() {
  const { user, isAdmin } = useAuth();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const { scrolled, onScroll } = useScrolledHeader();
  const stepMarkedRef = useRef<string | null>(null);

  const rawTab = searchParams.get('tab') as FilterTab | null;
  const tab: FilterTab = rawTab && VALID_TABS.has(rawTab) ? rawTab : 'all';
  const search = searchParams.get('q') || '';

  const setTab = (nextTab: FilterTab) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      if (nextTab === 'all') next.delete('tab');
      else next.set('tab', nextTab);
      return next;
    }, { replace: true });
  };

  const setSearch = (nextSearch: string) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      if (!nextSearch) next.delete('q');
      else next.set('q', nextSearch);
      return next;
    }, { replace: true });
  };

  const resetFilters = () => {
    setSearchParams({}, { replace: true });
  };

  const queryKey = ['capabilities-overview', user?.username || ''] as const;
  const { data, isPending, error, refetch, isFetching } = useQuery({
    queryKey,
    queryFn: () => apiFetch<CapabilitiesOverviewResponse>('/api/v2/capabilities/overview'),
    staleTime: 60_000,
  });

  // Record Step 2 (`visit_capabilities`) only when user actually lands on and loads /capabilities
  useEffect(() => {
    patchOnboardingPrefs(user?.username, { visitedCapabilities: true });
    const ob = data?.onboarding;
    if (!ob?.show_quick_guide) return;
    if ((ob.completed_guide_steps || []).includes('visit_capabilities')) return;
    const markKey = `${user?.username || 'anon'}:visit_capabilities`;
    if (stepMarkedRef.current === markKey) return;
    stepMarkedRef.current = markKey;
    void apiFetch<OnboardingStatus>('/api/v2/capabilities/onboarding/complete-step', {
      method: 'POST',
      body: JSON.stringify({ step: 'visit_capabilities' }),
    })
      .then((next) => {
        if (next && typeof next.show_quick_guide === 'boolean') {
          qc.setQueryData<CapabilitiesOverviewResponse>(queryKey, (prev) =>
            prev ? { ...prev, onboarding: next } : prev,
          );
        }
      })
      .catch(() => {
        stepMarkedRef.current = null;
      });
  }, [data?.onboarding, qc, user?.username]);

  const modules = data?.modules || [];
  const totalAccessible = useMemo(() => modules.filter((m) => m.accessible).length, [modules]);

  const q = search.trim().toLowerCase();
  const searchedEntries = useMemo(
    () =>
      modules
        .map((mod) => ({ mod, ...moduleMatchesQuery(mod, q) }))
        .filter((entry) => entry.matched),
    [modules, q],
  );

  // Tab counts are computed on searchedEntries so tab numbers always match visible results
  const counts = useMemo(() => {
    let everyday = 0;
    let advanced = 0;
    let accessible = 0;
    let locked = 0;
    for (const { mod } of searchedEntries) {
      if (mod.tier === 'everyday') everyday += 1;
      else advanced += 1;
      if (mod.accessible) accessible += 1;
      else locked += 1;
    }
    return { all: searchedEntries.length, everyday, advanced, accessible, locked };
  }, [searchedEntries]);

  const filteredEntries = useMemo(
    () =>
      searchedEntries.filter(({ mod }) => {
        if (tab === 'everyday' && mod.tier !== 'everyday') return false;
        if (tab === 'advanced' && mod.tier !== 'advanced') return false;
        if (tab === 'accessible' && !mod.accessible) return false;
        if (tab === 'locked' && mod.accessible) return false;
        return true;
      }),
    [searchedEntries, tab],
  );

  const everydayList = useMemo(() => filteredEntries.filter((e) => e.mod.tier === 'everyday'), [filteredEntries]);
  const advancedList = useMemo(() => filteredEntries.filter((e) => e.mod.tier === 'advanced'), [filteredEntries]);

  const handleOpenRoute = (route: string) => {
    if (route !== '/' && route !== '/capabilities') {
      patchOnboardingPrefs(user?.username, { visitedWorkspace: true });
    }
    navigate(route);
  };

  const handleTryPrompt = (prompt: string, autoSend: boolean) => {
    const params = new URLSearchParams({ prompt });
    if (autoSend) params.set('autosend', '1');
    navigate(`/?${params.toString()}`);
  };

  const roleText = isAdmin ? '平台管理员' : ROLE_LABELS[user?.role || ''] || user?.role || '已登录用户';

  return (
    <div className="flex h-full flex-col overflow-hidden bg-transparent">
      <header
        className={cn(
          'lg-chrome lg-lens-refract mx-4 mt-3 mb-2 flex min-h-[52px] shrink-0 flex-wrap items-center justify-between gap-2 rounded-2xl px-4 py-2 transition-shadow',
          scrolled && 'lg-header-scrolled',
        )}
      >
        <div className="flex min-w-0 items-center gap-2">
          <Compass className="h-[18px] w-[18px] shrink-0 text-[var(--accent)]" />
          <h1 className="shrink-0 text-[15px] leading-6 font-semibold tracking-tight text-[var(--text)]">能力广场</h1>
          <span className="hidden truncate text-xs text-[var(--text-muted)] xl:inline">
            · 核心入口前置，次要细节按需展开，快速看清当前账号可用范围
          </span>
        </div>
        <Button size="sm" onClick={() => handleTryPrompt(DEFAULT_SELF_INTRO_PROMPT, true)}>
          <Sparkles className="h-3.5 w-3.5" />
          <span>一键问 AI 我能用什么</span>
        </Button>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-2 pb-8 sm:px-6" onScroll={onScroll}>
        <div className="mx-auto max-w-6xl space-y-4">
          {/* Current Account Scope & Permission Legend */}
          {!isPending && !error && modules.length > 0 && (
            <div className="lg-card-dense flex flex-wrap items-center justify-between gap-2.5 rounded-2xl px-4 py-2.5 text-xs">
              <div className="flex flex-wrap items-center gap-2 text-[var(--text)]">
                <UserCheck className="h-4 w-4 shrink-0 text-[var(--accent)]" />
                <span className="font-semibold">
                  当前身份：{user?.display_name || user?.username}（{roleText}）
                </span>
                <span className="text-[var(--text-muted)]">
                  · 已开通 <strong className="font-semibold text-[var(--text)]">{totalAccessible}/{modules.length}</strong> 个模块
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-3 text-[11.5px] text-[var(--text-muted)]">
                <span className="inline-flex items-center gap-1">
                  <ShieldCheck className="h-3.5 w-3.5 text-[var(--brand-teal)]" />只读免审
                </span>
                <span className="inline-flex items-center gap-1">
                  <ShieldAlert className="h-3.5 w-3.5 text-[var(--warning)]" />受控变更需审批
                </span>
                <span className="inline-flex items-center gap-1">
                  <Lock className="h-3.5 w-3.5 text-[var(--text-muted)]" />未开通或无权限
                </span>
              </div>
            </div>
          )}

          {/* Safety Guardrails Bar */}
          {data?.guardrails && data.guardrails.length > 0 && (
            <div className="grid gap-3 md:grid-cols-3">
              {data.guardrails.map((g) => (
                <div
                  key={g.id}
                  className="lg-card-dense flex items-start gap-2.5 rounded-2xl px-3.5 py-2.5"
                >
                  <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-[var(--brand-teal)]" />
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-[var(--text)]">{g.title}</div>
                    <p className="mt-0.5 text-xs leading-relaxed text-[var(--text-muted)]">{g.desc}</p>
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Filter + Search Bar */}
          <div className="lg-pill flex flex-wrap items-center justify-between gap-3 rounded-2xl px-3.5 py-2">
            <SlidingSegmented<FilterTab>
              value={tab}
              onChange={setTab}
              options={[
                { id: 'all', label: `全部 (${counts.all})` },
                { id: 'everyday', label: `拿来就用 (${counts.everyday})` },
                { id: 'advanced', label: `进阶工作台 (${counts.advanced})` },
                { id: 'accessible', label: `我已开通 (${counts.accessible})` },
                { id: 'locked', label: `待开通 (${counts.locked})` },
              ]}
            />
            <div className="relative w-full sm:w-72">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
              <Input
                aria-label="搜索能力模块"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜模块、剧本、主机动作或权限码…"
                className="h-8 pr-8 pl-8 text-xs"
              />
              {search && (
                <button
                  type="button"
                  aria-label="清空搜索"
                  onClick={() => setSearch('')}
                  className="absolute top-1/2 right-2 inline-flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-slate-900/[0.06] hover:text-[var(--text)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent)] dark:hover:bg-white/[0.1] cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>

          {isPending && (
            <div className="flex items-center justify-center gap-2 py-16 text-xs text-[var(--text-muted)]">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>正在加载当前账号可用能力…</span>
            </div>
          )}

          {error && !isPending && (
            <Card className="space-y-3 p-6 text-center">
              <div className="text-xs text-[var(--danger)]">加载能力目录失败：{(error as Error).message}</div>
              <div className="flex justify-center">
                <Button size="sm" variant="secondary" disabled={isFetching} onClick={() => void refetch()}>
                  <RefreshCw className={cn('h-3.5 w-3.5', isFetching && 'animate-spin')} />
                  <span>重新加载</span>
                </Button>
              </div>
            </Card>
          )}

          {!isPending && !error && filteredEntries.length === 0 && (
            <Card className="space-y-3 p-8 text-center">
              <div className="text-xs text-[var(--text-muted)]">
                {q ? `未找到包含「${search.trim()}」的能力模块。` : '当前筛选分类下暂无模块。'}
              </div>
              {(q || tab !== 'all') && (
                <div className="flex justify-center">
                  <Button size="sm" variant="secondary" onClick={resetFilters}>
                    清空筛选与关键词
                  </Button>
                </div>
              )}
            </Card>
          )}

          {everydayList.length > 0 && (
            <section className="space-y-3">
              <div className="px-0.5">
                <h2 className="text-sm font-semibold text-[var(--text)]">
                  拿来就用 · 日常高频场景（{everydayList.length}）
                </h2>
                <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                  打开即用的排障、巡检、受控变更、架构拓扑、数据日报与知识查阅；主入口前置，点卡片底部可按需展开全部动作与模板
                </p>
              </div>
              <div className="grid grid-cols-1 items-start gap-3.5 xl:grid-cols-2 2xl:grid-cols-3">
                {everydayList.map(({ mod, matchedDetails }) => (
                  <CapabilityModuleCard
                    key={mod.id}
                    mod={mod}
                    forceExpanded={matchedDetails}
                    onOpenRoute={handleOpenRoute}
                    onTryPrompt={handleTryPrompt}
                  />
                ))}
              </div>
            </section>
          )}

          {advancedList.length > 0 && (
            <section className="space-y-3">
              <div className="px-0.5">
                <h2 className="text-sm font-semibold text-[var(--text)]">
                  进阶专精 · 编排、治理与审批工作台（{advancedList.length}）
                </h2>
                <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                  沉淀排查剧本、治理告警噪音、管理 UPNGX 配置与集中审批回滚
                </p>
              </div>
              <div className="grid grid-cols-1 items-start gap-3.5 xl:grid-cols-2">
                {advancedList.map(({ mod, matchedDetails }) => (
                  <CapabilityModuleCard
                    key={mod.id}
                    mod={mod}
                    forceExpanded={matchedDetails}
                    onOpenRoute={handleOpenRoute}
                    onTryPrompt={handleTryPrompt}
                  />
                ))}
              </div>
            </section>
          )}

          {/* 3-Minute Quick Reference */}
          <Card className="p-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)]/45 pb-2.5">
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--text)]">
                <Layers className="h-3.5 w-3.5 text-[var(--accent)]" />
                <span>3 分钟上手速查：什么时候对话？什么时候进工作台？</span>
              </span>
              <span className="inline-flex items-center gap-1 text-xs text-[var(--text-muted)]">
                <Keyboard className="h-3.5 w-3.5" />
                <span>任意页面按 <kbd className="rounded border border-slate-900/15 px-1 font-mono text-[11px] dark:border-white/15">⌘K</kbd> 快速直达</span>
              </span>
            </div>
            <div className="mt-3 grid gap-3 text-xs md:grid-cols-2">
              <div className="rounded-xl bg-slate-900/[0.035] p-3 dark:bg-white/[0.04]">
                <div className="flex items-center gap-1.5 font-semibold text-[var(--text)]">
                  <MessageSquare className="h-3.5 w-3.5 text-[var(--brand-teal)]" />
                  <span>直接去「对话工作台」说人话</span>
                </div>
                <p className="mt-1 leading-relaxed text-[var(--text-muted)]">
                  贴客诉原文查 ELK、查虚机磁盘/网络、发起受控主机变更预览（自动提交管理员审批）、贴告警原文反查降噪、快速搜知识库或录入新 Nginx——无需手动切场景，Coordinator 会自动路由。
                </p>
              </div>
              <div className="rounded-xl bg-slate-900/[0.035] p-3 dark:bg-white/[0.04]">
                <div className="flex items-center gap-1.5 font-semibold text-[var(--text)]">
                  <Compass className="h-3.5 w-3.5 text-[var(--brand-blue)]" />
                  <span>进入左侧「专精工作台」可视化维护</span>
                </div>
                <p className="mt-1 leading-relaxed text-[var(--text-muted)]">
                  查看与协同绘制系统拓扑图、试算并定时推送数据日报、拖拽编辑 DAG 剧本画布、查看 24h 告警模拟与周报，以及在统一审批中心审阅、批准或回滚已提交的变更提案。
                </p>
              </div>
            </div>
          </Card>
        </div>
      </div>
    </div>
  );
}
