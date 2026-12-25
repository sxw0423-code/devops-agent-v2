import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import { apiFetch } from '@/api/client';
import type { CapabilitiesOverviewResponse } from '@/api/types';
import { CapabilitiesPage } from './CapabilitiesPage';

vi.mock('@/api/client', () => ({ apiFetch: vi.fn() }));
vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({
    user: { id: 'u1', username: 'newbie', display_name: '新同事', role: 'operator', auth_source: 'ldap', must_change_password: false },
    isAdmin: false,
  }),
}));

const MOCK_OVERVIEW: CapabilitiesOverviewResponse = {
  onboarding: {
    is_first_time: true,
    show_quick_guide: true,
    show_explore_cards: true,
    total_turns: 0,
    explore_graduation_turns: 10,
    completed_guide_steps: [],
    all_guide_steps_completed: false,
    quick_guide_dismissed: false,
    explore_graduated: false,
    session_count: 0,
    used_domains: [],
  },
  guardrails: [
    { id: 'readonly_data', title: '日志与业务库严格只读', desc: 'ES 与业务 MySQL 仅允许只读查询。' },
    { id: 'approval_diff', title: '生产变更强审批留痕', desc: '告警与 UPNGX 支持审批回滚；主机变更支持审批前取消。' },
    { id: 'host_fence', title: '主机白名单默认拒绝', desc: '严格限制在授权网段内。' },
  ],
  quick_try_prompts: [],
  modules: [
    {
      id: 'es_ops',
      domain: 'es_ops',
      name: 'ES 客诉日志排查',
      subtitle: '粘贴客诉原文自动匹配剧本定位根因',
      tier: 'everyday',
      mode: 'chat',
      route: '/',
      route_label: '去对话排查',
      safety_tag: '严格只读',
      accessible: true,
      access_level: 'readonly',
      access_summary: '只读排查',
      granted_permissions: ['es_ops:use'],
      required_permissions: ['es_ops:use'],
      contact_hint: '请联系平台管理员开通对应权限',
      highlights: ['自动提取单号与时间'],
      stats: { primary_label: '已发布排查剧本', primary_count: 3, details: ['对话自动匹配剧本'] },
      samples: [{ label: '支付客诉分诊', meta: '支付系统', route: null }],
      prompts: [
        { label: '看看当前有哪些排查剧本', prompt: '列出当前排查剧本', auto_send: true, readonly: true },
      ],
    },
    {
      id: 'architecture',
      domain: 'architecture',
      name: '系统架构部署台',
      subtitle: '查看系统拓扑图与 发版同步',
      tier: 'everyday',
      mode: 'workspace',
      route: '/architecture',
      route_label: '打开架构部署台',
      safety_tag: '版本可追溯',
      accessible: true,
      access_level: 'readonly',
      access_summary: '只读查看',
      granted_permissions: ['arch:read'],
      required_permissions: ['arch:read'],
      contact_hint: '请联系平台管理员开通对应权限',
      highlights: ['实时拓扑与资源池'],
      stats: { primary_label: '可见业务系统', primary_count: 5, details: [] },
      samples: [{ label: '核心支付', meta: 'pay', route: '/architecture/sys-1' }],
      prompts: [],
    },
    {
      id: 'host_ops',
      domain: 'host_ops',
      name: '主机巡检与受控变更',
      subtitle: '在对话中只读巡检或发起受控变更',
      tier: 'everyday',
      mode: 'chat',
      route: '/',
      route_label: '去对话运维',
      safety_tag: '只读免审 · 变更需管理员审批',
      accessible: true,
      access_level: 'readonly',
      access_summary: '仅只读巡检（无变更权）',
      granted_permissions: ['host_ops:read'],
      required_permissions: ['host_ops:read'],
      contact_hint: '请联系平台管理员开通对应权限',
      highlights: ['受控变更在对话发起，管理员审批'],
      stats: { primary_label: '已同步运维动作', primary_count: 2, details: ['只读巡检 1 项', '受控变更(需审批) 1 项'] },
      samples: [
        { label: '主机基础状态巡检', meta: '只读免审', route: null, kind: 'readonly', action_access: 'readonly', action_id: 'host_status' },
        { label: '批量创建应用用户', meta: '受控变更 · 需开通 host_ops:mutate', route: null, kind: 'mutation', action_access: 'no_permission', action_id: 'useradd_app' },
      ],
      prompts: [
        { label: '查看全部主机能力', prompt: '列出主机能力', auto_send: true, readonly: true },
        { label: '虚机磁盘巡检模板', prompt: '排查虚机磁盘', auto_send: false, readonly: true },
      ],
    },
    {
      id: 'elastalert',
      domain: 'elastalert',
      name: '告警规则治理（ElastAlert）',
      subtitle: '贴告警原文反查规则、24h 模拟与周报',
      tier: 'advanced',
      mode: 'hybrid',
      route: '/elastalert',
      route_label: '打开告警规则台',
      safety_tag: '保注释 Diff · 审批落盘',
      accessible: false,
      access_level: 'none',
      access_summary: '未开通（需联系管理员）',
      granted_permissions: [],
      required_permissions: ['elastalert:read'],
      contact_hint: '请联系平台管理员开通对应权限',
      highlights: ['粘贴告警原文反查规则'],
      stats: null,
      samples: [],
      prompts: [],
    },
  ],
};

