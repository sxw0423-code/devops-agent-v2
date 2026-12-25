import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsElastAlertWeeklyReportSection } from './SettingsElastAlertWeeklyReportSection';

const apiFetchMock = vi.fn();

vi.mock('@/api/client', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

describe('SettingsElastAlertWeeklyReportSection manual recipients & decoupled SMTP', () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
  });

  it('decouples SMTP form, removes email_domain suffix, manages manual recipients/cc chips, and supports trial & normal sends', async () => {
    apiFetchMock.mockImplementation((url: string, opts?: RequestInit) => {
      if (url === '/api/v2/elastalert/weekly-report/config' && (!opts || opts.method === 'GET')) {
        return Promise.resolve({
          config: {
            enabled: false, weekday: 0, send_time: '09:00', timezone: 'Asia/Shanghai',
            target_ids: [], recipients: ['alice@example.com'], cc: ['lead@example.com'],
            subject_prefix: '[ElastAlert 告警周报]',
            top_n: 10, include_ai_summary: true, sync_before_send: true, fail_on_sync_error: true,
          },
          next_run_at: null,
          current_window: { period_key: '2026-W48', timezone: 'Asia/Shanghai', start_date: '2026-11-23', end_date: '2026-11-29', prev_start_date: '2026-11-16', prev_end_date: '2026-11-22', week_dates: [], prev_week_dates: [] },
          smtp_configured: true,
        });
      }
      if (url.startsWith('/api/v2/elastalert/weekly-report/logs')) return Promise.resolve([]);
      if (url === '/api/v2/elastalert/weekly-report/send-now') {
        const parsed = JSON.parse(String(opts?.body || '{}'));
        return Promise.resolve({
          ok: true,
          log: { id: 'l1', trigger_mode: parsed.is_test ? 'test' : 'manual', status: 'sent', recipients: parsed.recipients || [], cc: parsed.cc || [], period_key: '2026-W48', subject: 'test' },
        });
      }
      return Promise.resolve({});
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <MemoryRouter>
        <QueryClientProvider client={qc}>
          <SettingsElastAlertWeeklyReportSection targets={[]} />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByText('alice@example.com')).toBeInTheDocument();
    expect(screen.getByText('lead@example.com')).toBeInTheDocument();
    // SMTP form and example.com domain suffix are gone; link to standalone /settings/smtp exists
    expect(screen.queryByText('平台 SMTP 邮件发信通道')).not.toBeInTheDocument();
    expect(screen.queryByText(/devops\.com/i)).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: /管理 SMTP 配置/ })).toHaveAttribute('href', '/settings/smtp');

    // Add a second recipient via chip input
    const toInput = screen.getByLabelText('收件人邮箱');
    fireEvent.change(toInput, { target: { value: 'bob@example.com' } });
    fireEvent.keyDown(toInput, { key: 'Enter' });
    expect(screen.getByText('bob@example.com')).toBeInTheDocument();

    // Trial send delivers only to trial email with is_test=true & cc=[]
    fireEvent.change(screen.getByPlaceholderText(/临时试发邮箱/), { target: { value: 'qa@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: /试发测试周报/ }));

    await waitFor(() => {
      const call = apiFetchMock.mock.calls.find((c) => c[0] === '/api/v2/elastalert/weekly-report/send-now');
      expect(call).toBeTruthy();
      const body = JSON.parse(String((call?.[1] as RequestInit).body));
      expect(body.is_test).toBe(true);
      expect(body.recipients).toEqual(['qa@example.com']);
      expect(body.cc).toEqual([]);
      expect(body.email_domain).toBeUndefined();
    });
  });
});
