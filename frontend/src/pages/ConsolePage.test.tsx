import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { apiFetch, streamChat } from '@/api/client';
import { AppShell } from '@/components/layout/AppShell';
import { UnsavedGuardProvider, useRegisterUnsavedGuard } from '@/components/ui/form-kit';
import { ConsolePage } from './ConsolePage';

vi.mock('@/api/client', () => ({ apiFetch: vi.fn(), streamChat: vi.fn() }));
const logout = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({
    user: { id: 'u1', username: 'tester', display_name: '测试员', role: 'operator', auth_source: 'local', must_change_password: false },
    canAccessDomain: () => true,
    logout,
  }),
}));

beforeEach(() => {
  window.localStorage.clear();
  if (!HTMLElement.prototype.scrollIntoView) HTMLElement.prototype.scrollIntoView = vi.fn();
  vi.mocked(apiFetch).mockReset().mockResolvedValue({ messages: [] });
  vi.mocked(streamChat).mockReset().mockImplementation(async (_, emit) => {
    emit({ type: 'run.done', turn_id: 'queued', agent: 'coordinator', data: {} });
  });
});

function send(text: string) {
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: text } });
  fireEvent.keyDown(input, { key: 'Enter' });
}

function CurrentPath() {
  const { pathname, search } = useLocation();
  return <output aria-label="当前地址">{pathname}{search}</output>;
}

function DirtyForm() {
  useRegisterUnsavedGuard('test-form', { dirty: true });
  return null;
}

function renderWorkspace(initialEntry: string, { dirty = false } = {}) {
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    if (path === '/api/v2/chat/sessions') return dirty ? [{ id: 'recent', title: '最近排查' }] : [];
    if (path === '/api/v2/settings/health') return { counts: { pending_approvals: 0 } };
    if (path === '/api/v2/capabilities/overview') {
      return {
        onboarding: {
          is_first_time: false,
          show_quick_guide: false,
          show_explore_cards: false,
          total_turns: 12,
          explore_graduation_turns: 10,
          quick_guide_dismissed: true,
          explore_graduated: true,
          session_count: 1,
          used_domains: [],
        },
        guardrails: [],
        quick_try_prompts: [],
        modules: [],
      };
    }
    return { messages: [{ id: 'history', role: 'user', content: '历史提问' }] };
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <CurrentPath />
        <Link to="/?prompt=check%20upstream">预填排查</Link>
        <UnsavedGuardProvider>
          {dirty && <DirtyForm />}
          <Routes>
            <Route path="/login" element={null} />
            <Route path="/" element={<AppShell />}>
              <Route index element={<ConsolePage />} />
            </Route>
          </Routes>
        </UnsavedGuardProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function sendAndQueue() {
  let finish!: () => void;
  vi.mocked(streamChat).mockImplementationOnce((_, emit) => new Promise<void>((resolve) => {
    finish = () => {
      emit({ type: 'run.done', turn_id: 'first', agent: 'coordinator', data: {} });
      resolve();
    };
  }));
  send('首次提问');
  send('检查主机');
  const [, emit, signal] = vi.mocked(streamChat).mock.calls[0];
  return { finish, emit, signal };
}

function startTurn() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <Link to="/?session=other">切换会话</Link>
        <ConsolePage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return sendAndQueue();
}

it.each(['新排查会话', '新建对话会话'])('opens a blank workspace from history via %s', async (action) => {
  renderWorkspace('/?session=history');
  await screen.findByText('历史提问');
  if (action === '新建对话会话') {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} });
    onTestFinished(() => { vi.unstubAllGlobals(); });
    fireEvent.click(screen.getByText('快速搜索…'));
  }
  fireEvent.click(screen.getByText(action));
  expect(screen.getByLabelText('当前地址')).toHaveTextContent(/^\/$/);
  expect(await screen.findByRole('heading', { name: '统一运维智能体平台工作台' })).toBeInTheDocument();
  expect(screen.queryByText('历史提问')).not.toBeInTheDocument();
  await act(async () => send('新提问'));
  expect(vi.mocked(streamChat).mock.calls[0][0].session_id).toBeNull();
  expect(vi.mocked(streamChat).mock.calls[0][0].explicit_domain).toBeNull();
});

it('resets the pending first turn, queue and draft even when already at /', async () => {
  renderWorkspace('/');
  const { emit, finish, signal } = sendAndQueue();
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '未发送草稿' } });
  fireEvent.click(screen.getByRole('button', { name: '新排查会话' }));
  expect(signal?.aborted).toBe(true);
  await act(async () => {
    emit({ type: 'run.start', turn_id: 'first', agent: 'coordinator', data: { session_id: 'late' } });
    finish();
  });
  expect(screen.getByLabelText('当前地址')).toHaveTextContent(/^\/$/);
  expect(screen.getByRole('heading', { name: '统一运维智能体平台工作台' })).toBeInTheDocument();
  expect(screen.queryByText('首次提问')).not.toBeInTheDocument();
  expect(screen.queryByText('检查主机')).not.toBeInTheDocument();
  expect(screen.getByRole('textbox')).toHaveValue('');
  expect(screen.queryByLabelText('选择执行智能体')).not.toBeInTheDocument();
  expect(streamChat).toHaveBeenCalledTimes(1);
});

