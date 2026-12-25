import { useCallback, useEffect, useMemo, useState } from 'react';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, ArrowLeft, Globe, Loader2, Lock, RotateCcw, Search, Sparkles } from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/api/client';
import type { NginxHistoryItem, NginxRouteItem, NginxTopologyResponse } from '@/api/types';
import { SlidingSegmented, useScrolledHeader } from '@/components/ui/LiquidGlass';
import { Badge, Button, Card, Input } from '@/components/ui/primitives';
import { cn, formatTime } from '@/lib/utils';
import { NginxAiDrawer, type NginxPendingCommand } from './NginxAiDrawer';
import { ForwardShareIcon, NginxShareDialog } from './NginxShareDialog';
import { NginxTrafficPipeline } from './NginxTrafficPipeline';

export function NginxDetailPage() {
  const { instanceId = '' } = useParams();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { scrolled, onScroll } = useScrolledHeader();
  const [view, setView] = useState<'inspect' | 'history'>('inspect');
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<'all' | 'warn' | 'ssl'>('all');
  const [selectedRouteId, setSelectedRouteId] = useState<string>('');
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [runtimeOpen, setRuntimeOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [pendingAiCmd, setPendingAiCmd] = useState<NginxPendingCommand | null>(null);

  const { data: topo, isPending, error } = useQuery({
    queryKey: ['nginx-topology', instanceId],
    queryFn: () => apiFetch<NginxTopologyResponse>(`/api/v2/nginx/instances/${instanceId}/topology`),
    enabled: Boolean(instanceId),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  const { data: history = [] } = useQuery({
    queryKey: ['nginx-history', instanceId],
    queryFn: () => apiFetch<NginxHistoryItem[]>(`/api/v2/nginx/instances/${instanceId}/history`),
    enabled: Boolean(instanceId),
  });

  const [rollbackTarget, setRollbackTarget] = useState<NginxHistoryItem | null>(null);
  const rollbackMut = useMutation({
    mutationFn: (h: NginxHistoryItem) =>
      apiFetch(`/api/v2/approvals/${h.id}/rollback`, {
        method: 'POST',
        body: JSON.stringify({ expected_version: h.version, comment: '从 Nginx 实例详情页一键回滚' }),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['nginx-topology', instanceId] });
      qc.invalidateQueries({ queryKey: ['nginx-history', instanceId] });
      toast.success('已从快照一键回滚并 reload');
    },
    onError: (e: Error) => toast.error(e.message),
  });

  useEffect(() => {
    if (!topo || selectedRouteId) return;
    const first = topo.domains[0]?.routes[0]?.id;
    if (first) setSelectedRouteId(first);
  }, [topo, selectedRouteId]);

  const handleAiAction = useCallback((prompt: string, autoSend = false) => {
    setAiOpen(true);
    setPendingAiCmd({ id: Date.now(), prompt, autoSend });
  }, []);

  const consumePendingAiCmd = useCallback(() => {
    setPendingAiCmd(null);
  }, []);

  const q = search.trim().toLowerCase();

  const routeHasDown = (r: NginxRouteItem) => {
    const up = r.target_type === 'upstream' && topo ? topo.upstreams[r.target] : null;
    return Boolean(up && up.servers.some((s) => s.state === 'down'));
  };

  const reverseIpHits = useMemo(() => {
    if (!topo || !q || !/\d/.test(q)) return [];
    const hits: Array<{ addr: string; state: string; upstream: string }> = [];
    for (const up of Object.values(topo.upstreams)) {
      for (const s of up.servers) {
        if (s.addr.toLowerCase().includes(q)) hits.push({ addr: s.addr, state: s.state, upstream: up.name });
      }
    }
    return hits;
  }, [topo, q]);

  const activeCtx = useMemo(() => {
    if (!topo) return null;
    for (const d of topo.domains) {
      const r = d.routes.find((x) => x.id === selectedRouteId);
      if (r) return { domain: d, route: r, upstream: r.target_type === 'upstream' ? topo.upstreams[r.target] || null : null };
    }
    const d = topo.domains[0];
    const r = d?.routes[0];
    return d && r ? { domain: d, route: r, upstream: r.target_type === 'upstream' ? topo.upstreams[r.target] || null : null } : null;
  }, [topo, selectedRouteId]);
  if (isPending) {
    return (
      <div className="flex h-full items-center justify-center gap-2 bg-transparent text-xs text-[var(--text-subtle)]">
        <Loader2 className="h-4 w-4 animate-spin" />正在加载 Nginx 实例拓扑…
      </div>
    );
  }
  if (error || !topo) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 bg-transparent p-6 text-xs">
        <div className="text-[var(--danger)]">{(error as Error)?.message || '无法加载该 Nginx 实例'}</div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => navigate('/nginx')}><ArrowLeft className="h-3.5 w-3.5" />返回实例列表</Button>
        </div>
      </div>
    );
  }

  const inst = topo.instance;
  const allRoutes = topo.domains.flatMap((d) => d.routes);
  const warnCnt = allRoutes.filter(routeHasDown).length;
  const sslCnt = topo.domains.filter((d) => d.ssl).reduce((a, d) => a + d.routes.length, 0);
  const syntaxWarn = inst.probe_meta?.syntax_ok === false;

  return (
    <div className="flex h-full flex-col overflow-hidden bg-transparent">
      <header
        className={cn(
          'lg-chrome lg-lens-refract mx-4 mt-3 mb-2 flex shrink-0 flex-wrap items-center justify-between gap-3 rounded-2xl px-4 py-2.5 transition-shadow',
          scrolled && 'lg-header-scrolled',
        )}
      >
        <div className="flex min-w-0 items-center gap-3">
          <Button variant="outline" size="sm" onClick={() => navigate('/nginx')}>
            <ArrowLeft className="h-3.5 w-3.5" />UPNGX 管理
          </Button>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="truncate text-sm font-semibold text-[var(--text)]">{inst.name}</h1>
              <span title={inst.probe_meta?.version || 'nginx'}>
                <Badge tone="neutral" className="max-w-[260px]">
                  <span className="truncate">{inst.probe_meta?.version || 'nginx'}</span>
                </Badge>
              </span>
              <Badge tone="success">{inst.nodes.length} 节点</Badge>
              <span title={syntaxWarn ? (inst.probe_meta?.syntax_output || 'nginx -t 语法检查未通过') : 'nginx -t 语法检查正常'}>
                <Badge tone={syntaxWarn ? 'warning' : 'success'}>{syntaxWarn ? '语法告警' : '正常'}</Badge>
              </span>
            </div>
            <div className="mt-0.5 truncate font-mono text-[11px] text-[var(--text-subtle)]">
              {inst.nodes.join(' · ')} · Owner @{inst.owner_username}
              {topo.fetched_at ? ` · ${topo.cached ? '缓存快照' : '实时同步'} ${formatTime(topo.fetched_at)}` : ''}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            title="分享实例"
            aria-label="分享实例"
            onClick={() => setShareOpen(true)}
            className="lg-pill lg-press relative inline-flex h-8 w-8 items-center justify-center rounded-lg text-[var(--text-muted)] transition hover:text-[var(--accent)] cursor-pointer"
          >
            <ForwardShareIcon />
            {inst.shared_users.length > 0 && (
              <span className="absolute -right-1.5 -top-1.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--accent)] px-1 text-[10px] font-semibold text-white">
                {inst.shared_users.length}
              </span>
            )}
          </button>
          <Button
            variant={aiOpen ? 'outline' : 'primary'}
            size="sm"
            className={aiOpen ? 'border-[var(--accent)] bg-[var(--accent-soft)]/50 text-[var(--accent)]' : ''}
            onClick={() => setAiOpen((v) => !v)}
          >
            <Sparkles className="h-3.5 w-3.5" />{aiOpen ? '收起 AI 助手' : 'AI 配置助手'}
          </Button>
        </div>
      </header>

      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        <aside className="lg-chrome mx-3 mb-3 flex w-full shrink-0 flex-col rounded-2xl md:w-56 md:mr-0 xl:w-64">
          <div className="space-y-2.5 border-b border-[var(--border)]/50 p-3.5">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-subtle)]" />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜域名 / 路由 / 后端 IP 反查…"
                className="h-8 pl-8 pr-7 text-xs"
              />
              {search && (
                <button type="button" onClick={() => setSearch('')} className="absolute right-2 top-1/2 -translate-y-1/2 text-[11px] text-[var(--text-subtle)] hover:text-[var(--text)] cursor-pointer">
                  ✕
                </button>
              )}
            </div>
            <div className="flex items-center gap-1.5 text-[11px]">
              {([['all', `全部 (${allRoutes.length})`], ['warn', `含摘流 (${warnCnt})`], ['ssl', `HTTPS (${sslCnt})`]] as const).map(([k, lbl]) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setFilter(k)}
                  className={`lg-press rounded-md px-2 py-1 transition cursor-pointer ${
                    filter === k ? 'bg-[var(--accent-soft)] font-semibold text-[var(--accent)]' : 'text-[var(--text-muted)] hover:bg-slate-900/[0.05]'
                  }`}
                >
                  {lbl}
                </button>
              ))}
            </div>
          </div>

          <div className="flex-1 space-y-3 overflow-y-auto p-3">
            {reverseIpHits.length > 0 && (
              <div className="space-y-1 rounded-xl border border-[var(--accent)]/30 bg-[var(--accent-soft)]/50 p-2.5 text-[11px]">
                <div className="font-semibold text-[var(--accent)]">后端 IP 反查命中（{reverseIpHits.length} 个节点）</div>
                <div className="font-mono text-[var(--text-muted)]">{reverseIpHits.map((h) => `${h.addr} → ${h.upstream}`).join(' · ')}</div>
              </div>
            )}
            {topo.domains.map((d) => {
              const matched = d.routes.filter((r) => {
                if (filter === 'warn' && !routeHasDown(r)) return false;
                if (filter === 'ssl' && !d.ssl) return false;
                if (!q) return true;
                const up = r.target_type === 'upstream' ? topo.upstreams[r.target] : null;
                const ipHit = Boolean(up && up.servers.some((s) => s.addr.toLowerCase().includes(q)));
                return d.name.toLowerCase().includes(q) || r.path.toLowerCase().includes(q) || r.target.toLowerCase().includes(q) || ipHit;
              });
              if (matched.length === 0) return null;
              const isCol = Boolean(collapsed[d.id]) && !q;
              return (
                <div key={d.id} className="space-y-1">
                  <button
                    type="button"
                    onClick={() => setCollapsed((p) => ({ ...p, [d.id]: !p[d.id] }))}
                    className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-xs hover:bg-slate-900/[0.05] cursor-pointer"
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      {d.ssl ? <Lock className="h-3.5 w-3.5 shrink-0 text-[var(--brand-teal)]" /> : <Globe className="h-3.5 w-3.5 shrink-0 text-[var(--text-subtle)]" />}
                      <span className="truncate font-mono font-semibold text-[var(--text)]">{d.name}</span>
                    </span>
                    <span className="shrink-0 font-mono text-[10px] text-[var(--text-subtle)]">:{d.listen} · {isCol ? '▸' : '▾'}</span>
                  </button>
                  {!isCol && (
                    <div className="space-y-1 pl-1">
                      {matched.map((r) => {
                        const active = r.id === activeCtx?.route.id && view === 'inspect';
                        const down = routeHasDown(r);
                        return (
                          <button
                            key={r.id}
                            type="button"
                            onClick={() => { setSelectedRouteId(r.id); setView('inspect'); }}
                            className={`lg-press w-full rounded-xl border px-2.5 py-2 text-left transition-all cursor-pointer ${
                              active
                                ? 'lg-card-dense border-[var(--accent)]/40 bg-[var(--accent-soft)]/50 ring-1 ring-[var(--accent)]/20'
                                : 'border-transparent hover:bg-slate-900/[0.05]'
                            }`}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex min-w-0 items-center gap-1.5">
                                <span className="font-mono text-[10px] text-[var(--text-subtle)]">{r.order}</span>
                                <span className="rounded border border-[var(--border)]/70 bg-white/45 px-1 py-0.5 font-mono text-[10px] text-[var(--accent)] dark:bg-white/[0.06]">{r.mod}</span>
                                <span className="truncate font-mono text-xs font-medium text-[var(--text)]">{r.path}</span>
                              </div>
                              <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${down ? 'bg-[var(--danger)]' : 'bg-[var(--brand-teal)]'}`} />
                            </div>
                            <div className="mt-1 truncate pl-4 font-mono text-[11px] text-[var(--text-subtle)]">→ {r.target}</div>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </aside>

        <div className="flex min-h-0 min-w-0 flex-1 flex-col lg:flex-row">
          <main className="min-w-0 flex-1 space-y-4 overflow-y-auto p-5" onScroll={onScroll}>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <SlidingSegmented
                variant="underline"
                value={view}
                onChange={setView}
                options={[
                  { id: 'inspect', label: '路由与转发' },
                  { id: 'history', label: `历史变更与回滚 (${history.length})` },
                ]}
              />
              <button type="button" onClick={() => setRuntimeOpen((v) => !v)} className="text-xs text-[var(--text-subtle)] underline decoration-dotted hover:text-[var(--text)] cursor-pointer">
                {runtimeOpen ? '收起环境信息' : '查看环境信息'}
              </button>
            </div>

            {runtimeOpen && (
              <Card className="space-y-1.5 px-4 py-2.5 font-mono text-xs text-[var(--text-muted)]">
                <div className="flex flex-wrap gap-x-6 gap-y-1">
                  <span>运维机: <strong className="text-[var(--text)]">{inst.bastion_host_id}</strong></span>
                  <span>二进制: <strong className="text-[var(--text)]">{inst.probe_meta?.nginx_bin || '—'}</strong></span>
                  {inst.probe_meta?.nginx_prefix && (
                    <span>Prefix: <strong className="text-[var(--text)]">{inst.probe_meta.nginx_prefix}</strong></span>
                  )}
                  <span>运行用户: <strong className="text-[var(--text)]">{inst.probe_meta?.run_user || '—'}</strong></span>
                  <span>重载方式: <strong className="text-[var(--text)]">{inst.probe_meta?.reload_mode || '—'}</strong></span>
                  <span>主配置: <strong className="text-[var(--text)]">{inst.conf_path}</strong></span>
                  {typeof topo.file_count === 'number' && (
                    <span>已加载配置: <strong className="text-[var(--text)]">{topo.file_count} 个文件</strong></span>
                  )}
                  {inst.probe_meta?.last_probed_at && (
                    <span>最近探测: <strong className="text-[var(--text)]">{formatTime(inst.probe_meta.last_probed_at)}</strong></span>
                  )}
                </div>
                {topo.included_files && topo.included_files.length > 1 && (
                  <div className="truncate text-[11px] text-[var(--text-subtle)]" title={topo.included_files.join('\n')}>
                    展开文件: {topo.included_files.join(' · ')}
                  </div>
                )}
              </Card>
            )}

            {syntaxWarn && (
              <div className="rounded-xl border border-[var(--warning)]/40 bg-[var(--warning)]/10 px-3.5 py-2.5 text-xs text-[var(--warning)]">
                <div className="min-w-0 space-y-1">
                  <div className="flex items-center gap-1.5 font-semibold">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                    <span>最近探测 nginx -t 存在语法告警</span>
                  </div>
                  {inst.probe_meta?.syntax_output && (
                    <pre className="max-h-28 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px] text-[var(--text)]/90">
                      {inst.probe_meta.syntax_output}
                    </pre>
                  )}
                </div>
              </div>
            )}

            {topo.warnings && topo.warnings.length > 0 && (
              <div className="rounded-xl border border-[var(--warning)]/35 bg-[var(--warning)]/10 px-3.5 py-2 text-xs text-[var(--warning)]">
                {topo.warnings.join('；')}
              </div>
            )}

            {view === 'inspect' ? (
              activeCtx ? (
                <NginxTrafficPipeline
                  instanceName={inst.name}
                  domain={activeCtx.domain}
                  route={activeCtx.route}
                  upstream={activeCtx.upstream}
                  sharedByRoutes={activeCtx.upstream ? (topo.references[activeCtx.upstream.name] || []) : []}
                  searchQuery={search}
                  cached={topo.cached}
                  onAiAction={handleAiAction}
                />
              ) : (
                <Card className="py-12 text-center text-xs text-[var(--text-subtle)]">当前配置中未解析到任何 Server / Location 路由</Card>
              )
            ) : (
              <Card className="max-w-3xl divide-y divide-[var(--border)]">
                {history.length === 0 ? (
                  <div className="py-12 text-center text-xs text-[var(--text-subtle)]">暂无历史变更记录</div>
                ) : (
                  history.map((h) => (
                    <div key={h.id} className="flex flex-wrap items-center justify-between gap-3 p-4 text-xs">
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-[var(--text)]">{h.title}</span>
                          <Badge tone={h.risk_level === 'L3' ? 'danger' : h.risk_level === 'L2' ? 'warning' : 'success'}>{h.risk_level}</Badge>
                          <Badge tone={h.status === 'applied' ? 'success' : h.status === 'pending' ? 'warning' : 'neutral'}>{h.status}</Badge>
                        </div>
                        <div className="font-mono text-[11px] text-[var(--text-subtle)]">
                          {h.id} · 发起 @{h.requester} {h.approver ? `· 审批 @${h.approver}` : ''} · {formatTime(h.created_at)}
                        </div>
                      </div>
                      {h.status === 'applied' && inst.can_approve && (
                        <Button variant="outline" size="sm" disabled={rollbackMut.isPending} onClick={() => setRollbackTarget(h)} className="text-[var(--danger)]">
                          <RotateCcw className="h-3.5 w-3.5" />一键回滚
                        </Button>
                      )}
                    </div>
                  ))
                )}
              </Card>
            )}
          </main>

          <NginxAiDrawer
            open={aiOpen}
            instance={inst}
            activeContext={activeCtx}
            pendingCommand={pendingAiCmd}
            onConsumePendingCommand={consumePendingAiCmd}
            onClose={() => setAiOpen(false)}
          />
        </div>
      </div>

      <ConfirmDialog
        open={!!rollbackTarget}
        title="回滚 Nginx 变更"
        targetLabel={rollbackTarget ? `${inst.name} · ${rollbackTarget.title} (${rollbackTarget.id})` : undefined}
        description="将从快照恢复变更前的配置并重新加载 Nginx，可能影响当前线上流量。"
        confirmLabel="确认回滚"
        loading={rollbackMut.isPending}
        loadingLabel="回滚中…"
        onCancel={() => setRollbackTarget(null)}
        onConfirm={() => rollbackTarget && rollbackMut.mutate(rollbackTarget, { onSuccess: () => setRollbackTarget(null) })}
      />

      <NginxShareDialog instance={shareOpen ? inst : null} onClose={() => setShareOpen(false)} />
    </div>
  );
}
