import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ArchReleaseTask, ArchReleaseTaskDetailResponse, ArchSystem } from '@/api/types';
import { buildLoginRedirectUrl, sanitizeInternalRedirect } from '@/lib/redirect';
import { ArchitectureHomePage } from './ArchitectureHomePage';
import { ArchitectureReleaseEntryPage } from './ArchitectureReleaseEntryPage';
import { ArchReleaseConfirmModal } from './ArchReleaseConfirmModal';

const apiFetchMock = vi.fn();

vi.mock('@/api/client', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({
    user: { id: 'u1', username: 'zhangsan', display_name: '张三', role: 'viewer', permissions: ['arch:read'], is_admin: false },
    loading: false,
    isAdmin: false,
    hasPerm: (p: string) => p === 'arch:read',
    canAccessDomain: () => true,
  }),
}));

function makeQc() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

describe('Release sync frontend loop', () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
  });

  it('sanitizes internal redirect paths safely', () => {
    expect(sanitizeInternalRedirect('/architecture/release-entry?task_id=art_1')).toBe('/architecture/release-entry?task_id=art_1');
    expect(sanitizeInternalRedirect('//evil.example.com/phish')).toBe('/');
    expect(sanitizeInternalRedirect('https://evil.example.com')).toBe('/');
    expect(sanitizeInternalRedirect('/\\evil')).toBe('/');
    expect(sanitizeInternalRedirect('/login?redirect=/a')).toBe('/');
    expect(buildLoginRedirectUrl('/architecture/release-entry', '?task_id=art_1')).toBe(
      '/login?redirect=%2Farchitecture%2Frelease-entry%3Ftask_id%3Dart_1',
    );
  });

  it('renders unconfirmed badges, filters pending systems, and expands unmatched banner on HomePage without release-plan upload button', async () => {
    const systems: ArchSystem[] = [
      {
        id: 'sys_1',
        code: 'eticket',
        name: '订单中心系统',
        description: '核心客票',
        owner_username: 'zhangsan',
        collaborators: [],
        draft_revision: 1,
        published_version: 2,
        has_unpublished_changes: false,
        can_edit: true,
        pending_release_count: 1,
        latest_pending_release: {
          id: 'art_1',
          week_key: '2026-W50',
          excel_system_name: '订单中心系统',
          release_date: '2026-12-09',
          status: 'pending',
          owner_names: ['张三'],
          llm_summary: '新增主渠道App网关节点',
          llm_impact_level: 'high',
          llm_reasons: ['新增容器模块'],
          llm_suggested_checks: [],
          item_count: 1,
        },
        created_at: '',
        updated_at: '',
      },
      {
        id: 'sys_2',
        code: 'clear',
        name: '清分系统',
        description: '清分对账',
        owner_username: 'lisi',
        collaborators: [],
        draft_revision: 1,
        published_version: 1,
        has_unpublished_changes: false,
        can_edit: false,
        pending_release_count: 0,
        latest_pending_release: null,
        created_at: '',
        updated_at: '',
      },
    ];
    const unmatched: ArchReleaseTask[] = [
      {
        id: 'art_2',
        batch_id: 'arb_1',
        week_key: '2026-W50',
        excel_system_name: '未建图新系统',
        normalized_system_name: '未建图新系统',
        matched_system_id: null,
        matched_system: null,
        match_source: '',
        release_date: '2026-12-10',
        owner_names: ['张三'],
        owner_emails: ['zs@example.com'],
        owner_usernames: ['zhangsan'],
        raw_items: [],
        llm_summary: '新增独立网关',
        llm_impact_level: 'medium',
        llm_reasons: [],
        llm_suggested_checks: [],
        status: 'pending',
        mail_status: 'sent',
        mail_sent_at: '',
        mail_error: '',
        confirmed_by: '',
        confirmed_at: '',
        confirm_note: '',
        published_version_no: null,
        is_task_owner: true,
        item_count: 1,
        created_at: '',
        updated_at: '',
      },
    ];
    apiFetchMock.mockImplementation((url: string) => {
      if (url === '/api/v2/architecture/systems') return Promise.resolve(systems);
      if (url.startsWith('/api/v2/architecture/release-tasks')) return Promise.resolve(unmatched);
      return Promise.resolve({});
    });

    render(
      <QueryClientProvider client={makeQc()}>
        <MemoryRouter initialEntries={['/architecture']}>
          <ArchitectureHomePage />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(await screen.findByText('未确认更新')).toBeInTheDocument();
    expect(screen.getByText(/发版 2026-12-09/)).toBeInTheDocument();
    expect(screen.getByText('清分系统')).toBeInTheDocument();
    expect(screen.queryByText(/应急手工上传/)).not.toBeInTheDocument();

    // Expand unmatched systems banner
    fireEvent.click(screen.getByText(/本周有 1 个发版系统尚未建立部署拓扑图/));
    expect(await screen.findByText('未建图新系统')).toBeInTheDocument();

    // Filter to pending only
    fireEvent.click(screen.getByRole('button', { name: /仅看未确认更新 \(1\)/ }));
    await waitFor(() => {
      expect(screen.queryByText('清分系统')).not.toBeInTheDocument();
      expect(screen.getByText('订单中心系统')).toBeInTheDocument();
    });
  });

  it('creates a new system from unmatched release entry and redirects to studio', async () => {
    const detail: ArchReleaseTaskDetailResponse = {
      task: {
        id: 'art_unmatched',
        batch_id: 'arb_1',
        week_key: '2026-W50',
        excel_system_name: '核心业务组网关',
        normalized_system_name: '核心业务组网关',
        matched_system_id: null,
        matched_system: null,
        match_source: '',
        release_date: '2026-12-10',
        owner_names: ['张三'],
        owner_emails: ['zs@example.com'],
        owner_usernames: ['zhangsan'],
        raw_items: [{ row_no: 2, req_name: '新增路由', req_code: 'REQ-9', owner_names: ['张三'], system_name: '核心业务组网关', change_summary: '新服务', dev_points: 'DP1', version_status: '待发版', modules_dp: 'GW_DP', release_date: '2026-12-10' }],
        llm_summary: '新增核心业务组网关服务',
        llm_impact_level: 'high',
        llm_reasons: ['新增应用服务'],
        llm_suggested_checks: [],
        status: 'pending',
        mail_status: 'sent',
        mail_sent_at: '',
        mail_error: '',
        confirmed_by: '',
        confirmed_at: '',
        confirm_note: '',
        published_version_no: null,
        is_task_owner: true,
        item_count: 1,
        created_at: '',
        updated_at: '',
      },
      can_bind_or_create: true,
      can_confirm: true,
      candidate_systems: [{ id: 'sys_1', code: 'eticket', name: '订单中心系统', aliases: [], published_version: 1 }],
    };

    apiFetchMock.mockImplementation((url: string, opts?: RequestInit) => {
      if (url.endsWith('/bind-or-create') && opts?.method === 'POST') {
        return Promise.resolve({
          ...detail,
          task: { ...detail.task, matched_system_id: 'sys_new', matched_system: { id: 'sys_new', code: 'bsgw', name: '核心业务组网关', published_version: 0 } },
        });
      }
      return Promise.resolve(detail);
    });

    render(
      <QueryClientProvider client={makeQc()}>
        <MemoryRouter initialEntries={['/architecture/release-entry?task_id=art_unmatched']}>
          <Routes>
            <Route path="/architecture/release-entry" element={<ArchitectureReleaseEntryPage />} />
            <Route path="/architecture/:systemId" element={<div>Studio Landed</div>} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(await screen.findByText('新增核心业务组网关服务')).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText(/order_api/), { target: { value: 'bsgw' } });
    fireEvent.click(screen.getByRole('button', { name: /创建并进入拓扑画布/ }));

    expect(await screen.findByText('Studio Landed')).toBeInTheDocument();
  });

  it('submits confirm in_update and confirmed_no_change in ArchReleaseConfirmModal', async () => {
    const onConfirmed = vi.fn();
    const onClose = vi.fn();
    apiFetchMock.mockResolvedValue({ id: 'art_1', status: 'confirmed_no_change' });

    render(
      <QueryClientProvider client={makeQc()}>
        <ArchReleaseConfirmModal
          open
          onClose={onClose}
          canConfirm
          onConfirmed={onConfirmed}
          task={{
            id: 'art_1',
            week_key: '2026-W50',
            excel_system_name: '订单中心系统',
            release_date: '2026-12-09',
            status: 'pending',
            owner_names: ['张三'],
            llm_summary: '常规优化',
            llm_impact_level: 'low',
            llm_reasons: [],
            llm_suggested_checks: [],
            item_count: 1,
          }}
        />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: '确认无需更新' }));
    fireEvent.click(screen.getByRole('button', { name: '仅内部代码优化，无拓扑变动' }));
    fireEvent.click(screen.getByRole('button', { name: '提交确认无需更新' }));

    await waitFor(() => {
      expect(apiFetchMock).toHaveBeenCalledWith(
        '/api/v2/architecture/release-tasks/art_1/confirm',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ action: 'confirmed_no_change', note: '仅内部代码优化，无拓扑变动' }),
        }),
      );
      expect(onConfirmed).toHaveBeenCalledWith('confirmed_no_change');
    });
  });
});
