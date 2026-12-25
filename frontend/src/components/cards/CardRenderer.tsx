import { useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Activity,
  BellRing,
  CheckCircle2,
  Clock,
  ExternalLink,
  GitCompareArrows,
  Send,
  XCircle,
} from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/api/client';
import type { ArtifactCardData } from '@/api/types';
import { BatchDiffProposalCard } from '@/components/cards/BatchDiffProposalCard';
import { NeedInputCard, PlaybookSelectCard } from '@/components/cards/EsOpsTriageCards';
import { HostOpsPreviewCard, HostOpsResultCard } from '@/components/cards/HostOpsCards';
import { KnowledgeDraftCard } from '@/components/cards/KnowledgeDraftCard';
import { NginxChangePreviewCard, NginxProbeResultCard } from '@/components/cards/NginxCards';
import { PlaybookDraftCard } from '@/components/cards/PlaybookDraftCard';
import { Badge, Button, Card, Input } from '@/components/ui/primitives';

export function CardRenderer({
  card,
  onQuickPrompt,
}: {
  card: ArtifactCardData;
  onQuickPrompt?: (text: string, autoSend?: boolean, targetDomain?: string) => void;
}) {
  if (card.kind === 'timeline_evidence') {
    return <TimelineEvidenceCard title={card.title} payload={card.payload} />;
  }
  if (card.kind === 'diff_proposal') {
    return <DiffProposalCard title={card.title} payload={card.payload} />;
  }
  if (card.kind === 'batch_diff_proposal') {
    return <BatchDiffProposalCard title={card.title} payload={card.payload} />;
  }
  if (card.kind === 'playbook_select') {
    return <PlaybookSelectCard title={card.title} payload={card.payload} onQuickPrompt={onQuickPrompt} />;
  }
  if (card.kind === 'need_input') {
    return <NeedInputCard title={card.title} payload={card.payload} onQuickPrompt={onQuickPrompt} />;
  }
  if (card.kind === 'knowledge_draft') {
    return <KnowledgeDraftCard title={card.title} payload={card.payload} />;
  }
  if (card.kind === 'playbook_draft') {
    return <PlaybookDraftCard title={card.title} payload={card.payload} onQuickPrompt={onQuickPrompt} />;
  }
  if (card.kind === 'rule_table') {
    return <RuleTableCard title={card.title} payload={card.payload} onQuickPrompt={onQuickPrompt} />;
  }
  if (card.kind === 'host_ops_result') {
    return <HostOpsResultCard title={card.title} payload={card.payload} />;
  }
  if (card.kind === 'host_ops_preview') {
    return <HostOpsPreviewCard title={card.title} payload={card.payload} />;
  }
  if (card.kind === 'nginx_probe_result') {
    return <NginxProbeResultCard title={card.title} payload={card.payload} />;
  }
  if (card.kind === 'nginx_change_preview') {
    return <NginxChangePreviewCard title={card.title} payload={card.payload} />;
  }
  return (
    <Card className="p-4">
      <div className="mb-2 flex items-center justify-between">
        <span className="text-xs font-semibold text-[var(--text)]">{card.title}</span>
        <Badge tone="accent">{card.kind}</Badge>
      </div>
      <pre className="lg-well max-h-64 overflow-auto rounded-lg p-3 font-mono text-xs text-[var(--text-muted)]">
        {JSON.stringify(card.payload, null, 2)}
      </pre>
    </Card>
  );
}

