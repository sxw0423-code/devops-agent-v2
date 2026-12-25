import { useState } from 'react';
import { Copy, Globe, Lock, Sparkles } from 'lucide-react';
import { toast } from 'sonner';
import type { NginxDomainItem, NginxRouteItem, NginxUpstreamItem } from '@/api/types';
import { SlidingSegmented } from '@/components/ui/LiquidGlass';
import { Badge, Button, Card } from '@/components/ui/primitives';

function FlowArrow({ label }: { label: string }) {
  return (
    <div className="flex w-10 shrink-0 flex-col items-center justify-center xl:w-14">
      <span className="mb-1 max-w-full truncate font-mono text-[9.5px] text-[var(--text-subtle)]" title={label}>{label}</span>
      <svg className="h-4 w-full" viewBox="0 0 56 16" fill="none">
        <line x1="2" y1="8" x2="46" y2="8" stroke="var(--brand-teal)" strokeWidth="1.8" className="nginx-flow-line" />
        <path d="M42 4 L50 8 L42 12" stroke="var(--brand-teal)" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </div>
  );
}

const BAR_COLORS = ['#00447C', '#007B84', '#2563eb', '#0891b2'];

function renderNginxLine(line: string) {
  const hashIdx = line.indexOf('#');
  const code = hashIdx >= 0 ? line.slice(0, hashIdx) : line;
  const comment = hashIdx >= 0 ? line.slice(hashIdx) : '';
  const parts = code.split(/(\b(?:upstream|server|location|proxy_pass|proxy_connect|proxy_connect_allow|proxy_connect_address|proxy_connect_connect_timeout|proxy_connect_read_timeout|proxy_connect_send_timeout|resolver|grpc_pass|fastcgi_pass|uwsgi_pass|scgi_pass|rewrite|try_files|proxy_set_header|proxy_read_timeout|proxy_connect_timeout|limit_req|return|root|alias|expires|access_log|least_conn|ip_hash)\b|\b(?:weight=\d+|max_fails=\d+|fail_timeout=\d+[smhd]?|valid=\d+[smhd]?|backup|down)\b|https?:\/\/[^\s;]+)/g);
  return (
    <>
      {parts.map((part, idx) => {
        if (!part) return null;
        if (/^(upstream|server|location|proxy_pass|proxy_connect|proxy_connect_allow|proxy_connect_address|proxy_connect_connect_timeout|proxy_connect_read_timeout|proxy_connect_send_timeout|resolver|grpc_pass|fastcgi_pass|uwsgi_pass|scgi_pass|rewrite|try_files|proxy_set_header|proxy_read_timeout|proxy_connect_timeout|limit_req|return|root|alias|expires|access_log|least_conn|ip_hash)$/.test(part)) {
          return <span key={idx} className="font-semibold text-[var(--accent)]">{part}</span>;
        }
        if (/^(weight=|max_fails=|fail_timeout=|valid=|backup$|down$)/.test(part)) {
          return <span key={idx} className="text-[var(--warning)]">{part}</span>;
        }
        if (/^https?:\/\//.test(part)) {
          return <span key={idx} className="text-[var(--brand-teal)]">{part}</span>;
        }
        return <span key={idx}>{part}</span>;
      })}
      {comment && <span className="italic text-[var(--text-subtle)]">{comment}</span>}
    </>
  );
}

