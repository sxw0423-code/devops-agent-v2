import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight, Plus, Search, Shield, User, Users, X } from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/api/client';
import type { PermissionCatalogResponse } from '@/api/types';
import { PermissionsMultiSelect } from '@/components/settings/PermissionsMultiSelect';
import { SlidingSegmented } from '@/components/ui/LiquidGlass';
import { Badge, Button, Card, Sheet } from '@/components/ui/primitives';
import {
  FormField,
  FormSection,
  SecretInput,
  UnsavedChangesDialog,
  WellInput,
  WellSelect,
  createSecretValue,
  focusFirstInvalidField,
  useRegisterUnsavedGuard,
  type SecretValue,
} from '@/components/ui/form-kit';
import { useAuth } from '@/hooks/useAuth';
import { cn } from '@/lib/utils';

interface UserItem {
  id: string;
  username: string;
  display_name: string;
  role: string;
  permissions?: string[];
  is_admin?: boolean;
  auth_source: string;
  is_active: boolean;
}

interface PaginatedUsersResponse {
  items: UserItem[];
  total: number;
  page: number;
  page_size: number;
  total_pages: number;
}

type SourceFilter = '' | 'ldap' | 'local';
type StatusFilter = '' | 'active' | 'inactive';

const DEFAULT_PERMS = ['es_ops:use', 'host_ops:read', 'nginx:operate', 'arch:read', 'im_stats:read'];

function buildPageNumbers(current: number, totalPages: number): Array<number | 'ellipsis'> {
  if (totalPages <= 7) {
    return Array.from({ length: totalPages }, (_, i) => i + 1);
  }
  const pages: Array<number | 'ellipsis'> = [1];
  const start = Math.max(2, current - 1);
  const end = Math.min(totalPages - 1, current + 1);
  if (start > 2) pages.push('ellipsis');
  for (let p = start; p <= end; p++) pages.push(p);
  if (end < totalPages - 1) pages.push('ellipsis');
  pages.push(totalPages);
  return pages;
}

