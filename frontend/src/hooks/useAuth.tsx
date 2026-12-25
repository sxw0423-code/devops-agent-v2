import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { apiFetch, setCsrfToken } from '@/api/client';
import type { AuthUser } from '@/api/types';

const DOMAIN_PERMS: Record<string, string[]> = {
  es_ops: ['es_ops:use', 'es_ops:manage'],
  host_ops: ['host_ops:read', 'host_ops:mutate'],
  elastalert: ['elastalert:read', 'elastalert:propose', 'elastalert:approve'],
  nginx: ['nginx:instance', 'nginx:operate'],
  architecture: ['arch:read', 'arch:edit', 'arch:manage'],
  im_stats: ['im_stats:read', 'im_stats:manage'],
};

interface AuthContextValue {
  user: AuthUser | null;
  loading: boolean;
  isAdmin: boolean;
  hasPerm: (perm: string) => boolean;
  canAccessDomain: (domain: string) => boolean;
  login: (username: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const qc = useQueryClient();
  const [user, setUser] = useState<AuthUser | null>(null);
  const [loading, setLoading] = useState(true);

  const isAdmin = Boolean(user?.is_admin || user?.permissions?.includes('*') || user?.role === 'admin');

  const hasPerm = useCallback(
    (perm: string) => {
      if (!user) return false;
      if (user.is_admin || user.permissions?.includes('*') || user.role === 'admin') return true;
      return Boolean(user.permissions?.includes(perm));
    },
    [user],
  );

  const canAccessDomain = useCallback(
    (domain: string) => {
      if (!user) return false;
      if (user.is_admin || user.permissions?.includes('*') || user.role === 'admin') return true;
      const needed = DOMAIN_PERMS[domain];
      if (!needed) return true;
      const perms = user.permissions || [];
      return needed.some((p) => perms.includes(p));
    },
    [user],
  );

  const refresh = useCallback(async () => {
    try {
      const data = await apiFetch<{ user: AuthUser; csrf_token: string }>('/api/v2/auth/me');
      setCsrfToken(data.csrf_token);
      setUser(data.user);
    } catch {
      setUser(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const login = useCallback(async (username: string, password: string) => {
    const data = await apiFetch<{ user: AuthUser; csrf_token: string }>('/api/v2/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    });
    qc.clear();
    setCsrfToken(data.csrf_token);
    setUser(data.user);
  }, [qc]);

  const logout = useCallback(async () => {
    await apiFetch('/api/v2/auth/logout', { method: 'POST' }).catch(() => undefined);
    qc.clear();
    setCsrfToken('');
    setUser(null);
  }, [qc]);

  return (
    <AuthContext.Provider value={{ user, loading, isAdmin, hasPerm, canAccessDomain, login, logout, refresh }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
