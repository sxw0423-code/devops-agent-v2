import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight, Pencil, Plus, RotateCcw, Search, Share2, ShieldAlert, Trash2, Upload } from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/api/client';
import type { ArchExternalSystem, ArchLinkableSystem, ArchPoolResponse, ArchSystem } from '@/api/types';
import { SlidingSegmented } from '@/components/ui/LiquidGlass';
import { Badge, Button, Card, Field, Input, NativeSelect, Sheet } from '@/components/ui/primitives';
import { useAuth } from '@/hooks/useAuth';
import { EMPTY_EXTERNAL_FORM, ExternalSystemFields, parseExternalForm, type ExternalFormState } from './ArchExternalFields';

interface ArchPoolManagerProps {
  systems: ArchSystem[];
  canEditAny: boolean;
  onOpenImport: () => void;
}

type PoolKind = keyof NonNullable<ArchPoolResponse['filtered_counts']>;
type PoolItem = NonNullable<ArchPoolResponse[PoolKind]>[number];
type BatchPlan = {
  action: 'share' | 'delete';
  kind: PoolKind;
  items: PoolItem[];
  skipped: { item: PoolItem; reason: string }[];
};
type BatchResult = { succeeded: string[]; failed: { id: string; reason: string }[] };

function itemName(item: PoolItem) {
  if ('host_name' in item) return item.host_name;
  if ('mw_type' in item) return item.name;
  if ('nfs_direct_name' in item) return item.nfs_direct_name;
  return item.peer_system_name;
}

function itemLabel(item: PoolItem) {
  const detail = 'host_name' in item ? item.service_ip || item.ciid : 'mw_type' in item ? item.mw_type : '';
  return detail ? `${itemName(item)} · ${detail}` : itemName(item);
}

function BatchPreview({ plan }: { plan: BatchPlan }) {
  const deleting = plan.action === 'delete';
  return (
    <div className="space-y-2">
      <p className="font-medium text-[var(--text)]">
        {deleting ? '将删除' : '将分享'} {plan.items.length} 项资源
        {plan.skipped.length > 0 && <span className="ml-2 text-[var(--text-muted)]">跳过 {plan.skipped.length} 项</span>}
      </p>
      <ul className="lg-well max-h-52 divide-y divide-[var(--border)] overflow-y-auto rounded-xl px-3">
        {plan.skipped.map(({ item, reason }) => (
          <li key={item.id} className="break-words py-2 text-[var(--text-muted)]">
            {itemLabel(item)} <span className="text-[var(--brand-red)]">跳过 · {reason}</span>
          </li>
        ))}
        {plan.items.map(item => (
          <li key={item.id} className="flex flex-wrap justify-between gap-x-2 break-all py-2">
            <span>{itemLabel(item)}</span>
            <span className="text-[var(--text-muted)]">{item.owner_system_name || '全局'}</span>
          </li>
        ))}
      </ul>
      <p className={deleting ? 'text-[var(--brand-red)]' : 'text-[var(--text-muted)]'}>
        {deleting ? '删除后无法恢复，正在使用的资源不会删除。' : '只追加分享范围，保留已有分享。已向全部系统分享的资源保持不变。'}
      </p>
    </div>
  );
}

interface ShareTarget {
  kind: Exclude<PoolKind, 'containers'>;
  id: string;
  label: string;
  ownerSystemId: string | null;
  ownerSystemName: string;
  usedOtherSystemIds: string[];
}

interface DeleteTarget {
  kind: 'hosts' | 'middlewares' | 'storages' | 'externals';
  kindLabel: string;
  id: string;
  label: string;
  ownerSystemName: string;
  allocatedSystemNames: string[];
}

function allocatedNames(item: PoolItem) {
  const names = item.allocated_systems?.length
    ? item.allocated_systems.map(s => s.name)
    : (item.allocated_to || []).map(r => r.system_name);
  const unique = [...new Set(names.filter(Boolean))];
  return !unique.length && (item.is_allocated || names.length) ? ['已分配'] : unique;
}

function renderAllocationState(item: PoolItem) {
  if (item.status === 'missing_suspected') {
    return <Badge tone="danger"><ShieldAlert className="h-3 w-3" />疑似下线</Badge>;
  }
  const names = allocatedNames(item);
  if (names.length === 0) {
    return <Badge tone="neutral">未分配</Badge>;
  }
  return (
    <div className="flex flex-wrap items-center gap-1">
      {names.map((name) => (
        <Badge key={name} tone="accent">{name}</Badge>
      ))}
    </div>
  );
}

