import { useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  BellRing,
  Code2,
  Globe,
  KeyRound,
  Plus,
  Radio,
  RefreshCw,
  Save,
  Server,
  Trash2,
  Webhook,
} from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/api/client';
import { ToggleSwitch } from '@/components/ui/ToggleSwitch';
import { Badge, Button, Card, Sheet } from '@/components/ui/primitives';
import {
  FormField,
  FormSection,
  ReadOnlyValue,
  SecretInput,
  SettingRow,
  UnsavedChangesDialog,
  WellInput,
  WellSelect,
  WellTextarea,
  createSecretValue,
  focusFirstInvalidField,
  isSecretDirty,
  toSecretPayload,
  useRegisterUnsavedGuard,
  type SecretValue,
} from '@/components/ui/form-kit';
import { formatTime } from '@/lib/utils';
import type { ElastAlertChannelItem, ElastAlertTargetItem } from '@/pages/elastalert/types';
import { SettingsElastAlertWeeklyReportSection } from './SettingsElastAlertWeeklyReportSection';

interface DatasourceLite {
  id: string;
  name: string;
  kind: string;
  enabled: boolean;
}

interface TargetDraft {
  id: string;
  name: string;
  env: string;
  gateway_url: string;
  verify_tls: boolean;
  token: SecretValue;
  default_cluster_id: string;
  enabled: boolean;
}

