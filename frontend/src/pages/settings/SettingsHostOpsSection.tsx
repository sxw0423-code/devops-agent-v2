import { useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Save, Shield, Terminal, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/api/client';
import type { HostOpsActionItem, HostOpsScopeItem, ManagedHostItem } from '@/api/types';
import { ToggleSwitch } from '@/components/ui/ToggleSwitch';
import { Badge, Button, Card, Sheet } from '@/components/ui/primitives';
import {
  ChipMultiSelect,
  FormField,
  FormSection,
  ReadOnlyValue,
  SettingRow,
  TagChipInput,
  UnsavedChangesDialog,
  WellInput,
  WellSelect,
  focusFirstInvalidField,
  useRegisterUnsavedGuard,
} from '@/components/ui/form-kit';

interface ScopeDraft {
  id: string;
  name: string;
  bastion_host_id: string;
  cidrs: string[];
  allow_all_actions: boolean;
  allowed_actions: string[];
  enabled: boolean;
}

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,62}$/;
const FIELD_ORDER = ['id', 'name', 'bastion_host_id', 'cidrs'];

function scopeToDraft(item?: HostOpsScopeItem, defaultBastionId = ''): ScopeDraft {
  if (!item) {
    return {
      id: '',
      name: '',
      bastion_host_id: defaultBastionId,
      cidrs: [],
      allow_all_actions: true,
      allowed_actions: [],
      enabled: true,
    };
  }
  const isAll = (item.allowed_actions || []).includes('*');
  return {
    id: item.id,
    name: item.name,
    bastion_host_id: item.bastion_host_id,
    cidrs: [...(item.cidrs || [])],
    allow_all_actions: isAll,
    allowed_actions: isAll ? [] : [...(item.allowed_actions || [])],
    enabled: item.enabled,
  };
}

function isScopeDirty(cur: ScopeDraft, base: ScopeDraft): boolean {
  return (
    cur.id !== base.id ||
    cur.name !== base.name ||
    cur.bastion_host_id !== base.bastion_host_id ||
    cur.allow_all_actions !== base.allow_all_actions ||
    cur.enabled !== base.enabled ||
    cur.cidrs.join(',') !== base.cidrs.join(',') ||
    cur.allowed_actions.join(',') !== base.allowed_actions.join(',')
  );
}

function validateScopeField(fieldId: string, d: ScopeDraft, isNew: boolean): string {
  if (fieldId === 'id' && isNew) {
    if (!d.id.trim()) return '请填写规则标识';
    if (!SLUG_RE.test(d.id.trim())) return '请使用 2~63 位小写字母、数字、- 或 _，且以字母或数字开头';
    return '';
  }
  if (fieldId === 'name') return d.name.trim() ? '' : '请填写规则名称';
  if (fieldId === 'bastion_host_id') return d.bastion_host_id ? '' : '请选择关联的运维跳板机';
  if (fieldId === 'cidrs') return d.cidrs.length > 0 ? '' : '请至少添加一个允许访问的 IP 或网段';
  return '';
}