export function ArchPoolManager({ systems, canEditAny, onOpenImport }: ArchPoolManagerProps) {
  const qc = useQueryClient();
  const { isAdmin, hasPerm } = useAuth();
  const canManagePool = isAdmin || hasPerm('arch:manage');
  const [ownerFilter, setOwnerFilter] = useState('');
  const [allocFilter, setAllocFilter] = useState('all');
  const [q, setQ] = useState('');
  const [subTab, setSubTab] = useState<PoolKind>('hosts');
  const [selected, setSelected] = useState(new Map<string, PoolItem>());
  const [batch, setBatch] = useState<BatchPlan | null>(null);
  const [failures, setFailures] = useState<BatchResult['failed']>([]);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [manualOpen, setManualOpen] = useState(false);
  const [manualKind, setManualKind] = useState<'host' | 'container' | 'middleware' | 'storage'>('host');
  const defaultOwnerId = systems.find((s) => s.can_edit)?.id || '';
  const [hostForm, setHostForm] = useState({ ciid: '', host_name: '', service_ip: '', manage_ip: '', setmeal: '8C16G', owner_system_id: defaultOwnerId });
  const [containerForm, setContainerForm] = useState({ host_name: '', service_ip: '', cluster: '', area_name: 'APP', setmeal: '', owner_system_id: defaultOwnerId });
  const [mwForm, setMwForm] = useState({ mw_type: 'mysql', name: '', display_name: '', endpoints: '', architecture: '主备', setmeal: '', owner_system_id: defaultOwnerId });
  const [stgForm, setStgForm] = useState({ nfs_direct_name: '', local_dir: '', nfs_size: '50G', owner_system_id: defaultOwnerId });
  const [shareTarget, setShareTarget] = useState<ShareTarget | null>(null);
  const [shareAll, setShareAll] = useState(false);
  const [shareSelectedIds, setShareSelectedIds] = useState<string[]>([]);
  const [shareSearch, setShareSearch] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);
  const [editExternalTarget, setEditExternalTarget] = useState<ArchExternalSystem | null>(null);
  const [extEditForm, setExtEditForm] = useState<ExternalFormState>(EMPTY_EXTERNAL_FORM);

  const queryParams = new URLSearchParams();
  if (ownerFilter) queryParams.set('owner_system_id', ownerFilter);
  if (allocFilter !== 'all') queryParams.set('allocation_state', allocFilter);
  if (q.trim()) queryParams.set('q', q.trim());
  queryParams.set('kind', subTab);
  queryParams.set('page', String(page));
  queryParams.set('page_size', String(pageSize));

  const { data: pool, isLoading, isPlaceholderData } = useQuery({
    queryKey: ['arch-pool', subTab, ownerFilter, allocFilter, q, page, pageSize],
    queryFn: () => apiFetch<ArchPoolResponse>(`/api/v2/architecture/pool?${queryParams.toString()}`),
    placeholderData: (prev) => (prev && (!prev.pagination?.kind || prev.pagination.kind === subTab) ? prev : undefined),
  });

  const shareBatch = batch?.action === 'share' ? batch : null;
  const deleteBatch = batch?.action === 'delete' ? batch : null;
  const { data: linkableSystems } = useQuery({
    queryKey: ['arch-linkable-systems'],
    queryFn: () => apiFetch<ArchLinkableSystem[]>('/api/v2/architecture/systems/linkable'),
    enabled: Boolean(shareBatch || shareTarget),
  });
  const shareKeyword = shareSearch.trim().toLowerCase();
  const shareOptions = shareBatch || shareTarget ? (linkableSystems?.length ? linkableSystems : systems)
    .filter(s => shareBatch ? shareBatch.items.some(item => item.owner_system_id !== s.id) : s.id !== shareTarget?.ownerSystemId)
    .filter(s => !shareKeyword || s.name.toLowerCase().includes(shareKeyword) || s.code.toLowerCase().includes(shareKeyword)) : [];

  function clearSelection() {
    setSelected(new Map());
    setFailures([]);
  }

  function removeSelection(ids: string[]) {
    const removed = new Set(ids);
    setFailures(old => old.filter(f => !removed.has(f.id)));
    setSelected(old => {
      const next = new Map(old);
      for (const id of removed) next.delete(id);
      return next;
    });
  }

  function resetFilterPage() {
    clearSelection();
    setPage(1);
  }

  const batchMut = useMutation({
    mutationFn: async (plan: BatchPlan) => {
      const result: BatchResult = { succeeded: [], failed: [] };
      const ids = plan.items.map(item => item.id);
      const sharing = plan.action === 'share' ? {
        share_all: shareAll, shared_system_ids: shareAll ? [] : shareSelectedIds,
      } : {};
      // Keep cross-page selections together in the UI and respect the API's
      // per-request limit. Never resubmit a completed batch on retry.
      for (let i = 0; i < ids.length; i += 200) {
        try {
          const part = await apiFetch<BatchResult>(`/api/v2/architecture/pool/batch-${plan.action}`, {
            method: 'POST',
            body: JSON.stringify({ kind: plan.kind, asset_ids: ids.slice(i, i + 200), ...sharing }),
          });
          result.succeeded.push(...part.succeeded);
          result.failed.push(...part.failed);
        } catch (error) {
          if (i === 0) throw error;
          const reason = error instanceof Error ? error.message : '批量请求未完成';
          result.failed.push(...ids.slice(i).map((id, index) => ({ id, reason: index < 200 ? reason : '尚未提交' })));
          break;
        }
      }
      return result;
    },
    onSuccess: ({ succeeded, failed }, plan) => {
      removeSelection(succeeded);
      setBatch(null);
      setFailures(failed);
      const skipped = plan.skipped.length;
      const message = `${plan.action === 'delete' ? '批量删除' : '批量分享'}成功 ${succeeded.length} 项`
        + (failed.length ? `，失败 ${failed.length} 项` : '') + (skipped ? `，跳过 ${skipped} 项` : '');
      if (failed.length) toast.warning(message);
      else toast.success(message);
      qc.invalidateQueries({ queryKey: ['arch-pool'] });
      qc.invalidateQueries({ queryKey: ['arch-canvas'] });
      if (plan.action === 'delete') qc.invalidateQueries({ queryKey: ['arch-systems'] });
    },
    onError: (error: Error) => toast.error(error.message),
  });

  function closeActionSheet() {
    if (batchMut.isPending || deleteMut.isPending || actionMut.isPending) return;
    setBatch(null);
    setShareTarget(null);
    setDeleteTarget(null);
  }

  const actionMut = useMutation({
    mutationFn: ({
      kind,
      id,
      action,
      allocation_mode,
      share_all,
      shared_system_ids,
    }: {
      kind: 'hosts' | 'middlewares' | 'storages' | 'externals';
      id: string;
      action: string;
      allocation_mode?: string;
      share_all?: boolean;
      shared_system_ids?: string[];
    }) =>
      apiFetch(`/api/v2/architecture/pool/${kind}/${id}/action`, {
        method: 'POST',
        body: JSON.stringify({ action, allocation_mode, share_all, shared_system_ids }),
      }),
    onSuccess: (_res, vars) => {
      toast.success(vars.action === 'set_share' ? '资源分享范围已更新' : '资源状态已更新');
      if (vars.action === 'set_share') setShareTarget(null);
      if (vars.action === 'retire') removeSelection([vars.id]);
      qc.invalidateQueries({ queryKey: ['arch-pool'] });
      qc.invalidateQueries({ queryKey: ['arch-canvas'] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const openShareDrawer = (
    kind: ShareTarget['kind'],
    item: {
      id: string;
      owner_system_id?: string | null;
      owner_system_name?: string;
      allocation_mode: 'exclusive' | 'shared';
      shared_system_ids?: string[];
      allocated_to?: Array<{ system_id: string }>;
    },
    label: string,
  ) => {
    const usedOtherSystemIds = Array.from(
      new Set(
        (item.allocated_to || [])
          .map((r) => r.system_id)
          .filter((sid) => sid && sid !== item.owner_system_id),
      ),
    );
    setShareTarget({
      kind,
      id: item.id,
      label,
      ownerSystemId: item.owner_system_id || null,
      ownerSystemName: item.owner_system_name || '未指定归属（全局）',
      usedOtherSystemIds,
    });
    setShareAll(item.allocation_mode === 'shared');
    setShareSelectedIds([...new Set([...(item.shared_system_ids || []), ...usedOtherSystemIds])]);
    setShareSearch('');
  };

  const deleteMut = useMutation({
    mutationFn: ({ kind, id }: { kind: 'hosts' | 'middlewares' | 'storages' | 'externals'; id: string }) =>
      apiFetch(`/api/v2/architecture/pool/${kind}/${id}`, { method: 'DELETE' }),
    onSuccess: (_res, vars) => {
      toast.success('资源已从生产资源池删除');
      removeSelection([vars.id]);
      setDeleteTarget(null);
      qc.invalidateQueries({ queryKey: ['arch-pool'] });
      qc.invalidateQueries({ queryKey: ['arch-canvas'] });
      qc.invalidateQueries({ queryKey: ['arch-systems'] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const updateExternalMut = useMutation({
    mutationFn: ({
      id,
      payload,
    }: {
      id: string;
      payload: {
        peer_system_name: string;
        direction: 'downstream' | 'upstream' | 'bidirectional';
        peer_ips: string[];
        peer_ports: string[];
      };
    }) =>
      apiFetch<ArchExternalSystem>(`/api/v2/architecture/pool/externals/${id}`, {
        method: 'PUT',
        body: JSON.stringify(payload),
      }),
    onSuccess: () => {
      toast.success('外部系统信息已更新');
      setEditExternalTarget(null);
      qc.invalidateQueries({ queryKey: ['arch-pool'] });
      qc.invalidateQueries({ queryKey: ['arch-canvas'] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const openDeleteSheet = (
    kind: 'hosts' | 'middlewares' | 'storages' | 'externals',
    kindLabel: string,
    item: PoolItem,
    label: string,
  ) => {
    setDeleteTarget({
      kind,
      kindLabel,
      id: item.id,
      label,
      ownerSystemName: item.owner_system_name || '全局（未指定归属）',
      allocatedSystemNames: allocatedNames(item),
    });
  };

  const openEditExternal = (ext: ArchExternalSystem) => {
    setEditExternalTarget(ext);
    setExtEditForm({
      peer_system_name: ext.peer_system_name,
      direction: ext.direction || 'downstream',
      peer_ips_text: (ext.peer_ips || []).join('\n'),
      peer_ports_text: (ext.peer_ports || []).join(', '),
    });
  };

  const createMut = useMutation({
    mutationFn: async () => {
      if (manualKind === 'host') {
        return apiFetch('/api/v2/architecture/pool/hosts', { method: 'POST', body: JSON.stringify({ ...hostForm, resource_type: 'vm', owner_system_id: hostForm.owner_system_id || null }) });
      }
      if (manualKind === 'container') {
        return apiFetch('/api/v2/architecture/pool/hosts', { method: 'POST', body: JSON.stringify({ ...containerForm, resource_type: 'container', owner_system_id: containerForm.owner_system_id || null }) });
      }
      if (manualKind === 'middleware') {
        return apiFetch('/api/v2/architecture/pool/middlewares', {
          method: 'POST',
          body: JSON.stringify({
            ...mwForm,
            endpoints: mwForm.endpoints.split(',').map((s) => s.trim()).filter(Boolean),
            owner_system_id: mwForm.owner_system_id || null,
          }),
        });
      }
      return apiFetch('/api/v2/architecture/pool/storages', { method: 'POST', body: JSON.stringify({ ...stgForm, owner_system_id: stgForm.owner_system_id || null }) });
    },
    onSuccess: () => {
      toast.success('资源已录入生产资源池');
      qc.invalidateQueries({ queryKey: ['arch-pool'] });
      setManualOpen(false);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const summary = pool?.summary;
  const sysOptions = [{ value: '', label: '全部业务系统' }, ...systems.map((s) => ({ value: s.id, label: s.name }))];
  const editableSysOpts = [{ value: '', label: '未指定归属（全局游离）' }, ...systems.filter((s) => s.can_edit).map((s) => ({ value: s.id, label: s.name }))];

  const filteredCounts = {
    hosts: pool?.filtered_counts?.hosts ?? pool?.hosts.length ?? 0,
    containers: pool?.filtered_counts?.containers ?? pool?.containers?.length ?? 0,
    middlewares: pool?.filtered_counts?.middlewares ?? pool?.middlewares.length ?? 0,
    storages: pool?.filtered_counts?.storages ?? pool?.storages.length ?? 0,
    externals: pool?.filtered_counts?.externals ?? pool?.externals?.length ?? 0,
  };
  const serverPagination = pool?.pagination;
  const serverPagedForTab = Boolean(serverPagination && (serverPagination.kind === null || serverPagination.kind === subTab));
  const totalItems = serverPagedForTab ? serverPagination!.total : filteredCounts[subTab];
  const totalPages = serverPagedForTab ? serverPagination!.total_pages : Math.max(1, Math.ceil(totalItems / pageSize));
  const safePage = serverPagedForTab ? serverPagination!.page : Math.min(page, totalPages);

  useEffect(() => {
    if (!isPlaceholderData && serverPagedForTab && serverPagination && serverPagination.page !== page) {
      setPage(serverPagination.page);
    }
  }, [isPlaceholderData, serverPagedForTab, serverPagination, page]);

  const sliceIfUnpaged = <T,>(items: T[]): T[] =>
    serverPagedForTab ? items : items.slice((safePage - 1) * pageSize, safePage * pageSize);

  const visibleHosts = sliceIfUnpaged(pool?.hosts || []);
  const visibleContainers = sliceIfUnpaged(pool?.containers || []);
  const visibleMiddlewares = sliceIfUnpaged(pool?.middlewares || []);
  const visibleStorages = sliceIfUnpaged(pool?.storages || []);
  const visibleExternals = sliceIfUnpaged(pool?.externals || []);
  const visibleItems: PoolItem[] = {
    hosts: visibleHosts, containers: visibleContainers, middlewares: visibleMiddlewares,
    storages: visibleStorages, externals: visibleExternals,
  }[subTab];
  const canShare = (item: PoolItem) => (canManagePool || hasPerm('arch:edit')) && (item.can_share ?? canEditAny);
  const canDelete = (item: PoolItem) => isAdmin && item.can_delete !== false;
  const selectable = (item: PoolItem) => canShare(item) || canDelete(item);
  const pageChoices = visibleItems.filter(selectable);
  const checkedOnPage = pageChoices.filter(item => selected.has(item.id)).length;
  const busy = batchMut.isPending || actionMut.isPending || deleteMut.isPending || isPlaceholderData;

  function selectItems(items: PoolItem[], checked: boolean) {
    if (!checked) return removeSelection(items.map(item => item.id));
    setSelected(old => {
      const next = new Map(old);
      for (const item of items) next.set(item.id, item);
      return next;
    });
  }

  const selectPage = (
    <th scope="col" className="w-9 py-2 pr-2">
      <input type="checkbox" aria-label="全选本页" title="全选本页可操作资源"
        className="ml-1 block h-4 w-4 cursor-pointer accent-[var(--brand-blue)] disabled:cursor-not-allowed"
        disabled={busy || !pageChoices.length}
        checked={checkedOnPage > 0 && checkedOnPage === pageChoices.length}
        ref={el => { if (el) el.indeterminate = checkedOnPage > 0 && checkedOnPage < pageChoices.length; }}
        onChange={event => selectItems(pageChoices, event.target.checked)} />
    </th>
  );
  function selectCell(item: PoolItem) {
    return (
      <td className="w-9 py-2 pr-2">
        <input type="checkbox" aria-label={`选择 ${itemName(item)}`}
          title={selectable(item) ? itemLabel(item) : '没有可执行的批量操作'}
          className="ml-1 block h-4 w-4 cursor-pointer accent-[var(--brand-blue)] disabled:cursor-not-allowed"
          disabled={busy || (!selectable(item) && !selected.has(item.id))}
          checked={selected.has(item.id)}
          onChange={event => selectItems([item], event.target.checked)} />
      </td>
    );
  }

  // Use fresh row metadata after refetching a page. Other pages keep their
  // selected snapshots until the server rechecks the submitted IDs.
  const pageById = new Map(visibleItems.map(item => [item.id, item]));
  const chosen = Array.from(selected.values(), item => pageById.get(item.id) ?? item);
  function planBatch(action: BatchPlan['action']): BatchPlan {
    const plan: BatchPlan = { action, kind: subTab, items: [], skipped: [] };
    for (const item of chosen) {
      let reason = '';
      if (action === 'share') {
        if (!canShare(item)) reason = '无分享权限';
      } else if (!canDelete(item)) reason = '无删除权限';
      else {
        const names = allocatedNames(item);
        if (names.length) reason = `正在使用（${names.join('、')}）`;
      }
      if (reason) plan.skipped.push({ item, reason });
      else plan.items.push(item);
    }
    return plan;
  }
  const toShare = planBatch('share');
  const toDelete = planBatch('delete');

  const pageNumbers = useMemo(() => {
    const start = Math.max(1, safePage - 2);
    const end = Math.min(totalPages, start + 4);
    const adjStart = Math.max(1, end - 4);
    return Array.from({ length: end - adjStart + 1 }, (_, i) => adjStart + i);
  }, [safePage, totalPages]);

  const subTabUnitMap: Record<PoolKind, string> = {
    hosts: '台虚机/主机',
    containers: '个容器实例',
    middlewares: '个中间件集群',
    storages: '条共享/容器存储',
    externals: '条外部系统关系',
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden">
      <div className="grid shrink-0 grid-cols-2 gap-3 lg:grid-cols-5">
        <Card className="lg-card p-3.5">
          <div className="text-xs text-[var(--text-subtle)]">生产虚机（可用 / 总计）</div>
          <div className="mt-1 text-xl font-semibold text-[var(--text)]">
            <span className="text-[var(--brand-blue)]">{summary?.host_available ?? 0}</span>
            <span className="mx-1 text-sm text-[var(--text-subtle)]">/</span>
            <span>{summary?.host_total ?? 0}</span>
          </div>
        </Card>
        <Card className="lg-card p-3.5">
          <div className="text-xs text-[var(--text-subtle)]">容器实例（可用 / 总计）</div>
          <div className="mt-1 text-xl font-semibold text-[var(--text)]">
            <span className="text-[var(--brand-teal)]">{summary?.container_available ?? 0}</span>
            <span className="mx-1 text-sm text-[var(--text-subtle)]">/</span>
            <span>{summary?.container_total ?? 0}</span>
          </div>
        </Card>
        <Card className="lg-card p-3.5">
          <div className="text-xs text-[var(--text-subtle)]">中间件集群（可用 / 总计）</div>
          <div className="mt-1 text-xl font-semibold text-[var(--text)]">
            <span className="text-[var(--brand-teal)]">{summary?.mw_available ?? 0}</span>
            <span className="mx-1 text-sm text-[var(--text-subtle)]">/</span>
            <span>{summary?.mw_total ?? 0}</span>
          </div>
        </Card>
        <Card className="lg-card p-3.5">
          <div className="text-xs text-[var(--text-subtle)]">共享存储（NFS）</div>
          <div className="mt-1 text-xl font-semibold text-[var(--text)]">{summary?.storage_total ?? 0}</div>
        </Card>
        <Card className="lg-card p-3.5">
          <div className="text-xs text-[var(--text-subtle)]">疑似下线待核销</div>
          <div className="mt-1 text-xl font-semibold text-[var(--brand-red)]">{summary?.missing_count ?? 0}</div>
        </Card>
      </div>

      <Card className="lg-card flex min-h-0 flex-1 flex-col overflow-hidden p-3.5">
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <div className="relative min-w-[220px] flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-[var(--text-subtle)]" />
            <Input value={q} onChange={(e) => { setQ(e.target.value); resetFilterPage(); }} placeholder="搜索主机名 / 服务名 / IP / CIID / 中间件…" className="pl-8" />
          </div>
          <div className="w-44">
            <NativeSelect value={ownerFilter} onChange={(e) => { setOwnerFilter(e.target.value); resetFilterPage(); }}>
              {sysOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </NativeSelect>
          </div>
          <div className="w-40">
            <NativeSelect value={allocFilter} onChange={(e) => { setAllocFilter(e.target.value); resetFilterPage(); }}>
              <option value="all">全部状态</option>
              <option value="available">未分配</option>
              <option value="allocated">已分配</option>
              <option value="missing">疑似下线标红</option>
            </NativeSelect>
          </div>
          {canEditAny && (
            <>
              <Button variant="outline" size="sm" onClick={() => setManualOpen(true)}>
                <Plus className="h-3.5 w-3.5" />手工录入
              </Button>
              <Button size="sm" onClick={onOpenImport}>
                <Upload className="h-3.5 w-3.5" />导入台账 Excel
              </Button>
            </>
          )}
        </div>

        <SlidingSegmented
          variant="underline"
          className="mt-3 shrink-0"
          value={subTab}
          onChange={(next) => {
            setSubTab(next as PoolKind);
            resetFilterPage();
          }}
          options={[
            { id: 'hosts', label: `虚机/主机 (${filteredCounts.hosts})` },
            { id: 'containers', label: `容器实例 (${filteredCounts.containers})` },
            { id: 'middlewares', label: `中间件集群 (${filteredCounts.middlewares})` },
            { id: 'storages', label: `共享存储 (${filteredCounts.storages})` },
            { id: 'externals', label: `外部系统 (${filteredCounts.externals})` },
          ]}
        />

        {chosen.length > 0 && (
          <div className="mt-2 flex shrink-0 flex-wrap items-center gap-2 rounded-xl bg-[var(--brand-blue-soft)] px-3 py-1.5 text-xs">
            <span className="font-semibold tabular-nums text-[var(--brand-blue)]" role="status">已选 {chosen.length} 项</span>
            {checkedOnPage !== chosen.length && !isPlaceholderData && <span>本页 {checkedOnPage} 项</span>}
            {isAdmin && toDelete.skipped.length > 0 && (
              <span className="text-[var(--text-muted)]">{toDelete.skipped.length} 项不可删除</span>
            )}
            <Button size="sm" variant="ghost" disabled={batchMut.isPending} onClick={clearSelection}>清空选择</Button>
            <div className="ml-auto flex gap-2">
              {toShare.items.length > 0 && (
                <Button size="sm" disabled={busy} onClick={() => {
                  setShareAll(false);
                  setShareSelectedIds([]);
                  setShareSearch('');
                  setBatch(toShare);
                }}>
                  <Share2 className="h-3.5 w-3.5" />批量分享
                </Button>
              )}
              {isAdmin && (
                <Button size="sm" variant="outline" className="text-[var(--brand-red)]"
                  disabled={busy || !toDelete.items.length} onClick={() => setBatch(toDelete)}>
                  <Trash2 className="h-3.5 w-3.5" />批量删除
                </Button>
              )}
            </div>
          </div>
        )}
        {failures.length > 0 && (
          <ul role="alert" className="mt-1 max-h-24 shrink-0 overflow-auto rounded-lg bg-[var(--danger-soft)] px-3 py-2 text-xs text-[var(--brand-red)]">
            {failures.map(f => {
              const item = selected.get(f.id);
              return item && <li key={f.id}>{itemLabel(item)} · {f.reason}</li>;
            })}
          </ul>
        )}

        {isLoading ? (
          <div className="flex flex-1 items-center justify-center py-10 text-xs text-[var(--text-subtle)]">正在加载生产资源池…</div>
        ) : (subTab === 'hosts' || subTab === 'containers') ? (
          (() => {
            const isContainer = subTab === 'containers';
            const rows = isContainer ? visibleContainers : visibleHosts;
            const nowrap = isContainer ? ' whitespace-nowrap' : '';
            return (
              <div className="mt-2 min-h-0 flex-1 overflow-auto">
                <table className="w-full text-left text-xs">
                  <thead className="sticky top-0 z-10 bg-[#e9f1fb]/90 backdrop-blur-md dark:bg-slate-900/85">
                    <tr className="border-b border-[var(--border)] text-[var(--text-subtle)] whitespace-nowrap">
                      {selectPage}
                      <th className="py-2 pr-3">{isContainer ? '服务名 / CIID' : '主机名 / CIID'}</th>
                      <th className="py-2 pr-3">{isContainer ? '容器 IP' : '业务 IP / 管理 IP'}</th>
                      <th className="py-2 pr-3">{isContainer ? '安全域 / 网络' : '规格套餐'}</th>
                      <th className="py-2 pr-3">导入归属系统</th>
                      <th className="py-2 pr-3">分配状态</th>
                      <th className="py-2 text-right">操作</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border)]">
                    {rows.map((h) => (
                      <tr key={h.id} className={selected.has(h.id) ? 'bg-[var(--brand-blue-soft)]/60' : h.status === 'missing_suspected' ? 'bg-[var(--danger-soft)]/50' : ''}>
                        {selectCell(h)}
                        <td className="py-2 pr-3">
                          <div className="font-medium text-[var(--text)]">{h.host_name}</div>
                          <div className="font-mono text-[11px] text-[var(--text-subtle)]">{h.ciid}</div>
                        </td>
                        {isContainer ? (
                          <>
                            <td className="py-2 pr-3 font-mono text-[11px] whitespace-nowrap">{h.service_ip || '-'}</td>
                            <td className="py-2 pr-3 text-[11px] whitespace-nowrap">
                              <div>{h.area_name || '-'}</div>
                              <div className="font-mono text-[var(--text-subtle)]">{h.cluster || ''}</div>
                            </td>
                          </>
                        ) : (
                          <>
                            <td className="py-2 pr-3 font-mono text-[11px]">
                              <div>{h.service_ip || '-'}</div>
                              <div className="text-[var(--text-subtle)]">{h.manage_ip || ''}</div>
                            </td>
                            <td className="py-2 pr-3">{h.setmeal || '-'}</td>
                          </>
                        )}
                        <td className={`py-2 pr-3${nowrap}`}>{h.owner_system_name || <span className="text-[var(--text-subtle)]">全局</span>}</td>
                        <td className={`py-2 pr-3${nowrap}`}>{renderAllocationState(h)}</td>
                        <td className={`py-2 text-right${nowrap}`}>
                          <div className={`inline-flex gap-1${nowrap}`}>
                            {canShare(h) && (
                              <Button
                                variant="outline"
                                size="sm"
                                className={isContainer ? 'whitespace-nowrap' : undefined}
                                onClick={() => openShareDrawer('hosts', h, `${h.host_name}${h.service_ip ? ` (${h.service_ip})` : ''}`)}
                              >
                                <Share2 className="h-3 w-3" />分享
                              </Button>
                            )}
                            {canEditAny && h.status === 'missing_suspected' && (
                              <>
                                <Button variant="ghost" size="sm" onClick={() => actionMut.mutate({ kind: 'hosts', id: h.id, action: 'restore' })}>
                                  <RotateCcw className="h-3 w-3" />恢复
                                </Button>
                                <Button variant="danger" size="sm" onClick={() => actionMut.mutate({ kind: 'hosts', id: h.id, action: 'retire' })}>
                                  <Trash2 className="h-3 w-3" />确认下线
                                </Button>
                              </>
                            )}
                            {canDelete(h) && (
                              <Button
                                variant="ghost"
                                size="sm"
                                className={`${isContainer ? 'whitespace-nowrap ' : ''}text-[var(--brand-red)] hover:bg-[var(--danger-soft)]/70 hover:text-[var(--brand-red)]`}
                                onClick={() => openDeleteSheet('hosts', isContainer ? '容器实例' : '虚机/主机', h, `${h.host_name}${h.service_ip ? ` (${h.service_ip})` : ''}`)}
                              >
                                <Trash2 className="h-3 w-3" />删除
                              </Button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                    {rows.length === 0 && (
                      <tr><td colSpan={7} className="py-8 text-center text-[var(--text-subtle)]">{isContainer ? '暂无符合条件的容器资源' : '暂无符合条件的虚机资源'}</td></tr>
                    )}
                  </tbody>
                </table>
              </div>
            );
          })()
        ) : null}

        {!isLoading && subTab === 'middlewares' && (
          <div className="mt-2 min-h-0 flex-1 overflow-auto">
            <table className="w-full text-left text-xs">
              <thead className="sticky top-0 z-10 bg-[#e9f1fb]/90 backdrop-blur-md dark:bg-slate-900/85">
                <tr className="border-b border-[var(--border)] text-[var(--text-subtle)]">
                  {selectPage}
                  <th className="py-2 pr-3">类型 / 服务名</th>
                  <th className="py-2 pr-3">访问地址</th>
                  <th className="py-2 pr-3">架构 / 套餐</th>
                  <th className="py-2 pr-3">分配状态</th>
                  <th className="py-2 text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border)]">
                {visibleMiddlewares.map((m) => (
                  <tr key={m.id} className={selected.has(m.id) ? 'bg-[var(--brand-blue-soft)]/60' : m.status === 'missing_suspected' ? 'bg-[var(--danger-soft)]/50' : ''}>
                    {selectCell(m)}
                    <td className="py-2 pr-3">
                      <div className="flex items-center gap-1.5">
                        <Badge tone="neutral">{m.mw_type}</Badge>
                        <span className="font-medium text-[var(--text)]">{m.name}</span>
                      </div>
                      <div className="mt-0.5 text-[11px] text-[var(--text-subtle)]">{m.display_name}</div>
                    </td>
                    <td className="py-2 pr-3 font-mono text-[11px]">{m.endpoints.slice(0, 2).join(', ') || '-'}{m.endpoints.length > 2 ? ` +${m.endpoints.length - 2}` : ''}</td>
                    <td className="py-2 pr-3">{m.architecture || '-'} {m.setmeal ? `· ${m.setmeal}` : ''}</td>
                    <td className="py-2 pr-3">{renderAllocationState(m)}</td>
                    <td className="py-2 text-right">
                      <div className="inline-flex gap-1">
                        {canShare(m) && (
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => openShareDrawer('middlewares', m, `${m.mw_type} / ${m.name}`)}
                          >
                            <Share2 className="h-3 w-3" />分享
                          </Button>
                        )}
                        {canEditAny && m.status === 'missing_suspected' && (
                          <Button variant="danger" size="sm" onClick={() => actionMut.mutate({ kind: 'middlewares', id: m.id, action: 'retire' })}>
                            确认下线
                          </Button>
                        )}
                        {canDelete(m) && (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="text-[var(--brand-red)] hover:bg-[var(--danger-soft)]/70 hover:text-[var(--brand-red)]"
                            onClick={() => openDeleteSheet('middlewares', '中间件集群', m, `${m.mw_type} / ${m.name}`)}
                          >
                            <Trash2 className="h-3 w-3" />删除
                          </Button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
                {visibleMiddlewares.length === 0 && (
                  <tr><td colSpan={6} className="py-8 text-center text-[var(--text-subtle)]">暂无中间件集群数据</td></tr>
                )}
              </tbody>
            </table>
          </div>
        )}

        {!isLoading && subTab === 'storages' && (
          <div className="mt-2 min-h-0 flex-1 overflow-auto">
            <table className="w-full text-left text-xs">
              <thead className="sticky top-0 z-10 bg-[#e9f1fb]/90 backdrop-blur-md dark:bg-slate-900/85">
                <tr className="border-b border-[var(--border)] text-[var(--text-subtle)] whitespace-nowrap">
                  {selectPage}
                  <th className="py-2 pr-3">路径 / PVC 名称</th>
                  <th className="py-2 pr-3">本地挂载目录 / 关联服务</th>
                  <th className="py-2 pr-3">容量</th>
                  <th className="py-2 pr-3">分配状态</th>
                  <th className="py-2 text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border)]">
                {visibleStorages.map((s) => (
                  <tr key={s.id} className={selected.has(s.id) ? 'bg-[var(--brand-blue-soft)]/60' : ''}>
                    {selectCell(s)}
                    <td className="py-2 pr-3 font-mono text-[11px] whitespace-nowrap">
                      <div className="flex items-center gap-1.5">
                        <Badge tone={s.storage_type === 'pvc' ? 'accent' : 'neutral'}>{(s.storage_type || 'nfs').toUpperCase()}</Badge>
                        <span>{s.nfs_direct_name}</span>
                      </div>
                    </td>
                    <td className="py-2 pr-3 font-mono text-[11px]">
                      {s.storage_type === 'pvc'
                        ? (s.mount_hosts?.length ? `关联服务: ${s.mount_hosts.map((m) => m.host_name).filter(Boolean).join(', ')}` : '-')
                        : (s.local_dir || '-')}
                    </td>
                    <td className="py-2 pr-3 whitespace-nowrap">{s.nfs_size || '-'}</td>
                    <td className="py-2 pr-3 whitespace-nowrap">{renderAllocationState(s)}</td>
                    <td className="py-2 text-right whitespace-nowrap">
                      <div className="inline-flex gap-1 whitespace-nowrap">
                        {canShare(s) && (
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => openShareDrawer('storages', s, s.nfs_direct_name)}
                          >
                            <Share2 className="h-3 w-3" />分享
                          </Button>
                        )}
                        {s.status === 'missing_suspected' && canEditAny && (
                          <Button variant="danger" size="sm" onClick={() => actionMut.mutate({ kind: 'storages', id: s.id, action: 'retire' })}>确认下线</Button>
                        )}
                        {canDelete(s) && (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="whitespace-nowrap text-[var(--brand-red)] hover:bg-[var(--danger-soft)]/70 hover:text-[var(--brand-red)]"
                            onClick={() => openDeleteSheet('storages', '共享存储', s, s.nfs_direct_name)}
                          >
                            <Trash2 className="h-3 w-3" />删除
                          </Button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
                {visibleStorages.length === 0 && (
                  <tr><td colSpan={6} className="py-8 text-center text-[var(--text-subtle)]">暂无存储资源数据</td></tr>
                )}
              </tbody>
            </table>
          </div>
        )}

        {!isLoading && subTab === 'externals' && (
          <div className="mt-2 min-h-0 flex-1 overflow-auto">
            <table className="w-full text-left text-xs">
              <thead className="sticky top-0 z-10 bg-[#e9f1fb]/90 backdrop-blur-md dark:bg-slate-900/85">
                <tr className="border-b border-[var(--border)] text-[var(--text-subtle)]">
                  {selectPage}
                  <th className="py-2 pr-3">对端系统名称</th>
                  <th className="py-2 pr-3">方向</th>
                  <th className="py-2 pr-3">对端 IP 数 / 端口</th>
                  <th className="py-2 pr-3">归属系统</th>
                  <th className="py-2 pr-3">分配状态</th>
                  <th className="py-2 text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border)]">
                {visibleExternals.map((ext) => {
                  const canEditExt = ext.can_edit ?? (canManagePool || systems.some((s) => s.id === ext.owner_system_id && s.can_edit));
                  const canDeleteExt = canDelete(ext);
                  return (
                  <tr key={ext.id} className={selected.has(ext.id) ? 'bg-[var(--brand-blue-soft)]/60' : ''}>
                    {selectCell(ext)}
                    <td className="py-2 pr-3 font-medium text-[var(--text)]">{ext.peer_system_name}</td>
                    <td className="py-2 pr-3">{ext.direction === 'bidirectional' ? '双向' : ext.direction === 'upstream' ? '上游' : '下游'}</td>
                    <td className="py-2 pr-3 font-mono text-[11px]">
                      <div>{ext.peer_ips.slice(0, 2).join(', ') || '-'}{ext.peer_ips.length > 2 ? ` +${ext.peer_ips.length - 2}` : ''}</div>
                      <div className="text-[var(--text-subtle)]">{ext.peer_ips.length} 个 IP · {ext.peer_ports.join(', ') || '-'}</div>
                    </td>
                    <td className="py-2 pr-3">{ext.owner_system_name || '-'}</td>
                    <td className="py-2 pr-3">{renderAllocationState(ext)}</td>
                    <td className="py-2 text-right whitespace-nowrap">
                      <div className="inline-flex gap-1 whitespace-nowrap">
                        {canShare(ext) && (
                          <Button variant="outline" size="sm"
                            onClick={() => openShareDrawer('externals', ext, ext.peer_system_name)}>
                            <Share2 className="h-3 w-3" />分享
                          </Button>
                        )}
                        {canEditExt && (
                          <Button variant="outline" size="sm" onClick={() => openEditExternal(ext)}>
                            <Pencil className="h-3 w-3" />编辑
                          </Button>
                        )}
                        {ext.status === 'missing_suspected' && canEditExt && canEditAny && (
                          <Button variant="danger" size="sm" onClick={() => actionMut.mutate({ kind: 'externals', id: ext.id, action: 'retire' })}>确认下线</Button>
                        )}
                        {canDeleteExt && (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="text-[var(--brand-red)] hover:bg-[var(--danger-soft)]/70 hover:text-[var(--brand-red)]"
                            onClick={() => openDeleteSheet('externals', '外部系统', ext, ext.peer_system_name)}
                          >
                            <Trash2 className="h-3 w-3" />删除
                          </Button>
                        )}
                      </div>
                    </td>
                  </tr>
                  );
                })}
                {visibleExternals.length === 0 && (
                  <tr><td colSpan={7} className="py-8 text-center text-[var(--text-subtle)]">暂无外部系统访问关系数据</td></tr>
                )}
              </tbody>
            </table>
          </div>
        )}

        {!isLoading && totalItems > 0 && (
          <div className="mt-2 flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-[var(--border)] pt-2.5 text-xs text-[var(--text-muted)]">
            <div className="flex items-center gap-2">
              <span>
                共 <strong className="text-[var(--text)]">{totalItems}</strong> {subTabUnitMap[subTab]} · 第 {safePage}/{totalPages} 页
              </span>
              <div className="w-28">
                <NativeSelect
                  aria-label="每页条数"
                  value={String(pageSize)}
                  onChange={(e) => {
                    setPageSize(Number(e.target.value) || 20);
                    setPage(1);
                  }}
                  className="h-7 text-xs"
                >
                  <option value="10">10 条/页</option>
                  <option value="20">20 条/页</option>
                  <option value="50">50 条/页</option>
                  <option value="100">100 条/页</option>
                </NativeSelect>
              </div>
            </div>
            <div className="flex items-center gap-1">
              <Button variant="outline" size="sm" disabled={safePage <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))} aria-label="上一页">
                <ChevronLeft className="h-3.5 w-3.5" />
              </Button>
              {pageNumbers.map((pn) => (
                <Button
                  key={pn}
                  variant={pn === safePage ? 'primary' : 'ghost'}
                  size="sm"
                  onClick={() => setPage(pn)}
                  className="min-w-7 px-2"
                >
                  {pn}
                </Button>
              ))}
              <Button variant="outline" size="sm" disabled={safePage >= totalPages} onClick={() => setPage((p) => Math.min(totalPages, p + 1))} aria-label="下一页">
                <ChevronRight className="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>
        )}
      </Card>

      <Sheet
        open={manualOpen}
        onClose={() => setManualOpen(false)}
        title="手工录入生产资源"
        footer={
          <>
            <Button variant="ghost" onClick={() => setManualOpen(false)}>取消</Button>
            <Button disabled={createMut.isPending} onClick={() => createMut.mutate()}>保存录入</Button>
          </>
        }
      >
        <div className="space-y-3">
          <Field label="资源类型">
            <NativeSelect value={manualKind} onChange={(e) => setManualKind(e.target.value as 'host' | 'container' | 'middleware' | 'storage')}>
              <option value="host">虚机 / 主机 (x86)</option>
              <option value="container">容器实例 (配额)</option>
              <option value="middleware">中间件集群 (DB / Redis / Kafka / LB 等)</option>
              <option value="storage">NFS / PVC 存储</option>
            </NativeSelect>
          </Field>
          {manualKind === 'container' && (
            <>
              <Field label="服务名" required><Input value={containerForm.host_name} onChange={(e) => setContainerForm({ ...containerForm, host_name: e.target.value })} placeholder="例如 smt-show" /></Field>
              <Field label="容器 IP" required><Input value={containerForm.service_ip} onChange={(e) => setContainerForm({ ...containerForm, service_ip: e.target.value })} placeholder="例如 19.17.112.68" /></Field>
              <Field label="网络名称"><Input value={containerForm.cluster} onChange={(e) => setContainerForm({ ...containerForm, cluster: e.target.value })} placeholder="例如 upkenet-fmncr" /></Field>
              <Field label="安全域"><Input value={containerForm.area_name} onChange={(e) => setContainerForm({ ...containerForm, area_name: e.target.value })} placeholder="例如 APP / DMZ" /></Field>
              <Field label="归属系统" required><NativeSelect value={containerForm.owner_system_id} onChange={(e) => setContainerForm({ ...containerForm, owner_system_id: e.target.value })}>{editableSysOpts.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</NativeSelect></Field>
            </>
          )}
          {manualKind === 'host' && (
            <>
              <Field label="配置项 ID (CIID)" required><Input value={hostForm.ciid} onChange={(e) => setHostForm({ ...hostForm, ciid: e.target.value })} placeholder="例如 CI019640001" /></Field>
              <Field label="主机名" required><Input value={hostForm.host_name} onChange={(e) => setHostForm({ ...hostForm, host_name: e.target.value })} placeholder="例如 app-node-01" /></Field>
              <Field label="业务 IP" required><Input value={hostForm.service_ip} onChange={(e) => setHostForm({ ...hostForm, service_ip: e.target.value })} placeholder="例如 10.88.1.10" /></Field>
              <Field label="管理 IP"><Input value={hostForm.manage_ip} onChange={(e) => setHostForm({ ...hostForm, manage_ip: e.target.value })} /></Field>
              <Field label="规格套餐"><Input value={hostForm.setmeal} onChange={(e) => setHostForm({ ...hostForm, setmeal: e.target.value })} /></Field>
              <Field label="归属系统" required><NativeSelect value={hostForm.owner_system_id} onChange={(e) => setHostForm({ ...hostForm, owner_system_id: e.target.value })}>{editableSysOpts.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</NativeSelect></Field>
            </>
          )}
          {manualKind === 'middleware' && (
            <>
              <Field label="中间件类型" required>
                <NativeSelect value={mwForm.mw_type} onChange={(e) => setMwForm({ ...mwForm, mw_type: e.target.value })}>
                  <option value="mysql">mysql 数据库</option>
                  <option value="drdb">drdb 分布式库</option>
                  <option value="oceanbase">oceanbase 数据库</option>
                  <option value="pgdb">pgdb 数据库</option>
                  <option value="redis">redis 缓存</option>
                  <option value="kafka">kafka 消息队列</option>
                  <option value="pulsar">pulsar 消息队列</option>
                  <option value="zookeeper">zookeeper 注册协调</option>
                  <option value="esdb">esdb 搜索引擎</option>
                  <option value="cdcsync">cdcsync 数据同步</option>
                </NativeSelect>
              </Field>
              <Field label="服务名称" required><Input value={mwForm.name} onChange={(e) => setMwForm({ ...mwForm, name: e.target.value })} placeholder="例如 cxeba001" /></Field>
              <Field label="访问地址（逗号分隔）"><Input value={mwForm.endpoints} onChange={(e) => setMwForm({ ...mwForm, endpoints: e.target.value })} placeholder="10.88.2.1:3306,10.88.2.2:3306" /></Field>
              <Field label="部署架构"><Input value={mwForm.architecture} onChange={(e) => setMwForm({ ...mwForm, architecture: e.target.value })} /></Field>
              <Field label="性能套餐"><Input value={mwForm.setmeal} onChange={(e) => setMwForm({ ...mwForm, setmeal: e.target.value })} placeholder="例如 16.0核64G" /></Field>
              <Field label="归属系统" required><NativeSelect value={mwForm.owner_system_id} onChange={(e) => setMwForm({ ...mwForm, owner_system_id: e.target.value })}>{editableSysOpts.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</NativeSelect></Field>
            </>
          )}
          {manualKind === 'storage' && (
            <>
              <Field label="NFS 共享路径" required><Input value={stgForm.nfs_direct_name} onChange={(e) => setStgForm({ ...stgForm, nfs_direct_name: e.target.value })} placeholder="10.88.9.1:/share_01" /></Field>
              <Field label="本地挂载目录"><Input value={stgForm.local_dir} onChange={(e) => setStgForm({ ...stgForm, local_dir: e.target.value })} /></Field>
              <Field label="容量大小"><Input value={stgForm.nfs_size} onChange={(e) => setStgForm({ ...stgForm, nfs_size: e.target.value })} /></Field>
              <Field label="归属系统" required><NativeSelect value={stgForm.owner_system_id} onChange={(e) => setStgForm({ ...stgForm, owner_system_id: e.target.value })}>{editableSysOpts.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</NativeSelect></Field>
            </>
          )}
        </div>
      </Sheet>

      <Sheet
        open={Boolean(shareTarget || shareBatch)}
        onClose={closeActionSheet}
        title={shareBatch ? '批量分享资源' : '分享资源给应用系统'}
        footer={
          <>
            <Button variant="ghost" disabled={batchMut.isPending || actionMut.isPending} onClick={closeActionSheet}>取消</Button>
            <Button
              disabled={actionMut.isPending || batchMut.isPending || Boolean(shareBatch && !shareAll && !shareSelectedIds.length)}
              onClick={() => {
                if (shareBatch) return batchMut.mutate(shareBatch);
                if (!shareTarget) return;
                actionMut.mutate({
                  kind: shareTarget.kind,
                  id: shareTarget.id,
                  action: 'set_share',
                  share_all: shareAll,
                  shared_system_ids: shareAll ? [] : shareSelectedIds,
                });
              }}
            >
              {actionMut.isPending || batchMut.isPending ? '保存中…' : '保存分享'}
            </Button>
          </>
        }
      >
        {(shareTarget || shareBatch) && (
          <fieldset className="min-w-0 space-y-3 text-xs" disabled={actionMut.isPending || batchMut.isPending}>
            {shareBatch && <BatchPreview plan={shareBatch} />}
            {shareTarget && (
              <div className="lg-well rounded-xl p-3 space-y-1">
                <div className="font-medium text-[var(--text)]">{shareTarget.label}</div>
                <div className="text-[11px] text-[var(--text-subtle)]">归属系统：{shareTarget.ownerSystemName}（默认可见可用）</div>
              </div>
            )}

            <label className="flex items-center gap-2 rounded-xl border border-[var(--accent)]/25 bg-[var(--accent-soft)]/45 px-3 py-2 font-medium text-[var(--text)] cursor-pointer">
              <input
                type="checkbox"
                checked={shareAll}
                onChange={(e) => setShareAll(e.target.checked)}
                className="accent-[var(--accent)]"
              />
              <span>分享给全部应用系统</span>
            </label>

            {!shareAll && (
              <div className="space-y-2">
                <Input
                  value={shareSearch}
                  onChange={(e) => setShareSearch(e.target.value)}
                  placeholder="搜索目标应用系统名称或编码…"
                />
                <div className="lg-well max-h-72 space-y-1 overflow-y-auto rounded-xl p-2">
                  {shareOptions.map((s) => {
                    const checked = shareSelectedIds.includes(s.id);
                    const inUse = shareTarget?.usedOtherSystemIds.includes(s.id);
                    return (
                      <label
                        key={s.id}
                        className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 hover:bg-white/45 dark:hover:bg-white/[0.06] cursor-pointer"
                      >
                        <span className="flex items-center gap-2 min-w-0">
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={inUse && checked}
                            onChange={(e) => {
                              if (e.target.checked) {
                                setShareSelectedIds((prev) => Array.from(new Set([...prev, s.id])));
                              } else {
                                setShareSelectedIds((prev) => prev.filter((id) => id !== s.id));
                              }
                            }}
                            className="accent-[var(--accent)]"
                          />
                          <span className="truncate text-[var(--text)]">{s.name}</span>
                          <span className="font-mono text-[10.5px] text-[var(--text-subtle)]">{s.code}</span>
                        </span>
                        {inUse && <Badge tone="accent">画布使用中</Badge>}
                      </label>
                    );
                  })}
                  {shareOptions.length === 0 && (
                    <div className="py-4 text-center text-[var(--text-subtle)]">{shareSearch.trim() ? '未找到匹配的应用系统' : '暂无其他应用系统可分享'}</div>
                  )}
                </div>
              </div>
            )}
          </fieldset>
        )}
      </Sheet>

      <Sheet
        open={isAdmin && Boolean(deleteTarget || deleteBatch)}
        onClose={closeActionSheet}
        title={deleteBatch ? '确认批量删除资源' : '确认删除资源'}
        footer={
          <>
            <Button variant="ghost" disabled={deleteMut.isPending || batchMut.isPending} onClick={closeActionSheet}>取消</Button>
            <Button
              variant="danger"
              disabled={!isAdmin || deleteMut.isPending || batchMut.isPending || Boolean(deleteTarget?.allocatedSystemNames.length)}
              onClick={() => {
                if (deleteBatch) return batchMut.mutate(deleteBatch);
                if (!deleteTarget) return;
                deleteMut.mutate({ kind: deleteTarget.kind, id: deleteTarget.id });
              }}
            >
              <Trash2 className="h-3.5 w-3.5" />{deleteMut.isPending || batchMut.isPending ? '删除中…' : '确认删除'}
            </Button>
          </>
        }
      >
        {deleteBatch && <div className="text-xs"><BatchPreview plan={deleteBatch} /></div>}
        {deleteTarget && (
          <div className="space-y-3 text-xs">
            <div className="lg-well space-y-1.5 rounded-xl p-3">
              <div className="flex items-center gap-2">
                <Badge tone="neutral">{deleteTarget.kindLabel}</Badge>
                <span className="font-semibold text-[var(--text)]">{deleteTarget.label}</span>
              </div>
              <div className="text-[11px] text-[var(--text-subtle)]">归属系统：{deleteTarget.ownerSystemName}</div>
            </div>
            {deleteTarget.allocatedSystemNames.length > 0 ? (
              <div className="rounded-xl border border-[var(--brand-red)]/35 bg-[var(--danger-soft)]/60 p-3 text-[var(--brand-red)]">
                该资源仍在系统「{deleteTarget.allocatedSystemNames.join('、')}」的架构图中使用，请先从画布移除后再删除。
              </div>
            ) : (
              <div className="rounded-xl border border-amber-500/30 bg-amber-500/[0.08] p-3 text-[var(--text-muted)]">
                删除后该资产将从全局生产资源池彻底移除且不可恢复（如需恢复需重新导入或手工录入）。
              </div>
            )}
          </div>
        )}
      </Sheet>

      <Sheet
        open={Boolean(editExternalTarget)}
        onClose={() => setEditExternalTarget(null)}
        title="编辑外部系统信息"
        footer={
          <>
            <Button variant="ghost" onClick={() => setEditExternalTarget(null)}>取消</Button>
            <Button
              disabled={!editExternalTarget || updateExternalMut.isPending}
              onClick={() => {
                if (!editExternalTarget) return;
                const payload = parseExternalForm(extEditForm);
                if (!payload.peer_system_name) {
                  toast.error('对端系统名称不能为空');
                  return;
                }
                updateExternalMut.mutate({ id: editExternalTarget.id, payload });
              }}
            >
              {updateExternalMut.isPending ? '保存中…' : '保存修改'}
            </Button>
          </>
        }
      >
        {editExternalTarget && (
          <div className="space-y-3 text-xs">
            <div className="lg-well rounded-xl p-3 text-[11px] text-[var(--text-subtle)]">
              归属系统：<span className="font-medium text-[var(--text)]">{editExternalTarget.owner_system_name || editExternalTarget.owner_system_id}</span>
            </div>
            <ExternalSystemFields
              form={extEditForm}
              onChange={setExtEditForm}
              namePlaceholder="例如 主渠道App网关"
              ipsRows={4}
              previewClassName="lg-well rounded-xl p-2.5"
              previewListClassName="max-h-48"
              previewLabel="对端地址预览"
            />
          </div>
        )}
      </Sheet>
    </div>
  );
}
