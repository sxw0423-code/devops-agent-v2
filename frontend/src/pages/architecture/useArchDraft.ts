import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { apiFetch } from '@/api/client';
import type { ArchGraphData, ArchGraphEdge, ArchGraphNode, ArchReleaseTaskBrief, ArchSystem } from '@/api/types';
import { useArchPresence } from './ArchPresence';
import { cleanDraft, draftKey, mergeDraft } from './archCollaborationMerge';

export interface CanvasResponse {
  system: ArchSystem;
  draft_graph: ArchGraphData;
  published_graph: ArchGraphData | null;
  pending_release_tasks?: ArchReleaseTaskBrief[];
  latest_version: { version_no: number; release_batch: string; summary: string; published_by: string; published_at: string } | null;
}

function localSelection<T extends { id: string; selected?: boolean }>(incoming: T[], current: T[]) {
  const selected = new Set(current.filter(item => item.selected).map(item => item.id));
  return incoming.map(item => {
    const active = selected.has(item.id);
    return active === !!item.selected ? item : { ...item, selected: active };
  });
}

export function useArchDraft(systemId: string, draftView: boolean, editing: string | null, publishing: boolean) {
  const qc = useQueryClient();
  const key = useMemo(() => ['arch-canvas', systemId], [systemId]);
  const path = `/api/v2/architecture/systems/${systemId}`;
  const [announced, setAnnounced] = useState(0);
  const [dirty, setDirty] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [base, setBase] = useState<CanvasResponse>();
  const [syncError, setSyncError] = useState('');
  const draftNodes = useState<ArchGraphNode[]>([]);
  const draftEdges = useState<ArchGraphEdge[]>([]);
  const [nodes, setNodes] = draftNodes;
  const [edges, setEdges] = draftEdges;
  const latestGraphRef = useRef({ nodes, edges });
  latestGraphRef.current = { nodes, edges };

  const { data: canvasData, isLoading } = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => apiFetch<CanvasResponse>(path + '/canvas', { signal }),
    enabled: Boolean(systemId),
    // Recover even if the first GET following a notification was interrupted.
    refetchInterval: query => (query.state.data?.system.draft_revision ?? 0) < announced ? 3000 : false,
  });
  const canEdit = draftView && Boolean(canvasData?.system.can_edit);
  const baseline = dirty && base ? base : canvasData;
  const draftRevision = baseline?.system.draft_revision;
  const serverRevision = canvasData?.system.draft_revision ?? 0;
  const onRevision = useCallback((revision: number) => {
    setAnnounced(prev => Math.max(prev, revision));
  }, []);
  const presence = useArchPresence(systemId, canEdit, onRevision, editing);
  const online = presence.status === 'online';
  const [shared, setShared] = useState(false);
  useEffect(() => {
    if (presence.peers.length) setShared(true);
    else if (!dirty && online) setShared(false);
  }, [presence.peers.length, dirty, online]);
  useEffect(() => {
    if (online) setSyncError('');
  }, [online]);

  const showGraph = useCallback((graph: ArchGraphData) => {
    setNodes(prev => localSelection(graph.nodes || [], prev));
    setEdges(prev => localSelection(graph.edges || [], prev));
  }, [setNodes, setEdges]);

  const saveDraftMut = useMutation({
    networkMode: 'always',
    mutationFn: async (opts: { auto?: boolean }) => {
      const graph = latestGraphRef.current;
      await qc.cancelQueries({ queryKey: key });
      const res = await apiFetch<CanvasResponse>(path + '/draft', {
        method: 'PUT',
        body: JSON.stringify({ expected_draft_revision: draftRevision, graph: cleanDraft(graph) }),
      });
      return { res, graph, auto: opts.auto, submitted: draftRevision! };
    },
    onSuccess: ({ res, graph, auto, submitted }) => {
      const current = latestGraphRef.current;
      const edited = (graph.nodes !== current.nodes || graph.edges !== current.edges) && draftKey(graph) !== draftKey(current);
      if (!auto) toast.success(edited ? '已保存上次草稿，后续修改尚未保存' : '草稿已保存');
      setSyncError('');
      // Another writer can commit between our PUT and the server reading back the canvas.
      setBase(edited && res.system.draft_revision > submitted + 1
        ? { ...res, system: { ...res.system, draft_revision: submitted + 1 }, draft_graph: graph }
        : res);
      setDirty(edited);
      qc.setQueryData<CanvasResponse>(key, old => old && old.system.draft_revision > res.system.draft_revision ? old : res);
      qc.invalidateQueries({ queryKey: ['arch-pool'] });
      qc.invalidateQueries({ queryKey: ['arch-systems'] });
    },
    onError: async (e: Error, opts) => {
      if ('status' in e && e.status === 409) {
        await qc.invalidateQueries({ queryKey: key });
        const latest = qc.getQueryData<CanvasResponse>(key);
        // Allocation conflicts also return 409. Only rebase if the draft actually advanced.
        if (latest && latest.system.draft_revision > (draftRevision ?? 0)) {
          onRevision(latest.system.draft_revision);
          setShared(true);
          return;
        }
      }
      setSyncError(e.message);
      if (!opts.auto) toast.error(e.message);
    },
  });

  const discardMut = useMutation({
    mutationFn: () => apiFetch<CanvasResponse>(path + '/draft/discard', {
      method: 'POST', body: JSON.stringify({ expected_draft_revision: draftRevision }),
    }),
    onSuccess: res => {
      toast.success('草稿已还原至最近发布版本');
      qc.setQueryData(key, res);
      qc.invalidateQueries({ queryKey: ['arch-pool'] });
      setDirty(false);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const busy = saveDraftMut.isPending || discardMut.isPending || dragging;
  const behind = announced > serverRevision;
  useEffect(() => {
    if (busy || !behind || !canEdit) return;
    void qc.invalidateQueries({ queryKey: key });
    void qc.invalidateQueries({ queryKey: ['arch-pool', systemId] });
    void qc.invalidateQueries({ queryKey: ['arch-versions', systemId] });
  }, [busy, behind, canEdit, key, qc, announced, systemId]);

  useEffect(() => {
    if (!canvasData || dirty || busy) return;
    setBase(canvasData);
    setSyncError('');
    showGraph(canvasData.draft_graph);
  }, [canvasData, dirty, busy, showGraph]);

  const pending = useMemo(() => {
    if (!canEdit || busy || !dirty || !base || !canvasData || !announced ||
        canvasData.system.draft_revision <= base.system.draft_revision) return;
    return mergeDraft(base.draft_graph, { nodes, edges }, canvasData.draft_graph);
  }, [canEdit, busy, dirty, base, canvasData, announced, nodes, edges]);

  const resolve = useCallback((prefer: 'local' | 'remote') => {
    if (!pending || !canvasData || !base) return;
    const graph = prefer === 'local' ? pending.graph :
      mergeDraft(base.draft_graph, latestGraphRef.current, canvasData.draft_graph, 'remote').graph;
    showGraph(graph);
    setBase(canvasData);
    setDirty(draftKey(graph) !== draftKey(canvasData.draft_graph));
    setSyncError('');
  }, [pending, canvasData, base, showGraph]);

  useEffect(() => {
    if (pending && !pending.conflicts.length) resolve('local');
  }, [pending, resolve]);

  const blocked = busy || behind || !!pending;
  const { mutate: save } = saveDraftMut;
  const triggerAutoSave = useCallback(() => {
    if (!canEdit || !dirty || blocked || publishing || (shared && !online)) return;
    save({ auto: true });
  }, [canEdit, dirty, blocked, publishing, shared, online, save]);

  // Never save pointer movements. Coalesce completed edits, including edits made
  // during an in-flight save, and leave the ordinary single-editor workflow intact.
  useEffect(() => {
    if (!shared || !online || !dirty || blocked || !canEdit || publishing || syncError) return;
    const timer = window.setTimeout(triggerAutoSave, 450);
    return () => window.clearTimeout(timer);
  }, [shared, online, dirty, blocked, canEdit, publishing, syncError, triggerAutoSave, nodes, edges]);

  return {
    canvasData, isLoading, canEdit, draftNodes, draftEdges, dirty, setDirty, latestGraphRef, baseline, draftRevision,
    presence, dragging, setDragging, saveDraftMut, discardMut, triggerAutoSave, blocked,
    conflicts: pending?.conflicts, resolve, syncError,
  };
}
