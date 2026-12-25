import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useModalFocusTrap, useOverlayLayer } from '@/components/ui/overlayStack';
import { useNavigate } from 'react-router-dom';
import { Command } from 'cmdk';
import {
  BarChart3,
  BellRing,
  BookOpen,
  Bot,
  CalendarClock,
  Compass,
  Database,
  GitBranch,
  Inbox,
  KeyRound,
  Mail,
  Moon,
  Network,
  Plus,
  Search,
  Server,
  Settings,
  Sun,
  Users,
} from 'lucide-react';
import type { ChatSessionSummary } from '@/api/types';
import { useAuth } from '@/hooks/useAuth';
import type { ThemeMode } from '@/lib/utils';

export function CommandPalette({
  open,
  onOpenChange,
  sessions,
  theme,
  onThemeChange,
  onNewChat,
  onNavigate,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  sessions: ChatSessionSummary[];
  theme: ThemeMode;
  onThemeChange: (m: ThemeMode) => void;
  onNewChat: () => void;
  onNavigate?: (to: string) => void;
}) {
  const navigate = useNavigate();
  const auth = useAuth();
  const isAdmin = Boolean(auth?.isAdmin);
  const canDomain = (d: string) => (typeof auth?.canAccessDomain === 'function' ? auth.canAccessDomain(d) : true);
  const canArchManage = isAdmin || (typeof auth?.hasPerm === 'function' && auth.hasPerm('arch:manage'));
  const panelRef = useRef<HTMLDivElement>(null);
  useOverlayLayer(open, () => onOpenChange(false));
  useModalFocusTrap(open, panelRef);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (!document.querySelector('[role="alertdialog"]')) onOpenChange(!open);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onOpenChange]);

  if (!open) return null;

  const go = (to: string) => {
    (onNavigate ?? navigate)(to);
    onOpenChange(false);
  };

  return createPortal(
    <div
      ref={panelRef}
      role="dialog"
      aria-modal="true"
      aria-label="全局命令面板"
      className="fixed inset-0 z-[80] flex items-start justify-center bg-slate-950/24 px-4 pt-[13vh] backdrop-blur-[6px]"
      onClick={() => onOpenChange(false)}
    >
      <Command
        className="lg-overlay lg-lens-refract lg-prism lg-spring-pop w-full max-w-lg overflow-hidden rounded-[22px]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2.5 border-b border-[var(--border)]/50 px-4 py-3.5">
          <Search className="h-4 w-4 text-[var(--accent)]" />
          <Command.Input
            placeholder="搜索页面、设置项、最近会话或快捷操作…"
            className="w-full bg-transparent text-sm text-[var(--text)] placeholder:text-[var(--text-subtle)] focus:outline-none"
          />
          <kbd className="rounded-md border border-slate-900/12 bg-slate-900/[0.05] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-subtle)] dark:border-white/12 dark:bg-white/[0.08]">ESC</kbd>
        </div>
        <Command.List className="max-h-80 overflow-y-auto p-2 text-sm">
          <Command.Empty className="py-6 text-center text-xs text-[var(--text-subtle)]">未找到匹配项</Command.Empty>
          <Command.Group heading="工作台导航" className="px-2 py-1 text-[11px] font-medium text-[var(--text-subtle)]">
            <CmdItem icon={Plus} label="新建对话会话" onSelect={() => { onNewChat(); onOpenChange(false); }} />
            <CmdItem icon={Bot} label="对话工作台（Coordinator & 专家）" onSelect={() => go('/')} />
            <CmdItem icon={Compass} label="能力广场（全部功能与上手指南）" onSelect={() => go('/capabilities')} />
            {canDomain('es_ops') && <CmdItem icon={GitBranch} label="DAG 画布管理（ES 排查剧本与知识字典）" onSelect={() => go('/es-ops')} />}
            {canDomain('architecture') && <CmdItem icon={Network} label="系统架构部署台（拓扑与生产资源池）" onSelect={() => go('/architecture')} />}
            <CmdItem icon={BookOpen} label="运维知识库" onSelect={() => go('/knowledge')} />
            {canDomain('elastalert') && <CmdItem icon={BellRing} label="ElastAlert 告警规则工作台" onSelect={() => go('/elastalert')} />}
            {canDomain('im_stats') && <CmdItem icon={BarChart3} label="数据日报（ES 业务统计 & 企业 IM推送）" onSelect={() => go('/im-stats')} />}
            {canDomain('nginx') && <CmdItem icon={Server} label="UPNGX 管理" onSelect={() => go('/nginx')} />}
            <CmdItem icon={Inbox} label="统一审批中心" onSelect={() => go('/approvals')} />
            {isAdmin && (
              <>
                <CmdItem icon={Settings} label="设置中心 · 健康总览" onSelect={() => go('/settings')} />
                <CmdItem icon={Bot} label="设置中心 · 模型与智能体" onSelect={() => go('/settings/models')} />
                <CmdItem icon={Database} label="设置中心 · 智能体数据源" onSelect={() => go('/settings/datasources')} />
                <CmdItem icon={Server} label="设置中心 · 运维主机与能力目录" onSelect={() => go('/settings/hosts')} />
                <CmdItem icon={BellRing} label="设置中心 · 日志监控网关" onSelect={() => go('/settings/elastalert')} />
                <CmdItem icon={Mail} label="设置中心 · 邮件发送通道" onSelect={() => go('/settings/smtp')} />
                <CmdItem icon={Users} label="设置中心 · 用户与权限" onSelect={() => go('/settings/users')} />
                <CmdItem icon={KeyRound} label="设置中心 · 接口密钥" onSelect={() => go('/settings/api-keys')} />
              </>
            )}
            {canArchManage && (
              <CmdItem icon={CalendarClock} label="设置中心 · 发版同步" onSelect={() => go('/settings/arch-release-sync')} />
            )}
          </Command.Group>
          {sessions.length > 0 && (
            <Command.Group heading="最近会话" className="mt-2 px-2 py-1 text-[11px] font-medium text-[var(--text-subtle)]">
              {sessions.slice(0, 6).map((s) => (
                <CmdItem key={s.id} icon={Bot} label={s.title} onSelect={() => go(`/?session=${s.id}`)} />
              ))}
            </Command.Group>
          )}
          <Command.Group heading="主题切换" className="mt-2 px-2 py-1 text-[11px] font-medium text-[var(--text-subtle)]">
            <CmdItem icon={Sun} label={`切换浅色主题${theme === 'light' ? '（当前）' : ''}`} onSelect={() => { onThemeChange('light'); onOpenChange(false); }} />
            <CmdItem icon={Moon} label={`切换深色主题${theme === 'dark' ? '（当前）' : ''}`} onSelect={() => { onThemeChange('dark'); onOpenChange(false); }} />
          </Command.Group>
        </Command.List>
      </Command>
    </div>,
    document.body,
  );
}

function CmdItem({ icon: Icon, label, onSelect }: { icon: typeof Bot; label: string; onSelect: () => void }) {
  return (
    <Command.Item
      onSelect={onSelect}
      className="flex cursor-pointer items-center gap-2.5 rounded-xl px-2.5 py-2 text-xs text-[var(--text)] transition-colors aria-selected:bg-[var(--accent-soft)]/85 aria-selected:text-[var(--accent)] aria-selected:shadow-[inset_0_1px_0_rgba(255,255,255,0.65)] dark:aria-selected:shadow-none"
    >
      <Icon className="h-3.5 w-3.5 shrink-0 opacity-75" />
      <span className="truncate">{label}</span>
    </Command.Item>
  );
}
