import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  addEdge,
  applyEdgeChanges,
  applyNodeChanges,
  Background,
  ConnectionMode,
  Controls,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Connection,
  type EdgeChange,
  type NodeChange,
} from '@xyflow/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeft,
  Box,
  Building2,
  ChevronDown,
  Cpu,
  Database,
  Download,
  ExternalLink,
  FileCode2,
  FileText,
  Globe,
  HardDrive,
  History,
  Image as ImageIcon,
  Layers,
  Link2,
  Magnet,
  RotateCcw,
  Save,
  Search,
  Send,
  Server,
  Smartphone,
  Sparkles,
  Upload,
} from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch, apiFetchBlob } from '@/api/client';
import { useAuth } from '@/hooks/useAuth';
import type {
  ArchExternalSystem,
  ArchFlowMode,
  ArchGraphDiff,
  ArchGraphEdge,
  ArchGraphNode,
  ArchGraphNode as ArchNode,
  ArchLinkableSystem,
  ArchNodeType,
  ArchPoolResponse,
  ArchReleaseTaskDetailResponse,
  ArchRoutingMode,
  ArchSystem,
} from '@/api/types';
import { SlidingSegmented } from '@/components/ui/LiquidGlass';
import { Badge, Button, Field, Input, Sheet, Textarea } from '@/components/ui/primitives';
import { withBasePath } from '@/lib/basePath';
import { alignDrag, ArchAlignmentGuides, type Guide } from './ArchAlignment';
import { ArchImportDialog } from './ArchImportDialog';
import { ArchInspectorDrawer, type ArchExternalUpdatePayload, type ArchLayerResourcePick } from './ArchInspectorDrawer';
import { architectureFit, ArchLayoutControls } from './ArchLayoutControls';
import { ARCH_EDGE_TYPES } from './ArchEdges';
import { ARCH_NODE_TYPES } from './ArchNodes';
import { ArchReleaseConfirmModal } from './ArchReleaseConfirmModal';
import { RELEASE_IMPACT_META } from './archReleaseMeta';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { useRegisterUnsavedGuard, useUnsavedGuardContext } from '@/components/ui/form-kit';
import { ArchVersionDrawer } from './ArchVersionDrawer';
import { ArchTraceAssociations, ArchTraceControls, ArchViewControls, traceFit, useArchView } from './ArchViewControls';
import { freeLayerSlot, splitMiddlewareLayer } from './archLayerPlacement';
import { applyEdgeMarkers, buildArchSvgString, downloadTextFile, exportArchPng, isArchContainerType, isArchLayerType, isAutoCrossCenterEdge, MW_CATEGORY_STYLE, renderArchPngDataUrl, resolveAbsolutePos, resolveArchNodeSize, resolveEdgeLinkScope, resolveLayoutEdge, resolveNodeBoxMap, uid } from './archMeta';
import { routeGraphEdges } from './archRouting';
import { ArchPresenceBadge, ArchPresenceLayer } from './ArchPresence';
import { cleanDraft, draftKey } from './archCollaborationMerge';
import { useArchDraft, type CanvasResponse } from './useArchDraft';