function LocationProbe() {
  const { pathname, search } = useLocation();
  return <output aria-label="路由位置">{pathname}{search}</output>;
}

function renderPage(initialEntry = '/capabilities') {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <LocationProbe />
        <Routes>
          <Route path="/capabilities" element={<CapabilitiesPage />} />
          <Route path="*" element={<div>目标页</div>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  window.localStorage.clear();
  vi.mocked(apiFetch).mockReset().mockImplementation(async (path) => {
    if (path === '/api/v2/capabilities/onboarding/complete-step') {
      return { ...MOCK_OVERVIEW.onboarding, completed_guide_steps: ['visit_capabilities'] };
    }
    return MOCK_OVERVIEW;
  });
});

it('front-loads primary actions, collapses details by default, distinguishes action permissions, and records visit_capabilities on mount', async () => {
  renderPage();
  expect(await screen.findByText('ES 客诉日志排查')).toBeInTheDocument();
  expect(screen.getByText(/当前身份：新同事（运维操作员）/)).toBeInTheDocument();
  expect(screen.getByText('仅只读巡检（无变更权）')).toBeInTheDocument();
  expect(screen.getByText('未开通（需联系管理员）')).toBeInTheDocument();

  // Details are collapsed by default so primary CTA is visible up front without blank gaps
  expect(screen.getByRole('button', { name: '去对话运维' })).toBeInTheDocument();
  expect(screen.queryByText('批量创建应用用户')).not.toBeInTheDocument();

  // Expand host_ops card details -> shows distinct readonly vs no_permission mutation action badges
  const toggles = screen.getAllByRole('button', { name: /展开功能详情/ });
  fireEvent.click(toggles[2]);
  expect(screen.getByText('批量创建应用用户')).toBeInTheDocument();
  expect(screen.getByText('无权限')).toBeInTheDocument();

  // Locked module shows required permission code & contact hint, without workspace button
  expect(screen.getByText('elastalert:read')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '打开告警规则台' })).not.toBeInTheDocument();

  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith('/api/v2/capabilities/onboarding/complete-step', {
      method: 'POST',
      body: JSON.stringify({ step: 'visit_capabilities' }),
    }),
  );
});

it('keeps tab counts synced with search, auto-expands detail matches, preserves URL query, and resets empty states', async () => {
  renderPage();
  await screen.findByText('ES 客诉日志排查');

  // Search inside collapsed sample name -> tab counts dynamically drop to match & card auto-expands
  fireEvent.change(screen.getByLabelText('搜索能力模块'), { target: { value: '支付客诉' } });
  expect(screen.getByRole('button', { name: '全部 (1)' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '拿来就用 (1)' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '进阶工作台 (0)' })).toBeInTheDocument();
  expect(screen.getByText('支付客诉分诊')).toBeInTheDocument();
  expect(screen.getByLabelText('路由位置')).toHaveTextContent('/capabilities?q=%E6%94%AF%E4%BB%98%E5%AE%A2%E8%AF%89');

  // No-match state offers one-click reset
  fireEvent.change(screen.getByLabelText('搜索能力模块'), { target: { value: '完全不存在的模块' } });
  expect(screen.getByText(/未找到包含「完全不存在的模块」的能力模块/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '清空筛选与关键词' }));
  expect(screen.getByRole('button', { name: '全部 (4)' })).toBeInTheDocument();

  // Featured tryout button navigates cleanly
  fireEvent.click(screen.getByRole('button', { name: /一键试问：看看当前有哪些排查剧本/ }));
  expect(screen.getByLabelText('路由位置')).toHaveTextContent('/?prompt=%E5%88%97%E5%87%BA%E5%BD%93%E5%89%8D%E6%8E%92%E6%9F%A5%E5%89%A7%E6%9C%AC&autosend=1');
});

it('shows retry action when capabilities overview fails to load', async () => {
  vi.mocked(apiFetch).mockRejectedValueOnce(new Error('网络波动'));
  renderPage();
  expect(await screen.findByText(/加载能力目录失败：网络波动/)).toBeInTheDocument();

  vi.mocked(apiFetch).mockResolvedValueOnce(MOCK_OVERVIEW);
  fireEvent.click(screen.getByRole('button', { name: '重新加载' }));
  expect(await screen.findByText('ES 客诉日志排查')).toBeInTheDocument();
});
