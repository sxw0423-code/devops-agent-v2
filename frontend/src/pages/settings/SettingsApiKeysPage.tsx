import { useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { KeyRound, Plus, Search, Trash2, X } from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/api/client';
import { SlidingSegmented } from '@/components/ui/LiquidGlass';
import { Badge, Button, Card, Sheet } from '@/components/ui/primitives';
import {
  FormField,
  FormSection,
  NumberInput,
  ReadOnlyValue,
  TagChipInput,
  UnsavedChangesDialog,
  WellInput,
  focusFirstInvalidField,
  useRegisterUnsavedGuard,
  validateNumberRange,
} from '@/components/ui/form-kit';
import { formatTime } from '@/lib/utils';

interface ApiKeyItem {
  id: string;
  name: string;
  key_prefix: string;
  scopes: string[];
  rate_limit_per_min: number;
  is_active: boolean;
  last_used_at?: string | null;
}

type KeyStatusFilter = 'all' | 'active' | 'revoked';

const DEFAULT_SCOPES = ['es_ops:chat', 'es_ops:triage', 'es_ops:run'];

export function SettingsApiKeysPage() {
  const qc = useQueryClient();
  const keyBodyRef = useRef<HTMLDivElement>(null);

  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<KeyStatusFilter>('all');

  const [keyOpen, setKeyOpen] = useState(false);
  const [keyForm, setKeyForm] = useState({
    name: '',
    scopes: [...DEFAULT_SCOPES],
    rate_limit_per_min: '30',
  });
  const [keyErrors, setKeyErrors] = useState<Record<string, string>>({});
  const [keyShake, setKeyShake] = useState(0);
  const [keyConfirmClose, setKeyConfirmClose] = useState(false);
  const [createdKey, setCreatedKey] = useState('');

  const { data: apiKeys = [] } = useQuery({
    queryKey: ['settings-apikeys'],
    queryFn: () => apiFetch<ApiKeyItem[]>('/api/v2/auth/api-keys'),
  });

  const filteredKeys = useMemo(() => {
    const kw = search.trim().toLowerCase();
    return apiKeys.filter((k) => {
      if (statusFilter === 'active' && !k.is_active) return false;
      if (statusFilter === 'revoked' && k.is_active) return false;
      if (!kw) return true;
      return (
        k.name.toLowerCase().includes(kw) ||
        k.key_prefix.toLowerCase().includes(kw) ||
        k.scopes.some((s) => s.toLowerCase().includes(kw))
      );
    });
  }, [apiKeys, search, statusFilter]);

  const keyDirty = useMemo(
    () =>
      keyOpen &&
      !createdKey &&
      Boolean(
        keyForm.name.trim() ||
          keyForm.rate_limit_per_min !== '30' ||
          keyForm.scopes.join(',') !== DEFAULT_SCOPES.join(','),
      ),
    [keyOpen, createdKey, keyForm],
  );

  useRegisterUnsavedGuard('settings-apikeys-drawer', {
    dirty: keyDirty,
    title: '放弃签发接口密钥？',
    description: '关闭后，已填写的调用方与限流信息将被清空。',
    onDiscard: () => setKeyOpen(false),
  });

  const resetKeyForm = () => {
    setKeyForm({ name: '', scopes: [...DEFAULT_SCOPES], rate_limit_per_min: '30' });
    setKeyErrors({});
    setCreatedKey('');
  };

  const createKey = useMutation({
    mutationFn: () =>
      apiFetch<{ plaintext_key: string }>('/api/v2/auth/api-keys', {
        method: 'POST',
        body: JSON.stringify({
          name: keyForm.name.trim(),
          scopes: keyForm.scopes,
          rate_limit_per_min: Number(keyForm.rate_limit_per_min),
        }),
      }),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ['settings-apikeys'] });
      setCreatedKey(res.plaintext_key);
      toast.success('接口密钥已签发，请立即复制保存');
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const [keyToRevoke, setKeyToRevoke] = useState<ApiKeyItem | null>(null);
  const revokeKey = useMutation({
    mutationFn: (id: string) => apiFetch(`/api/v2/auth/api-keys/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['settings-apikeys'] });
      toast.success('接口密钥已吊销');
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const handleSubmitKey = () => {
    const errs: Record<string, string> = {};
    if (!keyForm.name.trim()) errs.name = '请填写调用方名称';
    if (keyForm.scopes.length === 0) errs.scopes = '请至少配置一个授权范围';
    const rateErr = validateNumberRange(keyForm.rate_limit_per_min, {
      min: 1,
      max: 6000,
      integer: true,
      required: true,
      unit: '次/分',
    });
    if (rateErr) errs.rate_limit_per_min = rateErr;
    if (Object.keys(errs).length > 0) {
      setKeyErrors(errs);
      setKeyShake((k) => k + 1);
      const firstId = ['name', 'scopes', 'rate_limit_per_min'].find((k) => errs[k]);
      if (firstId) focusFirstInvalidField(firstId, keyBodyRef.current || document);
      return;
    }
    createKey.mutate();
  };

  const activeCount = apiKeys.filter((k) => k.is_active).length;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-lg leading-7 font-semibold tracking-tight text-[var(--text)]">接口密钥</h2>
          <p className="mt-0.5 text-xs leading-4 text-[var(--text-muted)]">
            管理外部系统调用 <code className="font-mono">/api/v1</code> 自动化分诊与只读接口所需的访问密钥、授权范围与限流配额。
          </p>
        </div>
        <Button size="sm" onClick={() => { resetKeyForm(); setKeyOpen(true); }}>
          <Plus className="h-3.5 w-3.5" />
          签发密钥
        </Button>
      </div>

      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-slate-900/10 bg-[#00447C]/[0.035] px-4 py-3 dark:border-white/10 dark:bg-white/[0.03]">
          <WellInput
            controlSize="sm"
            containerClassName="w-full sm:w-64"
            prefix={<Search className="h-3.5 w-3.5" />}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索调用方名称、前缀或范围…"
            aria-label="搜索接口密钥"
            suffix={
              search ? (
                <button
                  type="button"
                  aria-label="清空搜索"
                  onClick={() => setSearch('')}
                  className="lg-press inline-flex h-5 w-5 items-center justify-center rounded-md text-[var(--text-subtle)] hover:bg-white/55 hover:text-[var(--text)] dark:hover:bg-white/[0.1] cursor-pointer"
                >
                  <X className="h-3 w-3" />
                </button>
              ) : undefined
            }
          />
          <div className="flex items-center gap-2.5">
            <span className="hidden text-[11px] text-[var(--text-subtle)] sm:inline">
              有效 {activeCount} / 共 {apiKeys.length} 个
            </span>
            <SlidingSegmented<KeyStatusFilter>
              size="xs"
              value={statusFilter}
              onChange={setStatusFilter}
              options={[
                { id: 'all', label: '全部' },
                { id: 'active', label: '有效' },
                { id: 'revoked', label: '已吊销' },
              ]}
            />
          </div>
        </div>

        <div className="divide-y divide-[var(--border)]/65">
          {filteredKeys.length === 0 ? (
            <div className="py-12 text-center text-xs text-[var(--text-subtle)]">
              <KeyRound className="mx-auto mb-2 h-6 w-6 opacity-45" />
              {apiKeys.length === 0 ? '暂无已签发的接口密钥，点击右上角「签发密钥」创建。' : '没有符合筛选条件的接口密钥。'}
            </div>
          ) : (
            filteredKeys.map((k) => (
              <div key={k.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5 text-xs">
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-[var(--text)]">{k.name}</span>
                    <span className="lg-well rounded-md px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-muted)]">
                      {k.key_prefix}…
                    </span>
                    <Badge tone={k.is_active ? 'success' : 'danger'}>{k.is_active ? '有效' : '已吊销'}</Badge>
                    <span className="text-[11px] text-[var(--text-subtle)]">
                      限流 {k.rate_limit_per_min} 次/分 · 最近调用 {formatTime(k.last_used_at)}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {k.scopes.map((scope) => (
                      <span
                        key={scope}
                        className="rounded-md border border-slate-900/10 bg-white/36 px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-muted)] backdrop-blur-sm dark:border-white/12 dark:bg-white/[0.06]"
                      >
                        {scope}
                      </span>
                    ))}
                  </div>
                </div>
                {k.is_active && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="text-[var(--danger)] hover:bg-[var(--danger-soft)] hover:text-[var(--danger)]"
                    onClick={() => setKeyToRevoke(k)}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    吊销
                  </Button>
                )}
              </div>
            ))
          )}
        </div>
      </Card>

      <Sheet
        open={keyOpen}
        onClose={() => (keyDirty ? setKeyConfirmClose(true) : setKeyOpen(false))}
        title="签发外部集成接口密钥"
        description="密钥仅允许调用已授权的只读与分诊接口，签发后请妥善保管"
        widthClass="max-w-lg"
        footer={
          createdKey ? (
            <Button size="sm" onClick={() => setKeyOpen(false)}>我已保存，关闭</Button>
          ) : (
            <>
              <Button variant="outline" size="sm" onClick={() => (keyDirty ? setKeyConfirmClose(true) : setKeyOpen(false))}>取消</Button>
              <Button size="sm" disabled={createKey.isPending} onClick={handleSubmitKey}>
                {createKey.isPending ? '签发中…' : '立即签发'}
              </Button>
            </>
          )
        }
      >
        {createdKey ? (
          <div className="space-y-3">
            <div className="lg-card-dense lg-prism overflow-hidden rounded-2xl border border-[var(--warning)]/35 bg-[var(--warning-soft)]/52 backdrop-blur-md dark:border-amber-400/25 dark:bg-[var(--warning-soft)]/24">
              <div className="brand-bar h-0.5 w-full opacity-90" />
              <div className="px-3.5 py-2.5 text-xs text-[var(--warning)]">
                密钥明文仅此一次展示，关闭后将无法再次查看，请立即复制并妥善保存：
              </div>
            </div>
            <ReadOnlyValue value={createdKey} />
          </div>
        ) : (
          <div ref={keyBodyRef} className="space-y-4">
            <FormSection title="密钥配置" icon={<KeyRound className="h-3.5 w-3.5" />}>
              <FormField label="调用方名称" required fieldId="name" error={keyErrors.name} shakeKey={keyShake}>
                <WellInput
                  invalid={Boolean(keyErrors.name)}
                  value={keyForm.name}
                  onChange={(e) => {
                    const name = e.target.value;
                    setKeyForm((p) => ({ ...p, name }));
                    if (keyErrors.name && name.trim()) setKeyErrors((p) => { const c = { ...p }; delete c.name; return c; });
                  }}
                  placeholder="例如 客诉工单自动分诊平台"
                />
              </FormField>

              <FormField
                label="授权范围（Scopes）"
                required
                fieldId="scopes"
                error={keyErrors.scopes}
                shakeKey={keyShake}
                hint="支持 es_ops:chat、es_ops:triage、es_ops:run 或指定剧本 playbook:<id>"
              >
                <TagChipInput
                  ariaLabel="接口授权范围"
                  invalid={Boolean(keyErrors.scopes)}
                  value={keyForm.scopes}
                  onChange={(scopes) => {
                    setKeyForm((p) => ({ ...p, scopes }));
                    if (keyErrors.scopes && scopes.length > 0) setKeyErrors((p) => { const c = { ...p }; delete c.scopes; return c; });
                  }}
                />
              </FormField>

              <FormField label="每分钟调用限流" fieldId="rate_limit_per_min" error={keyErrors.rate_limit_per_min} shakeKey={keyShake}>
                <NumberInput
                  value={keyForm.rate_limit_per_min}
                  onValueChange={(rate_limit_per_min) => {
                    setKeyForm((p) => ({ ...p, rate_limit_per_min }));
                    if (keyErrors.rate_limit_per_min) {
                      const err = validateNumberRange(rate_limit_per_min, {
                        min: 1,
                        max: 6000,
                        integer: true,
                        required: true,
                        unit: '次/分',
                      });
                      setKeyErrors((p) => { const c = { ...p }; if (err) c.rate_limit_per_min = err; else delete c.rate_limit_per_min; return c; });
                    }
                  }}
                  unit="次/分"
                  invalid={Boolean(keyErrors.rate_limit_per_min)}
                />
              </FormField>
            </FormSection>
          </div>
        )}
      </Sheet>

      <ConfirmDialog
        open={!!keyToRevoke}
        title="吊销接口密钥"
        targetLabel={keyToRevoke ? `${keyToRevoke.name} · ${keyToRevoke.key_prefix}…` : undefined}
        description="吊销后密钥将立即失效，使用它的接口调用将失败。此操作无法撤销。"
        confirmLabel="确认吊销"
        loading={revokeKey.isPending}
        loadingLabel="吊销中…"
        onCancel={() => setKeyToRevoke(null)}
        onConfirm={() => keyToRevoke && revokeKey.mutate(keyToRevoke.id, { onSuccess: () => setKeyToRevoke(null) })}
      />

      <UnsavedChangesDialog
        open={keyConfirmClose}
        title="放弃签发接口密钥？"
        description="关闭后，已填写的调用方与限流信息将被清空。"
        stayLabel="继续填写"
        leaveLabel="放弃并关闭"
        onStay={() => setKeyConfirmClose(false)}
        onLeave={() => { setKeyConfirmClose(false); setKeyOpen(false); }}
      />
    </div>
  );
}
