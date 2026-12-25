import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { useRegisterUnsavedGuard, useUnsavedGuardContext } from '@/components/ui/form-kit';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowUpDown, Compass, GitBranch, Play, Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/api/client';
import type { EsOpsPlaybookItem, PlaybookGraphModel } from '@/api/types';

import { Badge, Button, Field, Input, Sheet, Textarea } from '@/components/ui/primitives';
import { DagCanvasWorkspace, type NodeRunOverlay } from '@/pages/es_ops/DagCanvasWorkspace';
import { PlaybookRoutingDrawer } from '@/pages/es_ops/PlaybookRoutingDrawer';
import { PlaybookTransferSheet } from '@/pages/es_ops/PlaybookTransferSheet';
import { cn } from '@/lib/utils';

const STARTER_GRAPH: PlaybookGraphModel = {
  schema_version: 2,
  nodes: [
    { id: 'intake_1', type: 'intake', label: '客诉解析', position: { x: 60, y: 120 }, config: { default_hours: 24 } },
    { id: 'hash_phone', type: 'transform', label: '手机号 SM3', position: { x: 320, y: 120 }, config: { assignments: { phone_sm3: '{{ inputs.phone | sm3 }}' } } },
    { id: 'query_gw', type: 'query', label: '查 ELK 网关日志', position: { x: 580, y: 120 }, config: { datasource: 'es_prod', mode: 'es_sql', sql: "SELECT trace_id, message FROM gw_logs WHERE phone_hash='{{ vars.phone_sm3 }}' AND \"@timestamp\" >= '{{ env.start_utc }}' LIMIT 50", extract: [{ key: 'trace_id', field: 'trace_id' }] } },
    { id: 'llm_conclusion', type: 'llm', label: '根因总结', position: { x: 860, y: 120 }, config: { output_var: 'conclusion' } },
  ],
  edges: [
    { id: 'e1', source: 'intake_1', target: 'hash_phone', source_handle: 'default' },
    { id: 'e2', source: 'hash_phone', target: 'query_gw', source_handle: 'default' },
    { id: 'e3', source: 'query_gw', target: 'llm_conclusion', source_handle: 'default' },
  ],
};

const RunResultPreview = memo(function RunResultPreview({ result }: { result: string }) {
  if (!result) return null;
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between"><span className="text-xs font-medium">执行轨迹快照</span><Badge tone="accent">Live</Badge></div>
      <pre className="lg-well max-h-80 overflow-auto rounded-xl p-3 font-mono text-[11px] text-[var(--text-muted)]">{result}</pre>
    </div>
  );
});

const PlaybookDebugSheet = memo(function PlaybookDebugSheet({
  open,
  playbookName,
  pending,
  result,
  onClose,
  onRun,
}: {
  open: boolean;
  playbookName: string;
  pending: boolean;
  result: string;
  onClose: () => void;
  onRun: (complaintText: string) => void;
}) {
  const [complaint, setComplaint] = useState('');

  return (
    <Sheet
      open={open}
      onClose={onClose}
      title={`调试 · ${playbookName}`}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>关闭</Button>
          <Button disabled={pending} onClick={() => onRun(complaint)}>
            <Play className="h-3.5 w-3.5" />{pending ? '执行中…' : '开始执行'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <Field label="模拟客诉原文">
          <Textarea rows={4} value={complaint} onChange={(e) => setComplaint(e.target.value)} />
        </Field>
        <RunResultPreview result={result} />
      </div>
    </Sheet>
  );
});

const CreatePlaybookSheet = memo(function CreatePlaybookSheet({
  open,
  initialName,
  saving,
  onClose,
  onCreate,
}: {
  open: boolean;
  initialName: string;
  saving: boolean;
  onClose: () => void;
  onCreate: (payload: { id: string; name: string; business_system: string; description: string }) => void;
}) {
  const [form, setForm] = useState({ id: '', name: '', business_system: '', description: '' });

  useEffect(() => {
    if (!open) return;
    setForm({ id: `pb_${Date.now().toString(36)}`, name: initialName, business_system: '', description: '' });
  }, [open, initialName]);

  return (
    <Sheet
      open={open}
      onClose={onClose}
      title="新建 ES 排查剧本"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>取消</Button>
          <Button
            disabled={!form.id || !form.name || saving}
            onClick={() => onCreate({
              id: form.id.trim(),
              name: form.name.trim(),
              business_system: form.business_system.trim(),
              description: form.description,
            })}
          >
            创建并进入画布
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <Field label="剧本 ID" required><Input value={form.id} onChange={(e) => setForm((f) => ({ ...f, id: e.target.value }))} placeholder="例如 coupon_claim_fail" /></Field>
        <Field label="剧本名称" required><Input value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} placeholder="例如 领券失败 ELK 客诉排查" /></Field>
        <Field label="所属业务系统"><Input value={form.business_system} onChange={(e) => setForm((f) => ({ ...f, business_system: e.target.value }))} placeholder="例如 订单中心 / 以旧换新" /></Field>
        <Field label="场景描述"><Textarea rows={3} value={form.description} onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))} placeholder="供 ES 运维智能体匹配此剧本的场景说明" /></Field>
      </div>
    </Sheet>
  );
});

