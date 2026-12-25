import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UnsavedGuardProvider } from '@/components/ui/form-kit';
import { SettingsArchReleaseSyncPage } from './SettingsArchReleaseSyncPage';

const apiFetchMock = vi.fn();

vi.mock('@/api/client', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

describe('SettingsArchReleaseSyncPage', () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
  });

  it('renders production 3-tab layout, saves config, confirms sync with mail toggle, and reminds task', async () => {
    apiFetchMock.mockImplementation((url: string, opts?: RequestInit) => {
      if (url === '/api/v2/settings/arch-release-sync' && (!opts || opts.method === 'GET')) {
        return Promise.resolve({
          enabled: false,
          wps_doc_url: 'https://docs.example.com/weboffice/l/demo-release-plan',
          sso_username: 'svc_release',
          has_password: true,
          export_steps: 'xy:96,20>xy:115,149',
          ignore_https_errors: true,
          login_url_keywords: ['/account/login'],
          username_selector: '',
          password_selector: '',
          submit_selector: '',
          schedule_weekday: 0,
          schedule_time: '08:30',
          timezone: 'Asia/Shanghai',
          platform_public_url: 'https://ops.example.com/devops',
          sheet_name: '需求+版本计划',
          excluded_statuses: ['已上线', '已终止', '已关闭'],
          ldap_department_keyword: '核心业务组',
          ldap_bind_username: 'ldap_reader',
          has_ldap_password: true,
          owner_directory: [],
          admin_alert_emails: ['admin@example.com'],
          last_sync_at: '2026-12-10T08:30:00Z',
          last_sync_status: 'success',
          last_sync_error: '',
          fetcher_status: { configured: true, reachable: true, browser_ready: true, status: 'ready', detail: '抓取服务就绪' },
        });
      }
      if (url === '/api/v2/settings/arch-release-sync' && opts?.method === 'PUT') {
        const body = JSON.parse(String(opts.body));
        return Promise.resolve({ ...body, has_password: true, has_ldap_password: true });
      }
      if (url === '/api/v2/architecture/release-sync/run' && opts?.method === 'POST') {
        return Promise.resolve({ ok: true, batch: { matched_system_count: 1, mail_sent_count: 0 } });
      }
      if (url.startsWith('/api/v2/architecture/release-sync/batches')) {
        return Promise.resolve([]);
      }
      if (url === '/api/v2/architecture/release-tasks') {
        return Promise.resolve([
          {
            id: 'art_1',
            batch_id: 'arb_1',
            week_key: '2026-W50',
            excel_system_name: '订单中心系统',
            normalized_system_name: '订单中心系统',
            matched_system_id: 'sys_1',
            matched_system: { id: 'sys_1', code: 'eticket', name: '订单中心系统', published_version: 1 },
            match_source: 'auto',
            release_date: '2026-12-09',
            owner_names: ['张三'],
            owner_emails: ['zhangsan@example.com'],
            owner_usernames: ['zhangsan'],
            raw_items: [],
            llm_summary: '新增节点',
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
            is_task_owner: false,
            item_count: 1,
            created_at: '',
            updated_at: '',
          },
        ]);
      }
      if (url === '/api/v2/architecture/release-tasks/art_1/remind') {
        return Promise.resolve({ ok: true, task: { owner_emails: ['zhangsan@example.com'] } });
      }
      return Promise.resolve({});
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <UnsavedGuardProvider>
            <SettingsArchReleaseSyncPage />
          </UnsavedGuardProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const readyBadge = await screen.findByText('抓取服务就绪');
    expect(screen.getByTitle('抓取服务就绪')).toContainElement(readyBadge);

    // Default tab is 同步配置; masked SSO & LDAP credentials shown; debug controls removed
    expect(await screen.findByText('密码已加密保存')).toBeInTheDocument();
    expect(screen.getByText('LDAP 密码已加密保存')).toBeInTheDocument();
    expect(screen.queryByText(/测试登录并下载/)).not.toBeInTheDocument();
    expect(screen.queryByText(/试跑模式/)).not.toBeInTheDocument();
    expect(screen.queryByText(/测试 LDAP 查姓名/)).not.toBeInTheDocument();

    // Advanced section collapsed by default, can expand
    expect(screen.queryByRole('switch', { name: '忽略 HTTPS 证书错误' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('高级抓取与解析设置'));
    expect(screen.getByRole('switch', { name: '忽略 HTTPS 证书错误' })).toBeInTheDocument();

    // Enable schedule and save via FloatingSaveBar
    fireEvent.click(screen.getByRole('switch', { name: '启用定时同步' }));
    fireEvent.click(screen.getByRole('button', { name: /保存同步配置/ }));
    await waitFor(() => {
      const putCall = apiFetchMock.mock.calls.find(
        (c) => c[0] === '/api/v2/settings/arch-release-sync' && (c[1] as RequestInit)?.method === 'PUT',
      );
      expect(putCall).toBeTruthy();
      expect(JSON.parse(String((putCall?.[1] as RequestInit).body)).enabled).toBe(true);
    });

    // Switch to 人员通讯录 tab and verify empty state + add row
    fireEvent.click(screen.getByRole('button', { name: /人员通讯录/ }));
    expect(screen.getByText('暂未配置通讯录覆盖')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /新增覆盖/ }));
    expect(screen.getByPlaceholderText('中文姓名')).toBeInTheDocument();

    // Trigger 立即同步 -> confirm dialog -> toggle mail off -> confirm
    fireEvent.click(screen.getByRole('button', { name: /立即同步/ }));
    expect(screen.getByRole('alertdialog', { name: '确认立即拉取并同步' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('switch', { name: '同步后发送提醒邮件' }));
    fireEvent.click(screen.getByRole('button', { name: /开始同步/ }));
    await waitFor(() => {
      const runCall = apiFetchMock.mock.calls.find(
        (c) => c[0] === '/api/v2/architecture/release-sync/run' && (c[1] as RequestInit)?.method === 'POST',
      );
      expect(runCall).toBeTruthy();
      expect(JSON.parse(String((runCall?.[1] as RequestInit).body))).toEqual({ dry_run: false, send_mail: false });
    });

    // Auto-switched to 发版任务与历史 tab after sync -> remind button works
    expect(await screen.findByText('订单中心系统')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /催办/ }));
    await waitFor(() => {
      expect(apiFetchMock).toHaveBeenCalledWith('/api/v2/architecture/release-tasks/art_1/remind', { method: 'POST' });
    });
  });

  it.each([
    { status: 'unconfigured', label: '未配置抓取服务', detail: '未配置 WPS 抓取服务地址', configured: false, reachable: false, browser_ready: false },
    { status: 'unreachable', label: '抓取服务异常', detail: '无法连接 WPS 抓取服务', configured: true, reachable: false, browser_ready: false },
    { status: 'degraded', label: '抓取服务异常', detail: 'WPS 抓取服务浏览器未就绪', configured: true, reachable: true, browser_ready: false },
  ])('renders $status fetcher status with its detail', async ({ status, label, detail, configured, reachable, browser_ready }) => {
    apiFetchMock.mockImplementation((url: string) => {
      if (url === '/api/v2/settings/arch-release-sync') {
        return Promise.resolve({
          enabled: false,
          wps_doc_url: '',
          sso_username: '',
          has_password: false,
          export_steps: '',
          ignore_https_errors: true,
          schedule_weekday: 0,
          schedule_time: '08:30',
          sheet_name: '需求+版本计划',
          excluded_statuses: [],
          ldap_department_keyword: '',
          ldap_bind_username: '',
          admin_alert_emails: [],
          owner_directory: [],
          last_sync_at: '',
          last_sync_status: '',
          last_sync_error: '',
          fetcher_status: { configured, reachable, browser_ready, status, detail },
        });
      }
      if (url === '/api/v2/architecture/release-tasks') {
        return Promise.resolve([]);
      }
      return Promise.resolve({});
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <UnsavedGuardProvider>
            <SettingsArchReleaseSyncPage />
          </UnsavedGuardProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const badge = await screen.findByText(label);
    expect(screen.getByTitle(detail)).toContainElement(badge);
  });

  it('supports single delete, batch delete, clear all tasks, and batch history delete in ops panel', async () => {
    const task1 = {
      id: 'art_1',
      batch_id: 'arb_1',
      week_key: '2026-W50',
      excel_system_name: '订单中心系统',
      normalized_system_name: '订单中心系统',
      matched_system_id: 'sys_1',
      matched_system: { id: 'sys_1', code: 'eticket', name: '订单中心系统', published_version: 1 },
      match_source: 'auto',
      release_date: '2026-12-09',
      owner_names: ['张三'],
      owner_emails: ['zhangsan@example.com'],
      owner_usernames: ['zhangsan'],
      raw_items: [],
      llm_summary: '测试同步',
      llm_impact_level: 'low',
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
      is_task_owner: false,
      item_count: 1,
      created_at: '',
      updated_at: '',
    };
    const task2 = {
      ...task1,
      id: 'art_2',
      excel_system_name: '统一支付网关',
      normalized_system_name: '统一支付网关',
      matched_system_id: null,
      matched_system: null,
    };
    const batch1 = {
      id: 'arb_1',
      week_key: '2026-W50',
      week_start: '2026-12-07',
      week_end: '2026-12-13',
      source: 'manual_upload',
      file_name: 'test-release-plan.xlsx',
      sheet_name: '需求+版本计划',
      total_rows: 2,
      matched_system_count: 1,
      mail_sent_count: 0,
      status: 'success',
      error_code: '',
      error_message: '',
      triggered_by: 'admin',
      created_at: '2026-12-10T08:30:00Z',
      finished_at: '2026-12-10T08:30:05Z',
    };

    apiFetchMock.mockImplementation((url: string, opts?: RequestInit) => {
      if (url === '/api/v2/settings/arch-release-sync') {
        return Promise.resolve({
          enabled: false,
          wps_doc_url: '',
          sso_username: '',
          has_password: false,
          export_steps: '',
          ignore_https_errors: true,
          schedule_weekday: 0,
          schedule_time: '08:30',
          sheet_name: '需求+版本计划',
          excluded_statuses: [],
          ldap_department_keyword: '',
          ldap_bind_username: '',
          admin_alert_emails: [],
          owner_directory: [],
          last_sync_at: '',
          last_sync_status: '',
          last_sync_error: '',
        });
      }
      if (url === '/api/v2/architecture/release-tasks') {
        return Promise.resolve([task1, task2]);
      }
      if (url.startsWith('/api/v2/architecture/release-sync/batches?')) {
        return Promise.resolve([batch1]);
      }
      if (url === '/api/v2/architecture/release-tasks/art_1' && opts?.method === 'DELETE') {
        return Promise.resolve({ deleted: 'art_1' });
      }
      if (url === '/api/v2/architecture/release-tasks/batch-delete' && opts?.method === 'POST') {
        const body = JSON.parse(String(opts.body || '{}'));
        return Promise.resolve({ deleted_count: body.delete_all ? 2 : body.task_ids.length, deleted_ids: body.task_ids || [] });
      }
      if (url === '/api/v2/architecture/release-sync/batches/arb_1' && opts?.method === 'DELETE') {
        return Promise.resolve({ deleted: 'arb_1' });
      }
      return Promise.resolve({});
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <UnsavedGuardProvider>
            <SettingsArchReleaseSyncPage />
          </UnsavedGuardProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    fireEvent.click(await screen.findByRole('button', { name: /发版任务与历史/ }));
    expect(await screen.findByText('订单中心系统')).toBeInTheDocument();

    // 1. Single task delete
    fireEvent.click(screen.getByRole('button', { name: '删除任务 订单中心系统' }));
    expect(screen.getByRole('alertdialog', { name: '确认删除发版确认任务' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    await waitFor(() => {
      expect(apiFetchMock).toHaveBeenCalledWith('/api/v2/architecture/release-tasks/art_1', { method: 'DELETE' });
    });

    // 2. Checkbox select + batch delete
    fireEvent.click(screen.getByRole('checkbox', { name: '选择 统一支付网关' }));
    fireEvent.click(screen.getByRole('button', { name: /删除选中 \(1\)/ }));
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    await waitFor(() => {
      expect(apiFetchMock).toHaveBeenCalledWith('/api/v2/architecture/release-tasks/batch-delete', {
        method: 'POST',
        body: JSON.stringify({ task_ids: ['art_2'], delete_all: false }),
      });
    });

    // 3. Clear all tasks
    fireEvent.click(screen.getByRole('button', { name: /清空全部/ }));
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    await waitFor(() => {
      expect(apiFetchMock).toHaveBeenCalledWith('/api/v2/architecture/release-tasks/batch-delete', {
        method: 'POST',
        body: JSON.stringify({ task_ids: [], delete_all: true }),
      });
    });

    // 4. Switch to 同步批次历史 and delete batch
    fireEvent.click(screen.getByRole('button', { name: /同步批次历史/ }));
    expect(await screen.findByText('test-release-plan.xlsx')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '删除批次 2026-W50' }));
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    await waitFor(() => {
      expect(apiFetchMock).toHaveBeenCalledWith('/api/v2/architecture/release-sync/batches/arb_1', { method: 'DELETE' });
    });
  });
});
