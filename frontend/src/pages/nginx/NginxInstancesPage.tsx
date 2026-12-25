import { useMemo, useState } from 'react';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2, Radar, Search, Server, Sparkles, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/api/client';
import type { NginxInstanceItem } from '@/api/types';
import { SlidingSegmented, useScrolledHeader } from '@/components/ui/LiquidGlass';
import { Badge, Button, Card, Input } from '@/components/ui/primitives';
import { useAuth } from '@/hooks/useAuth';
import { cn, formatTime } from '@/lib/utils';
import { ForwardShareIcon, NginxShareDialog } from './NginxShareDialog';

export function NginxInstancesPage() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { user, hasPerm } = useAuth();
  const { scrolled, onScroll } = useScrolledHeader();
  const [filter, setFilter] = useState<'all' | 'mine' | 'shared'>('all');
  const [search, setSearch] = useState('');
  const [shareId, setShareId] = useState<string | null>(null);
  const [probingIds, setProbingIds] = useState<Record<string, boolean>>({});

  const { data: instances = [], isPending } = useQuery({
    queryKey: ['nginx-instances'],
    queryFn: () => apiFetch<NginxInstanceItem[]>('/api/v2/nginx/instances'),
  });

  const handleReprobe = async (inst: NginxInstanceItem) => {
    if (probingIds[inst.id]) return;
    setProbingIds((prev) => ({ ...prev, [inst.id]: true }));
    try {
      const updated = await apiFetch<NginxInstanceItem>(`/api/v2/nginx/instances/${inst.id}/probe`, {
        method: 'POST',
      });
      qc.setQueryData<NginxInstanceItem[]>(['nginx-instances'], (prev) =>
        prev ? prev.map((item) => (item.id === updated.id ? updated : item)) : [updated],
      );
      void qc.invalidateQueries({ queryKey: ['nginx-topology', updated.id] });
      const ver = updated.probe_meta?.version || 'nginx';
      if (updated.probe_meta?.syntax_ok === false) {
        toast.warning(`${updated.name} 重新探测完成（${ver}），nginx -t 存在语法告警`);
      } else {
        toast.success(`${updated.name} 重新探测成功（${ver}，状态正常）`);
      }
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setProbingIds((prev) => {
        const next = { ...prev };
        delete next[inst.id];
        return next;
      });
    }
  };

  const [deleteTarget, setDeleteTarget] = useState<NginxInstanceItem | null>(null);
  const deleteMut = useMutation({
    mutationFn: (id: string) => apiFetch(`/api/v2/nginx/instances/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['nginx-instances'] });
      toast.success('已移除该 Nginx 实例纳管');
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return instances.filter((i) => {
      if (filter === 'mine' && !i.is_owner) return false;
      if (filter === 'shared' && (i.is_owner || !i.shared_users.includes(user?.username || ''))) return false;
      if (!q) return true;
      return (
        i.name.toLowerCase().includes(q) ||
        i.nodes.join(',').includes(q) ||
        i.conf_path.toLowerCase().includes(q) ||
        i.owner_username.toLowerCase().includes(q)
      );
    });
  }, [instances, filter, search, user?.username]);

  const activeShareInst = useMemo(() => instances.find((i) => i.id === shareId) || null, [instances, shareId]);

  const goChatRegister = () => {
    const prompt = '帮我录入 Nginx 实例，IP 为 <目标IP>，nginx.conf 路径为 /etc/nginx/nginx.conf，命名为 <实例名>';
    navigate(`/?prompt=${encodeURIComponent(prompt)}`);
  };

  return (
    <div className="flex h-full flex-col overflow-hidden bg-transparent">
      <header
        className={cn(
          'lg-chrome lg-lens-refract mx-4 mt-3 mb-2 flex min-h-[52px] shrink-0 flex-wrap items-center justify-between gap-2 rounded-2xl px-4 py-2 transition-shadow',
          scrolled && 'lg-header-scrolled',
        )}
      >
        <div className="flex min-w-0 items-center gap-2">
          <Server className="h-[18px] w-[18px] shrink-0 text-[var(--brand-blue)]" />
          <h1 className="shrink-0 text-[15px] leading-6 font-semibold tracking-tight text-[var(--text)]">UPNGX 管理</h1>
          <span className="hidden truncate text-xs text-[var(--text-subtle)] xl:inline">· 按用户级隔离可见，点击任意行进入聚焦流量工作台</span>
        </div>
        {hasPerm('nginx:instance') && (
          <Button size="sm" onClick={goChatRegister}>
            <Sparkles className="h-3.5 w-3.5" />去对话录入新实例
          </Button>
        )}
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-6 pt-2 pb-6" onScroll={onScroll}>
      <div className="mx-auto max-w-6xl space-y-4">
        <div className="lg-pill flex flex-wrap items-center justify-between gap-3 rounded-2xl px-3.5 py-2">
          <div className="flex flex-wrap items-center gap-2.5">
            <SlidingSegmented
              value={filter}
              onChange={setFilter}
              options={[
                { id: 'all', label: '全部可见' },
                { id: 'mine', label: '我录入的' },
                { id: 'shared', label: '获分享的' },
              ]}
            />
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-subtle)]" />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索实例名 / IP / 配置路径…"
                className="h-8 w-64 pl-8 text-xs"
              />
            </div>
          </div>
          <span className="text-xs text-[var(--text-subtle)]">共 <strong className="tabular-nums text-[var(--text)]">{filtered.length}</strong> 个实例</span>
        </div>

        <Card className="overflow-x-auto">
          {isPending ? (
            <div className="py-16 text-center text-xs text-[var(--text-subtle)]">正在加载实例列表…</div>
          ) : filtered.length === 0 ? (
            <div className="py-16 text-center text-xs text-[var(--text-subtle)]">
              <Server className="mx-auto mb-2.5 h-8 w-8 opacity-40" />
              <div>暂无可见 UPNGX 实例</div>
              {hasPerm('nginx:instance') && (
                <Button size="sm" variant="outline" className="mt-3" onClick={goChatRegister}>
                  <Sparkles className="h-3.5 w-3.5" />通过对话录入第一台实例
                </Button>
              )}
            </div>
          ) : (
            <table className="w-full border-collapse text-left">
              <thead>
                <tr className="border-b border-[var(--border)]/60 bg-[#00447C]/[0.045] text-[11px] font-semibold text-[var(--text-muted)] whitespace-nowrap dark:bg-white/[0.045]">
                  <th className="px-3 py-2.5">实例名称 / 主配置</th>
                  <th className="px-3 py-2.5">节点 IP</th>
                  <th className="px-3 py-2.5">版本</th>
                  <th className="px-3 py-2.5">Owner</th>
                  <th className="px-3 py-2.5">分享协作者</th>
                  <th className="px-3 py-2.5">状态</th>
                  <th className="px-3 py-2.5 text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border)]/60">
                {filtered.map((inst) => (
                  <tr
                    key={inst.id}
                    onClick={() => navigate(`/nginx/${inst.id}`)}
                    className="cursor-pointer transition-colors hover:bg-[var(--accent-soft)]/35"
                  >
                    <td className="px-3 py-3">
                      <div className="max-w-[220px]">
                        <div className="text-xs font-semibold text-[var(--text)] break-words">{inst.name}</div>
                        <div className="mt-0.5 font-mono text-[11px] text-[var(--text-subtle)] break-all" title={inst.conf_path}>{inst.conf_path}</div>
                      </div>
                    </td>
                    <td className="px-3 py-3 font-mono text-xs">
                      <div className="flex flex-wrap gap-1">
                        {inst.nodes.map((ip) => (
                          <span key={ip} className="rounded border border-[var(--border)]/70 bg-slate-900/[0.045] px-1.5 py-0.5 text-[11px] dark:bg-white/[0.07]">{ip}</span>
                        ))}
                      </div>
                    </td>
                    <td className="px-3 py-3 font-mono text-xs text-[var(--text-muted)]">
                      <div
                        title={inst.probe_meta?.version || undefined}
                        className="max-w-[200px] whitespace-pre-wrap break-words [overflow-wrap:anywhere] leading-relaxed"
                      >
                        {inst.probe_meta?.version || '—'}
                      </div>
                    </td>
                    <td className="px-3 py-3 whitespace-nowrap text-xs">
                      <span className="font-mono text-[var(--text)]">@{inst.owner_username}</span>
                      {inst.is_owner ? (
                        <Badge tone="accent" className="ml-1.5">我的</Badge>
                      ) : inst.shared_users.includes(user?.username || '') ? (
                        <Badge tone="success" className="ml-1.5">获分享</Badge>
                      ) : null}
                    </td>
                    <td className="px-3 py-3 text-xs text-[var(--text-muted)]">
                      {inst.shared_users.length > 0 ? inst.shared_users.map((u) => `@${u}`).join(', ') : '—'}
                    </td>
                    <td className="px-3 py-3 whitespace-nowrap">
                      <span
                        title={
                          inst.probe_meta?.syntax_ok === false
                            ? (inst.probe_meta?.syntax_output || 'nginx -t 语法检查未通过')
                            : inst.probe_meta?.last_probed_at
                              ? `nginx -t 正常 · 最近探测 ${formatTime(inst.probe_meta.last_probed_at)}`
                              : 'nginx -t 正常'
                        }
                      >
                        <Badge tone={inst.probe_meta?.syntax_ok === false ? 'warning' : 'success'}>
                          {inst.probe_meta?.syntax_ok === false ? '语法告警' : '正常'}
                        </Badge>
                      </span>
                      {inst.probe_meta?.last_probed_at && (
                        <div className="mt-0.5 font-mono text-[10px] text-[var(--text-subtle)]">
                          {formatTime(inst.probe_meta.last_probed_at)}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-3 whitespace-nowrap text-right" onClick={(e) => e.stopPropagation()}>
                      <div className="inline-flex items-center gap-1">
                        <button
                          type="button"
                          title="重新探测运行状态与 nginx -t 语法"
                          aria-label={`重新探测 ${inst.name}`}
                          disabled={Boolean(probingIds[inst.id])}
                          onClick={() => void handleReprobe(inst)}
                          className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--border)] text-[var(--text-muted)] transition hover:border-[var(--accent)] hover:text-[var(--accent)] cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {probingIds[inst.id] ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Radar className="h-3.5 w-3.5" />
                          )}
                        </button>
                        <button
                          type="button"
                          title="分享实例"
                          aria-label="分享实例"
                          onClick={() => setShareId(inst.id)}
                          className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--border)] text-[var(--text-muted)] transition hover:border-[var(--accent)] hover:text-[var(--accent)] cursor-pointer"
                        >
                          <ForwardShareIcon />
                        </button>
                        {inst.can_manage && (
                          <button
                            type="button"
                            title="移除纳管"
                            aria-label="移除纳管"
                            onClick={() => setDeleteTarget(inst)}
                            className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-transparent text-[var(--text-subtle)] transition hover:border-[var(--danger)]/40 hover:text-[var(--danger)] cursor-pointer"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
      </div>
      </div>

      <ConfirmDialog
        open={!!deleteTarget}
        title="移除实例纳管"
        targetLabel={deleteTarget ? `${deleteTarget.name} · ${deleteTarget.id}` : undefined}
        description="将删除此 Nginx 实例的纳管记录，不会修改目标机配置。"
        confirmLabel="确认移除"
        loading={deleteMut.isPending}
        loadingLabel="移除中…"
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => deleteTarget && deleteMut.mutate(deleteTarget.id, { onSuccess: () => setDeleteTarget(null) })}
      />

      <NginxShareDialog instance={activeShareInst} onClose={() => setShareId(null)} />
    </div>
  );
}