export function SettingsHostOpsSection({ bastions }: { bastions: ManagedHostItem[] }) {
  const qc = useQueryClient();
  const drawerBodyRef = useRef<HTMLDivElement>(null);

  const [scopeOpen, setScopeOpen] = useState(false);
  const [isNew, setIsNew] = useState(false);
  const [baseline, setBaseline] = useState<ScopeDraft>(() => scopeToDraft());
  const [draft, setDraft] = useState<ScopeDraft>(() => scopeToDraft());
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [shakeKey, setShakeKey] = useState(0);
  const [confirmCloseOpen, setConfirmCloseOpen] = useState(false);

  const { data: actions = [] } = useQuery({
    queryKey: ['host-ops-actions'],
    queryFn: () => apiFetch<HostOpsActionItem[]>('/api/v2/host-ops/actions?include_disabled=true'),
  });

  const { data: scopes = [] } = useQuery({
    queryKey: ['host-ops-scopes'],
    queryFn: () => apiFetch<HostOpsScopeItem[]>('/api/v2/host-ops/scopes'),
  });

  const dirty = useMemo(() => scopeOpen && isScopeDirty(draft, baseline), [scopeOpen, draft, baseline]);

  useRegisterUnsavedGuard('settings-hostops-scope-drawer', {
    dirty,
    title: '放弃尚未保存的修改？',
    description: '当前编辑的授权范围规则尚未保存，离开后这些改动将丢失。',
    onDiscard: () => {
      setScopeOpen(false);
      setErrors({});
    },
  });

  const toggleActionMut = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      apiFetch(`/api/v2/host-ops/actions/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled }),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['host-ops-actions'] });
      toast.success('能力启用状态已更新');
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const saveScopeMut = useMutation({
    mutationFn: (d: ScopeDraft) => {
      const allowed_actions = d.allow_all_actions ? ['*'] : d.allowed_actions;
      return apiFetch(`/api/v2/host-ops/scopes/${d.id.trim()}`, {
        method: 'PUT',
        body: JSON.stringify({
          id: d.id.trim(),
          name: d.name.trim(),
          bastion_host_id: d.bastion_host_id,
          cidrs: d.cidrs,
          allowed_actions: allowed_actions.length > 0 ? allowed_actions : ['*'],
          enabled: d.enabled,
        }),
      });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['host-ops-scopes'] });
      setScopeOpen(false);
      setErrors({});
      toast.success(isNew ? '授权范围规则已新增' : '授权范围规则已保存');
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const [deleteTarget, setDeleteTarget] = useState<HostOpsScopeItem | null>(null);
  const delScopeMut = useMutation({
    mutationFn: (id: string) => apiFetch(`/api/v2/host-ops/scopes/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['host-ops-scopes'] });
      toast.success('授权范围已删除');
    },
    onError: (e: Error) => toast.error(e.message),
  });

  function openScopeForm(item?: HostOpsScopeItem) {
    const next = scopeToDraft(item, bastions[0]?.id || '');
    setIsNew(!item);
    setBaseline(next);
    setDraft(next);
    setErrors({});
    setConfirmCloseOpen(false);
    setScopeOpen(true);
  }

  const requestClose = () => {
    if (dirty) {
      setConfirmCloseOpen(true);
      return;
    }
    setScopeOpen(false);
  };

  const patchDraft = (patch: Partial<ScopeDraft>, fieldId?: string) => {
    const next = { ...draft, ...patch };
    setDraft(next);
    if (fieldId && errors[fieldId]) {
      const msg = validateScopeField(fieldId, next, isNew);
      setErrors((prev) => {
        const copy = { ...prev };
        if (msg) copy[fieldId] = msg;
        else delete copy[fieldId];
        return copy;
      });
    }
  };

  const handleBlur = (fieldId: string) => {
    const msg = validateScopeField(fieldId, draft, isNew);
    setErrors((prev) => {
      const copy = { ...prev };
      if (msg) copy[fieldId] = msg;
      else delete copy[fieldId];
      return copy;
    });
  };

  const handleSave = () => {
    const nextErrors: Record<string, string> = {};
    for (const fid of FIELD_ORDER) {
      const msg = validateScopeField(fid, draft, isNew);
      if (msg) nextErrors[fid] = msg;
    }
    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors);
      setShakeKey((k) => k + 1);
      const firstId = FIELD_ORDER.find((id) => nextErrors[id]);
      if (firstId) window.setTimeout(() => focusFirstInvalidField(firstId, drawerBodyRef.current || document), 40);
      toast.error('请先修正标红的配置项后再保存');
      return;
    }
    saveScopeMut.mutate(draft);
  };

  const actionOptions = useMemo(() => {
    const seen = new Map<string, string>();
    for (const a of actions) {
      if (!seen.has(a.action_id)) seen.set(a.action_id, a.name);
    }
    return Array.from(seen.entries()).map(([value, label]) => ({
      value,
      label,
      description: value,
    }));
  }, [actions]);

  return (
    <div className="space-y-6">
      {/* 1. Synced HostOps Capability Catalog */}
      <div className="space-y-2.5">
        <div className="flex items-center justify-between px-0.5">
          <h3 className="text-sm font-semibold text-[var(--text)]">已同步主机运维能力目录</h3>
          {actions.length > 0 && <span className="font-mono text-[11px] text-[var(--text-subtle)]">共 {actions.length} 项</span>}
        </div>
        <Card className="overflow-hidden">
          <div className="divide-y divide-[var(--border)]/65">
            {actions.length === 0 && (
              <div className="py-10 text-center text-xs text-[var(--text-subtle)]">
                <Terminal className="mx-auto mb-2 h-5 w-5 opacity-50" />
                尚未同步运维能力目录。请先在上方录入用途含「运维跳板机」的主机，并点击「同步运维能力」。
              </div>
            )}
            {actions.map((a) => (
              <div key={a.id} className="flex flex-wrap items-start justify-between gap-3 px-4 py-3 text-xs">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-[var(--text)]">{a.name}</span>
                    <span className="font-mono text-[11px] text-[var(--text-muted)]">{a.action_id}</span>
                    <Badge tone={a.mode === 'readonly' ? 'accent' : 'warning'}>
                      {a.mode === 'readonly' ? '只读查询' : '受控变更'}
                    </Badge>
                    {(a.mode === 'mutation' || a.approval_mode !== 'none') && (
                      <Badge tone="danger">
                        仅管理员审批
                      </Badge>
                    )}
                    <Badge tone="neutral">上限 {a.max_targets} 台 · {a.timeout_seconds} 秒</Badge>
                    <Badge tone="neutral">{a.bastion_host_id}</Badge>
                  </div>
                  {a.description && <p className="text-[11px] text-[var(--text-muted)]">{a.description}</p>}
                  {a.params_schema.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 pt-0.5">
                      {a.params_schema.map((p) => (
                        <span key={p.key} className="rounded-md border border-slate-900/10 bg-white/36 px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-muted)] backdrop-blur-sm dark:border-white/12 dark:bg-white/[0.06]">
                          {p.key}:{p.type || 'string'}{p.required ? '*' : ''}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-2 pt-0.5">
                  <span className="text-[11px] text-[var(--text-subtle)]">{a.enabled ? '已启用' : '已停用'}</span>
                  <ToggleSwitch
                    size="sm"
                    ariaLabel={`启用运维能力 ${a.name}`}
                    checked={a.enabled}
                    onChange={(enabled) => toggleActionMut.mutate({ id: a.id, enabled })}
                  />
                </div>
              </div>
            ))}
          </div>
        </Card>
      </div>

      {/* 2. Scope Whitelist */}
      <div className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-3 px-0.5">
          <div>
            <h3 className="text-sm font-semibold text-[var(--text)]">主机运维网段白名单（授权范围）</h3>
            <p className="mt-0.5 text-[11px] text-[var(--text-subtle)]">
              默认拒绝所有目标 IP；只有命中已启用白名单的网段才允许通过对应跳板机执行巡检或变更。
            </p>
          </div>
          <Button size="sm" variant="outline" disabled={bastions.length === 0} onClick={() => openScopeForm()}>
            <Plus className="h-3.5 w-3.5" />
            新增授权范围
          </Button>
        </div>
        <Card className="overflow-hidden">
          <div className="divide-y divide-[var(--border)]/65">
            {scopes.length === 0 && (
              <div className="py-10 text-center text-xs text-[var(--text-subtle)]">
                <Shield className="mx-auto mb-2 h-5 w-5 opacity-50" />
                暂无网段白名单，当前默认拒绝所有主机运维调用。
              </div>
            )}
            {scopes.map((s) => (
              <div key={s.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-[var(--text)]">{s.name}</span>
                    <span className="font-mono text-[11px] text-[var(--text-subtle)]">{s.id}</span>
                    <Badge tone="accent">{s.bastion_host_id}</Badge>
                    <Badge tone={s.enabled ? 'success' : 'neutral'}>{s.enabled ? '已启用' : '已停用'}</Badge>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {(s.cidrs || []).map((cidr) => (
                      <span key={cidr} className="rounded-md border border-slate-900/10 bg-white/36 px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-muted)] backdrop-blur-sm dark:border-white/12 dark:bg-white/[0.06]">
                        {cidr}
                      </span>
                    ))}
                  </div>
                  <div className="text-[11px] text-[var(--text-subtle)]">
                    允许动作：{(s.allowed_actions || []).includes('*') ? '全部已同步动作' : (s.allowed_actions || []).join('、')}
                    {' · '}具备对应场景权限的用户均可使用
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <Button variant="ghost" size="sm" onClick={() => openScopeForm(s)}>编辑</Button>
                  <Button variant="ghost" size="icon" aria-label="删除范围" onClick={() => setDeleteTarget(s)}>
                    <Trash2 className="h-3.5 w-3.5 text-[var(--danger)]" />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        </Card>
      </div>

      <Sheet
        open={scopeOpen}
        onClose={requestClose}
        title={isNew ? '新增网段白名单规则' : `编辑授权范围 · ${baseline.name}`}
        description="仅允许访问白名单内的合法内网 IPv4 地址或网段，严禁配置 0.0.0.0/0 等过宽范围"
        widthClass="max-w-xl"
        footer={
          <div className="flex w-full items-center justify-between gap-2">
            <span className="text-[11px] text-[var(--text-subtle)]">
              {dirty ? '有尚未保存的修改' : '当前无未保存改动'}
            </span>
            <div className="flex items-center gap-2">
              <Button variant="outline" size="sm" onClick={requestClose}>取消</Button>
              <Button size="sm" disabled={saveScopeMut.isPending} onClick={handleSave}>
                <Save className="h-3.5 w-3.5" />
                {saveScopeMut.isPending ? '保存中…' : '保存范围'}
              </Button>
            </div>
          </div>
        }
      >
        <div ref={drawerBodyRef} className="space-y-4">
          <FormSection
            title="规则信息"
            description="设置规则标识、名称及关联的运维跳板机"
            icon={<Shield className="h-3.5 w-3.5" />}
          >
            <div className="grid gap-3.5 sm:grid-cols-2">
              <FormField label="规则标识（ID）" required={isNew} fieldId="id" error={errors.id} shakeKey={shakeKey}>
                {isNew ? (
                  <WellInput
                    mono
                    invalid={Boolean(errors.id)}
                    value={draft.id}
                    onChange={(e) => patchDraft({ id: e.target.value }, 'id')}
                    onBlur={() => handleBlur('id')}
                    placeholder="如 dev_app_subnet"
                  />
                ) : (
                  <ReadOnlyValue value={draft.id} />
                )}
              </FormField>

              <FormField label="规则名称" required fieldId="name" error={errors.name} shakeKey={shakeKey}>
                <WellInput
                  invalid={Boolean(errors.name)}
                  value={draft.name}
                  onChange={(e) => patchDraft({ name: e.target.value }, 'name')}
                  onBlur={() => handleBlur('name')}
                  placeholder="如 开发测试虚机网段"
                />
              </FormField>
            </div>

            <FormField label="关联运维跳板机" required fieldId="bastion_host_id" error={errors.bastion_host_id} shakeKey={shakeKey}>
              <WellSelect
                invalid={Boolean(errors.bastion_host_id)}
                value={draft.bastion_host_id}
                onChange={(e) => patchDraft({ bastion_host_id: e.target.value }, 'bastion_host_id')}
              >
                {bastions.map((b) => (
                  <option key={b.id} value={b.id}>{b.name} ({b.host})</option>
                ))}
              </WellSelect>
            </FormField>

            <SettingRow
              title="启用此授权规则"
              description="停用后，该网段下的目标主机将不再被放行"
              control={
                <ToggleSwitch
                  size="sm"
                  ariaLabel="启用此授权规则"
                  checked={draft.enabled}
                  onChange={(enabled) => patchDraft({ enabled })}
                />
              }
            />
          </FormSection>

          <FormSection
            title="允许访问的网段与动作"
            description="逐项录入目标 IP 或 CIDR 网段，并控制允许执行的运维动作"
            icon={<Terminal className="h-3.5 w-3.5" />}
          >
            <FormField
              label="目标 IP / CIDR 白名单"
              required
              fieldId="cidrs"
              error={errors.cidrs}
              shakeKey={shakeKey}
              hint="输入如 10.20.10.0/24 后按回车或逗号添加，支持批量粘贴多行网段"
            >
              <TagChipInput
                ariaLabel="目标 IP 或网段白名单"
                invalid={Boolean(errors.cidrs)}
                value={draft.cidrs}
                onChange={(cidrs) => patchDraft({ cidrs }, 'cidrs')}
                onBlur={() => handleBlur('cidrs')}
                placeholder="如 10.20.10.0/24, 10.20.11.8"
              />
            </FormField>

            <SettingRow
              title="允许该跳板机全部已同步动作"
              description="关闭后可按需勾选允许在该网段执行的具体运维能力"
              control={
                <ToggleSwitch
                  size="sm"
                  ariaLabel="允许全部已同步动作"
                  checked={draft.allow_all_actions}
                  onChange={(allow_all_actions) => patchDraft({ allow_all_actions })}
                />
              }
            />

            {!draft.allow_all_actions && (
              <FormField label="限定允许执行的动作">
                {actionOptions.length === 0 ? (
                  <p className="rounded-xl border border-slate-900/10 bg-slate-900/[0.03] px-3 py-2 text-xs text-[var(--text-subtle)] dark:border-white/10 dark:bg-white/[0.03]">尚未同步任何运维能力，请先在上方同步跳板机能力目录。</p>
                ) : (
                  <ChipMultiSelect
                    columns={2}
                    options={actionOptions}
                    value={draft.allowed_actions}
                    onChange={(allowed_actions) => patchDraft({ allowed_actions })}
                  />
                )}
              </FormField>
            )}
          </FormSection>
        </div>
      </Sheet>

      <ConfirmDialog
        open={!!deleteTarget}
        title="删除授权范围"
        targetLabel={deleteTarget ? `${deleteTarget.name} · ${deleteTarget.cidrs?.join('、') || deleteTarget.id}` : undefined}
        description="将移除此网段白名单，依赖该范围的运维操作将失去相应授权。"
        confirmLabel="确认删除"
        loading={delScopeMut.isPending}
        loadingLabel="删除中…"
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => deleteTarget && delScopeMut.mutate(deleteTarget.id, { onSuccess: () => setDeleteTarget(null) })}
      />

      <UnsavedChangesDialog
        open={confirmCloseOpen}
        title="放弃尚未保存的修改？"
        description="关闭后，刚才编辑的授权范围规则将不会保存。"
        stayLabel="继续编辑"
        leaveLabel="放弃并关闭"
        onStay={() => setConfirmCloseOpen(false)}
        onLeave={() => {
          setConfirmCloseOpen(false);
          setScopeOpen(false);
          setErrors({});
        }}
      />
    </div>
  );
}
