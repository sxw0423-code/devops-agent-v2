import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ExternalLink, History, ListChecks, Mail, RefreshCw, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/api/client';
import type { ArchReleaseBatch, ArchReleaseTask } from '@/api/types';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { SlidingSegmented } from '@/components/ui/LiquidGlass';
import { Badge, Button, Card } from '@/components/ui/primitives';
import { RELEASE_IMPACT_META, RELEASE_MAIL_META, RELEASE_STATUS_META } from '@/pages/architecture/archReleaseMeta';

type DeleteConfirmTarget =
  | { kind: 'task'; task: ArchReleaseTask }
  | { kind: 'tasks_selected'; ids: string[] }
  | { kind: 'tasks_all'; count: number }
  | { kind: 'batch'; batch: ArchReleaseBatch };

const BATCH_SOURCE_LABELS: Record<string, string> = {
  wps_scheduled: '定时同步',
  wps_manual_trigger: '手动同步',
  manual_upload: '应急上传',
};

export function SettingsArchReleaseOpsPanel() {
  const qc = useQueryClient();
  const [historyTab, setHistoryTab] = useState<'tasks' | 'batches'>('tasks');
  const [selectedTaskIds, setSelectedTaskIds] = useState<string[]>([]);
  const [deleteConfirm, setDeleteConfirm] = useState<DeleteConfirmTarget | null>(null);

  const { data: batches = [], isFetching: loadingBatches } = useQuery({
    queryKey: ['arch-release-batches'],
    queryFn: () => apiFetch<ArchReleaseBatch[]>('/api/v2/architecture/release-sync/batches?limit=20'),
  });

  const { data: tasks = [], isFetching: loadingTasks } = useQuery({
    queryKey: ['arch-release-tasks', 'all'],
    queryFn: () => apiFetch<ArchReleaseTask[]>('/api/v2/architecture/release-tasks'),
  });

  const refreshAll = () => {
    qc.invalidateQueries({ queryKey: ['arch-release-sync-config'] });
    qc.invalidateQueries({ queryKey: ['arch-release-batches'] });
    qc.invalidateQueries({ queryKey: ['arch-release-tasks'] });
    qc.invalidateQueries({ queryKey: ['arch-systems'] });
  };

  const remindMut = useMutation({
    mutationFn: (taskId: string) =>
      apiFetch<{ ok: boolean; task: ArchReleaseTask }>(`/api/v2/architecture/release-tasks/${encodeURIComponent(taskId)}/remind`, {
        method: 'POST',
      }),
    onSuccess: (res) => {
      refreshAll();
      if (res.ok) toast.success(`已向 ${res.task.owner_emails.join(', ')} 补发提醒邮件`);
      else toast.error(res.task.mail_error || '补发邮件失败');
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const deleteTaskMut = useMutation({
    mutationFn: (taskId: string) =>
      apiFetch<{ deleted: string }>(`/api/v2/architecture/release-tasks/${encodeURIComponent(taskId)}`, {
        method: 'DELETE',
      }),
    onSuccess: (res) => {
      setDeleteConfirm(null);
      setSelectedTaskIds((prev) => prev.filter((id) => id !== res.deleted));
      refreshAll();
      toast.success('已删除发版确认任务');
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const batchDeleteTasksMut = useMutation({
    mutationFn: (payload: { task_ids: string[]; delete_all: boolean }) =>
      apiFetch<{ deleted_count: number; deleted_ids: string[] }>('/api/v2/architecture/release-tasks/batch-delete', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    onSuccess: (res, vars) => {
      setDeleteConfirm(null);
      const removed = new Set(res.deleted_ids || []);
      setSelectedTaskIds((prev) => (vars.delete_all ? [] : prev.filter((id) => !removed.has(id))));
      refreshAll();
      toast.success(`已清理 ${res.deleted_count} 条发版确认任务`);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const deleteBatchMut = useMutation({
    mutationFn: (batchId: string) =>
      apiFetch<{ deleted: string }>(`/api/v2/architecture/release-sync/batches/${encodeURIComponent(batchId)}`, {
        method: 'DELETE',
      }),
    onSuccess: () => {
      setDeleteConfirm(null);
      refreshAll();
      toast.success('已删除同步批次记录');
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const activeSelectedIds = useMemo(() => {
    const valid = new Set(tasks.map((t) => t.id));
    return selectedTaskIds.filter((id) => valid.has(id));
  }, [tasks, selectedTaskIds]);

  const allTasksSelected = tasks.length > 0 && activeSelectedIds.length === tasks.length;
  const isDeleting = deleteTaskMut.isPending || batchDeleteTasksMut.isPending || deleteBatchMut.isPending;
  const isLoading = loadingTasks || loadingBatches;

  useEffect(() => {
    if (!deleteConfirm) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isDeleting) setDeleteConfirm(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [deleteConfirm, isDeleting]);

  const toggleTaskSelect = (taskId: string) => {
    setSelectedTaskIds((prev) => (prev.includes(taskId) ? prev.filter((id) => id !== taskId) : [...prev, taskId]));
  };

  const toggleSelectAllTasks = () => {
    setSelectedTaskIds(allTasksSelected ? [] : tasks.map((t) => t.id));
  };

  const handleConfirmDelete = () => {
    if (!deleteConfirm) return;
    if (deleteConfirm.kind === 'task') {
      deleteTaskMut.mutate(deleteConfirm.task.id);
    } else if (deleteConfirm.kind === 'tasks_selected') {
      batchDeleteTasksMut.mutate({ task_ids: deleteConfirm.ids, delete_all: false });
    } else if (deleteConfirm.kind === 'tasks_all') {
      batchDeleteTasksMut.mutate({ task_ids: [], delete_all: true });
    } else {
      deleteBatchMut.mutate(deleteConfirm.batch.id);
    }
  };

  return (
    <Card className="overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border)]/65 px-5 py-3.5">
        <SlidingSegmented
          variant="underline"
          value={historyTab}
          onChange={setHistoryTab}
          options={[
            { id: 'tasks', label: <><ListChecks className="h-3.5 w-3.5" />发版确认任务 ({tasks.length})</> },
            { id: 'batches', label: <><History className="h-3.5 w-3.5" />同步批次历史 ({batches.length})</> },
          ]}
        />
        <div className="flex flex-wrap items-center gap-2">
          {historyTab === 'tasks' && tasks.length > 0 && (
            <>
              {activeSelectedIds.length > 0 && (
                <Button
                  variant="outline"
                  size="sm"
                  className="border-[var(--danger)]/40 text-[var(--danger)] hover:bg-[var(--danger)]/10"
                  onClick={() => setDeleteConfirm({ kind: 'tasks_selected', ids: activeSelectedIds })}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  删除选中 ({activeSelectedIds.length})
                </Button>
              )}
              <Button
                variant="ghost"
                size="sm"
                className="text-[var(--danger)] hover:bg-[var(--danger)]/10 hover:text-[var(--danger)]"
                onClick={() => setDeleteConfirm({ kind: 'tasks_all', count: tasks.length })}
              >
                <Trash2 className="h-3.5 w-3.5" />
                清空全部
              </Button>
            </>
          )}
          <Button variant="ghost" size="sm" onClick={refreshAll} disabled={isLoading}>
            <RefreshCw className={isLoading ? 'h-3.5 w-3.5 animate-spin' : 'h-3.5 w-3.5'} />
            刷新
          </Button>
        </div>
      </div>

      <div className="p-4">
        {historyTab === 'tasks' ? (
          tasks.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-1.5 py-12 text-center">
              <ListChecks className="h-7 w-7 text-[var(--text-subtle)]/50" />
              <div className="text-xs font-medium text-[var(--text-muted)]">暂无发版确认任务</div>
            </div>
          ) : (
            <div className="lg-card-dense overflow-x-auto rounded-xl">
              <table className="w-full text-left text-xs">
                <thead className="bg-[#00447C]/[0.045] text-[11px] text-[var(--text-muted)] dark:bg-white/[0.045]">
                  <tr>
                    <th className="w-9 px-3 py-2.5 text-center">
                      <input
                        type="checkbox"
                        aria-label="全选发版确认任务"
                        checked={allTasksSelected}
                        onChange={toggleSelectAllTasks}
                        className="h-3.5 w-3.5 cursor-pointer rounded border-[var(--border)] accent-[var(--accent)]"
                      />
                    </th>
                    <th className="px-3.5 py-2.5 font-medium">周次 / 系统</th>
                    <th className="px-3.5 py-2.5 font-medium">开发负责人</th>
                    <th className="px-3.5 py-2.5 font-medium">状态与影响</th>
                    <th className="px-3.5 py-2.5 font-medium">邮件通知</th>
                    <th className="px-3.5 py-2.5 text-right font-medium">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border)]/50">
                  {tasks.map((t) => {
                    const st = RELEASE_STATUS_META[t.status] || RELEASE_STATUS_META.pending;
                    const imp = RELEASE_IMPACT_META[t.llm_impact_level] || RELEASE_IMPACT_META.unknown;
                    const ms = RELEASE_MAIL_META[t.mail_status] || RELEASE_MAIL_META.pending;
                    const checked = activeSelectedIds.includes(t.id);
                    return (
                      <tr key={t.id} className="transition-colors hover:bg-white/32 dark:hover:bg-white/[0.04]">
                        <td className="px-3 py-2.5 text-center">
                          <input
                            type="checkbox"
                            aria-label={`选择 ${t.excel_system_name}`}
                            checked={checked}
                            onChange={() => toggleTaskSelect(t.id)}
                            className="h-3.5 w-3.5 cursor-pointer rounded border-[var(--border)] accent-[var(--accent)]"
                          />
                        </td>
                        <td className="px-3.5 py-2.5">
                          <div className="font-medium text-[var(--text)]">{t.excel_system_name}</div>
                          <div className="mt-0.5 text-[11px] text-[var(--text-subtle)]">
                            <span className="font-mono">{t.week_key}</span> · {t.release_date || '-'}
                            {t.matched_system ? ` · 匹配 ${t.matched_system.name}` : ' · 未关联架构图'}
                          </div>
                        </td>
                        <td className="px-3.5 py-2.5">
                          <div className="text-[var(--text)]">{t.owner_names.join('、') || '-'}</div>
                          <div className="mt-0.5 font-mono text-[11px] text-[var(--text-muted)]">
                            {t.owner_emails.join(', ') || <span className="text-[var(--warning)]">未解析邮箱</span>}
                          </div>
                        </td>
                        <td className="px-3.5 py-2.5">
                          <div className="flex flex-wrap items-center gap-1">
                            <Badge tone={st.tone}>{st.label}</Badge>
                            <Badge tone={imp.tone}>{imp.shortLabel}</Badge>
                          </div>
                        </td>
                        <td className="px-3.5 py-2.5">
                          <Badge tone={ms.tone} className="whitespace-nowrap">{ms.label}</Badge>
                          {t.mail_error && (
                            <div className="mt-1 max-w-[180px] truncate text-[11px] text-[var(--danger)]" title={t.mail_error}>
                              {t.mail_error}
                            </div>
                          )}
                        </td>
                        <td className="px-3.5 py-2.5 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1.5">
                            <Link
                              to={`/architecture/release-entry?task_id=${encodeURIComponent(t.id)}`}
                              className="lg-press inline-flex items-center gap-1 rounded-lg border border-slate-900/12 bg-slate-900/[0.04] px-2.5 py-1 text-[11px] font-medium text-[var(--text)] transition hover:border-[var(--accent)] hover:bg-slate-900/[0.08] hover:text-[var(--accent)] dark:border-white/12 dark:bg-white/[0.05] dark:hover:bg-white/[0.09]"
                            >
                              落地页<ExternalLink className="h-3 w-3" />
                            </Link>
                            <Button
                              variant="outline"
                              size="sm"
                              disabled={remindMut.isPending}
                              onClick={() => remindMut.mutate(t.id)}
                            >
                              <Mail className="h-3 w-3" />催办
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              aria-label={`删除任务 ${t.excel_system_name}`}
                              title="删除该发版确认任务"
                              className="text-[var(--text-subtle)] hover:bg-[var(--danger)]/10 hover:text-[var(--danger)]"
                              onClick={() => setDeleteConfirm({ kind: 'task', task: t })}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </Button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )
        ) : batches.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-1.5 py-12 text-center">
            <History className="h-7 w-7 text-[var(--text-subtle)]/50" />
            <div className="text-xs font-medium text-[var(--text-muted)]">暂无同步批次历史</div>
          </div>
        ) : (
          <div className="lg-card-dense overflow-x-auto rounded-xl">
            <table className="w-full text-left text-xs">
              <thead className="bg-[#00447C]/[0.045] text-[11px] text-[var(--text-muted)] dark:bg-white/[0.045]">
                <tr>
                  <th className="px-3.5 py-2.5 font-medium">周次 / 触发方式</th>
                  <th className="px-3.5 py-2.5 font-medium">文件名</th>
                  <th className="px-3.5 py-2.5 font-medium">同步结果</th>
                  <th className="px-3.5 py-2.5 font-medium">状态</th>
                  <th className="px-3.5 py-2.5 font-medium">时间</th>
                  <th className="px-3.5 py-2.5 text-right font-medium">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border)]/50">
                {batches.map((b) => (
                  <tr key={b.id} className="transition-colors hover:bg-white/32 dark:hover:bg-white/[0.04]">
                    <td className="px-3.5 py-2.5">
                      <div className="font-mono font-medium text-[var(--text)]">{b.week_key}</div>
                      <div className="mt-0.5 text-[11px] text-[var(--text-subtle)]">
                        {BATCH_SOURCE_LABELS[b.source] || b.source} · {b.triggered_by}
                      </div>
                    </td>
                    <td className="px-3.5 py-2.5 font-mono text-[11px] text-[var(--text-muted)]">{b.file_name || '-'}</td>
                    <td className="px-3.5 py-2.5 text-[var(--text-muted)]">
                      扫描 {b.total_rows} 行 · 命中 {b.matched_system_count} 系统 · 发信 {b.mail_sent_count} 封
                    </td>
                    <td className="px-3.5 py-2.5">
                      <Badge tone={b.status === 'success' ? 'success' : b.status === 'failed' ? 'danger' : 'neutral'}>
                        {b.status === 'success' ? '成功' : b.status === 'failed' ? '失败' : b.status}
                      </Badge>
                      {b.error_message && (
                        <div className="mt-1 max-w-xs truncate text-[11px] text-[var(--danger)]" title={b.error_message}>
                          {b.error_message}
                        </div>
                      )}
                    </td>
                    <td className="px-3.5 py-2.5 font-mono text-[11px] text-[var(--text-subtle)]">
                      {b.created_at ? b.created_at.slice(0, 19).replace('T', ' ') : '-'}
                    </td>
                    <td className="px-3.5 py-2.5 text-right whitespace-nowrap">
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={`删除批次 ${b.week_key}`}
                        title="删除该同步批次记录"
                        className="text-[var(--text-subtle)] hover:bg-[var(--danger)]/10 hover:text-[var(--danger)]"
                        onClick={() => setDeleteConfirm({ kind: 'batch', batch: b })}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <ConfirmDialog
        open={Boolean(deleteConfirm)}
        tone="danger"
        title={
          deleteConfirm?.kind === 'batch'
            ? '确认删除同步批次记录'
            : deleteConfirm?.kind === 'tasks_all'
              ? '确认清空全部发版确认任务'
              : deleteConfirm?.kind === 'tasks_selected'
                ? `确认删除选中的 ${deleteConfirm.ids.length} 条任务`
                : '确认删除发版确认任务'
        }
        description={
          deleteConfirm?.kind === 'task' ? (
            <>将永久删除「{deleteConfirm.task.excel_system_name}」（<span className="font-mono">{deleteConfirm.task.week_key}</span>）的发版确认任务记录，不会影响已发布的架构拓扑图。</>
          ) : deleteConfirm?.kind === 'tasks_selected' ? (
            <>将永久删除已选中的 {deleteConfirm.ids.length} 条发版确认任务记录，清理后对应系统在架构部署台的待确认角标也会同步消除。</>
          ) : deleteConfirm?.kind === 'tasks_all' ? (
            <>将永久清空全部 {deleteConfirm.count} 条发版确认任务记录（适用于清理历史测试数据），不会影响任何架构系统与拓扑版本。</>
          ) : deleteConfirm?.kind === 'batch' ? (
            <>将删除周次 <span className="font-mono">{deleteConfirm.batch.week_key}</span>（{deleteConfirm.batch.file_name || '无文件名'}）的同步批次历史记录，关联的确认任务会保留。</>
          ) : undefined
        }
        confirmLabel="确认删除"
        loadingLabel="清理中…"
        loading={isDeleting}
        onCancel={() => setDeleteConfirm(null)}
        onConfirm={handleConfirmDelete}
      />
    </Card>
  );
}
