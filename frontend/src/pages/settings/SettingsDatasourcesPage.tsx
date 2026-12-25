import { useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Database,
  FlaskConical,
  Globe,
  KeyRound,
  Plus,
  Save,
  Server,
  Trash2,
  User,
} from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/api/client';
import type { DatasourceItem } from '@/api/types';
import { SlidingSegmented } from '@/components/ui/LiquidGlass';
import { ToggleSwitch } from '@/components/ui/ToggleSwitch';
import { Badge, Button, Card, Sheet } from '@/components/ui/primitives';
import {
  FormField,
  FormSection,
  NumberInput,
  ReadOnlyValue,
  SecretInput,
  SettingRow,
  UnsavedChangesDialog,
  WellInput,
  WellSelect,
  createSecretValue,
  focusFirstInvalidField,
  isSecretDirty,
  toSecretPayload,
  useRegisterUnsavedGuard,
  validateNumberRange,
  type SecretValue,
} from '@/components/ui/form-kit';

type KindFilter = '' | DatasourceItem['kind'];

interface DatasourceDraft {
  id: string;
  name: string;
  kind: DatasourceItem['kind'];
  endpoint: string;
  prod_es_endpoint: string;
  username: string;
  secret: SecretValue;
  database: string;
  timeout_seconds: string;
  verify_tls: boolean;
  enabled: boolean;
  extra_options: Record<string, unknown>;
}

const KIND_LABELS: Record<DatasourceItem['kind'], string> = {
  elasticsearch: 'ES 集群',
  mysql: '只读 MySQL',
};

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,62}$/;
const FIELD_ORDER = ['id', 'name', 'endpoint', 'timeout_seconds'];

function itemToDraft(item?: DatasourceItem): DatasourceDraft {
  if (!item) {
    return {
      id: '',
      name: '',
      kind: 'elasticsearch',
      endpoint: '',
      prod_es_endpoint: '',
      username: '',
      secret: createSecretValue(false),
      database: '',
      timeout_seconds: '30',
      verify_tls: true,
      enabled: true,
      extra_options: {},
    };
  }
  const opts = (item.options || {}) as Record<string, unknown>;
  return {
    id: item.id,
    name: item.name,
    kind: item.kind,
    endpoint: item.endpoint,
    prod_es_endpoint: String(opts.prod_es_endpoint || ''),
    username: item.username || '',
    secret: createSecretValue(Boolean(item.has_secret)),
    database: String(opts.database || ''),
    timeout_seconds: String(opts.timeout_seconds ?? 30),
    verify_tls: opts.verify_tls !== false,
    enabled: item.enabled,
    extra_options: opts,
  };
}

function isDraftDirty(cur: DatasourceDraft, base: DatasourceDraft): boolean {
  return (
    cur.id !== base.id ||
    cur.name !== base.name ||
    cur.kind !== base.kind ||
    cur.endpoint !== base.endpoint ||
    cur.prod_es_endpoint !== base.prod_es_endpoint ||
    cur.username !== base.username ||
    isSecretDirty(cur.secret) ||
    cur.database !== base.database ||
    cur.timeout_seconds !== base.timeout_seconds ||
    cur.verify_tls !== base.verify_tls ||
    cur.enabled !== base.enabled
  );
}

function validateField(fieldId: string, d: DatasourceDraft, isNew: boolean): string {
  if (fieldId === 'id' && isNew) {
    if (!d.id.trim()) return '请填写数据源标识';
    if (!SLUG_RE.test(d.id.trim())) return '请使用 2~63 位小写字母、数字、- 或 _，且以字母或数字开头';
    return '';
  }
  if (fieldId === 'name') return d.name.trim() ? '' : '请填写数据源名称';
  if (fieldId === 'endpoint') return d.endpoint.trim() ? '' : '请填写访问地址';
  if (fieldId === 'timeout_seconds') {
    return validateNumberRange(d.timeout_seconds, { min: 5, max: 180, integer: true, required: true, unit: '秒' });
  }
  return '';
}