it('prefills a linked prompt until a new chat is requested and uses auto routing', async () => {
  renderWorkspace('/?session=history');
  await screen.findByText('历史提问');
  fireEvent.click(screen.getByText('预填排查'));
  expect(screen.queryByText('历史提问')).not.toBeInTheDocument();
  expect(screen.queryByLabelText('选择执行智能体')).not.toBeInTheDocument();
  expect(screen.getByRole('textbox')).toHaveValue('check upstream');
  fireEvent.click(screen.getByRole('button', { name: '新排查会话' }));
  expect(screen.getByRole('textbox')).toHaveValue('');
});

it('only clears a new draft on an explicit new chat when already at /', async () => {
  renderWorkspace('/?session=history');
  await screen.findByText('历史提问');
  fireEvent.click(screen.getByRole('button', { name: '新排查会话' }));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '保留草稿' } });
  fireEvent.click(screen.getByRole('link', { name: '对话工作台' }));
  expect(screen.getByRole('textbox')).toHaveValue('保留草稿');
  fireEvent.click(screen.getByRole('button', { name: '新排查会话' }));
  expect(screen.getByRole('textbox')).toHaveValue('');
});

it('guards the workspace link when navigation only removes the session query', async () => {
  renderWorkspace('/?session=history', { dirty: true });
  await screen.findByText('历史提问');
  fireEvent.click(screen.getByRole('link', { name: '对话工作台' }));
  expect(screen.getByRole('alertdialog')).toBeInTheDocument();
  expect(screen.getByLabelText('当前地址')).toHaveTextContent('/?session=history');
  fireEvent.click(screen.getByRole('button', { name: '放弃并离开' }));
  expect(screen.getByLabelText('当前地址')).toHaveTextContent(/^\/$/);
  expect(screen.queryByText('历史提问')).not.toBeInTheDocument();
});

it('ignores a late history refresh after a disconnected turn and a new chat', async () => {
  renderWorkspace('/?session=history');
  await screen.findByText('历史提问');
  vi.mocked(streamChat).mockResolvedValueOnce(undefined);
  let finishRefresh!: () => void;
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    if (path !== '/api/v2/chat/sessions/history') return [];
    return new Promise((resolve) => {
      finishRefresh = () => resolve({ messages: [{ id: 'late', role: 'user', content: '迟到的历史消息' }] });
    });
  });
  await act(async () => send('继续排查'));
  fireEvent.click(screen.getByRole('button', { name: '新排查会话' }));
  await act(async () => finishRefresh());
  expect(screen.queryByText('迟到的历史消息')).not.toBeInTheDocument();
});

it('preserves queued prompts on the first session ID with auto routing and keeps card target domain', async () => {
  const { emit, finish } = startTurn();
  act(() => emit({ type: 'run.start', turn_id: 'first', agent: 'coordinator', data: { session_id: 'new' } }));
  expect(screen.getByText('检查主机')).toBeInTheDocument();
  act(() => emit({
    type: 'artifact.card', turn_id: 'first', agent: 'es_ops',
    data: { kind: 'playbook_select', title: '选择剧本', payload: { candidates: [{ playbook_id: 'pb', name: '示例' }] } },
  }));
  fireEvent.click(screen.getByRole('button', { name: '立即运行' }));
  send('自动提问');
  await act(async () => finish());
  await waitFor(() => expect(streamChat).toHaveBeenCalledTimes(4));
  expect(vi.mocked(streamChat).mock.calls.slice(1).map(([body]) => body)).toEqual([
    { session_id: 'new', message: '检查主机', explicit_domain: null },
    { session_id: 'new', message: expect.stringContaining('playbook_id=pb'), explicit_domain: 'es_ops' },
    { session_id: 'new', message: '自动提问', explicit_domain: null },
  ]);
  expect(vi.mocked(apiFetch).mock.calls.filter(([path]) => path !== '/api/v2/capabilities/overview')).toEqual([]);
});

it('clears the queue on a real conversation switch and ignores a late run.start', async () => {
  const { emit, finish } = startTurn();
  fireEvent.click(screen.getByText('切换会话'));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith('/api/v2/chat/sessions/other'));
  await act(async () => {
    emit({ type: 'run.start', turn_id: 'first', agent: 'coordinator', data: { session_id: 'old' } });
    finish();
  });
  expect(screen.queryByText('检查主机')).not.toBeInTheDocument();
  await act(async () => send('下一条'));
  expect(vi.mocked(streamChat).mock.calls[1][0]).toEqual({ session_id: 'other', message: '下一条', explicit_domain: null });
});

