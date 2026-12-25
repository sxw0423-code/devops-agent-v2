import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Clock,
  KeyRound,
  ListChecks,
  Play,
  Plus,
  Search,
  Settings2,
  SlidersHorizontal,
  Trash2,
  Upload,
  Users,
} from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/api/client';
import type { ArchOwnerDirectoryItem, ArchReleaseBatch, ArchReleaseSyncConfig, ArchReleaseTask } from '@/api/types';
import { SlidingSegmented } from '@/components/ui/LiquidGlass';
import { Badge, Button, NativeSelect } from '@/components/ui/primitives';
import { ToggleSwitch } from '@/components/ui/ToggleSwitch';
import {
  FloatingSaveBar,
  FormField,
  FormSection,
  SecretInput,
  SettingRow,
  TagChipInput,
  WellInput,
  createSecretValue,
  isSecretDirty,
  toSecretPayload,
  useRegisterUnsavedGuard,
  type SecretValue,
} from '@/components/ui/form-kit';
import { cn } from '@/lib/utils';
import { ArchReleaseSyncConfirmDialog, type SyncConfirmMode } from './ArchReleaseSyncConfirmDialog';
import { SettingsArchReleaseOpsPanel } from './SettingsArchReleaseOpsPanel';

const WEEKDAYS = [
  { value: '0', label: '每周一' },
  { value: '1', label: '每周二' },
  { value: '2', label: '每周三' },
  { value: '3', label: '每周四' },
  { value: '4', label: '每周五' },
  { value: '5', label: '每周六' },
  { value: '6', label: '每周日' },
];

type MainTab = 'config' | 'directory' | 'history';

interface SyncDraft {
  enabled: boolean;
  wps_doc_url: string;
  sso_username: string;
  sso_password: SecretValue;
  export_steps: string;
  ignore_https_errors: boolean;
  schedule_weekday: string;
  schedule_time: string;
  platform_public_url: string;
  sheet_name: string;
  excluded_statuses: string[];
  ldap_department_keyword: string;
  ldap_bind_username: string;
  ldap_bind_password: SecretValue;
  admin_alert_emails: string[];
  owner_directory: ArchOwnerDirectoryItem[];
}

const DEFAULT_DRAFT: SyncDraft = {
  enabled: false,
  wps_doc_url: 'https://docs.example.com/weboffice/l/demo-release-plan',
  sso_username: '',
  sso_password: createSecretValue(false),
  export_steps: 'xy:96,20>xy:115,149',
  ignore_https_errors: true,
  schedule_weekday: '0',
  schedule_time: '08:30',
  platform_public_url: '',
  sheet_name: '需求+版本计划',
  excluded_statuses: ['已上线', '已终止', '已关闭'],
  ldap_department_keyword: '',
  ldap_bind_username: '',
  ldap_bind_password: createSecretValue(false),
  admin_alert_emails: [],
  owner_directory: [],
};

function apiToDraft(d: ArchReleaseSyncConfig): SyncDraft {
  return {
    enabled: Boolean(d.enabled),
    wps_doc_url: d.wps_doc_url || '',
    sso_username: d.sso_username || '',
    sso_password: createSecretValue(Boolean(d.has_password)),
    export_steps: d.export_steps || 'xy:96,20>xy:115,149',
    ignore_https_errors: d.ignore_https_errors !== false,
    schedule_weekday: String(d.schedule_weekday ?? 0),
    schedule_time: d.schedule_time || '08:30',
    platform_public_url: d.platform_public_url || '',
    sheet_name: d.sheet_name || '需求+版本计划',
    excluded_statuses: d.excluded_statuses || ['已上线', '已终止', '已关闭'],
    ldap_department_keyword: d.ldap_department_keyword || '',
    ldap_bind_username: d.ldap_bind_username || '',
    ldap_bind_password: createSecretValue(Boolean(d.has_ldap_password)),
    admin_alert_emails: d.admin_alert_emails || [],
    owner_directory: (d.owner_directory || []).map((o) => ({ name: o.name, email: o.email, username: o.username })),
  };
}

