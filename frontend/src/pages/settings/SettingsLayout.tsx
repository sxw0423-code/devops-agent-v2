import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import {
  Activity,
  BellRing,
  Bot,
  CalendarClock,
  Database,
  KeyRound,
  Mail,
  Palette,
  Server,
  Users,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useUnsavedGuardContext } from '@/components/ui/form-kit';
import { useAuth } from '@/hooks/useAuth';
import { cn } from '@/lib/utils';

interface SettingsNavGroup {
  title: string;
  items: Array<{ to: string; label: string; icon: LucideIcon; end?: boolean }>;
}

const ADMIN_GROUPS: SettingsNavGroup[] = [
  {
    title: '总览',
    items: [{ to: '/settings', label: '系统健康总览', icon: Activity, end: true }],
  },
  {
    title: '模型与智能体',
    items: [{ to: '/settings/models', label: '模型与智能体', icon: Bot }],
  },
  {
    title: '基础设施接入',
    items: [
      { to: '/settings/datasources', label: '智能体数据源', icon: Database },
      { to: '/settings/hosts', label: '运维主机与能力目录', icon: Server },
      { to: '/settings/elastalert', label: '日志监控网关', icon: BellRing },
      { to: '/settings/smtp', label: '邮件发送通道', icon: Mail },
      { to: '/settings/arch-release-sync', label: '发版同步', icon: CalendarClock },
    ],
  },
  {
    title: '访问与系统',
    items: [
      { to: '/settings/users', label: '用户与权限', icon: Users },
      { to: '/settings/api-keys', label: '接口密钥', icon: KeyRound },
      { to: '/settings/preferences', label: '个人偏好', icon: Palette },
    ],
  },
];

const USER_GROUPS: SettingsNavGroup[] = [
  {
    title: '个人偏好',
    items: [{ to: '/settings/preferences', label: '外观与密码', icon: Palette }],
  },
];

export function SettingsLayout() {
  const { isAdmin, hasPerm } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const { isDirty, requestLeave } = useUnsavedGuardContext();
  const groups = isAdmin
    ? ADMIN_GROUPS
    : hasPerm('arch:manage')
      ? [
          {
            title: '基础设施接入',
            items: [{ to: '/settings/arch-release-sync', label: '发版同步', icon: CalendarClock }],
          },
          ...USER_GROUPS,
        ]
      : USER_GROUPS;

  return (
    <div className="flex h-full overflow-hidden bg-transparent">
      <aside className="lg-chrome lg-lens-refract m-2.5 hidden w-56 shrink-0 overflow-y-auto rounded-[20px] p-3 md:block">
        <div className="mb-3 px-2.5">
          <h1 className="text-[15px] leading-6 font-semibold tracking-tight text-[var(--text)]">设置中心</h1>
        </div>
        <div className="space-y-4">
          {groups.map((grp) => (
            <div key={grp.title}>
              <div className="mb-1 px-2.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-subtle)]">
                {grp.title}
              </div>
              <nav className="space-y-0.5">
                {grp.items.map((item) => {
                  const Icon = item.icon;
                  return (
                    <NavLink
                      key={item.to}
                      to={item.to}
                      end={item.end}
                      onClick={(e) => {
                        if (isDirty && item.to !== location.pathname) {
                          e.preventDefault();
                          requestLeave(() => navigate(item.to));
                        }
                      }}
                      className={({ isActive }) =>
                        cn(
                          'flex h-8.5 items-center gap-2 rounded-xl px-2.5 text-xs font-medium transition-colors duration-150',
                          isActive
                            ? 'bg-[#00447C]/[0.12] font-semibold text-[var(--accent)] dark:bg-sky-400/[0.18] dark:text-sky-100'
                            : 'text-[var(--text-muted)] hover:bg-[#00447C]/[0.055] hover:text-[var(--text)] dark:hover:bg-white/[0.06]',
                        )
                      }
                    >
                      <Icon className="h-3.5 w-3.5 shrink-0" />
                      <span className="truncate">{item.label}</span>
                    </NavLink>
                  );
                })}
              </nav>
            </div>
          ))}
        </div>
      </aside>

      <div className="min-w-0 flex-1 overflow-y-auto p-6">
        <div className="mx-auto max-w-4xl">
          <Outlet />
        </div>
      </div>
    </div>
  );
}
