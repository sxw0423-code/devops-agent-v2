import React, { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Eye, EyeOff } from 'lucide-react';
import { toast } from 'sonner';
import { BrandMark } from '@/components/ui/BrandMark';
import { handleSpecularPointerMove } from '@/components/ui/LiquidGlass';
import { FormField, WellInput } from '@/components/ui/form-kit';
import { Button } from '@/components/ui/primitives';
import { useAuth } from '@/hooks/useAuth';
import { sanitizeInternalRedirect } from '@/lib/redirect';

export function LoginPage() {
  const { login, user } = useAuth();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const redirectTarget = sanitizeInternalRedirect(searchParams.get('redirect'));
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [shakeKey, setShakeKey] = useState(0);

  useEffect(() => {
    if (user) {
      navigate(redirectTarget, { replace: true });
    }
  }, [user, redirectTarget, navigate]);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setSubmitting(true);
    try {
      await login(username, password);
      toast.success('欢迎回来');
      navigate(redirectTarget, { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : '登录失败');
      setShakeKey((k) => k + 1);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="lg-ambient-bg relative flex min-h-screen items-center justify-center overflow-hidden px-4">
      <div
        onPointerMove={handleSpecularPointerMove}
        className="lg-overlay lg-lens-refract lg-prism lg-specular lg-spring-pop relative z-10 w-full max-w-[392px] overflow-hidden rounded-[26px]"
      >
        <div className="brand-bar h-1 w-full" />
        <div className="p-8">
          <div className="mb-7 flex items-center gap-3.5">
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-slate-900/12 bg-slate-900/[0.05] shadow-[0_6px_16px_-6px_rgba(0,68,124,0.22),inset_0_1px_0_rgba(255,255,255,0.92)] dark:border-white/15 dark:bg-white/[0.08] dark:shadow-[0_6px_16px_-6px_rgba(0,0,0,0.45)]">
              <BrandMark size={32} />
            </div>
            <div>
              <h1 className="text-[17px] font-semibold tracking-tight text-[var(--text)]">统一运维智能体平台</h1>
              <p className="mt-0.5 text-xs text-[var(--text-muted)]">DevOps Agent V2 · 安全工作台登录</p>
            </div>
          </div>

          <form onSubmit={onSubmit} className="space-y-4">
            <FormField label="用户名" htmlFor="login-username" required>
              <WellInput
                id="login-username"
                autoFocus
                autoComplete="username"
                value={username}
                onChange={(e) => {
                  setUsername(e.target.value);
                  if (error) setError('');
                }}
                placeholder="本地账号或企业 LDAP 账号"
                containerClassName="h-10"
                invalid={Boolean(error)}
              />
            </FormField>
            <FormField label="密码" htmlFor="login-password" required error={error} shakeKey={shakeKey}>
              <WellInput
                id="login-password"
                type={showPassword ? 'text' : 'password'}
                autoComplete="current-password"
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  if (error) setError('');
                }}
                placeholder="请输入密码"
                containerClassName="h-10"
                invalid={Boolean(error)}
                suffix={
                  <button
                    type="button"
                    tabIndex={-1}
                    aria-label={showPassword ? '隐藏密码' : '显示密码'}
                    onClick={() => setShowPassword((v) => !v)}
                    className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-subtle)] transition hover:text-[var(--text)] cursor-pointer"
                  >
                    {showPassword ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                  </button>
                }
              />
            </FormField>
            <Button type="submit" className="mt-1 h-10 w-full justify-center text-sm" disabled={submitting || !username || !password}>
              {submitting ? '正在验证…' : '登录工作台'}
            </Button>
          </form>
        </div>
      </div>
    </div>
  );
}
