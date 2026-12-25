import { useCallback, useEffect, useMemo, useRef } from 'react';
import type {
  NginxDomainItem,
  NginxInstanceItem,
  NginxRouteItem,
  NginxUpstreamItem,
} from '@/api/types';
import { DomainAiDrawer } from '@/components/chat/DomainAiDrawer';
import { useDrawerChatStream } from '@/hooks/useDrawerChatStream';

export interface NginxDrawerContext {
  domain: NginxDomainItem;
  route: NginxRouteItem;
  upstream: NginxUpstreamItem | null;
}

export interface NginxPendingCommand {
  id: number;
  prompt: string;
  autoSend: boolean;
}

export function NginxAiDrawer({
  open = true,
  instance,
  activeContext,
  pendingCommand,
  onConsumePendingCommand,
  onClose,
}: {
  open?: boolean;
  instance: NginxInstanceItem;
  activeContext: NginxDrawerContext | null;
  pendingCommand: NginxPendingCommand | null;
  onConsumePendingCommand: () => void;
  onClose: () => void;
}) {
  const { messages, input, setInput, busy, sendMessage, stop, reset } = useDrawerChatStream({ explicitDomain: 'nginx' });
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    reset();
  }, [instance.id, reset]);

  const contextLabel = useMemo(() => {
    if (!activeContext) return `${instance.name} · 全局实例上下文`;
    const { domain, route, upstream } = activeContext;
    return `${domain.name} ${route.mod} ${route.path}${upstream ? ` → ${upstream.name}` : ''}`;
  }, [activeContext, instance.name]);

  const quickPrompts = useMemo(() => {
    if (!activeContext) {
      return [
        { label: '巡检配置隐患', prompt: `检查「${instance.name}」的整体配置，排查单点 Upstream 或已摘流节点` },
        { label: '日志每日切割 (14天)', prompt: `给「${instance.name}」配置基于 logrotate 的 Nginx 日志每日切割，保留 14 天并保持原日志属主权限` },
        { label: '新增反向代理路由', prompt: `给「${instance.name}」新增一条反向代理路由` },
      ];
    }
    const { domain, route, upstream } = activeContext;
    if (upstream && upstream.servers.length > 0) {
      const first = upstream.servers[0];
      const toggleShort = first.state === 'down' ? '恢复' : '摘流';
      const toggleAct = first.state === 'down' ? '恢复上线（去掉 down）' : '临时摘流标记为 down';
      const nextWeight = first.weight === 5 ? 8 : 5;
      return [
        { label: `${toggleShort} ${first.addr}`, prompt: `把 upstream ${upstream.name} 中的 ${first.addr} ${toggleAct}` },
        { label: `${first.addr} 权重 → ${nextWeight}`, prompt: `把 upstream ${upstream.name} 中 ${first.addr} 的权重调整为 ${nextWeight}` },
        { label: `扩容 ${upstream.name}`, prompt: `给 upstream ${upstream.name} 新增一个后端节点` },
        { label: '日志每日切割 (14天)', prompt: `给「${instance.name}」配置基于 logrotate 的 Nginx 日志每日切割，保留 14 天并保持原日志属主权限` },
      ];
    }
    return [
      { label: '读超时调至 60s', prompt: `把 ${domain.name} ${route.mod} ${route.path} 的超时时间调到 60s` },
      { label: '日志每日切割 (14天)', prompt: `给「${instance.name}」配置基于 logrotate 的 Nginx 日志每日切割，保留 14 天并保持原日志属主权限` },
      { label: '解释路由策略', prompt: `解释 ${domain.name} ${route.mod} ${route.path} 的当前路由策略` },
    ];
  }, [activeContext, instance.name]);

  const send = useCallback(async (override?: string) => {
    const text = (override ?? input).trim();
    if (!text || busy) return;
    if (!override) setInput('');
    const ctxParts = [
      `instance_id=${instance.id}`,
      `name=${instance.name}`,
      `conf_path=${instance.conf_path}`,
      `nodes=${instance.nodes.join(',')}`,
    ];
    if (activeContext) {
      ctxParts.push(`domain=${activeContext.domain.name}:${activeContext.domain.listen}`);
      ctxParts.push(`route=${activeContext.route.mod} ${activeContext.route.path}`);
      if (activeContext.upstream) ctxParts.push(`upstream=${activeContext.upstream.name}`);
    }
    const prompt = `[当前 Nginx 实例上下文: ${ctxParts.join(' | ')}]\n${text}`;
    await sendMessage(text, prompt);
  }, [activeContext, busy, input, instance.conf_path, instance.id, instance.name, instance.nodes, sendMessage, setInput]);

  useEffect(() => {
    if (!pendingCommand) return;
    const cmd = pendingCommand;
    onConsumePendingCommand();
    if (cmd.autoSend) {
      void send(cmd.prompt);
      return;
    }
    setInput(cmd.prompt);
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(cmd.prompt.length, cmd.prompt.length);
      }
    });
  }, [pendingCommand, onConsumePendingCommand, send]);

  return (
    <DomainAiDrawer
      open={open}
      ariaLabel="AI 配置变更助手"
      title="AI 配置变更助手"
      subtitle={contextLabel}
      intro="已绑定当前选中路由上下文。支持自然语言调权、摘流、扩容、加路由，生成保注释 Diff 并在本页生效后自动刷新左侧链路。"
      quickPromptHeading="当前路由推荐操作"
      quickPrompts={quickPrompts}
      showFooterPills
      placeholder="输入 Nginx 变更指令，Enter 发送…"
      asideClassName="lg-sheet-surface lg-lens-refract flex max-h-[55vh] w-full shrink-0 flex-col border-t border-[var(--border)]/50 lg:max-h-none lg:h-full lg:w-[376px] lg:border-t-0 lg:border-l xl:w-[396px]"
      iconToneClassName="bg-[var(--accent-soft)] text-[var(--accent)]"
      cardSurfaceClassName="lg-card-dense"
      messages={messages}
      input={input}
      setInput={setInput}
      busy={busy}
      onSend={(override) => void send(override)}
      onStop={stop}
      onClear={reset}
      onClose={onClose}
      inputRef={inputRef}
      scrollOnAnyMessage
    />
  );
}
