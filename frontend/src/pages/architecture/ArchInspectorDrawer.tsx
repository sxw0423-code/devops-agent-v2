import { useEffect, useMemo, useState } from 'react';
import { ArrowUpRight, Check, ExternalLink, Pencil, Plus, Search, Trash2, X } from 'lucide-react';
import { apiFetch } from '@/api/client';
import type {
  ArchDatacenterRole,
  ArchExternalSourceKind,
  ArchExternalSystem,
  ArchGraphEdge,
  ArchGraphNode,
  ArchHost,
  ArchLinkableSystem,
  ArchLinkedSystemResolved,
  ArchMiddleware,
  ArchStorage,
  ArchSystem,
  ArchSystemServicesResponse,
} from '@/api/types';
import { handleSpecularPointerMove, SlidingSegmented } from '@/components/ui/LiquidGlass';
import { Badge, Button, Field, Input, NativeSelect, Textarea } from '@/components/ui/primitives';
import { ArchEdgeInspector } from './ArchEdgeInspector';
import {
  EMPTY_EXTERNAL_FORM,
  ExternalEndpointGrid,
  ExternalSystemFields,
  parseExternalForm,
  type ExternalFormState,
} from './ArchExternalFields';
import { DATACENTER_ROLE_STYLE, EXTERNAL_SOURCE_KIND_STYLE, formatExternalEndpoints, parseExternalList, uid } from './archMeta';

export interface ArchLayerResourcePick {
  kind: 'middleware' | 'storage' | 'external';
  resourceId: string;
}

export interface ArchExternalUpdatePayload {
  peer_system_name: string;
  direction: 'downstream' | 'upstream' | 'bidirectional';
  peer_ips: string[];
  peer_ports: string[];
}

function MemberChipList({
  items,
  labelOf,
  chipClass,
  removeTitle,
  onRemove,
}: {
  items: ArchGraphNode[];
  labelOf: (item: ArchGraphNode) => string;
  chipClass: string;
  removeTitle: string;
  onRemove?: (id: string) => void;
}) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {items.map((ch) => (
        <span
          key={ch.id}
          className={`inline-flex max-w-full items-center gap-1 rounded-md border px-2 py-1 text-[11px] ${chipClass}`}
        >
          <span className="truncate font-medium text-[var(--text)]">{labelOf(ch)}</span>
          {onRemove && (
            <button
              type="button"
              onClick={() => onRemove(ch.id)}
              title={removeTitle}
              className="shrink-0 rounded p-0.5 text-[var(--text-subtle)] transition hover:bg-[var(--surface)] hover:text-[var(--brand-red)]"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </span>
      ))}
    </div>
  );
}

