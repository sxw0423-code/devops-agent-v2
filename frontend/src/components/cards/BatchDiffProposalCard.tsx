import { useState } from 'react';
import { Link } from 'react-router-dom';
import { CheckCircle2, ChevronDown, ChevronRight, ExternalLink, Layers, Send } from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/api/client';
import { Badge, Button, Card, Input } from '@/components/ui/primitives';
import { UnifiedDiffView } from './CardRenderer';

interface BatchRuleItem {
  rule_id: string;
  target_id: string;
  relative_path: string;
  alert_subject?: string;
  team?: string;
  system?: string;
  expected_sha256?: string;
  preview_digest: string;
  redacted_yaml: string;
  unified_diff?: string;
  semantic_diff?: Array<Record<string, unknown>>;
  before_summary?: string;
  after_summary?: string;
  total_7d_triggers?: number;
  validation?: { ok?: boolean; errors?: string[] };
}

interface SkippedItem {
  rule_id: string;
  relative_path: string;
  alert_subject?: string;
  reason: string;
}

export function BatchDiffProposalCard({ title, payload }: { title: string; payload: Record<string, unknown> }) {
  const items = (Array.isArray(payload.items) ? payload.items : []) as BatchRuleItem[];
  const skipped = (Array.isArray(payload.skipped) ? payload.skipped : []) as SkippedItem[];
  const modeLabel = String(payload.mode_label || '批量规则变更');
  const validItems = items.filter((it) => it.validation?.ok !== false && Boolean(it.preview_digest));

  const [selected, setSelected] = useState<Record<string, boolean>>(() => {
    const init: Record<string, boolean> = {};
    for (const it of validItems) init[it.rule_id] = true;
    return init;
  });
  const [expandedDiff, setExpandedDiff] = useState<Record<string, boolean>>({});
  const [showSkipped, setShowSkipped] = useState(false);
  const [reason, setReason] = useState(`对话批量治理：${modeLabel}`);
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState<Array<{ approval_id: string; relative_path: string }> | null>(null);

  const chosenItems = validItems.filter((it) => selected[it.rule_id]);
  const allChecked = validItems.length > 0 && chosenItems.length === validItems.length;

  function toggleAll() {
    const next: Record<string, boolean> = {};
    for (const it of validItems) next[it.rule_id] = !allChecked;
    setSelected(next);
  }

  async function handleBatchPropose() {
    if (chosenItems.length === 0) return;
    setSubmitting(true);
    try {
      const res = await apiFetch<{
        created_count: number;
        approvals: Array<{ approval_id: string; relative_path: string }>;
      }>('/api/v2/elastalert/rules/batch-propose', {
        method: 'POST',
        body: JSON.stringify({
          reason: reason.trim() || `对话批量治理：${modeLabel}`,
          items: chosenItems.map((it) => ({
            target_id: it.target_id,
            relative_path: it.relative_path,
            redacted_yaml: it.redacted_yaml,
            preview_digest: it.preview_digest,
            expected_sha256: it.expected_sha256 || null,
            unified_diff: it.unified_diff || '',
            semantic_diff: it.semantic_diff || [],
          })),
        }),
      });
      setSubmitted(res.approvals);
      toast.success(`已批量提交 ${res.created_count} 条审批单`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '批量提交审批失败');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Card className="overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)]/70 bg-[#00447C]/[0.04] px-4 py-2.5 dark:bg-white/[0.04]">
        <div className="flex items-center gap-2">
          <Layers className="h-4 w-4 text-[var(--brand-red)]" />
          <span className="text-xs font-semibold text-[var(--text)]">{title}</span>
        </div>
        <div className="flex items-center gap-2">
          <Badge tone="success">通过 {validItems.length} 条</Badge>
          {skipped.length > 0 && <Badge tone="warning">跳过 {skipped.length} 条</Badge>}
          {submitted && (
            <Link to="/approvals" className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--accent)] hover:underline">
              去审批中心 ({submitted.length})<ExternalLink className="h-3 w-3" />
            </Link>
          )}
        </div>
      </div>

      <div className="space-y-2.5 p-4 text-xs">
        {validItems.length > 0 && !submitted && (
          <div className="flex items-center justify-between text-[11px] text-[var(--text-subtle)]">
            <label className="inline-flex cursor-pointer items-center gap-1.5 font-medium text-[var(--text)]">
              <input type="checkbox" checked={allChecked} onChange={toggleAll} className="h-3.5 w-3.5 accent-[var(--brand-blue)]" />
              全选（已选 {chosenItems.length} / {validItems.length} 条）
            </label>
            <span>所有修改均保留生产 YAML 注释与排版</span>
          </div>
        )}

        <div className="divide-y divide-[var(--border)]/70 rounded-xl border border-slate-900/10 bg-slate-900/[0.03] dark:border-white/10 dark:bg-white/[0.04]">
          {items.map((it) => {
            const ok = it.validation?.ok !== false;
            const open = Boolean(expandedDiff[it.rule_id]);
            return (
              <div key={it.rule_id} className="p-2.5">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="flex min-w-0 flex-1 items-start gap-2">
                    {!submitted && (
                      <input
                        type="checkbox"
                        disabled={!ok}
                        checked={Boolean(selected[it.rule_id])}
                        onChange={(e) => setSelected((prev) => ({ ...prev, [it.rule_id]: e.target.checked }))}
                        className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[var(--brand-blue)]"
                      />
                    )}
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-semibold text-[var(--text)]">{it.alert_subject || it.relative_path}</span>
                        {Boolean(it.system) && <Badge>{it.system}</Badge>}
                        {Number(it.total_7d_triggers || 0) > 0 && <Badge tone="warning">7日 {it.total_7d_triggers} 次</Badge>}
                        {!ok && <Badge tone="danger">校验失败</Badge>}
                      </div>
                      <div className="flex flex-wrap items-center gap-2 text-[11px]">
                        <span className="font-mono text-[var(--text-subtle)]">{it.relative_path}</span>
                        {it.before_summary && it.after_summary && (
                          <span className="inline-flex items-center gap-1 rounded bg-[var(--surface-muted)] px-1.5 py-0.5 font-mono">
                            <span className="text-[var(--text-muted)]">{it.before_summary}</span>
                            <span className="font-semibold text-[var(--brand-teal)]">→ {it.after_summary}</span>
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                  {it.unified_diff && (
                    <button
                      type="button"
                      onClick={() => setExpandedDiff((prev) => ({ ...prev, [it.rule_id]: !open }))}
                      className="inline-flex items-center gap-1 rounded-md border border-[var(--border)] px-2 py-0.5 text-[11px] text-[var(--text-muted)] hover:text-[var(--text)]"
                    >
                      {open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}Diff
                    </button>
                  )}
                </div>
                {open && it.unified_diff && (
                  <div className="mt-2">
                    <UnifiedDiffView diffText={it.unified_diff} />
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {skipped.length > 0 && (
          <div className="rounded-xl border border-[var(--border)] bg-[var(--surface-muted)]/35 px-3 py-2">
            <button
              type="button"
              onClick={() => setShowSkipped((v) => !v)}
              className="flex w-full items-center justify-between text-[11px] font-medium text-[var(--text-muted)] hover:text-[var(--text)]"
            >
              <span>已安全跳过 {skipped.length} 条规则</span>
              {showSkipped ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
            </button>
            {showSkipped && (
              <ul className="mt-2 space-y-1 text-[11px] text-[var(--text-subtle)]">
                {skipped.map((sk) => (
                  <li key={sk.rule_id} className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-[var(--text)]">{sk.alert_subject || sk.relative_path}</span>
                    <span>{sk.reason}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {submitted ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--brand-teal)]/35 bg-[var(--brand-teal-soft)]/30 px-3 py-2 text-[var(--brand-teal)]">
            <span className="inline-flex items-center gap-1.5 font-medium">
              <CheckCircle2 className="h-4 w-4" />已成功创建 {submitted.length} 条待审批变更单
            </span>
            <Link to="/approvals" className="font-semibold underline">前往统一审批中心</Link>
          </div>
        ) : validItems.length > 0 ? (
          <div className="flex flex-col gap-2 rounded-xl border border-[var(--brand-teal)]/35 bg-[var(--brand-teal-soft)]/25 p-3 sm:flex-row sm:items-center">
            <Input
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="填写批量变更事由（写入每条审批单）"
              className="h-8 flex-1 text-xs"
            />
            <Button size="sm" disabled={submitting || chosenItems.length === 0} onClick={() => void handleBatchPropose()}>
              <Send className="h-3.5 w-3.5" />{submitting ? '提交中…' : `批量提交审批 (${chosenItems.length} 条)`}
            </Button>
          </div>
        ) : null}
      </div>
    </Card>
  );
}
