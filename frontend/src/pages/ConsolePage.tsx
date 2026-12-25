import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch, resumeSessionStream, streamChat } from '@/api/client';
import type { CapabilitiesOverviewResponse, ChatMessageItem, SSEWireEvent } from '@/api/types';
import { CardRenderer } from '@/components/cards/CardRenderer';
import { ChatComposer } from '@/components/chat/ChatComposer';
import { ConsoleExploreHome } from '@/components/chat/ConsoleExploreHome';
import { InvestigationCapsule } from '@/components/chat/InvestigationCapsule';
import { InvestigationDrawer } from '@/components/chat/InvestigationDrawer';
import { useKnowledgeDrafts } from '@/components/chat/knowledgeDrafts';
import { MarkdownContent } from '@/components/chat/MarkdownContent';
import { draftEditsForMessage } from '@/components/knowledge/draftEdits';
import { useAuth } from '@/hooks/useAuth';
import { applyChatSseEvent, finalizeRunningTools } from '@/hooks/useDrawerChatStream';
import { cn } from '@/lib/utils';

export function ConsolePage() {
  const { user } = useAuth();
  const [searchParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const qc = useQueryClient();

  const newChatKey = location.state?.newChat ? location.key : null;
  const urlSessionId = searchParams.get('session');
  const urlPrompt = searchParams.get('prompt');
  const urlAutoSend = searchParams.get('autosend') === '1';
  const [sessionId, setSessionId] = useState<string | null>(urlSessionId);
  const [messages, setMessages] = useState<ChatMessageItem[]>([]);
  const timeline = useKnowledgeDrafts(messages);
  const [input, setInput] = useState(urlAutoSend ? '' : (urlPrompt || ''));

  const {
    data: rawOverview,
    isPending: overviewPending,
    error: overviewError,
    refetch: refetchOverview,
    isFetching: overviewFetching,
  } = useQuery({
    queryKey: ['capabilities-overview', user?.username || ''],
    queryFn: () => apiFetch<CapabilitiesOverviewResponse>('/api/v2/capabilities/overview'),
    enabled: !urlSessionId && messages.length === 0,
    staleTime: 60_000,
    retry: false,
  });
  const overview = rawOverview && Array.isArray(rawOverview.modules) ? rawOverview : undefined;

  const [streaming, setStreaming] = useState(false);
  const [planLabel, setPlanLabel] = useState('');
  const [activeTool, setActiveTool] = useState<string | null>(null);
  const [queue, setQueue] = useState<{ text: string; domain: string | null }[]>([]);
  const [drawerMsgId, setDrawerMsgId] = useState<string | null>(null);

  const activeTurnRef = useRef<string>('');
  const abortRef = useRef<AbortController | null>(null);
  const skipSessionFetchRef = useRef<string | null>(null);
  const autoSentKeyRef = useRef<string | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);

  function sendOrQueue(text: string, targetDomain: string | null = null) {
    if (streaming) setQueue((q) => [...q, { text, domain: targetDomain }]);
    else void executeTurn(text, targetDomain);
  }

  function handleQuickPrompt(text: string, autoSend = false, targetDomain?: string) {
    if (autoSend) {
      sendOrQueue(text, targetDomain || null);
      return;
    }
    setInput(text);
    requestAnimationFrame(() => {
      const el = composerRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(text.length, text.length);
      }
    });
  }

  function applySseEvent(
    ev: SSEWireEvent,
    patchAsst: (fn: (m: ChatMessageItem) => ChatMessageItem) => void,
    onStart?: (turnId: string, sid: string) => void,
  ) {
    if (ev.type === 'run.start') {
      onStart?.(String(ev.data.turn_id || ev.turn_id), String(ev.data.session_id || ''));
    } else if (ev.type === 'plan.update') {
      setPlanLabel(String(ev.data.label || '推理中…'));
    } else if (ev.type === 'run.done') {
      const finalStatus = String(ev.data.status || 'completed');
      patchAsst((m) => ({
        ...m,
        status: finalStatus,
        meta: ev.data.usage ? { ...m.meta, usage: ev.data.usage } : m.meta,
        tool_events: finalizeRunningTools(m.tool_events, finalStatus),
      }));
    } else {
      if (ev.type === 'tool.call') setActiveTool(String(ev.data.name || 'tool'));
      else if (ev.type === 'tool.result') setActiveTool(null);
      patchAsst((m) => {
        const next = applyChatSseEvent(ev, { content: m.content, thoughts: m.thoughts, tools: m.tool_events, cards: m.cards });
        return { ...m, content: next.content, thoughts: next.thoughts, tool_events: next.tools, cards: next.cards };
      });
    }
  }

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    // An ordinary link to / can drop the previous new-chat marker without starting a chat.
    if (!urlSessionId && !sessionId && !newChatKey) return;
    setSessionId(urlSessionId);
    // The first run.start gives the current conversation its URL, not a new queue.
    if (urlSessionId && skipSessionFetchRef.current === urlSessionId) {
      skipSessionFetchRef.current = null;
      return;
    }
    skipSessionFetchRef.current = null;
    setQueue([]);
    setDrawerMsgId(null);
    abortRef.current?.abort();
    abortRef.current = null;
    activeTurnRef.current = '';
    if (!urlSessionId) {
      setStreaming(false);
      setPlanLabel('');
      setActiveTool(null);
      setMessages([]);
      setInput(urlAutoSend ? '' : (urlPrompt ?? ''));
      return;
    }
    let cancelled = false;
    apiFetch<{ messages: ChatMessageItem[]; session: { active_domain?: string | null }; active_turn_id?: string | null }>(
      `/api/v2/chat/sessions/${urlSessionId}`,
    )
      .then(async (res) => {
        if (cancelled) return;
        const activeTid = res.active_turn_id || '';
        if (!activeTid) {
          setMessages(res.messages);
          setStreaming(false);
          setPlanLabel('');
          setActiveTool(null);
          activeTurnRef.current = '';
          return;
        }
        let targetId = '';
        const hydrated = res.messages.map((m) => {
          if (m.role === 'assistant' && m.turn_id === activeTid) {
            targetId = m.id;
            return { ...m, content: '', thoughts: '', tool_events: [], cards: [], status: 'streaming' };
          }
          return m;
        });
        if (!targetId) {
          targetId = `a_${activeTid}`;
          hydrated.push({
            id: targetId, turn_id: activeTid, role: 'assistant',
            content: '', thoughts: '', tool_events: [], cards: [], status: 'streaming', created_at: new Date().toISOString(),
          });
        }
        setMessages(hydrated);
        setStreaming(true);
        setPlanLabel('正在恢复运行进度…');
        setActiveTool(null);
        activeTurnRef.current = activeTid;

        const controller = new AbortController();
        abortRef.current = controller;
        const patchAsst = (fn: (m: ChatMessageItem) => ChatMessageItem) => {
          if (abortRef.current !== controller || cancelled) return;
          setMessages((prev) => prev.map((m) => (m.id === targetId ? fn(m) : m)));
        };
        let sawDone = false;
        try {
          await resumeSessionStream(urlSessionId, activeTid, (ev) => {
            if (cancelled || abortRef.current !== controller) return;
            if (ev.type === 'run.done') sawDone = true;
            applySseEvent(ev, patchAsst, (tid) => { activeTurnRef.current = tid; });
          }, controller.signal);
        } catch (err) {
          if ((err as Error).name !== 'AbortError' && !cancelled) {
            const msg = err instanceof Error ? err.message : '恢复流式连接失败';
            patchAsst((m) => ({ ...m, status: 'error', content: m.content || `连接中断：${msg}` }));
          }
        } finally {
          if (!cancelled && abortRef.current === controller) {
            abortRef.current = null;
            activeTurnRef.current = '';
            setStreaming(false);
            setPlanLabel('');
            setActiveTool(null);
            qc.invalidateQueries({ queryKey: ['chat-sessions'] });
            if (!sawDone) {
              apiFetch<{ messages: ChatMessageItem[] }>(`/api/v2/chat/sessions/${urlSessionId}`)
                .then((latest) => { if (!cancelled) setMessages(latest.messages); })
                .catch(() => undefined);
            }
          }
        }
      })
      .catch(() => {
        if (!cancelled) toast.error('加载历史会话失败');
      });
    return () => {
      cancelled = true;
    };
  }, [urlSessionId, newChatKey]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: streaming ? 'auto' : 'smooth' });
  }, [timeline, planLabel, streaming]);

  async function executeTurn(text: string, chosenDomain: string | null = null) {
    const trimmed = text.trim();
    if (!trimmed) return;
    const tempTurn = `tmp_${Date.now()}`;
    const userMsg: ChatMessageItem = {
      id: `u_${tempTurn}`, turn_id: tempTurn, role: 'user', content: trimmed,
      thoughts: '', tool_events: [], cards: [], status: 'completed', created_at: new Date().toISOString(),
    };
    const asstId = `a_${tempTurn}`;
    const asstMsg: ChatMessageItem = {
      id: asstId, turn_id: tempTurn, role: 'assistant', content: '',
      thoughts: '', tool_events: [], cards: [], status: 'streaming', created_at: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, userMsg, asstMsg]);
    setStreaming(true);
    setPlanLabel('正在建立推理连接…');
    setActiveTool(null);

    const controller = new AbortController();
    abortRef.current = controller;
    let resolvedSession = sessionId;

    const patchAsst = (fn: (m: ChatMessageItem) => ChatMessageItem) => {
      if (abortRef.current !== controller) return;
      setMessages((prev) => prev.map((m) => (m.id === asstId ? fn(m) : m)));
    };

    let sawDone = false;
    let aborted = false;
    try {
      await streamChat(
        { session_id: sessionId, message: trimmed, explicit_domain: chosenDomain || null, ...draftEditsForMessage(messages, trimmed) },
        (ev: SSEWireEvent) => {
          if (abortRef.current !== controller) return;
          if (ev.type === 'run.done') sawDone = true;
          applySseEvent(ev, patchAsst, (tid, sid) => {
            activeTurnRef.current = tid;
            if (sid && sid !== resolvedSession) {
              resolvedSession = sid;
              skipSessionFetchRef.current = sid;
              setSessionId(sid);
              navigate(`/?session=${sid}`, { replace: true });
              qc.invalidateQueries({ queryKey: ['chat-sessions'] });
              qc.invalidateQueries({ queryKey: ['capabilities-overview'] });
            }
          });
        },
        controller.signal,
      );
    } catch (err) {
      if ((err as Error).name === 'AbortError') {
        aborted = true;
        patchAsst((m) => ({
          ...m,
          status: 'cancelled',
          tool_events: m.tool_events.map((t) =>
            t.status === 'running' ? { ...t, status: 'failed', ok: false } : t,
          ),
        }));
      } else {
        const msg = err instanceof Error ? err.message : '流式请求失败';
        patchAsst((m) => ({ ...m, status: 'error', content: m.content || `执行中断：${msg}` }));
        toast.error(msg);
      }
    } finally {
      if (abortRef.current === controller) {
        activeTurnRef.current = '';
        setStreaming(false);
        setPlanLabel('');
        setActiveTool(null);
        qc.invalidateQueries({ queryKey: ['chat-sessions'] });
        qc.invalidateQueries({ queryKey: ['capabilities-overview'] });
        if (!sawDone && !aborted && resolvedSession) {
          const latest = await apiFetch<{ messages: ChatMessageItem[] }>(
            `/api/v2/chat/sessions/${resolvedSession}`,
            { signal: controller.signal },
          ).catch(() => null);
          if (latest && abortRef.current === controller) setMessages(latest.messages);
        }
        if (abortRef.current === controller) abortRef.current = null;
      }
    }
  }

  useEffect(() => {
    if (!urlPrompt || urlSessionId) return;
    if (urlAutoSend) {
      const sendKey = `${location.key}:${urlPrompt}`;
      if (autoSentKeyRef.current === sendKey) return;
      autoSentKeyRef.current = sendKey;
      setInput('');
      void executeTurn(urlPrompt, null);
      return;
    }
    setInput(urlPrompt);
    requestAnimationFrame(() => composerRef.current?.focus());
  }, [urlPrompt, urlAutoSend, urlSessionId, location.key]);

  useEffect(() => {
    if (!streaming && sessionId === urlSessionId && queue.length > 0) {
      const [next, ...rest] = queue;
      setQueue(rest);
      void executeTurn(next.text, next.domain);
    }
  }, [streaming, queue, sessionId, urlSessionId]);

  function handleSend() {
    const val = input.trim();
    if (!val) return;
    setInput('');
    sendOrQueue(val, null);
  }

  async function handleStop() {
    const tid = activeTurnRef.current;
    if (tid) {
      void apiFetch(`/api/v2/chat/cancel/${tid}`, { method: 'POST' }).catch(() => undefined);
    }
    abortRef.current?.abort();
  }

  const handleCloseDrawer = useCallback(() => setDrawerMsgId(null), []);
  const drawerMsg = drawerMsgId ? messages.find((m) => m.id === drawerMsgId) || null : null;
  const drawerIsStreaming = Boolean(
    streaming && drawerMsg && messages.length > 0 && messages[messages.length - 1]?.id === drawerMsg.id,
  );

  const composerProps = {
    input,
    onChange: setInput,
    streaming,
    queue: queue.map((item) => item.text),
    onRemoveQueueItem: (idx: number) => setQueue((prev) => prev.filter((_, i) => i !== idx)),
    onClearQueue: () => setQueue([]),
    onSend: handleSend,
    onStop: () => void handleStop(),
    composerRef,
  };

  if (messages.length === 0) {
    return (
      <ConsoleExploreHome
        overview={overview}
        loading={overviewPending && !rawOverview}
        errorMessage={overviewError instanceof Error ? overviewError.message : null}
        retrying={overviewFetching}
        onRetry={() => void refetchOverview()}
        composer={<ChatComposer {...composerProps} centered />}
        onQuickPrompt={(text, autoSend) => handleQuickPrompt(text, autoSend)}
      />
    );
  }

  return (
    <div className="relative flex h-full flex-col bg-transparent">
      {streaming && planLabel && (
        <div className="pointer-events-none absolute inset-x-0 top-3 z-10 flex justify-center px-4">
          <div className="lg-pill lg-lens-refract lg-spring-pop inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-[11px] font-medium text-[var(--accent)]">
            <Loader2 className="h-3 w-3 animate-spin" />
            <span>{planLabel}</span>
          </div>
        </div>
      )}

      {/* Messages Timeline */}
      <div className="flex-1 overflow-y-auto px-4 pt-6 pb-4">
        <div className="mx-auto max-w-3xl space-y-6">
          {timeline.map((m, idx) => (
            <div key={m.id} className={cn('flex flex-col', m.role === 'user' ? 'items-end' : 'items-start')}>
              {m.role === 'user' ? (
                <div className="max-w-[85%] rounded-2xl rounded-br-md bg-[image:var(--brand-cta)] px-4 py-2.5 text-sm leading-relaxed text-white shadow-[0_6px_18px_-6px_rgba(0,68,124,0.45),inset_0_1px_0_rgba(255,255,255,0.24)] dark:shadow-[0_6px_18px_-6px_rgba(0,0,0,0.45)]">
                  {m.content}
                </div>
              ) : (
                <div className="w-full space-y-3">
                  <InvestigationCapsule
                    thoughts={m.thoughts}
                    tools={m.tool_events}
                    cards={m.cards}
                    activeTool={streaming && idx === messages.length - 1 ? activeTool : null}
                    planLabel={streaming && idx === messages.length - 1 ? planLabel : ''}
                    streaming={streaming && idx === messages.length - 1}
                    onOpen={() => setDrawerMsgId(m.id)}
                  />
                  {(() => {
                    const hasTimeline = m.cards.some((c) => c.kind === 'timeline_evidence');
                    const hasDiffProposal = m.cards.some(
                      (c) => c.kind === 'diff_proposal' || c.kind === 'batch_diff_proposal',
                    );
                    return m.cards
                      .filter(
                        (c) =>
                          c.kind !== 'timeline_evidence' &&
                          c.kind !== 'host_ops_result' &&
                          !(hasTimeline && (c.kind === 'need_input' || c.kind === 'playbook_select')) &&
                          !(hasDiffProposal && c.kind === 'rule_table'),
                      )
                      .map((c, ci) => (
                        <CardRenderer key={`${m.id}-c-${ci}`} card={c} onQuickPrompt={handleQuickPrompt} />
                      ));
                  })()}
                  {m.content && (
                    <div className="lg-card rounded-2xl px-4 py-3">
                      <MarkdownContent content={m.content} />
                    </div>
                  )}
                  {m.knowledgeDrafts?.map((card) => (
                    <CardRenderer key={String(card.payload.source_ref || m.id)} card={card} />
                  ))}
                </div>
              )}
            </div>
          ))}
          <div ref={bottomRef} />
        </div>
      </div>

      {/* Seamless Floating Liquid Glass Composer Dock */}
      <div className="shrink-0 px-4 pt-1 pb-4">
        <ChatComposer {...composerProps} />
      </div>

      <InvestigationDrawer
        message={drawerMsg}
        streaming={drawerIsStreaming}
        planLabel={drawerIsStreaming ? planLabel : ''}
        activeTool={drawerIsStreaming ? activeTool : null}
        onClose={handleCloseDrawer}
      />
    </div>
  );
}
