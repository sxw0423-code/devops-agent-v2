import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  ExternalLink,
  Loader2,
  ShieldAlert,
  Terminal,
  XCircle,
} from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/api/client';
import type { HostOpsHostResult, HostOpsOperationItem } from '@/api/types';
import { Badge, Button, Card } from '@/components/ui/primitives';

function HostOpsHostsList({ hosts, defaultCollapsed = false }: { hosts: HostOpsHostResult[]; defaultCollapsed?: boolean }) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>(() => {
    const init: Record<string, boolean> = {};
    if (defaultCollapsed) {
      hosts.forEach((h) => {
        if (!h.ok) init[h.host] = true;
      });
      return init;
    }
    hosts.forEach((h, idx) => {
      if (hosts.length === 1 || !h.ok || idx === 0) init[h.host] = true;
    });
    return init;
  });
  const [copiedHost, setCopiedHost] = useState<string | null>(null);

  async function handleCopy(h: HostOpsHostResult) {
    const text =
      h.raw ||
      Object.entries(h.sections || {})
        .map(([k, v]) => `[${k}]\n${v}`)
        .join('\n\n') ||
      h.summary ||
      '';
    try {
      await navigator.clipboard.writeText(text);
      setCopiedHost(h.host);
      toast.success(`已复制 ${h.host} 原始输出`);
      setTimeout(() => setCopiedHost((cur) => (cur === h.host ? null : cur)), 1500);
    } catch {
      toast.error('复制失败，请手动选中复制');
    }
  }

  return (
    <div className="divide-y divide-[var(--border)]">
      {hosts.map((h) => {
        const isOpen = !!expanded[h.host];
        const sections = Object.entries(h.sections || {});
        return (
          <div key={h.host} className="px-4 py-2.5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                className="flex min-w-0 items-center gap-2 text-left font-medium text-[var(--text)]"
                onClick={() => setExpanded((p) => ({ ...p, [h.host]: !p[h.host] }))}
              >
                {isOpen ? (
                  <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-subtle)]" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-subtle)]" />
                )}
                {h.ok ? (
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--success)]" />
                ) : (
                  <XCircle className="h-3.5 w-3.5 shrink-0 text-[var(--danger)]" />
                )}
                <span className="font-mono font-semibold">{h.host}</span>
                {h.summary && (
                  <span className="truncate text-[11px] text-[var(--text-muted)]">{h.summary}</span>
                )}
              </button>
              <div className="flex shrink-0 items-center gap-2">
                {typeof h.duration_ms === 'number' && (
                  <span className="font-mono text-[11px] text-[var(--text-subtle)]">{h.duration_ms}ms</span>
                )}
                <Badge tone={h.ok ? 'success' : 'danger'}>{h.ok ? '成功' : '失败'}</Badge>
                <Button variant="ghost" size="sm" className="h-6 px-2 text-[11px]" onClick={() => void handleCopy(h)}>
                  {copiedHost === h.host ? <Check className="h-3 w-3 text-[var(--success)]" /> : <Copy className="h-3 w-3" />}
                  复制
                </Button>
              </div>
            </div>

            {isOpen && (
              <div className="mt-2.5 space-y-2 pl-5">
                {Array.isArray(h.commands) && h.commands.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {h.commands.map((cmd, ci) => (
                      <code
                        key={ci}
                        className="lg-well max-w-full break-all rounded-md px-2 py-0.5 font-mono text-[10.5px] text-[var(--text-muted)]"
                      >
                        $ {cmd}
                      </code>
                    ))}
                  </div>
                )}
                {sections.length > 0 ? (
                  <div className="space-y-1.5">
                    {sections.map(([secName, secVal]) => (
                      <div key={secName} className="lg-well rounded-lg p-2">
                        <div className="mb-1 font-mono text-[10.5px] font-semibold uppercase tracking-wide text-[var(--accent)]">
                          {secName}
                        </div>
                        <pre className="whitespace-pre-wrap break-all font-mono text-[11px] leading-5 text-[var(--text)]">
                          {secVal || '(空输出)'}
                        </pre>
                      </div>
                    ))}
                  </div>
                ) : (
                  <pre className="lg-well whitespace-pre-wrap break-all rounded-lg p-2 font-mono text-[11px] text-[var(--text-muted)]">
                    {h.raw || h.summary || '(无详细输出)'}
                  </pre>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}


export function HostOpsResultCard({ title, payload }: { title: string; payload: Record<string, unknown> }) {
  const hosts = (Array.isArray(payload.hosts) ? payload.hosts : []) as HostOpsHostResult[];
  const durationMs = Number(payload.duration_ms || 0);
  const total = Number(payload.total_targets ?? hosts.length);
  const succeeded = Number(payload.succeeded_targets ?? hosts.filter((h) => h.ok).length);
  const failed = Number(payload.failed_targets ?? Math.max(0, total - succeeded));
  const actionName = String(payload.action_name || title);
  const actionId = String(payload.action_id || '');

  return (
    <Card className="overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)]/70 bg-[#00447C]/[0.04] px-4 py-2.5 dark:bg-white/[0.04]">
        <div className="flex min-w-0 items-center gap-2">
          <Terminal className="h-4 w-4 shrink-0 text-[var(--brand-teal)]" />
          <span className="truncate text-xs font-semibold text-[var(--text)]">{actionName}</span>
          {actionId && <Badge tone="neutral">{actionId}</Badge>}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {durationMs > 0 && (
            <span className="inline-flex items-center gap-1 font-mono text-[11px] text-[var(--text-subtle)]">
              <Clock className="h-3 w-3" />{durationMs}ms
            </span>
          )}
          <Badge tone={failed === 0 ? 'success' : succeeded > 0 ? 'warning' : 'danger'}>
            成功 {succeeded}/{total}
          </Badge>
        </div>
      </div>

      {hosts.length === 0 ? (
        <div className="px-4 py-4 text-xs text-[var(--text-subtle)]">暂无主机执行输出。</div>
      ) : (
        <HostOpsHostsList hosts={hosts} />
      )}
    </Card>
  );
}

function formatCountdown(remainingSec: number): string {
  if (remainingSec <= 0) return '已过期';
  const m = Math.floor(remainingSec / 60);
  const s = remainingSec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}


export function HostOpsPreviewCard({ title, payload }: { title: string; payload: Record<string, unknown> }) {
  const initialOp = payload as unknown as HostOpsOperationItem;
  const [op, setOp] = useState<HostOpsOperationItem>(initialOp);
  const [cancelling, setCancelling] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const expiresMs = useMemo(() => (op.expires_at ? Date.parse(op.expires_at) : 0), [op.expires_at]);
  const remainingSec = expiresMs > 0 ? Math.max(0, Math.floor((expiresMs - nowMs) / 1000)) : 300;
  const isExpired = op.status === 'expired' || (op.status === 'pending' && expiresMs > 0 && remainingSec <= 0);

  useEffect(() => {
    if (op.status !== 'pending' || !expiresMs || isExpired) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [op.status, expiresMs, isExpired]);

  async function handleCancel() {
    if (cancelling || op.status !== 'pending') return;
    setCancelling(true);
    try {
      const updated = await apiFetch<HostOpsOperationItem>(`/api/v2/host-ops/operations/${op.id}/cancel`, {
        method: 'POST',
      });
      setOp((prev) => ({ ...prev, ...updated }));
      toast.success('已取消本次主机变更操作');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '取消失败');
    } finally {
      setCancelling(false);
    }
  }

  const targets = Array.isArray(op.targets) ? op.targets : [];
  const paramsEntries = Object.entries(op.params || {});
  const previews = Array.isArray(op.command_previews) ? op.command_previews : [];
  const fileDiffs = Array.isArray(op.file_diffs) ? op.file_diffs : [];
  const resultHosts = Array.isArray(op.result?.hosts) ? op.result!.hosts : [];
  const statusBadge =
    op.status === 'completed'
      ? { label: '已执行完成', tone: 'success' as const }
      : op.status === 'failed'
        ? { label: '执行失败', tone: 'danger' as const }
        : op.status === 'cancelled'
          ? { label: '已取消', tone: 'neutral' as const }
          : isExpired
            ? { label: '已过期', tone: 'warning' as const }
            : { label: '待管理员审批', tone: 'warning' as const };

  return (
    <Card className="overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)]/70 bg-[#00447C]/[0.04] px-4 py-2.5 dark:bg-white/[0.04]">
        <div className="flex min-w-0 items-center gap-2">
          <ShieldAlert className="h-4 w-4 shrink-0 text-[var(--warning)]" />
          <span className="truncate text-xs font-semibold text-[var(--text)]">{op.action_name || title}</span>
          <Badge tone="neutral">{op.action_id}</Badge>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {op.status === 'pending' && expiresMs > 0 && !isExpired && (
            <span className="inline-flex items-center gap-1 font-mono text-[11px] text-[var(--text-subtle)]">
              <Clock className="h-3 w-3" />{formatCountdown(remainingSec)}
            </span>
          )}
          <Badge tone={statusBadge.tone}>{statusBadge.label}</Badge>
        </div>
      </div>

      <div className="space-y-3 p-4 text-xs">
        {op.summary && <p className="text-[var(--text-muted)]">{op.summary}</p>}

        <div className="space-y-1">
          <div className="text-[11px] font-medium text-[var(--text-subtle)]">目标主机（{targets.length} 台）</div>
          <div className="flex flex-wrap gap-1.5">
            {targets.map((ip) => (
              <span key={ip} className="rounded-md border border-slate-900/10 bg-slate-900/[0.045] px-2 py-0.5 font-mono text-[11px] font-medium text-[var(--text)] hover:bg-slate-900/[0.085] dark:border-white/10 dark:bg-white/[0.06] dark:hover:bg-white/[0.12]">
                {ip}
              </span>
            ))}
          </div>
        </div>

        {paramsEntries.length > 0 && (
          <div className="space-y-1">
            <div className="text-[11px] font-medium text-[var(--text-subtle)]">已校验参数</div>
            <div className="flex flex-wrap gap-1.5">
              {paramsEntries.map(([k, v]) => (
                <span key={k} className="inline-flex items-center gap-1 rounded-md border border-slate-900/10 bg-slate-900/[0.045] px-2 py-0.5 font-mono text-[11px] hover:bg-slate-900/[0.085] dark:border-white/10 dark:bg-white/[0.06] dark:hover:bg-white/[0.12]">
                  <span className="text-[var(--text-subtle)]">{k}:</span>
                  <span className="break-all text-[var(--text)]">{typeof v === 'object' ? JSON.stringify(v) : String(v)}</span>
                </span>
              ))}
            </div>
          </div>
        )}

        {previews.length > 0 && (
          <div className="space-y-1">
            <div className="text-[11px] font-medium text-[var(--text-subtle)]">受控命令预览（密文已脱敏）</div>
            <div className="lg-well space-y-1 rounded-lg p-2 font-mono text-[11px] text-[var(--text-muted)]">
              {previews.map((cmd, idx) => (
                <div key={idx} className="break-all">$ {cmd}</div>
              ))}
            </div>
          </div>
        )}

        {fileDiffs.length > 0 && (
          <div className="space-y-1.5">
            <div className="text-[11px] font-medium text-[var(--text-subtle)]">配置文件变更 Diff 预览</div>
            <div className="space-y-2">
              {fileDiffs.map((item, idx) => (
                <div key={`${item.host}-${idx}`} className="lg-well overflow-hidden rounded-lg">
                  <div className="flex items-center justify-between border-b border-[var(--border)]/70 bg-[#00447C]/[0.04] px-2.5 py-1 font-mono text-[11px] dark:bg-white/[0.04]">
                    <span className="font-medium text-[var(--text)]">{item.host} · {item.file_path || '配置文件'}</span>
                    <Badge tone={item.changed === false ? 'neutral' : 'accent'}>
                      {item.changed === false ? '无变更' : '待写入'}
                    </Badge>
                  </div>
                  <pre className="max-h-52 overflow-auto p-2 font-mono text-[11px] leading-relaxed">
                    {(item.diff || '(无文件内容变更)').split('\n').map((line, li) => (
                      <div
                        key={li}
                        className={
                          line.startsWith('+') && !line.startsWith('+++')
                            ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                            : line.startsWith('-') && !line.startsWith('---')
                              ? 'bg-rose-500/12 text-rose-700 dark:text-rose-300'
                              : line.startsWith('@@')
                                ? 'text-[var(--accent)]'
                                : 'text-[var(--text-muted)]'
                        }
                      >
                        {line || ' '}
                      </div>
                    ))}
                  </pre>
                </div>
              ))}
            </div>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border)] pt-2.5 text-[11px] text-[var(--text-subtle)]">
          <span className="font-mono">
            单号 {op.id} · 摘要 {op.preview_digest?.slice(0, 12)}
          </span>
          {op.status === 'pending' ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="outline" size="sm" disabled={cancelling} onClick={() => void handleCancel()}>
                {cancelling && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                取消
              </Button>
              {op.approval_id ? (
                <Link
                  to="/approvals"
                  className="inline-flex items-center gap-1 rounded-full bg-[var(--brand-red-soft)] px-2.5 py-1 text-[11px] font-semibold text-[var(--brand-red)] hover:underline"
                >
                  已提交管理员审批 {op.approval_id} <ExternalLink className="h-3 w-3" />
                </Link>
              ) : (
                <span className="inline-flex items-center rounded-full bg-[var(--brand-red-soft)] px-2.5 py-1 text-[11px] font-semibold text-[var(--brand-red)]">
                  仅管理员审批，本人不可确认
                </span>
              )}
            </div>
          ) : (
            <div className="flex items-center gap-2">
              {op.approval_id && (
                <Link
                  to="/approvals"
                  className="inline-flex items-center gap-1 rounded-full bg-[var(--brand-red-soft)] px-2.5 py-1 text-[11px] font-semibold text-[var(--brand-red)] hover:underline"
                >
                  审批单 {op.approval_id} <ExternalLink className="h-3 w-3" />
                </Link>
              )}
              <Button variant="outline" size="sm" disabled>
                {op.status === 'cancelled' ? '已取消' : op.status === 'completed' ? '已完成' : statusBadge.label}
              </Button>
            </div>
          )}
        </div>

        {op.error_detail && (
          <div className="rounded-lg border border-[var(--danger)]/30 bg-[var(--danger-soft)]/50 px-3 py-2 text-[var(--danger)]">
            {op.error_detail}
          </div>
        )}
      </div>

      {resultHosts.length > 0 && (
        <div className="border-t border-[var(--border)]">
          <div className="bg-[var(--surface-muted)]/30 px-4 py-1.5 text-[11px] font-medium text-[var(--text-subtle)]">
            逐主机执行回执（成功 {op.result?.succeeded_targets ?? resultHosts.filter((h) => h.ok).length}/{op.result?.total_targets ?? resultHosts.length}）
          </div>
          <HostOpsHostsList hosts={resultHosts} defaultCollapsed />
        </div>
      )}
    </Card>
  );
}
