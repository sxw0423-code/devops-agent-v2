import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { apiFetch, streamChat } from '@/api/client';
import { upsertArtifactCard, upsertToolEvent } from '@/components/chat/investigationUtils';
import { draftEditsForMessage } from '@/components/knowledge/draftEdits';
import type { ArtifactCardData, SSEWireEvent, ToolEventItem } from '@/api/types';

export interface DrawerChatMsg {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  thoughts: string;
  tools: ToolEventItem[];
  cards: ArtifactCardData[];
  activeTool?: string | null;
  planLabel?: string;
  streaming?: boolean;
  status?: string;
}

export function finalizeRunningTools(tools: ToolEventItem[], status: string): ToolEventItem[] {
  const ok = !['error', 'cancelled', 'failed'].includes(status);
  return tools.map((tool) =>
    tool.status === 'running'
      ? { ...tool, ok, status: ok ? 'completed' : 'failed', summary: ok ? '执行完成' : '执行中断' }
      : tool,
  );
}

export function applyChatSseEvent(
  ev: SSEWireEvent,
  cur: { content: string; thoughts: string; tools: ToolEventItem[]; cards: ArtifactCardData[]; activeTool?: string | null },
): { content: string; thoughts: string; tools: ToolEventItem[]; cards: ArtifactCardData[]; activeTool?: string | null } {
  if (ev.type === 'thought.delta') return { ...cur, thoughts: cur.thoughts + String(ev.data.delta || '') };
  if (ev.type === 'tool.call') {
    const args = ev.data.arguments;
    const item: ToolEventItem = {
      call_id: String(ev.data.call_id || `call_${Date.now()}`),
      name: String(ev.data.name || 'tool'),
      ok: true,
      status: 'running',
      summary: '正在执行…',
      latency_ms: 0,
      arguments: args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {},
    };
    return { ...cur, activeTool: item.name, tools: upsertToolEvent(cur.tools, item) };
  }
  if (ev.type === 'tool.result') {
    const result = ev.data as unknown as ToolEventItem;
    const tools = upsertToolEvent(cur.tools, { ...result, status: result.ok ? 'completed' : 'failed' });
    return { ...cur, tools, activeTool: tools.find((t) => t.status === 'running')?.name ?? null };
  }
  if (ev.type === 'message.delta') return { ...cur, content: cur.content + String(ev.data.delta || '') };
  if (ev.type === 'artifact.card') {
    return { ...cur, cards: upsertArtifactCard(cur.cards, ev.data as unknown as ArtifactCardData) };
  }
  return cur;
}

function finishMessage(m: DrawerChatMsg, status: string): DrawerChatMsg {
  return {
    ...m,
    streaming: false,
    status,
    activeTool: null,
    planLabel: undefined,
    tools: finalizeRunningTools(m.tools, status),
  };
}

export function useDrawerChatStream({ explicitDomain }: { explicitDomain: string }) {
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [messages, setMessages] = useState<DrawerChatMsg[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const turnIdRef = useRef('');

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const stop = useCallback(() => {
    const tid = turnIdRef.current;
    if (tid) {
      void apiFetch(`/api/v2/chat/cancel/${tid}`, { method: 'POST' }).catch(() => undefined);
    }
    abortRef.current?.abort();
  }, []);

  const reset = useCallback(() => {
    abortRef.current?.abort();
    turnIdRef.current = '';
    setSessionId(null);
    setMessages([]);
    setInput('');
    setBusy(false);
  }, []);

  const sendMessage = useCallback(
    async (displayText: string, promptText: string) => {
      const trimmed = displayText.trim();
      if (!trimmed || busy) return;
      const uid = `u_${Date.now()}`;
      const aid = `a_${Date.now()}`;
      setMessages((prev) => [
        ...prev,
        { id: uid, role: 'user', content: trimmed, thoughts: '', tools: [], cards: [] },
        { id: aid, role: 'assistant', content: '', thoughts: '', tools: [], cards: [], streaming: true },
      ]);
      setBusy(true);
      const ac = new AbortController();
      abortRef.current = ac;
      turnIdRef.current = '';
      try {
        await streamChat(
          { session_id: sessionId, message: promptText, explicit_domain: explicitDomain, ...draftEditsForMessage(messages, trimmed) },
          (ev: SSEWireEvent) => {
            if (ac.signal.aborted) return;
            if (ev.turn_id) turnIdRef.current = ev.turn_id;
            if (ev.type === 'run.start' && typeof ev.data.session_id === 'string') {
              setSessionId(ev.data.session_id);
            }
            setMessages((prev) =>
              prev.map((m) => {
                if (m.id !== aid) return m;
                if (ev.type === 'plan.update') return { ...m, planLabel: String(ev.data.label || '推理中…') };
                if (ev.type === 'run.done') return finishMessage(m, String(ev.data.status || 'completed'));
                return { ...m, ...applyChatSseEvent(ev, m) };
              }),
            );
          },
          ac.signal,
        );
      } catch (e) {
        if ((e as Error).name !== 'AbortError') toast.error((e as Error).message);
      } finally {
        if (abortRef.current === ac) {
          // A cancelled request or an early EOF may never deliver run.done.
          setMessages((prev) => prev.map((m) => (m.id === aid && m.streaming ? finishMessage(m, 'error') : m)));
          abortRef.current = null;
          turnIdRef.current = '';
          setBusy(false);
        }
      }
    },
    [busy, explicitDomain, sessionId, messages],
  );

  const planLabel = messages[messages.length - 1]?.planLabel;
  return { sessionId, messages, planLabel, input, setInput, busy, sendMessage, stop, reset };
}