it('guards recent sessions and command palette page and session navigation', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  onTestFinished(() => { vi.unstubAllGlobals(); });
  renderWorkspace('/', { dirty: true });
  fireEvent.click(await screen.findByText('最近排查'));
  fireEvent.click(screen.getByText('继续编辑'));
  for (const label of ['运维知识库', '最近排查']) {
    fireEvent.keyDown(window, { key: 'k', metaKey: true });
    const palette = screen.getByRole('dialog', { name: '全局命令面板' });
    fireEvent.click(within(palette).getByText(label));
    expect(screen.getByLabelText('当前地址')).toHaveTextContent(/^\/$/);
    expect(screen.getAllByRole('alertdialog')).toHaveLength(1);
    fireEvent.click(screen.getByText(label === '最近排查' ? '放弃并离开' : '继续编辑'));
  }
  await screen.findByText('历史提问');
  expect(screen.getByLabelText('当前地址')).toHaveTextContent('/?session=recent');
});

it('guards logout in both sidebar states before ending the session', async () => {
  logout.mockClear();
  renderWorkspace('/', { dirty: true });
  fireEvent.click(screen.getByLabelText('退出登录'));
  expect(logout).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('继续编辑'));
  fireEvent.click(screen.getByLabelText('折叠侧栏'));
  fireEvent.click(screen.getByLabelText('退出登录'));
  expect(logout).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('放弃并离开'));
  await waitFor(() => expect(screen.getByLabelText('当前地址')).toHaveTextContent('/login'));
  expect(logout).toHaveBeenCalledTimes(1);
});

it('blocks dismissing quick guide with a reminder dialog until all 3 steps are clicked', async () => {
  const completed: string[] = [];
  let dismissed = false;
  vi.mocked(apiFetch).mockImplementation(async (path, opts) => {
    const onboarding = () => ({
      is_first_time: !dismissed,
      show_quick_guide: !dismissed,
      show_explore_cards: true,
      total_turns: 0,
      explore_graduation_turns: 10,
      completed_guide_steps: [...completed],
      all_guide_steps_completed: completed.length === 3,
      quick_guide_dismissed: dismissed,
      explore_graduated: false,
      session_count: 0,
      used_domains: [],
    });
    if (path === '/api/v2/capabilities/overview') {
      return {
        onboarding: onboarding(),
        guardrails: [],
        quick_try_prompts: [
          {
            id: 'try_pb',
            title: '查看已发布的客诉排查剧本',
            desc: '已发布 2 个剧本',
            prompt: '列出我当前可用的所有排查剧本',
            badge: '安全只读 · 一键试问',
            auto_send: true,
            module_id: 'es_ops',
          },
        ],
        modules: [],
      };
    }
    if (path === '/api/v2/capabilities/onboarding/complete-step') {
      const parsed = JSON.parse(String(opts?.body || '{}')) as { step?: string };
      if (parsed.step && !completed.includes(parsed.step)) completed.push(parsed.step);
      return onboarding();
    }
    if (path === '/api/v2/capabilities/onboarding/dismiss-guide') {
      dismissed = true;
      return onboarding();
    }
    return { messages: [] };
  });

  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <ConsolePage />
      </MemoryRouter>
    </QueryClientProvider>,
  );

  expect(await screen.findByRole('region', { name: '新手快速上手引导' })).toBeInTheDocument();
  expect(screen.getByText('已完成 0/3')).toBeInTheDocument();

  // Clicking dismiss before completing all 3 steps opens the reminder dialog and does NOT call dismiss API
  fireEvent.click(screen.getByRole('button', { name: /不再提示/ }));
  const alert = await screen.findByRole('alertdialog');
  expect(within(alert).getByText('请先完成全部 3 步快速上手')).toBeInTheDocument();
  expect(apiFetch).not.toHaveBeenCalledWith('/api/v2/capabilities/onboarding/dismiss-guide', expect.anything());
  fireEvent.click(within(alert).getByRole('button', { name: '稍后再说' }));
  expect(screen.getByRole('region', { name: '新手快速上手引导' })).toBeInTheDocument();
});