export function EsOpsStudioPage() {
  const qc = useQueryClient();
  const [searchParams] = useSearchParams();
  const urlPb = searchParams.get('playbook') || '';
  const { requestLeave } = useUnsavedGuardContext();
  const [canvasDirty, setCanvasDirty] = useState(false);
  const [selectedId, setSelectedId] = useState<string>(urlPb);

  useEffect(() => {
    if (urlPb) setSelectedId(urlPb);
  }, [urlPb]);
  const [overlays, setOverlays] = useState<Record<string, NodeRunOverlay>>({});
  const [transferOpen, setTransferOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [createInitialName, setCreateInitialName] = useState('');
  const [routingOpen, setRoutingOpen] = useState(false);
  const [runOpen, setRunOpen] = useState(false);
  const readCanvas = useRef<(() => PlaybookGraphModel) | null>(null);
  const runGraphDraftRef = useRef<PlaybookGraphModel | null>(null);
  const [runResult, setRunResult] = useState<string>('');

  const { data: playbooks = [] } = useQuery({
    queryKey: ['es-ops-playbooks'],
    queryFn: () => apiFetch<EsOpsPlaybookItem[]>('/api/v2/es-ops/playbooks'),
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

  const activePb = playbooks.find((p) => p.id === selectedId) || playbooks[0] || null;
  useRegisterUnsavedGuard('es-ops-canvas', {
    dirty: !!activePb && canvasDirty,
    description: '剧本画布有尚未保存的修改，离开后将丢失这些修改。',
    onDiscard: () => setCanvasDirty(false),
  });
  const activePbRef = useRef<EsOpsPlaybookItem | null>(activePb);
  activePbRef.current = activePb;

  const savePb = useMutation({
    mutationFn: (payload: {
      id: string;
      expected_version?: number;
      name: string;
      description: string;
      business_system?: string;
      sample_complaints?: string[];
      exclude_when?: string;
      probe_enabled?: boolean;
      tags: string[];
      enabled: boolean;
      graph: PlaybookGraphModel;
    }) =>
      apiFetch<EsOpsPlaybookItem>(`/api/v2/es-ops/playbooks/${payload.id}`, { method: 'PUT', body: JSON.stringify(payload) }),
    onSuccess: (saved) => {
      // Mount the saved revision even if refreshing the list fails.
      qc.setQueryData<EsOpsPlaybookItem[]>(['es-ops-playbooks'], (items = []) =>
        items.some((pb) => pb.id === saved.id)
          ? items.map((pb) => pb.id === saved.id ? saved : pb)
          : [saved, ...items],
      );
      qc.invalidateQueries({ queryKey: ['es-ops-playbooks'] });
      setSelectedId(saved.id);
      setCreateOpen(false);
      setRoutingOpen(false);
      toast.success(`剧本「${saved.name}」已保存并更新路由画像 (v${saved.version})`);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const [deleteTarget, setDeleteTarget] = useState<EsOpsPlaybookItem | null>(null);
  const delPb = useMutation({
    mutationFn: (id: string) => apiFetch(`/api/v2/es-ops/playbooks/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['es-ops-playbooks'] });
      toast.success('剧本已删除');
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const runPb = useMutation({
    mutationFn: (complaintText: string) =>
      apiFetch<{ status: string; total_ms: number; vars: unknown; traces: Array<{ node_id: string } & NodeRunOverlay> }>(
        `/api/v2/es-ops/playbooks/${activePbRef.current?.id}/run`,
        { method: 'POST', body: JSON.stringify({ complaint_text: complaintText, inputs: {}, graph: runGraphDraftRef.current || undefined }) },
      ),
    onSuccess: (res) => {
      const nextOv: Record<string, NodeRunOverlay> = {};
      for (const tr of res.traces || []) nextOv[tr.node_id] = tr;
      setOverlays(nextOv);
      setRunResult(JSON.stringify(res, null, 2));
      setRunOpen(false);
      toast.success(`调试执行完成（${res.status} · ${res.total_ms}ms），点击节点可展开输入/输出`);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const handleRunAll = useCallback((g: PlaybookGraphModel) => {
    runGraphDraftRef.current = g;
    setRunOpen(true);
  }, []);

  const handleSaveCanvas = useCallback((nextGraph: PlaybookGraphModel) => {
    const pb = activePbRef.current;
    if (!pb) return;
    savePb.mutate({
      id: pb.id,
      expected_version: pb.version,
      name: pb.name,
      description: pb.description,
      business_system: pb.business_system,
      sample_complaints: pb.sample_complaints,
      exclude_when: pb.exclude_when,
      probe_enabled: pb.probe_enabled,
      tags: pb.tags,
      enabled: pb.enabled,
      graph: nextGraph,
    });
  }, [savePb]);

  const handleCloseRun = useCallback(() => setRunOpen(false), []);
  const handleRunSubmit = useCallback((complaintText: string) => runPb.mutate(complaintText), [runPb]);
  const handleCloseCreate = useCallback(() => setCreateOpen(false), []);
  const handleCreateSubmit = useCallback((payload: { id: string; name: string; business_system: string; description: string }) => {
    if (playbooks.some(pb => pb.id === payload.id)) {
      toast.error('剧本 ID 已存在，请更换 ID 或打开已有剧本编辑');
      return;
    }
    requestLeave(() => savePb.mutate({ ...payload, tags: [], enabled: true, graph: STARTER_GRAPH }), {
      guardId: 'es-ops-canvas',
    });
  }, [playbooks, savePb, requestLeave]);

  return (
    <div className="flex h-full flex-col bg-transparent">
      {/* Studio Top Bar */}
      <header
        className="lg-chrome lg-lens-refract mx-4 mt-3 mb-2 flex min-h-[52px] shrink-0 flex-wrap items-center justify-between gap-2 rounded-2xl px-4 py-2"
      >
        <div className="flex items-center gap-2">
          <GitBranch className="h-[18px] w-[18px] shrink-0 text-[var(--accent)]" />
          <h1 className="text-[15px] leading-6 font-semibold tracking-tight text-[var(--text)]">DAG 画布管理</h1>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {activePb && (
            <Button variant="outline" size="sm" className="whitespace-nowrap" onClick={() => setRoutingOpen(true)}>
              <Compass className="h-3.5 w-3.5" />路由画像与探针
            </Button>
          )}
          <Button variant="outline" size="sm" className="whitespace-nowrap" onClick={() => setTransferOpen(true)}>
            <ArrowUpDown className="h-3.5 w-3.5" />导入 / 导出
          </Button>
          <Button variant="primary" size="sm" className="whitespace-nowrap" onClick={() => { setCreateInitialName(''); setCreateOpen(true); }}>
            <Plus className="h-3.5 w-3.5" />新建剧本
          </Button>
        </div>
      </header>

      <div className="flex min-h-0 flex-1 overflow-hidden">
          <aside
            className="lg-chrome lg-lens-refract ml-3 mb-3 hidden w-64 shrink-0 space-y-1 overflow-y-auto rounded-2xl p-2.5 lg:block xl:w-68"
          >
            <div className="px-2 py-1 text-[11px] font-medium uppercase tracking-wider text-[var(--text-subtle)]">ES 排查剧本 ({playbooks.length})</div>
            {playbooks.length === 0 && (
              <div className="lg-well rounded-xl border border-dashed border-[var(--border)] p-4 text-center text-xs text-[var(--text-subtle)]">
                暂无剧本，点击右上角「新建」或「导入 / 导出」
              </div>
            )}
            {playbooks.map((pb) => {
              const businessSystem = pb.business_system?.trim();
              const nodeCount = pb.graph?.nodes?.length || 0;
              return (
                <div
                  key={pb.id}
                  onClick={() => {
                    if (pb.id === activePb?.id) return;
                    requestLeave(() => {
                      setSelectedId(pb.id);
                      setOverlays({});
                    });
                  }}
                  className={cn(
                    'lg-press group flex cursor-pointer items-center justify-between gap-1.5 rounded-xl px-2.5 py-2 text-xs transition-all',
                    activePb?.id === pb.id
                      ? 'bg-[#00447C]/[0.12] font-medium text-[var(--accent)] dark:bg-sky-400/[0.18] dark:text-sky-200'
                      : 'text-[var(--text-muted)] hover:bg-slate-900/[0.045] hover:text-[var(--text)] dark:hover:bg-white/[0.06]',
                  )}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate" title={pb.name}>{pb.name}</span>
                      {!pb.enabled && (
                        <Badge tone="neutral" className="shrink-0 whitespace-nowrap px-1.5 py-0 text-[10px]">
                          停用
                        </Badge>
                      )}
                    </div>
                    <div className="mt-0.5 flex min-w-0 items-center gap-1 overflow-hidden text-[10.5px] leading-4 opacity-75">
                      {businessSystem && (
                        <>
                          <span className="min-w-0 truncate" title={businessSystem}>
                            {businessSystem}
                          </span>
                          <span aria-hidden="true" className="shrink-0">·</span>
                        </>
                      )}
                      <span className="shrink-0 whitespace-nowrap font-mono">v{pb.version}</span>
                      <span aria-hidden="true" className="shrink-0">·</span>
                      <span className="shrink-0 whitespace-nowrap">
                        <span className="font-mono">{nodeCount}</span> 节点
                      </span>
                    </div>
                  </div>
                  <button
                    type="button" aria-label="删除剧本"
                    onClick={(e) => { e.stopPropagation(); setDeleteTarget(pb); }}
                    className="hidden shrink-0 rounded p-1 text-[var(--danger)] hover:bg-[var(--danger-soft)] group-hover:inline-flex"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              );
            })}
          </aside>

          <div className="min-w-0 flex-1">
            {activePb ? (
              <DagCanvasWorkspace
                ref={readCanvas}
                onDirtyChange={setCanvasDirty}
                key={`${activePb.id}-${activePb.version}-${searchParams}`}
                graph={activePb.graph}
                overlays={overlays}
                saving={savePb.isPending}
                onRunAll={handleRunAll}
                onSave={handleSaveCanvas}
              />
            ) : (
              <div className="flex h-full flex-col items-center justify-center gap-3 text-center">
                <GitBranch className="h-10 w-10 text-[var(--text-subtle)]" />
                <div className="text-sm font-medium text-[var(--text)]">新建或导入 ES 排查剧本</div>
                <div className="flex gap-2">
                  <Button variant="outline" size="sm" onClick={() => setTransferOpen(true)}><ArrowUpDown className="h-3.5 w-3.5" />导入 / 导出 JSON</Button>
                  <Button size="sm" onClick={() => { setCreateInitialName('客诉 ELK 排查模板'); setCreateOpen(true); }}>
                    <Plus className="h-3.5 w-3.5" />创建示例模板
                  </Button>
                </div>
              </div>
            )}
          </div>
      </div>

      {/* New Playbook Sheet */}
      <CreatePlaybookSheet
        open={createOpen}
        initialName={createInitialName}
        saving={savePb.isPending}
        onClose={handleCloseCreate}
        onCreate={handleCreateSubmit}
      />

      <ConfirmDialog
        open={!!deleteTarget}
        title="删除剧本"
        targetLabel={deleteTarget ? `${deleteTarget.name} · ${deleteTarget.id}` : undefined}
        description="将永久删除此剧本及其路由画像，此剧本未保存的画布修改也将丢失。"
        confirmLabel="确认删除"
        loading={delPb.isPending}
        loadingLabel="删除中…"
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => deleteTarget && delPb.mutate(deleteTarget.id, { onSuccess: () => setDeleteTarget(null) })}
      />

      <PlaybookRoutingDrawer
        open={routingOpen}
        playbook={activePb}
        saving={savePb.isPending}
        onClose={() => setRoutingOpen(false)}
        onSaveMeta={(patch) => {
          if (!activePb) return;
          savePb.mutate({
            id: activePb.id,
            expected_version: activePb.version,
            ...patch,
            tags: activePb.tags,
            enabled: activePb.enabled,
            graph: readCanvas.current?.() ?? activePb.graph,
          });
        }}
      />

      <PlaybookTransferSheet
        open={transferOpen}
        activePlaybook={activePb}
        playbooks={playbooks}
        onClose={() => setTransferOpen(false)}
        onImported={(firstId) => {
          qc.invalidateQueries({ queryKey: ['es-ops-playbooks'] });
          if (firstId && firstId !== activePb?.id) requestLeave(() => setSelectedId(firstId));
        }}
      />

      {/* Debug Sheet */}
      <PlaybookDebugSheet
        open={runOpen}
        playbookName={activePb?.name || ''}
        pending={runPb.isPending}
        result={runResult}
        onClose={handleCloseRun}
        onRun={handleRunSubmit}
      />
    </div>
  );
}
