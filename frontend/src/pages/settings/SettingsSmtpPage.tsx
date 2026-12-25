import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  CheckCircle2,
  KeyRound,
  Lock,
  Mail,
  Send,
  Server,
  ShieldCheck,
  ShieldOff,
  User,
} from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/api/client';

import { Badge, Button, Card } from '@/components/ui/primitives';
import { ToggleSwitch } from '@/components/ui/ToggleSwitch';
import {
  FloatingSaveBar,
  FormField,
  NumberInput,
  SecretInput,
  SettingRow,
  WellInput,
  createSecretValue,
  focusFirstInvalidField,
  hasEffectiveSecret,
  isSecretDirty,
  toSecretPayload,
  useRegisterUnsavedGuard,
  validateNumberRange,
  type SecretValue,
} from '@/components/ui/form-kit';
import { cn } from '@/lib/utils';
import type { SmtpSettingsResponse } from '@/pages/elastalert/types';

type SmtpSecurity = 'starttls' | 'ssl' | 'none';

const SECURITY_OPTIONS: Array<{
  value: SmtpSecurity;
  label: string;
  port: number;
  desc: string;
  icon: typeof Lock;
}> = [
  { value: 'starttls', label: 'STARTTLS', port: 587, desc: '显式加密 · 推荐', icon: ShieldCheck },
  { value: 'ssl', label: 'SSL / TLS', port: 465, desc: '隐式加密通道', icon: Lock },
  { value: 'none', label: '明文无加密', port: 25, desc: '仅限可信内网中继', icon: ShieldOff },
];

const STANDARD_PORTS = new Set(['25', '465', '587']);

interface SmtpDraft {
  host: string;
  port: string;
  security: SmtpSecurity;
  username: string;
  password: SecretValue;
  from_email: string;
  from_name: string;
  verify_tls: boolean;
  timeout_seconds: string;
}

const DEFAULT_DRAFT: SmtpDraft = {
  host: '',
  port: '587',
  security: 'starttls',
  username: '',
  password: createSecretValue(false),
  from_email: '',
  from_name: 'DevOps Agent V2',
  verify_tls: true,
  timeout_seconds: '15',
};

function apiToDraft(data: SmtpSettingsResponse): SmtpDraft {
  return {
    host: data.host || '',
    port: String(data.port || 587),
    security: data.security || 'starttls',
    username: data.username || '',
    password: createSecretValue(Boolean(data.has_password)),
    from_email: data.from_email || '',
    from_name: data.from_name || 'DevOps Agent V2',
    verify_tls: data.verify_tls !== false,
    timeout_seconds: String(data.timeout_seconds || 15),
  };
}

function validateSmtpField(fieldId: string, d: SmtpDraft): string {
  if (fieldId === 'host') return d.host.trim() ? '' : '请填写邮件服务器地址';
  if (fieldId === 'port') return validateNumberRange(d.port, { min: 1, max: 65535, integer: true, required: true });
  if (fieldId === 'timeout_seconds') {
    return validateNumberRange(d.timeout_seconds, { min: 3, max: 60, integer: true, required: true, unit: '秒' });
  }
  return '';
}

const FIELD_ORDER = ['host', 'port', 'timeout_seconds'];