interface ChannelDraft {
  id: string;
  name: string;
  channel_type: 'alertmanager' | 'email' | 'webhook';
  configText: string;
  enabled: boolean;
}

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,62}$/;
const URL_RE = /^https?:\/\/[^\s/$.?#].[^\s]*$/i;

const ENV_LABELS: Record<string, string> = {
  prod: '生产',
  uat: '准生产',
  test: '测试',
};

const STATUS_LABELS: Record<string, string> = {
  online: '在线',
  offline: '离线',
  unknown: '未探测',
};

const DEFAULT_CHANNEL_JSON = '{\n  "alert": ["alertmanager"],\n  "alertmanager_hosts": ["http://alertmanager:9093"]\n}';

function targetToDraft(t?: ElastAlertTargetItem, defaultClusterId = ''): TargetDraft {
  if (!t) {
    return {
      id: '',
      name: '',
      env: 'prod',
      gateway_url: 'http://127.0.0.1:9100',
      verify_tls: true,
      token: createSecretValue(false),
      default_cluster_id: defaultClusterId,
      enabled: true,
    };
  }
  return {
    id: t.id,
    name: t.name,
    env: t.env || 'prod',
    gateway_url: t.gateway_url,
    verify_tls: t.verify_tls !== false,
    token: createSecretValue(Boolean(t.has_token)),
    default_cluster_id: t.default_cluster_id || '',
    enabled: t.enabled,
  };
}

function channelToDraft(c?: ElastAlertChannelItem): ChannelDraft {
  if (!c) {
    return {
      id: '',
      name: '',
      channel_type: 'alertmanager',
      configText: DEFAULT_CHANNEL_JSON,
      enabled: true,
    };
  }
  return {
    id: c.id,
    name: c.name,
    channel_type: c.channel_type,
    configText: JSON.stringify(c.config, null, 2),
    enabled: c.enabled,
  };
}

function isTargetDirty(cur: TargetDraft, base: TargetDraft): boolean {
  return (
    cur.id !== base.id ||
    cur.name !== base.name ||
    cur.env !== base.env ||
    cur.gateway_url !== base.gateway_url ||
    cur.verify_tls !== base.verify_tls ||
    isSecretDirty(cur.token) ||
    cur.default_cluster_id !== base.default_cluster_id ||
    cur.enabled !== base.enabled
  );
}

function isChannelDirty(cur: ChannelDraft, base: ChannelDraft): boolean {
  return (
    cur.id !== base.id ||
    cur.name !== base.name ||
    cur.channel_type !== base.channel_type ||
    cur.configText !== base.configText ||
    cur.enabled !== base.enabled
  );
}

function validateTargetField(fieldId: string, d: TargetDraft, isNew: boolean): string {
  if (fieldId === 'id' && isNew) {
    if (!d.id.trim()) return '请填写目标标识';
    if (!SLUG_RE.test(d.id.trim())) return '请使用 2~63 位小写字母、数字、- 或 _，且以字母或数字开头';
    return '';
  }
  if (fieldId === 'name') return d.name.trim() ? '' : '请填写目标名称';
  if (fieldId === 'gateway_url') {
    if (!d.gateway_url.trim()) return '请填写网关服务地址';
    if (!URL_RE.test(d.gateway_url.trim())) return '地址需以 http:// 或 https:// 开头';
    return '';
  }
  if (fieldId === 'token' && isNew) {
    if (!d.token.value.trim()) return '新建网关目标时必须填写共享密钥';
    if (d.token.value.trim().length < 16) return '共享密钥长度至少 16 位';
  }
  if (fieldId === 'token' && !isNew && d.token.mode === 'replacing' && d.token.value.trim() && d.token.value.trim().length < 16) {
    return '共享密钥长度至少 16 位';
  }
  return '';
}

function validateChannelField(fieldId: string, d: ChannelDraft, isNew: boolean): string {
  if (fieldId === 'id' && isNew) {
    if (!d.id.trim()) return '请填写模板标识';
    if (!SLUG_RE.test(d.id.trim())) return '请使用 2~63 位小写字母、数字、- 或 _，且以字母或数字开头';
    return '';
  }
  if (fieldId === 'name') return d.name.trim() ? '' : '请填写模板名称';
  if (fieldId === 'configText') {
    try {
      const parsed = JSON.parse(d.configText);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return '配置内容必须是 JSON 对象';
    } catch {
      return 'JSON 语法有误，请检查引号与逗号';
    }
  }
  return '';
}

const TARGET_FIELD_ORDER = ['id', 'name', 'gateway_url', 'token'];
const CHANNEL_FIELD_ORDER = ['id', 'name', 'configText'];

export function SettingsElastAlertPage() {
  const qc = useQueryClient();
  const targetBodyRef = useRef<HTMLDivElement>(null);
  const channelBodyRef = useRef<HTMLDivElement>(null);

  const [targetOpen, setTargetOpen] = useState(false);
  const [editingTarget, setEditingTarget] = useState<ElastAlertTargetItem | null>(null);
  const [tBase, setTBase] = useState<TargetDraft>(() => targetToDraft());
  const [tf, setTf] = useState<TargetDraft>(() => targetToDraft());
  const [tErrors, setTErrors] = useState<Record<string, string>>({});
  const [tShake, setTShake] = useState(0);
  const [tConfirmClose, setTConfirmClose] = useState(false);

  const [chOpen, setChOpen] = useState(false);
  const [editingCh, setEditingCh] = useState<ElastAlertChannelItem | null>(null);
  const [cBase, setCBase] = useState<ChannelDraft>(() => channelToDraft());
  const [cf, setCf] = useState<ChannelDraft>(() => channelToDraft());
  const [cErrors, setCErrors] = useState<Record<string, string>>({});
  const [cShake, setCShake] = useState(0);
  const [cConfirmClose, setCConfirmClose] = useState(false);

  const { data: targets = [] } = useQuery({
    queryKey: ['elastalert-targets'],
    queryFn: () => apiFetch<ElastAlertTargetItem[]>('/api/v2/elastalert/targets'),
  });
  const { data: channels = [] } = useQuery({
    queryKey: ['elastalert-channels'],
    queryFn: () => apiFetch<ElastAlertChannelItem[]>('/api/v2/elastalert/channels'),
  });
  const { data: datasources = [] } = useQuery({
    queryKey: ['settings-datasources'],
    queryFn: () => apiFetch<DatasourceLite[]>('/api/v2/settings/datasources'),
  });
  const esClusters = datasources.filter((d) => d.kind === 'elasticsearch' && d.enabled);

  const targetDirty = useMemo(() => targetOpen && isTargetDirty(tf, tBase), [targetOpen, tf, tBase]);
  const chDirty = useMemo(() => chOpen && isChannelDirty(cf, cBase), [chOpen, cf, cBase]);

  useRegisterUnsavedGuard('settings-ea-drawers', {
    dirty: targetDirty || chDirty,
    title: '放弃尚未保存的修改？',
    description: '当前抽屉中的配置修改尚未保存，离开后将丢失这些改动。',
    onDiscard: () => {
      setTargetOpen(false);
      setChOpen(false);
      setTErrors({});
      setCErrors({});
    },
  });

  const openNewTarget = () => {
    const next = targetToDraft(undefined, esClusters[0]?.id || '');
    setEditingTarget(null);
    setTBase(next);
    setTf(next);
    setTErrors({});
    setTConfirmClose(false);
    setTargetOpen(true);
  };
  const openEditTarget = (t: ElastAlertTargetItem) => {
    const next = targetToDraft(t);
    setEditingTarget(t);
    setTBase(next);
    setTf(next);
    setTErrors({});
    setTConfirmClose(false);
    setTargetOpen(true);
  };

  const saveTargetMut = useMutation({
    mutationFn: (d: TargetDraft) => {
      const tk = toSecretPayload(d.token);
      return apiFetch<ElastAlertTargetItem>(`/api/v2/elastalert/targets/${encodeURIComponent(d.id.trim())}`, {
        method: 'PUT',
        body: JSON.stringify({
          id: d.id.trim(),
          name: d.name.trim(),
          env: d.env.trim() || 'prod',
          gateway_url: d.gateway_url.trim(),
          verify_tls: d.verify_tls,
          token: tk.value,
          clear_token: tk.clear,
          default_cluster_id: d.default_cluster_id,
          enabled: d.enabled,
        }),
      });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['elastalert-targets'] });
      toast.success(editingTarget ? '告警网关目标已保存' : '告警网关目标已新增');
      setTargetOpen(false);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const [targetToDelete, setTargetToDelete] = useState<ElastAlertTargetItem | null>(null);
  const deleteTargetMut = useMutation({
    mutationFn: (id: string) => apiFetch(`/api/v2/elastalert/targets/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['elastalert-targets'] }); toast.success('网关目标已删除'); },
    onError: (e: Error) => toast.error(e.message),
  });

  const testTargetMut = useMutation({
    mutationFn: (id: string) =>
      apiFetch<{ ok: boolean; version?: string; rules_dir_exists?: boolean; writeback_configured?: boolean; writeback_index?: string; detail?: string }>(
        `/api/v2/elastalert/targets/${encodeURIComponent(id)}/test`,
        { method: 'POST' },
      ),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ['elastalert-targets'] });
      if (res.ok) {
        const wb = res.writeback_configured ? ` · 每日统计已开启（${res.writeback_index || 'elastalert_status'}）` : ' · 未配置每日统计索引';
        toast.success(`网关 v${res.version || '2.0'} 连通正常（规则目录${res.rules_dir_exists ? '就绪' : '待创建'}${wb}）`);
      } else {
        toast.error(`连通探测失败：${res.detail || '目标不可达'}`);
      }
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const syncTargetMut = useMutation({
    mutationFn: (id: string) =>
      apiFetch<{ upserted: number; removed: number; total_files: number }>(
        `/api/v2/elastalert/targets/${encodeURIComponent(id)}/sync`,
        { method: 'POST' },
      ),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ['elastalert-targets'] });
      qc.invalidateQueries({ queryKey: ['elastalert-rules'] });
      toast.success(`增量同步完成：更新 ${res.upserted} 条，清理 ${res.removed} 条，当前共 ${res.total_files} 条规则`);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const openNewCh = () => {
    const next = channelToDraft();
    setEditingCh(null);
    setCBase(next);
    setCf(next);
    setCErrors({});
    setCConfirmClose(false);
    setChOpen(true);
  };
  const openEditCh = (c: ElastAlertChannelItem) => {
    const next = channelToDraft(c);
    setEditingCh(c);
    setCBase(next);
    setCf(next);
    setCErrors({});
    setCConfirmClose(false);
    setChOpen(true);
  };

  const saveChMut = useMutation({
    mutationFn: (d: ChannelDraft) => {
      const parsed = JSON.parse(d.configText) as Record<string, unknown>;
      return apiFetch(`/api/v2/elastalert/channels/${encodeURIComponent(d.id.trim())}`, {
        method: 'PUT',
        body: JSON.stringify({
          id: d.id.trim(),
          name: d.name.trim(),
          channel_type: d.channel_type,
          config: parsed,
          enabled: d.enabled,
        }),
      });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['elastalert-channels'] });
      toast.success(editingCh ? '告警渠道模板已保存' : '告警渠道模板已新增');
      setChOpen(false);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const [channelToDelete, setChannelToDelete] = useState<ElastAlertChannelItem | null>(null);
  const deleteChMut = useMutation({
    mutationFn: (id: string) => apiFetch(`/api/v2/elastalert/channels/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['elastalert-channels'] }); toast.success('渠道模板已删除'); },
    onError: (e: Error) => toast.error(e.message),
  });

  const patchTarget = (patch: Partial<TargetDraft>, fid?: string) => {
    const next = { ...tf, ...patch };
    setTf(next);
    if (fid && tErrors[fid]) {
      const msg = validateTargetField(fid, next, !editingTarget);
      setTErrors((p) => { const c = { ...p }; if (msg) c[fid] = msg; else delete c[fid]; return c; });
    }
  };

  const handleSaveTarget = () => {
    const nextErr: Record<string, string> = {};
    for (const fid of TARGET_FIELD_ORDER) {
      const msg = validateTargetField(fid, tf, !editingTarget);
      if (msg) nextErr[fid] = msg;
    }
    if (Object.keys(nextErr).length > 0) {
      setTErrors(nextErr);
      setTShake((k) => k + 1);
      const firstId = TARGET_FIELD_ORDER.find((id) => nextErr[id]);
      if (firstId) window.setTimeout(() => focusFirstInvalidField(firstId, targetBodyRef.current || document), 40);
      toast.error('请先修正标红的配置项后再保存');
      return;
    }
    saveTargetMut.mutate(tf);
  };

  const patchCh = (patch: Partial<ChannelDraft>, fid?: string) => {
    const next = { ...cf, ...patch };
    setCf(next);
    if (fid && cErrors[fid]) {
      const msg = validateChannelField(fid, next, !editingCh);
      setCErrors((p) => { const c = { ...p }; if (msg) c[fid] = msg; else delete c[fid]; return c; });
    }
  };

  const handleSaveChannel = () => {
    const nextErr: Record<string, string> = {};
    for (const fid of CHANNEL_FIELD_ORDER) {
      const msg = validateChannelField(fid, cf, !editingCh);
      if (msg) nextErr[fid] = msg;
    }
    if (Object.keys(nextErr).length > 0) {
      setCErrors(nextErr);
      setCShake((k) => k + 1);
      const firstId = CHANNEL_FIELD_ORDER.find((id) => nextErr[id]);
      if (firstId) window.setTimeout(() => focusFirstInvalidField(firstId, channelBodyRef.current || document), 40);
      toast.error('请先修正标红的配置项后再保存');
      return;
    }
    saveChMut.mutate(cf);
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-lg leading-7 font-semibold tracking-tight text-[var(--text)]">日志监控网关</h2>
          <p className="mt-0.5 text-xs leading-4 text-[var(--text-muted)]">
            管理生产侧 ElastAlert 写入网关、告警通知渠道模板及每周告警汇总邮件。
          </p>
        </div>
        <Button size="sm" onClick={openNewTarget}>
          <Plus className="h-3.5 w-3.5" />
          新增网关目标
        </Button>
      </div>

      <div className="space-y-2.5">
        {targets.length === 0 ? (
          <Card className="p-8 text-center text-xs text-[var(--text-muted)]">
            <BellRing className="mx-auto mb-2 h-7 w-7 text-[var(--text-subtle)]" />
            尚未配置告警写入网关，点击右上角「新增网关目标」开始接入。
          </Card>
        ) : targets.map((t) => (
          <Card key={t.id} className="flex flex-wrap items-center justify-between gap-3 p-4">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-semibold text-[var(--text)]">{t.name}</span>
                <Badge tone="accent">{ENV_LABELS[t.env] || t.env}</Badge>
                <Badge tone={t.status === 'online' ? 'success' : t.status === 'offline' ? 'danger' : 'neutral'}>
                  {STATUS_LABELS[t.status] || t.status}
                </Badge>
                {t.has_token && <Badge tone="neutral"><KeyRound className="h-3 w-3" />密钥已加密保存</Badge>}
                {t.verify_tls === false && <Badge tone="warning">跳过 TLS 校验</Badge>}
              </div>
              <div className="flex flex-wrap items-center gap-3 font-mono text-xs text-[var(--text-muted)]">
                <span>{t.id}</span>
                <span>{t.gateway_url}</span>
                {t.default_cluster_id && <span>默认 ES：{t.default_cluster_id}</span>}
                {t.last_synced_at && <span>上次同步：{formatTime(t.last_synced_at)}</span>}
              </div>
            </div>
            <div className="flex items-center gap-1.5">
              <Button variant="outline" size="sm" onClick={() => testTargetMut.mutate(t.id)} disabled={testTargetMut.isPending}>
                <Radio className="h-3.5 w-3.5" />测试连通
              </Button>
              <Button variant="outline" size="sm" onClick={() => syncTargetMut.mutate(t.id)} disabled={syncTargetMut.isPending}>
                <RefreshCw className="h-3.5 w-3.5" />同步规则
              </Button>
              <Button variant="ghost" size="sm" onClick={() => openEditTarget(t)}>编辑</Button>
              <Button variant="ghost" size="icon" aria-label="删除目标" onClick={() => setTargetToDelete(t)}>
                <Trash2 className="h-3.5 w-3.5 text-[var(--danger)]" />
              </Button>
            </div>
          </Card>
        ))}
      </div>

      <div className="space-y-3 border-t border-slate-900/10 pt-6 dark:border-white/10">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-[var(--text)]">受控告警渠道模板</h2>
            <p className="mt-0.5 text-[11px] text-[var(--text-subtle)]">
              新建告警规则时可直接引用以下预审渠道，避免手工填写敏感通知地址。
            </p>
          </div>
          <Button variant="outline" size="sm" onClick={openNewCh}>
            <Plus className="h-3.5 w-3.5" />
            新增渠道模板
          </Button>
        </div>

        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {channels.length === 0 ? (
            <Card className="p-6 text-center text-xs text-[var(--text-muted)] md:col-span-2">
              <Webhook className="mx-auto mb-2 h-6 w-6 text-[var(--text-subtle)]" />
              暂无告警渠道模板（新建规则时将默认使用 debug 渠道）。
            </Card>
          ) : channels.map((c) => (
            <Card key={c.id} className="flex items-start justify-between gap-3 p-4">
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-semibold text-[var(--text)]">{c.name}</span>
                  <Badge tone="accent">{c.channel_type}</Badge>
                  <Badge tone={c.enabled ? 'success' : 'neutral'}>{c.enabled ? '已启用' : '已停用'}</Badge>
                </div>
                <div className="font-mono text-[11px] text-[var(--text-subtle)]">{c.id}</div>
                <pre className="lg-well-readonly mt-1 max-h-24 overflow-auto rounded-xl p-2.5 font-mono text-[11px] text-[var(--text-muted)]">
                  {JSON.stringify(c.config, null, 2)}
                </pre>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <Button variant="ghost" size="sm" onClick={() => openEditCh(c)}>编辑</Button>
                <Button variant="ghost" size="icon" aria-label="删除渠道" onClick={() => setChannelToDelete(c)}>
                  <Trash2 className="h-3.5 w-3.5 text-[var(--danger)]" />
                </Button>
              </div>
            </Card>
          ))}
        </div>
      </div>

      <SettingsElastAlertWeeklyReportSection targets={targets} />

      {/* Target Drawer */}
      <Sheet
        open={targetOpen}
        onClose={() => (targetDirty ? setTConfirmClose(true) : setTargetOpen(false))}
        title={editingTarget ? `编辑网关目标 · ${editingTarget.name}` : '新增告警写入网关'}
        description="所有生产告警规则变更均通过独立网关校验、备份并原子落盘"
        widthClass="max-w-xl"
        footer={
          <div className="flex w-full items-center justify-between gap-2">
            <span className="text-[11px] text-[var(--text-subtle)]">
              {targetDirty ? '有尚未保存的修改' : '当前无未保存改动'}
            </span>
            <div className="flex items-center gap-2">
              <Button variant="outline" size="sm" onClick={() => (targetDirty ? setTConfirmClose(true) : setTargetOpen(false))}>取消</Button>
              <Button size="sm" disabled={saveTargetMut.isPending} onClick={handleSaveTarget}>
                <Save className="h-3.5 w-3.5" />
                {saveTargetMut.isPending ? '保存中…' : '保存目标'}
              </Button>
            </div>
          </div>
        }
      >
        <div ref={targetBodyRef} className="space-y-4">
          <FormSection
            title="网关连接信息"
            description="配置网关标识、部署环境、访问地址与默认回测 ES 集群"
            icon={<Server className="h-3.5 w-3.5" />}
          >
            <div className="grid gap-3.5 sm:grid-cols-2">
              <FormField label="目标标识（ID）" required={!editingTarget} fieldId="id" error={tErrors.id} shakeKey={tShake}>
                {editingTarget ? (
                  <ReadOnlyValue value={tf.id} />
                ) : (
                  <WellInput
                    mono
                    invalid={Boolean(tErrors.id)}
                    value={tf.id}
                    onChange={(e) => patchTarget({ id: e.target.value }, 'id')}
                    onBlur={() => {
                      const msg = validateTargetField('id', tf, true);
                      setTErrors((p) => { const c = { ...p }; if (msg) c.id = msg; else delete c.id; return c; });
                    }}
                    placeholder="如 prod-ea-sh"
                  />
                )}
              </FormField>

              <FormField label="目标名称" required fieldId="name" error={tErrors.name} shakeKey={tShake}>
                <WellInput
                  invalid={Boolean(tErrors.name)}
                  value={tf.name}
                  onChange={(e) => patchTarget({ name: e.target.value }, 'name')}
                  onBlur={() => {
                    const msg = validateTargetField('name', tf, !editingTarget);
                    setTErrors((p) => { const c = { ...p }; if (msg) c.name = msg; else delete c.name; return c; });
                  }}
                  placeholder="如 上海生产核心告警节点"
                />
              </FormField>
            </div>

            <div className="grid gap-3.5 sm:grid-cols-2">
              <FormField label="所属环境">
                <WellSelect value={tf.env} onChange={(e) => patchTarget({ env: e.target.value })}>
                  <option value="prod">生产环境（prod）</option>
                  <option value="uat">准生产环境（uat）</option>
                  <option value="test">测试环境（test）</option>
                </WellSelect>
              </FormField>

              <FormField label="默认回测 ES 集群" hint="复用数据源中心已启用的只读 ES">
                <WellSelect value={tf.default_cluster_id} onChange={(e) => patchTarget({ default_cluster_id: e.target.value })}>
                  <option value="">暂不绑定</option>
                  {esClusters.map((c) => <option key={c.id} value={c.id}>{c.name} ({c.id})</option>)}
                </WellSelect>
              </FormField>
            </div>

            <FormField
              label="网关服务地址"
              required
              fieldId="gateway_url"
              error={tErrors.gateway_url}
              shakeKey={tShake}
              hint="例如 http://10.x.x.x:9100 或 https://反代域名/前缀"
            >
              <WellInput
                mono
                prefix={<Globe className="h-3.5 w-3.5" />}
                invalid={Boolean(tErrors.gateway_url)}
                value={tf.gateway_url}
                onChange={(e) => patchTarget({ gateway_url: e.target.value }, 'gateway_url')}
                onBlur={() => {
                  const msg = validateTargetField('gateway_url', tf, !editingTarget);
                  setTErrors((p) => { const c = { ...p }; if (msg) c.gateway_url = msg; else delete c.gateway_url; return c; });
                }}
              />
            </FormField>

            <SettingRow
              title="校验 HTTPS / TLS 证书"
              description="内网 HTTPS 使用自签证书时可关闭"
              control={
                <ToggleSwitch
                  size="sm"
                  ariaLabel="校验网关 TLS 证书"
                  checked={tf.verify_tls}
                  onChange={(verify_tls) => patchTarget({ verify_tls })}
                />
              }
            />
          </FormSection>

          <FormSection
            title="签名认证密钥"
            description="用于平台与目标机网关之间的 HMAC 请求签名校验"
            icon={<KeyRound className="h-3.5 w-3.5" />}
          >
            <FormField
              label="共享密钥（GATEWAY_TOKEN）"
              required={!editingTarget}
              fieldId="token"
              error={tErrors.token}
              shakeKey={tShake}
              hint="至少 16 位随机字符串，须与目标机 gateway.env 中的配置保持一致"
            >
              <SecretInput
                ariaLabel="网关共享密钥"
                invalid={Boolean(tErrors.token)}
                value={tf.token}
                onChange={(token) => patchTarget({ token }, 'token')}
                onBlur={() => {
                  const msg = validateTargetField('token', tf, !editingTarget);
                  setTErrors((p) => { const c = { ...p }; if (msg) c.token = msg; else delete c.token; return c; });
                }}
                savedLabel="网关共享密钥已加密保存"
                clearLabel="保存后将清空已保存密钥"
                placeholder="粘贴至少 16 位共享密钥"
              />
            </FormField>
          </FormSection>
        </div>
      </Sheet>

      {/* Channel Drawer */}
      <Sheet
        open={chOpen}
        onClose={() => (chDirty ? setCConfirmClose(true) : setChOpen(false))}
        title={editingCh ? `编辑渠道模板 · ${editingCh.name}` : '新增告警渠道模板'}
        widthClass="max-w-xl"
        footer={
          <div className="flex w-full items-center justify-between gap-2">
            <span className="text-[11px] text-[var(--text-subtle)]">
              {chDirty ? '有尚未保存的修改' : '当前无未保存改动'}
            </span>
            <div className="flex items-center gap-2">
              <Button variant="outline" size="sm" onClick={() => (chDirty ? setCConfirmClose(true) : setChOpen(false))}>取消</Button>
              <Button size="sm" disabled={saveChMut.isPending} onClick={handleSaveChannel}>
                <Save className="h-3.5 w-3.5" />
                {saveChMut.isPending ? '保存中…' : '保存模板'}
              </Button>
            </div>
          </div>
        }
      >
        <div ref={channelBodyRef} className="space-y-4">
          <FormSection title="模板信息" icon={<Webhook className="h-3.5 w-3.5" />}>
            <div className="grid gap-3.5 sm:grid-cols-2">
              <FormField label="模板标识（ID）" required={!editingCh} fieldId="id" error={cErrors.id} shakeKey={cShake}>
                {editingCh ? (
                  <ReadOnlyValue value={cf.id} />
                ) : (
                  <WellInput
                    mono
                    invalid={Boolean(cErrors.id)}
                    value={cf.id}
                    onChange={(e) => patchCh({ id: e.target.value }, 'id')}
                    onBlur={() => {
                      const msg = validateChannelField('id', cf, true);
                      setCErrors((p) => { const c = { ...p }; if (msg) c.id = msg; else delete c.id; return c; });
                    }}
                    placeholder="如 am-pay-core"
                  />
                )}
              </FormField>
              <FormField label="模板名称" required fieldId="name" error={cErrors.name} shakeKey={cShake}>
                <WellInput
                  invalid={Boolean(cErrors.name)}
                  value={cf.name}
                  onChange={(e) => patchCh({ name: e.target.value }, 'name')}
                  onBlur={() => {
                    const msg = validateChannelField('name', cf, !editingCh);
                    setCErrors((p) => { const c = { ...p }; if (msg) c.name = msg; else delete c.name; return c; });
                  }}
                  placeholder="如 支付核心 Alertmanager"
                />
              </FormField>
            </div>
            <FormField label="渠道类型">
              <WellSelect
                value={cf.channel_type}
                onChange={(e) => patchCh({ channel_type: e.target.value as 'alertmanager' | 'email' | 'webhook' })}
              >
                <option value="alertmanager">Alertmanager</option>
                <option value="email">邮件（Email）</option>
                <option value="webhook">Webhook</option>
              </WellSelect>
            </FormField>
            <SettingRow
              title="启用该渠道模板"
              description="关闭后新建告警规则时将不可选用"
              control={
                <ToggleSwitch
                  size="sm"
                  ariaLabel="启用该渠道模板"
                  checked={cf.enabled}
                  onChange={(enabled) => patchCh({ enabled })}
                />
              }
            />
          </FormSection>

          <FormSection title="渠道配置（JSON）" icon={<Code2 className="h-3.5 w-3.5" />}>
            <FormField label="配置内容" required fieldId="configText" error={cErrors.configText} shakeKey={cShake}>
              <WellTextarea
                rows={7}
                mono
                invalid={Boolean(cErrors.configText)}
                value={cf.configText}
                onChange={(e) => patchCh({ configText: e.target.value }, 'configText')}
                onBlur={() => {
                  const msg = validateChannelField('configText', cf, !editingCh);
                  setCErrors((p) => { const c = { ...p }; if (msg) c.configText = msg; else delete c.configText; return c; });
                }}
              />
            </FormField>
          </FormSection>
        </div>
      </Sheet>

      <ConfirmDialog
        open={!!targetToDelete}
        title="删除网关目标"
        targetLabel={targetToDelete ? `${targetToDelete.name} · ${targetToDelete.id}` : undefined}
        description="将删除网关配置，依赖此目标的规则同步和告警操作可能失败。"
        confirmLabel="确认删除"
        loading={deleteTargetMut.isPending}
        loadingLabel="删除中…"
        onCancel={() => setTargetToDelete(null)}
        onConfirm={() => targetToDelete && deleteTargetMut.mutate(targetToDelete.id, { onSuccess: () => setTargetToDelete(null) })}
      />

      <ConfirmDialog
        open={!!channelToDelete}
        title="删除告警渠道模板"
        targetLabel={channelToDelete ? `${channelToDelete.name} · ${channelToDelete.id}` : undefined}
        description="删除后无法再使用此模板配置告警渠道。"
        confirmLabel="确认删除"
        loading={deleteChMut.isPending}
        loadingLabel="删除中…"
        onCancel={() => setChannelToDelete(null)}
        onConfirm={() => channelToDelete && deleteChMut.mutate(channelToDelete.id, { onSuccess: () => setChannelToDelete(null) })}
      />

      <UnsavedChangesDialog
        open={tConfirmClose}
        title="放弃尚未保存的修改？"
        description="关闭后，刚才编辑的网关目标信息将不会保存。"
        stayLabel="继续编辑"
        leaveLabel="放弃并关闭"
        onStay={() => setTConfirmClose(false)}
        onLeave={() => { setTConfirmClose(false); setTargetOpen(false); setTErrors({}); }}
      />
      <UnsavedChangesDialog
        open={cConfirmClose}
        title="放弃尚未保存的修改？"
        description="关闭后，刚才编辑的渠道模板将不会保存。"
        stayLabel="继续编辑"
        leaveLabel="放弃并关闭"
        onStay={() => setCConfirmClose(false)}
        onLeave={() => { setCConfirmClose(false); setChOpen(false); setCErrors({}); }}
      />
    </div>
  );
}
