import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsSmtpPage } from './SettingsSmtpPage';

const apiFetchMock = vi.fn();

vi.mock('@/api/client', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

describe('SettingsSmtpPage standalone SMTP settings', () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
  });

  it('renders live relay preview, switches protocol default port, saves config, and sends test mail', async () => {
    apiFetchMock.mockImplementation((url: string, opts?: RequestInit) => {
      if (url === '/api/v2/settings/smtp' && (!opts || opts.method === 'GET')) {
        return Promise.resolve({
          host: 'smtp.example.com',
          port: 587,
          security: 'starttls',
          username: 'ops@example.com',
          has_password: true,
          from_email: 'ops@example.com',
          from_name: 'DevOps Agent V2',
          verify_tls: true,
          timeout_seconds: 15,
          configured: true,
        });
      }
      if (url === '/api/v2/settings/smtp' && opts?.method === 'PUT') {
        const body = JSON.parse(String(opts.body));
        return Promise.resolve({ ...body, has_password: true, configured: true });
      }
      if (url === '/api/v2/settings/smtp/test') {
        return Promise.resolve({ ok: true, to: ['verify@example.com'] });
      }
      return Promise.resolve({});
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <SettingsSmtpPage />
      </QueryClientProvider>,
    );

    expect(await screen.findByText('starttls://smtp.example.com:587')).toBeInTheDocument();

    // Switching to SSL / TLS updates standard port 587 -> 465 and live preview
    fireEvent.click(screen.getByRole('button', { name: /SSL \/ TLS/ }));
    expect(screen.getByText('ssl://smtp.example.com:465')).toBeInTheDocument();

    // Save config
    fireEvent.click(screen.getByRole('button', { name: /保存 SMTP 配置/ }));
    await waitFor(() => {
      const putCall = apiFetchMock.mock.calls.find((c) => c[0] === '/api/v2/settings/smtp' && (c[1] as RequestInit)?.method === 'PUT');
      expect(putCall).toBeTruthy();
      const body = JSON.parse(String((putCall?.[1] as RequestInit).body));
      expect(body.security).toBe('ssl');
      expect(body.port).toBe(465);
    });

    // Send test email
    fireEvent.change(screen.getByPlaceholderText(/输入测试收件邮箱/), { target: { value: 'verify@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: /发送测试邮件/ }));
    expect(await screen.findByText(/测试邮件已投递至 verify@example\.com/)).toBeInTheDocument();
  });
});
