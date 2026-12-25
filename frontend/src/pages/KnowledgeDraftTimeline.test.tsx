import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import { apiFetch, streamChat } from '@/api/client';
import type { SSEWireEvent } from '@/api/types';
import { ConsolePage } from './ConsolePage';
import { RuleAiDrawer } from './elastalert/RuleAiDrawer';
import { NginxAiDrawer } from './nginx/NginxAiDrawer';

vi.mock('@/api/client', () => ({ apiFetch: vi.fn(), streamChat: vi.fn() }));
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => ({ canAccessDomain: () => true }) }));

const library = { systems: [], items: [], can_manage_global: true };
const draft = (content_md: string, revision?: string) => ({
  kind: 'knowledge_draft', title: '运维知识草稿',
  payload: { title: '网关超时', content_md, source_ref: 'original', revision },
});

beforeEach(() => {
  if (!HTMLElement.prototype.scrollIntoView) HTMLElement.prototype.scrollIntoView = vi.fn();
  vi.mocked(apiFetch).mockReset().mockResolvedValue(library);
  vi.mocked(streamChat).mockReset();
});

function send(text: string) {
  let emit!: (event: SSEWireEvent) => void;
  let finish!: () => void;
  vi.mocked(streamChat).mockImplementationOnce((_, onEvent) => new Promise<void>((resolve) => {
    emit = onEvent;
    finish = resolve;
  }));
  const input = screen.getByPlaceholderText(/粘贴客诉原文|输入修改指令|输入 Nginx 变更指令/);
  fireEvent.change(input, { target: { value: text } });
  fireEvent.keyDown(input, { key: 'Enter' });
  const turn = { turn_id: 'turn-' + vi.mocked(streamChat).mock.calls.length, agent: 'nginx' };
  return {
    push(type: SSEWireEvent['type'], data: SSEWireEvent['data']) {
      act(() => emit({ ...turn, type, data }));
    },
    async end(status = 'completed') {
      await act(async () => {
        emit({ ...turn, type: 'run.done', data: { status } });
        finish();
      });
    },
  };
}

it.each([
  ['工作台', <ConsolePage />],
  ['告警', <RuleAiDrawer rule={null} onClose={vi.fn()} />],
  ['UPNGX', <NginxAiDrawer instance={{
    id: 'ng', name: 'test', bastion_host_id: '', conf_path: '', nodes: [], owner_username: '',
    shared_users: [], probe_meta: {}, enabled: true, is_owner: true, can_manage: true, can_approve: true,
  }} activeContext={null} pendingCommand={null} onConsumePendingCommand={vi.fn()} onClose={vi.fn()} />],
] as const)('%s shows the explanation before the completed draft and updates it in place', async (_, page) => {
  render(<QueryClientProvider client={new QueryClient()}><MemoryRouter>{page}</MemoryRouter></QueryClientProvider>);
  const first = send('记一下网关超时');
  first.push('plan.update', { label: '整理知识中' });
  expect(screen.getAllByText(/整理知识中/).length).toBeGreaterThan(0);
  first.push('artifact.card', draft('初稿'));
  expect(screen.queryByText('运维知识草稿')).not.toBeInTheDocument();
  first.push('message.delta', { delta: '请核对以下内容。' });
  const intro = screen.getByText('请核对以下内容。');
  expect(screen.queryByText('运维知识草稿')).not.toBeInTheDocument();
  await first.end();
  const body = await screen.findByLabelText('Markdown 正文');
  expect(intro.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(body).toHaveValue('初稿');

  fireEvent.change(body, { target: { value: '手工修订' } });
  const next = send('补充根因');
  expect(vi.mocked(streamChat).mock.calls[1][0]).toMatchObject({
    knowledge_draft: { source_ref: 'original', content_md: '手工修订' },
  });
  next.push('message.delta', { delta: '已更新上方的知识草稿。' });
  next.push('artifact.card', draft('补充后', 'turn-2'));
  expect(body).toHaveValue('手工修订');
  await next.end();
  expect(screen.getByLabelText('Markdown 正文')).toBe(body);
  expect(body).toHaveValue('补充后');
  expect(body.compareDocumentPosition(screen.getByText('补充根因')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

  const cancelled = send('再补充一步');
  cancelled.push('artifact.card', draft('已取消的修改', 'turn-3'));
  await cancelled.end('cancelled');
  expect(body).toHaveValue('补充后');

  const other = send('修改告警规则标题');
  expect(vi.mocked(streamChat).mock.calls.at(-1)?.[0]).not.toHaveProperty('knowledge_draft');
  await other.end();
});

it('restores an already saved card without asking again after a previous text confirmation', async () => {
  const assistant = { role: 'assistant', thoughts: '', tool_events: [], status: 'completed' };
  const saved = draft('网关排查');
  vi.mocked(apiFetch).mockResolvedValueOnce({ messages: [
    { ...assistant, id: 'draft', cards: [{ ...saved, payload: { ...saved.payload, saved_entry_id: 'key' } }],
      content: '已整理好知识草稿，请核对下方内容。' },
    { ...assistant, id: 'hint', cards: [], content: '入库需要点击上方草稿卡片的「确认入库」按钮。文字回复不会保存知识。' },
  ] });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={['/?session=saved']}><ConsolePage /></MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText('已入库')).toBeVisible();
  expect(screen.queryByText(/请核对|确认入库/)).toBeNull();
  expect(screen.queryByLabelText('Markdown 正文')).toBeNull();
});

it('replays only the latest draft in its original slot without legacy text-confirmation prompts', async () => {
  const assistant = { role: 'assistant', thoughts: '', tool_events: [], status: 'completed' };
  vi.mocked(apiFetch).mockResolvedValueOnce({ messages: [
    { ...assistant, id: 'first', cards: [draft('初稿')], content: '请回复「确认入库」完成保存。' },
    { ...assistant, id: 'second', cards: [draft('终稿', 'turn-2')], content: '' },
  ] });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={['/?session=history']}><ConsolePage /></MemoryRouter>
    </QueryClientProvider>,
  );
  const editor = await screen.findByLabelText('Markdown 正文');
  expect(editor).toHaveValue('终稿');
  expect(screen.queryByText(/请回复/)).not.toBeInTheDocument();
  expect(screen.getByText('已整理好知识草稿，请核对下方内容。').compareDocumentPosition(editor) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(editor.compareDocumentPosition(screen.getByText('已更新上方的知识草稿。')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});