export function SettingsSmtpPage() {
  const qc = useQueryClient();
  const containerRef = useRef<HTMLDivElement>(null);

  const [baseline, setBaseline] = useState<SmtpDraft | null>(null);
  const [form, setForm] = useState<SmtpDraft>(DEFAULT_DRAFT);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [shakeKey, setShakeKey] = useState(0);
  const [dockShake, setDockShake] = useState(0);
  const [testEmail, setTestEmail] = useState('');
  const [lastTest, setLastTest] = useState<{ ok: boolean; detail: string; at: string } | null>(null);

  const { data: smtpData } = useQuery({
    queryKey: ['settings-smtp'],
    queryFn: () => apiFetch<SmtpSettingsResponse>('/api/v2/settings/smtp'),
  });

  useEffect(() => {
    if (!smtpData) return;
    const next = apiToDraft(smtpData);
    setBaseline(next);
    setForm(next);
    setErrors({});
  }, [smtpData]);

  const dirtyCount = useMemo(() => {
    if (!baseline) return 0;
    let n = 0;
    if (form.host !== baseline.host) n++;
    if (form.port !== baseline.port) n++;
    if (form.security !== baseline.security) n++;
    if (form.username !== baseline.username) n++;
    if (isSecretDirty(form.password)) n++;
    if (form.from_email !== baseline.from_email) n++;
    if (form.from_name !== baseline.from_name) n++;
    if (form.verify_tls !== baseline.verify_tls) n++;
    if (form.timeout_seconds !== baseline.timeout_seconds) n++;
    return n;
  }, [form, baseline]);

  const handleDiscard = () => {
    if (!baseline) return;
    setForm(baseline);
    setErrors({});
    toast.info('已取消未保存的修改');
  };

  useRegisterUnsavedGuard('settings-smtp', {
    dirty: dirtyCount > 0,
    title: '邮件发送通道有未保存修改',
    description: `当前页面还有 ${dirtyCount} 项修改未保存，离开后这些改动将丢失。`,
    onNudge: () => setDockShake((n) => n + 1),
    onDiscard: () => {
      if (baseline) setForm(baseline);
      setErrors({});
    },
  });

  const saveMut = useMutation({
    mutationFn: (d: SmtpDraft) => {
      const pwd = toSecretPayload(d.password);
      return apiFetch<SmtpSettingsResponse>('/api/v2/settings/smtp', {
        method: 'PUT',
        body: JSON.stringify({
          host: d.host.trim(),
          port: Number(d.port),
          security: d.security,
          username: d.username.trim(),
          password: pwd.value,
          clear_password: pwd.clear,
          from_email: d.from_email.trim(),
          from_name: d.from_name.trim(),
          verify_tls: d.verify_tls,
          timeout_seconds: Number(d.timeout_seconds),
        }),
      });
    },
    onSuccess: (updated) => {
      const next = apiToDraft(updated);
      setBaseline(next);
      setForm(next);
      qc.invalidateQueries({ queryKey: ['settings-smtp'] });
      qc.invalidateQueries({ queryKey: ['elastalert-weekly-report-config'] });
      toast.success('邮件发送通道配置已保存');
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const testMut = useMutation({
    mutationFn: () =>
      apiFetch<{ ok: boolean; to: string[] }>('/api/v2/settings/smtp/test', {
        method: 'POST',
        body: JSON.stringify({ to_email: testEmail.trim() }),
      }),
    onSuccess: (res) => {
      const msg = `测试邮件已投递至 ${res.to.join(', ')}`;
      setLastTest({ ok: true, detail: msg, at: new Date().toLocaleTimeString('zh-CN', { hour12: false }) });
      toast.success(msg);
    },
    onError: (e: Error) => {
      setLastTest({ ok: false, detail: e.message, at: new Date().toLocaleTimeString('zh-CN', { hour12: false }) });
      toast.error(e.message);
    },
  });

  const patchForm = (patch: Partial<SmtpDraft>, fid?: string) => {
    const next = { ...form, ...patch };
    setForm(next);
    if (fid && errors[fid]) {
      const msg = validateSmtpField(fid, next);
      setErrors((p) => { const c = { ...p }; if (msg) c[fid] = msg; else delete c[fid]; return c; });
    }
  };

  const handleBlur = (fid: string) => {
    const msg = validateSmtpField(fid, form);
    setErrors((p) => { const c = { ...p }; if (msg) c[fid] = msg; else delete c[fid]; return c; });
  };

  const selectSecurity = (sec: SmtpSecurity) => {
    const preset = SECURITY_OPTIONS.find((o) => o.value === sec);
    patchForm({
      security: sec,
      port: preset && STANDARD_PORTS.has(form.port.trim()) ? String(preset.port) : form.port,
    });
  };

  const handleSave = () => {
    const nextErr: Record<string, string> = {};
    for (const fid of FIELD_ORDER) {
      const msg = validateSmtpField(fid, form);
      if (msg) nextErr[fid] = msg;
    }
    if (Object.keys(nextErr).length > 0) {
      setErrors(nextErr);
      setShakeKey((k) => k + 1);
      setDockShake((n) => n + 1);
      const firstId = FIELD_ORDER.find((id) => nextErr[id]);
      if (firstId) window.setTimeout(() => focusFirstInvalidField(firstId, containerRef.current || document), 40);
      toast.error('请先修正标红的配置项后再保存');
      return;
    }
    saveMut.mutate(form);
  };

  const isDirty = dirtyCount > 0;
  const effectiveFrom = form.from_email.trim() || form.username.trim();
  const relayPreview = form.host.trim()
    ? `${form.security}://${form.host.trim()}:${form.port.trim() || '587'}`
    : '尚未配置 SMTP 主机';
  const envelopePreview = effectiveFrom
    ? `${form.from_name.trim() || 'DevOps Agent V2'} <${effectiveFrom}>`
    : '尚未配置发件人邮箱';

  return (
    <div ref={containerRef} className="space-y-5 pb-20">
      {/* Header */}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-lg leading-7 font-semibold tracking-tight text-[var(--text)]">邮件发送通道</h2>
            <Badge tone={smtpData?.configured ? 'success' : 'warning'}>
              {smtpData?.configured ? '已就绪' : '待配置'}
            </Badge>
            {isDirty && <Badge tone="accent">{dirtyCount} 项待保存</Badge>}
          </div>
          <p className="mt-0.5 text-xs leading-4 text-[var(--text-muted)]">
            平台共享发信通道，供每周告警汇总邮件及运维通知统一使用。
          </p>
        </div>
      </div>

      {/* Live Relay Summary Strip */}
      <div
        className="lg-card overflow-hidden rounded-2xl"
      >
        <div className="brand-bar h-0.5 w-full opacity-90" />
        <div className="grid grid-cols-1 divide-y divide-slate-900/10 dark:divide-white/10 sm:grid-cols-12 sm:divide-x sm:divide-y-0">
          <div className="flex items-center gap-3 px-4 py-3.5 sm:col-span-3">
            <div
              className={cn(
                'flex h-8 w-8 shrink-0 items-center justify-center rounded-xl',
                smtpData?.configured
                  ? 'bg-[var(--success-soft)] text-[var(--success)]'
                  : 'bg-[var(--warning-soft)] text-[var(--warning)]',
              )}
            >
              <Mail className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <div className="text-[11px] text-[var(--text-subtle)]">通道状态</div>
              <div className="mt-0.5 flex items-center gap-1.5 text-xs font-semibold text-[var(--text)]">
                <span className={cn('h-1.5 w-1.5 rounded-full', smtpData?.configured ? 'bg-[var(--success)]' : 'bg-[var(--warning)]')} />
                <span>{smtpData?.configured ? '发信通道已就绪' : '待完成配置'}</span>
              </div>
            </div>
          </div>

          <div className="min-w-0 px-4 py-3.5 sm:col-span-4">
            <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--text-subtle)]">
              <span>中继地址</span>
              <span className="font-mono uppercase">{form.security}</span>
            </div>
            <div className="mt-1 truncate font-mono text-xs font-medium text-[var(--text)]" title={relayPreview}>
              {relayPreview}
            </div>
          </div>

          <div className="min-w-0 px-4 py-3.5 sm:col-span-5">
            <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--text-subtle)]">
              <span>发件人信息</span>
              {hasEffectiveSecret(form.password) && (
                <span className="inline-flex items-center gap-1 text-[10.5px] text-[var(--success)]">
                  <KeyRound className="h-2.5 w-2.5" />密码加密托管
                </span>
              )}
            </div>
            <div className="mt-1 truncate font-mono text-xs font-medium text-[var(--text)]" title={envelopePreview}>
              {envelopePreview}
            </div>
          </div>
        </div>
      </div>

      {/* Unified Config & Test Card */}
      <Card className="lg-prism divide-y divide-slate-900/10 overflow-hidden dark:divide-white/10">
        {/* Part 1: Server & Transport */}
        <div className="space-y-4 p-5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Server className="h-4 w-4 text-[var(--accent)]" />
              <h2 className="text-sm font-semibold text-[var(--text)]">服务器与加密方式</h2>
            </div>
            <span className="text-[11px] text-[var(--text-subtle)]">切换加密协议时自动匹配默认端口</span>
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            {SECURITY_OPTIONS.map((opt) => {
              const Icon = opt.icon;
              const active = form.security === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  aria-pressed={active}
                  onClick={() => selectSecurity(opt.value)}
                  className={cn(
                    'lg-press flex items-center gap-2.5 rounded-xl border px-3 py-2.5 text-left transition-all cursor-pointer',
                    active
                      ? 'border-[var(--brand-blue)]/55 bg-[var(--accent-soft)]/76 backdrop-blur-md shadow-[0_3px_12px_-5px_rgba(0,68,124,0.24),inset_0_1px_0_rgba(255,255,255,0.75)] dark:border-sky-400/50 dark:bg-[var(--brand-blue)]/24 dark:shadow-none'
                      : 'border-slate-900/12 bg-white/30 backdrop-blur-sm hover:border-[var(--border-strong)] hover:bg-white/48 dark:border-white/12 dark:bg-white/[0.04] dark:hover:bg-white/[0.08]',
                  )}
                >
                  <div
                    className={cn(
                      'flex h-7 w-7 shrink-0 items-center justify-center rounded-lg',
                      active ? 'bg-[image:var(--brand-cta)] text-white shadow-xs' : 'bg-white/55 text-[var(--text-muted)] dark:bg-white/[0.08]',
                    )}
                  >
                    <Icon className="h-3.5 w-3.5" />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs font-semibold text-[var(--text)]">{opt.label}</span>
                      <span className="font-mono text-[10.5px] text-[var(--text-subtle)]">:{opt.port}</span>
                    </div>
                    <div className="text-[11px] text-[var(--text-muted)]">{opt.desc}</div>
                  </div>
                </button>
              );
            })}
          </div>

          <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-12">
            <FormField label="邮件服务器地址" required fieldId="host" error={errors.host} shakeKey={shakeKey} className="sm:col-span-6">
              <WellInput
                mono
                invalid={Boolean(errors.host)}
                value={form.host}
                onChange={(e) => patchForm({ host: e.target.value }, 'host')}
                onBlur={() => handleBlur('host')}
                placeholder="smtp.exmail.qq.com 或内网邮件中继地址"
              />
            </FormField>
            <FormField label="端口" required fieldId="port" error={errors.port} shakeKey={shakeKey} className="sm:col-span-3">
              <NumberInput
                value={form.port}
                onValueChange={(port) => patchForm({ port }, 'port')}
                onBlur={() => handleBlur('port')}
                invalid={Boolean(errors.port)}
              />
            </FormField>
            <FormField label="连接超时" fieldId="timeout_seconds" error={errors.timeout_seconds} shakeKey={shakeKey} className="sm:col-span-3">
              <NumberInput
                value={form.timeout_seconds}
                onValueChange={(timeout_seconds) => patchForm({ timeout_seconds }, 'timeout_seconds')}
                onBlur={() => handleBlur('timeout_seconds')}
                unit="秒"
                invalid={Boolean(errors.timeout_seconds)}
              />
            </FormField>
          </div>

          {form.security !== 'none' && (
            <SettingRow
              title="校验邮件服务器 TLS 证书"
              description="企业内网使用自签证书时可关闭"
              control={
                <ToggleSwitch
                  size="sm"
                  checked={form.verify_tls}
                  onChange={(verify_tls) => patchForm({ verify_tls })}
                  ariaLabel="校验 SMTP TLS 证书"
                />
              }
            />
          )}
        </div>

        {/* Part 2: Auth & Sender Identity */}
        <div className="space-y-4 p-5">
          <div className="flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-[var(--success)]" />
            <h2 className="text-sm font-semibold text-[var(--text)]">认证凭据与发件人信息</h2>
          </div>

          <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
            <FormField label="登录用户名" hint="免认证的内网邮件中继可留空">
              <WellInput
                mono
                prefix={<User className="h-3.5 w-3.5" />}
                value={form.username}
                onChange={(e) => patchForm({ username: e.target.value })}
                placeholder="ops-notify@company.com"
              />
            </FormField>

            <FormField label="登录密码 / 授权码">
              <SecretInput
                ariaLabel="SMTP 密码或授权码"
                value={form.password}
                onChange={(password) => patchForm({ password })}
                savedLabel="密码已加密保存"
                clearLabel="保存后将清空已保存密码"
                placeholder="输入登录密码或客户端授权码"
              />
            </FormField>

            <FormField label="发件人邮箱" required hint="留空时默认复用登录用户名">
              <WellInput
                mono
                value={form.from_email}
                onChange={(e) => patchForm({ from_email: e.target.value })}
                placeholder="ops-notify@company.com"
              />
            </FormField>

            <FormField label="发件人显示名称" hint="收件人在邮件列表看到的发件人名称">
              <WellInput
                value={form.from_name}
                onChange={(e) => patchForm({ from_name: e.target.value })}
                placeholder="统一运维智能体平台"
              />
            </FormField>
          </div>
        </div>

        {/* Part 3: Compact Flush Connectivity Test Footer */}
        <div className="space-y-2.5 bg-slate-900/[0.025] px-5 py-4 dark:bg-white/[0.025]">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Send className="h-3.5 w-3.5 text-[var(--text-muted)]" />
              <span className="text-xs font-semibold text-[var(--text)]">发信测试</span>
              {isDirty && (
                <span className="inline-flex items-center gap-1 text-[11px] text-[var(--warning)]">
                  <AlertCircle className="h-3 w-3" />请先保存后再测试最新参数
                </span>
              )}
            </div>
            <div className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-2 sm:max-w-md">
              <WellInput
                mono
                controlSize="sm"
                containerClassName="min-w-[200px] flex-1"
                value={testEmail}
                onChange={(e) => setTestEmail(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && testEmail.trim() && !testMut.isPending) testMut.mutate();
                }}
                placeholder="输入测试收件邮箱，如 ops@company.com"
              />
              <Button
                variant="outline"
                size="sm"
                disabled={!testEmail.trim() || testMut.isPending}
                onClick={() => testMut.mutate()}
              >
                <Mail className="h-3.5 w-3.5" />
                {testMut.isPending ? '发送中…' : '发送测试邮件'}
              </Button>
            </div>
          </div>

          {lastTest && (
            <div
              className={cn(
                'flex items-center justify-between gap-2 text-xs',
                lastTest.ok ? 'text-[var(--success)]' : 'text-[var(--danger)]',
              )}
            >
              <span className="inline-flex items-center gap-1.5 font-medium">
                {lastTest.ok ? <CheckCircle2 className="h-3.5 w-3.5 shrink-0" /> : <AlertCircle className="h-3.5 w-3.5 shrink-0" />}
                {lastTest.detail}
              </span>
              <span className="shrink-0 font-mono text-[11px] text-[var(--text-subtle)]">{lastTest.at}</span>
            </div>
          )}
        </div>
      </Card>

      <FloatingSaveBar
        dirtyCount={dirtyCount}
        summary={`有 ${dirtyCount} 项修改未保存`}
        discardLabel="取消修改"
        saveLabel="保存 SMTP 配置"
        saving={saveMut.isPending}
        shakeNonce={dockShake}
        onDiscard={handleDiscard}
        onSave={handleSave}
      />
    </div>
  );
}