function StudioInner({ systemId }: { systemId: string }) {
  const { user } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const releaseTaskParam = (searchParams.get('release_task') || '').trim();
  const focusServiceParam = (searchParams.get('focusService') || '').trim();
  const isLinkedPreview = searchParams.get('readonly') === '1';
  const navigate = useNavigate();
  const qc = useQueryClient();
  const rf = useReactFlow();
  const wrapperRef = useRef<HTMLDivElement>(null);

  const [viewMode, setViewMode] = useState<'draft' | 'published' | 'diff'>('draft');
  // Viewing the published snapshot must not replace an unsaved working copy.
  const publishedNodes = useState<ArchGraphNode[]>([]);
  const publishedEdges = useState<ArchGraphEdge[]>([]);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [alignEnabled, setAlignEnabled] = useState(true);
  const [guides, setGuides] = useState<Guide[]>([]);
  const dragAlignment = useRef<ReturnType<typeof alignDrag>>(undefined);
  const altDown = useRef(false);
  const [routingMode, setRoutingMode] = useState<ArchRoutingMode>('orthogonal');
  const [flowMode, setFlowMode] = useState<ArchFlowMode>('static');
  const [versionOpen, setVersionOpen] = useState(false);
  const [activeDiff, setActiveDiff] = useState<ArchGraphDiff | null>(null);
  const [publishRevision, setPublishRevision] = useState<number>();
  const publishOpen = publishRevision !== undefined;
  const [pubForm, setPubForm] = useState({ summary: '', release_batch: '' });
  const [importOpen, setImportOpen] = useState(false);
  const [exportingPdf, setExportingPdf] = useState(false);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const exportMenuRef = useRef<HTMLDivElement>(null);
  const [releaseModalOpen, setReleaseModalOpen] = useState(false);
  const autoOpenedReleaseRef = useRef<string>('');
  const [poolSearch, setPoolSearch] = useState('');
  const [poolKind, setPoolKind] = useState<'hosts' | 'containers' | 'middlewares' | 'storages' | 'externals'>('hosts');
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [pendingJump, setPendingJump] = useState<{ targetSystemId: string; focusServiceId?: string; targetName: string } | null>(null);
  const consumedFocusRef = useRef<string>('');
  const focusTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(focusTimer.current), []);

  useEffect(() => {
    if (!exportMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (exportMenuRef.current && !exportMenuRef.current.contains(e.target as Node)) {
        setExportMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setExportMenuOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [exportMenuOpen]);

  const { data: systems = [] } = useQuery({
    queryKey: ['arch-systems'],
    queryFn: () => apiFetch<ArchSystem[]>('/api/v2/architecture/systems'),
  });
  const { data: linkableSystemsResp = [] } = useQuery({
    queryKey: ['arch-linkable-systems'],
    queryFn: () => apiFetch<ArchLinkableSystem[]>('/api/v2/architecture/systems/linkable'),
  });
  const linkableSystems: Array<ArchSystem | ArchLinkableSystem> = useMemo(
    () => (linkableSystemsResp.length > 0 ? linkableSystemsResp : systems),
    [linkableSystemsResp, systems],
  );
  const {
    canvasData, isLoading, canEdit: draftEditable, draftNodes, draftEdges, dirty, setDirty, latestGraphRef, baseline, draftRevision,
    presence, dragging, setDragging, saveDraftMut, discardMut, triggerAutoSave, blocked, conflicts, resolve, syncError,
  } = useArchDraft(systemId, viewMode === 'draft', selectedNodeId ?? selectedEdgeId, publishOpen);
  const [nodes, setNodes] = viewMode === 'published' ? publishedNodes : draftNodes;
  const [edges, setEdges] = viewMode === 'published' ? publishedEdges : draftEdges;
  const view = useArchView(nodes, edges, viewMode);
  const { requestLeave, runBypassingBlocker } = useUnsavedGuardContext();
  useRegisterUnsavedGuard('architecture-studio-draft', {
    dirty: draftEditable && dirty,
    description: '架构图有尚未保存的修改，离开后这些修改将丢失。',
    onDiscard: () => setDirty(false),
  });
  const canEdit = draftEditable && !view.active;
  const clearSelection = useCallback(() => {
    setSelectedNodeId(null);
    setSelectedEdgeId(null);
    setHoveredNodeId(null);
    setNodes(prev => prev.some(n => n.selected) ? prev.map(n => n.selected ? { ...n, selected: false } : n) : prev);
    setEdges(prev => prev.some(e => e.selected) ? prev.map(e => e.selected ? { ...e, selected: false } : e) : prev);
  }, [setNodes, setEdges]);
  const toggleLayer = useCallback((id: string) => {
    clearSelection();
    view.toggleLayer(id);
  }, [clearSelection, view.toggleLayer]);

  useEffect(() => {
    if (view.active) presence.move(null);
  }, [view.active, presence.move]);
  const { data: pool } = useQuery({
    queryKey: ['arch-pool', systemId],
    queryFn: () =>
      apiFetch<ArchPoolResponse>(
        systemId
          ? `/api/v2/architecture/pool?visible_system_id=${encodeURIComponent(systemId)}`
          : '/api/v2/architecture/pool',
      ),
    enabled: Boolean(systemId),
  });

  const sys = canvasData?.system;
  const isTempReadonly = Boolean(isLinkedPreview && sys && !sys.can_edit);

  useEffect(() => {
    if (!canvasData) return;
    if (isLinkedPreview && !canvasData.system?.can_edit && canvasData.published_graph && viewMode === 'draft') {
      setViewMode('published');
      return;
    }
    if (viewMode === 'published') {
      setNodes(canvasData.published_graph?.nodes || []);
      setEdges(canvasData.published_graph?.edges || []);
    }
  }, [canvasData, viewMode, isLinkedPreview, setNodes, setEdges]);

  useEffect(() => {
    if (!canvasData || !focusServiceParam) return;
    const focusKey = `${systemId}:${focusServiceParam}`;
    if (consumedFocusRef.current === focusKey) return;
    const draftHas = (canvasData.draft_graph?.nodes || []).some((n) => n.id === focusServiceParam);
    const pubHas = (canvasData.published_graph?.nodes || []).some((n) => n.id === focusServiceParam);
    if (!draftHas && pubHas && viewMode !== 'published') {
      setViewMode('published');
      return;
    }
    const targetExists = nodes.some((n) => n.id === focusServiceParam);
    if (!targetExists) {
      if (draftHas || pubHas) return; // Wait one render tick for setNodes to flush
      consumedFocusRef.current = focusKey;
      return;
    }
    consumedFocusRef.current = focusKey;
    setNodes((prev) => prev.map((n) => ({ ...n, selected: n.id === focusServiceParam })));
    setEdges((prev) => prev.map((e) => (e.selected ? { ...e, selected: false } : e)));
    setSelectedNodeId(focusServiceParam);
    setSelectedEdgeId(null);
    const nextParams = new URLSearchParams(searchParams);
    nextParams.delete('focusService');
    setSearchParams(nextParams, { replace: true });
    window.clearTimeout(focusTimer.current);
    focusTimer.current = window.setTimeout(() => {
      try {
        rf.fitView?.({ nodes: [{ id: focusServiceParam }], duration: 350, padding: 0.45, maxZoom: 1.15 });
      } catch {
        // Ignore in headless/mocked test environments
      }
    }, 40);
  }, [canvasData, focusServiceParam, nodes, rf, searchParams, setSearchParams, systemId, viewMode]);

  const pendingReleaseTasks = canvasData?.pending_release_tasks || [];
  const activeReleaseBrief = useMemo(() => {
    if (releaseTaskParam) {
      return pendingReleaseTasks.find((t) => t.id === releaseTaskParam) || pendingReleaseTasks[0] || null;
    }
    return pendingReleaseTasks[0] || null;
  }, [pendingReleaseTasks, releaseTaskParam]);
  const activeReleaseTaskId = releaseTaskParam || activeReleaseBrief?.id || '';

  const { data: releaseDetail } = useQuery({
    queryKey: ['arch-release-task', activeReleaseTaskId],
    queryFn: () =>
      apiFetch<ArchReleaseTaskDetailResponse>(`/api/v2/architecture/release-tasks/${encodeURIComponent(activeReleaseTaskId)}`),
    enabled: Boolean(activeReleaseTaskId),
  });

  useEffect(() => {
    if (!canvasData || isTempReadonly) return;
    const openTarget = releaseTaskParam
      ? releaseTaskParam
      : pendingReleaseTasks.find((t) => t.status === 'pending')?.id || '';
    const key = `${systemId}:${openTarget}`;
    if (openTarget && autoOpenedReleaseRef.current !== key) {
      autoOpenedReleaseRef.current = key;
      setReleaseModalOpen(true);
    }
  }, [canvasData, systemId, releaseTaskParam, pendingReleaseTasks]);

  // Compute live local consumption on draft canvas so dragged items disappear from left available list immediately
  const localConsumed = useMemo(() => {
    const hosts = new Set<string>();
    const mws = new Set<string>();
    const stgs = new Set<string>();
    const exts = new Set<string>();
    const linkedSystems = new Set<string>();
    for (const n of nodes) {
      if (n.type === 'host_container' && n.data?.host_id) hosts.add(String(n.data.host_id));
      if (n.type === 'service') {
        for (const hid of n.data?.bound_host_ids || []) hosts.add(String(hid));
      }
      if (n.type === 'middleware' && n.data?.middleware_id) mws.add(String(n.data.middleware_id));
      if (n.type === 'storage' && n.data?.storage_id) stgs.add(String(n.data.storage_id));
      if (n.type === 'external' && n.data?.external_id) exts.add(String(n.data.external_id));
      if (n.type === 'external' && n.data?.linked_system_id) linkedSystems.add(String(n.data.linked_system_id));
    }
    return { hosts, mws, stgs, exts, linkedSystems };
  }, [nodes]);

  const allPoolHosts = useMemo(
    () => [...(pool?.hosts || []), ...(pool?.containers || [])],
    [pool?.hosts, pool?.containers],
  );

  const isVisibleToSystem = (item: { owner_system_id?: string | null; allocation_mode?: string; shared_system_ids?: string[] }) => {
    if (!systemId) return true;
    if (!item.owner_system_id || item.owner_system_id === systemId) return true;
    if (item.allocation_mode === 'shared') return true;
    return (item.shared_system_ids || []).includes(systemId);
  };

  const allSystemHosts = useMemo(() => {
    return allPoolHosts.filter((h) => {
      if (h.status === 'missing_suspected') return false;
      if (!isVisibleToSystem(h)) return false;
      const isShared = h.allocation_mode === 'shared' || (h.shared_system_ids || []).length > 0;
      const usedOther = !isShared && (h.allocated_to || []).some((r) => r.system_id !== systemId);
      return !usedOther;
    });
  }, [allPoolHosts, systemId]);

  const drawerAvailableHosts = useMemo(() => {
    return allSystemHosts.filter((h) => !localConsumed.hosts.has(h.id));
  }, [allSystemHosts, localConsumed.hosts]);

  const hostUsageMap = useMemo(() => {
    const map: Record<string, string[]> = {};
    const add = (hid: string, lbl: string) => {
      if (!hid) return;
      if (!map[hid]) map[hid] = [];
      if (!map[hid].includes(lbl)) map[hid].push(lbl);
    };
    for (const n of nodes) {
      const lbl = String(n.data?.label || n.id);
      if (n.type === 'host_container' && n.data?.host_id) {
        add(String(n.data.host_id), lbl);
      } else if (n.type === 'service') {
        for (const hid of n.data?.bound_host_ids || []) add(String(hid), lbl);
      }
    }
    return map;
  }, [nodes]);

  const allSystemMiddlewares = useMemo(() => {
    return (pool?.middlewares || []).filter((m) => {
      if (m.status === 'missing_suspected') return false;
      if (!isVisibleToSystem(m)) return false;
      const isShared = m.allocation_mode === 'shared' || (m.shared_system_ids || []).length > 0;
      const usedOther = !isShared && (m.allocated_to || []).some((r) => r.system_id !== systemId);
      return !usedOther;
    });
  }, [pool?.middlewares, systemId]);

  const drawerAvailableMiddlewares = useMemo(() => {
    return allSystemMiddlewares.filter((m) => !localConsumed.mws.has(m.id));
  }, [allSystemMiddlewares, localConsumed.mws]);

  const allSystemStorages = useMemo(() => {
    return (pool?.storages || []).filter((s) => {
      if (s.status === 'missing_suspected') return false;
      if (!isVisibleToSystem(s)) return false;
      const isShared = s.allocation_mode === 'shared' || (s.shared_system_ids || []).length > 0;
      const usedOther = !isShared && (s.allocated_to || []).some((r) => r.system_id !== systemId);
      return !usedOther;
    });
  }, [pool?.storages, systemId]);

  const drawerAvailableStorages = useMemo(() => {
    return allSystemStorages.filter((s) => !localConsumed.stgs.has(s.id));
  }, [allSystemStorages, localConsumed.stgs]);

  const allSystemExternals = useMemo(() => {
    return (pool?.externals || []).filter(e => isVisibleToSystem(e) && e.status !== 'missing_suspected');
  }, [pool?.externals, systemId]);

  const drawerAvailableExternals = useMemo(() => {
    return allSystemExternals.filter((e) => !localConsumed.exts.has(e.id));
  }, [allSystemExternals, localConsumed.exts]);

  const { mwUsageMap, stgUsageMap, extUsageMap } = useMemo(() => {
    const mwMap: Record<string, string[]> = {};
    const stgMap: Record<string, string[]> = {};
    const extMap: Record<string, string[]> = {};
    const layerLabelById = new Map(
      nodes
        .filter((n) => n.type === 'middleware_layer' || n.type === 'external_layer')
        .map((n) => [n.id, String(n.data?.label || (n.type === 'external_layer' ? '外部系统层' : '中间件层'))]),
    );
    const add = (map: Record<string, string[]>, id: string, ownerLabel: string) => {
      if (!id) return;
      if (!map[id]) map[id] = [];
      if (!map[id].includes(ownerLabel)) map[id].push(ownerLabel);
    };
    for (const n of nodes) {
      const ownerLabel = n.parentId ? (layerLabelById.get(n.parentId) || '画布分层') : '画布游离节点';
      if (n.type === 'middleware' && n.data?.middleware_id) add(mwMap, String(n.data.middleware_id), ownerLabel);
      if (n.type === 'storage' && n.data?.storage_id) add(stgMap, String(n.data.storage_id), ownerLabel);
      if (n.type === 'external' && n.data?.external_id) add(extMap, String(n.data.external_id), ownerLabel);
    }
    return { mwUsageMap: mwMap, stgUsageMap: stgMap, extUsageMap: extMap };
  }, [nodes]);

  const availableHosts = useMemo(() => {
    const kw = poolSearch.trim().toLowerCase();
    return drawerAvailableHosts.filter(
      (h) =>
        (h.resource_type || 'vm') !== 'container'
        && (!kw || [h.host_name, h.service_ip, h.ciid, h.sub_system_name, h.setmeal].some((x) => String(x || '').toLowerCase().includes(kw))),
    );
  }, [drawerAvailableHosts, poolSearch]);

  const availableContainers = useMemo(() => {
    const kw = poolSearch.trim().toLowerCase();
    return drawerAvailableHosts.filter(
      (h) =>
        h.resource_type === 'container'
        && (!kw || [h.host_name, h.service_ip, h.ciid, h.cluster, h.area_name, h.setmeal].some((x) => String(x || '').toLowerCase().includes(kw))),
    );
  }, [drawerAvailableHosts, poolSearch]);

  const availableMws = useMemo(() => {
    const kw = poolSearch.trim().toLowerCase();
    return drawerAvailableMiddlewares.filter(
      (m) => !kw || [m.name, m.mw_type, m.display_name, ...(m.endpoints || [])].some((x) => String(x || '').toLowerCase().includes(kw)),
    );
  }, [drawerAvailableMiddlewares, poolSearch]);

  const availableStorages = useMemo(() => {
    const kw = poolSearch.trim().toLowerCase();
    return drawerAvailableStorages.filter(
      (s) => !kw || [s.nfs_direct_name, s.local_dir].some((x) => String(x || '').toLowerCase().includes(kw)),
    );
  }, [drawerAvailableStorages, poolSearch]);

  const availableExternals = useMemo(() => {
    const kw = poolSearch.trim().toLowerCase();
    return drawerAvailableExternals.filter(
      (e) => !kw || [e.peer_system_name, ...(e.peer_ips || []), ...(e.peer_ports || [])].some((x) => String(x || '').toLowerCase().includes(kw)),
    );
  }, [drawerAvailableExternals, poolSearch]);

  const availableLinkedSystems = useMemo(() => {
    const kw = poolSearch.trim().toLowerCase();
    return linkableSystems.filter(
      (s) =>
        s.id !== systemId &&
        !localConsumed.linkedSystems.has(s.id) &&
        (!kw || [s.name, s.code, ...(s.aliases || [])].some((x) => String(x || '').toLowerCase().includes(kw))),
    );
  }, [linkableSystems, systemId, localConsumed.linkedSystems, poolSearch]);

  const sysById = useMemo(() => new Map(linkableSystems.map((s) => [s.id, s])), [linkableSystems]);

  const hostById = useMemo(() => new Map(allPoolHosts.map((h) => [h.id, h])), [allPoolHosts]);
  const mwById = useMemo(() => new Map((pool?.middlewares || []).map((m) => [m.id, m])), [pool?.middlewares]);
  const stgById = useMemo(() => new Map((pool?.storages || []).map((s) => [s.id, s])), [pool?.storages]);
  const extById = useMemo(() => new Map((pool?.externals || []).map((e) => [e.id, e])), [pool?.externals]);

  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;

  const buildTargetTopologyPath = useCallback((targetSystemId: string, focusServiceId?: string) => {
    const params = new URLSearchParams();
    params.set('readonly', '1');
    if (focusServiceId) params.set('focusService', focusServiceId);
    return `/architecture/${encodeURIComponent(targetSystemId)}?${params.toString()}`;
  }, []);

  const handleNavigateLinkedSystem = useCallback(
    (targetSystemId: string, focusServiceId?: string, openInNewTab?: boolean) => {
      if (!targetSystemId || targetSystemId === systemId) return;
      const relPath = buildTargetTopologyPath(targetSystemId, focusServiceId);
      if (openInNewTab) {
        window.open(withBasePath(relPath), '_blank', 'noopener,noreferrer');
        return;
      }
      if (dirtyRef.current) {
        const targetSys = sysById.get(targetSystemId);
        setPendingJump({
          targetSystemId,
          focusServiceId,
          targetName: targetSys?.name || targetSystemId,
        });
        return;
      }
      navigate(relPath);
    },
    [buildTargetTopologyPath, navigate, sysById, systemId],
  );

  const handleBindHosts = useCallback((serviceNodeId: string, hostIds: string[]) => {
    const newHosts = hostIds.map((id) => hostById.get(id)).filter((h): h is NonNullable<typeof h> => Boolean(h));
    if (newHosts.length === 0) return;
    setNodes((prev) =>
      prev.map((n) => {
        if (n.id !== serviceNodeId) return n;
        const curIds: string[] = n.data?.bound_host_ids || [];
        const curSet = new Set(curIds);
        const toAdd = newHosts.filter((h) => !curSet.has(h.id));
        if (toAdd.length === 0) return n;
        const curHosts = n.data?.resolved?.hosts || [];
        return {
          ...n,
          data: {
            ...n.data,
            bound_host_ids: [...curIds, ...toAdd.map((h) => h.id)],
            resolved: { ...n.data?.resolved, hosts: [...curHosts, ...toAdd] },
          },
        };
      }),
    );
    setDirty(true);
    if (newHosts.length > 1) {
      const hasCtr = newHosts.some((h) => h.resource_type === 'container');
      const allCtr = newHosts.every((h) => h.resource_type === 'container');
      const unit = allCtr ? '个容器' : hasCtr ? '个计算资源' : '台虚机';
      toast.success(`已添加 ${newHosts.length} ${unit}`);
    }
  }, [hostById]);

  const handleBindHost = useCallback((serviceNodeId: string, hostId: string) => {
    handleBindHosts(serviceNodeId, [hostId]);
  }, [handleBindHosts]);

  const handleUnbindHost = useCallback((serviceNodeId: string, hostId: string) => {
    setNodes((prev) =>
      prev.map((n) => {
        if (n.id !== serviceNodeId) return n;
        const nextIds = (n.data?.bound_host_ids || []).filter((id: string) => id !== hostId);
        const nextHosts = (n.data?.resolved?.hosts || []).filter((h: any) => h.id !== hostId);
        return {
          ...n,
          data: {
            ...n.data,
            bound_host_ids: nextIds,
            resolved: { ...n.data?.resolved, hosts: nextHosts, has_missing: nextHosts.some((h: any) => h.status === 'missing_suspected') },
          },
        };
      }),
    );
    setDirty(true);
  }, []);

  const publishMut = useMutation({
    mutationFn: () =>
      apiFetch<{ version: { version_no: number }; closed_release_task_ids?: string[]; canvas: CanvasResponse }>(
        `/api/v2/architecture/systems/${systemId}/publish`,
        {
          method: 'POST',
          body: JSON.stringify({
            expected_draft_revision: draftRevision,
            summary: pubForm.summary,
            release_batch: pubForm.release_batch,
            graph: cleanDraft({ nodes, edges }),
          }),
        },
      ),
    onSuccess: (res) => {
      const closedCount = res.closed_release_task_ids?.length || 0;
      toast.success(
        closedCount > 0
          ? `已发布正式版本 v${res.version.version_no}，并自动核销 ${closedCount} 项本周发版任务`
          : `已发布正式版本 v${res.version.version_no}`,
      );
      qc.setQueryData(['arch-canvas', systemId], res.canvas);
      qc.invalidateQueries({ queryKey: ['arch-versions', systemId] });
      qc.invalidateQueries({ queryKey: ['arch-pool'] });
      qc.invalidateQueries({ queryKey: ['arch-systems'] });
      qc.invalidateQueries({ queryKey: ['arch-release-tasks'] });
      if (releaseTaskParam) {
        const nextParams = new URLSearchParams(searchParams);
        nextParams.delete('release_task');
        setSearchParams(nextParams, { replace: true });
      }
      setDirty(false);
      setPublishRevision(undefined);
      setPubForm({ summary: '', release_batch: '' });
    },
    onError: (e: Error) => {
      if ('status' in e && e.status === 409) qc.invalidateQueries({ queryKey: ['arch-canvas', systemId] });
      toast.error(e.message);
    },
  });

  const toggleHostModeMut = useMutation({
    mutationFn: ({ hostId, mode }: { hostId: string; mode: 'exclusive' | 'shared' }) =>
      apiFetch(`/api/v2/architecture/pool/hosts/${hostId}/action`, {
        method: 'POST',
        body: JSON.stringify({ action: 'set_mode', allocation_mode: mode }),
      }),
    onSuccess: () => {
      toast.success('虚机共享模式已切换');
      qc.invalidateQueries({ queryKey: ['arch-pool'] });
      qc.invalidateQueries({ queryKey: ['arch-canvas', systemId] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const toggleMwModeMut = useMutation({
    mutationFn: ({ mwId, mode }: { mwId: string; mode: 'exclusive' | 'shared' }) =>
      apiFetch(`/api/v2/architecture/pool/middlewares/${mwId}/action`, {
        method: 'POST',
        body: JSON.stringify({ action: 'set_mode', allocation_mode: mode }),
      }),
    onSuccess: () => {
      toast.success('中间件共享模式已切换');
      qc.invalidateQueries({ queryKey: ['arch-pool'] });
      qc.invalidateQueries({ queryKey: ['arch-canvas', systemId] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const updateExternalMut = useMutation({
    mutationFn: ({ extId, payload }: { extId: string; payload: ArchExternalUpdatePayload }) =>
      apiFetch<ArchExternalSystem>(`/api/v2/architecture/pool/externals/${extId}`, {
        method: 'PUT',
        body: JSON.stringify(payload),
      }),
    onSuccess: (updated) => {
      let nodeChanged = false;
      setNodes((prev) =>
        prev.map((n) => {
          if (n.type !== 'external' || n.data?.external_id !== updated.id) return n;
          if (n.data?.label !== updated.peer_system_name || n.data?.direction !== updated.direction) {
            nodeChanged = true;
          }
          return {
            ...n,
            data: {
              ...n.data,
              label: updated.peer_system_name,
              direction: updated.direction,
              resolved: {
                ...(n.data?.resolved || {}),
                external: updated,
                has_missing: Boolean(n.data?.resolved?.linked_system?.missing),
              },
            },
          };
        }),
      );
      if (nodeChanged) setDirty(true);
      qc.invalidateQueries({ queryKey: ['arch-pool'] });
      qc.invalidateQueries({ queryKey: ['arch-canvas', systemId] });
      toast.success('外部系统信息已更新');
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const getContainerAbsBox = (node: ArchNode, byId: Map<string, ArchNode>) => {
    const abs = resolveAbsolutePos(node, byId);
    const { w, h } = resolveArchNodeSize(node, { w: 400, h: 200 });
    return { x: abs.x, y: abs.y, w, h };
  };

  const findContainerAtPoint = (
    list: ArchNode[],
    cx: number,
    cy: number,
    allowedTypes: ReadonlyArray<'datacenter' | 'middleware_layer' | 'external_layer'>,
    excludeId?: string,
  ): ArchNode | undefined => {
    const byId = new Map(list.map((n) => [n.id, n]));
    for (const targetType of allowedTypes) {
      for (let i = list.length - 1; i >= 0; i--) {
        const n = list[i];
        if (n.id === excludeId || n.type !== targetType) continue;
        const box = getContainerAbsBox(n, byId);
        if (cx >= box.x && cx <= box.x + box.w && cy >= box.y && cy <= box.y + box.h) return n;
      }
    }
    return undefined;
  };

  const attachChildToLayerList = (
    list: ArchNode[],
    childId: string,
    targetLayerId: string | null,
    explicitRelPos?: { x: number; y: number },
  ): ArchNode[] => {
    const byId = new Map(list.map((n) => [n.id, n]));
    const child = byId.get(childId);
    if (!child) return list;
    const absPos = resolveAbsolutePos(child, byId);
    if (!targetLayerId) {
      return list.map((n) => (n.id === childId ? { ...n, parentId: undefined, zIndex: undefined, position: absPos } : n));
    }
    if (targetLayerId === childId) return list;
    const target = byId.get(targetLayerId);
    if (!target || !isArchContainerType(target.type)) return list;
    if (child.type === 'datacenter') return list;
    if (target.type === 'external_layer' && child.type !== 'external') return list;
    if (target.type === 'middleware_layer' && child.type !== 'middleware' && child.type !== 'storage') return list;
    // Guard against nesting a container inside one of its own descendants
    let anc = target.parentId;
    while (anc) {
      if (anc === childId) return list;
      anc = byId.get(anc)?.parentId;
    }
    const siblings = list.filter((n) => n.parentId === targetLayerId && n.id !== childId);
    const childSize = resolveArchNodeSize(child);
    const relPos = explicitRelPos ?? (
      target.type === 'datacenter'
        ? {
            x: 24 + (siblings.length % 2) * 210,
            y: 56 + Math.floor(siblings.length / 2) * 108,
          }
        : freeLayerSlot(target, child, siblings)
    );
    const box = getContainerAbsBox(target, byId);
    const needW = Math.max(box.w, relPos.x + childSize.w + 24);
    const needH = Math.max(box.h, relPos.y + childSize.h + 24);
    const targetParent = target.parentId ? byId.get(target.parentId) : undefined;
    const targetParentBox = targetParent ? getContainerAbsBox(targetParent, byId) : undefined;
    const parentNeedW = targetParent && targetParentBox ? Math.max(targetParentBox.w, target.position.x + needW + 24) : 0;
    const parentNeedH = targetParent && targetParentBox ? Math.max(targetParentBox.h, target.position.y + needH + 24) : 0;
    return list.map((n) => {
      if (targetParent && n.id === targetParent.id) {
        return { ...n, width: parentNeedW, height: parentNeedH, style: { ...n.style, width: parentNeedW, height: parentNeedH } };
      }
      if (n.id === targetLayerId) {
        return { ...n, width: needW, height: needH, style: { ...n.style, width: needW, height: needH } };
      }
      if (n.id === childId) {
        return { ...n, parentId: targetLayerId, position: relPos };
      }
      return n;
    });
  };

  const handleAssignNodeToLayer = useCallback((childId: string, layerId: string | null) => {
    if (layerId) view.revealLayer(layerId);
    setNodes((prev) => attachChildToLayerList(prev, childId, layerId));
    setDirty(true);
  }, [view.revealLayer, setNodes, setDirty]);

  function handleSplitLayer(layerId: string, childIds: string[]) {
    if (!canEdit || blocked) return;
    const id = uid('middleware_layer');
    const next = splitMiddlewareLayer(nodes, layerId, childIds, id);
    if (next === nodes) return toast.info('层内组件已变化，请重新选择');
    view.revealLayer(layerId);
    view.revealLayer(id);
    setNodes(next);
    setSelectedNodeId(id);
    setDirty(true);
    requestAnimationFrame(() => void rf.fitView({
      ...architectureFit, nodes: [{ id: layerId }, { id }], duration: 240,
    }));
    toast.success(`已将 ${childIds.length} 个组件移入新层`);
  }

  const handleAddLayerResources = useCallback((layerId: string, items: ArchLayerResourcePick[]) => {
    const validItems = items.filter((it) =>
      (it.kind === 'middleware' && mwById.has(it.resourceId)) ||
      (it.kind === 'storage' && stgById.has(it.resourceId)) ||
      (it.kind === 'external' && extById.has(it.resourceId)),
    );
    if (validItems.length === 0) return;
    view.revealLayer(layerId);
    setNodes((prev) => {
      const layer = prev.find((n) => n.id === layerId);
      if (!layer || !isArchLayerType(layer.type)) return prev;
      const existingByKind: Record<'middleware' | 'storage' | 'external', Set<string>> = {
        middleware: new Set(prev.filter((n) => n.parentId === layerId && n.data?.middleware_id).map((n) => String(n.data.middleware_id))),
        storage: new Set(prev.filter((n) => n.parentId === layerId && n.data?.storage_id).map((n) => String(n.data.storage_id))),
        external: new Set(prev.filter((n) => n.parentId === layerId && n.data?.external_id).map((n) => String(n.data.external_id))),
      };
      const buildLayerNode = (item: { kind: 'middleware' | 'storage' | 'external'; resourceId: string }): ArchNode | null => {
        if (item.kind === 'middleware' && layer.type === 'middleware_layer') {
          const mObj = mwById.get(item.resourceId);
          return mObj ? { id: uid('mw'), type: 'middleware', position: { x: layer.position.x + 16, y: layer.position.y + 46 }, data: { label: mObj.name, middleware_id: mObj.id, resolved: { middleware: mObj, reference_count: mObj.reference_count ?? 1, has_missing: false } } } : null;
        }
        if (item.kind === 'storage' && layer.type === 'middleware_layer') {
          const sObj = stgById.get(item.resourceId);
          return sObj ? { id: uid('stg'), type: 'storage', position: { x: layer.position.x + 16, y: layer.position.y + 46 }, data: { label: sObj.nfs_size || 'NFS 存储', storage_id: sObj.id, resolved: { storage: sObj, has_missing: false } } } : null;
        }
        if (item.kind === 'external' && layer.type === 'external_layer') {
          const eObj = extById.get(item.resourceId);
          return eObj ? { id: uid('ext'), type: 'external', position: { x: layer.position.x + 16, y: layer.position.y + 46 }, data: { label: eObj.peer_system_name, external_id: eObj.id, direction: eObj.direction, resolved: { external: eObj, has_missing: false } } } : null;
        }
        return null;
      };
      let next = prev;
      for (const item of validItems) {
        const seen = existingByKind[item.kind];
        if (!seen || seen.has(item.resourceId)) continue;
        const created = buildLayerNode(item);
        if (!created) continue;
        next = attachChildToLayerList([...next, created], created.id, layerId);
        seen.add(item.resourceId);
      }
      return next;
    });
    setDirty(true);
    if (validItems.length > 1) toast.success(`已添加 ${validItems.length} 个组件`);
  }, [mwById, stgById, extById, view.revealLayer, setNodes, setDirty]);

  const deleteNodesByIds = useCallback((ids: string[]) => {
    const idSet = new Set(ids.filter(Boolean));
    if (idSet.size === 0) return;
    setNodes((prev) => {
      const victimMap = new Map(prev.filter((n) => idSet.has(n.id)).map((n) => [n.id, n]));
      return prev
        .filter((n) => !idSet.has(n.id))
        .map((n) => {
          let nextNode = n;
          if (n.parentId && victimMap.has(n.parentId)) {
            const victim = victimMap.get(n.parentId)!;
            nextNode = {
              ...nextNode,
              parentId: victim.parentId && !victimMap.has(victim.parentId) ? victim.parentId : undefined,
              zIndex: undefined,
              position: { x: victim.position.x + n.position.x, y: victim.position.y + n.position.y },
            };
          }
          if (nextNode.type === 'service') {
            const extIds: string[] = nextNode.data?.linked_external_node_ids || [];
            const mwIds: string[] = nextNode.data?.linked_middleware_node_ids || [];
            const nextExt = extIds.filter((x) => !idSet.has(x));
            const nextMw = mwIds.filter((x) => !idSet.has(x));
            if (nextExt.length !== extIds.length || nextMw.length !== mwIds.length) {
              nextNode = {
                ...nextNode,
                data: {
                  ...nextNode.data,
                  linked_external_node_ids: nextExt,
                  linked_middleware_node_ids: nextMw,
                },
              };
            }
          }
          return nextNode;
        });
    });
    setEdges((prev) => prev.filter((e) => !idSet.has(e.source) && !idSet.has(e.target)));
    setSelectedNodeId((cur) => (cur && idSet.has(cur) ? null : cur));
    setDirty(true);
  }, []);

  const deleteEdgesByIds = useCallback((ids: string[]) => {
    const idSet = new Set(ids.filter(Boolean));
    if (idSet.size === 0) return;
    setEdges((prev) => prev.filter((e) => !idSet.has(e.id)));
    setSelectedEdgeId((cur) => (cur && idSet.has(cur) ? null : cur));
    setDirty(true);
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Delete' && e.key !== 'Backspace') return;
      if (!canEdit || publishOpen || importOpen) return;
      const target = (e.target as HTMLElement | null) ?? (document.activeElement as HTMLElement | null);
      if (target) {
        const tag = target.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) return;
        if (target.closest?.('input, textarea, select, [contenteditable="true"], [role="dialog"], [role="alertdialog"]')) return;
      }
      const selectedNodeIds = new Set<string>();
      if (selectedNodeId) selectedNodeIds.add(selectedNodeId);
      for (const n of latestGraphRef.current.nodes) {
        if (n.selected) selectedNodeIds.add(n.id);
      }
      const selectedEdgeIds = new Set<string>();
      if (selectedEdgeId) selectedEdgeIds.add(selectedEdgeId);
      for (const edge of latestGraphRef.current.edges) {
        if (edge.selected) selectedEdgeIds.add(edge.id);
      }
      if (selectedNodeIds.size === 0 && selectedEdgeIds.size === 0) return;
      e.preventDefault();
      if (selectedNodeIds.size > 0) deleteNodesByIds(Array.from(selectedNodeIds));
      if (selectedEdgeIds.size > 0) deleteEdgesByIds(Array.from(selectedEdgeIds));
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [canEdit, publishOpen, importOpen, selectedNodeId, selectedEdgeId, deleteNodesByIds, deleteEdgesByIds]);

  const computeCenterPosition = useCallback((width: number, height: number, willOpenInspector = false) => {
    const rect = wrapperRef.current?.getBoundingClientRect();
    let basePos = { x: 260, y: 200 };
    if (rect && rect.width > 0 && rect.height > 0) {
      const effectiveW = willOpenInspector ? Math.max(240, rect.width - 384) : rect.width;
      const center = rf.screenToFlowPosition({
        x: rect.left + effectiveW / 2,
        y: rect.top + rect.height / 2,
      });
      basePos = { x: Math.round(center.x - width / 2), y: Math.round(center.y - height / 2) };
    }
    const existing = latestGraphRef.current.nodes;
    let x = basePos.x;
    let y = basePos.y;
    for (let step = 0; step < 8; step++) {
      const overlaps = existing.some(
        (n) => !n.parentId && Math.abs(n.position.x - x) < 22 && Math.abs(n.position.y - y) < 22,
      );
      if (!overlaps) break;
      x += 26;
      y += 26;
    }
    return { x, y };
  }, [rf]);

  const addLogicalNode = (type: ArchNodeType) => {
    const id = uid(type);
    const defaults: Record<string, Record<string, any>> = {
      external_source: { label: '主渠道App APP', source_kind: 'app', description: '' },
      domain: { label: '业务域名入口', domain: 'app.example.local' },
      load_balancer: { label: '生产负载均衡', domain: 'lb.example.local', vip: '' },
      service: {
        label: '新应用服务',
        bound_host_ids: [],
        linked_external_node_ids: [],
        linked_middleware_node_ids: [],
        resolved: { hosts: [], has_missing: false },
      },
      datacenter: { label: '生产主中心', role: 'primary', site_code: '', description: '' },
      middleware_layer: { label: '中间件层', description: '' },
      external_layer: { label: '外部系统层', description: '' },
      external: { label: '外部系统', direction: 'downstream', peer_ips: [], peer_ports: [], description: '' },
    };
    const isDc = type === 'datacenter';
    const isLayer = isArchLayerType(type);
    const dim = isDc ? { w: 540, h: 360 } : isLayer ? { w: 400, h: 200 } : { w: 168, h: 78 };
    const inspectorAlreadyOpen = Boolean(selectedNodeId || selectedEdgeId || versionOpen);
    const pos = computeCenterPosition(dim.w, dim.h, !inspectorAlreadyOpen);
    const node: ArchNode = {
      id,
      type,
      position: pos,
      selected: true,
      ...(isDc
        ? { width: dim.w, height: dim.h, style: { width: dim.w, height: dim.h }, zIndex: -2 }
        : isLayer
          ? { width: dim.w, height: dim.h, style: { width: dim.w, height: dim.h }, zIndex: -1 }
          : {}),
      data: defaults[type] || { label: type },
    };
    setNodes((prev) => [...prev.map((n) => (n.selected ? { ...n, selected: false } : n)), node]);
    setEdges((prev) => prev.map((e) => (e.selected ? { ...e, selected: false } : e)));
    setSelectedNodeId(id);
    setSelectedEdgeId(null);
    setVersionOpen(false);
    setDirty(true);
  };

  const onCanvasDrop = (e: React.DragEvent) => {
    if (!canEdit) return;
    e.preventDefault();
    const pos = rf.screenToFlowPosition({ x: e.clientX, y: e.clientY });
    const hostId = e.dataTransfer.getData('application/x-arch-host');
    const mwId = e.dataTransfer.getData('application/x-arch-mw');
    const stgId = e.dataTransfer.getData('application/x-arch-stg');
    const extId = e.dataTransfer.getData('application/x-arch-ext');
    const linkedSysId = e.dataTransfer.getData('application/x-arch-linked-system');

    const dropIntoContainer = (
      created: ArchNode,
      allowedContainers: ReadonlyArray<'datacenter' | 'middleware_layer' | 'external_layer'>,
    ) => {
      const hit = findContainerAtPoint(view.graph.nodes, pos.x, pos.y, allowedContainers);
      if (!hit) {
        setNodes((prev) => [...prev, created]);
        return;
      }
      const byId = new Map(nodes.map((n) => [n.id, n]));
      const hitAbs = resolveAbsolutePos(hit, byId);
      if (isArchLayerType(hit.type)) view.revealLayer(hit.id);
      setNodes((prev) =>
        attachChildToLayerList([...prev, created], created.id, hit.id, view.collapsed.has(hit.id) ? undefined : {
          x: Math.max(16, pos.x - hitAbs.x),
          y: Math.max(hit.type === 'datacenter' ? 52 : 44, pos.y - hitAbs.y),
        }),
      );
    };

    if (hostId) {
      const hObj = hostById.get(hostId);
      if (!hObj) return;
      const nid = uid('hc');
      dropIntoContainer(
        {
          id: nid,
          type: 'host_container',
          position: pos,
          data: { label: hObj.host_name, host_id: hObj.id, services: [], resolved: { host: hObj, has_missing: false } },
        },
        ['datacenter'],
      );
      setSelectedNodeId(nid);
      setDirty(true);
      return;
    }
    if (mwId) {
      const mObj = mwById.get(mwId);
      if (!mObj) return;
      const nid = uid('mw');
      dropIntoContainer(
        {
          id: nid,
          type: 'middleware',
          position: pos,
          data: { label: mObj.name, middleware_id: mObj.id, resolved: { middleware: mObj, reference_count: mObj.reference_count ?? 1, has_missing: false } },
        },
        ['middleware_layer', 'datacenter'],
      );
      setSelectedNodeId(nid);
      setDirty(true);
      return;
    }
    if (stgId) {
      const sObj = stgById.get(stgId);
      if (!sObj) return;
      const nid = uid('stg');
      dropIntoContainer(
        {
          id: nid,
          type: 'storage',
          position: pos,
          data: { label: sObj.nfs_size || 'NFS 存储', storage_id: sObj.id, resolved: { storage: sObj, has_missing: false } },
        },
        ['middleware_layer', 'datacenter'],
      );
      setSelectedNodeId(nid);
      setDirty(true);
      return;
    }
    if (extId) {
      const eObj = extById.get(extId);
      if (!eObj) return;
      const nid = uid('ext');
      dropIntoContainer(
        {
          id: nid,
          type: 'external',
          position: pos,
          data: {
            label: eObj.peer_system_name,
            external_id: eObj.id,
            direction: eObj.direction,
            resolved: { external: eObj, has_missing: false },
          },
        },
        ['external_layer', 'datacenter'],
      );
      setSelectedNodeId(nid);
      setDirty(true);
      return;
    }
    if (linkedSysId) {
      const targetSys = sysById.get(linkedSysId);
      if (!targetSys || targetSys.id === systemId) return;
      const nid = uid('ext');
      dropIntoContainer(
        {
          id: nid,
          type: 'external',
          position: pos,
          data: {
            label: targetSys.name,
            linked_system_id: targetSys.id,
            linked_service_ids: [],
            direction: 'downstream',
            resolved: {
              linked_system: {
                id: targetSys.id,
                code: targetSys.code,
                name: targetSys.name,
                source: targetSys.published_version > 0 ? 'published' : 'draft',
                published_version: targetSys.published_version,
                missing: false,
                services: [],
              },
              has_missing: false,
            },
          },
        },
        ['external_layer', 'datacenter'],
      );
      setSelectedNodeId(nid);
      setDirty(true);
    }
  };

  const rawEdges = useMemo(
    () => (viewMode === 'diff' && activeDiff ? (activeDiff.target_graph.edges || []) : view.graph.edges).map(resolveLayoutEdge),
    [view.graph.edges, viewMode, activeDiff],
  );

  const flowMeta = useMemo(() => {
    const distinctOrders = Array.from(
      new Set(
        rawEdges
          .map((e) => Number(e.data?.order))
          .filter((v) => Number.isFinite(v) && v >= 1)
          .map((v) => Math.floor(v)),
      ),
    ).sort((a, b) => a - b);
    return {
      rankMap: new Map(distinctOrders.map((v, idx) => [v, idx])),
      stages: distinctOrders.length,
    };
  }, [rawEdges]);

  const [flowStep, setFlowStep] = useState(0);
  useEffect(() => {
    setFlowStep(0);
    if (flowMode !== 'flowing' || flowMeta.stages <= 0) return;
    const timer = window.setInterval(() => {
      setFlowStep((prev) => prev + 1);
    }, 1350);
    return () => window.clearInterval(timer);
  }, [flowMode, flowMeta.stages]);

  const activeStage = flowMode === 'flowing' && flowMeta.stages > 0 ? flowStep % flowMeta.stages : -1;

  // Use projected endpoints for calls and original IDs for configured associations.
  // A folded layer can represent several physical endpoints.
  const serviceFocusHighlight = useMemo(() => {
    const activeNodeId = hoveredNodeId || selectedNodeId;
    if (viewMode === 'diff' || view.trace || !activeNodeId) return null;
    const nodeById = view.byId;
    const node = nodeById.get(activeNodeId);
    if (!node) return null;

    const adjacentIds = new Set<string>();
    let directCount = 0;
    for (const edge of rawEdges) {
      if (edge.source !== node.id && edge.target !== node.id) continue;
      directCount++;
      if (edge.source === node.id) adjacentIds.add(edge.target);
      if (edge.target === node.id) adjacentIds.add(edge.source);
    }
    adjacentIds.delete(node.id);
    const extIds = new Set<string>();
    const mwIds = new Set<string>();
    const svcIds = new Set([...adjacentIds].filter(id => nodeById.get(id)?.type === 'service'));
    const external = node.type === 'external' || node.type === 'external_layer';
    const resource = node.type === 'middleware' || node.type === 'storage' || node.type === 'middleware_layer';
    if (node.type === 'service') {
      for (const id of node.data.linked_external_node_ids ?? []) {
        const target = nodeById.get(id);
        if (target?.type === 'external' || target?.type === 'external_layer') extIds.add(id);
      }
      for (const id of node.data.linked_middleware_node_ids ?? []) {
        const target = nodeById.get(id);
        if (target?.type === 'middleware' || target?.type === 'storage' || target?.type === 'middleware_layer') mwIds.add(id);
      }
      for (const n of nodes) {
        if (!n.parentId) continue;
        if (extIds.has(n.parentId)) extIds.add(n.id);
        if (mwIds.has(n.parentId)) mwIds.add(n.id);
      }
    } else if (external || resource) {
      const targets = new Set([node.id]);
      if (node.parentId) targets.add(node.parentId);
      if (view.collapsed.has(node.id)) {
        for (const n of nodes) if (n.parentId === node.id) targets.add(n.id);
      }
      for (const n of nodes) {
        if (n.type !== 'service') continue;
        const linked: string[] = (external ? n.data.linked_external_node_ids : n.data.linked_middleware_node_ids) ?? [];
        if (linked.some(id => targets.has(id))) svcIds.add(n.id);
      }
    }
    if (!directCount && !extIds.size && !mwIds.size && !svcIds.size) return null;

    const keepParentLayerIds = new Set<string>();
    for (const id of [node.id, ...extIds, ...mwIds, ...svcIds, ...adjacentIds]) {
      let p = nodeById.get(id)?.parentId;
      while (p && !keepParentLayerIds.has(p)) {
        keepParentLayerIds.add(p);
        if (view.collapsed.has(p)) {
          if (nodeById.get(p)?.type === 'external_layer') extIds.add(p);
          else mwIds.add(p);
        }
        p = nodeById.get(p)?.parentId;
      }
    }
    return {
      anchorId: node.id,
      anchorName: String(node.data.resolved?.external?.peer_system_name || node.data.resolved?.middleware?.name || node.data.label || node.id),
      extIds, mwIds, svcIds, adjacentIds, keepParentLayerIds, directCount,
      directExtCount: ((node.data.linked_external_node_ids ?? []) as string[]).filter(id => extIds.has(id)).length,
      directMwCount: ((node.data.linked_middleware_node_ids ?? []) as string[]).filter(id => mwIds.has(id)).length,
      directSvcCount: svcIds.size,
    };
  }, [nodes, rawEdges, hoveredNodeId, selectedNodeId, viewMode, view.trace, view.byId, view.collapsed]);

  const displayNodes = useMemo(() => {
    const normalizeOrder = (list: ArchGraphNode[]) => {
      const childCounts = new Map<string, number>();
      for (const n of list) {
        if (n.parentId) childCounts.set(n.parentId, (childCounts.get(n.parentId) || 0) + 1);
      }
      const enriched = list.map((n) => ({
        ...n,
        zIndex:
          n.type === 'datacenter'
            ? -2
            : isArchLayerType(n.type)
              ? (n.parentId ? 1 : -1)
              : n.parentId
                ? 10
                : n.zIndex,
        data: {
          ...n.data,
          ...(isArchContainerType(n.type) && !n.data._collapsed ? { _childCount: childCounts.get(n.id) || 0 } : {}),
        },
      }));
      return [
        ...enriched.filter((n) => n.type === 'datacenter'),
        ...enriched.filter((n) => isArchLayerType(n.type)),
        ...enriched.filter((n) => !isArchContainerType(n.type)),
      ];
    };

    if (viewMode === 'diff' && activeDiff) {
      const addedIds = new Set(activeDiff.diff.added_nodes.map((n) => n.id));
      const modIds = new Set(activeDiff.diff.modified_nodes.map((n) => n.id));
      const remNodes = activeDiff.diff.removed_nodes.map((r) => {
        const orig = activeDiff.base_graph.nodes.find((n) => n.id === r.id);
        return orig ? { ...orig, data: { ...orig.data, _diffStatus: 'removed' } } : null;
      }).filter(Boolean) as ArchGraphNode[];
      const targetNodes = (activeDiff.target_graph.nodes || []).map((n) => ({
        ...n,
        data: { ...n.data, _diffStatus: addedIds.has(n.id) ? 'added' : modIds.has(n.id) ? 'modified' : undefined },
      }));
      return normalizeOrder([...targetNodes, ...remNodes]);
    }
    return normalizeOrder(
      view.graph.nodes.map((n) => {
        let highlightRelation: 'external' | 'middleware' | 'service' | undefined;
        let dimmed = false;
        if (serviceFocusHighlight) {
          if (serviceFocusHighlight.extIds.has(n.id)) highlightRelation = 'external';
          else if (serviceFocusHighlight.mwIds.has(n.id)) highlightRelation = 'middleware';
          else if (serviceFocusHighlight.svcIds.has(n.id)) highlightRelation = 'service';
          else if (n.id !== serviceFocusHighlight.anchorId && !serviceFocusHighlight.adjacentIds.has(n.id) &&
            !serviceFocusHighlight.keepParentLayerIds.has(n.id)) {
            dimmed = true;
          }
        }
        return {
          ...n,
          selected: view.active ? n.id === view.anchor?.id : n.selected,
          style: n.id === view.anchor?.id ? {
            ...n.style, borderRadius: 12, outline: '3px solid var(--brand-blue)', outlineOffset: 3,
          } : n.style,
          data: {
            ...n.data,
            _canEdit: canEdit,
            _trace: Boolean(view.trace),
            _onToggleLayer: !view.trace && isArchLayerType(n.type) ? toggleLayer : undefined,
            _onBindHost: handleBindHost,
            _onUnbindHost: handleUnbindHost,
            _onNavigateSystem: view.active ? undefined : handleNavigateLinkedSystem,
            _highlightRelation: highlightRelation,
            _dimmed: dimmed,
          },
        };
      }),
    );
  }, [view.graph.nodes, view.active, view.anchor, view.trace, toggleLayer, viewMode, activeDiff, canEdit, handleBindHost, handleUnbindHost, handleNavigateLinkedSystem, serviceFocusHighlight]);

  const displayNodeById = useMemo(
    () => new Map<string, ArchGraphNode>(displayNodes.map((n) => [n.id, n])),
    [displayNodes],
  );

  function alignedNode(node: ArchNode) {
    const position = dragAlignment.current?.positions.get(node.id);
    return position ? { ...node, position } : node;
  }

  const handleUpdateBendOffset = useCallback((edgeId: string, nextOffset: number) => {
    setEdges((prev) =>
      prev.map((e) => {
        if (e.id !== edgeId) return e;
        const cleanVal = Math.abs(nextOffset) < 2 ? undefined : Math.round(nextOffset);
        return {
          ...e,
          layoutRoute: e.layoutRoute && { ...e.layoutRoute, resetBend: false },
          data: { ...e.data, bendOffset: cleanVal },
        };
      }),
    );
    setDirty(true);
  }, []);

  // Keep every edge in the graph. Hover affects emphasis only, never the
  // routes, bundle membership, or saved topology.
  const routingNodes = viewMode === 'diff' ? displayNodes : view.graph.nodes;
  const edgePaths = useMemo(
    () => routeGraphEdges(rawEdges, resolveNodeBoxMap(routingNodes), routingMode, view.expanded),
    [routingNodes, rawEdges, routingMode, view.expanded],
  );

  const displayEdges = useMemo(() => {
    const rendered = rawEdges.map((e) => {
      const linkScope = resolveEdgeLinkScope(e, displayNodeById);
      const isRelatedEdge = e.source === serviceFocusHighlight?.anchorId || e.target === serviceFocusHighlight?.anchorId;
      const highlightState: 'highlighted' | 'dimmed' | undefined = serviceFocusHighlight
        ? (isRelatedEdge ? 'highlighted' : 'dimmed')
        : undefined;
      const sharedRuntimeData = {
        _highlightState: highlightState,
        _routingMode: routingMode,
        _route: edgePaths.get(e.id),
        _onExpandBundle: viewMode === 'diff' ? undefined : view.expandBundle,
        _bundleExpanded: view.expanded.has(e.id),
        _canEdit: canEdit && !view.collapsed.has(e.source) && !view.collapsed.has(e.target),
        _onUpdateBendOffset: handleUpdateBendOffset,
      };
      const rawOrder = Number(e.data?.order);
      if (Number.isFinite(rawOrder) && rawOrder >= 1) {
        const ord = Math.floor(rawOrder);
        if (flowMode === 'flowing') {
          const rank = flowMeta.rankMap.get(ord) ?? 0;
          const flowPhase: 'active' | 'passed' | 'waiting' =
            rank === activeStage ? 'active' : rank < activeStage ? 'passed' : 'waiting';
          return applyEdgeMarkers(
            {
              ...e,
              data: {
                ...e.data,
                ...sharedRuntimeData,
                order: ord,
                _flowPhase: flowPhase,
                _flowCycle: flowStep,
              },
            },
            { linkScope },
          );
        }
        return applyEdgeMarkers(
          {
            ...e,
            data: {
              ...e.data,
              ...sharedRuntimeData,
              order: ord,
              _flowPhase: undefined,
              _flowCycle: undefined,
            },
          },
          { linkScope },
        );
      }
      return applyEdgeMarkers(
        {
          ...e,
          data: {
            ...e.data,
            ...sharedRuntimeData,
            _flowPhase: undefined,
            _flowCycle: undefined,
          },
        },
        { linkScope },
      );
    });
    // Draw the highlighted branch last so other branches cannot obscure its shared trunk.
    return serviceFocusHighlight ? rendered.sort((a, b) =>
      Number(a.data?._highlightState === 'highlighted') - Number(b.data?._highlightState === 'highlighted')) : rendered;
  }, [rawEdges, displayNodeById, edgePaths, routingMode, flowMode, canEdit, handleUpdateBendOffset, serviceFocusHighlight, flowMeta.rankMap, activeStage, flowStep, viewMode, view.expandBundle, view.expanded, view.collapsed]);

  const handleExportPdf = async () => {
    if (!sys || exportingPdf) return;
    setExportingPdf(true);
    try {
      const pngDataUrl = await renderArchPngDataUrl(displayNodes, displayEdges, sys.name, routingMode, view.trace?.associations).catch(() => '');
      const compactNodes = (viewMode === 'diff' ? displayNodes : nodes).map((n) => {
        const nd = (n.data || {}) as Record<string, any>;
        return {
          id: n.id,
          type: n.type,
          data: {
            label: nd.label,
            description: nd.description,
            bound_host_ids: nd.bound_host_ids,
            host_id: nd.host_id,
            services: nd.services,
            resolved: nd.resolved,
          },
        };
      });
      const blob = await apiFetchBlob(`/api/v2/architecture/systems/${sys.id}/export-pdf`, {
        method: 'POST',
        body: JSON.stringify({
          view_mode: viewMode === 'published' ? 'published' : 'draft',
          version_no: viewMode === 'published' ? (canvasData?.latest_version?.version_no || sys.published_version || null) : null,
          topology_png_base64: pngDataUrl || null,
          canvas_nodes: compactNodes,
        }),
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${sys.code}-architecture-report.pdf`;
      a.click();
      URL.revokeObjectURL(url);
      toast.success('已导出架构部署 PDF 报告');
    } catch (e) {
      toast.error((e as Error).message || '导出 PDF 失败');
    } finally {
      setExportingPdf(false);
    }
  };

  const selectedNode = useMemo(() => nodes.find((n) => n.id === selectedNodeId) || null, [nodes, selectedNodeId]);
  const selectedEdge = useMemo(() => edges.find((e) => e.id === selectedEdgeId) || null, [edges, selectedEdgeId]);

  if (isLoading || !sys) {
    return <div className="flex h-full items-center justify-center text-xs text-[var(--text-subtle)]">正在加载架构工作台…</div>;
  }

  return (
    <div className="flex h-full flex-col overflow-hidden bg-transparent">
      {/* Top Toolbar */}
      <header
        className="lg-chrome lg-lens-refract relative z-30 mx-3 mt-2.5 mb-2 flex flex-wrap items-center justify-between gap-2 rounded-2xl px-4 py-2"
      >
        <div className="flex items-center gap-2.5">
          <Button variant="ghost" size="icon" onClick={() => requestLeave(() => navigate('/architecture'))} title="返回系统总览">
            <ArrowLeft className="h-4 w-4" />
          </Button>
          <div>
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold text-[var(--text)]">{sys.name}</span>
              <Badge tone="neutral">{sys.code}</Badge>
              <Badge tone={sys.published_version > 0 ? 'success' : 'neutral'}>
                {sys.published_version > 0 ? `线上 v${sys.published_version}` : '未发布'}
              </Badge>
              {draftEditable && <ArchPresenceBadge peers={presence.peers} status={presence.status} username={user?.username} />}
              {(dirty || sys.has_unpublished_changes) && <Badge tone="warning">草稿未发布</Badge>}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <SlidingSegmented
            value={viewMode === 'published' ? 'published' : 'draft'}
            onChange={(next) => {
              if (next === 'published' && presence.peers.length) triggerAutoSave();
              setActiveDiff(null);
              setViewMode(next);
            }}
            options={[
              { id: 'draft', label: '工作草稿' },
              { id: 'published', label: '已发布视图', disabled: !canvasData?.published_graph },
            ]}
          />

          {canEdit && (
            <>
              <Button variant="outline" size="sm" onClick={() => setImportOpen(true)}><Upload className="h-3.5 w-3.5" />导入台账</Button>
              <Button variant="outline" size="sm" disabled={blocked} onClick={() => saveDraftMut.mutate({})}>
                <Save className="h-3.5 w-3.5" />保存草稿
              </Button>
              {sys.has_unpublished_changes && (
                <Button variant="ghost" size="sm" disabled={blocked} onClick={() => setConfirmDiscard(true)}>
                  <RotateCcw className="h-3.5 w-3.5" />还原草稿
                </Button>
              )}
              <Button size="sm" disabled={blocked} onClick={() => setPublishRevision(draftRevision)}><Send className="h-3.5 w-3.5" />发布版本</Button>
            </>
          )}
          <div ref={exportMenuRef} className="relative">
            <Button
              variant="outline"
              size="sm"
              aria-haspopup="menu"
              aria-expanded={exportMenuOpen}
              onClick={() => setExportMenuOpen((v) => !v)}
            >
              <Download className="h-3.5 w-3.5" />
              {exportingPdf ? '导出中…' : '导出'}
              <ChevronDown className="h-3.5 w-3.5 opacity-70" />
            </Button>
            {exportMenuOpen && (
              <div
                role="menu"
                className="lg-overlay lg-lens-refract lg-spring-pop absolute right-0 top-full z-40 mt-1.5 w-40 rounded-2xl p-1.5"
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setExportMenuOpen(false);
                    exportArchPng(displayNodes, displayEdges, sys.name, `${sys.code}-arch.png`, routingMode, view.trace?.associations);
                  }}
                  className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-[var(--text)] transition hover:bg-[var(--accent-soft)]/60"
                >
                  <ImageIcon className="h-3.5 w-3.5 text-[var(--brand-blue)]" />
                  导出 PNG
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setExportMenuOpen(false);
                    downloadTextFile(buildArchSvgString(displayNodes, displayEdges, sys.name, routingMode, view.trace?.associations), `${sys.code}-arch.svg`, 'image/svg+xml');
                  }}
                  className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-[var(--text)] transition hover:bg-[var(--accent-soft)]/60"
                >
                  <FileCode2 className="h-3.5 w-3.5 text-[var(--brand-teal)]" />
                  导出 SVG
                </button>
                <button
                  type="button"
                  role="menuitem"
                  disabled={exportingPdf}
                  onClick={() => {
                    setExportMenuOpen(false);
                    handleExportPdf();
                  }}
                  className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-[var(--text)] transition hover:bg-[var(--accent-soft)]/60 disabled:opacity-50"
                >
                  <FileText className="h-3.5 w-3.5 text-amber-600" />
                  {exportingPdf ? '正在生成 PDF…' : '导出 PDF'}
                </button>
              </div>
            )}
          </div>
          <Button
            variant={versionOpen ? 'secondary' : 'outline'}
            size="sm"
            onClick={() => { setVersionOpen((v) => !v); setSelectedNodeId(null); setSelectedEdgeId(null); }}
          >
            <History className="h-3.5 w-3.5" />版本与 Diff
          </Button>
        </div>
      </header>

      {draftEditable && !!conflicts?.length && (
        <div role="alert" className="mx-3 mb-2 flex flex-wrap items-center gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs">
          <div className="min-w-0 flex-1">
            <div className="font-medium">协同编辑冲突 · 已暂停同步</div>
            <ul className="mt-1 max-h-24 overflow-auto break-words text-[var(--text-muted)]">
              {conflicts.map(item => <li key={item}>{item}</li>)}
            </ul>
            <div className="mt-1 text-[var(--text-subtle)]">选择只影响冲突项，其他修改会自动合并。</div>
          </div>
          <Button size="sm" variant="outline" onClick={() => resolve('remote')}>采用对方修改</Button>
          <Button size="sm" onClick={() => resolve('local')}>保留我的修改</Button>
        </div>
      )}
      {draftEditable && dirty && syncError && !conflicts?.length && (
        <div role="alert" className="mx-3 mb-2 flex items-center gap-3 rounded-xl bg-amber-500/10 px-3 py-2 text-xs">
          <span className="flex-1">草稿未同步，本地修改仍保留。{syncError}</span>
          <Button variant="outline" size="sm" disabled={blocked} onClick={() => saveDraftMut.mutate({})}>重试保存</Button>
        </div>
      )}

      {isTempReadonly && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--brand-blue)]/25 bg-[var(--brand-blue-soft)]/50 px-4 py-2 text-xs">
          <div className="flex min-w-0 items-center gap-2">
            <Badge tone="accent">临时关联跳转 · 只读浏览</Badge>
            <span className="truncate text-[var(--text-muted)]">
              当前处于外部关联系统临时查看视图，不可修改任意节点或连线；悬停节点仍可查看明细。
            </span>
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              if (window.history.length > 1) navigate(-1);
              else navigate('/architecture');
            }}
          >
            <ArrowLeft className="h-3.5 w-3.5" />返回原拓扑
          </Button>
        </div>
      )}

      {!isTempReadonly && activeReleaseBrief && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-500/25 bg-amber-500/10 px-4 py-2 text-xs">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Sparkles className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-300" />
            <Badge tone={activeReleaseBrief.status === 'in_update' ? 'accent' : 'warning'}>
              {activeReleaseBrief.status === 'in_update' ? '发版拓扑更新中' : '本周发版待确认'}
            </Badge>
            <Badge tone={(RELEASE_IMPACT_META[activeReleaseBrief.llm_impact_level] || RELEASE_IMPACT_META.unknown).tone}>
              {(RELEASE_IMPACT_META[activeReleaseBrief.llm_impact_level] || RELEASE_IMPACT_META.unknown).shortLabel}
            </Badge>
            <span className="truncate font-medium text-[var(--text)]">
              {activeReleaseBrief.week_key} · 发版 {activeReleaseBrief.release_date || '-'} · {activeReleaseBrief.llm_summary}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button variant="outline" size="sm" onClick={() => setReleaseModalOpen(true)}>
              查看发版变更
            </Button>
            {canEdit && (
              <Button
                size="sm"
                disabled={blocked}
                onClick={() => {
                  setPubForm((prev) => ({ ...prev, release_batch: prev.release_batch || activeReleaseBrief.week_key }));
                  setPublishRevision(draftRevision);
                }}
              >
                发布版本并核销
              </Button>
            )}
          </div>
        </div>
      )}

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Left Palette & Consumable Resource Pool */}
        {!isTempReadonly && !view.active && (
        <aside
          className="lg-chrome lg-lens-refract ml-3 mb-3 flex w-72 shrink-0 flex-col rounded-2xl"
        >
          <div className="border-b border-[var(--border)] p-3">
            <div className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-[var(--text-subtle)]">拓扑结构组件</div>
            <div className="grid grid-cols-2 gap-1.5">
              <Button variant="outline" size="sm" disabled={!canEdit} onClick={() => addLogicalNode('external_source')}>
                <Smartphone className="h-3.5 w-3.5 text-sky-600" />外部来源
              </Button>
              <Button variant="outline" size="sm" disabled={!canEdit} onClick={() => addLogicalNode('domain')}>
                <Globe className="h-3.5 w-3.5 text-[var(--brand-blue)]" />域名入口
              </Button>
              <Button variant="outline" size="sm" disabled={!canEdit} onClick={() => addLogicalNode('service')}>
                <Cpu className="h-3.5 w-3.5 text-[var(--accent)]" />应用服务
              </Button>
              <Button variant="outline" size="sm" disabled={!canEdit} onClick={() => addLogicalNode('datacenter')}>
                <Building2 className="h-3.5 w-3.5 text-violet-600" />数据中心
              </Button>
              <Button variant="outline" size="sm" disabled={!canEdit} onClick={() => addLogicalNode('middleware_layer')}>
                <Layers className="h-3.5 w-3.5 text-[var(--brand-blue)]" />中间件层
              </Button>
              <Button variant="outline" size="sm" disabled={!canEdit} onClick={() => addLogicalNode('external_layer')}>
                <Layers className="h-3.5 w-3.5 text-amber-600" />外部系统层
              </Button>
              <Button variant="outline" size="sm" disabled={!canEdit} onClick={() => addLogicalNode('external')}>
                <Link2 className="h-3.5 w-3.5 text-slate-600" />外部系统
              </Button>
            </div>
          </div>

          <div className="flex items-center justify-between border-b border-[var(--border)] px-3 py-2">
            <span className="text-[11px] font-semibold text-[var(--text)]">可用资源池</span>
          </div>

          <div className="space-y-2 border-b border-[var(--border)] p-2.5">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-[var(--text-subtle)]" />
              <Input value={poolSearch} onChange={(e) => setPoolSearch(e.target.value)} placeholder="筛选虚机 / 容器 / 中间件 / 外部…" className="h-8 pl-8 text-xs" />
            </div>
            <div className="lg-well grid grid-cols-3 gap-0.5 rounded-lg p-0.5 text-[10.5px]">
              {[
                { id: 'hosts', label: `虚机(${availableHosts.length})` },
                { id: 'containers', label: `容器(${availableContainers.length})` },
                { id: 'middlewares', label: `中间件(${availableMws.length})` },
                { id: 'storages', label: `存储(${availableStorages.length})` },
                { id: 'externals', label: `外部(${availableExternals.length + availableLinkedSystems.length})` },
              ].map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setPoolKind(t.id as any)}
                  className={`lg-press rounded-md py-1 font-medium transition ${poolKind === t.id ? 'lg-card-dense text-[var(--accent)] shadow-xs' : 'text-[var(--text-muted)]'}`}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </div>

          <div className="flex-1 space-y-1.5 overflow-y-auto p-2.5">
            {poolKind === 'hosts' && availableHosts.map((h) => (
              <div
                key={h.id}
                draggable={canEdit}
                onDragStart={(e) => e.dataTransfer.setData('application/x-arch-host', h.id)}
                className="lg-card-dense lg-press cursor-grab rounded-lg p-2 text-xs transition hover:border-[var(--accent)] active:cursor-grabbing"
              >
                <div className="flex items-center justify-between gap-1">
                  <span className="flex items-center gap-1.5 font-medium text-[var(--text)]">
                    <Server className="h-3.5 w-3.5 text-[var(--brand-blue)]" />
                    <span className="truncate">{h.host_name}</span>
                  </span>
                  <div className="flex shrink-0 items-center gap-1">
                    {h.allocation_mode === 'shared' && <Badge tone="success">共用</Badge>}
                    <span className="text-[10px] text-[var(--text-subtle)]">{h.setmeal}</span>
                  </div>
                </div>
                <div className="mt-1 font-mono text-[11px] text-[var(--text-muted)]">{h.service_ip || h.manage_ip}</div>
              </div>
            ))}
            {poolKind === 'containers' && availableContainers.map((h) => (
              <div
                key={h.id}
                draggable={canEdit}
                onDragStart={(e) => e.dataTransfer.setData('application/x-arch-host', h.id)}
                className="lg-card-dense lg-press cursor-grab rounded-lg p-2 text-xs transition hover:border-[var(--brand-teal)] active:cursor-grabbing"
              >
                <div className="flex items-center justify-between gap-1">
                  <span className="flex min-w-0 items-center gap-1.5 font-medium text-[var(--text)]">
                    <Box className="h-3.5 w-3.5 shrink-0 text-[var(--brand-teal)]" />
                    <span className="truncate">{h.host_name}</span>
                  </span>
                  <div className="flex shrink-0 items-center gap-1">
                    {h.allocation_mode === 'shared' && <Badge tone="success">共用</Badge>}
                  </div>
                </div>
                <div className="mt-1 flex items-center justify-between gap-1 font-mono text-[11px] text-[var(--text-muted)]">
                  <span className="truncate">{h.service_ip || '-'}</span>
                  {(h.cluster || h.area_name) && (
                    <span className="truncate text-[10px] text-[var(--text-subtle)]">{[h.area_name, h.cluster].filter(Boolean).join(' · ')}</span>
                  )}
                </div>
              </div>
            ))}
            {poolKind === 'middlewares' && availableMws.map((m) => (
              <div
                key={m.id}
                draggable={canEdit}
                onDragStart={(e) => e.dataTransfer.setData('application/x-arch-mw', m.id)}
                className="lg-card-dense lg-press cursor-grab rounded-lg p-2 text-xs transition hover:border-[var(--accent)] active:cursor-grabbing"
              >
                <div className="flex items-center justify-between gap-1">
                  <span className="flex items-center gap-1.5 font-medium text-[var(--text)]">
                    <Database className="h-3.5 w-3.5 text-[var(--brand-teal)]" />
                    <span className="truncate">{m.name}</span>
                  </span>
                  <Badge tone={m.allocation_mode === 'shared' ? 'success' : 'neutral'}>{m.mw_type}</Badge>
                </div>
                <div className="mt-1 truncate text-[11px] text-[var(--text-muted)]">{m.display_name || m.architecture}</div>
              </div>
            ))}
            {poolKind === 'storages' && availableStorages.map((s) => (
              <div
                key={s.id}
                draggable={canEdit}
                onDragStart={(e) => e.dataTransfer.setData('application/x-arch-stg', s.id)}
                className="lg-card-dense lg-press cursor-grab rounded-lg p-2 text-xs transition hover:border-[var(--accent)] active:cursor-grabbing"
              >
                <div className="flex items-center gap-1.5 font-medium text-[var(--text)]">
                  <HardDrive className="h-3.5 w-3.5 text-amber-600" />
                  <span className="truncate">{s.nfs_size || 'NFS'}</span>
                </div>
                <div className="mt-1 truncate font-mono text-[10px] text-[var(--text-muted)]">{s.nfs_direct_name}</div>
              </div>
            ))}
            {poolKind === 'externals' && (
              <>
                {availableLinkedSystems.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="px-0.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--brand-blue)]">
                      平台已录入系统 ({availableLinkedSystems.length})
                    </div>
                    {availableLinkedSystems.map((lsys) => (
                      <div
                        key={lsys.id}
                        draggable={canEdit}
                        onDragStart={(e) => e.dataTransfer.setData('application/x-arch-linked-system', lsys.id)}
                        className="lg-card-dense lg-press cursor-grab rounded-lg border-[var(--brand-blue)]/35 bg-[var(--brand-blue-soft)]/30 p-2 text-xs transition hover:border-[var(--brand-blue)] active:cursor-grabbing"
                      >
                        <div className="flex items-center justify-between gap-1.5">
                          <span className="flex min-w-0 items-center gap-1.5 font-medium text-[var(--text)]">
                            <Link2 className="h-3.5 w-3.5 shrink-0 text-[var(--brand-blue)]" />
                            <span className="truncate">{lsys.name}</span>
                          </span>
                          <span className="shrink-0 font-mono text-[10px] text-[var(--text-subtle)]">{lsys.code}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
                {availableExternals.length > 0 && (
                  <div className="space-y-1.5">
                    {availableLinkedSystems.length > 0 && (
                      <div className="pt-1 px-0.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--text-subtle)]">
                        台账外部系统 ({availableExternals.length})
                      </div>
                    )}
                    {availableExternals.map((ext) => (
                      <div
                        key={ext.id}
                        draggable={canEdit}
                        onDragStart={(e) => e.dataTransfer.setData('application/x-arch-ext', ext.id)}
                        className="lg-card-dense lg-press cursor-grab rounded-lg p-2 text-xs transition hover:border-[var(--accent)] active:cursor-grabbing"
                      >
                        <div className="flex items-center justify-between gap-1.5">
                          <span className="flex min-w-0 items-center gap-1.5 font-medium text-[var(--text)]">
                            <Link2 className="h-3.5 w-3.5 shrink-0 text-slate-600" />
                            <span className="truncate">{ext.peer_system_name}</span>
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
        </aside>
        )}

        {/* Center Canvas */}
        <div
          ref={wrapperRef}
          onFocusCapture={event => {
            const target = event.target;
            if (!view.trace && target.matches('.react-flow__node:focus-visible')) {
              setHoveredNodeId(target.dataset.id ?? null);
            }
          }}
          onBlurCapture={event => {
            const id = event.target.dataset.id;
            if (id) setHoveredNodeId(current => current === id ? null : current);
          }}
          onPointerMove={event => {
            altDown.current = event.altKey;
            if (canEdit && presence.peers.length && !dragging) {
              presence.move(rf.screenToFlowPosition({ x: event.clientX, y: event.clientY }));
            }
          }}
          onPointerLeave={() => {
            setHoveredNodeId(null);
            if (!dragging) presence.move(null);
          }}
          className="relative flex min-w-0 flex-1 flex-col"
          onDragOver={(e) => {
            if (!canEdit) return;
            if (
              e.dataTransfer.types.includes('application/x-arch-host') ||
              e.dataTransfer.types.includes('application/x-arch-mw') ||
              e.dataTransfer.types.includes('application/x-arch-stg') ||
              e.dataTransfer.types.includes('application/x-arch-ext') ||
              e.dataTransfer.types.includes('application/x-arch-linked-system')
            ) {
              e.preventDefault();
            }
          }}
          onDrop={onCanvasDrop}
        >
          <div className="pointer-events-none relative z-10 mx-3 my-2 flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 empty:hidden">
              {viewMode === 'diff' && activeDiff && (
                <div className="lg-overlay lg-lens-refract lg-prism flex items-center gap-2 rounded-xl px-3 py-1.5 text-xs">
                  <span className="font-medium">Diff 视图：v{activeDiff.from_version} → {activeDiff.to_version === 0 ? '草稿' : `v${activeDiff.to_version}`}</span>
                  <Badge tone="success">绿=新增</Badge>
                  <Badge tone="warning">黄=变更</Badge>
                  <Badge tone="danger">红=移除</Badge>
                </div>
              )}

              {serviceFocusHighlight && (
                <div
                  data-arch-focus-banner="true"
                  className="lg-overlay lg-lens-refract lg-prism !absolute left-0 top-full mt-2 flex max-w-full flex-wrap items-center gap-2 rounded-xl border-cyan-500/35 px-3 py-1.5 text-xs"
                >
                  <span className="font-semibold text-[var(--text)]">「{serviceFocusHighlight.anchorName}」关联聚焦</span>
                  {hoveredNodeId && serviceFocusHighlight.directCount > 0 && (
                    <span className="font-medium text-[var(--brand-blue)]">
                      直连 {serviceFocusHighlight.directCount} 条
                    </span>
                  )}
                  {serviceFocusHighlight.directExtCount > 0 && (
                    <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10.5px] font-semibold text-amber-700">
                      外部系统 {serviceFocusHighlight.directExtCount}
                    </span>
                  )}
                  {serviceFocusHighlight.directMwCount > 0 && (
                    <span className="rounded-full bg-cyan-500/15 px-2 py-0.5 text-[10.5px] font-semibold text-cyan-700">
                      中间件 {serviceFocusHighlight.directMwCount}
                    </span>
                  )}
                  {serviceFocusHighlight.directSvcCount > 0 && (
                    <span className="rounded-full bg-[var(--brand-blue-soft)] px-2 py-0.5 text-[10.5px] font-semibold text-[var(--brand-blue)]">
                      应用服务 {serviceFocusHighlight.directSvcCount}
                    </span>
                  )}
                </div>
              )}
            </div>

            <div className="pointer-events-auto ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">
              {draftEditable && (
                <ArchLayoutControls
                  key={systemId + ':' + sys.published_version}
                  nodes={nodes}
                  edges={edges}
                  routingMode={routingMode}
                  revision={draftRevision ?? sys.draft_revision}
                  disabled={blocked || publishMut.isPending || view.active}
                  onApply={(graph) => {
                    view.clearBundle();
                    setNodes(graph.nodes);
                    setEdges(graph.edges);
                    setDirty(!baseline || draftKey(graph) !== draftKey(baseline.draft_graph));
                  }}
                />
              )}
              {canEdit && (
                <button
                  type="button" aria-pressed={alignEnabled} disabled={dragging}
                  title="拖动时对齐同层节点的中心或边缘，按住 Alt 可临时取消吸附"
                  onClick={() => setAlignEnabled(enabled => !enabled)}
                  className={`lg-press inline-flex shrink-0 items-center gap-1.5 rounded-xl border px-3 py-1 text-[11px] font-semibold transition disabled:opacity-50 ${
                    alignEnabled ? 'border-transparent bg-[image:var(--brand-cta)] text-white shadow-sm' :
                      'border-[var(--border)] bg-[var(--surface)] text-[var(--text-muted)] hover:bg-[var(--brand-blue-soft)]'
                  }`}
                >
                  <Magnet aria-hidden className="h-3.5 w-3.5" />锚点对齐
                </button>
              )}
              <SlidingSegmented
                size="xs"
                value={routingMode}
                onChange={mode => { setRoutingMode(mode); view.clearBundle(); }}
                options={[
                  { id: 'orthogonal', label: '正交' },
                  { id: 'bezier', label: '曲线' },
                ]}
              />
              <SlidingSegmented
                size="xs"
                value={flowMode}
                onChange={setFlowMode}
                options={[
                  { id: 'static', label: '静止' },
                  { id: 'flowing', label: '流动' },
                ]}
              />
              {viewMode !== 'diff' && (
                <ArchViewControls view={view} disabled={dragging} onSwitch={() => {
                  clearSelection();
                  setVersionOpen(false);
                }} />
              )}
              <div className="lg-pill flex shrink-0 items-center gap-3 whitespace-nowrap rounded-xl px-3 py-1 text-[10.5px] text-[var(--text-muted)]">
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-0.5 w-4 rounded-full bg-[#d97706]" />
                  内部系统连接
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-0.5 w-4 rounded-full bg-[#00447c]" />
                  内部-外部连接
                </span>
              </div>
            </div>
          </div>

          {view.active && <ArchTraceControls view={view} />}
          {view.expanded.size > 0 && (
            <div className="mx-3 flex max-h-24 shrink-0 flex-wrap items-center justify-center gap-2 overflow-y-auto py-1 text-xs text-[var(--text-muted)]">
              <span>已展开 {view.expanded.size} 条连线</span>
              <button type="button" className="lg-press rounded-lg px-2 py-1 font-medium text-[var(--brand-blue)]" onClick={view.clearBundle}>收起明细</button>
              {rawEdges.filter(e => view.expanded.has(e.id)).map(e => (
                <button key={e.id} type="button" disabled={view.active}
                  className="lg-pill lg-press max-w-56 truncate rounded-lg px-2 py-1 text-[var(--brand-blue)]"
                  onClick={() => { clearSelection(); setSelectedEdgeId(e.id); setVersionOpen(false); }}>
                  {displayNodeById.get(e.source)?.data.label || e.source} → {displayNodeById.get(e.target)?.data.label || e.target}
                </button>
              ))}
            </div>
          )}
          <ReactFlow
            style={{ flex: '1 1 0%', minHeight: 0 }}
            className={view.active ? '[&_.react-flow__handle]:opacity-0 [&_.react-flow__node]:cursor-pointer' : undefined}
            onMove={(_event, { zoom }) => {
              wrapperRef.current?.style.setProperty('--arch-badge-scale', String(Math.max(1, Math.min(2, 0.8 / zoom))));
            }}
            nodes={displayNodes as any}
            edges={displayEdges as any}
            nodeTypes={ARCH_NODE_TYPES as any}
            edgeTypes={ARCH_EDGE_TYPES as any}
            fitView
            fitViewOptions={architectureFit}
            minZoom={0.05}
            nodesDraggable={canEdit}
            nodesConnectable={canEdit}
            edgesReconnectable={canEdit}
            reconnectRadius={8}
            deleteKeyCode={null}
            connectionMode={ConnectionMode.Loose}
            elementsSelectable={!view.active}
            onNodesChange={(changes: NodeChange[]) => {
              if (view.active) return view.measureTrace(changes);
              let allowed = changes.filter(c => {
                if (c.type === 'dimensions') return !view.collapsed.has(c.id);
                return canEdit || c.type === 'select';
              });
              if (allowed.length === 0) return;
              // React Flow sends the raw pointer position again on release, before
              // onNodeDragStop. Commit the same coordinates we showed while dragging.
              if (allowed.some(c => c.type === 'position' && c.dragging)) {
                dragAlignment.current = alignEnabled && !altDown.current
                  ? alignDrag(allowed, displayNodeById, rf.getZoom()) : undefined;
                setGuides(dragAlignment.current?.guides ?? []);
              }
              const alignment = dragAlignment.current;
              if (alignment) {
                allowed = allowed.map(c => {
                  const position = c.type === 'position' && c.dragging != null && alignment.positions.get(c.id);
                  return position ? { ...c, position } : c;
                });
              }
              const resizedIds = new Set(
                allowed
                  .filter((c) => c.type === 'dimensions' && (typeof (c as any).resizing === 'boolean' || Boolean((c as any).setAttributes)))
                  .map((c) => (c as any).id as string),
              );
              setNodes((prev) => {
                const next = applyNodeChanges(allowed, prev as any) as ArchNode[];
                if (resizedIds.size === 0) return next;
                return next.map((n) => {
                  if (!resizedIds.has(n.id)) return n;
                  const { w, h } = resolveArchNodeSize(n, { w: 400, h: 200 });
                  return { ...n, width: w, height: h, style: { ...n.style, width: w, height: h } };
                });
              });
              const isManualResize = allowed.some((c) => c.type === 'dimensions' && (c as any).resizing === false);
              if (canEdit && (isManualResize || allowed.some((c) => c.type !== 'select' && c.type !== 'dimensions'))) {
                setDirty(true);
              }
            }}
            onNodeDragStart={event => {
              altDown.current = event.altKey;
              setDragging(true);
            }}
            onNodeDrag={(event, dragged) => {
              if (!presence.peers.length) return;
              const position = resolveAbsolutePos(alignedNode(dragged as ArchNode), displayNodeById);
              const point = 'touches' in event ? event.touches[0] : event;
              if (point) presence.move(rf.screenToFlowPosition({ x: point.clientX, y: point.clientY }), { id: dragged.id, ...position });
            }}
            onNodeDragStop={(_e, raw) => {
              const dragged = alignedNode(raw as ArchNode);
              dragAlignment.current = undefined;
              setGuides([]);
              setDragging(false);
              presence.move(null);
              if (!canEdit || dragged.type === 'datacenter') return;
              const allowedContainers: ReadonlyArray<'datacenter' | 'middleware_layer' | 'external_layer'> =
                dragged.type === 'external'
                  ? ['external_layer', 'datacenter']
                  : dragged.type === 'middleware' || dragged.type === 'storage'
                    ? ['middleware_layer', 'datacenter']
                    : ['datacenter'];
              const byId = new Map(nodes.map((n) => [n.id, n]));
              const abs = resolveAbsolutePos(dragged, byId);
              const { w: dw, h: dh } = resolveArchNodeSize(dragged);
              const hit = findContainerAtPoint(view.graph.nodes, abs.x + dw / 2, abs.y + Math.min(dh / 2, 50), allowedContainers, dragged.id);
              if ((hit?.id || null) !== (dragged.parentId || null)) {
                if (hit && isArchLayerType(hit.type)) view.revealLayer(hit.id);
                const hitAbs = hit ? resolveAbsolutePos(hit, byId) : null;
                setNodes((prev) =>
                  attachChildToLayerList(
                    prev,
                    dragged.id,
                    hit?.id || null,
                    hit && hitAbs && !view.collapsed.has(hit.id)
                      ? {
                          x: Math.max(12, abs.x - hitAbs.x),
                          y: Math.max(hit.type === 'datacenter' ? 52 : 44, abs.y - hitAbs.y),
                        }
                      : undefined,
                  ),
                );
                setDirty(true);
              }
            }}
            onEdgesChange={(changes: EdgeChange[]) => {
              if (view.active) return;
              const allowed = canEdit ? changes : changes.filter((c) => c.type === 'select');
              if (allowed.length === 0) return;
              setEdges((prev) => applyEdgeChanges(allowed, prev as any) as any);
              if (canEdit && allowed.some((c) => c.type !== 'select')) setDirty(true);
            }}
            onReconnect={(oldEdge, newConnection) => {
              if (!canEdit || !newConnection.source || !newConnection.target) return;
              const stored = edges.find(e => e.id === oldEdge.id);
              if (!stored || oldEdge.source !== stored.source || oldEdge.target !== stored.target) {
                toast.info('请展开分组后再调整这条连线的端点');
                return;
              }
              // Start from the stored edge so display-only callbacks and computed ports cannot leak into the draft.
              setEdges(prev => prev.map(edge => edge.id !== oldEdge.id ? edge : {
                ...edge,
                ...newConnection,
                layoutRoute: undefined,
                data: { ...edge.data, bendOffset: undefined },
              }));
              setDirty(true);
            }}
            onConnect={(conn: Connection) => {
              if (!canEdit) return;
              const isCross = isAutoCrossCenterEdge({ source: conn.source, target: conn.target }, displayNodeById);
              const edge: ArchGraphEdge = {
                id: uid('edge'),
                source: conn.source,
                target: conn.target,
                sourceHandle: conn.sourceHandle,
                targetHandle: conn.targetHandle,
                label: '',
                data: isCross ? { direction: 'oneway', crossCenterKind: 'traffic' } : { direction: 'oneway' },
              };
              setEdges((prev) => addEdge(edge as any, prev as any) as any);
              setDirty(true);
            }}
            onNodeMouseEnter={(_e, node) => {
              if (!view.trace) setHoveredNodeId(node.id);
            }}
            onNodeMouseLeave={(_e, node) => {
              setHoveredNodeId((cur) => (cur === node.id ? null : cur));
            }}
            onNodeClick={(_e, node) => {
              if (view.active) {
                setHoveredNodeId(null);
                view.focus(node.id);
                return;
              }
              setSelectedNodeId(node.id);
              setSelectedEdgeId(null);
              setVersionOpen(false);
            }}
            onNodeDoubleClick={(e, node) => {
              if (view.active || node.type !== 'external') return;
              const lsid = String((node.data as Record<string, any>)?.linked_system_id || (node.data as Record<string, any>)?.resolved?.linked_system?.id || '').trim();
              const isMissing = Boolean((node.data as Record<string, any>)?.resolved?.linked_system?.missing);
              if (lsid && !isMissing) {
                handleNavigateLinkedSystem(lsid, undefined, e.metaKey || e.ctrlKey);
              }
            }}
            onEdgeClick={(_e, edge) => {
              if (view.active) return;
              const bundle = edgePaths.get(edge.id)?.bundle;
              if (bundle && viewMode !== 'diff') {
                clearSelection();
                view.expandBundle(bundle.ids);
                return;
              }
              setSelectedEdgeId(edge.id);
              setSelectedNodeId(null);
              setVersionOpen(false);
            }}
            onPaneClick={() => {
              if (view.active) {
                view.back();
                return;
              }
              setSelectedNodeId(null);
              setSelectedEdgeId(null);
              setHoveredNodeId(null);
              triggerAutoSave();
            }}
          >
            {canEdit && guides.length > 0 && <ArchAlignmentGuides guides={guides} />}
            {canEdit && presence.peers.length > 0 && (
              <ArchPresenceLayer peers={presence.peers} nodes={view.graph.nodes} edgePaths={edgePaths} />
            )}
            <Background gap={18} size={1} />
            <Controls fitViewOptions={view.trace ? traceFit : architectureFit} showInteractive={canEdit} />
            {!view.trace && <MiniMap
              zoomable
              pannable
              style={{ width: 184, height: 124 }}
              nodeBorderRadius={4}
              nodeStrokeColor="#ffffff"
              nodeStrokeWidth={1.5}
              maskColor="rgba(15, 28, 46, 0.14)"
              maskStrokeColor="#00447c"
              maskStrokeWidth={1.5}
              nodeColor={(n) => {
                if (n.type === 'domain') return '#2563eb';
                if (n.type === 'load_balancer') return '#0d9488';
                if (n.type === 'service') return '#00447c';
                if (n.type === 'host_container') return '#475569';
                if (n.type === 'middleware_layer') return 'rgba(0, 68, 124, 0.14)';
                if (n.type === 'external_layer') return 'rgba(217, 119, 6, 0.16)';
                if (n.type === 'storage') return '#d97706';
                if (n.type === 'external') return '#64748b';
                if (n.type === 'middleware') {
                  const cat = String((n.data as Record<string, any>)?.resolved?.middleware?.category || 'other');
                  return (MW_CATEGORY_STYLE[cat] || MW_CATEGORY_STYLE.other).color;
                }
                return '#94a3b8';
              }}
            />}
          </ReactFlow>
          <ArchTraceAssociations view={view} />
        </div>

        <ArchInspectorDrawer
          selectedNode={viewMode === 'diff' || view.active ? null : selectedNode}
          selectedEdge={viewMode === 'diff' || view.active ? null : selectedEdge}
          canEdit={canEdit}
          availableHosts={drawerAvailableHosts}
          allHosts={allSystemHosts}
          hostUsageMap={hostUsageMap}
          availableMiddlewares={drawerAvailableMiddlewares}
          allMiddlewares={allSystemMiddlewares}
          mwUsageMap={mwUsageMap}
          availableStorages={drawerAvailableStorages}
          allStorages={allSystemStorages}
          stgUsageMap={stgUsageMap}
          availableExternals={drawerAvailableExternals}
          allExternals={allSystemExternals}
          extUsageMap={extUsageMap}
          currentSystemId={systemId}
          allSystems={linkableSystems}
          onNavigateSystem={handleNavigateLinkedSystem}
          canvasNodes={nodes}
          onAssignNodeToLayer={handleAssignNodeToLayer}
          onSplitLayer={canEdit && !blocked ? handleSplitLayer : undefined}
          onAddLayerResources={handleAddLayerResources}
          onUpdateNodeData={(nid, patch) => {
            setNodes((prev) => prev.map((n) => (n.id === nid ? { ...n, data: { ...n.data, ...patch } } : n)));
            setDirty(true);
          }}
          onBindHost={handleBindHost}
          onBindHosts={handleBindHosts}
          onUnbindHost={handleUnbindHost}
          onDeleteNode={(nid) => deleteNodesByIds([nid])}
          onUpdateEdge={(eid, patch) => {
            setEdges((prev) => prev.map((e) => (e.id === eid ? { ...e, ...patch } : e)));
            setDirty(true);
          }}
          onDeleteEdge={(eid) => deleteEdgesByIds([eid])}
          onToggleHostMode={(hostId, targetMode) => toggleHostModeMut.mutate({ hostId, mode: targetMode })}
          onToggleMiddlewareMode={(mwId, targetMode) => toggleMwModeMut.mutate({ mwId, mode: targetMode })}
          onUpdateExternal={(extId, payload) => updateExternalMut.mutateAsync({ extId, payload })}
          onClose={() => {
            clearSelection();
            triggerAutoSave();
          }}
        />

        <ArchVersionDrawer
          open={versionOpen}
          systemId={systemId}
          draftRevision={draftRevision ?? sys.draft_revision}
          canEdit={Boolean(sys.can_edit) && !blocked && !dirty}
          activeDiff={activeDiff}
          onApplyDiff={(diff) => {
            setActiveDiff(diff);
            setViewMode(diff ? 'diff' : 'draft');
          }}
          onRollbackDone={() => {
            setViewMode('draft');
            setDirty(false);
          }}
          onClose={() => {
            setVersionOpen(false);
            if (viewMode === 'diff') {
              setActiveDiff(null);
              setViewMode('draft');
            }
          }}
        />
      </div>

      <Sheet
        open={publishOpen}
        onClose={() => setPublishRevision(undefined)}
        title="发布架构版本"
        footer={
          <>
            <Button variant="ghost" onClick={() => setPublishRevision(undefined)}>取消</Button>
            <Button disabled={!canEdit || blocked || publishRevision !== draftRevision || publishMut.isPending} onClick={() => publishMut.mutate()}>
              {publishMut.isPending ? '正在发布…' : '确认发布版本'}
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          {(publishRevision !== draftRevision || !!conflicts?.length) && (
            <p role="alert" className="text-xs text-amber-700">工作草稿已更新，请关闭窗口核对最新内容后再发布。</p>
          )}
          <Field label="变更摘要" required>
            <Textarea rows={3} value={pubForm.summary} onChange={(e) => setPubForm({ ...pubForm, summary: e.target.value })} placeholder="请输入本次变更摘要" />
          </Field>
          <Field label="发版周次 / 批次号（可选）">
            <Input value={pubForm.release_batch} onChange={(e) => setPubForm({ ...pubForm, release_batch: e.target.value })} placeholder="例如 2026-W48" />
          </Field>
        </div>
      </Sheet>

      <ArchImportDialog open={importOpen} onClose={() => setImportOpen(false)} systems={systems} defaultSystemId={systemId} />
      <ConfirmDialog
        open={confirmDiscard}
        title="还原草稿"
        targetLabel={sys.name}
        description="当前草稿将恢复至最近发布的版本，所有未发布的修改都将丢失。"
        confirmLabel="确认还原"
        loading={discardMut.isPending}
        loadingLabel="还原中…"
        onCancel={() => setConfirmDiscard(false)}
        onConfirm={() => discardMut.mutate(undefined, { onSuccess: () => setConfirmDiscard(false) })}
      />

      <Sheet
        open={Boolean(pendingJump)}
        onClose={() => setPendingJump(null)}
        title="当前画布有未保存的修改"
        footer={
          <>
            <Button variant="ghost" onClick={() => setPendingJump(null)}>取消</Button>
            <Button
              variant="outline"
              onClick={() => {
                if (!pendingJump) return;
                const relPath = buildTargetTopologyPath(pendingJump.targetSystemId, pendingJump.focusServiceId);
                setPendingJump(null);
                runBypassingBlocker(() => {
                  setDirty(false);
                  navigate(relPath);
                });
              }}
            >
              放弃修改并直接离开
            </Button>
            <Button
              onClick={() => {
                if (!pendingJump) return;
                const relPath = buildTargetTopologyPath(pendingJump.targetSystemId, pendingJump.focusServiceId);
                setPendingJump(null);
                window.open(withBasePath(relPath), '_blank', 'noopener,noreferrer');
              }}
            >
              <ExternalLink className="h-3.5 w-3.5" />新标签页打开（保留草稿）
            </Button>
          </>
        }
      >
        <p className="text-xs leading-relaxed text-[var(--text-muted)]">
          即将前往「<strong className="text-[var(--text)]">{pendingJump?.targetName}</strong>」的架构拓扑画布。当前画布尚有未保存的草稿修改，建议在新标签页打开目标拓扑以免丢失当前编辑内容。
        </p>
      </Sheet>
      <ArchReleaseConfirmModal
        open={releaseModalOpen}
        onClose={() => setReleaseModalOpen(false)}
        task={releaseDetail?.task || activeReleaseBrief}
        canConfirm={Boolean(releaseDetail ? releaseDetail.can_confirm : canEdit)}
        onConfirmed={() => {
          qc.invalidateQueries({ queryKey: ['arch-canvas', systemId] });
          if (activeReleaseBrief?.week_key) {
            setPubForm((prev) => ({ ...prev, release_batch: prev.release_batch || activeReleaseBrief.week_key }));
          }
        }}
      />
    </div>
  );
}

export function ArchitectureStudioPage() {
  const { systemId = '' } = useParams();
  return (
    <ReactFlowProvider key={systemId}>
      <StudioInner systemId={systemId} />
    </ReactFlowProvider>
  );
}