export function NginxTrafficPipeline({
  instanceName,
  domain,
  route,
  upstream,
  sharedByRoutes,
  searchQuery,
  cached,
  onAiAction,
}: {
  instanceName: string;
  domain: NginxDomainItem;
  route: NginxRouteItem;
  upstream: NginxUpstreamItem | null;
  sharedByRoutes: string[];
  searchQuery: string;
  cached?: boolean;
  onAiAction: (prompt: string, autoSend?: boolean) => void;
}) {
  const [codeTab, setCodeTab] = useState<'location' | 'upstream'>('location');
  const q = searchQuery.trim().toLowerCase();
  const activeServers = upstream ? upstream.servers.filter((s) => s.state === 'active') : [];
  const activeWeightSum = activeServers.reduce((acc, s) => acc + s.weight, 0) || 1;
  const codeLines = codeTab === 'upstream' && upstream ? upstream.snippet : route.snippet;
  return (
    <div className="space-y-4">
      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] px-5 py-3 text-xs">
          <div className="flex items-center gap-2">
            <span className="font-semibold text-[var(--text)]">当前聚焦流量链路</span>
            <span className="font-mono text-[var(--text-muted)]">{domain.name} {route.mod} {route.path}</span>
          </div>
          <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[var(--brand-teal)]">
            <span className="h-1.5 w-1.5 rounded-full bg-[var(--brand-teal)]" />{cached ? '配置快照视图' : '实时同步最新配置'}
          </span>
        </div>

        <div className="nginx-dot-bg p-3.5">
          <div className="flex flex-row items-stretch justify-between gap-1.5 overflow-x-auto pb-1">
            <div className="lg-card-dense min-w-[126px] flex-1 space-y-1.5 rounded-xl p-3">
              <div className="flex items-center justify-between gap-1 text-[11px] text-[var(--text-subtle)]">
                <span>入口站点</span>
                <span className="rounded bg-white/45 px-1.5 py-0.5 font-mono dark:bg-white/[0.06]">:{domain.listen}</span>
              </div>
              <div className="flex items-center gap-1.5 font-mono text-xs font-semibold text-[var(--text)]" title={domain.name}>
                {domain.ssl ? <Lock className="h-3.5 w-3.5 shrink-0 text-[var(--brand-teal)]" /> : <Globe className="h-3.5 w-3.5 shrink-0 text-[var(--text-subtle)]" />}
                <span className="truncate">{domain.name}</span>
              </div>
              <div className="text-[11px] text-[var(--text-subtle)]">{domain.ssl ? 'HTTPS · TLS 已启用' : 'HTTP 明文入口'}</div>
            </div>

            <FlowArrow label={`#${route.order}`} />

            <div className="lg-card-dense min-w-[126px] flex-1 space-y-1.5 rounded-xl border-[var(--accent)]/50 p-3">
              <div className="flex items-center justify-between gap-1 text-[11px] text-[var(--text-subtle)]">
                <span>路由规则</span>
                <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono font-semibold text-[var(--accent)]">{route.mod}</span>
              </div>
              <div className="truncate font-mono text-xs font-semibold text-[var(--text)]" title={route.path}>{route.path}</div>
              <div className="flex flex-wrap gap-1">
                {route.policies.length > 0 ? (
                  route.policies.map((p) => (
                    <span key={p} className="rounded border border-[var(--border)]/70 bg-white/45 px-1.5 py-0.5 text-[10px] text-[var(--text-muted)] dark:bg-white/[0.06]">{p}</span>
                  ))
                ) : (
                  <span className="text-[11px] text-[var(--text-subtle)]">默认代理策略</span>
                )}
              </div>
            </div>

            <FlowArrow label={upstream ? 'proxy' : route.target_type === 'forward_proxy' ? 'CONNECT' : route.target_type} />

            <div className="lg-card-dense min-w-[126px] flex-1 space-y-1.5 rounded-xl p-3">
              <div className="flex items-center justify-between gap-1 text-[11px] text-[var(--text-subtle)]">
                <span>{upstream ? '目标上游集群' : route.target_type === 'forward_proxy' ? '正向代理隧道' : '直出目标'}</span>
                {upstream && <span className="font-mono text-[var(--brand-teal)]">{activeServers.length}/{upstream.servers.length} 活跃</span>}
              </div>
              <div className="truncate font-mono text-xs font-semibold text-[var(--text)]" title={route.target}>{route.target}</div>
              <div className="text-[11px] text-[var(--text-subtle)]">
                {upstream ? upstream.strategy : route.target_type === 'forward_proxy' ? 'HTTP/HTTPS 正向隧道透传' : '不经过后端上游'}
              </div>
            </div>
          </div>

          {upstream && (
            <div className="mt-4 space-y-3 border-t border-[var(--border)] pt-4">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold text-[var(--text)]">后端节点流量分配</span>
                  <Badge tone="neutral">{upstream.strategy}</Badge>
                  {sharedByRoutes.length > 1 && (
                    <Badge tone="warning" className="cursor-help">
                      <span title={sharedByRoutes.join(' / ')}>被 {sharedByRoutes.length} 条路由共用</span>
                    </Badge>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => onAiAction(`给 upstream ${upstream.name} 新增一个后端节点 <IP:端口> weight=4`, false)}
                  className="text-xs font-medium text-[var(--accent)] hover:underline cursor-pointer"
                >
                  + AI 扩容节点
                </button>
              </div>

              <div className="lg-well flex h-2.5 w-full gap-0.5 overflow-hidden rounded-full p-0.5">
                {activeServers.map((s, idx) => (
                  <div
                    key={s.addr}
                    style={{ width: `${Math.round((s.weight / activeWeightSum) * 100)}%`, backgroundColor: BAR_COLORS[idx % BAR_COLORS.length] }}
                    title={`${s.addr} (${Math.round((s.weight / activeWeightSum) * 100)}%)`}
                    className="h-full rounded-full transition-all"
                  />
                ))}
              </div>

              <div className="space-y-2">
                {upstream.servers.map((s) => {
                  const pct = s.state === 'active' ? Math.round((s.weight / activeWeightSum) * 100) : 0;
                  const hi = Boolean(q && s.addr.toLowerCase().includes(q));
                  const dotCls = s.state === 'active' ? 'bg-[var(--brand-teal)]' : s.state === 'backup' ? 'bg-[var(--warning)]' : 'bg-[var(--danger)]';
                  const tone = s.state === 'active' ? 'success' : s.state === 'backup' ? 'warning' : 'danger';
                  return (
                    <div
                      key={s.addr}
                      className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 text-xs ${
                        hi ? 'border-[var(--accent)] bg-[var(--accent-soft)]/50' : 'lg-card-dense border-transparent'
                      }`}
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        <span className={`h-2 w-2 shrink-0 rounded-full ${dotCls}`} />
                        <span className="font-mono font-semibold text-[var(--text)]">{s.addr}</span>
                        <span className="font-mono text-[11px] text-[var(--text-subtle)]">weight={s.weight} · max_fails={s.max_fails}</span>
                      </div>
                      <div className="flex shrink-0 items-center gap-2.5">
                        <span className="font-mono text-[11px] text-[var(--text-muted)]">{s.state === 'active' ? `${pct}%` : '—'}</span>
                        <Badge tone={tone}>{s.state.toUpperCase()}</Badge>
                        <button
                          type="button"
                          onClick={() => onAiAction(`把 upstream ${upstream.name} 中 ${s.addr} 的权重调整为 `, false)}
                          className="h-6 rounded-md border border-[var(--border)] px-2 text-[11px] text-[var(--text)] hover:border-[var(--accent)] cursor-pointer"
                        >
                          调权
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            onAiAction(
                              `把 upstream ${upstream.name} 中的 ${s.addr} ${s.state === 'down' ? '恢复上线（去掉 down）' : '临时摘流标记为 down'}`,
                              true,
                            )
                          }
                          className={`h-6 rounded-md border border-[var(--border)] px-2 text-[11px] cursor-pointer ${
                            s.state === 'down' ? 'text-[var(--brand-teal)] hover:border-[var(--brand-teal)]' : 'text-[var(--danger)] hover:border-[var(--danger)]'
                          }`}
                        >
                          {s.state === 'down' ? '恢复' : '摘流'}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </Card>

      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] px-5 py-3 text-xs">
          <SlidingSegmented
            size="xs"
            value={codeTab}
            onChange={(next) => setCodeTab(next as typeof codeTab)}
            options={[
              { id: 'location', label: 'Location 配置' },
              ...(upstream ? [{ id: 'upstream', label: 'Upstream 配置' }] : []),
            ]}
          />
          <div className="flex flex-wrap items-center gap-1.5">
            {['改超时', '加限流', '修改路由'].map((act) => (
              <button
                key={act}
                type="button"
                onClick={() => onAiAction(`针对 ${domain.name} ${route.mod} ${route.path}，帮我${act}：`, false)}
                className="h-7 rounded-lg border border-[var(--border)] px-2.5 text-[11px] text-[var(--text)] hover:border-[var(--accent)] cursor-pointer"
              >
                {act}
              </button>
            ))}
            <Button
              variant="outline"
              size="sm"
              className="h-7 px-2 text-[11px]"
              onClick={() => {
                void navigator.clipboard?.writeText(codeLines.join('\n'));
                toast.success('已复制当前实时配置片段');
              }}
            >
              <Copy className="h-3 w-3" />复制
            </Button>
            <Button size="sm" className="h-7 px-3 text-[11px]" onClick={() => onAiAction(`针对「${instanceName}」的 ${domain.name} ${route.mod} ${route.path}，帮我`, false)}>
              <Sparkles className="h-3 w-3" />AI 自由修改
            </Button>
          </div>
        </div>
        <div className="lg-well overflow-x-auto p-4 font-mono text-xs leading-6 text-[var(--text)]">
          {codeLines.map((ln, idx) => (
            <div key={idx} className="flex gap-3">
              <span className="w-5 shrink-0 select-none text-right text-[var(--text-subtle)]/60">{idx + 1}</span>
              <span className="whitespace-pre">{renderNginxLine(ln)}</span>
            </div>
          ))}
        </div>
      </Card>
    </div>
  );
}