it('allows dismissing quick guide once all 3 steps are completed and keeps explore cards for <=10 turns', async () => {
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    if (path === '/api/v2/capabilities/overview') {
      return {
        onboarding: {
          is_first_time: true,
          show_quick_guide: true,
          show_explore_cards: true,
          total_turns: 2,
          explore_graduation_turns: 10,
          completed_guide_steps: ['try_chat', 'visit_capabilities', 'open_workspace'],
          all_guide_steps_completed: true,
          quick_guide_dismissed: false,
          explore_graduated: false,
          session_count: 1,
          used_domains: [],
        },
        guardrails: [],
        quick_try_prompts: [
          {
            id: 'try_pb',
            title: '查看已发布的客诉排查剧本',
            desc: '已发布 2 个剧本',
            prompt: '列出我当前可用的所有排查剧本',
            badge: '安全只读 · 一键试问',
            auto_send: true,
            module_id: 'es_ops',
          },
        ],
        modules: [],
      };
    }
    if (path === '/api/v2/capabilities/onboarding/dismiss-guide') {
      return {
        is_first_time: false,
        show_quick_guide: false,
        show_explore_cards: true,
        total_turns: 2,
        explore_graduation_turns: 10,
        completed_guide_steps: ['try_chat', 'visit_capabilities', 'open_workspace'],
        all_guide_steps_completed: true,
        quick_guide_dismissed: true,
        explore_graduated: false,
        session_count: 1,
        used_domains: [],
      };
    }
    return { messages: [] };
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <ConsolePage />
      </MemoryRouter>
    </QueryClientProvider>,
  );

  expect(await screen.findByText('已完成 3/3')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: /完成并关闭/ }));
  await waitFor(() => expect(screen.queryByRole('region', { name: '新手快速上手引导' })).not.toBeInTheDocument());
  expect(apiFetch).toHaveBeenCalledWith('/api/v2/capabilities/onboarding/dismiss-guide', { method: 'POST' });
  expect(screen.getByText('拿来就用 · 安全只读一键体验')).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: /查看已发布的客诉排查剧本/ }));
  await waitFor(() =>
    expect(streamChat).toHaveBeenCalledWith(
      { session_id: null, message: '列出我当前可用的所有排查剧本', explicit_domain: null },
      expect.any(Function),
      expect.any(AbortSignal),
    ),
  );
});

it('hides both quick guide and explore cards for veteran users (>10 turns)', async () => {
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    if (path === '/api/v2/capabilities/overview') {
      return {
        onboarding: {
          is_first_time: false,
          show_quick_guide: false,
          show_explore_cards: false,
          total_turns: 11,
          explore_graduation_turns: 10,
          quick_guide_dismissed: true,
          explore_graduated: true,
          session_count: 3,
          used_domains: ['es_ops'],
        },
        guardrails: [],
        quick_try_prompts: [
          {
            id: 'try_pb',
            title: '查看已发布的客诉排查剧本',
            desc: '已发布 2 个剧本',
            prompt: '列出我当前可用的所有排查剧本',
            badge: '安全只读 · 一键试问',
            auto_send: true,
            module_id: 'es_ops',
          },
        ],
        modules: [],
      };
    }
    return { messages: [] };
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <ConsolePage />
      </MemoryRouter>
    </QueryClientProvider>,
  );

  expect(await screen.findByRole('heading', { name: '统一运维智能体平台工作台' })).toBeInTheDocument();
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith('/api/v2/capabilities/overview'));
  expect(screen.queryByRole('region', { name: '新手快速上手引导' })).not.toBeInTheDocument();
  expect(screen.queryByText('拿来就用 · 安全只读一键体验')).not.toBeInTheDocument();
  expect(screen.queryByText('直达专精工作台')).not.toBeInTheDocument();
});

it('auto-sends once when navigated with prompt and autosend=1', async () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={['/?prompt=%E6%9F%A5%E7%9C%8B%E5%8F%AF%E7%94%A8%E8%83%BD%E5%8A%9B&autosend=1']}>
        <ConsolePage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await waitFor(() =>
    expect(streamChat).toHaveBeenCalledWith(
      { session_id: null, message: '查看可用能力', explicit_domain: null },
      expect.any(Function),
      expect.any(AbortSignal),
    ),
  );
  expect(streamChat).toHaveBeenCalledTimes(1);
});

it('shows retry banner when capabilities overview fails while keeping composer usable', async () => {
  vi.mocked(apiFetch).mockRejectedValueOnce(new Error('服务暂时不可用'));
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <ConsolePage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText(/推荐入口加载失败.*服务暂时不可用/)).toBeInTheDocument();
  expect(screen.getByRole('textbox')).toBeEnabled();
  vi.mocked(apiFetch).mockResolvedValueOnce({
    onboarding: {
      is_first_time: false,
      show_quick_guide: false,
      show_explore_cards: true,
      total_turns: 2,
      explore_graduation_turns: 10,
      quick_guide_dismissed: true,
      explore_graduated: false,
      session_count: 1,
      used_domains: [],
    },
    guardrails: [],
    quick_try_prompts: [],
    modules: [],
  });
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(await screen.findByText('拿来就用 · 安全只读一键体验')).toBeInTheDocument();
});
