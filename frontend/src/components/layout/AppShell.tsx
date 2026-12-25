import { useEffect, useMemo, useRef, useState } from 'react';
import { NavLink, Outlet, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  BarChart3,
  BellRing,
  BookOpen,
  Clock,
  Compass,
  GitBranch,
  Inbox,
  LogOut,
  Menu,
  MessageSquare,
  Moon,
  Network,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Search,
  Server,
  Settings,
  SlidersHorizontal,
  Sun,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/api/client';
import type { CapabilitiesOverviewResponse, ChatSessionSummary, OnboardingStatus } from '@/api/types';
import { BrandMark } from '@/components/ui/BrandMark';
import { useUnsavedGuardContext } from '@/components/ui/form-kit';
import { Button } from '@/components/ui/primitives';
import { CommandPalette } from '@/components/layout/CommandPalette';
import { useAuth } from '@/hooks/useAuth';
import { cn, useTheme } from '@/lib/utils';
import { DOMAIN_DOT_MAP } from '@/pages/settings/modelsFormUtils';

function groupSessionsByTime(items: ChatSessionSummary[]) {
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const sevenDaysAgo = startOfToday - 6 * 86_400_000;
  const groups: Array<{ label: string; items: ChatSessionSummary[] }> = [
    { label: '今天', items: [] },
    { label: '近 7 天', items: [] },
    { label: '更早', items: [] },
  ];
  for (const s of items) {
    const ts = new Date(s.updated_at || s.created_at).getTime();
    if (ts >= startOfToday) groups[0].items.push(s);
    else if (ts >= sevenDaysAgo) groups[1].items.push(s);
    else groups[2].items.push(s);
  }
  return groups.filter((g) => g.items.length > 0);
}

export function AppShell() {
  const { user, logout, canAccessDomain } = useAuth();
  const { mode, setMode } = useTheme();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const qc = useQueryClient();

  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [cmdOpen, setCmdOpen] = useState(false);
  const workspaceMarkedRef = useRef<string | null>(null);

  const isConsoleRoute = location.pathname === '/';
  const activeSessionId = isConsoleRoute ? searchParams.get('session') : null;

  useEffect(() => {
    const workspacePrefixes = ['/architecture', '/im-stats', '/knowledge', '/es-ops', '/elastalert', '/nginx', '/approvals'];
    const onWorkspace = workspacePrefixes.some(
      (p) => location.pathname === p || location.pathname.startsWith(`${p}/`),
    );
    if (!onWorkspace) return;
    const key = ['capabilities-overview', user?.username || ''] as const;
    const cached = qc.getQueryData<CapabilitiesOverviewResponse>(key);
    const ob = cached?.onboarding;
    if (!ob?.show_quick_guide) return;
    if ((ob.completed_guide_steps || []).includes('open_workspace')) return;
    const markKey = `${user?.username || 'anon'}:open_workspace`;
    if (workspaceMarkedRef.current === markKey) return;
    workspaceMarkedRef.current = markKey;
    void apiFetch<OnboardingStatus>('/api/v2/capabilities/onboarding/complete-step', {
      method: 'POST',
      body: JSON.stringify({ step: 'open_workspace' }),
    })
      .then((next) => {
        if (next && typeof next.show_quick_guide === 'boolean') {
          qc.setQueryData<CapabilitiesOverviewResponse>(key, (prev) =>
            prev ? { ...prev, onboarding: next } : prev,
          );
        }
      })
      .catch(() => {
        workspaceMarkedRef.current = null;
      });
  }, [location.pathname, qc, user?.username]);

  const { data: sessions = [] } = useQuery({
    queryKey: ['chat-sessions'],
    queryFn: () => apiFetch<ChatSessionSummary[]>('/api/v2/chat/sessions'),
  });
  const groupedSessions = useMemo(() => groupSessionsByTime(sessions), [sessions]);
  const userInitial = (user?.display_name || user?.username || 'U').trim().slice(0, 1).toUpperCase();

  const { data: health } = useQuery({
    queryKey: ['settings-health', user?.username || ''],
    queryFn: () => apiFetch<{ counts: { pending_approvals: number } }>('/api/v2/settings/health'),
    refetchInterval: 30_000,
  });

  // Warm ElastAlert rules console cache on nav hover/focus instead of every boot
  const warmElastAlert = () => {
    if (!user || !canAccessDomain('elastalert')) return;
    const staleTime = 5 * 60_000;
    void qc.prefetchQuery({ queryKey: ['elastalert-targets'], queryFn: () => apiFetch('/api/v2/elastalert/targets'), staleTime });
    void qc.prefetchQuery({ queryKey: ['elastalert-channels'], queryFn: () => apiFetch('/api/v2/elastalert/channels'), staleTime });
    void qc.prefetchQuery({ queryKey: ['elastalert-rules', '', ''], queryFn: () => apiFetch('/api/v2/elastalert/rules?'), staleTime });
    void qc.prefetchQuery({ queryKey: ['elastalert-stats-daily', ''], queryFn: () => apiFetch('/api/v2/elastalert/stats/daily?days=7'), staleTime });
  };

  const delSession = useMutation({
    mutationFn: (id: string) => apiFetch(`/api/v2/chat/sessions/${id}`, { method: 'DELETE' }),
    onSuccess: (_, id) => {
      qc.invalidateQueries({ queryKey: ['chat-sessions'] });
      if (activeSessionId === id) navigate('/');
      toast.success('会话已删除');
    },
  });

  const pendingApprovals = health?.counts?.pending_approvals ?? 0;

  const navItems = [
    { to: '/', label: '对话工作台', icon: MessageSquare, exact: true, visible: true },
    { to: '/capabilities', label: '能力广场', icon: Compass, visible: true },
    { to: '/es-ops', label: 'DAG 画布管理', icon: GitBranch, visible: canAccessDomain('es_ops') },
    { to: '/elastalert', label: '告警规则', icon: BellRing, visible: canAccessDomain('elastalert') },
    { to: '/im-stats', label: '数据日报', icon: BarChart3, visible: canAccessDomain('im_stats') },
    { to: '/nginx', label: 'UPNGX 管理', icon: Server, visible: canAccessDomain('nginx') },
    { to: '/architecture', label: '架构部署', icon: Network, visible: canAccessDomain('architecture') },
    { to: '/knowledge', label: '运维知识库', icon: BookOpen, visible: true },
    { to: '/approvals', label: '统一审批', icon: Inbox, badge: pendingApprovals, visible: true },
    { to: '/settings', label: '设置中心', icon: Settings, visible: true },
  ].filter((item) => item.visible);

  const { isDirty: hasUnsavedChanges, requestLeave, runBypassingBlocker } = useUnsavedGuardContext();
  const currentPath = location.pathname + location.search;

  const guardedNavigate = (to: string, state?: { newChat: true }) => {
    const samePath = to === currentPath;
    if (samePath && !state?.newChat) {
      setMobileOpen(false);
      return;
    }
    requestLeave(() => {
      navigate(to, { replace: samePath, state });
      setMobileOpen(false);
    });
  };

  const handleLogout = () => requestLeave(
    () => void logout().then(() => runBypassingBlocker(() => navigate('/login'))),
    { title: '有未保存更改，确定退出登录？', description: '退出登录后，当前未保存的修改将丢失。' },
  );

  const handleNewChat = () => {
    guardedNavigate('/', { newChat: true });
  };

  const sidebarBody = (
    <div className="lg-chrome lg-lens-refract flex h-full flex-col rounded-[20px]">
      {/* Brand + Collapse */}
      <div className={cn('flex h-13 items-center border-b border-[var(--border)]/45 px-3', collapsed ? 'justify-center px-1.5' : 'justify-between')}>
        {!collapsed && (
          <div className="flex items-center gap-2 overflow-hidden">
            <BrandMark size={28} />
            <span className="truncate text-sm font-semibold tracking-tight text-[var(--text)]">统一运维智能体</span>
            <span className="rounded-md bg-[var(--brand-teal-soft)]/90 px-1.5 py-0.5 text-[10px] font-semibold text-[var(--brand-teal)]">V2</span>
          </div>
        )}
        <Button variant="ghost" size="icon" aria-label="折叠侧栏" onClick={() => setCollapsed((c) => !c)} className="hidden md:inline-flex">
          {collapsed ? <PanelLeftOpen className="h-4 w-4" /> : <PanelLeftClose className="h-4 w-4" />}
        </Button>
      </div>

      {/* Quick Actions */}
      <div className="space-y-1.5 p-2.5">
        <Button variant="primary" size="sm" onClick={handleNewChat} className={cn('w-full', collapsed ? 'justify-center px-0' : 'justify-start')}>
          <Plus className="h-4 w-4 shrink-0" />
          {!collapsed && <span>新排查会话</span>}
        </Button>
        {!collapsed && (
          <button
            type="button"
            onClick={() => setCmdOpen(true)}
            className="lg-press flex h-8 w-full items-center justify-between rounded-xl border border-slate-900/12 bg-slate-900/[0.045] px-2.5 text-xs text-[var(--text-subtle)] transition hover:border-[var(--accent)]/40 hover:bg-slate-900/[0.08] hover:text-[var(--text)] dark:border-white/12 dark:bg-white/[0.05] dark:hover:bg-white/[0.09] cursor-pointer"
          >
            <span className="flex items-center gap-1.5"><Search className="h-3.5 w-3.5" />快速搜索…</span>
            <kbd className="rounded-md border border-slate-900/12 bg-slate-900/[0.06] px-1.5 py-0.2 font-mono text-[10px] dark:border-white/12 dark:bg-white/[0.08]">⌘K</kbd>
          </button>
        )}
      </div>

      {/* Primary Navigation */}
      <nav className="space-y-0.5 px-2">
        {navItems.map((item) => {
          const Icon = item.icon;
          return (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.exact}
              onMouseEnter={item.to === '/elastalert' ? warmElastAlert : undefined}
              onFocus={item.to === '/elastalert' ? warmElastAlert : undefined}
              onClick={(e) => {
                if (hasUnsavedChanges && item.to !== currentPath) {
                  e.preventDefault();
                  guardedNavigate(item.to);
                } else {
                  setMobileOpen(false);
                }
              }}
              title={collapsed ? item.label : undefined}
              className={({ isActive }) =>
                cn(
                  'flex h-9 items-center gap-2.5 rounded-xl px-2.5 text-[13px] font-medium transition-colors duration-150',
                  collapsed && 'justify-center px-0',
                  isActive
                    ? 'bg-[#00447C]/[0.12] font-semibold text-[var(--accent)] dark:bg-sky-400/[0.18] dark:text-sky-100'
                    : 'text-[var(--text-muted)] hover:bg-[#00447C]/[0.055] hover:text-[var(--text)] dark:hover:bg-white/[0.06]',
                )
              }
            >
              <Icon className="h-4 w-4 shrink-0" />
              {!collapsed && <span className="flex-1 truncate">{item.label}</span>}
              {!collapsed && !!item.badge && item.badge > 0 && (
                <span className="rounded-full bg-[var(--brand-red)] px-1.5 py-0.5 text-[10px] font-semibold text-white shadow-xs">{item.badge}</span>
              )}
            </NavLink>
          );
        })}
      </nav>

      {/* Recent Sessions: only shown on Console workspace to keep studio/rules/settings uncluttered */}
      {!collapsed && isConsoleRoute && (
        <div className="mt-3 flex min-h-0 flex-1 flex-col px-2 pt-2">
          <div className="mx-1.5 mb-2 flex items-center justify-between border-t border-[var(--border)]/55 pt-3">
            <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-subtle)]">
              <Clock className="h-3 w-3" />最近会话
            </span>
            {sessions.length > 0 && (
              <span className="rounded-full bg-white/45 px-1.5 py-0.2 font-mono text-[10px] text-[var(--text-subtle)] dark:bg-white/[0.08]">
                {sessions.length}
              </span>
            )}
          </div>
          <div className="flex-1 space-y-3 overflow-y-auto px-0.5 pb-2">
            {sessions.length === 0 && (
              <div className="rounded-xl border border-dashed border-[var(--border)]/75 px-3 py-5 text-center text-[11px] text-[var(--text-subtle)]">
                暂无历史会话，开始你的首次运维排查
              </div>
            )}
            {groupedSessions.map((grp) => (
              <div key={grp.label} className="space-y-0.5">
                <div className="px-2 pb-0.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-subtle)]/80">
                  {grp.label}
                </div>
                {grp.items.map((s) => (
                  <div
                    key={s.id}
                    onClick={() => guardedNavigate(`/?session=${s.id}`)}
                    className={cn(
                      'group flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-xs transition-colors',
                      activeSessionId === s.id
                        ? 'bg-[var(--accent-soft)]/85 font-medium text-[var(--accent)]'
                        : 'text-[var(--text-muted)] hover:bg-white/40 hover:text-[var(--text)] dark:hover:bg-white/[0.07]',
                    )}
                  >
                    <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', DOMAIN_DOT_MAP[s.active_domain || ''] || 'bg-[var(--border-strong)]')} />
                    <span className="flex-1 truncate">{s.title}</span>
                    <button
                      type="button"
                      aria-label="删除会话"
                      onClick={(e) => { e.stopPropagation(); delSession.mutate(s.id); }}
                      className="hidden rounded p-1 text-[var(--text-subtle)] hover:bg-[var(--danger-soft)] hover:text-[var(--danger)] group-hover:inline-flex"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                ))}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Rounded User Capsule Footer */}
      <div className="mt-auto p-2.5">
        {collapsed ? (
          <div className="flex flex-col items-center gap-1.5 rounded-2xl border border-slate-900/12 bg-slate-900/[0.045] py-2 hover:bg-slate-900/[0.08] dark:border-white/12 dark:bg-white/[0.05] dark:hover:bg-white/[0.09]">
            <button
              type="button"
              title={`${user?.display_name || user?.username} (${user?.role}) · 个人偏好`}
              onClick={() => guardedNavigate('/settings/preferences')}
              className="brand-bar lg-press flex h-7 w-7 items-center justify-center rounded-full text-[11px] font-semibold text-white shadow-xs cursor-pointer"
            >
              {userInitial}
            </button>
            <Button variant="ghost" size="icon" aria-label="切换主题" onClick={() => setMode(mode === 'dark' ? 'light' : 'dark')}>
              {mode === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </Button>
            <Button variant="ghost" size="icon" aria-label="退出登录" onClick={handleLogout}>
              <LogOut className="h-4 w-4" />
            </Button>
          </div>
        ) : (
          <div className="rounded-2xl border border-slate-900/12 bg-white/42 p-2 shadow-[0_2px_8px_-4px_rgba(15,28,46,0.12),inset_0_1px_0_rgba(255,255,255,0.86)] dark:border-white/12 dark:bg-white/[0.05] dark:shadow-none">
            <div className="flex items-center gap-2.5">
              <div className="brand-bar flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-xs font-semibold text-white shadow-xs">
                {userInitial}
              </div>
              <div className="min-w-0 flex-1">
                <div className="truncate text-xs font-semibold text-[var(--text)]" title={user?.display_name || user?.username}>{user?.display_name || user?.username}</div>
                <div className="mt-0.5 flex items-center gap-1">
                  <span className="inline-block rounded bg-white/50 px-1.5 py-0.2 font-mono text-[9.5px] font-semibold uppercase tracking-wide text-[var(--text-subtle)] dark:bg-white/[0.08]">
                    {user?.role}
                  </span>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-0.5">
                <Button variant="ghost" size="icon" className="h-7 w-7" aria-label="切换主题" title="切换浅/深主题" onClick={() => setMode(mode === 'dark' ? 'light' : 'dark')}>
                  {mode === 'dark' ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
                </Button>
                <Button variant="ghost" size="icon" className="h-7 w-7" aria-label="个人偏好" title="个人偏好与改密" onClick={() => guardedNavigate('/settings/preferences')}>
                  <SlidersHorizontal className="h-3.5 w-3.5" />
                </Button>
                <Button variant="ghost" size="icon" className="h-7 w-7 text-[var(--text-muted)] hover:text-[var(--danger)]" aria-label="退出登录" title="退出登录" onClick={handleLogout}>
                  <LogOut className="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );

  return (
    <div className="lg-ambient-bg relative flex h-screen w-screen flex-col overflow-hidden">
      <div className="brand-bar relative z-10 h-[2.5px] w-full shrink-0" />
      <div className="relative z-10 flex min-h-0 flex-1 gap-2.5 overflow-hidden p-2.5">
        <aside className={cn('relative z-20 hidden shrink-0 transition-[width] duration-300 ease-out md:block', collapsed ? 'w-[58px]' : 'w-60')}>
          {sidebarBody}
        </aside>
        {mobileOpen && (
          <div className="fixed inset-0 z-40 flex bg-slate-950/24 p-2.5 backdrop-blur-[4px] md:hidden" onClick={() => setMobileOpen(false)}>
            <div className="w-64" onClick={(e) => e.stopPropagation()}>{sidebarBody}</div>
          </div>
        )}
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-[20px]">
          <header className="lg-chrome lg-lens-refract flex h-12 shrink-0 items-center justify-between rounded-2xl px-3 md:hidden">
            <Button variant="ghost" size="icon" aria-label="菜单" onClick={() => setMobileOpen(true)}><Menu className="h-4 w-4" /></Button>
            <span className="text-sm font-semibold">统一运维智能体</span>
            <Button variant="ghost" size="icon" aria-label="搜索" onClick={() => setCmdOpen(true)}><Search className="h-4 w-4" /></Button>
          </header>
          <main className="min-h-0 flex-1 overflow-hidden">
            <Outlet />
          </main>
        </div>
      </div>
      <CommandPalette onNavigate={guardedNavigate} open={cmdOpen} onOpenChange={setCmdOpen} sessions={sessions} theme={mode} onThemeChange={setMode} onNewChat={handleNewChat} />
    </div>
  );
}
