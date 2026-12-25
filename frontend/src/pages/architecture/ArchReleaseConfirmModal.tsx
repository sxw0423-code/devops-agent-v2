import { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Calendar, CheckCircle2, FileEdit, Sparkles, Users } from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/api/client';
import type { ArchReleaseRawItem, ArchReleaseTask, ArchReleaseTaskBrief } from '@/api/types';
import { Badge, Button, Field, Sheet, Textarea } from '@/components/ui/primitives';
import { NO_CHANGE_QUICK_REASONS, RELEASE_IMPACT_META, RELEASE_STATUS_META } from './archReleaseMeta';

function hasRawItems(t: ArchReleaseTask | ArchReleaseTaskBrief): t is ArchReleaseTask {
  return Array.isArray((t as ArchReleaseTask).raw_items);
}

export function ArchReleaseConfirmModal({
  open,
  onClose,
  task,
  canConfirm,
  onConfirmed,
}: {
  open: boolean;
  onClose: () => void;
  task: ArchReleaseTask | ArchReleaseTaskBrief | null;
  canConfirm: boolean;
  onConfirmed?: (nextStatus: 'in_update' | 'confirmed_no_change') => void;
}) {
  const qc = useQueryClient();
  const [note, setNote] = useState('');
  const [showNoChangeNote, setShowNoChangeNote] = useState(false);

  useEffect(() => {
    if (open) {
      setNote('');
      setShowNoChangeNote(false);
    }
  }, [open, task?.id]);

  const confirmMut = useMutation({
    mutationFn: (action: 'in_update' | 'confirmed_no_change') => {
      if (!task) throw new Error('无有效发版任务');
      return apiFetch<ArchReleaseTask>(`/api/v2/architecture/release-tasks/${encodeURIComponent(task.id)}/confirm`, {
        method: 'POST',
        body: JSON.stringify({ action, note: note.trim() }),
      });
    },
    onSuccess: (updated, action) => {
      qc.invalidateQueries({ queryKey: ['arch-systems'] });
      qc.invalidateQueries({ queryKey: ['arch-release-tasks'] });
      qc.invalidateQueries({ queryKey: ['arch-release-task', updated.id] });
      toast.success(
        action === 'in_update'
          ? '已标记为「拓扑更新中」，修改完请点击右上角「发布版本」自动核销'
          : '已确认无需更新，卡片「未确认更新」状态已清除',
      );
      onConfirmed?.(action);
      onClose();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  if (!task) return null;

  const impact = RELEASE_IMPACT_META[task.llm_impact_level] || RELEASE_IMPACT_META.unknown;
  const st = RELEASE_STATUS_META[task.status] || RELEASE_STATUS_META.pending;
  const rawItems: ArchReleaseRawItem[] = hasRawItems(task) ? task.raw_items : [];

  return (
    <Sheet
      open={open}
      onClose={onClose}
      title={`本周发版变更确认 — ${task.excel_system_name}`}
      widthClass="max-w-2xl"
      footer={
        canConfirm ? (
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            <Button variant="ghost" size="sm" onClick={onClose}>
              稍后处理
            </Button>
            <div className="flex flex-wrap items-center gap-2">
              {showNoChangeNote ? (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={confirmMut.isPending}
                  onClick={() => confirmMut.mutate('confirmed_no_change')}
                >
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  {confirmMut.isPending ? '提交中…' : '提交确认无需更新'}
                </Button>
              ) : (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={confirmMut.isPending}
                  onClick={() => setShowNoChangeNote(true)}
                >
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  确认无需更新
                </Button>
              )}
              <Button
                size="sm"
                disabled={confirmMut.isPending}
                onClick={() => confirmMut.mutate('in_update')}
              >
                <FileEdit className="h-3.5 w-3.5" />
                {confirmMut.isPending ? '处理中…' : '需要更新，立即修改拓扑'}
              </Button>
            </div>
          </div>
        ) : (
          <Button variant="ghost" size="sm" onClick={onClose}>
            关闭
          </Button>
        )
      }
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={st.tone}>{st.label}</Badge>
          <Badge tone={impact.tone}>{impact.label}</Badge>
          <span className="inline-flex items-center gap-1 text-xs text-[var(--text-muted)]">
            <Calendar className="h-3.5 w-3.5" />
            {task.week_key} · 发版 {task.release_date || '-'}
          </span>
          <span className="inline-flex items-center gap-1 text-xs text-[var(--text-muted)]">
            <Users className="h-3.5 w-3.5" />
            {task.owner_names.join('、') || '-'}
          </span>
        </div>

        <div className="lg-well rounded-xl p-3.5 space-y-2">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text)]">
            <Sparkles className="h-3.5 w-3.5 text-[var(--accent)]" />
            <span>LLM 变更分析与拓扑核对建议</span>
          </div>
          <p className="text-xs leading-relaxed text-[var(--text)]">{task.llm_summary || '暂无摘要'}</p>
          {task.llm_reasons.length > 0 && (
            <div className="space-y-1 pt-1">
              <div className="text-[11px] font-medium text-[var(--text-muted)]">架构影响点：</div>
              <ul className="list-disc space-y-0.5 pl-4 text-[11px] text-[var(--text-muted)]">
                {task.llm_reasons.map((r, i) => <li key={i}>{r}</li>)}
              </ul>
            </div>
          )}
          {task.llm_suggested_checks.length > 0 && (
            <div className="space-y-1 pt-1">
              <div className="text-[11px] font-medium text-[var(--text-muted)]">建议核对：</div>
              <ul className="list-disc space-y-0.5 pl-4 text-[11px] text-[var(--text-muted)]">
                {task.llm_suggested_checks.map((c, i) => <li key={i}>{c}</li>)}
              </ul>
            </div>
          )}
        </div>

        {rawItems.length > 0 && (
          <div className="lg-well max-h-48 overflow-y-auto rounded-xl">
            <table className="w-full text-left text-xs">
              <thead className="sticky top-0 bg-[#e9f1fb]/90 text-[11px] text-[var(--text-muted)] backdrop-blur-md dark:bg-slate-900/85">
                <tr>
                  <th className="px-2.5 py-1.5">需求</th>
                  <th className="px-2.5 py-1.5">模块及 DP</th>
                  <th className="px-2.5 py-1.5">发版日</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border)]/50">
                {rawItems.map((it, idx) => (
                  <tr key={idx}>
                    <td className="px-2.5 py-1.5 text-[var(--text)]">
                      {it.req_code ? <span className="mr-1 font-mono text-[10px] text-[var(--text-subtle)]">[{it.req_code}]</span> : null}
                      {it.req_name || it.change_summary || '-'}
                    </td>
                    <td className="px-2.5 py-1.5 text-[var(--text-muted)]">{it.modules_dp || '-'}</td>
                    <td className="px-2.5 py-1.5 font-mono text-[11px] text-[var(--text-muted)]">{it.release_date || '-'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {canConfirm && showNoChangeNote && (
          <div className="lg-card-dense space-y-2.5 rounded-xl p-3">
            <div className="text-xs font-medium text-[var(--text)]">快捷选择或填写「无需更新拓扑」说明：</div>
            <div className="flex flex-wrap gap-1.5">
              {NO_CHANGE_QUICK_REASONS.map((reason) => (
                <button
                  key={reason}
                  type="button"
                  onClick={() => setNote(reason)}
                  className="lg-pill lg-press rounded-full px-2.5 py-1 text-[11px] text-[var(--text)] hover:border-[var(--accent)] cursor-pointer"
                >
                  {reason}
                </button>
              ))}
            </div>
            <Field label="留痕备注（可选）">
              <Textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} placeholder="补充说明本次发版不影响部署拓扑的原因…" />
            </Field>
          </div>
        )}
      </div>
    </Sheet>
  );
}
