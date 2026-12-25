import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { streamChat } from '@/api/client';
import type { SSEWireEvent } from '@/api/types';
import { useDrawerChatStream } from './useDrawerChatStream';

vi.mock('@/api/client', () => ({ streamChat: vi.fn(), apiFetch: vi.fn() }));
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));

function startStream() {
  let emit: (event: SSEWireEvent) => void;
  let end: () => void;
  let fail: (error: Error) => void;
  vi.mocked(streamChat).mockImplementationOnce(async (_, onEvent) => {
    emit = onEvent;
    return new Promise<void>((resolve, reject) => {
      end = resolve;
      fail = reject;
    });
  });
  const { result } = renderHook(() => useDrawerChatStream({ explicitDomain: 'nginx' }));
  let sending: Promise<void>;
  act(() => {
    sending = result.current.sendMessage('检查配置', '检查配置');
  });
  return {
    result,
    send(type: SSEWireEvent['type'], data: Record<string, unknown>) {
      act(() => emit({ type, turn_id: 't', agent: 'nginx', data }));
    },
    async close(error?: Error) {
      await act(async () => {
        if (error) fail(error);
        else end();
        await sending;
      });
    },
  };
}

describe('useDrawerChatStream', () => {
  it('shows the plan, merges tool events and replaces only evidence from the same run', async () => {
    const { send, result, close } = startStream();
    send('plan.update', { label: '读取配置' });
    expect(result.current.planLabel).toBe('读取配置');
    const tool = { call_id: 'a', name: 'probe', arguments: { host: 'local' } };
    send('tool.call', tool);
    send('tool.call', tool);
    expect(result.current.messages[1].tools).toMatchObject([{ ...tool, status: 'running' }]);
    send('tool.result', { ...tool, summary: '已读取', ok: true, latency_ms: 5 });
    send('tool.call', { call_id: 'b', name: 'check' });
    for (const [run_id, step] of [['r1', 1], ['r2', 1], ['r1', 2]]) {
      send('artifact.card', { kind: 'timeline_evidence', title: '证据', payload: { run_id, step } });
    }
    send('run.done', { status: 'completed' });
    await close();
    expect(result.current.messages[1]).toMatchObject({
      streaming: false, activeTool: null,
      tools: [
        { call_id: 'a', status: 'completed', summary: '已读取' },
        { call_id: 'b', status: 'completed', ok: true },
      ],
      cards: [{ payload: { run_id: 'r1', step: 2 } }, { payload: { run_id: 'r2', step: 1 } }],
    });
    expect(result.current.planLabel).toBeUndefined();
    expect(result.current.busy).toBe(false);
  });

  it.each(['error', 'cancelled', 'exception', 'eof'])('closes running tools on %s', async (status) => {
    const { send, result, close } = startStream();
    send('tool.call', { call_id: 'a', name: 'probe' });
    if (status === 'error' || status === 'cancelled') send('run.done', { status });
    await close(status === 'exception' ? new Error('disconnected') : undefined);
    expect(result.current.messages[1]).toMatchObject({
      streaming: false, activeTool: null, tools: [{ call_id: 'a', status: 'failed', ok: false }],
    });
  });
});
