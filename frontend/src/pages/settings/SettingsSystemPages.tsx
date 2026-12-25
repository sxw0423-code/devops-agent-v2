import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Check, KeyRound, Monitor, Moon, Palette, Sun } from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/api/client';
import { Button, Card } from '@/components/ui/primitives';
import {
  FormField,
  FormSection,
  SecretInput,
  createSecretValue,
  useRegisterUnsavedGuard,
  type SecretValue,
} from '@/components/ui/form-kit';
import { useAuth } from '@/hooks/useAuth';
import { cn, useTheme, type ThemeMode } from '@/lib/utils';

export function SettingsPreferencesPage() {
  const { user } = useAuth();
  const { mode, setMode } = useTheme();
  const [currentPwd, setCurrentPwd] = useState<SecretValue>(() => createSecretValue(false));
  const [newPwd, setNewPwd] = useState<SecretValue>(() => createSecretValue(false));
  const [pwdErr, setPwdErr] = useState('');
  const [shakeKey, setShakeKey] = useState(0);

  const pwdDirty = user?.auth_source === 'local' && (currentPwd.value.length > 0 || newPwd.value.length > 0);

  useRegisterUnsavedGuard('settings-preferences-password', {
    dirty: pwdDirty,
    title: '密码修改尚未提交，确定离开？',
    description: '您已填写新的登录密码内容，离开后将清空已输入的密码。',
    onDiscard: () => {
      setCurrentPwd(createSecretValue(false));
      setNewPwd(createSecretValue(false));
      setPwdErr('');
    },
  });

  const changePwd = useMutation({
    mutationFn: () =>
      apiFetch('/api/v2/auth/change-password', {
        method: 'POST',
        body: JSON.stringify({ current_password: currentPwd.value, new_password: newPwd.value }),
      }),
    onSuccess: () => {
      setCurrentPwd(createSecretValue(false));
      setNewPwd(createSecretValue(false));
      setPwdErr('');
      toast.success('登录密码已更新');
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const handleSubmitPwd = () => {
    if (!currentPwd.value) {
      setPwdErr('请填写当前密码');
      setShakeKey((k) => k + 1);
      return;
    }
    if (newPwd.value.length < 8) {
      setPwdErr('新密码长度至少 8 位');
      setShakeKey((k) => k + 1);
      return;
    }
    setPwdErr('');
    changePwd.mutate();
  };

  const modes: Array<{ key: ThemeMode; label: string; desc: string; icon: typeof Sun }> = [
    { key: 'light', label: '浅色主题', desc: '通透明亮，适合日常办公', icon: Sun },
    { key: 'dark', label: '深色主题', desc: '低眩光深海质感，夜间值守护眼', icon: Moon },
    { key: 'system', label: '跟随系统', desc: '自动同步操作系统浅/深外观', icon: Monitor },
  ];

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-lg leading-7 font-semibold tracking-tight text-[var(--text)]">个人偏好与账号安全</h2>
          <p className="mt-0.5 text-xs leading-4 text-[var(--text-muted)]">
            自定义工作台界面外观，本地账号可在此更新登录密码。
          </p>
        </div>
      </div>

      <Card className="space-y-3.5 p-5">
        <div className="flex items-center gap-2 text-sm font-semibold text-[var(--text)]">
          <Palette className="h-4 w-4 text-[var(--accent)]" />
          <span>外观主题</span>
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          {modes.map((m) => {
            const Icon = m.icon;
            const active = mode === m.key;
            return (
              <button
                key={m.key}
                type="button"
                aria-pressed={active}
                onClick={() => setMode(m.key)}
                className={cn(
                  'lg-press relative flex flex-col items-start gap-2 rounded-2xl border p-4 text-left transition-all cursor-pointer',
                  active
                    ? 'border-[var(--brand-blue)]/65 bg-[var(--accent-soft)]/85 shadow-[0_6px_18px_-8px_rgba(0,68,124,0.32)] dark:border-sky-400/50 dark:bg-[var(--brand-blue)]/25 dark:shadow-none'
                    : 'border-slate-900/12 bg-slate-900/[0.035] hover:border-[var(--border-strong)] hover:bg-slate-900/[0.07] dark:border-white/12 dark:bg-white/[0.04] dark:hover:bg-white/[0.08]',
                )}
              >
                <div className="flex w-full items-center justify-between">
                  <span
                    className={cn(
                      'flex h-8 w-8 items-center justify-center rounded-xl',
                      active ? 'bg-[image:var(--brand-cta)] text-white shadow-xs' : 'bg-slate-900/[0.06] text-[var(--text-muted)] dark:bg-white/[0.08]',
                    )}
                  >
                    <Icon className="h-4 w-4" />
                  </span>
                  {active && (
                    <span className="flex h-5 w-5 items-center justify-center rounded-full bg-[var(--accent)] text-white">
                      <Check className="h-3 w-3 stroke-[3]" />
                    </span>
                  )}
                </div>
                <div>
                  <div className="text-xs font-semibold text-[var(--text)]">{m.label}</div>
                  <div className="mt-0.5 text-[11px] text-[var(--text-subtle)]">{m.desc}</div>
                </div>
              </button>
            );
          })}
        </div>
      </Card>

      {user?.auth_source === 'local' && (
        <FormSection
          title="修改本地登录密码"
          description="建议使用字母、数字与符号组合的强密码"
          icon={<KeyRound className="h-3.5 w-3.5" />}
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <FormField label="当前密码" required>
              <SecretInput
                ariaLabel="当前密码"
                value={currentPwd}
                onChange={(v) => { setCurrentPwd(v); if (pwdErr) setPwdErr(''); }}
                placeholder="请输入当前登录密码"
              />
            </FormField>
            <FormField label="新密码（至少 8 位）" required error={pwdErr} shakeKey={shakeKey}>
              <SecretInput
                ariaLabel="新密码"
                invalid={Boolean(pwdErr)}
                value={newPwd}
                onChange={(v) => { setNewPwd(v); if (pwdErr && v.value.length >= 8) setPwdErr(''); }}
                placeholder="请输入不少于 8 位的新密码"
              />
            </FormField>
          </div>
          <div className="flex justify-end">
            <Button size="sm" disabled={changePwd.isPending} onClick={handleSubmitPwd}>
              {changePwd.isPending ? '更新中…' : '更新密码'}
            </Button>
          </div>
        </FormSection>
      )}
    </div>
  );
}