function UngroupedNodePicker({
  title,
  items,
  labelOf,
  metaOf,
  onAssign,
}: {
  title: string;
  items: ArchGraphNode[];
  labelOf: (item: ArchGraphNode) => string;
  metaOf: (item: ArchGraphNode) => string;
  onAssign: (id: string) => void;
}) {
  return (
    <div className="space-y-1.5 border-t border-[var(--border)] pt-3">
      <div className="font-medium text-[var(--text)]">{title}</div>
      <div className="lg-well max-h-44 divide-y divide-[var(--border)] overflow-y-auto rounded-lg">
        {items.map((u) => (
          <button
            key={u.id}
            type="button"
            onClick={() => onAssign(u.id)}
            className="group flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left text-[11px] transition hover:bg-[var(--accent-soft)]/45"
          >
            <span className="truncate font-medium text-[var(--text)] group-hover:text-[var(--accent)]">
              {labelOf(u)}
            </span>
            <span className="flex shrink-0 items-center gap-1 text-[10px] text-[var(--text-subtle)]">
              <span>{metaOf(u)}</span>
              <Plus className="h-3 w-3 group-hover:text-[var(--accent)]" />
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}

interface ArchInspectorDrawerProps {
  selectedNode: ArchGraphNode | null;
  selectedEdge: ArchGraphEdge | null;
  canEdit: boolean;
  availableHosts: ArchHost[];
  allHosts?: ArchHost[];
  hostUsageMap?: Record<string, string[]>;
  availableMiddlewares?: ArchMiddleware[];
  allMiddlewares?: ArchMiddleware[];
  mwUsageMap?: Record<string, string[]>;
  availableStorages?: ArchStorage[];
  allStorages?: ArchStorage[];
  stgUsageMap?: Record<string, string[]>;
  availableExternals?: ArchExternalSystem[];
  allExternals?: ArchExternalSystem[];
  extUsageMap?: Record<string, string[]>;
  currentSystemId?: string;
  allSystems?: Array<ArchSystem | ArchLinkableSystem>;
  onNavigateSystem?: (targetSystemId: string, focusServiceId?: string, openInNewTab?: boolean) => void;
  canvasNodes?: ArchGraphNode[];
  onAssignNodeToLayer?: (childId: string, layerId: string | null) => void;
  onAddLayerResources?: (layerId: string, items: ArchLayerResourcePick[]) => void;
  onSplitLayer?: (layerId: string, childIds: string[]) => void;
  onUpdateNodeData: (nodeId: string, patch: Record<string, any>) => void;
  onBindHost: (serviceNodeId: string, hostId: string) => void;
  onBindHosts?: (serviceNodeId: string, hostIds: string[]) => void;
  onUnbindHost: (serviceNodeId: string, hostId: string) => void;
  onDeleteNode: (nodeId: string) => void;
  onUpdateEdge: (edgeId: string, patch: { label?: string; data?: Record<string, any> }) => void;
  onDeleteEdge: (edgeId: string) => void;
  onToggleHostMode?: (hostId: string, targetMode: 'exclusive' | 'shared') => void;
  onToggleMiddlewareMode: (mwId: string, targetMode: 'exclusive' | 'shared') => void;
  onUpdateExternal?: (extId: string, payload: ArchExternalUpdatePayload) => Promise<ArchExternalSystem | void>;
  onClose: () => void;
}

export function ArchInspectorDrawer({
  selectedNode,
  selectedEdge,
  canEdit,
  availableHosts,
  allHosts,
  hostUsageMap,
  availableMiddlewares,
  allMiddlewares,
  mwUsageMap,
  availableStorages,
  allStorages,
  stgUsageMap,
  availableExternals,
  allExternals,
  extUsageMap,
  currentSystemId,
  allSystems,
  onNavigateSystem,
  canvasNodes,
  onAssignNodeToLayer,
  onAddLayerResources,
  onSplitLayer,
  onUpdateNodeData,
  onBindHost,
  onBindHosts,
  onUnbindHost,
  onDeleteNode,
  onUpdateEdge,
  onDeleteEdge,
  onToggleHostMode,
  onToggleMiddlewareMode,
  onUpdateExternal,
  onClose,
}: ArchInspectorDrawerProps) {
  const [hostSearch, setHostSearch] = useState('');
  const [hostScope, setHostScope] = useState<'available' | 'all'>('available');
  const [hostResourceTab, setHostResourceTab] = useState<'vm' | 'container'>('vm');
  const [layerSearch, setLayerSearch] = useState('');
  const [layerScope, setLayerScope] = useState<'available' | 'all'>('available');
  const [splitIds, setSplitIds] = useState<string[] | null>(null);
  const [extSearch, setExtSearch] = useState('');
  const [mwSearch, setMwSearch] = useState('');
  const [newColocName, setNewColocName] = useState('');
  const [newColocPort, setNewColocPort] = useState('');
  const [extIpsText, setExtIpsText] = useState('');
  const [extPortsText, setExtPortsText] = useState('');
  const [linkedSvcSearch, setLinkedSvcSearch] = useState('');
  const [linkedSvcResp, setLinkedSvcResp] = useState<ArchSystemServicesResponse | null>(null);
  const [linkedSvcLoading, setLinkedSvcLoading] = useState(false);
  const [editingImportedExt, setEditingImportedExt] = useState(false);
  const [savingImportedExt, setSavingImportedExt] = useState(false);
  const [importedExtError, setImportedExtError] = useState('');
  const [importedExtForm, setImportedExtForm] = useState<ExternalFormState>(EMPTY_EXTERNAL_FORM);

  const selectedLinkedSystemId =
    selectedNode?.type === 'external'
      ? String(selectedNode.data?.linked_system_id || selectedNode.data?.resolved?.linked_system?.id || '').trim()
      : '';

  useEffect(() => {
    if (!selectedLinkedSystemId) {
      setLinkedSvcResp(null);
      setLinkedSvcLoading(false);
      return;
    }
    let cancelled = false;
    setLinkedSvcLoading(true);
    apiFetch<ArchSystemServicesResponse>(`/api/v2/architecture/systems/${encodeURIComponent(selectedLinkedSystemId)}/services`)
      .then((res) => {
        if (!cancelled) setLinkedSvcResp(res || null);
      })
      .catch(() => {
        if (!cancelled) setLinkedSvcResp(null);
      })
      .finally(() => {
        if (!cancelled) setLinkedSvcLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedLinkedSystemId]);

  useEffect(() => {
    const poolList = allHosts ?? availableHosts;
    const hasVm = poolList.some((h) => (h.resource_type || 'vm') !== 'container');
    const hasCtr = poolList.some((h) => h.resource_type === 'container');
    const nd = (selectedNode?.data || {}) as Record<string, any>;
    setHostSearch('');
    setHostScope('available');
    setHostResourceTab(!hasVm && hasCtr ? 'container' : 'vm');
    setLayerSearch('');
    setLayerScope('available');
    setSplitIds(null);
    setExtSearch('');
    setMwSearch('');
    setLinkedSvcSearch('');
    setExtIpsText(Array.isArray(nd.peer_ips) ? nd.peer_ips.join('\n') : '');
    setExtPortsText(Array.isArray(nd.peer_ports) ? nd.peer_ports.join(', ') : '');
    setEditingImportedExt(false);
    setImportedExtError('');
  }, [selectedNode?.id, selectedNode?.data?.external_id]);

  const currentBoundIdSet = useMemo(() => {
    const ids = new Set<string>();
    const nd = (selectedNode?.data || {}) as Record<string, any>;
    for (const id of nd.bound_host_ids || []) ids.add(String(id));
    for (const h of nd.resolved?.hosts || []) {
      if (h?.id) ids.add(String(h.id));
    }
    return ids;
  }, [selectedNode?.data]);

  const selectableAvailable = useMemo(
    () => availableHosts.filter((h) => !currentBoundIdSet.has(h.id)),
    [availableHosts, currentBoundIdSet],
  );
  const selectableAll = useMemo(
    () => (allHosts ?? availableHosts).filter((h) => !currentBoundIdSet.has(h.id)),
    [allHosts, availableHosts, currentBoundIdSet],
  );
  const selectableAvailableVm = useMemo(
    () => selectableAvailable.filter((h) => (h.resource_type || 'vm') !== 'container'),
    [selectableAvailable],
  );
  const selectableAvailableContainer = useMemo(
    () => selectableAvailable.filter((h) => h.resource_type === 'container'),
    [selectableAvailable],
  );
  const selectableAllVm = useMemo(
    () => selectableAll.filter((h) => (h.resource_type || 'vm') !== 'container'),
    [selectableAll],
  );
  const selectableAllContainer = useMemo(
    () => selectableAll.filter((h) => h.resource_type === 'container'),
    [selectableAll],
  );
  const activeTabAvailable = hostResourceTab === 'container' ? selectableAvailableContainer : selectableAvailableVm;
  const activeTabAll = hostResourceTab === 'container' ? selectableAllContainer : selectableAllVm;
  const activeHostPool = hostScope === 'all' ? activeTabAll : activeTabAvailable;

  const filteredAvailableHosts = useMemo(() => {
    const kw = hostSearch.trim().toLowerCase();
    if (!kw) return activeHostPool;
    return activeHostPool.filter((h) =>
      [h.host_name, h.service_ip, h.manage_ip, h.sub_system_name, h.cluster, h.area_name, h.setmeal].some((v) =>
        String(v || '').toLowerCase().includes(kw),
      ),
    );
  }, [activeHostPool, hostSearch]);

  if (!selectedNode && !selectedEdge) return null;

  if (selectedEdge) {
    return (
      <ArchEdgeInspector
        selectedEdge={selectedEdge}
        canvasNodes={canvasNodes}
        canEdit={canEdit}
        onUpdateEdge={onUpdateEdge}
        onDeleteEdge={onDeleteEdge}
        onClose={onClose}
      />
    );
  }

  const node = selectedNode!;
  const d = node.data || {};
  const mw: ArchMiddleware | undefined = d.resolved?.middleware;
  const host: ArchHost | undefined = d.resolved?.host;
  const stg: ArchStorage | undefined = d.resolved?.storage;
  const ext: ArchExternalSystem | undefined = d.resolved?.external;
  const boundHosts: ArchHost[] = d.resolved?.hosts || [];

  return (
    <aside
      className="lg-sheet-surface lg-lens-refract flex w-96 shrink-0 flex-col"
      onPointerMove={handleSpecularPointerMove}
    >
      <div className="flex items-center justify-between border-b border-[var(--border)]/65 px-4 py-3">
        <h3 className="text-sm font-semibold text-[var(--text)]">节点属性与详情</h3>
        <Button variant="ghost" size="icon" onClick={onClose}><X className="h-4 w-4" /></Button>
      </div>
      <div className="flex-1 space-y-3 overflow-y-auto p-4 text-xs">
        <Field label="节点名称">
          <Input disabled={!canEdit} value={d.label || ''} onChange={(e) => onUpdateNodeData(node.id, { label: e.target.value })} />
        </Field>

        {node.type === 'external_source' && (
          <>
            <Field label="来源类型">
              <NativeSelect
                disabled={!canEdit}
                value={(d.source_kind as ArchExternalSourceKind) || 'app'}
                onChange={(e) => onUpdateNodeData(node.id, { source_kind: e.target.value as ArchExternalSourceKind })}
              >
                {(['app', 'institution', 'industry', 'custom'] as const).map((k) => (
                  <option key={k} value={k}>{EXTERNAL_SOURCE_KIND_STYLE[k].label}</option>
                ))}
              </NativeSelect>
            </Field>
            <Field label="来源说明">
              <Textarea
                rows={2}
                disabled={!canEdit}
                value={d.description || ''}
                onChange={(e) => onUpdateNodeData(node.id, { description: e.target.value })}
                placeholder="例如：主渠道App APP / 商业银行前置 / 政务补贴平台"
              />
            </Field>
          </>
        )}

        {node.type === 'datacenter' && (() => {
          const allNodes = canvasNodes || [];
          const children = allNodes.filter((n) => n.parentId === node.id);
          const ungrouped = allNodes.filter((n) => n.id !== node.id && n.type !== 'datacenter' && !n.parentId);
          const nodeDisplayName = (item: ArchGraphNode) =>
            String(
              item.data?.resolved?.linked_system?.name ||
                item.data?.resolved?.external?.peer_system_name ||
                item.data?.resolved?.middleware?.name ||
                item.data?.label ||
                item.id,
            );
          const nodeTypeLabel: Record<string, string> = {
            external_source: '外部来源',
            domain: '域名入口',
            load_balancer: '负载均衡',
            service: '应用服务',
            host_container: '宿主机',
            middleware_layer: '中间件层',
            external_layer: '外部系统层',
            middleware: '中间件',
            storage: '存储',
            external: '外部系统',
          };
          return (
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-2">
                <Field label="中心角色">
                  <NativeSelect
                    disabled={!canEdit}
                    value={(d.role as ArchDatacenterRole) || 'primary'}
                    onChange={(e) => onUpdateNodeData(node.id, { role: e.target.value as ArchDatacenterRole })}
                  >
                    {(['primary', 'active_active', 'local_dr', 'remote_dr'] as const).map((rk) => (
                      <option key={rk} value={rk}>{DATACENTER_ROLE_STYLE[rk].label}</option>
                    ))}
                  </NativeSelect>
                </Field>
                <Field label="站点标识（可选）">
                  <Input
                    disabled={!canEdit}
                    value={d.site_code || ''}
                    onChange={(e) => onUpdateNodeData(node.id, { site_code: e.target.value })}
                    placeholder="如 SH-PD / BJ-DR"
                  />
                </Field>
              </div>
              <Field label="中心说明">
                <Textarea
                  rows={2}
                  disabled={!canEdit}
                  value={d.description || ''}
                  onChange={(e) => onUpdateNodeData(node.id, { description: e.target.value })}
                  placeholder="例如：上海张江主中心，承载核心交易流量"
                />
              </Field>
              <div className="space-y-2 border-t border-[var(--border)] pt-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1.5">
                    <span className="font-semibold text-[var(--text)]">中心内组件</span>
                    <Badge tone="accent">{children.length} 个</Badge>
                  </div>
                  {canEdit && onAssignNodeToLayer && children.length > 0 && (
                    <button
                      type="button"
                      onClick={() => children.forEach((ch) => onAssignNodeToLayer(ch.id, null))}
                      className="text-[11px] text-[var(--text-subtle)] transition hover:text-[var(--brand-red)]"
                    >
                      全部移出
                    </button>
                  )}
                </div>
                {children.length === 0 ? (
                  <div className="lg-well rounded-lg border-dashed px-2.5 py-2 text-center text-[11px] text-[var(--text-subtle)]">
                    可直接拖拽任意组件或分层进入该中心框
                  </div>
                ) : (
                  <MemberChipList
                    items={children}
                    labelOf={nodeDisplayName}
                    chipClass="border-[var(--brand-blue)]/25 bg-[var(--brand-blue-soft)]/50"
                    removeTitle="移出数据中心"
                    onRemove={canEdit && onAssignNodeToLayer ? (id) => onAssignNodeToLayer(id, null) : undefined}
                  />
                )}
              </div>
              {canEdit && onAssignNodeToLayer && ungrouped.length > 0 && (
                <UngroupedNodePicker
                  title="将画布组件纳入本中心"
                  items={ungrouped}
                  labelOf={nodeDisplayName}
                  metaOf={(u) => nodeTypeLabel[u.type] || u.type}
                  onAssign={(id) => onAssignNodeToLayer(id, node.id)}
                />
              )}
            </div>
          );
        })()}

        {node.type === 'domain' && (
          <>
            <Field label="配置域名" required>
              <Input disabled={!canEdit} value={d.domain || ''} onChange={(e) => onUpdateNodeData(node.id, { domain: e.target.value })} placeholder="例如 eticket.example.com" />
            </Field>
            <Field label="备注">
              <Textarea rows={2} disabled={!canEdit} value={d.note || ''} onChange={(e) => onUpdateNodeData(node.id, { note: e.target.value })} />
            </Field>
          </>
        )}

        {node.type === 'load_balancer' && (
          <>
            <Field label="负载均衡域名">
              <Input disabled={!canEdit} value={d.domain || ''} onChange={(e) => onUpdateNodeData(node.id, { domain: e.target.value })} placeholder="例如 lb-eticket.internal" />
            </Field>
            <Field label="VIP / 监听地址">
              <Input disabled={!canEdit} value={d.vip || ''} onChange={(e) => onUpdateNodeData(node.id, { vip: e.target.value })} placeholder="例如 10.88.0.10:443" />
            </Field>
          </>
        )}

        {node.type === 'service' && (() => {
          const boundVmCount = boundHosts.filter((h) => (h.resource_type || 'vm') !== 'container').length;
          const boundCtrCount = boundHosts.filter((h) => h.resource_type === 'container').length;
          const hasContainersInPool = selectableAllContainer.length > 0 || boundCtrCount > 0;
          const boundTitle = boundCtrCount > 0 && boundVmCount === 0
            ? '已绑定容器'
            : boundCtrCount > 0
              ? '已绑定计算资源'
              : '已绑定虚机';
          const boundCountText = boundCtrCount > 0 && boundVmCount > 0
            ? `虚机 ${boundVmCount} · 容器 ${boundCtrCount}`
            : boundCtrCount > 0
              ? `${boundCtrCount} 个`
              : `${boundHosts.length} 台`;
          return (
          <>
            <Field label="服务说明">
              <Textarea rows={2} disabled={!canEdit} value={d.description || ''} onChange={(e) => onUpdateNodeData(node.id, { description: e.target.value })} />
            </Field>
            <div className="space-y-3 border-t border-[var(--border)] pt-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5">
                  <span className="font-semibold text-[var(--text)]">{boundTitle}</span>
                  <span className="rounded-full bg-[var(--brand-blue-soft)] px-2 py-0.5 text-[10px] font-semibold text-[var(--brand-blue)]">
                    {boundCountText}
                  </span>
                </div>
                {canEdit && boundHosts.length > 0 && (
                  <button
                    type="button"
                    onClick={() => boundHosts.forEach((h) => onUnbindHost(node.id, h.id))}
                    className="text-[11px] text-[var(--text-subtle)] transition hover:text-[var(--brand-red)]"
                  >
                    全部解绑
                  </button>
                )}
              </div>

              {boundHosts.length === 0 ? (
                <div className="lg-well rounded-lg border-dashed px-2.5 py-2 text-center text-[11px] text-[var(--text-subtle)]">
                  暂无
                </div>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {boundHosts.map((h) => (
                    <span
                      key={h.id}
                      title={`${h.host_name} · ${h.service_ip || '-'}`}
                      className={`inline-flex max-w-full items-center gap-1 rounded-md border px-2 py-1 text-[11px] transition ${
                        h.status === 'missing_suspected'
                          ? 'border-[var(--brand-red)]/50 bg-[var(--danger-soft)]/60 text-[var(--brand-red)]'
                          : h.resource_type === 'container'
                            ? 'border-[var(--brand-teal)]/35 bg-[var(--brand-teal-soft)]/55 text-[var(--text)]'
                            : 'border-[var(--brand-blue)]/25 bg-[var(--brand-blue-soft)]/50 text-[var(--text)]'
                      }`}
                    >
                      {h.resource_type === 'container' && (
                        <span className="shrink-0 rounded bg-[var(--brand-teal)]/15 px-1 text-[9.5px] font-semibold text-[var(--brand-teal)]">容器</span>
                      )}
                      <span className="truncate font-medium">{h.host_name}</span>
                      {h.service_ip && (
                        <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">{h.service_ip}</span>
                      )}
                      {canEdit && (
                        <button
                          type="button"
                          onClick={() => onUnbindHost(node.id, h.id)}
                          title="解绑并归还资源池"
                          className="shrink-0 rounded p-0.5 text-[var(--text-subtle)] transition hover:bg-[var(--surface)] hover:text-[var(--brand-red)]"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      )}
                    </span>
                  ))}
                </div>
              )}

              {canEdit && (selectableAvailable.length > 0 || selectableAll.length > 0) && (
                <div className="space-y-2 border-t border-[var(--border)] pt-3">
                  {hasContainersInPool && (
                    <SlidingSegmented
                      size="xs"
                      fullWidth
                      value={hostResourceTab}
                      onChange={setHostResourceTab}
                      options={[
                        { id: 'vm', label: `虚机 (${selectableAllVm.length})` },
                        { id: 'container', label: `容器 (${selectableAllContainer.length})` },
                      ]}
                    />
                  )}
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="font-medium text-[var(--text)]">{hostResourceTab === 'container' ? '点选容器' : '点选虚机'}</span>
                      <div className="lg-well inline-flex rounded-md p-0.5 text-[10.5px]">
                        <button
                          type="button"
                          onClick={() => setHostScope('available')}
                          className={`lg-press rounded px-1.5 py-0.5 font-medium transition ${hostScope === 'available' ? 'lg-card-dense text-[var(--accent)] shadow-xs' : 'text-[var(--text-subtle)] hover:text-[var(--text)]'}`}
                        >
                          可分配 ({activeTabAvailable.length})
                        </button>
                        <button
                          type="button"
                          onClick={() => setHostScope('all')}
                          className={`lg-press rounded px-1.5 py-0.5 font-medium transition ${hostScope === 'all' ? 'lg-card-dense text-[var(--accent)] shadow-xs' : 'text-[var(--text-subtle)] hover:text-[var(--text)]'}`}
                        >
                          全部 ({activeTabAll.length})
                        </button>
                      </div>
                    </div>
                    {filteredAvailableHosts.length > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          const ids = filteredAvailableHosts.map((h) => h.id);
                          if (onBindHosts) onBindHosts(node.id, ids);
                          else ids.forEach((hid) => onBindHost(node.id, hid));
                        }}
                        className="shrink-0 text-[11px] font-medium text-[var(--accent)] hover:underline"
                      >
                        全选当前 ({filteredAvailableHosts.length})
                      </button>
                    )}
                  </div>
                  <div className="relative">
                    <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-[var(--text-subtle)]" />
                    <Input
                      value={hostSearch}
                      onChange={(e) => setHostSearch(e.target.value)}
                      placeholder={hostResourceTab === 'container' ? '筛选服务名 / IP / 网络 / 安全域…' : '筛选主机名 / IP / 子系统…'}
                      className="h-8 pl-8 text-xs"
                    />
                  </div>
                  <div className="lg-well max-h-56 divide-y divide-[var(--border)] overflow-y-auto rounded-lg">
                    {filteredAvailableHosts.map((h) => {
                      const usedByNodes = hostUsageMap?.[h.id] || [];
                      return (
                        <button
                          key={h.id}
                          type="button"
                          title={usedByNodes.length > 0 ? `已被「${usedByNodes.join('、')}」绑定，点击可多服务复用` : undefined}
                          onClick={() => {
                            if (onBindHosts) onBindHosts(node.id, [h.id]);
                            else onBindHost(node.id, h.id);
                          }}
                          className="group flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left transition hover:bg-[var(--accent-soft)]/45"
                        >
                          <span className="flex min-w-0 items-center gap-1.5">
                            <span className="truncate text-[11px] font-medium text-[var(--text)] group-hover:text-[var(--accent)]">{h.host_name}</span>
                            {h.resource_type !== 'container' && h.setmeal && (
                              <span className="shrink-0 text-[10px] text-[var(--text-subtle)]">{h.setmeal}</span>
                            )}
                            {usedByNodes.length > 0 && (
                              <span className="shrink-0 rounded bg-amber-500/15 px-1 py-0.2 text-[9.5px] font-medium text-amber-700 dark:text-amber-300">
                                已用
                              </span>
                            )}
                          </span>
                          <span className="flex shrink-0 items-center gap-1.5 font-mono text-[10px] text-[var(--text-subtle)]">
                            <span>{h.service_ip || '-'}</span>
                            <Plus className="h-3 w-3 group-hover:text-[var(--accent)]" />
                          </span>
                        </button>
                      );
                    })}
                    {filteredAvailableHosts.length === 0 && (
                      <div className="py-4 text-center text-[11px] text-[var(--text-subtle)]">
                        {hostResourceTab === 'container' ? '无匹配容器' : '无匹配虚机'}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
            {(() => {
              const allCanvas = canvasNodes || [];
              const layerLabelById = new Map(
                allCanvas
                  .filter((n) => n.type === 'middleware_layer' || n.type === 'external_layer')
                  .map((n) => [n.id, String(n.data?.label || (n.type === 'external_layer' ? '外部系统层' : '中间件层'))]),
              );
              const canvasExternals: CanvasLinkCandidate[] = allCanvas
                .filter((n) => n.type === 'external' || n.type === 'external_layer')
                .map((n) => {
                  if (n.type === 'external_layer') {
                    return { id: n.id, label: String(n.data?.label || '外部系统层'), meta: '外部系统层' };
                  }
                  const extInfo = n.data?.resolved?.external;
                  const dir = n.data?.direction || extInfo?.direction || 'downstream';
                  const dirLabel = dir === 'upstream' ? '上游' : dir === 'bidirectional' ? '双向' : '下游';
                  const parentName = n.parentId ? layerLabelById.get(n.parentId) : undefined;
                  return {
                    id: n.id,
                    label: String(extInfo?.peer_system_name || n.data?.label || n.id),
                    meta: parentName ? `${dirLabel} · ${parentName}` : dirLabel,
                  };
                });
              const canvasMiddlewares: CanvasLinkCandidate[] = allCanvas
                .filter((n) => n.type === 'middleware' || n.type === 'storage' || n.type === 'middleware_layer')
                .map((n) => {
                  if (n.type === 'middleware_layer') {
                    return { id: n.id, label: String(n.data?.label || '中间件层'), meta: '中间件层' };
                  }
                  const parentName = n.parentId ? layerLabelById.get(n.parentId) : undefined;
                  if (n.type === 'storage') {
                    const stgInfo = n.data?.resolved?.storage;
                    return {
                      id: n.id,
                      label: String(stgInfo?.nfs_size || n.data?.label || 'NFS 存储'),
                      meta: parentName ? `存储 · ${parentName}` : 'NFS 存储',
                    };
                  }
                  const mwInfo = n.data?.resolved?.middleware;
                  const mwType = String(mwInfo?.mw_type || '中间件');
                  return {
                    id: n.id,
                    label: String(mwInfo?.name || n.data?.label || n.id),
                    meta: parentName ? `${mwType} · ${parentName}` : mwType,
                  };
                });

              const extMap = new Map(canvasExternals.map((c) => [c.id, c]));
              const mwMap = new Map(canvasMiddlewares.map((c) => [c.id, c]));
              const linkedExtIds = ((d.linked_external_node_ids || []) as string[]).filter((id) => extMap.has(id));
              const linkedMwIds = ((d.linked_middleware_node_ids || []) as string[]).filter((id) => mwMap.has(id));
              const linkedExtSet = new Set(linkedExtIds);
              const linkedMwSet = new Set(linkedMwIds);

              return (
                <>
                  <ServiceCanvasLinkSection
                    title="已关联外部系统"
                    tone="amber"
                    canEdit={canEdit}
                    linkedItems={linkedExtIds.map((id) => extMap.get(id)!)}
                    availableItems={canvasExternals.filter((c) => !linkedExtSet.has(c.id))}
                    search={extSearch}
                    onSearchChange={setExtSearch}
                    searchPlaceholder="筛选外部系统…"
                    emptyHint="暂无"
                    noCandidateHint=""
                    onAddIds={(ids) =>
                      onUpdateNodeData(node.id, {
                        linked_external_node_ids: Array.from(new Set([...linkedExtIds, ...ids])),
                      })
                    }
                    onRemoveId={(id) =>
                      onUpdateNodeData(node.id, {
                        linked_external_node_ids: linkedExtIds.filter((x) => x !== id),
                      })
                    }
                    onClearAll={() => onUpdateNodeData(node.id, { linked_external_node_ids: [] })}
                  />
                  <ServiceCanvasLinkSection
                    title="已关联中间件"
                    tone="cyan"
                    canEdit={canEdit}
                    linkedItems={linkedMwIds.map((id) => mwMap.get(id)!)}
                    availableItems={canvasMiddlewares.filter((c) => !linkedMwSet.has(c.id))}
                    search={mwSearch}
                    onSearchChange={setMwSearch}
                    searchPlaceholder="筛选中间件…"
                    emptyHint="暂无"
                    noCandidateHint=""
                    onAddIds={(ids) =>
                      onUpdateNodeData(node.id, {
                        linked_middleware_node_ids: Array.from(new Set([...linkedMwIds, ...ids])),
                      })
                    }
                    onRemoveId={(id) =>
                      onUpdateNodeData(node.id, {
                        linked_middleware_node_ids: linkedMwIds.filter((x) => x !== id),
                      })
                    }
                    onClearAll={() => onUpdateNodeData(node.id, { linked_middleware_node_ids: [] })}
                  />
                </>
              );
            })()}
          </>
          );
        })()}

        {node.type === 'host_container' && (() => {
          const isCtr = host?.resource_type === 'container';
          return (
          <>
            {host && (
              <div className="space-y-2">
                <div className="lg-well space-y-1 rounded-lg p-2.5">
                  <div><span className="text-[var(--text-subtle)]">{isCtr ? '服务名：' : '主机名：'}</span>{host.host_name}</div>
                  <div><span className="text-[var(--text-subtle)]">{isCtr ? '容器 IP：' : '业务 IP：'}</span><span className="font-mono">{host.service_ip || '-'}</span></div>
                  {!isCtr && <div><span className="text-[var(--text-subtle)]">管理 IP：</span><span className="font-mono">{host.manage_ip || '-'}</span></div>}
                  {isCtr && host.cluster && <div><span className="text-[var(--text-subtle)]">网络：</span><span className="font-mono">{host.cluster}</span></div>}
                  {isCtr && host.area_name && <div><span className="text-[var(--text-subtle)]">安全域：</span>{host.area_name}</div>}
                  {!isCtr && <div><span className="text-[var(--text-subtle)]">套餐：</span>{host.setmeal || '-'}</div>}
                  <div><span className="text-[var(--text-subtle)]">{isCtr ? '业务中心：' : '区域：'}</span>{host.site_name} {!isCtr ? host.area_name : ''}</div>
                  {!isCtr && <div><span className="text-[var(--text-subtle)]">信创：</span>{host.is_xc || '-'}</div>}
                </div>
                {canEdit && onToggleHostMode && (
                  <Button
                    variant="outline"
                    size="sm"
                    className="w-full"
                    onClick={() => onToggleHostMode(host.id, host.allocation_mode === 'shared' ? 'exclusive' : 'shared')}
                  >
                    {host.allocation_mode === 'shared' ? '切换为系统专属' : (isCtr ? '设为共用容器' : '设为共用虚机')}
                  </Button>
                )}
              </div>
            )}
            <div className="space-y-2 border-t border-[var(--border)] pt-3">
              <div className="font-medium text-[var(--text)]">容器内混部服务</div>
              {((d.services || []) as Array<{ id: string; name: string; port?: string }>).map((svc) => (
                <div key={svc.id} className="flex items-center justify-between rounded border border-[var(--border)] px-2 py-1">
                  <span>{svc.name}{svc.port ? ` :${svc.port}` : ''}</span>
                  {canEdit && (
                    <button
                      type="button"
                      onClick={() => onUpdateNodeData(node.id, { services: (d.services || []).filter((s: any) => s.id !== svc.id) })}
                      className="text-[var(--text-subtle)] hover:text-[var(--brand-red)]"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              ))}
              {canEdit && (
                <div className="flex gap-1.5">
                  <Input value={newColocName} onChange={(e) => setNewColocName(e.target.value)} placeholder="服务名" />
                  <Input className="w-20" value={newColocPort} onChange={(e) => setNewColocPort(e.target.value)} placeholder="端口" />
                  <Button
                    size="icon"
                    variant="outline"
                    onClick={() => {
                      if (!newColocName.trim()) return;
                      onUpdateNodeData(node.id, {
                        services: [...(d.services || []), { id: uid('svc'), name: newColocName.trim(), port: newColocPort.trim() }],
                      });
                      setNewColocName('');
                      setNewColocPort('');
                    }}
                  >
                    <Plus className="h-3.5 w-3.5" />
                  </Button>
                </div>
              )}
            </div>
          </>
          );
        })()}

        {(node.type === 'middleware_layer' || node.type === 'external_layer') && (() => {
          const isExtLayer = node.type === 'external_layer';
          const allNodes = canvasNodes || [];
          const children = allNodes.filter((n) => n.parentId === node.id);
          const candidates = canEdit && !isExtLayer && onSplitLayer
            ? children.filter(ch => ch.type === 'middleware' || ch.type === 'storage') : [];
          const splitting = candidates.length > 1 && splitIds !== null;
          // A collaborator may have moved a checked component to another layer.
          const selectedIds = splitting ? candidates.filter(ch => splitIds.includes(ch.id)).map(ch => ch.id) : [];
          const ungrouped = allNodes.filter((n) =>
            isExtLayer
              ? n.type === 'external' && !n.parentId
              : (n.type === 'middleware' || n.type === 'storage') && !n.parentId,
          );
          const curMwIds = new Set(children.map((c) => String(c.data?.middleware_id || '')).filter(Boolean));
          const curStgIds = new Set(children.map((c) => String(c.data?.storage_id || '')).filter(Boolean));
          const curExtIds = new Set(children.map((c) => String(c.data?.external_id || '')).filter(Boolean));

          const mapMw = (m: ArchMiddleware): LayerPoolCandidate => ({
            key: `mw:${m.id}`,
            kind: 'middleware',
            resourceId: m.id,
            label: m.name,
            meta: m.mw_type || '中间件',
            searchText: [m.name, m.mw_type, m.display_name, m.architecture, ...(m.endpoints || [])].join(' ').toLowerCase(),
            usedBy: mwUsageMap?.[m.id] || [],
          });
          const mapStg = (s: ArchStorage): LayerPoolCandidate => ({
            key: `stg:${s.id}`,
            kind: 'storage',
            resourceId: s.id,
            label: s.nfs_size || 'NFS 存储',
            meta: s.nfs_direct_name || '存储',
            searchText: [s.nfs_size, s.nfs_direct_name, s.local_dir].join(' ').toLowerCase(),
            usedBy: stgUsageMap?.[s.id] || [],
          });
          const mapExt = (e: ArchExternalSystem): LayerPoolCandidate => {
            const dirLabel = e.direction === 'upstream' ? '上游' : e.direction === 'bidirectional' ? '双向' : '下游';
            return {
              key: `ext:${e.id}`,
              kind: 'external',
              resourceId: e.id,
              label: e.peer_system_name,
              meta: dirLabel,
              searchText: [e.peer_system_name, dirLabel, ...(e.peer_ips || []), ...(e.peer_ports || [])].join(' ').toLowerCase(),
              usedBy: extUsageMap?.[e.id] || [],
            };
          };

          const layerAvailItems: LayerPoolCandidate[] = isExtLayer
            ? (availableExternals || []).filter((e) => !curExtIds.has(e.id)).map(mapExt)
            : [
                ...(availableMiddlewares || []).filter((m) => !curMwIds.has(m.id)).map(mapMw),
                ...(availableStorages || []).filter((s) => !curStgIds.has(s.id)).map(mapStg),
              ];
          const layerAllItems: LayerPoolCandidate[] = isExtLayer
            ? (allExternals ?? availableExternals ?? []).filter((e) => !curExtIds.has(e.id)).map(mapExt)
            : [
                ...(allMiddlewares ?? availableMiddlewares ?? []).filter((m) => !curMwIds.has(m.id)).map(mapMw),
                ...(allStorages ?? availableStorages ?? []).filter((s) => !curStgIds.has(s.id)).map(mapStg),
              ];

          const getItemLabel = (item: ArchGraphNode) =>
            isExtLayer
              ? (item.data?.resolved?.external?.peer_system_name || item.data?.label || item.id)
              : (item.data?.resolved?.middleware?.name || item.data?.label || item.id);
          const getItemMeta = (item: ArchGraphNode) => {
            if (isExtLayer) {
              const dir = item.data?.direction || item.data?.resolved?.external?.direction || 'downstream';
              return dir === 'upstream' ? '上游' : dir === 'bidirectional' ? '双向' : '下游';
            }
            return item.type === 'storage' ? '存储' : (item.data?.resolved?.middleware?.mw_type || '中间件');
          };
          return (
            <div className="space-y-3">
              <Field label="层说明">
                <Textarea
                  rows={2}
                  disabled={!canEdit}
                  value={d.description || ''}
                  onChange={(e) => onUpdateNodeData(node.id, { description: e.target.value })}
                  placeholder={isExtLayer ? '例如：上游渠道与第三方外部合作系统' : '例如：统一缓存与消息中间件集群'}
                />
              </Field>
              <div className="space-y-2 border-t border-[var(--border)] pt-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1.5">
                    <span className="font-semibold text-[var(--text)]">层内组件</span>
                    <Badge tone={isExtLayer ? 'warning' : 'accent'}>{children.length} 个</Badge>
                  </div>
                  {candidates.length > 1 && (
                    <button
                      type="button"
                      className="ml-auto text-[11px] font-medium text-[var(--brand-blue)] hover:underline"
                      onClick={() => setSplitIds(splitting ? null : [])}
                    >
                      {splitting ? '取消拆分' : '拆分到新层'}
                    </button>
                  )}
                  {!splitting && canEdit && onAssignNodeToLayer && children.length > 0 && (
                    <button
                      type="button"
                      onClick={() => children.forEach((ch) => onAssignNodeToLayer(ch.id, null))}
                      className="ml-3 text-[11px] text-[var(--text-subtle)] transition hover:text-[var(--brand-red)]"
                    >
                      全部移出
                    </button>
                  )}
                </div>
                {splitting && onSplitLayer ? (
                  <div className="space-y-2">
                    <div role="group" aria-label="选择移入新层的组件" className="lg-well max-h-44 divide-y divide-[var(--border)] overflow-y-auto rounded-lg">
                      {candidates.map(ch => (
                        <label key={ch.id} className="flex cursor-pointer items-center gap-2 px-2.5 py-2 hover:bg-[var(--accent-soft)]/45">
                          <input
                            type="checkbox"
                            aria-label={`将${getItemLabel(ch)}移入新层`}
                            checked={selectedIds.includes(ch.id)}
                            onChange={e => setSplitIds(e.target.checked ? [...selectedIds, ch.id] : selectedIds.filter(id => id !== ch.id))}
                          />
                          <span className="truncate font-medium">{getItemLabel(ch)}</span>
                          <span className="ml-auto shrink-0 text-[11px] text-[var(--text-subtle)]">{getItemMeta(ch)}</span>
                        </label>
                      ))}
                    </div>
                    <p className="text-[11px] leading-relaxed text-[var(--text-muted)]">
                      原层至少保留一个组件。已关联整层的服务将同时关联新旧两层，原有连线端点不变。
                    </p>
                    <div className="flex items-center justify-between">
                      <span aria-live="polite">已选 {selectedIds.length} 个组件</span>
                      <Button
                        size="sm"
                        disabled={!selectedIds.length || selectedIds.length === candidates.length}
                        onClick={() => {
                          onSplitLayer(node.id, selectedIds);
                          setSplitIds(null);
                        }}
                      >
                        创建新层
                      </Button>
                    </div>
                  </div>
                ) : children.length === 0 ? (
                  <div className="lg-well rounded-lg border-dashed px-2.5 py-2 text-center text-[11px] text-[var(--text-subtle)]">
                    暂无
                  </div>
                ) : (
                  <MemberChipList
                    items={children}
                    labelOf={getItemLabel}
                    chipClass={isExtLayer ? 'border-amber-500/35 bg-amber-50/75' : 'border-[var(--brand-blue)]/25 bg-[var(--brand-blue-soft)]/50'}
                    removeTitle={isExtLayer ? '移出外部系统层' : '移出中间件层'}
                    onRemove={canEdit && onAssignNodeToLayer ? (id) => onAssignNodeToLayer(id, null) : undefined}
                  />
                )}
              </div>
              {canEdit && onAddLayerResources && (layerAvailItems.length > 0 || layerAllItems.length > 0) && (
                <LayerResourcePicker
                  title={isExtLayer ? '点选外部系统' : '点选组件'}
                  searchPlaceholder={isExtLayer ? '筛选外部系统 / IP / 端口…' : '筛选中间件 / 存储 / 地址…'}
                  emptySearchText={isExtLayer ? '无匹配外部系统' : '无匹配组件'}
                  scope={layerScope}
                  onScopeChange={setLayerScope}
                  search={layerSearch}
                  onSearchChange={setLayerSearch}
                  availableItems={layerAvailItems}
                  allItems={layerAllItems}
                  onAddItems={(items) => onAddLayerResources(node.id, items)}
                />
              )}
              {canEdit && onAssignNodeToLayer && ungrouped.length > 0 && (
                <UngroupedNodePicker
                  title={isExtLayer ? '将画布外部系统纳入本层' : '将画布中间件纳入本层'}
                  items={ungrouped}
                  labelOf={getItemLabel}
                  metaOf={getItemMeta}
                  onAssign={(id) => onAssignNodeToLayer(id, node.id)}
                />
              )}
            </div>
          );
        })()}

        {node.type === 'middleware' && mw && (
          <div className="space-y-2">
            <div className="lg-well space-y-1 rounded-lg p-2.5">
              <div className="flex items-center justify-between">
                <span className="text-[var(--text-subtle)]">类型：</span>
                <Badge tone="neutral">{mw.mw_type}</Badge>
              </div>
              <div><span className="text-[var(--text-subtle)]">架构：</span>{mw.architecture || '-'}</div>
              <div><span className="text-[var(--text-subtle)]">套餐：</span>{mw.setmeal || '-'}</div>
              <div><span className="text-[var(--text-subtle)]">版本：</span>{mw.version || '-'}</div>
              <div><span className="text-[var(--text-subtle)]">站点/区域：</span>{mw.site_name} {mw.area_name}</div>
              <div><span className="text-[var(--text-subtle)]">负责人：</span>{mw.owner_name || '-'}</div>
              <div><span className="text-[var(--text-subtle)]">信创：</span>{mw.is_xc || '-'}</div>
              <div><span className="text-[var(--text-subtle)]">健康状态：</span>{mw.health_status || '-'}</div>
              <div className="pt-1">
                <div className="text-[var(--text-subtle)]">访问节点地址：</div>
                <div className="mt-1 space-y-0.5 font-mono text-[11px]">
                  {mw.endpoints.map((ep, idx) => <div key={idx}>{ep}</div>)}
                </div>
              </div>
            </div>
            {canEdit && (
              <Button
                variant="outline"
                size="sm"
                className="w-full"
                onClick={() => onToggleMiddlewareMode(mw.id, mw.allocation_mode === 'shared' ? 'exclusive' : 'shared')}
              >
                {mw.allocation_mode === 'shared' ? '切换为系统专属' : '设为公共中间件'}
              </Button>
            )}
          </div>
        )}

        {node.type === 'storage' && stg && (
          <div className="lg-well space-y-1 rounded-lg p-2.5">
            <div><span className="text-[var(--text-subtle)]">{stg.storage_type === 'pvc' ? 'PVC 名称：' : '共享路径：'}</span><span className="font-mono break-all">{stg.nfs_direct_name}</span></div>
            {stg.storage_type !== 'pvc' && (
              <div><span className="text-[var(--text-subtle)]">本地目录：</span><span className="font-mono break-all">{stg.local_dir || '-'}</span></div>
            )}
            <div><span className="text-[var(--text-subtle)]">{stg.storage_type === 'pvc' ? '容量：' : '容量/已用：'}</span>{stg.nfs_size || '-'}{stg.storage_type === 'pvc' ? '' : ` / ${stg.nfs_data_size || '-'}`}</div>
            <div className="pt-1 text-[var(--text-subtle)]">{stg.storage_type === 'pvc' ? '关联服务：' : '挂载主机：'}</div>
            {stg.mount_hosts.map((mh, i) => (
              <div key={i} className="font-mono text-[11px]">{mh.host_name}{mh.service_ip ? ` (${mh.service_ip})` : ''}</div>
            ))}
          </div>
        )}

        {node.type === 'external' && (() => {
          const otherSystems = (allSystems || []).filter((s) => s.id !== currentSystemId);
          const linkedSys: ArchLinkedSystemResolved | undefined = d.resolved?.linked_system;
          const linkedSystemId = selectedLinkedSystemId;
          const selectedSvcIds: string[] = Array.isArray(d.linked_service_ids)
            ? Array.from(new Set(d.linked_service_ids.map((x: unknown) => String(x || '').trim()).filter(Boolean)))
            : [];
          const selectedSvcSet = new Set(selectedSvcIds);
          const activeResp = linkedSvcResp && linkedSvcResp.system_id === linkedSystemId ? linkedSvcResp : null;
          const remoteServices = activeResp ? activeResp.services : [];
          const remoteById = new Map(remoteServices.map((s) => [s.id, s]));
          const kw = linkedSvcSearch.trim().toLowerCase();
          const filteredRemoteServices = kw
            ? remoteServices.filter((s) =>
                [s.label, s.id, ...(s.ips || [])].some((v) => String(v || '').toLowerCase().includes(kw)),
              )
            : remoteServices;
          const missingSvcIds = activeResp
            ? selectedSvcIds.filter((id) => !remoteById.has(id))
            : (linkedSys?.services || []).filter((s) => s.missing).map((s) => s.id);

          const applyLinkedPatch = (nextSysId: string, nextSvcIds: string[]) => {
            const extMissing = Boolean(d.external_id) && (!ext || ext.status === 'missing_suspected');
            if (!nextSysId) {
              const nextResolved = { ...(d.resolved || {}) };
              delete nextResolved.linked_system;
              nextResolved.has_missing = extMissing;
              onUpdateNodeData(node.id, {
                linked_system_id: null,
                linked_service_ids: [],
                resolved: nextResolved,
              });
              return;
            }
            const targetSys = otherSystems.find((s) => s.id === nextSysId);
            const fallbackSvcMap = new Map((linkedSys?.services || []).map((s) => [s.id, s]));
            const resolvedSvcs = nextSvcIds.map((sid) => {
              const hit = remoteById.get(sid) || fallbackSvcMap.get(sid);
              return hit
                ? { ...hit, missing: Boolean(activeResp && !remoteById.has(sid)) }
                : { id: sid, label: sid, bound_host_count: 0, ips: [], missing: Boolean(activeResp) };
            });
            const optimisticLinked: ArchLinkedSystemResolved = {
              id: nextSysId,
              code: targetSys?.code || activeResp?.system_code || linkedSys?.code || '',
              name: targetSys?.name || activeResp?.system_name || linkedSys?.name || d.label || nextSysId,
              source: activeResp?.source || (targetSys && targetSys.published_version > 0 ? 'published' : 'draft'),
              published_version: activeResp?.published_version ?? targetSys?.published_version ?? 0,
              missing: false,
              services: resolvedSvcs,
            };
            const anySvcMissing = resolvedSvcs.some((s) => s.missing);
            const prevAutoNames = new Set(['', '外部系统', linkedSys?.name || '']);
            const shouldSyncLabel = !ext && targetSys && prevAutoNames.has(String(d.label || '').trim());
            onUpdateNodeData(node.id, {
              linked_system_id: nextSysId,
              linked_service_ids: nextSvcIds,
              ...(shouldSyncLabel ? { label: targetSys.name } : {}),
              resolved: {
                ...(d.resolved || {}),
                linked_system: optimisticLinked,
                has_missing: extMissing || anySvcMissing,
              },
            });
          };

          const toggleLinkedService = (svcId: string) => {
            const next = selectedSvcSet.has(svcId)
              ? selectedSvcIds.filter((id) => id !== svcId)
              : [...selectedSvcIds, svcId];
            applyLinkedPatch(linkedSystemId, next);
          };

          return (
          <div className="space-y-3">
            <div className="space-y-2.5 rounded-xl border border-[var(--brand-blue)]/25 bg-[var(--brand-blue-soft)]/25 p-2.5">
              <Field label="关联平台已录入系统">
                <NativeSelect
                  aria-label="关联平台已录入系统"
                  disabled={!canEdit}
                  value={linkedSystemId}
                  onChange={(e) => {
                    setLinkedSvcSearch('');
                    applyLinkedPatch(e.target.value, []);
                  }}
                >
                  <option value="">不关联（普通外部系统）</option>
                  {linkedSystemId && !otherSystems.some((s) => s.id === linkedSystemId) && (
                    <option value={linkedSystemId}>
                      {linkedSys?.missing ? `已删除系统 (${linkedSys?.name || linkedSystemId})` : (linkedSys?.name || linkedSystemId)}
                    </option>
                  )}
                  {otherSystems.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name} ({s.code})
                    </option>
                  ))}
                </NativeSelect>
              </Field>

              {linkedSystemId && (
                <>
                  {!linkedSys?.missing && onNavigateSystem && (
                    <div className="flex items-center gap-1.5">
                      <Button
                        variant="outline"
                        size="sm"
                        className="flex-1"
                        onClick={() => onNavigateSystem(linkedSystemId)}
                      >
                        <ArrowUpRight className="h-3.5 w-3.5" />进入目标架构拓扑
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        title="在新标签页打开"
                        onClick={() => onNavigateSystem(linkedSystemId, undefined, true)}
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  )}

                  <div className="space-y-1.5 border-t border-[var(--brand-blue)]/15 pt-2">
                    <div className="flex items-center justify-between gap-1.5">
                      <div className="flex items-center gap-1.5">
                        <span className="font-semibold text-[var(--text)]">关联服务</span>
                        {activeResp && (
                          <Badge tone={activeResp.source === 'published' ? 'success' : 'neutral'}>
                            {activeResp.source === 'published' ? `已发布 v${activeResp.published_version}` : '草稿'}
                          </Badge>
                        )}
                      </div>
                      <span className="text-[11px] text-[var(--text-subtle)]">已选 {selectedSvcIds.length}</span>
                    </div>

                    {missingSvcIds.length > 0 && (
                      <div className="flex items-center justify-between gap-2 rounded-lg border border-[var(--brand-red)]/35 bg-[var(--danger-soft)]/60 px-2 py-1 text-[11px] text-[var(--brand-red)]">
                        <span>含 {missingSvcIds.length} 个已移除服务</span>
                        {canEdit && (
                          <button
                            type="button"
                            onClick={() => applyLinkedPatch(linkedSystemId, selectedSvcIds.filter((id) => !missingSvcIds.includes(id)))}
                            className="shrink-0 font-semibold underline"
                          >
                            清理
                          </button>
                        )}
                      </div>
                    )}

                    {remoteServices.length > 4 && (
                      <div className="relative">
                        <Search className="pointer-events-none absolute top-2 left-2.5 h-3.5 w-3.5 text-[var(--text-subtle)]" />
                        <Input
                          value={linkedSvcSearch}
                          onChange={(e) => setLinkedSvcSearch(e.target.value)}
                          placeholder="筛选目标系统服务名 / IP…"
                          className="h-7 pl-8 text-[11px]"
                        />
                      </div>
                    )}

                    {linkedSvcLoading ? (
                      <div className="py-2 text-center text-[11px] text-[var(--text-subtle)]">正在读取目标系统服务…</div>
                    ) : linkedSys?.missing ? (
                      <div className="py-1.5 text-[11px] text-[var(--brand-red)]">目标业务系统已被删除，请重新选择或取消关联</div>
                    ) : remoteServices.length === 0 ? (
                      <div className="lg-well rounded-lg border-dashed px-2.5 py-2 text-center text-[11px] text-[var(--text-subtle)]">
                        目标系统拓扑暂无应用服务节点
                      </div>
                    ) : (
                      <div className="lg-well max-h-48 divide-y divide-[var(--border)] overflow-y-auto rounded-lg">
                        {filteredRemoteServices.map((svc) => {
                          const checked = selectedSvcSet.has(svc.id);
                          return (
                            <button
                              key={svc.id}
                              type="button"
                              disabled={!canEdit}
                              onClick={() => toggleLinkedService(svc.id)}
                              className={`flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left transition ${
                                checked ? 'bg-[var(--brand-blue-soft)]/55' : 'hover:bg-[var(--accent-soft)]/35'
                              } ${!canEdit ? 'cursor-default opacity-80' : ''}`}
                            >
                              <span className="flex min-w-0 items-center gap-2">
                                <span
                                  className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border ${
                                    checked
                                      ? 'border-[var(--brand-blue)] bg-[var(--brand-blue)] text-white'
                                      : 'border-[var(--border-strong)] bg-[var(--surface)]'
                                  }`}
                                >
                                  {checked && <Check className="h-2.5 w-2.5" />}
                                </span>
                                <span className="truncate text-[11px] font-medium text-[var(--text)]">{svc.label}</span>
                              </span>
                              <span className="shrink-0 font-mono text-[10px] text-[var(--text-subtle)]">
                                {svc.ips && svc.ips.length > 0
                                  ? `${svc.ips[0]}${svc.ips.length > 1 ? ` +${svc.ips.length - 1}` : ''}`
                                  : `${svc.bound_host_count || 0} 实例`}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>

            <Field label="交互方向">
              <NativeSelect
                disabled={!canEdit}
                value={d.direction || ext?.direction || 'downstream'}
                onChange={(e) => onUpdateNodeData(node.id, { direction: e.target.value })}
              >
                <option value="downstream">下游被调系统</option>
                <option value="upstream">上游调用系统</option>
                <option value="bidirectional">双向交互</option>
              </NativeSelect>
            </Field>
            {ext && (() => {
              const endpoints = formatExternalEndpoints(ext.peer_ips || [], ext.peer_ports || []);
              // A saved node can carry the owner's snapshot. Use the viewer's pool permissions.
              const editable = allExternals ? allExternals.find(item => item.id === ext.id)?.can_edit : ext.can_edit !== false;
              const canEditImportedExt = canEdit && Boolean(onUpdateExternal) && editable;
              return (
                <div className="lg-well space-y-2 rounded-lg p-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0 truncate">
                      <span className="text-[var(--text-subtle)]">对端系统：</span>
                      <span className="font-medium text-[var(--text)]">{ext.peer_system_name}</span>
                    </div>
                    {canEditImportedExt && !editingImportedExt && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          setImportedExtForm({
                            peer_system_name: ext.peer_system_name,
                            direction: ext.direction || 'downstream',
                            peer_ips_text: (ext.peer_ips || []).join('\n'),
                            peer_ports_text: (ext.peer_ports || []).join(', '),
                          });
                          setImportedExtError('');
                          setEditingImportedExt(true);
                        }}
                      >
                        <Pencil className="h-3 w-3" />编辑
                      </Button>
                    )}
                  </div>
                  {canEditImportedExt && editingImportedExt ? (
                    <div className="space-y-2 border-t border-[var(--border)] pt-2">
                      <ExternalSystemFields
                        form={importedExtForm}
                        onChange={(next) => {
                          setImportedExtForm(next);
                          if (importedExtError) setImportedExtError('');
                        }}
                        nameError={importedExtError}
                      />
                      <div className="flex justify-end gap-1.5 pt-1">
                        <Button variant="ghost" size="sm" disabled={savingImportedExt} onClick={() => setEditingImportedExt(false)}>
                          取消
                        </Button>
                        <Button
                          size="sm"
                          disabled={savingImportedExt}
                          onClick={async () => {
                            if (!onUpdateExternal) return;
                            const payload = parseExternalForm(importedExtForm);
                            if (!payload.peer_system_name) {
                              setImportedExtError('对端系统名称不能为空');
                              return;
                            }
                            setSavingImportedExt(true);
                            try {
                              await onUpdateExternal(ext.id, payload);
                              setEditingImportedExt(false);
                            } catch (err) {
                              setImportedExtError(err instanceof Error ? err.message : '保存失败');
                            } finally {
                              setSavingImportedExt(false);
                            }
                          }}
                        >
                          {savingImportedExt ? '保存中…' : '保存修改'}
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <ExternalEndpointGrid endpoints={endpoints} label="对端地址" className="pt-1" />
                  )}
                </div>
              );
            })()}
            {!ext && (() => {
              const endpoints = formatExternalEndpoints(
                Array.isArray(d.peer_ips) ? d.peer_ips : [],
                Array.isArray(d.peer_ports) ? d.peer_ports : [],
              );
              return (
                <>
                  <Field label="对端 IP / 地址">
                    <Textarea
                      rows={3}
                      disabled={!canEdit}
                      value={extIpsText}
                      onChange={(e) => {
                        setExtIpsText(e.target.value);
                        onUpdateNodeData(node.id, { peer_ips: parseExternalList(e.target.value, /[\n,，;；\s]+/) });
                      }}
                      placeholder="每行或逗号分隔，如 10.200.1.10 或 10.200.1.10:8443"
                    />
                  </Field>
                  <Field label="对端端口">
                    <Input
                      disabled={!canEdit}
                      value={extPortsText}
                      onChange={(e) => {
                        setExtPortsText(e.target.value);
                        onUpdateNodeData(node.id, { peer_ports: parseExternalList(e.target.value, /[\n,，;；\/\s]+/) });
                      }}
                      placeholder="可选，多个用逗号分隔，如 443, 8443"
                    />
                  </Field>
                  <Field label="备注说明">
                    <Textarea
                      rows={2}
                      disabled={!canEdit}
                      value={d.description || ''}
                      onChange={(e) => onUpdateNodeData(node.id, { description: e.target.value })}
                      placeholder="例如：第三方支付渠道前置或合作方接口"
                    />
                  </Field>
                  {endpoints.length > 0 && (
                    <ExternalEndpointGrid endpoints={endpoints} label="对端地址" className="lg-well rounded-lg p-2.5" />
                  )}
                </>
              );
            })()}
          </div>
          );
        })()}

        {canEdit && (
          <div className="border-t border-[var(--border)] pt-3">
            <Button variant="danger" size="sm" className="w-full" onClick={() => onDeleteNode(node.id)}>
              <Trash2 className="h-3.5 w-3.5" />删除节点
            </Button>
          </div>
        )}
      </div>
    </aside>
  );
}

interface CanvasLinkCandidate {
  id: string;
  label: string;
  meta: string;
}

function ServiceCanvasLinkSection({
  title,
  tone,
  canEdit,
  linkedItems,
  availableItems,
  search,
  onSearchChange,
  searchPlaceholder,
  emptyHint,
  noCandidateHint,
  onAddIds,
  onRemoveId,
  onClearAll,
}: {
  title: string;
  tone: 'amber' | 'cyan';
  canEdit: boolean;
  linkedItems: CanvasLinkCandidate[];
  availableItems: CanvasLinkCandidate[];
  search: string;
  onSearchChange: (v: string) => void;
  searchPlaceholder: string;
  emptyHint: string;
  noCandidateHint: string;
  onAddIds: (ids: string[]) => void;
  onRemoveId: (id: string) => void;
  onClearAll: () => void;
}) {
  const kw = search.trim().toLowerCase();
  const filtered = availableItems.filter(
    (item) => !kw || item.label.toLowerCase().includes(kw) || item.meta.toLowerCase().includes(kw),
  );
  const badgeCls = tone === 'amber' ? 'bg-amber-500/15 text-amber-700' : 'bg-cyan-500/15 text-cyan-700';
  const chipCls = tone === 'amber'
    ? 'border-amber-500/35 bg-amber-50/75 text-[var(--text)]'
    : 'border-cyan-500/35 bg-cyan-50/75 text-[var(--text)]';

  return (
    <div className="space-y-2.5 border-t border-[var(--border)] pt-3">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-1.5">
          <span className="font-semibold text-[var(--text)]">{title}</span>
          <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${badgeCls}`}>
            {linkedItems.length} 个
          </span>
        </div>
        {canEdit && linkedItems.length > 0 && (
          <button type="button" onClick={onClearAll} className="text-[11px] text-[var(--text-subtle)] transition hover:text-[var(--brand-red)]">
            全部取消
          </button>
        )}
      </div>

      {linkedItems.length === 0 ? (
        <div className="lg-well rounded-lg border-dashed px-2.5 py-2 text-center text-[11px] text-[var(--text-subtle)]">
          {emptyHint}
        </div>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          {linkedItems.map((item) => (
            <span key={item.id} title={`${item.label}${item.meta ? ` · ${item.meta}` : ''}`} className={`inline-flex max-w-full items-center gap-1 rounded-md border px-2 py-1 text-[11px] ${chipCls}`}>
              <span className="truncate font-medium">{item.label}</span>
              {canEdit && (
                <button type="button" onClick={() => onRemoveId(item.id)} title="取消关联" className="shrink-0 rounded p-0.5 text-[var(--text-subtle)] transition hover:bg-[var(--surface)] hover:text-[var(--brand-red)]">
                  <X className="h-3 w-3" />
                </button>
              )}
            </span>
          ))}
        </div>
      )}

      {canEdit && (
        availableItems.length === 0 && linkedItems.length === 0 ? (
          noCandidateHint ? <div className="text-[10.5px] text-[var(--text-subtle)]">{noCandidateHint}</div> : null
        ) : availableItems.length > 0 ? (
          <div className="space-y-1.5 pt-1">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-[var(--text)]">可选组件</span>
              {filtered.length > 0 && (
                <button type="button" onClick={() => onAddIds(filtered.map((i) => i.id))} className="shrink-0 text-[11px] font-medium text-[var(--accent)] hover:underline">
                  全选当前 ({filtered.length})
                </button>
              )}
            </div>
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-[var(--text-subtle)]" />
              <Input value={search} onChange={(e) => onSearchChange(e.target.value)} placeholder={searchPlaceholder} className="h-8 pl-8 text-xs" />
            </div>
            <div className="lg-well max-h-40 divide-y divide-[var(--border)] overflow-y-auto rounded-lg">
              {filtered.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onAddIds([item.id])}
                  className="group flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left transition hover:bg-[var(--accent-soft)]/45"
                >
                  <span className="truncate text-[11px] font-medium text-[var(--text)] group-hover:text-[var(--accent)]">{item.label}</span>
                  <span className="flex shrink-0 items-center gap-1 text-[10px] text-[var(--text-subtle)]">
                    <span className="max-w-[110px] truncate">{item.meta}</span>
                    <Plus className="h-3 w-3 group-hover:text-[var(--accent)]" />
                  </span>
                </button>
              ))}
              {filtered.length === 0 && (
                <div className="py-3 text-center text-[11px] text-[var(--text-subtle)]">无匹配画布组件</div>
              )}
            </div>
          </div>
        ) : null
      )}
    </div>
  );
}

interface LayerPoolCandidate {
  key: string;
  kind: 'middleware' | 'storage' | 'external';
  resourceId: string;
  label: string;
  meta: string;
  searchText: string;
  usedBy: string[];
}

function LayerResourcePicker({
  title,
  searchPlaceholder,
  emptySearchText,
  scope,
  onScopeChange,
  search,
  onSearchChange,
  availableItems,
  allItems,
  onAddItems,
}: {
  title: string;
  searchPlaceholder: string;
  emptySearchText: string;
  scope: 'available' | 'all';
  onScopeChange: (v: 'available' | 'all') => void;
  search: string;
  onSearchChange: (v: string) => void;
  availableItems: LayerPoolCandidate[];
  allItems: LayerPoolCandidate[];
  onAddItems: (items: ArchLayerResourcePick[]) => void;
}) {
  const activePool = scope === 'all' ? allItems : availableItems;
  const kw = search.trim().toLowerCase();
  const filtered = kw ? activePool.filter((it) => it.searchText.includes(kw)) : activePool;

  return (
    <div className="space-y-2 border-t border-[var(--border)] pt-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="font-medium text-[var(--text)]">{title}</span>
          <div className="lg-well inline-flex rounded-md p-0.5 text-[10.5px]">
            <button
              type="button"
              onClick={() => onScopeChange('available')}
              className={`lg-press rounded px-1.5 py-0.5 font-medium transition ${scope === 'available' ? 'lg-card-dense text-[var(--accent)] shadow-xs' : 'text-[var(--text-subtle)] hover:text-[var(--text)]'}`}
            >
              可分配 ({availableItems.length})
            </button>
            <button
              type="button"
              onClick={() => onScopeChange('all')}
              className={`lg-press rounded px-1.5 py-0.5 font-medium transition ${scope === 'all' ? 'lg-card-dense text-[var(--accent)] shadow-xs' : 'text-[var(--text-subtle)] hover:text-[var(--text)]'}`}
            >
              全部 ({allItems.length})
            </button>
          </div>
        </div>
        {filtered.length > 0 && (
          <button
            type="button"
            onClick={() => onAddItems(filtered.map((it) => ({ kind: it.kind, resourceId: it.resourceId })))}
            className="shrink-0 text-[11px] font-medium text-[var(--accent)] hover:underline"
          >
            全选当前 ({filtered.length})
          </button>
        )}
      </div>
      <div className="relative">
        <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-[var(--text-subtle)]" />
        <Input value={search} onChange={(e) => onSearchChange(e.target.value)} placeholder={searchPlaceholder} className="h-8 pl-8 text-xs" />
      </div>
      <div className="lg-well max-h-56 divide-y divide-[var(--border)] overflow-y-auto rounded-lg">
        {filtered.map((item) => (
          <button
            key={item.key}
            type="button"
            title={item.usedBy.length > 0 ? `已被「${item.usedBy.join('、')}」使用，点击可多层复用` : undefined}
            onClick={() => onAddItems([{ kind: item.kind, resourceId: item.resourceId }])}
            className="group flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left transition hover:bg-[var(--accent-soft)]/45"
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="truncate text-[11px] font-medium text-[var(--text)] group-hover:text-[var(--accent)]">{item.label}</span>
              {item.usedBy.length > 0 && (
                <span className="shrink-0 rounded bg-amber-500/15 px-1 py-0.2 text-[9.5px] font-medium text-amber-700 dark:text-amber-300">
                  已用
                </span>
              )}
            </span>
            <span className="flex shrink-0 items-center gap-1.5 text-[10px] text-[var(--text-subtle)]">
              <span className="max-w-[96px] truncate">{item.meta}</span>
              <Plus className="h-3 w-3 group-hover:text-[var(--accent)]" />
            </span>
          </button>
        ))}
        {filtered.length === 0 && (
          <div className="py-4 text-center text-[11px] text-[var(--text-subtle)]">{emptySearchText}</div>
        )}
      </div>
    </div>
  );
}