export function SettingsUsersPage() {
  const qc = useQueryClient();
  const { user: currentUser } = useAuth();
  const userBodyRef = useRef<HTMLDivElement>(null);

  const [searchInput, setSearchInput] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);

  useEffect(() => {
    const t = window.setTimeout(() => {
      setDebouncedQuery(searchInput.trim());
      setPage(1);
    }, 220);
    return () => window.clearTimeout(t);
  }, [searchInput]);

  const [userOpen, setUserOpen] = useState(false);
  const [userForm, setUserForm] = useState<{
    username: string;
    display_name: string;
    password: SecretValue;
    auth_source: 'local' | 'ldap';
    permissions: string[];
  }>({
    username: '',
    display_name: '',
    password: createSecretValue(false),
    auth_source: 'local',
    permissions: DEFAULT_PERMS,
  });
  const [userErrors, setUserErrors] = useState<Record<string, string>>({});
  const [userShake, setUserShake] = useState(0);
  const [userConfirmClose, setUserConfirmClose] = useState(false);

  const { data: usersResp, isFetching } = useQuery({
    queryKey: ['settings-users', page, pageSize, debouncedQuery, sourceFilter, statusFilter],
    placeholderData: (prev) => prev,
    queryFn: async (): Promise<PaginatedUsersResponse> => {
      const qs = new URLSearchParams({ page: String(page), page_size: String(pageSize) });
      if (debouncedQuery) qs.set('q', debouncedQuery);
      if (sourceFilter) qs.set('auth_source', sourceFilter);
      if (statusFilter) qs.set('status', statusFilter);
      const res = await apiFetch<PaginatedUsersResponse | UserItem[]>(`/api/v2/auth/users?${qs.toString()}`);
      if (Array.isArray(res)) {
        const total = res.length;
        const totalPages = Math.max(1, Math.ceil(total / pageSize));
        const safePage = Math.min(page, totalPages);
        const start = (safePage - 1) * pageSize;
        return {
          items: res.slice(start, start + pageSize),
          total,
          page: safePage,
          page_size: pageSize,
          total_pages: totalPages,
        };
      }
      return res;
    },
  });

  const users = usersResp?.items || [];
  const totalUsers = usersResp?.total ?? 0;
  const totalPages = usersResp?.total_pages ?? 1;
  const currentPage = usersResp?.page ?? page;

  const { data: catalog } = useQuery({
    queryKey: ['permissions-catalog'],
    queryFn: () => apiFetch<PermissionCatalogResponse>('/api/v2/auth/permissions/catalog'),
  });
  const { data: ldapDefault } = useQuery({
    queryKey: ['ldap-default-permissions'],
    queryFn: () => apiFetch<{ permissions: string[] }>('/api/v2/auth/ldap-default-permissions'),
  });

  const userDirty = useMemo(
    () => userOpen && Boolean(userForm.username.trim() || userForm.display_name.trim() || userForm.password.value.trim()),
    [userOpen, userForm],
  );

  useRegisterUnsavedGuard('settings-users-drawer', {
    dirty: userDirty,
    title: '放弃当前填写的用户信息？',
    description: '关闭后，已填写的账号与权限信息将被清空。',
    onDiscard: () => setUserOpen(false),
  });

  const resetUserForm = () => {
    setUserForm({
      username: '',
      display_name: '',
      password: createSecretValue(false),
      auth_source: 'local',
      permissions: ldapDefault?.permissions || DEFAULT_PERMS,
    });
    setUserErrors({});
  };

  const createUser = useMutation({
    mutationFn: () =>
      apiFetch('/api/v2/auth/users', {
        method: 'POST',
        body: JSON.stringify({
          username: userForm.username.trim(),
          display_name: userForm.display_name.trim(),
          password: userForm.auth_source === 'local' ? userForm.password.value : '',
          auth_source: userForm.auth_source,
          permissions: userForm.permissions,
        }),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['settings-users'] });
      setUserOpen(false);
      resetUserForm();
      toast.success(userForm.auth_source === 'ldap' ? 'LDAP 用户预授权已添加' : '本地用户已创建');
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const updateUser = useMutation({
    mutationFn: ({ id, patch }: { id: string; username: string; patch: { permissions?: string[]; is_active?: boolean } }) =>
      apiFetch(`/api/v2/auth/users/${id}`, { method: 'PUT', body: JSON.stringify(patch) }),
    onSuccess: (_res, vars) => {
      qc.invalidateQueries({ queryKey: ['settings-users'] });
      if (vars.patch.permissions) toast.success(`已自动保存 @${vars.username} 的场景权限`);
      else if (vars.patch.is_active !== undefined) toast.success(`已${vars.patch.is_active ? '启用' : '停用'} @${vars.username}`);
    },
    onError: (e: Error) => toast.error(`更新失败：${e.message}`),
  });

  const saveLdapDefaults = useMutation({
    mutationFn: (permissions: string[]) =>
      apiFetch('/api/v2/auth/ldap-default-permissions', { method: 'PUT', body: JSON.stringify({ permissions }) }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['ldap-default-permissions'] });
      toast.success('LDAP 首次登录默认权限已自动保存');
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const handleSubmitUser = () => {
    const errs: Record<string, string> = {};
    if (!userForm.username.trim()) errs.username = '请填写登录用户名';
    if (userForm.auth_source === 'local' && userForm.password.value.length < 8) {
      errs.password = '初始密码长度至少 8 位';
    }
    if (Object.keys(errs).length > 0) {
      setUserErrors(errs);
      setUserShake((k) => k + 1);
      focusFirstInvalidField(errs.username ? 'username' : 'password', userBodyRef.current || document);
      return;
    }
    createUser.mutate();
  };

  const hasFilters = Boolean(debouncedQuery || sourceFilter || statusFilter);
  const pageNumbers = useMemo(() => buildPageNumbers(currentPage, totalPages), [currentPage, totalPages]);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-lg leading-7 font-semibold tracking-tight text-[var(--text)]">用户与权限</h2>
          <p className="mt-0.5 text-xs leading-4 text-[var(--text-muted)]">
            管理本地账号与企业 LDAP 登录用户的场景权限；修改权限后点击空白处自动保存生效。
          </p>
        </div>
        <Button size="sm" onClick={() => { resetUserForm(); setUserOpen(true); }}>
          <Plus className="h-3.5 w-3.5" />
          添加 / 预授权用户
        </Button>
      </div>

      {/* LDAP Default Permissions Strip */}
      <Card>
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5 text-xs">
          <div>
            <div className="flex items-center gap-2 text-sm font-semibold text-[var(--text)]">
              <Shield className="h-4 w-4 text-[var(--accent)]" />
              <span>LDAP 首次登录默认权限</span>
            </div>
            <div className="mt-0.5 text-[11px] text-[var(--text-subtle)]">
              企业 LDAP 用户首次登录时自动赋予的初始场景权限（修改后点空白处自动保存）
            </div>
          </div>
          <PermissionsMultiSelect
            value={ldapDefault?.permissions || []}
            groups={catalog?.groups || []}
            allLabel={catalog?.all_label}
            disabled={saveLdapDefaults.isPending}
            onCommit={(perms) => saveLdapDefaults.mutate(perms)}
          />
        </div>
      </Card>

      {/* Users Card with Search, Filters & Pagination */}
      <Card>
        {/* Filter Toolbar */}
        <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-t-2xl border-b border-slate-900/10 bg-[#00447C]/[0.035] px-4 py-3 dark:border-white/10 dark:bg-white/[0.03]">
          <WellInput
            controlSize="sm"
            containerClassName="w-full sm:w-64"
            prefix={<Search className="h-3.5 w-3.5" />}
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="搜索用户名或姓名…"
            aria-label="搜索用户"
            suffix={
              searchInput ? (
                <button
                  type="button"
                  aria-label="清空搜索"
                  onClick={() => setSearchInput('')}
                  className="lg-press inline-flex h-5 w-5 items-center justify-center rounded-md text-[var(--text-subtle)] hover:bg-white/55 hover:text-[var(--text)] dark:hover:bg-white/[0.1] cursor-pointer"
                >
                  <X className="h-3 w-3" />
                </button>
              ) : undefined
            }
          />

          <div className="flex flex-wrap items-center gap-2">
            <SlidingSegmented<SourceFilter>
              size="xs"
              value={sourceFilter}
              onChange={(v) => { setSourceFilter(v); setPage(1); }}
              options={[
                { id: '', label: '全部来源' },
                { id: 'ldap', label: 'LDAP' },
                { id: 'local', label: '本地' },
              ]}
            />
            <SlidingSegmented<StatusFilter>
              size="xs"
              value={statusFilter}
              onChange={(v) => { setStatusFilter(v); setPage(1); }}
              options={[
                { id: '', label: '全部状态' },
                { id: 'active', label: '正常' },
                { id: 'inactive', label: '已停用' },
              ]}
            />
          </div>
        </div>

        {/* User Rows */}
        <div className={cn('divide-y divide-[var(--border)]/65 transition-opacity', isFetching && 'opacity-70')}>
          {users.length === 0 ? (
            <div className="py-12 text-center text-xs text-[var(--text-subtle)]">
              <Users className="mx-auto mb-2 h-6 w-6 opacity-45" />
              {hasFilters ? '没有符合当前筛选条件的用户。' : '暂无用户记录。'}
            </div>
          ) : (
            users.map((u) => {
              const isSelf = currentUser?.id === u.id;
              const name = u.display_name?.trim();
              const showName = name && (u.auth_source !== 'ldap' || name !== u.username);
              const initial = (name || u.username || 'U').slice(0, 1).toUpperCase();
              return (
                <div key={u.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-[var(--accent)]/15 bg-white/48 text-[11px] font-semibold text-[var(--accent)] shadow-[inset_0_1px_0_rgba(255,255,255,0.85)] backdrop-blur-sm dark:border-sky-400/20 dark:bg-[var(--brand-blue)]/25 dark:text-sky-300">
                      {initial}
                    </span>
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      {showName && <span className="font-semibold text-[var(--text)]">{name}</span>}
                      <span className={cn('font-mono', showName ? 'text-[var(--text-subtle)]' : 'font-semibold text-[var(--text)]')}>@{u.username}</span>
                      <Badge tone={u.auth_source === 'ldap' ? 'accent' : 'neutral'}>
                        {u.auth_source === 'ldap' ? 'LDAP' : '本地'}
                      </Badge>
                      {isSelf && <Badge tone="success">当前账号</Badge>}
                      {!u.is_active && <Badge tone="danger">已停用</Badge>}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <PermissionsMultiSelect
                      value={u.permissions || (u.role === 'admin' ? ['*'] : [])}
                      groups={catalog?.groups || []}
                      allLabel={catalog?.all_label}
                      disabled={updateUser.isPending}
                      onCommit={(permissions) => updateUser.mutate({ id: u.id, username: u.username, patch: { permissions } })}
                    />
                    {!isSelf && (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-8 text-xs"
                        disabled={updateUser.isPending}
                        onClick={() => updateUser.mutate({ id: u.id, username: u.username, patch: { is_active: !u.is_active } })}
                      >
                        {u.is_active ? '停用' : '启用'}
                      </Button>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Pagination Footer */}
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-b-2xl border-t border-slate-900/10 bg-[#00447C]/[0.035] px-4 py-2.5 text-xs dark:border-white/10 dark:bg-white/[0.03]">
          <div className="flex flex-wrap items-center gap-3 text-[var(--text-muted)]">
            <span className="tabular-nums">
              共 <strong className="font-semibold text-[var(--text)]">{totalUsers}</strong> 位用户 · 第{' '}
              <span className="font-mono">{currentPage}</span> / <span className="font-mono">{totalPages}</span> 页
            </span>
            <div className="flex items-center gap-1.5">
              <span className="text-[11px] text-[var(--text-subtle)]">每页</span>
              <WellSelect
                controlSize="sm"
                aria-label="每页显示数量"
                className="w-24"
                value={String(pageSize)}
                onChange={(e) => {
                  setPageSize(Number(e.target.value));
                  setPage(1);
                }}
              >
                <option value="10">10 条</option>
                <option value="20">20 条</option>
                <option value="50">50 条</option>
              </WellSelect>
            </div>
          </div>

          <div className="flex items-center gap-1">
            <Button
              variant="outline"
              size="sm"
              aria-label="上一页"
              disabled={currentPage <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
            >
              <ChevronLeft className="h-3.5 w-3.5" />
              上一页
            </Button>
            <div className="hidden items-center gap-1 sm:flex">
              {pageNumbers.map((item, idx) =>
                item === 'ellipsis' ? (
                  <span key={`e-${idx}`} className="px-1.5 text-[var(--text-subtle)]">…</span>
                ) : (
                  <button
                    key={item}
                    type="button"
                    aria-current={item === currentPage ? 'page' : undefined}
                    onClick={() => setPage(item)}
                    className={cn(
                      'lg-press inline-flex h-8 min-w-8 items-center justify-center rounded-xl px-2 font-mono text-xs font-medium transition cursor-pointer',
                      item === currentPage
                        ? 'bg-[image:var(--brand-cta)] text-white shadow-xs'
                        : 'text-[var(--text-muted)] hover:bg-white/48 hover:text-[var(--text)] dark:hover:bg-white/[0.08]',
                    )}
                  >
                    {item}
                  </button>
                ),
              )}
            </div>
            <Button
              variant="outline"
              size="sm"
              aria-label="下一页"
              disabled={currentPage >= totalPages}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            >
              下一页
              <ChevronRight className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
      </Card>

      {/* Create User Drawer */}
      <Sheet
        open={userOpen}
        onClose={() => (userDirty ? setUserConfirmClose(true) : setUserOpen(false))}
        title="添加本地用户 / 预授权 LDAP 用户"
        widthClass="max-w-lg"
        footer={
          <>
            <Button variant="outline" size="sm" onClick={() => (userDirty ? setUserConfirmClose(true) : setUserOpen(false))}>取消</Button>
            <Button size="sm" disabled={createUser.isPending} onClick={handleSubmitUser}>
              {createUser.isPending ? '保存中…' : '确认创建'}
            </Button>
          </>
        }
      >
        <div ref={userBodyRef} className="space-y-4">
          <FormSection title="账号信息" icon={<User className="h-3.5 w-3.5" />}>
            <FormField label="账号来源" hint="选择 LDAP 预授权无需设置密码，用户首次登录自动生效">
              <SlidingSegmented<'local' | 'ldap'>
                fullWidth
                value={userForm.auth_source}
                onChange={(auth_source) => {
                  setUserForm((p) => ({ ...p, auth_source, password: createSecretValue(false) }));
                  setUserErrors((p) => { const c = { ...p }; delete c.password; return c; });
                }}
                options={[
                  { id: 'local', label: '本地账号' },
                  { id: 'ldap', label: 'LDAP 预授权账号' },
                ]}
              />
            </FormField>

            <FormField label="登录用户名" required fieldId="username" error={userErrors.username} shakeKey={userShake}>
              <WellInput
                mono
                invalid={Boolean(userErrors.username)}
                value={userForm.username}
                onChange={(e) => {
                  const username = e.target.value;
                  setUserForm((p) => ({ ...p, username }));
                  if (userErrors.username && username.trim()) setUserErrors((p) => { const c = { ...p }; delete c.username; return c; });
                }}
                placeholder={userForm.auth_source === 'ldap' ? '企业 LDAP 登录名' : '本地登录用户名'}
              />
            </FormField>

            <FormField
              label="显示名称（可选）"
              hint={userForm.auth_source === 'ldap' ? '用户登录时自动同步 LDAP 姓名。未获取到姓名时保留此处填写的名称。' : undefined}
            >
              <WellInput
                value={userForm.display_name}
                onChange={(e) => setUserForm((p) => ({ ...p, display_name: e.target.value }))}
                placeholder="如 张三（支付运维）"
              />
            </FormField>

            {userForm.auth_source === 'local' && (
              <FormField label="初始密码（至少 8 位）" required fieldId="password" error={userErrors.password} shakeKey={userShake}>
                <SecretInput
                  ariaLabel="初始密码"
                  invalid={Boolean(userErrors.password)}
                  value={userForm.password}
                  onChange={(password) => {
                    setUserForm((p) => ({ ...p, password }));
                    if (userErrors.password && password.value.length >= 8) {
                      setUserErrors((p) => { const c = { ...p }; delete c.password; return c; });
                    }
                  }}
                  placeholder="请输入至少 8 位初始密码"
                />
              </FormField>
            )}
          </FormSection>

          <FormSection title="初始场景权限" description="勾选「全部权限（*）」即赋予系统管理员权限" icon={<Shield className="h-3.5 w-3.5" />}>
            <PermissionsMultiSelect
              align="left"
              value={userForm.permissions}
              groups={catalog?.groups || []}
              allLabel={catalog?.all_label}
              onChange={(permissions) => setUserForm((p) => ({ ...p, permissions }))}
            />
          </FormSection>
        </div>
      </Sheet>

      <UnsavedChangesDialog
        open={userConfirmClose}
        title="放弃当前填写的用户信息？"
        description="关闭后，已填写的账号与权限信息将被清空。"
        stayLabel="继续填写"
        leaveLabel="放弃并关闭"
        onStay={() => setUserConfirmClose(false)}
        onLeave={() => { setUserConfirmClose(false); setUserOpen(false); }}
      />
    </div>
  );
}

export { SettingsUsersPage as SettingsAccessPage };