function TimelineEvidenceCard({ title, payload }: { title: string; payload: Record<string, unknown> }) {
  const steps = (Array.isArray(payload.steps) ? payload.steps : []) as Array<Record<string, unknown>>;
  const vars = (payload.vars && typeof payload.vars === 'object' ? payload.vars : {}) as Record<string, unknown>;
  const status = String(payload.status || 'completed');
  const totalMs = Number(payload.total_ms || 0);

  return (
    <Card className="overflow-hidden">
      <div className="flex items-center justify-between border-b border-[var(--border)]/70 bg-[#00447C]/[0.04] px-4 py-2.5 dark:bg-white/[0.04]">
        <div className="flex items-center gap-2">
          <Activity className="h-4 w-4 text-[var(--accent)]" />
          <span className="text-xs font-semibold text-[var(--text)]">{title}</span>
        </div>
        <div className="flex items-center gap-2">
          <Badge tone={status === 'completed' ? 'success' : 'danger'}>{status}</Badge>
          {totalMs > 0 && (
            <span className="flex items-center gap-1 font-mono text-[11px] text-[var(--text-subtle)]">
              <Clock className="h-3 w-3" />{totalMs}ms
            </span>
          )}
        </div>
      </div>

      <div className="divide-y divide-[var(--border)] px-4">
        {steps.map((s, idx) => (
          <div key={String(s.node_id || idx)} className="flex items-start gap-3 py-2.5 text-xs">
            {s.status === 'completed' ? (
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-[var(--success)]" />
            ) : s.status === 'failed' ? (
              <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--danger)]" />
            ) : (
              <Clock className="mt-0.5 h-4 w-4 shrink-0 text-[var(--text-subtle)]" />
            )}
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-[var(--text)]">{String(s.label || s.node_id)}</span>
                <Badge>{String(s.type || 'step')}</Badge>
                {Number(s.hit_count || 0) > 0 && <Badge tone="accent">命中 {String(s.hit_count)}</Badge>}
                <span className="font-mono text-[11px] text-[var(--text-subtle)]">{String(s.latency_ms ?? 0)}ms</span>
              </div>
              {Boolean(s.query) && (
                <pre className="lg-well overflow-x-auto rounded px-2 py-1 font-mono text-[11px] text-[var(--text-muted)]">
                  {String(s.query)}
                </pre>
              )}
              {Boolean(s.error) && <p className="text-[var(--danger)]">{String(s.error)}</p>}
            </div>
          </div>
        ))}
      </div>

      {Object.keys(vars).length > 0 && (
        <div className="border-t border-[var(--border)]/70 bg-white/25 px-4 py-2.5 dark:bg-white/[0.03]">
          <div className="mb-1.5 text-[11px] font-medium text-[var(--text-subtle)]">关键提取变量（Typed Vars）</div>
          <div className="flex flex-wrap gap-1.5">
            {Object.entries(vars).slice(0, 12).map(([k, v]) => (
              <span key={k} className="inline-flex items-center gap-1 rounded-md border border-slate-900/10 bg-slate-900/[0.045] px-2 py-0.5 font-mono text-[11px] hover:bg-slate-900/[0.085] dark:border-white/10 dark:bg-white/[0.06] dark:hover:bg-white/[0.12]">
                <span className="text-[var(--text-subtle)]">{k}:</span>
                <span className="max-w-44 truncate text-[var(--text)]">{typeof v === 'object' ? JSON.stringify(v) : String(v)}</span>
              </span>
            ))}
          </div>
        </div>
      )}
    </Card>
  );
}


export function UnifiedDiffView({ diffText }: { diffText: string }) {
  if (!diffText) return null;
  const lines = diffText.split('\n');
  return (
    <pre className="lg-well max-h-72 overflow-auto rounded-lg p-3 font-mono text-[11px] leading-5">
      {lines.map((ln, idx) => {
        const cls = ln.startsWith('+') && !ln.startsWith('+++')
          ? 'bg-[var(--brand-teal-soft)] text-[var(--brand-teal)]'
          : ln.startsWith('-') && !ln.startsWith('---')
            ? 'bg-[var(--brand-red-soft)] text-[var(--brand-red)]'
            : ln.startsWith('@@')
              ? 'text-[var(--brand-blue)] font-semibold'
              : 'text-[var(--text-muted)]';
        return (
          <div key={idx} className={`px-1.5 ${cls}`}>{ln || ' '}</div>
        );
      })}
    </pre>
  );
}

