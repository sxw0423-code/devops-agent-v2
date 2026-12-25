import { useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight, CheckCircle2, ExternalLink, GitBranch, MessageSquarePlus, Power } from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/api/client';
import { Badge, Button, Card } from '@/components/ui/primitives';

interface DraftNode { id: string; type: string; label: string }
interface DraftEdge { id?: string; source: string; source_handle?: string; target: string; label?: string }

const TYPE_LABEL: Record<string, string> = {
  intake: '入口', query: '查询', transform: '转换', branch: '分支', llm: '结论',
};

export function PlaybookDraftCard({
  title,
  payload,
  onQuickPrompt,
}: {
  title: string;
  payload: Record<string, unknown>;
  onQuickPrompt?: (text: string, autoSend?: boolean, targetDomain?: string) => void;
}) {
  const playbookId = String(payload.playbook_id || '');
  const name = String(payload.name || playbookId);
  const businessSystem = String(payload.business_system || '');
  const version = Number(payload.version || 1);
  const changeSummary = String(payload.change_summary || '');
  const nodes = (Array.isArray(payload.nodes) ? payload.nodes : []) as DraftNode[];
  const edges = (Array.isArray(payload.edges) ? payload.edges : []) as DraftEdge[];
  const reqGroups = (Array.isArray(payload.required_input_groups) ? payload.required_input_groups : []) as string[][];
  const probeReady = Boolean(payload.probe_ready);

  const [enabled, setEnabled] = useState(Boolean(payload.enabled));
  const [busy, setBusy] = useState(false);

  async function togglePublish() {
    if (!playbookId || busy) return;
    setBusy(true);
    try {
      const next = !enabled;
      await apiFetch(`/api/v2/es-ops/playbooks/${encodeURIComponent(playbookId)}/toggle-enabled`, {
        method: 'POST',
        body: JSON.stringify({ enabled: next }),
      });
      setEnabled(next);
      toast.success(next ? `剧本「${name}」已启用发布，参与自动分诊` : `剧本「${name}」已切回停用草稿态`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '切换启用状态失败');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)]/70 bg-[#00447C]/[0.04] px-4 py-2.5 dark:bg-white/[0.04]">
        <span className="flex items-center gap-2 text-xs font-semibold text-[var(--text)]">
          <GitBranch className="h-4 w-4 text-[var(--brand-teal)]" />{title}
        </span>
        <div className="flex flex-wrap items-center gap-1.5">
          {businessSystem && <Badge>{businessSystem}</Badge>}
          <Badge tone="accent">v{version} · {nodes.length} 节点 / {edges.length} 连线</Badge>
          <Badge tone={enabled ? 'success' : 'neutral'}>{enabled ? '已启用' : '草稿 · 未启用'}</Badge>
        </div>
      </div>

      <div className="space-y-3 p-4 text-xs">
        {changeSummary && (
          <div className="flex items-center gap-1.5 rounded-lg border border-[var(--brand-teal)]/25 bg-[var(--brand-teal-soft)]/30 px-3 py-1.5 text-[var(--brand-teal)]">
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
            <span>{changeSummary}</span>
          </div>
        )}
        <div className="flex flex-wrap gap-1.5">
          {nodes.map((n) => (
            <span key={n.id} className="inline-flex items-center gap-1 rounded-md border border-slate-900/10 bg-slate-900/[0.045] px-2 py-1 text-[11px] hover:bg-slate-900/[0.085] dark:border-white/10 dark:bg-white/[0.06] dark:hover:bg-white/[0.12]">
              <span className="rounded bg-slate-900/[0.06] px-1 font-mono text-[10px] text-[var(--text-subtle)] dark:bg-white/[0.08]">{TYPE_LABEL[n.type] || n.type}</span>
              <span className="font-medium text-[var(--text)]">{n.label || n.id}</span>
              <span className="font-mono text-[10px] text-[var(--text-subtle)]">({n.id})</span>
            </span>
          ))}
        </div>
        {edges.length > 0 && (
          <div className="lg-well flex flex-wrap gap-x-3 gap-y-1 rounded-lg px-3 py-2 font-mono text-[10px] text-[var(--text-muted)]">
            {edges.map((e, idx) => (
              <span key={e.id || idx} className="inline-flex items-center gap-1">
                <span>{e.source}</span>
                <ArrowRight className="h-2.5 w-2.5 opacity-60" />
                <span>{e.target}</span>
                {e.label && <span className="font-sans text-[var(--text-subtle)]">({e.label})</span>}
              </span>
            ))}
          </div>
        )}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border)]/70 pt-2.5">
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-subtle)]">
            <span>必要入参：{reqGroups.length > 0 ? reqGroups.map((g) => g.join(' + ')).join(' 或 ') : '待补充查询节点'}</span>
            {probeReady && <Badge tone="success">首跳探针就绪</Badge>}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Link
              to={`/es-ops?playbook=${encodeURIComponent(playbookId)}`}
              className="lg-press inline-flex h-7 items-center gap-1 rounded-lg border border-slate-900/12 bg-slate-900/[0.045] px-2.5 text-[11px] font-medium text-[var(--text)] hover:bg-slate-900/[0.085] dark:border-white/12 dark:bg-white/[0.06] dark:hover:bg-white/[0.12]"
            >
              <ExternalLink className="h-3 w-3" />在画布中打开
            </Link>
            {onQuickPrompt && (
              <Button
                size="sm" variant="secondary" className="h-7 text-[11px]"
                onClick={() => onQuickPrompt(`针对剧本「${name}」(playbook_id=${playbookId})，继续编辑：`, false, 'es_ops')}
              >
                <MessageSquarePlus className="h-3 w-3" />继续加节点/分支
              </Button>
            )}
            <Button size="sm" variant={enabled ? 'outline' : 'primary'} className="h-7 text-[11px]" disabled={busy} onClick={togglePublish}>
              <Power className="h-3 w-3" />{enabled ? '停用' : '启用发布'}
            </Button>
          </div>
        </div>
      </div>
    </Card>
  );
}
