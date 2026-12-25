import { useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  FileKey2,
  Fingerprint,
  HeartPulse,
  KeyRound,
  Plus,
  RefreshCw,
  Save,
  Server,
  Shield,
  ShieldCheck,
  Terminal,
  Trash2,
  User,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/api/client';
import type { ManagedHostItem } from '@/api/types';
import { Badge, Button, Card, Sheet } from '@/components/ui/primitives';
import { ToggleSwitch } from '@/components/ui/ToggleSwitch';
import { cn } from '@/lib/utils';
import {
  ChipMultiSelect,
  FormField,
  FormSection,
  NumberInput,
  ReadOnlyValue,
  SecretInput,
  SettingRow,
  TagChipInput,
  UnsavedChangesDialog,
  WellInput,
  focusFirstInvalidField,
  useRegisterUnsavedGuard,
} from '@/components/ui/form-kit';
import { SettingsHostOpsSection } from '@/pages/settings/SettingsHostOpsSection';
import {
  HOST_ROLE_LABELS,
  HOST_ROLE_OPTIONS,
  HOST_VALIDATION_ORDER,
  getHostAuthPrecedence,
  hasNonDefaultHostAdvanced,
  hostDraftToPayload,
  hostItemToDraft,
  isHostDraftDirty,
  validateHostField,
  type HostFormDraft,
} from './hostsFormUtils';

export function SettingsHostsPage() {
  const qc = useQueryClient();
  const drawerBodyRef = useRef<HTMLDivElement>(null);

  const [sheetOpen, setSheetOpen] = useState(false);
  const [isNew, setIsNew] = useState(false);
  const [busyHost, setBusyHost] = useState<string | null>(null);
  const [baseline, setBaseline] = useState<HostFormDraft>(() => hostItemToDraft());
  const [draft, setDraft] = useState<HostFormDraft>(() => hostItemToDraft());
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [shakeKey, setShakeKey] = useState(0);
  const [confirmCloseOpen, setConfirmCloseOpen] = useState(false);

  const { data: items = [] } = useQuery({
    queryKey: ['settings-hosts'],
    queryFn: () => apiFetch<ManagedHostItem[]>('/api/v2/settings/hosts'),
  });

  const bastions = items.filter((h) => (h.roles || []).includes('host_ops_bastion'));
  const dirty = useMemo(() => sheetOpen && isHostDraftDirty(draft, baseline), [sheetOpen, draft, baseline]);
  const authInfo = useMemo(() => getHostAuthPrecedence(draft), [draft]);

  useRegisterUnsavedGuard('settings-hosts-drawer', {
    dirty,
    title: '放弃尚未保存的修改？',
    description: '当前编辑的主机信息尚未保存，离开后这些改动将丢失。',
    onDiscard: () => {
      setSheetOpen(false);
      setErrors({});
    },
  });

  const saveMut = useMutation({
    mutationFn: (payload: ReturnType<typeof hostDraftToPayload>) =>
      apiFetch(`/api/v2/settings/hosts/${payload.id}`, {
        method: 'PUT',
        body: JSON.stringify(payload),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['settings-hosts'] });
      qc.invalidateQueries({ queryKey: ['settings-health'] });
      setSheetOpen(false);
      setErrors({});
      toast.success(isNew ? '受控主机已新增' : '主机配置已保存');
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const [deleteTarget, setDeleteTarget] = useState<ManagedHostItem | null>(null);
  const delMut = useMutation({
    mutationFn: (id: string) => apiFetch(`/api/v2/settings/hosts/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['settings-hosts'] });
      qc.invalidateQueries({ queryKey: ['host-ops-actions'] });
      qc.invalidateQueries({ queryKey: ['host-ops-scopes'] });
      toast.success('主机已删除');
    },
    onError: (e: Error) => toast.error(e.message),
  });

  async function inspectAndTrust(host: ManagedHostItem) {
    setBusyHost(`${host.id}:trust`);
    try {
      const obs = await apiFetch<{ fingerprint: string; key_type: string }>(
        `/api/v2/settings/hosts/${host.id}/inspect-key`,
        { method: 'POST' },
      );
      await apiFetch(`/api/v2/settings/hosts/${host.id}/trust-key`, {
        method: 'POST',
        body: JSON.stringify({ fingerprint: obs.fingerprint }),
      });
      qc.invalidateQueries({ queryKey: ['settings-hosts'] });
      toast.success(`已信任主机指纹（${obs.key_type} · ${obs.fingerprint.slice(0, 22)}…）`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '获取主机指纹失败');
    } finally {
      setBusyHost(null);
    }
  }

  async function hostOpsHealthCheck(host: ManagedHostItem) {
    setBusyHost(`${host.id}:hop_health`);
    try {
      const res = await apiFetch<{ ok: boolean; error?: string; checks?: { actions_count?: number; python_version?: string } }>(
        `/api/v2/host-ops/bastions/${host.id}/health-check`,
        { method: 'POST' },
      );
      qc.invalidateQueries({ queryKey: ['settings-hosts'] });
      if (res.ok) {
        toast.success(`运维机环境正常（Python ${res.checks?.python_version || '3.9+'} · 已识别 ${res.checks?.actions_count ?? 0} 项能力）`);
      } else {
        toast.error(`环境检测未通过：${res.error || '请检查 runner.env 0600 权限与能力清单配置'}`);
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '检测运行环境失败');
    } finally {
      setBusyHost(null);
    }
  }

  async function syncHostOpsCatalog(host: ManagedHostItem) {
    setBusyHost(`${host.id}:sync`);
    try {
      const res = await apiFetch<{ ok: boolean; synced_count: number; removed_count: number }>(
        `/api/v2/host-ops/bastions/${host.id}/sync-catalog`,
        { method: 'POST' },
      );
      qc.invalidateQueries({ queryKey: ['settings-hosts'] });
      qc.invalidateQueries({ queryKey: ['host-ops-actions'] });
      toast.success(`已同步 ${res.synced_count} 项主机运维能力（清理 ${res.removed_count} 项失效配置）`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '同步运维能力失败');
    } finally {
      setBusyHost(null);
    }
  }

  function openForm(item?: ManagedHostItem) {
    const nextDraft = hostItemToDraft(item);
    setIsNew(!item);
    setBaseline(nextDraft);
    setDraft(nextDraft);
    setAdvancedOpen(item ? hasNonDefaultHostAdvanced(nextDraft) : false);
    setErrors({});
    setConfirmCloseOpen(false);
    setSheetOpen(true);
  }

  const requestCloseDrawer = () => {
    if (dirty) {
      setConfirmCloseOpen(true);
      return;
    }
    setSheetOpen(false);
  };

  const patchDraft = (patch: Partial<HostFormDraft>, fieldId?: string) => {
    const next = { ...draft, ...patch };
    setDraft(next);
    if (fieldId && errors[fieldId]) {
      const msg = validateHostField(fieldId, next, isNew);
      setErrors((prev) => {
        const copy = { ...prev };
        if (msg) copy[fieldId] = msg;
        else delete copy[fieldId];
        return copy;
      });
    }
  };

  const handleBlur = (fieldId: string) => {
    const msg = validateHostField(fieldId, draft, isNew);
    setErrors((prev) => {
      const copy = { ...prev };
      if (msg) copy[fieldId] = msg;
      else delete copy[fieldId];
      return copy;
    });
  };

  const handleSave = () => {
    const nextErrors: Record<string, string> = {};
    for (const fid of HOST_VALIDATION_ORDER) {
      const msg = validateHostField(fid, draft, isNew);
      if (msg) nextErrors[fid] = msg;
    }
    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors);
      setShakeKey((k) => k + 1);
      if (nextErrors.local_root_key_path) setAdvancedOpen(true);
      const firstId = HOST_VALIDATION_ORDER.find((id) => nextErrors[id]);
      if (firstId) {
        window.setTimeout(() => focusFirstInvalidField(firstId, drawerBodyRef.current || document), 40);
      }
      toast.error('请先修正标红的配置项后再保存');
      return;
    }
    saveMut.mutate(hostDraftToPayload(draft));
  };

  const previewEndpoint = `${draft.ssh_user.trim() || 'opsadmin'}@${draft.host.trim() || '待填写主机'}:${draft.port.trim() || '22'}`;
  const advancedSummary = [
    draft.zone.trim() || '默认区域',
    `${draft.roles.length} 项用途`,
    draft.cidr_tags.length > 0 ? `${draft.cidr_tags.length} 个标签` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-lg leading-7 font-semibold tracking-tight text-[var(--text)]">运维主机与能力目录</h2>
          <p className="mt-0.5 text-xs leading-4 text-[var(--text-muted)]">
            统一管理运维跳板机与目标主机连接信息，敏感私钥与口令均加密保存。
          </p>
        </div>
        <Button size="sm" onClick={() => openForm()}>
          <Plus className="h-4 w-4" />
          新增主机
        </Button>
      </div>

      <Card className="overflow-hidden">
        <div className="divide-y divide-[var(--border)]/65">
          {items.length === 0 && (
            <div className="py-12 text-center text-xs text-[var(--text-subtle)]">
              <Server className="mx-auto mb-2 h-6 w-6 opacity-50" />
              暂无受控 SSH 主机，点击右上角「新增主机」开始录入。
            </div>
          )}
          {items.map((h) => {
            const isBastion = (h.roles || []).includes('host_ops_bastion');
            return (
              <div key={h.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5 text-xs">
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-[var(--text)]">{h.name}</span>
                    <span className="font-mono text-[var(--text-muted)]">{h.ssh_user}@{h.host}:{h.port}</span>
                    {!h.enabled && <Badge tone="danger">已停用</Badge>}
                    {h.zone && <Badge>{h.zone}</Badge>}
                    {(h.roles || []).map((r) => (
                      <Badge key={r} tone="accent">{HOST_ROLE_LABELS[r] || r}</Badge>
                    ))}
                    {h.host_key_trusted ? (
                      <Badge tone="success"><ShieldCheck className="h-3 w-3" />指纹已信任</Badge>
                    ) : (
                      <Badge tone="warning">待信任指纹</Badge>
                    )}
                    {h.has_private_key && <Badge tone="neutral">已配私钥</Badge>}
                    {h.has_password && <Badge tone="neutral">已配口令</Badge>}
                  </div>
                  {h.cidr_tags?.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {h.cidr_tags.map((tag) => (
                        <span key={tag} className="rounded-md border border-slate-900/10 bg-white/36 px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-subtle)] backdrop-blur-sm dark:border-white/12 dark:bg-white/[0.06]">
                          {tag}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button variant="outline" size="sm" disabled={busyHost === `${h.id}:trust`} onClick={() => void inspectAndTrust(h)}>
                    <Fingerprint className="h-3 w-3" />信任指纹
                  </Button>
                  {isBastion && (
                    <>
                      <Button variant="outline" size="sm" disabled={busyHost === `${h.id}:hop_health`} onClick={() => void hostOpsHealthCheck(h)}>
                        <HeartPulse className="h-3 w-3" />检测环境
                      </Button>
                      <Button variant="outline" size="sm" disabled={busyHost === `${h.id}:sync`} onClick={() => void syncHostOpsCatalog(h)}>
                        <RefreshCw className={`h-3 w-3 ${busyHost === `${h.id}:sync` ? 'animate-spin' : ''}`} />同步运维能力
                      </Button>
                    </>
                  )}
                  <Button variant="ghost" size="sm" onClick={() => openForm(h)}>编辑</Button>
                  <Button variant="ghost" size="icon" aria-label="删除主机" onClick={() => setDeleteTarget(h)}>
                    <Trash2 className="h-3.5 w-3.5 text-[var(--danger)]" />
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      </Card>

      <SettingsHostOpsSection bastions={bastions} />

      <Sheet
        open={sheetOpen}
        onClose={requestCloseDrawer}
        title={isNew ? '新增受控主机' : `编辑主机 · ${baseline.name}`}
        description="修改主机地址或端口后，出于安全考虑会自动重置指纹信任状态"
        widthClass="max-w-xl"
        footer={
          <div className="flex w-full items-center justify-between gap-2">
            <span className="text-[11px] text-[var(--text-subtle)]">
              {dirty ? '有尚未保存的修改' : '当前无未保存改动'}
            </span>
            <div className="flex items-center gap-2">
              <Button variant="outline" size="sm" onClick={requestCloseDrawer}>取消</Button>
              <Button size="sm" disabled={saveMut.isPending} onClick={handleSave}>
                <Save className="h-3.5 w-3.5" />
                {saveMut.isPending ? '保存中…' : isNew ? '新增主机' : '保存配置'}
              </Button>
            </div>
          </div>
        }
      >
        <div ref={drawerBodyRef} className="space-y-4">
          {/* Live Connection Preview Strip */}
          <div className="lg-card-dense lg-prism overflow-hidden rounded-2xl border border-slate-900/10 bg-white/30 backdrop-blur-md dark:border-white/10 dark:bg-white/[0.04]">
            <div className="brand-bar h-0.5 w-full opacity-90" />
            <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5">
              <div className="flex min-w-0 items-center gap-2">
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg border border-[var(--accent)]/15 bg-white/52 text-[var(--accent)] shadow-[inset_0_1px_0_rgba(255,255,255,0.85)] backdrop-blur-sm dark:border-sky-400/20 dark:bg-[var(--brand-blue)]/25 dark:text-sky-300">
                  <Terminal className="h-3.5 w-3.5" />
                </span>
                <span className="truncate font-mono text-xs font-semibold text-[var(--text)]" title={previewEndpoint}>
                  {previewEndpoint}
                </span>
              </div>
              <Badge tone={authInfo.tone}>{authInfo.shortLabel}</Badge>
            </div>
          </div>

          {/* Group 1: Basic Connection */}
          <FormSection
            title="连接信息"
            description="填写主机唯一标识、访问地址与 SSH 登录账号"
            icon={<Server className="h-3.5 w-3.5" />}
          >
            <div className="grid gap-3.5 sm:grid-cols-2">
              <FormField label="主机标识（ID）" required={isNew} fieldId="id" error={errors.id} shakeKey={shakeKey}>
                {isNew ? (
                  <WellInput
                    mono
                    invalid={Boolean(errors.id)}
                    value={draft.id}
                    onChange={(e) => patchDraft({ id: e.target.value }, 'id')}
                    onBlur={() => handleBlur('id')}
                    placeholder="如 prod-bastion-01"
                  />
                ) : (
                  <ReadOnlyValue value={draft.id} />
                )}
              </FormField>

              <FormField label="主机名称" required fieldId="name" error={errors.name} shakeKey={shakeKey}>
                <WellInput
                  invalid={Boolean(errors.name)}
                  value={draft.name}
                  onChange={(e) => patchDraft({ name: e.target.value }, 'name')}
                  onBlur={() => handleBlur('name')}
                  placeholder="如 支付核心区运维跳板机"
                />
              </FormField>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-12">
              <FormField label="主机地址（IP 或域名）" required fieldId="host" error={errors.host} shakeKey={shakeKey} className="sm:col-span-8">
                <WellInput
                  mono
                  invalid={Boolean(errors.host)}
                  value={draft.host}
                  onChange={(e) => patchDraft({ host: e.target.value }, 'host')}
                  onBlur={() => handleBlur('host')}
                  placeholder="10.20.1.10"
                  suffix={<span className="font-mono text-xs text-[var(--text-subtle)]">:</span>}
                />
              </FormField>
              <FormField label="端口" required fieldId="port" error={errors.port} shakeKey={shakeKey} className="sm:col-span-4">
                <NumberInput
                  value={draft.port}
                  onValueChange={(v) => patchDraft({ port: v }, 'port')}
                  onBlur={() => handleBlur('port')}
                  invalid={Boolean(errors.port)}
                  placeholder="22"
                />
              </FormField>
            </div>

            <FormField label="登录用户名" required fieldId="ssh_user" error={errors.ssh_user} shakeKey={shakeKey}>
              <WellInput
                mono
                prefix={<User className="h-3.5 w-3.5" />}
                invalid={Boolean(errors.ssh_user)}
                value={draft.ssh_user}
                onChange={(e) => patchDraft({ ssh_user: e.target.value }, 'ssh_user')}
                onBlur={() => handleBlur('ssh_user')}
                placeholder="opsadmin"
              />
            </FormField>
          </FormSection>

          {/* Group 2: Credentials */}
          <FormSection
            title="登录凭据"
            description="私钥与口令可同时配置，连接时按“私钥内容 → 私钥文件 → 登录口令”顺序选用"
            icon={<KeyRound className="h-3.5 w-3.5" />}
          >
            <div
              className={cn(
                'rounded-xl border px-3 py-2 text-[11.5px] leading-relaxed backdrop-blur-md shadow-[inset_0_1px_0_rgba(255,255,255,0.65)] dark:shadow-none',
                authInfo.tone === 'warning'
                  ? 'border-[var(--warning)]/35 bg-[var(--warning-soft)]/52 text-[var(--warning)] dark:border-amber-400/25 dark:bg-[var(--warning-soft)]/24'
                  : 'border-[var(--accent)]/20 bg-[var(--accent-soft)]/50 text-[var(--accent)] dark:border-sky-400/20 dark:bg-[var(--brand-blue)]/22 dark:text-sky-200',
              )}
            >
              {authInfo.detail}
            </div>

            <FormField
              label="SSH 私钥内容（推荐）"
              labelExtra={authInfo.active === 'pem' ? <Badge tone="success">当前生效</Badge> : undefined}
            >
              <SecretInput
                multiline
                rows={3}
                ariaLabel="SSH 私钥内容"
                value={draft.private_key}
                onChange={(next) => patchDraft({ private_key: next })}
                savedLabel="私钥已加密保存"
                clearLabel="保存后将清空已保存私钥"
                placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
              />
            </FormField>

            <FormField
              label="登录口令（可选）"
              labelExtra={authInfo.active === 'password' ? <Badge tone="accent">当前生效</Badge> : undefined}
            >
              <SecretInput
                ariaLabel="登录口令"
                value={draft.password}
                onChange={(next) => patchDraft({ password: next })}
                savedLabel="口令已加密保存"
                clearLabel="保存后将清空已保存口令"
                placeholder="如已配置私钥，此处可留空"
              />
            </FormField>

            <FormField
              label="服务端私钥文件路径（可选）"
              fieldId="private_key_path"
              error={errors.private_key_path}
              shakeKey={shakeKey}
              labelExtra={authInfo.active === 'path' ? <Badge tone="accent">当前生效</Badge> : undefined}
            >
              <WellInput
                mono
                prefix={<FileKey2 className="h-3.5 w-3.5" />}
                invalid={Boolean(errors.private_key_path)}
                value={draft.private_key_path}
                onChange={(e) => patchDraft({ private_key_path: e.target.value }, 'private_key_path')}
                onBlur={() => handleBlur('private_key_path')}
                placeholder="/app/data/keys/id_ed25519"
                suffix={
                  draft.private_key_path ? (
                    <button
                      type="button"
                      aria-label="清空私钥路径"
                      onClick={() => patchDraft({ private_key_path: '' }, 'private_key_path')}
                      className="lg-press inline-flex h-5 w-5 items-center justify-center rounded-md text-[var(--text-subtle)] hover:bg-white/55 hover:text-[var(--text)] dark:hover:bg-white/[0.1] cursor-pointer"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  ) : undefined
                }
              />
            </FormField>
          </FormSection>

          {/* Group 3: Roles & Advanced Settings */}
          <FormSection
            title="角色分工与高级设置"
            description="配置所属区域、主机用途、网段标签及提权密钥路径"
            icon={<Shield className="h-3.5 w-3.5" />}
            collapsible
            open={advancedOpen}
            onOpenChange={setAdvancedOpen}
            collapsedSummary={advancedSummary}
          >
            <FormField label="所属区域 / 机房">
              <WellInput
                value={draft.zone}
                onChange={(e) => patchDraft({ zone: e.target.value })}
                placeholder="如 生产核心区、联调区、dev"
              />
            </FormField>

            <FormField label="主机用途（可多选）">
              <ChipMultiSelect
                options={HOST_ROLE_OPTIONS}
                value={draft.roles}
                onChange={(next) => patchDraft({ roles: next })}
              />
            </FormField>

            <FormField
              label="网段与归属标签"
              hint="输入网段或业务区名称后按回车或逗号添加，支持批量粘贴"
            >
              <TagChipInput
                ariaLabel="网段与归属标签"
                value={draft.cidr_tags}
                onChange={(next) => patchDraft({ cidr_tags: next })}
                placeholder="如 10.20.0.0/16, 支付核心区"
              />
            </FormField>

            <FormField
              label="本机 root 切换密钥路径（可选）"
              fieldId="local_root_key_path"
              error={errors.local_root_key_path}
              shakeKey={shakeKey}
              hint="跳板机本地免密切换至 root 执行受控运维命令时使用的密钥路径"
            >
              <WellInput
                mono
                invalid={Boolean(errors.local_root_key_path)}
                value={draft.local_root_key_path}
                onChange={(e) => patchDraft({ local_root_key_path: e.target.value }, 'local_root_key_path')}
                onBlur={() => handleBlur('local_root_key_path')}
                placeholder="/home/opsadmin/.ssh/id_ed25519_hostops"
              />
            </FormField>

            <SettingRow
              title="启用该主机"
              description="关闭后，主机巡检与 Nginx 运维将不再调度此主机"
              control={
                <ToggleSwitch
                  ariaLabel="启用该主机"
                  checked={draft.enabled}
                  onChange={(checked) => patchDraft({ enabled: checked })}
                />
              }
            />
          </FormSection>
        </div>
      </Sheet>

      <ConfirmDialog
        open={!!deleteTarget}
        title="删除受控主机"
        targetLabel={deleteTarget ? `${deleteTarget.name} · ${deleteTarget.host}` : undefined}
        description="将删除主机连接配置，后续无法再通过此记录执行运维操作。"
        confirmLabel="确认删除"
        loading={delMut.isPending}
        loadingLabel="删除中…"
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => deleteTarget && delMut.mutate(deleteTarget.id, { onSuccess: () => setDeleteTarget(null) })}
      />

      <UnsavedChangesDialog
        open={confirmCloseOpen}
        title="放弃尚未保存的修改？"
        description="关闭后，刚才编辑的主机信息将不会保存。"
        stayLabel="继续编辑"
        leaveLabel="放弃并关闭"
        onStay={() => setConfirmCloseOpen(false)}
        onLeave={() => {
          setConfirmCloseOpen(false);
          setSheetOpen(false);
          setErrors({});
        }}
      />
    </div>
  );
}