function DiffProposalCard({ title, payload }: { title: string; payload: Record<string, unknown> }) {
  const unified = typeof payload.unified_diff === 'string' ? payload.unified_diff : '';
  const semantic = (Array.isArray(payload.semantic_diff) ? payload.semantic_diff : []) as Array<{ op: string; path: string; before?: unknown; after?: unknown }>;
  const initialApprovalId = typeof payload.approval_id === 'string' ? payload.approval_id : '';
  const [submittedId, setSubmittedId] = useState(initialApprovalId);
  const [submitting, setSubmitting] = useState(false);
  const relPath = typeof payload.relative_path === 'string' ? payload.relative_path : '';
  const action = typeof payload.action === 'string' ? payload.action : 'create';
  const [reason, setReason] = useState(() => (relPath ? `通过对话工作台${action === 'update' ? '修改' : '新建'}规则 ${relPath}` : '通过对话工作台提交规则变更'));
  const validation = (payload.validation && typeof payload.validation === 'object' ? payload.validation : null) as { ok?: boolean; errors?: string[] } | null;
  const esRouting = (payload.es_routing && typeof payload.es_routing === 'object' ? payload.es_routing : null) as { label?: string } | null;

  const canOneClickSubmit =
    !submittedId
    && Boolean(validation?.ok)
    && typeof payload.target_id === 'string' && Boolean(payload.target_id)
    && Boolean(relPath)
    && typeof payload.preview_digest === 'string' && Boolean(payload.preview_digest)
    && typeof payload.redacted_yaml === 'string' && Boolean(payload.redacted_yaml);

  async function handleOneClickPropose() {
    if (!canOneClickSubmit) return;
    if (reason.trim().length < 2) {
      toast.error('请填写变更事由（至少 2 个字）');
      return;
    }
    setSubmitting(true);
    try {
      const res = await apiFetch<{ approval_id: string }>('/api/v2/elastalert/rules/propose', {
        method: 'POST',
        body: JSON.stringify({
          action: action === 'update' || action === 'delete' ? action : 'create',
          target_id: payload.target_id,
          relative_path: relPath,
          redacted_yaml: payload.redacted_yaml,
          preview_digest: payload.preview_digest,
          expected_sha256: typeof payload.expected_sha256 === 'string' ? payload.expected_sha256 : null,
          cluster_id: typeof payload.cluster_id === 'string' ? payload.cluster_id : '',
          clone_es_from_path: typeof payload.clone_es_from_path === 'string' ? payload.clone_es_from_path : null,
          reason: reason.trim(),
          unified_diff: unified,
          semantic_diff: semantic,
        }),
      });
      setSubmittedId(res.approval_id);
      toast.success(`已提交单条审批单 ${res.approval_id}，等待审批人审核执行`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '提交审批失败');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Card className="overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)]/70 bg-[#00447C]/[0.04] px-4 py-2.5 dark:bg-white/[0.04]">
        <div className="flex items-center gap-2">
          <GitCompareArrows className="h-4 w-4 text-[var(--brand-red)]" />
          <span className="text-xs font-semibold text-[var(--text)]">{title}</span>
        </div>
        <div className="flex items-center gap-2">
          {validation && <Badge tone={validation.ok ? 'success' : 'danger'}>{validation.ok ? 'Gateway 干跑通过' : '校验未通过'}</Badge>}
          {submittedId && (
            <Link to="/approvals" className="inline-flex items-center gap-1 rounded-full bg-[var(--brand-red-soft)] px-2.5 py-0.5 text-[11px] font-semibold text-[var(--brand-red)] hover:underline">
              前往审批 {submittedId} <ExternalLink className="h-3 w-3" />
            </Link>
          )}
        </div>
      </div>

      <div className="space-y-3 p-4 text-xs">
        {esRouting?.label && (
          <div className="rounded-lg border border-[var(--brand-blue)]/25 bg-[var(--brand-blue-soft)]/25 px-3 py-1.5 text-[11px] text-[var(--brand-blue)]">
            <b>生产 ES 去向：</b>{esRouting.label}
          </div>
        )}
        {validation && !validation.ok && validation.errors && (
          <div className="rounded-lg border border-[var(--brand-red)]/30 bg-[var(--brand-red-soft)] p-2.5 text-[var(--brand-red)]">
            {validation.errors.join('；')}
          </div>
        )}
        {semantic.length > 0 && (
          <div className="space-y-1">
            <div className="text-[11px] font-medium text-[var(--text-subtle)]">语义变更摘要</div>
            <div className="flex flex-wrap gap-1.5">
              {semantic.map((s, idx) => (
                <span key={idx} className="inline-flex items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--surface-muted)]/60 px-2 py-0.5 font-mono text-[11px]">
                  <span className="font-semibold text-[var(--brand-blue)]">{s.op}</span>
                  <span>{s.path}</span>
                  {s.after !== undefined && <span className="text-[var(--brand-teal)]">→ {typeof s.after === 'object' ? JSON.stringify(s.after) : String(s.after)}</span>}
                </span>
              ))}
            </div>
          </div>
        )}
        <UnifiedDiffView diffText={unified} />
        {canOneClickSubmit && (
          <div className="flex flex-col gap-2 rounded-xl border border-[var(--brand-teal)]/35 bg-[var(--brand-teal-soft)]/25 p-3 sm:flex-row sm:items-center">
            <Input
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="填写变更事由（写入审批单）"
              className="h-8 flex-1 text-xs"
            />
            <Button size="sm" disabled={submitting} onClick={() => void handleOneClickPropose()}>
              <Send className="h-3.5 w-3.5" />{submitting ? '提交中…' : '确认提交审批'}
            </Button>
          </div>
        )}
      </div>
    </Card>
  );
}

function RuleTableCard({
  title,
  payload,
  onQuickPrompt,
}: {
  title: string;
  payload: Record<string, unknown>;
  onQuickPrompt?: (text: string, autoSend?: boolean, targetDomain?: string) => void;
}) {
  const items = (Array.isArray(payload.items) ? payload.items : []) as Array<Record<string, unknown>>;
  return (
    <Card className="overflow-hidden">
      <div className="flex items-center justify-between border-b border-[var(--border)]/70 bg-[#00447C]/[0.04] px-4 py-2.5 dark:bg-white/[0.04]">
        <span className="flex items-center gap-2 text-xs font-semibold text-[var(--text)]">
          <BellRing className="h-4 w-4 text-[var(--brand-red)]" />{title}
        </span>
        <Link to="/elastalert" className="text-[11px] font-medium text-[var(--accent)] hover:underline">打开规则管理台</Link>
      </div>
      <div className="divide-y divide-[var(--border)]">
        {items.slice(0, 12).map((r, i) => {
          const rid = String(r.id || '');
          const subject = String(r.alert_subject || r.name || r.path || '');
          const notifyArr = Array.isArray(r.notify) ? r.notify.map(String) : [];
          const trig7d = Number(r.total_7d_triggers || 0);
          return (
            <div key={rid || i} className="flex flex-col gap-1.5 px-4 py-2.5 text-xs sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-semibold text-[var(--text)]">{subject}</span>
                  {Boolean(r.system) && <Badge>{String(r.system)}</Badge>}
                  {Boolean(r.type) && <Badge tone="accent">{String(r.type)}</Badge>}
                  {trig7d > 0 && <Badge tone="warning">7日 {trig7d} 次</Badge>}
                </div>
                {Boolean(r.trigger_summary) && (
                  <div className="truncate text-[11px] text-[var(--text-muted)]">{String(r.trigger_summary)}</div>
                )}
                <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-[var(--text-subtle)]">
                  <span className="truncate">{String(r.index || '')}</span>
                  {notifyArr.length > 0 && <span>· 通知 {notifyArr.join(', ')}</span>}
                  <span className="truncate opacity-75">· {String(r.path || '')}</span>
                </div>
              </div>
              {onQuickPrompt && rid && (
                <div className="flex shrink-0 items-center gap-1.5">
                  <Button
                    size="sm"
                    variant="secondary"
                    className="h-7 px-2 text-[11px]"
                    onClick={() => onQuickPrompt(`针对规则「${subject}」(rule_id=${rid})，请帮我修改：`, false, 'elastalert')}
                  >
                    调优/修改
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-7 px-2 text-[11px]"
                    onClick={() => onQuickPrompt(`查看规则「${subject}」(rule_id=${rid}) 的详细配置与近 7 天触发情况`, true, 'elastalert')}
                  >
                    详情
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-7 px-2 text-[11px]"
                    onClick={() => onQuickPrompt(`以规则「${subject}」(rule_id=${rid}) 为模板克隆一条新规则，修改为：`, false, 'elastalert')}
                  >
                    克隆
                  </Button>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </Card>
  );
}