export function SettingsDatasourcesPage() {
  const qc = useQueryClient();
  const drawerBodyRef = useRef<HTMLDivElement>(null);

  const [kindFilter, setKindFilter] = useState<KindFilter>('');
  const [sheetOpen, setSheetOpen] = useState(false);
  const [isNew, setIsNew] = useState(false);
  const [testingId, setTestingId] = useState('');
  const [baseline, setBaseline] = useState<DatasourceDraft>(() => itemToDraft());
  const [draft, setDraft] = useState<DatasourceDraft>(() => itemToDraft());
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [shakeKey, setShakeKey] = useState(0);
  const [confirmCloseOpen, setConfirmCloseOpen] = useState(false);

  const { data: items = [] } = useQuery({
    queryKey: ['settings-datasources', kindFilter],
    queryFn: () => apiFetch<DatasourceItem[]>(`/api/v2/settings/datasources${kindFilter ? `?kind=${kindFilter}` : ''}`),
  });

  const dirty = useMemo(() => sheetOpen && isDraftDirty(draft, baseline), [sheetOpen, draft, baseline]);

  useRegisterUnsavedGuard('settings-datasources-drawer', {
    dirty,
    title: '放弃尚未保存的修改？',
    description: '当前编辑的数据源配置尚未保存，离开后这些改动将丢失。',
    onDiscard: () => {
      setSheetOpen(false);
      setErrors({});
    },
  });

  const saveMut = useMutation({
    mutationFn: (d: DatasourceDraft) => {
      const nextOpts: Record<string, unknown> = {
        ...d.extra_options,
        verify_tls: d.verify_tls,
        timeout_seconds: Number(d.timeout_seconds),
      };
      if (d.kind === 'mysql' && d.database.trim()) nextOpts.database = d.database.trim();
      else delete nextOpts.database;
      if (d.kind === 'elasticsearch' && d.prod_es_endpoint.trim()) {
        nextOpts.prod_es_endpoint = d.prod_es_endpoint.trim();
      } else {
        delete nextOpts.prod_es_endpoint;
      }
      const secPayload = toSecretPayload(d.secret);
      return apiFetch(`/api/v2/settings/datasources/${d.id.trim()}`, {
        method: 'PUT',
        body: JSON.stringify({
          id: d.id.trim(),
          name: d.name.trim(),
          kind: d.kind,
          endpoint: d.endpoint.trim(),
          username: d.username.trim(),
          secret: secPayload.value,
          clear_secret: secPayload.clear,
          options: nextOpts,
          enabled: d.enabled,
        }),
      });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['settings-datasources'] });
      qc.invalidateQueries({ queryKey: ['settings-health'] });
      setSheetOpen(false);
      setErrors({});
      toast.success(isNew ? '数据源已新增' : '数据源配置已保存');
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const [deleteTarget, setDeleteTarget] = useState<DatasourceItem | null>(null);
  const delMut = useMutation({
    mutationFn: (id: string) => apiFetch(`/api/v2/settings/datasources/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['settings-datasources'] });
      toast.success('数据源已删除');
    },
    onError: (e: Error) => toast.error(e.message),
  });

  async function testConn(id: string) {
    setTestingId(id);
    try {
      const res = await apiFetch<{ ok: boolean; cluster_name?: string; version?: string; detail?: string }>(
        `/api/v2/es-ops/datasources/${id}/test`,
        { method: 'POST' },
      );
      if (res.ok) toast.success(`连通正常 ${res.cluster_name || ''} ${res.version || ''}`.trim());
      else toast.error(res.detail || '连通测试失败');
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '测试失败');
    } finally {
      setTestingId('');
    }
  }

  function openForm(item?: DatasourceItem) {
    const next = itemToDraft(item);
    setIsNew(!item);
    setBaseline(next);
    setDraft(next);
    setErrors({});
    setConfirmCloseOpen(false);
    setSheetOpen(true);
  }

  const requestClose = () => {
    if (dirty) {
      setConfirmCloseOpen(true);
      return;
    }
    setSheetOpen(false);
  };

  const patchDraft = (patch: Partial<DatasourceDraft>, fieldId?: string) => {
    const next = { ...draft, ...patch };
    setDraft(next);
    if (fieldId && errors[fieldId]) {
      const msg = validateField(fieldId, next, isNew);
      setErrors((prev) => {
        const copy = { ...prev };
        if (msg) copy[fieldId] = msg;
        else delete copy[fieldId];
        return copy;
      });
    }
  };

  const handleBlur = (fieldId: string) => {
    const msg = validateField(fieldId, draft, isNew);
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
      const msg = validateField(fid, draft, isNew);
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
    saveMut.mutate(draft);
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-lg leading-7 font-semibold tracking-tight text-[var(--text)]">智能体数据源</h2>
          <p className="mt-0.5 text-xs leading-4 text-[var(--text-muted)]">
            统一管理只读 ES 集群、业务只读 MySQL 与监控数据源，连接密钥均加密保存。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2.5">
          <SlidingSegmented<KindFilter>
            size="xs"
            value={kindFilter}
            onChange={setKindFilter}
            options={[
              { id: '', label: '全部' },
              { id: 'elasticsearch', label: 'Elasticsearch' },
              { id: 'mysql', label: 'MySQL' },
            ]}
          />
          <Button size="sm" onClick={() => openForm()}>
            <Plus className="h-4 w-4" />
            新增数据源
          </Button>
        </div>
      </div>

      <Card className="overflow-hidden">
        <div className="divide-y divide-[var(--border)]/65">
          {items.length === 0 && (
            <div className="py-12 text-center text-xs text-[var(--text-subtle)]">
              <Database className="mx-auto mb-2 h-6 w-6 opacity-50" />
              暂无数据源，点击右上角「新增数据源」接入 ES 或只读 MySQL。
            </div>
          )}
          {items.map((d) => (
            <div key={d.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5 text-xs">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold text-[var(--text)]">{d.name}</span>
                  <Badge tone="accent">{KIND_LABELS[d.kind] || d.kind}</Badge>
                  <Badge tone={d.enabled ? 'success' : 'neutral'}>{d.enabled ? '已启用' : '已停用'}</Badge>
                  {d.kind === 'elasticsearch' && (
                    <Badge tone={d.options?.prod_es_endpoint ? 'warning' : 'neutral'}>
                      {d.options?.prod_es_endpoint ? '已设生产写入地址' : '仅平台只读 · 规则继承全局'}
                    </Badge>
                  )}
                </div>
                <div className="truncate font-mono text-[11px] text-[var(--text-subtle)]">
                  {d.id} · {d.kind === 'elasticsearch' ? `只读地址：${d.endpoint}` : d.endpoint}
                  {d.kind === 'elasticsearch' && d.options?.prod_es_endpoint
                    ? ` · 生产写入：${String(d.options.prod_es_endpoint)}`
                    : ''}
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                <Button variant="outline" size="sm" disabled={testingId === d.id} onClick={() => void testConn(d.id)}>
                  <FlaskConical className="h-3 w-3" />
                  {testingId === d.id ? '测试中…' : '测试连通'}
                </Button>
                <Button variant="ghost" size="sm" onClick={() => openForm(d)}>编辑</Button>
                <Button variant="ghost" size="icon" aria-label="删除数据源" onClick={() => setDeleteTarget(d)}>
                  <Trash2 className="h-3.5 w-3.5 text-[var(--danger)]" />
                </Button>
              </div>
            </div>
          ))}
        </div>
      </Card>

      <Sheet
        open={sheetOpen}
        onClose={requestClose}
        title={isNew ? '新增数据源' : `编辑数据源 · ${baseline.name}`}
        description="仅用于只读查询与回测，密码与访问令牌加密存储且不会回显明文"
        widthClass="max-w-xl"
        footer={
          <div className="flex w-full items-center justify-between gap-2">
            <span className="text-[11px] text-[var(--text-subtle)]">
              {dirty ? '有尚未保存的修改' : '当前无未保存改动'}
            </span>
            <div className="flex items-center gap-2">
              <Button variant="outline" size="sm" onClick={requestClose}>取消</Button>
              <Button size="sm" disabled={saveMut.isPending} onClick={handleSave}>
                <Save className="h-3.5 w-3.5" />
                {saveMut.isPending ? '保存中…' : isNew ? '新增数据源' : '保存配置'}
              </Button>
            </div>
          </div>
        }
      >
        <div ref={drawerBodyRef} className="space-y-4">
          {/* Live Preview Strip */}
          <div className="lg-card-dense lg-prism overflow-hidden rounded-2xl border border-slate-900/10 bg-white/30 backdrop-blur-md dark:border-white/10 dark:bg-white/[0.04]">
            <div className="brand-bar h-0.5 w-full opacity-90" />
            <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5">
              <div className="flex min-w-0 items-center gap-2">
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg border border-[var(--accent)]/15 bg-white/52 text-[var(--accent)] shadow-[inset_0_1px_0_rgba(255,255,255,0.85)] backdrop-blur-sm dark:border-sky-400/20 dark:bg-[var(--brand-blue)]/25 dark:text-sky-300">
                  <Database className="h-3.5 w-3.5" />
                </span>
                <span className="truncate font-mono text-xs font-semibold text-[var(--text)]">
                  {draft.endpoint.trim() || '待填写访问地址'}
                </span>
              </div>
              <Badge tone="accent">{KIND_LABELS[draft.kind]}</Badge>
            </div>
          </div>

          <FormSection
            title="连接信息"
            description="配置数据源标识、类型与只读访问地址"
            icon={<Server className="h-3.5 w-3.5" />}
          >
            <div className="grid gap-3.5 sm:grid-cols-2">
              <FormField label="数据源标识（ID）" required={isNew} fieldId="id" error={errors.id} shakeKey={shakeKey}>
                {isNew ? (
                  <WellInput
                    mono
                    invalid={Boolean(errors.id)}
                    value={draft.id}
                    onChange={(e) => patchDraft({ id: e.target.value }, 'id')}
                    onBlur={() => handleBlur('id')}
                    placeholder="如 es_prod"
                  />
                ) : (
                  <ReadOnlyValue value={draft.id} />
                )}
              </FormField>

              <FormField label="数据源类型" required>
                <WellSelect
                  value={draft.kind}
                  onChange={(e) => patchDraft({ kind: e.target.value as DatasourceItem['kind'] })}
                >
                  <option value="elasticsearch">Elasticsearch（日志与告警）</option>
                  <option value="mysql">MySQL（业务只读库）</option>
                </WellSelect>
              </FormField>
            </div>

            <FormField label="数据源名称" required fieldId="name" error={errors.name} shakeKey={shakeKey}>
              <WellInput
                invalid={Boolean(errors.name)}
                value={draft.name}
                onChange={(e) => patchDraft({ name: e.target.value }, 'name')}
                onBlur={() => handleBlur('name')}
                placeholder="例如 生产核心业务 ES 集群"
              />
            </FormField>

            <FormField
              label={draft.kind === 'elasticsearch' ? '平台只读访问地址（OA 侧）' : '服务访问地址'}
              required
              fieldId="endpoint"
              error={errors.endpoint}
              shakeKey={shakeKey}
              hint={
                draft.kind === 'elasticsearch'
                  ? '仅用于平台日志排查与 24 小时模拟回测，不会写入生产告警规则；请勿在地址中内嵌密码'
                  : '请勿在地址中直接拼接用户名和密码'
              }
            >
              <WellInput
                mono
                prefix={<Globe className="h-3.5 w-3.5" />}
                invalid={Boolean(errors.endpoint)}
                value={draft.endpoint}
                onChange={(e) => patchDraft({ endpoint: e.target.value }, 'endpoint')}
                onBlur={() => handleBlur('endpoint')}
                placeholder={draft.kind === 'mysql' ? '10.0.1.5:3306/orders' : 'https://es-prod.internal:9200'}
              />
            </FormField>

            {draft.kind === 'elasticsearch' && (
              <FormField
                label="生产规则写入地址（可选 · 与只读地址隔离）"
                hint="仅当新建非默认集群规则且需显式写入 es_host 时填写；留空则继承生产全局配置"
              >
                <WellInput
                  mono
                  value={draft.prod_es_endpoint}
                  onChange={(e) => patchDraft({ prod_es_endpoint: e.target.value })}
                  placeholder="留空表示继承生产全局配置"
                />
              </FormField>
            )}
          </FormSection>

          <FormSection
            title="认证与查询限制"
            description="配置账号密钥、单次查询超时与证书校验策略"
            icon={<KeyRound className="h-3.5 w-3.5" />}
          >
            <div className="grid gap-3.5 sm:grid-cols-2">
              <FormField label="用户名（可选）">
                <WellInput
                  mono
                  prefix={<User className="h-3.5 w-3.5" />}
                  value={draft.username}
                  onChange={(e) => patchDraft({ username: e.target.value })}
                  placeholder="免认证可留空"
                />
              </FormField>

              <FormField label="密码 / 访问令牌（可选）">
                <SecretInput
                  ariaLabel="密码或访问令牌"
                  value={draft.secret}
                  onChange={(next) => patchDraft({ secret: next })}
                  savedLabel="密钥已加密保存"
                  clearLabel="保存后将清空已保存密钥"
                  placeholder="输入密码或令牌"
                />
              </FormField>
            </div>

            <div className="grid gap-3.5 sm:grid-cols-2">
              <FormField
                label="单次查询超时"
                fieldId="timeout_seconds"
                error={errors.timeout_seconds}
                shakeKey={shakeKey}
                hint="默认 30 秒，大索引查询可调至 45 ~ 60 秒"
              >
                <NumberInput
                  value={draft.timeout_seconds}
                  onValueChange={(v) => patchDraft({ timeout_seconds: v }, 'timeout_seconds')}
                  onBlur={() => handleBlur('timeout_seconds')}
                  unit="秒"
                  invalid={Boolean(errors.timeout_seconds)}
                />
              </FormField>

              {draft.kind === 'mysql' && (
                <FormField label="默认数据库名（可选）">
                  <WellInput
                    mono
                    value={draft.database}
                    onChange={(e) => patchDraft({ database: e.target.value })}
                    placeholder="如 orders_readonly"
                  />
                </FormField>
              )}
            </div>

            <div className="space-y-2.5">
              <SettingRow
                title="校验 HTTPS / TLS 证书"
                description="内网使用自签证书时可关闭"
                control={
                  <ToggleSwitch
                    size="sm"
                    ariaLabel="校验 TLS 证书"
                    checked={draft.verify_tls}
                    onChange={(checked) => patchDraft({ verify_tls: checked })}
                  />
                }
              />
              <SettingRow
                title="启用该数据源"
                description="关闭后不会被日志排查或告警回测选中"
                control={
                  <ToggleSwitch
                    size="sm"
                    ariaLabel="启用数据源"
                    checked={draft.enabled}
                    onChange={(checked) => patchDraft({ enabled: checked })}
                  />
                }
              />
            </div>
          </FormSection>
        </div>
      </Sheet>

      <ConfirmDialog
        open={!!deleteTarget}
        title="删除数据源"
        targetLabel={deleteTarget ? `${deleteTarget.name} · ${deleteTarget.id}` : undefined}
        description="将删除连接配置，依赖此数据源的查询和任务可能无法运行。"
        confirmLabel="确认删除"
        loading={delMut.isPending}
        loadingLabel="删除中…"
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => deleteTarget && delMut.mutate(deleteTarget.id, { onSuccess: () => setDeleteTarget(null) })}
      />

      <UnsavedChangesDialog
        open={confirmCloseOpen}
        title="放弃尚未保存的修改？"
        description="关闭后，刚才编辑的数据源信息将不会保存。"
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