export function SettingsArchReleaseSyncPage() {
  const qc = useQueryClient();
  const fileRef = useRef<HTMLInputElement>(null);

  const [activeTab, setActiveTab] = useState<MainTab>('config');
  const [baseline, setBaseline] = useState<SyncDraft | null>(null);
  const [form, setForm] = useState<SyncDraft>(DEFAULT_DRAFT);
  const [dockShake, setDockShake] = useState(0);
  const [dirSearch, setDirSearch] = useState('');
  const [confirmMode, setConfirmMode] = useState<SyncConfirmMode | null>(null);
  const [sendMailOnConfirm, setSendMailOnConfirm] = useState(true);

  const { data: cfg } = useQuery({
    queryKey: ['arch-release-sync-config'],
    queryFn: () => apiFetch<ArchReleaseSyncConfig>('/api/v2/settings/arch-release-sync'),
  });

  const { data: tasks = [] } = useQuery({
    queryKey: ['arch-release-tasks', 'all'],
    queryFn: () => apiFetch<ArchReleaseTask[]>('/api/v2/architecture/release-tasks'),
  });

  useEffect(() => {
    if (!cfg) return;
    const next = apiToDraft(cfg);
    setBaseline(next);
    setForm(next);
  }, [cfg]);

  const dirtyCount = useMemo(() => {
    if (!baseline) return 0;
    let n = 0;
    if (form.enabled !== baseline.enabled) n++;
    if (form.wps_doc_url !== baseline.wps_doc_url) n++;
    if (form.sso_username !== baseline.sso_username) n++;
    if (isSecretDirty(form.sso_password)) n++;
    if (form.export_steps !== baseline.export_steps) n++;
    if (form.ignore_https_errors !== baseline.ignore_https_errors) n++;
    if (form.schedule_weekday !== baseline.schedule_weekday) n++;
    if (form.schedule_time !== baseline.schedule_time) n++;
    if (form.platform_public_url !== baseline.platform_public_url) n++;
    if (form.sheet_name !== baseline.sheet_name) n++;
    if (JSON.stringify(form.excluded_statuses) !== JSON.stringify(baseline.excluded_statuses)) n++;
    if (form.ldap_department_keyword !== baseline.ldap_department_keyword) n++;
    if (form.ldap_bind_username !== baseline.ldap_bind_username) n++;
    if (isSecretDirty(form.ldap_bind_password)) n++;
    if (JSON.stringify(form.admin_alert_emails) !== JSON.stringify(baseline.admin_alert_emails)) n++;
    if (JSON.stringify(form.owner_directory) !== JSON.stringify(baseline.owner_directory)) n++;
    return n;
  }, [form, baseline]);

  useRegisterUnsavedGuard('settings-arch-release-sync', {
    dirty: dirtyCount > 0,
    title: '发版同步配置有未保存修改',
    description: `当前页面还有 ${dirtyCount} 项修改未保存，离开后将丢失。`,
    onNudge: () => setDockShake((k) => k + 1),
    onDiscard: () => {
      if (baseline) setForm(baseline);
    },
  });

  const invalidateSyncData = () => {
    qc.invalidateQueries({ queryKey: ['arch-release-sync-config'] });
    qc.invalidateQueries({ queryKey: ['arch-release-batches'] });
    qc.invalidateQueries({ queryKey: ['arch-release-tasks'] });
    qc.invalidateQueries({ queryKey: ['arch-systems'] });
  };

  const saveMut = useMutation({
    mutationFn: (d: SyncDraft) => {
      const pwd = toSecretPayload(d.sso_password);
      const ldapPwd = toSecretPayload(d.ldap_bind_password);
      return apiFetch<ArchReleaseSyncConfig>('/api/v2/settings/arch-release-sync', {
        method: 'PUT',
        body: JSON.stringify({
          enabled: d.enabled,
          wps_doc_url: d.wps_doc_url.trim(),
          sso_username: d.sso_username.trim(),
          sso_password: pwd.value,
          clear_password: pwd.clear,
          export_steps: d.export_steps.trim(),
          ignore_https_errors: d.ignore_https_errors,
          schedule_weekday: Number(d.schedule_weekday),
          schedule_time: d.schedule_time.trim(),
          platform_public_url: d.platform_public_url.trim(),
          sheet_name: d.sheet_name.trim(),
          excluded_statuses: d.excluded_statuses.map((s) => s.trim()).filter(Boolean),
          ldap_department_keyword: d.ldap_department_keyword.trim(),
          ldap_bind_username: d.ldap_bind_username.trim(),
          ldap_bind_password: ldapPwd.value,
          clear_ldap_password: ldapPwd.clear,
          admin_alert_emails: d.admin_alert_emails.map((s) => s.trim()).filter(Boolean),
          owner_directory: d.owner_directory.filter((o) => o.name.trim()),
        }),
      });
    },
    onSuccess: (updated) => {
      const next = apiToDraft(updated);
      setBaseline(next);
      setForm(next);
      qc.invalidateQueries({ queryKey: ['arch-release-sync-config'] });
      toast.success('发版同步配置已保存');
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const runSyncMut = useMutation({
    mutationFn: ({ sendMail }: { sendMail: boolean }) =>
      apiFetch<{ ok: boolean; batch?: ArchReleaseBatch; error?: string }>('/api/v2/architecture/release-sync/run', {
        method: 'POST',
        body: JSON.stringify({ dry_run: false, send_mail: sendMail }),
      }),
    onSuccess: (res) => {
      setConfirmMode(null);
      invalidateSyncData();
      if (!res.ok) {
        toast.error(res.error || 'WPS 同步失败');
        return;
      }
      toast.success(`同步完成：命中 ${res.batch?.matched_system_count ?? 0} 个系统，发信 ${res.batch?.mail_sent_count ?? 0} 封`);
      setActiveTab('history');
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const uploadSyncMut = useMutation({
    mutationFn: ({ file, sendMail }: { file: File; sendMail: boolean }) => {
      const fd = new FormData();
      fd.append('file', file);
      fd.append('dry_run', 'false');
      fd.append('send_mail', String(sendMail));
      return apiFetch<{ ok: boolean; batch?: ArchReleaseBatch }>('/api/v2/architecture/release-sync/upload', {
        method: 'POST',
        body: fd,
      });
    },
    onSuccess: (res) => {
      setConfirmMode(null);
      if (fileRef.current) fileRef.current.value = '';
      invalidateSyncData();
      toast.success(`应急上传同步完成：命中 ${res.batch?.matched_system_count ?? 0} 个系统，发信 ${res.batch?.mail_sent_count ?? 0} 封`);
      setActiveTab('history');
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const updateDirectoryRow = (idx: number, patch: Partial<ArchOwnerDirectoryItem>) => {
    setForm((prev) => ({
      ...prev,
      owner_directory: prev.owner_directory.map((row, i) => (i === idx ? { ...row, ...patch } : row)),
    }));
  };

  const filteredDirectory = useMemo(() => {
    const kw = dirSearch.trim().toLowerCase();
    return form.owner_directory
      .map((row, idx) => ({ row, idx }))
      .filter(({ row }) => !kw || `${row.name} ${row.email} ${row.username}`.toLowerCase().includes(kw));
  }, [form.owner_directory, dirSearch]);

  const handleConfirmSync = () => {
    if (!confirmMode) return;
    if (confirmMode.kind === 'wps') {
      runSyncMut.mutate({ sendMail: sendMailOnConfirm });
    } else {
      uploadSyncMut.mutate({ file: confirmMode.file, sendMail: sendMailOnConfirm });
    }
  };

  const weekdayLabel = WEEKDAYS.find((w) => w.value === form.schedule_weekday)?.label || '每周一';
  const lastSyncTime = cfg?.last_sync_at ? cfg.last_sync_at.slice(0, 16).replace('T', ' ') : '';

  return (
    <div className="space-y-5 pb-20">
      {/* 顶部标题与操作栏 */}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-lg leading-7 font-semibold tracking-tight text-[var(--text)]">发版同步</h2>
            <Badge tone={form.enabled ? 'success' : 'neutral'}>
              {form.enabled ? `${weekdayLabel} ${form.schedule_time} 自动同步` : '定时同步未开启'}
            </Badge>
            {cfg?.fetcher_status && (
              <span className="inline-flex" title={cfg.fetcher_status.detail}>
                <Badge tone={cfg.fetcher_status.status === 'ready' ? 'success' : cfg.fetcher_status.status === 'unconfigured' ? 'warning' : 'danger'}>
                  {cfg.fetcher_status.status === 'ready' ? '抓取服务就绪' : cfg.fetcher_status.status === 'unconfigured' ? '未配置抓取服务' : '抓取服务异常'}
                </Badge>
              </span>
            )}
            {dirtyCount > 0 && <Badge tone="accent">{dirtyCount} 项待保存</Badge>}
          </div>
          <p className="mt-0.5 text-xs leading-4 text-[var(--text-muted)]">
            每周自动拉取 发版计划文档并提醒系统负责人更新架构拓扑
            {lastSyncTime && (
              <>
                {' · '}
                <span className={cn('font-mono', cfg?.last_sync_status === 'failed' ? 'text-[var(--danger)]' : 'text-[var(--text-subtle)]')}>
                  上次同步 {lastSyncTime}（{cfg?.last_sync_status === 'success' ? '成功' : cfg?.last_sync_status === 'failed' ? '失败' : cfg?.last_sync_status || '-'}）
                </span>
              </>
            )}
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <input
            ref={fileRef}
            type="file"
            accept=".xlsx"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) {
                setSendMailOnConfirm(true);
                setConfirmMode({ kind: 'upload', file: f });
              }
            }}
          />
          <Button variant="outline" size="sm" onClick={() => fileRef.current?.click()}>
            <Upload className="h-3.5 w-3.5" />
            应急上传
          </Button>
          <Button
            size="sm"
            onClick={() => {
              setSendMailOnConfirm(true);
              setConfirmMode({ kind: 'wps' });
            }}
          >
            <Play className="h-3.5 w-3.5" />
            立即同步
          </Button>
        </div>
      </div>

      {/* 分段 Tab 导航 */}
      <SlidingSegmented
        fullWidth
        variant="underline"
        value={activeTab}
        onChange={setActiveTab}
        options={[
          { id: 'config', label: <><Settings2 className="h-3.5 w-3.5" />同步配置</> },
          { id: 'directory', label: <><Users className="h-3.5 w-3.5" />人员通讯录 ({form.owner_directory.length})</> },
          { id: 'history', label: <><ListChecks className="h-3.5 w-3.5" />发版任务与历史 ({tasks.length})</> },
        ]}
      />

      {activeTab === 'config' && (
        <div className="space-y-4">
          <FormSection
            title="定时调度与告警"
            icon={<Clock className="h-4 w-4" />}
          >
            <SettingRow
              title="启用每周定时自动拉取与提醒"
              control={
                <ToggleSwitch
                  size="sm"
                  checked={form.enabled}
                  onChange={(enabled) => setForm({ ...form, enabled })}
                  ariaLabel="启用定时同步"
                />
              }
            />
            <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-4">
              <FormField label="同步星期">
                <NativeSelect
                  value={form.schedule_weekday}
                  onChange={(e) => setForm({ ...form, schedule_weekday: e.target.value })}
                  aria-label="同步星期"
                >
                  {WEEKDAYS.map((w) => <option key={w.value} value={w.value}>{w.label}</option>)}
                </NativeSelect>
              </FormField>
              <FormField label="同步时间 (HH:MM)">
                <WellInput
                  mono
                  value={form.schedule_time}
                  onChange={(e) => setForm({ ...form, schedule_time: e.target.value })}
                  placeholder="08:30"
                />
              </FormField>
              <FormField label="异常 / 缺邮箱告警收件人" className="sm:col-span-2">
                <TagChipInput
                  ariaLabel="异常告警收件人"
                  value={form.admin_alert_emails}
                  onChange={(admin_alert_emails) => setForm({ ...form, admin_alert_emails })}
                  placeholder="输入管理员邮箱后按回车添加"
                  morePlaceholder="继续添加邮箱…"
                />
              </FormField>
            </div>
          </FormSection>

          <FormSection
            title="WPS 文档源与认证凭据"
            icon={<KeyRound className="h-4 w-4" />}
          >
            <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
              <FormField label="WPS 云文档固定链接" required className="sm:col-span-2">
                <WellInput
                  mono
                  value={form.wps_doc_url}
                  onChange={(e) => setForm({ ...form, wps_doc_url: e.target.value })}
                  placeholder="https://docs.example.com/weboffice/l/demo-release-plan"
                />
              </FormField>
              <FormField label="企业 SSO 账号">
                <WellInput
                  mono
                  value={form.sso_username}
                  onChange={(e) => setForm({ ...form, sso_username: e.target.value })}
                  placeholder="输入企业 SSO 账号"
                />
              </FormField>
              <FormField label="企业 SSO 密码">
                <SecretInput
                  ariaLabel="企业 SSO 密码"
                  value={form.sso_password}
                  onChange={(sso_password) => setForm({ ...form, sso_password })}
                  savedLabel="密码已加密保存"
                  clearLabel="保存后将清空已保存密码"
                  placeholder="输入企业 SSO 密码"
                />
              </FormField>
            </div>

            <div className="border-t border-slate-900/10 pt-4 dark:border-white/10">
              <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-3">
                <FormField label="LDAP 查询账号">
                  <WellInput
                    mono
                    value={form.ldap_bind_username}
                    onChange={(e) => setForm({ ...form, ldap_bind_username: e.target.value })}
                    placeholder="留空复用 SSO 账号"
                  />
                </FormField>
                <FormField label="LDAP 查询密码">
                  <SecretInput
                    ariaLabel="LDAP 查询密码"
                    value={form.ldap_bind_password}
                    onChange={(ldap_bind_password) => setForm({ ...form, ldap_bind_password })}
                    savedLabel="LDAP 密码已加密保存"
                    clearLabel="保存后将清空独立 LDAP 密码"
                    placeholder="留空复用 SSO 密码"
                  />
                </FormField>
                <FormField label="LDAP 部门消歧关键字">
                  <WellInput
                    value={form.ldap_department_keyword}
                    onChange={(e) => setForm({ ...form, ldap_department_keyword: e.target.value })}
                    placeholder="例如 核心业务组"
                  />
                </FormField>
              </div>
            </div>
          </FormSection>

          <FormSection
            title="高级抓取与解析设置"
            icon={<SlidersHorizontal className="h-4 w-4" />}
            collapsible
            defaultOpen={false}
            collapsedSummary={`Sheet「${form.sheet_name || '-'}」· 排除 ${form.excluded_statuses.length} 项版本状态`}
          >
            <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
              <FormField label="导出点击步骤">
                <WellInput
                  mono
                  value={form.export_steps}
                  onChange={(e) => setForm({ ...form, export_steps: e.target.value })}
                />
              </FormField>
              <FormField label="目标 Sheet 名称">
                <WellInput
                  value={form.sheet_name}
                  onChange={(e) => setForm({ ...form, sheet_name: e.target.value })}
                  placeholder="需求+版本计划"
                />
              </FormField>
              <FormField label="排除版本状态">
                <TagChipInput
                  ariaLabel="排除版本状态"
                  mono={false}
                  value={form.excluded_statuses}
                  onChange={(excluded_statuses) => setForm({ ...form, excluded_statuses })}
                  placeholder="例如 已上线、已终止、已关闭"
                  morePlaceholder="继续添加…"
                />
              </FormField>
              <FormField label="平台访问地址">
                <WellInput
                  mono
                  value={form.platform_public_url}
                  onChange={(e) => setForm({ ...form, platform_public_url: e.target.value })}
                  placeholder="https://ops.example.com/devops"
                />
              </FormField>
            </div>
            <SettingRow
              title="忽略内网 HTTPS 自签证书校验"
              control={
                <ToggleSwitch
                  size="sm"
                  checked={form.ignore_https_errors}
                  onChange={(ignore_https_errors) => setForm({ ...form, ignore_https_errors })}
                  ariaLabel="忽略 HTTPS 证书错误"
                />
              }
            />
          </FormSection>
        </div>
      )}

      {activeTab === 'directory' && (
        <FormSection
          title="负责人通讯录覆盖"
          icon={<Users className="h-4 w-4" />}
          action={
            <div className="flex items-center gap-2">
              {form.owner_directory.length > 0 && (
                <div className="relative w-44">
                  <WellInput
                    controlSize="sm"
                    value={dirSearch}
                    onChange={(e) => setDirSearch(e.target.value)}
                    placeholder="搜索姓名或邮箱…"
                    prefix={<Search className="h-3.5 w-3.5 text-[var(--text-subtle)]" />}
                  />
                </div>
              )}
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setDirSearch('');
                  setForm((p) => ({
                    ...p,
                    owner_directory: [...p.owner_directory, { name: '', email: '', username: '' }],
                  }));
                }}
              >
                <Plus className="h-3.5 w-3.5" />
                新增覆盖
              </Button>
            </div>
          }
        >
          {form.owner_directory.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-1.5 py-10 text-center">
              <Users className="h-7 w-7 text-[var(--text-subtle)]/50" />
              <div className="text-xs font-medium text-[var(--text-muted)]">暂未配置通讯录覆盖</div>
            </div>
          ) : (
            <div className="space-y-2">
              <div className="hidden grid-cols-12 gap-2 px-2.5 text-[11px] font-medium text-[var(--text-muted)] sm:grid">
                <div className="col-span-3">Excel 中文姓名</div>
                <div className="col-span-5">通知邮箱</div>
                <div className="col-span-3">平台 / 域账号（可选）</div>
                <div className="col-span-1 text-right">操作</div>
              </div>
              {filteredDirectory.map(({ row, idx }) => (
                <div
                  key={idx}
                  className="lg-card-dense grid grid-cols-1 items-center gap-2 rounded-xl border border-slate-900/10 bg-slate-900/[0.03] p-2 transition hover:bg-slate-900/[0.055] dark:border-white/10 dark:bg-white/[0.035] dark:hover:bg-white/[0.065] sm:grid-cols-12"
                >
                  <div className="sm:col-span-3">
                    <WellInput
                      controlSize="sm"
                      value={row.name}
                      onChange={(e) => updateDirectoryRow(idx, { name: e.target.value })}
                      placeholder="中文姓名"
                    />
                  </div>
                  <div className="sm:col-span-5">
                    <WellInput
                      mono
                      controlSize="sm"
                      value={row.email}
                      onChange={(e) => updateDirectoryRow(idx, { email: e.target.value })}
                      placeholder="name@company.com"
                    />
                  </div>
                  <div className="sm:col-span-3">
                    <WellInput
                      mono
                      controlSize="sm"
                      value={row.username}
                      onChange={(e) => updateDirectoryRow(idx, { username: e.target.value })}
                      placeholder="域账号（用于自动加协作者）"
                    />
                  </div>
                  <div className="flex justify-end sm:col-span-1">
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={`删除 ${row.name || '此条目'}`}
                      onClick={() =>
                        setForm((p) => ({
                          ...p,
                          owner_directory: p.owner_directory.filter((_, i) => i !== idx),
                        }))
                      }
                    >
                      <Trash2 className="h-3.5 w-3.5 text-[var(--danger)]" />
                    </Button>
                  </div>
                </div>
              ))}
              {filteredDirectory.length === 0 && (
                <div className="py-6 text-center text-xs text-[var(--text-subtle)]">没有匹配「{dirSearch}」的记录</div>
              )}
            </div>
          )}
        </FormSection>
      )}

      {activeTab === 'history' && <SettingsArchReleaseOpsPanel />}

      <FloatingSaveBar
        dirtyCount={dirtyCount}
        summary={`有 ${dirtyCount} 项修改未保存`}
        discardLabel="取消修改"
        saveLabel="保存同步配置"
        saving={saveMut.isPending}
        shakeNonce={dockShake}
        onDiscard={() => { if (baseline) setForm(baseline); }}
        onSave={() => saveMut.mutate(form)}
      />

      <ArchReleaseSyncConfirmDialog
        mode={confirmMode}
        sendMail={sendMailOnConfirm}
        onSendMailChange={setSendMailOnConfirm}
        dirtyCount={dirtyCount}
        submitting={runSyncMut.isPending || uploadSyncMut.isPending}
        onCancel={() => {
          setConfirmMode(null);
          if (fileRef.current) fileRef.current.value = '';
        }}
        onConfirm={handleConfirmSync}
      />
    </div>
  );
}
