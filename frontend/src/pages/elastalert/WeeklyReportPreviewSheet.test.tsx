import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WeeklyReportPreviewSheet } from './WeeklyReportPreviewSheet';

const apiFetchMock = vi.fn();

vi.mock('@/api/client', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

function makePreviewRes(aiSummary: string, aiNote = '', totalSent = 20) {
  return {
    subject: `[ElastAlert 告警周报] 2026-11-23 ~ 2026-11-29（共发送 ${totalSent.toLocaleString('en-US')} 条）`,
    report: {
      period_key: '2026-W48',
      timezone: 'Asia/Shanghai',
      start_date: '2026-11-23',
      end_date: '2026-11-29',
      prev_start_date: '2026-11-16',
      prev_end_date: '2026-11-22',
      week_dates: [],
      prev_week_dates: [],
      target_names: ['生产集群'],
      target_count: 1,
      has_data: true,
      total_sent: totalSent,
      prev_total_sent: 10,
      sent_wow_pct: 100,
      total_triggers: 25,
      prev_total_triggers: 12,
      triggers_wow_pct: 108.3,
      total_errors: 0,
      total_rules: 5,
      active_rules_count: 2,
      silent_rules_count: 3,
      error_rules_count: 0,
      sync_warnings: [],
      ai_summary: aiSummary,
      ai_summary_note: aiNote,
    },
    html: aiSummary ? `<div><strong>AI 周报点评：</strong>${aiSummary}</div>` : '<div>no-ai</div>',
    text: aiSummary ? `智能点评：${aiSummary}` : '纯文本无点评',
  };
}

describe('WeeklyReportPreviewSheet AI summary UX', () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
  });

  it('requests AI summary on open by default, shows badge/note, and refreshes immediately on toggle', async () => {
    apiFetchMock
      .mockResolvedValueOnce(makePreviewRes('上周告警环比上升，建议收敛高频规则。', '', 12345))
      .mockResolvedValueOnce(makePreviewRes('', ''))
      .mockResolvedValueOnce(makePreviewRes('', '未配置可用 LLM 模型'));

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <WeeklyReportPreviewSheet open onClose={() => {}} />
      </QueryClientProvider>,
    );

    expect(await screen.findByText('含 AI 点评')).toBeInTheDocument();
    expect(screen.getByText('发送 12,345')).toBeInTheDocument();
    const firstPayload = JSON.parse(String((apiFetchMock.mock.calls[0][1] as RequestInit).body));
    expect(firstPayload.include_ai_summary).toBe(true);
    expect(firstPayload.fallback_base_url).toBeTruthy();
    expect(screen.getByTitle('ElastAlert 周报邮件预览')).toHaveAttribute(
      'sandbox',
      'allow-popups allow-popups-to-escape-sandbox',
    );

    const checkbox = screen.getByLabelText(/附带 AI 点评/);
    expect(checkbox).toBeChecked();

    // Unchecking immediately triggers preview with include_ai_summary=false
    fireEvent.click(checkbox);
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(2));
    expect(JSON.parse(String((apiFetchMock.mock.calls[1][1] as RequestInit).body)).include_ai_summary).toBe(false);
    expect(screen.queryByText('含 AI 点评')).not.toBeInTheDocument();

    // Checking again immediately triggers preview and displays fallback note if AI summary is empty
    fireEvent.click(checkbox);
    expect(await screen.findByText(/AI 点评未生成：未配置可用 LLM 模型/)).toBeInTheDocument();
    expect(JSON.parse(String((apiFetchMock.mock.calls[2][1] as RequestInit).body)).include_ai_summary).toBe(true);
  });
});
