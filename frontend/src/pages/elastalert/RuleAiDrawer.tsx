import { DomainAiDrawer } from '@/components/chat/DomainAiDrawer';
import { useDrawerChatStream } from '@/hooks/useDrawerChatStream';
import type { ElastAlertRuleDetail } from './types';

export function RuleAiDrawer({ rule, onClose }: { rule: ElastAlertRuleDetail | null; onClose: () => void }) {
  const { messages, input, setInput, busy, sendMessage, stop } = useDrawerChatStream({ explicitDomain: 'elastalert' });

  const send = (override?: string) => {
    const text = (override ?? input).trim();
    if (!text || busy) return;
    if (!override) setInput('');
    const prompt = rule
      ? `[当前选中规则 id=${rule.id} path=${rule.normalized_path} target=${rule.target_id}]\n${text}`
      : text;
    void sendMessage(text, prompt);
  };

  const quickPrompts = (
    rule
      ? [
          '解释这条规则的过滤条件和触发阈值',
          '帮我做 24 小时 ES 历史回测，评估会不会触发告警风暴',
          '把 num_events 阈值提高 50%，并生成保注释 Patch Diff',
        ]
      : ['列出当前台账中与支付相关的告警规则', '帮我新建一条针对 pay-prod-* 的 5xx 频次告警规则']
  ).map((p) => ({ label: p, prompt: p }));

  return (
    <DomainAiDrawer
      title="AI 规则工程助手"
      subtitle={rule ? rule.normalized_path : '全局 ElastAlert 规则上下文'}
      intro="支持自然语言查规则、24h ES 回测、保注释 Patch 与审批提案："
      quickPrompts={quickPrompts}
      placeholder="输入修改指令，Enter 发送..."
      asideClassName="lg-sheet-surface lg-lens-refract lg-sheet-slide my-2 mr-4 flex w-96 shrink-0 flex-col overflow-hidden rounded-2xl"
      iconToneClassName="bg-[var(--brand-red-soft)] text-[var(--brand-red)]"
      messages={messages}
      input={input}
      setInput={setInput}
      busy={busy}
      onSend={send}
      onStop={stop}
      onClose={onClose}
      filterCards={(cards) => {
        const hasDiff = cards.some((c) => c.kind === 'diff_proposal' || c.kind === 'batch_diff_proposal');
        return cards.filter((c) => c.kind !== 'host_ops_result' && !(hasDiff && c.kind === 'rule_table'));
      }}
    />
  );
}
