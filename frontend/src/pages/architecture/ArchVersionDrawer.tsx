import { useEffect, useState } from 'react';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { GitCompare, History, RotateCcw, X } from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/api/client';
import type { ArchDiagramVersion, ArchGraphDiff } from '@/api/types';
import { handleSpecularPointerMove } from '@/components/ui/LiquidGlass';
import { Badge, Button, Field, NativeSelect } from '@/components/ui/primitives';
import { formatTime } from '@/lib/utils';

interface ArchVersionDrawerProps {
  open: boolean;
  systemId: string;
  draftRevision: number;
  canEdit: boolean;
  activeDiff: ArchGraphDiff | null;
  onApplyDiff: (diff: ArchGraphDiff | null) => void;
  onRollbackDone: () => void;
  onClose: () => void;
}

export function ArchVersionDrawer({
  open,
  systemId,
  draftRevision,
  canEdit,
  activeDiff,
  onApplyDiff,
  onRollbackDone,
  onClose,
}: ArchVersionDrawerProps) {
  const qc = useQueryClient();
  const [rollbackVersion, setRollbackVersion] = useState<number | null>(null);
  const [fromVer, setFromVer] = useState('');
  const [toVer, setToVer] = useState('');

  const { data: versions = [] } = useQuery({
    queryKey: ['arch-versions', systemId],
    queryFn: () => apiFetch<ArchDiagramVersion[]>(`/api/v2/architecture/systems/${systemId}/versions`),
    enabled: open && Boolean(systemId),
  });

  useEffect(() => {
    if (versions.length >= 2 && !fromVer && !toVer) {
      setFromVer(String(versions[1].version_no));
      setToVer(String(versions[0].version_no));
    } else if (versions.length === 1 && !fromVer) {
      setFromVer(String(versions[0].version_no));
      setToVer('0');
    }
  }, [versions, fromVer, toVer]);

  const diffMut = useMutation({
    mutationFn: () => apiFetch<ArchGraphDiff>(`/api/v2/architecture/systems/${systemId}/diff?from_version=${fromVer}&to_version=${toVer}`),
    onSuccess: (res) => {
      onApplyDiff(res);
      toast.success(`已对比 v${fromVer} → ${toVer === '0' ? '当前草稿' : `v${toVer}`}`);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const rollbackMut = useMutation({
    mutationFn: (targetVersion: number) =>
      apiFetch(`/api/v2/architecture/systems/${systemId}/rollback`, {
        method: 'POST',
        body: JSON.stringify({ target_version: targetVersion, expected_draft_revision: draftRevision, summary: `回滚至 v${targetVersion}` }),
      }),
    onSuccess: () => {
      setRollbackVersion(null);
      toast.success('已回滚并生成最新不可变版本快照');
      qc.invalidateQueries({ queryKey: ['arch-versions', systemId] });
      qc.invalidateQueries({ queryKey: ['arch-canvas', systemId] });
      qc.invalidateQueries({ queryKey: ['arch-pool'] });
      onApplyDiff(null);
      onRollbackDone();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  if (!open) return null;

  const verOptions = [
    { value: '0', label: '当前未发布草稿' },
    ...versions.map((v) => ({ value: String(v.version_no), label: `v${v.version_no}${v.release_batch ? ` (${v.release_batch})` : ''}` })),
  ];

  return (
    <aside
      onPointerMove={handleSpecularPointerMove}
      className="lg-sheet-surface lg-lens-refract flex w-84 shrink-0 flex-col border-l border-[var(--border)]/50"
    >
      <div className="flex items-center justify-between border-b border-[var(--border)]/50 px-4 py-3">
        <div className="flex items-center gap-1.5">
          <History className="h-4 w-4 text-[var(--brand-blue)]" />
          <h3 className="text-sm font-semibold text-[var(--text)]">版本历史与差异对比</h3>
        </div>
        <Button variant="ghost" size="icon" onClick={onClose}><X className="h-4 w-4" /></Button>
      </div>

      <div className="flex-1 space-y-4 overflow-y-auto p-4 text-xs">
        <div className="lg-well space-y-2 rounded-xl p-3">
          <div className="font-medium text-[var(--text)]">任意两版 Diff 对比</div>
          <div className="grid grid-cols-2 gap-2">
            <Field label="基准版本">
              <NativeSelect value={fromVer} onChange={(e) => setFromVer(e.target.value)}>
                <option value="">选版本</option>
                {versions.map((v) => <option key={v.version_no} value={String(v.version_no)}>v{v.version_no}</option>)}
              </NativeSelect>
            </Field>
            <Field label="目标版本">
              <NativeSelect value={toVer} onChange={(e) => setToVer(e.target.value)}>
                <option value="">选版本</option>
                {verOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </NativeSelect>
            </Field>
          </div>
          <div className="flex gap-2">
            <Button size="sm" className="flex-1" disabled={!fromVer || !toVer || diffMut.isPending} onClick={() => diffMut.mutate()}>
              <GitCompare className="h-3.5 w-3.5" />对比高亮
            </Button>
            {activeDiff && (
              <Button variant="outline" size="sm" onClick={() => onApplyDiff(null)}>退出对比</Button>
            )}
          </div>
          {activeDiff && (
            <div className="space-y-1.5 border-t border-[var(--border)] pt-2 text-[11px]">
              <div className="flex flex-wrap gap-1.5">
                <Badge tone="success">新增节点 {activeDiff.diff.summary.nodes_added}</Badge>
                <Badge tone="warning">变更节点 {activeDiff.diff.summary.nodes_modified}</Badge>
                <Badge tone="danger">移除节点 {activeDiff.diff.summary.nodes_removed}</Badge>
              </div>
              {activeDiff.diff.added_nodes.map((n) => <div key={n.id} className="text-emerald-700">+ 新增：{n.label}</div>)}
              {activeDiff.diff.modified_nodes.map((n) => <div key={n.id} className="text-amber-700">~ 修改：{n.label}</div>)}
              {activeDiff.diff.removed_nodes.map((n) => <div key={n.id} className="text-rose-700">- 移除：{n.label}</div>)}
            </div>
          )}
        </div>

        <div className="space-y-2">
          <div className="font-medium text-[var(--text)]">已发布版本</div>
          {versions.length === 0 ? (
            <div className="py-6 text-center text-[var(--text-subtle)]">尚未发布任何正式版本</div>
          ) : (
            versions.map((v) => (
              <div key={v.id} className="lg-card-dense rounded-xl p-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1.5">
                    <Badge tone="accent">v{v.version_no}</Badge>
                    {v.release_batch && <Badge tone="neutral">{v.release_batch}</Badge>}
                  </div>
                  {canEdit && (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={rollbackMut.isPending}
                      onClick={() => setRollbackVersion(v.version_no)}
                    >
                      <RotateCcw className="h-3 w-3" />回滚至此版
                    </Button>
                  )}
                </div>
                <div className="mt-1.5 font-medium text-[var(--text)]">{v.summary}</div>
                <div className="mt-1 flex items-center justify-between text-[11px] text-[var(--text-subtle)]">
                  <span>{v.published_by} · 节点 {v.node_count}</span>
                  <span>{formatTime(v.published_at)}</span>
                </div>
              </div>
            ))
          )}
        </div>
      </div>
      <ConfirmDialog
        open={rollbackVersion !== null}
        title="回滚架构版本"
        targetLabel={`${systemId} · v${rollbackVersion}`}
        description="将以所选版本覆盖当前草稿，并生成新的已发布版本快照。"
        confirmLabel="确认回滚"
        loading={rollbackMut.isPending}
        loadingLabel="回滚中…"
        onCancel={() => setRollbackVersion(null)}
        onConfirm={() => rollbackVersion !== null && rollbackMut.mutate(rollbackVersion)}
      />
    </aside>
  );
}
