import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, ExternalLink, Loader2, Play, RotateCcw, Send, Server } from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/api/client';
import { UnifiedDiffView } from '@/components/cards/CardRenderer';
import { Badge, Button, Card } from '@/components/ui/primitives';

export function NginxProbeResultCard({ title, payload }: { title: string; payload: Record<string, unknown> }) {
  const id = String(payload.id || '');
  const nodes = Array.isArray(payload.nodes) ? payload.nodes.map(String) : [];
  const confPath = String(payload.conf_path || '');
  const owner = String(payload.owner_username || '');
  const shared = Array.isArray(payload.shared_users) ? payload.shared_users : [];
  const meta = (payload.probe_meta && typeof payload.probe_meta === 'object' ? payload.probe_meta : {}) as Record<string, unknown>;
  const syntaxOk = meta.syntax_ok !== false;

  return (
    <Card className="overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)]/70 bg-[#00447C]/[0.04] px-4 py-2.5 text-xs dark:bg-white/[0.04]">
        <div className="flex items-center gap-2 font-semibold text-[var(--text)]">
          <Server className="h-4 w-4 text-[var(--accent)]" />
          <span>{title}</span>
        </div>
        <Badge tone={syntaxOk ? 'success' : 'warning'}>{syntaxOk ? 'nginx -t 正常' : '语法待检查'}</Badge>
      </div>
      <div className="grid grid-cols-2 gap-3 p-4 text-xs sm:grid-cols-4">
        <div>
          <div className="text-[var(--text-subtle)]">节点 IP</div>
          <div className="mt-0.5 font-mono font-medium text-[var(--text)]">{nodes.join(', ') || '—'}</div>
        </div>
        <div>
          <div className="text-[var(--text-subtle)]">版本</div>
          <div className="mt-0.5 font-mono font-medium text-[var(--text)] whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{String(meta.version || 'unknown')}</div>
        </div>
        <div>
          <div className="text-[var(--text-subtle)]">主配置</div>
          <div className="mt-0.5 truncate font-mono font-medium text-[var(--text)]" title={confPath}>{confPath || '—'}</div>
        </div>
        <div>
          <div className="text-[var(--text-subtle)]">Owner / 分享</div>
          <div className="mt-0.5 font-medium text-[var(--text)]">@{owner} · {shared.length} 人</div>
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border)]/70 bg-white/25 px-4 py-2 text-xs dark:bg-white/[0.03]">
        <span className="text-[var(--text-subtle)]">查看详情或变更时将实时读取线上最新配置</span>
        {id && (
          <Link to={`/nginx/${id}`} className="inline-flex items-center gap-1 font-medium text-[var(--accent)] hover:underline">
            进入聚焦流量工作台 <ExternalLink className="h-3 w-3" />
          </Link>
        )}
      </div>
    </Card>
  );
}
export function NginxChangePreviewCard({ title, payload }: { title: string; payload: Record<string, unknown> }) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [approvalId, setApprovalId] = useState<string | null>(null);
  const [approvalVer, setApprovalVer] = useState<number>(1);
  const [phase, setPhase] = useState<'preview' | 'submitted' | 'applied' | 'rolled_back'>('preview');

  const instanceId = String(payload.instance_id || '');
  const owner = String(payload.owner_username || '');
  const nodes = Array.isArray(payload.nodes) ? payload.nodes.map(String) : [];
  const canSelfApprove = Boolean(payload.can_self_approve);
  const digest = String(payload.preview_digest || '');
  const unifiedDiff = String(payload.unified_diff || '');
  const reason = String(payload.reason || '');
  const br = (payload.blast_radius && typeof payload.blast_radius === 'object' ? payload.blast_radius : {}) as {
    affected_routes?: string[];
    warnings?: string[];
    risk_level?: string;
  };
  const risk = br.risk_level || 'L2';

  const invalidateNginxQueries = () => {
    if (instanceId) {
      void qc.invalidateQueries({ queryKey: ['nginx-topology', instanceId] });
      void qc.invalidateQueries({ queryKey: ['nginx-history', instanceId] });
    }
    void qc.invalidateQueries({ queryKey: ['nginx-instances'] });
    void qc.invalidateQueries({ queryKey: ['approvals'] });
  };

  async function submitApproval(andSelfApprove: boolean) {
    if (!instanceId) return;
    setBusy(true);
    try {
      let curApprovalId = approvalId;
      let curApprovalVer = approvalVer;
      if (!curApprovalId) {
        const prop = await apiFetch<{ approval_id: string; version: number }>(`/api/v2/nginx/instances/${instanceId}/propose`, {
          method: 'POST',
          body: JSON.stringify({ draft: payload, reason }),
        });
        curApprovalId = prop.approval_id;
        curApprovalVer = prop.version;
        setApprovalId(prop.approval_id);
        setApprovalVer(prop.version);
        setPhase('submitted');
        invalidateNginxQueries();
      }
      if (andSelfApprove) {
        const apr = await apiFetch<{ version: number }>(`/api/v2/approvals/${curApprovalId}/approve`, {
          method: 'POST',
          body: JSON.stringify({ expected_version: curApprovalVer, comment: '实例负责人自审并滚动生效' }),
        });
        setApprovalVer(apr.version);
        setPhase('applied');
        invalidateNginxQueries();
        toast.success(`已自审并滚动生效（${nodes.length} 台节点），已刷新实时配置`);
      } else {
        toast.success(`已提交审批单 ${curApprovalId}`);
      }
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function handleRollback() {
    if (!approvalId) return;
    setBusy(true);
    try {
      await apiFetch(`/api/v2/approvals/${approvalId}/rollback`, {
        method: 'POST',
        body: JSON.stringify({ expected_version: approvalVer, comment: '从预览卡一键回滚' }),
      });
      setPhase('rolled_back');
      invalidateNginxQueries();
      toast.success('已从快照一键回滚并刷新实时配置');
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="@container overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)]/70 bg-[#00447C]/[0.04] px-4 py-2.5 text-xs dark:bg-white/[0.04]">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold text-[var(--text)]">{title}</span>
          <Badge tone={risk === 'L3' ? 'danger' : risk === 'L2' ? 'warning' : 'success'}>{risk}</Badge>
          <Badge tone="success">影子 nginx -t 通过</Badge>
        </div>
        {digest && <span className="font-mono text-[11px] text-[var(--text-subtle)]">CAS:{digest.slice(0, 10)}</span>}
      </div>
      <div className="space-y-3 p-4 text-xs">
        <div className="grid grid-cols-1 gap-2.5 @lg:grid-cols-2">
          <div className="lg-well rounded-lg p-2.5">
            <div className="text-[11px] text-[var(--text-subtle)]">影响半径（Blast Radius）</div>
            <div className="mt-0.5 font-mono text-[var(--text)]">{br.affected_routes?.length ? br.affected_routes.join(' · ') : '局部隔离变更'}</div>
            <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">金丝雀滚动节点：{nodes.join(' → ')}</div>
          </div>
          <div className="lg-well rounded-lg p-2.5">
            <div className="text-[11px] text-[var(--text-subtle)]">审批权判定</div>
            <div className="mt-0.5 text-[var(--text)]">
              {canSelfApprove ? '您是实例 Owner 或管理员，支持直接「自审并滚动生效」' : `您是获分享协作者，提交后须由 Owner (@${owner}) 或管理员审批`}
            </div>
          </div>
        </div>
        {br.warnings && br.warnings.length > 0 && (
          <div className="flex items-start gap-2 rounded-lg border border-[var(--danger)]/30 bg-[var(--danger-soft)] p-2.5 text-[var(--danger)]">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="space-y-0.5">{br.warnings.map((w, i) => <div key={i}>{w}</div>)}</div>
          </div>
        )}
        <UnifiedDiffView diffText={unifiedDiff} />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border)]/70 bg-white/25 px-4 py-2.5 text-xs dark:bg-white/[0.03]">
        <div className="text-[var(--text-muted)]">
          {phase === 'applied' && <span className="inline-flex items-center gap-1 text-[var(--success)]"><CheckCircle2 className="h-3.5 w-3.5" />已生效（单号 {approvalId}）</span>}
          {phase === 'submitted' && <span>已提交审批单 <Link to="/approvals" className="font-mono text-[var(--accent)] underline">{approvalId}</Link></span>}
          {phase === 'rolled_back' && <span>已一键回滚（单号 {approvalId}）</span>}
        </div>
        <div className="flex items-center gap-2">
          {phase === 'preview' && canSelfApprove && (
            <>
              <Button variant="outline" size="sm" disabled={busy} onClick={() => void submitApproval(false)}>
                <Send className="h-3.5 w-3.5" />仅提交审批单
              </Button>
              <Button size="sm" disabled={busy} onClick={() => void submitApproval(true)}>
                {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}自审并滚动生效
              </Button>
            </>
          )}
          {phase === 'preview' && !canSelfApprove && (
            <Button size="sm" disabled={busy} onClick={() => void submitApproval(false)}>
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}提交审批单
            </Button>
          )}
          {phase === 'submitted' && canSelfApprove && (
            <Button size="sm" disabled={busy} onClick={() => void submitApproval(true)}>
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}自审并滚动生效
            </Button>
          )}
          {phase === 'applied' && (
            <Button variant="outline" size="sm" disabled={busy} onClick={() => void handleRollback()} className="text-[var(--danger)]">
              <RotateCcw className="h-3.5 w-3.5" />一键回滚
            </Button>
          )}
        </div>
      </div>
    </Card>
  );
}
