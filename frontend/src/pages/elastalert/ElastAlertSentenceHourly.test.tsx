import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SentenceBuilderWorkspace } from './SentenceBuilderWorkspace';
import { LogToSentenceSheet } from './LogToSentenceSheet';
import type { ElastAlertRuleDetail } from './types';

const apiFetchMock = vi.fn();
vi.mock('@/api/client', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}));

const MOCK_RULE: ElastAlertRuleDetail = {
  id: 'rule-h-1',
  target_id: 'gw-1',
  normalized_path: 'pay/timeout.yaml',
  sha256: 'abc123',
  team: 'core',
  system: 'pay-core',
  module: 'order',
  rule_name: 'pay_timeout',
  alert_subject: '支付超时告警',
  rule_type: 'frequency',
  index_pattern: 'pay-*',
  is_enabled: true,
  cluster_id: 'es-1',
  synced_at: null,
  notify: ['alice'],
  redacted_yaml: 'name: pay_timeout\ntype: frequency\nindex: pay-*\nnum_events: 5\ntimeframe:\n  minutes: 5\n',
  parsed_meta: {},
  parsed_doc: { name: 'pay_timeout', type: 'frequency', index: 'pay-*', num_events: 5, timeframe: { minutes: 5 } },
  form_schema: { sections: [], fields: [] },
  stats: {
    today: 3,
    yesterday: 8,
    total_7d: 11,
    sent_7d: 11,
    error_7d: 0,
    last_triggered_at: '2026-12-01T09:00:00Z',
    daily: [
      { date: '2026-11-30', count: 8 },
      { date: '2026-12-01', count: 3 },
    ],
  },
};

describe('SentenceBuilderWorkspace intra-day hourly distribution', () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
    apiFetchMock.mockImplementation((url: string) => {
      if (url.includes('/stats/hourly?date=2026-12-01')) {
        return Promise.resolve({
          ok: true, available: true, rule_name: 'pay_timeout', date: '2026-12-01', timezone: 'Asia/Shanghai',
          total: 3, sent_total: 3, peak_hour: '09:00', peak_count: 2,
          hours: Array.from({ length: 24 }, (_, h) => ({ hour: h, label: `${String(h).padStart(2, '0')}:00`, count: h === 9 ? 2 : h === 10 ? 1 : 0, sent: h === 9 ? 2 : h === 10 ? 1 : 0 })),
        });
      }
      if (url.includes('/stats/hourly?date=2026-11-30')) {
        return Promise.resolve({
          ok: true, available: true, rule_name: 'pay_timeout', date: '2026-11-30', timezone: 'Asia/Shanghai',
          total: 8, sent_total: 8, peak_hour: '14:00', peak_count: 5,
          hours: Array.from({ length: 24 }, (_, h) => ({ hour: h, label: `${String(h).padStart(2, '0')}:00`, count: h === 14 ? 5 : h === 15 ? 3 : 0, sent: h === 14 ? 5 : h === 15 ? 3 : 0 })),
        });
      }
      return Promise.resolve([]);
    });
  });

  it('only submits the matching draft after debouncing and out-of-order preview responses', async () => {
    const preview = (n: number) => ({
      target_id: 'gw-1', relative_path: 'pay/timeout.yaml', preview_digest: 'digest_' + n,
      redacted_yaml: 'num_events: ' + n, unified_diff: '+num_events: ' + n,
      validation: { ok: true, errors: [], warnings: [] }, semantic_diff: [],
    });
    let releaseSeven: () => void;
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/propose')) return { approval_id: 'mock' };
      if (!url.endsWith('/preview-patch')) return [];
      const n = JSON.parse(String(init?.body)).operations[0].value;
      if (n === 7) await new Promise<void>(resolve => { releaseSeven = resolve; });
      return preview(n);
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter><SentenceBuilderWorkspace rule={MOCK_RULE} /></MemoryRouter>
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: '累计达到 5 次' }));
    const plus = screen.getByRole('button', { name: '增加阈值' });
    fireEvent.click(plus);
    const reason = await screen.findByPlaceholderText(/如：调高触发阈值/);
    fireEvent.change(reason, { target: { value: '试算' } });
    fireEvent.click(plus);
    expect(screen.queryByRole('button', { name: '提交审批' })).not.toBeInTheDocument();
    await waitFor(() => expect(releaseSeven).toBeDefined());
    fireEvent.click(plus);
    const submit = await screen.findByRole('button', { name: '提交审批' });
    await act(async () => releaseSeven());
    fireEvent.click(submit);
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/v2/elastalert/rules/propose',
      expect.objectContaining({ body: expect.stringContaining('"preview_digest":"digest_8"') }),
    ));
  });

  it('invalidates a pending new-rule preview when the clone source selection changes', async () => {
    let release: () => void;
    apiFetchMock.mockImplementation(async (url: string) => {
      if (!url.endsWith('/preview-new')) return [];
      await new Promise<void>(resolve => { release = resolve; });
      return { preview_digest: 'old', validation: { ok: true }, unified_diff: '+draft', semantic_diff: [] };
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <LogToSentenceSheet open onClose={vi.fn()} targets={[]} rules={[]} channels={[]} defaultTargetId="gw-1" cloneSource={MOCK_RULE} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Gateway 干跑预检' }));
    await waitFor(() => expect(release).toBeDefined());
    fireEvent.click(screen.getByRole('checkbox', { name: /生产 ES 连接头沿用源规则/ }));
    await act(async () => release());
    await screen.findByRole('button', { name: 'Gateway 干跑预检' });
    expect(screen.getByRole('button', { name: '提交单条审批提案' })).toBeDisabled();
  });

  it('rejects a preview generated from a newer server version', async () => {
    apiFetchMock.mockImplementation(async (url: string) =>
      url.endsWith('/preview-patch') ? { expected_sha256: 'new-hash', validation: { ok: true } } : []);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter><SentenceBuilderWorkspace rule={MOCK_RULE} /></MemoryRouter>
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: '累计达到 5 次' }));
    fireEvent.click(screen.getByRole('button', { name: '增加阈值' }));
    expect(await screen.findByText('规则已变化，请刷新规则后重新预检')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '提交审批' })).not.toBeInTheDocument();
  });

  it('hides hourly chart and diff by default, expands single panel full-width, and splits 50/50 when both active', async () => {
    apiFetchMock.mockImplementation((url: string) => {
      if (url.includes('/stats/hourly?date=2026-12-01')) {
        return Promise.resolve({
          ok: true, available: true, rule_name: 'pay_timeout', date: '2026-12-01', timezone: 'Asia/Shanghai',
          total: 3, sent_total: 3, peak_hour: '09:00', peak_count: 2,
          hours: Array.from({ length: 24 }, (_, h) => ({ hour: h, label: `${String(h).padStart(2, '0')}:00`, count: h === 9 ? 2 : h === 10 ? 1 : 0, sent: h === 9 ? 2 : h === 10 ? 1 : 0 })),
        });
      }
      if (url.includes('/stats/hourly?date=2026-11-30')) {
        return Promise.resolve({
          ok: true, available: true, rule_name: 'pay_timeout', date: '2026-11-30', timezone: 'Asia/Shanghai',
          total: 8, sent_total: 8, peak_hour: '14:00', peak_count: 5,
          hours: Array.from({ length: 24 }, (_, h) => ({ hour: h, label: `${String(h).padStart(2, '0')}:00`, count: h === 14 ? 5 : h === 15 ? 3 : 0, sent: h === 14 ? 5 : h === 15 ? 3 : 0 })),
        });
      }
      if (url.endsWith('/preview-patch')) {
        return Promise.resolve({
          target_id: 'gw-1', relative_path: 'pay/timeout.yaml',
          redacted_yaml: 'name: pay_timeout\nalertmanager_labels:\n  is_ump: Y\n',
          preview_digest: 'dig_1', unified_diff: '+  is_ump: Y', semantic_diff: [],
          validation: { ok: true, errors: [], warnings: [] },
        });
      }
      return Promise.resolve([]);
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <SentenceBuilderWorkspace rule={MOCK_RULE} />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(screen.queryByText(/24h What-If 命中标尺/)).not.toBeInTheDocument();
    // Both hourly chart and diff panel are collapsed/unmounted by default
    expect(screen.queryByText('日内触发时间分布柱状图')).not.toBeInTheDocument();
    expect(screen.queryByText('实时保注释双 Diff 与单条审批提交')).not.toBeInTheDocument();

    // 1. Click a day bar -> hourly chart appears and fills 100% width
    fireEvent.click(screen.getByRole('button', { name: '2026-12-01 触发 3 次' }));
    expect(await screen.findByText(/峰值 09:00（2 次）/)).toBeInTheDocument();
    expect(screen.getByTestId('hourly-panel-slot').className).toContain('xl:basis-full');
    expect(screen.queryByText('实时保注释双 Diff 与单条审批提交')).not.toBeInTheDocument();

    // Switch day -> updates chart
    fireEvent.click(screen.getByRole('button', { name: '2026-11-30 触发 8 次' }));
    await waitFor(() => expect(screen.getByText(/峰值 14:00（5 次）/)).toBeInTheDocument());

    // 2. Edit a capsule -> diff opens and splits 50/50 with hourly chart
    fireEvent.click(screen.getByRole('button', { name: '+ 接入 UMP' }));
    fireEvent.click(screen.getByRole('button', { name: /开启 UMP 接入/ }));
    expect(screen.getByText('实时保注释双 Diff 与单条审批提交')).toBeInTheDocument();
    expect(screen.getByTestId('hourly-panel-slot').className).toContain('xl:basis-1/2');
    expect(screen.getByTestId('diff-panel-slot').className).toContain('xl:basis-1/2');

    // 3. Close hourly chart -> diff expands to full width
    fireEvent.click(screen.getByRole('button', { name: '收起日内分布' }));
    expect(screen.queryByText('日内触发时间分布柱状图')).not.toBeInTheDocument();
    expect(screen.getByTestId('diff-panel-slot').className).toContain('xl:basis-full');
  });

  it('toggles UMP configuration in sentence builder and sends /alertmanager_labels patch ops', async () => {
    const patchPayloads: Array<Record<string, any>> = [];
    apiFetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith('/preview-patch')) {
        const parsed = JSON.parse(String(init?.body || '{}'));
        patchPayloads.push(parsed);
        return Promise.resolve({
          target_id: 'gw-1',
          relative_path: 'pay/timeout.yaml',
          redacted_yaml: 'name: pay_timeout\nalertmanager_labels:\n  is_ump: Y\n',
          preview_digest: 'dig_ump_1',
          unified_diff: '+  is_ump: Y',
          semantic_diff: [],
          validation: { ok: true, errors: [], warnings: [] },
        });
      }
      return Promise.resolve([]);
    });

    const umpRule: ElastAlertRuleDetail = {
      ...MOCK_RULE,
      stats: undefined,
      parsed_doc: {
        name: 'pay_timeout',
        type: 'frequency',
        index: 'pay-*',
        num_events: 5,
        timeframe: { minutes: 5 },
        alertmanager_labels: { source: 'ELK日志监控', notify: 'alice' },
      },
    };
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <SentenceBuilderWorkspace rule={umpRule} />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: '+ 接入 UMP' }));
    fireEvent.click(screen.getByRole('button', { name: /开启 UMP 接入/ }));
    fireEvent.change(screen.getByPlaceholderText('输入或选择应用编码，如 order_api'), { target: { value: 'order_api' } });

    await waitFor(() => {
      expect(patchPayloads.length).toBeGreaterThan(0);
      const last = patchPayloads[patchPayloads.length - 1];
      expect(last.operations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ op: 'add', path: '/alertmanager_labels/is_ump', value: 'Y' }),
          expect.objectContaining({ op: 'add', path: '/alertmanager_labels/is_im_notify', value: 'Y' }),
          expect.objectContaining({ op: 'add', path: '/alertmanager_labels/app', value: 'order_api' }),
        ]),
      );
    });
  });

  it('shows exact gateway error detail instead of generic unreachable text when hourly query fails', async () => {
    apiFetchMock.mockImplementation((url: string) => {
      if (url.includes('/stats/hourly?date=2026-12-01')) {
        return Promise.resolve({
          ok: true,
          available: false,
          reason: 'gateway_error_502',
          detail: 'writeback_index 小时聚合失败: ES 400',
          rule_name: 'eticket_timeout',
          date: '2026-12-01',
          timezone: 'Asia/Shanghai',
          total: 0,
          sent_total: 0,
          peak_hour: '',
          peak_count: 0,
          hours: [],
        });
      }
      return Promise.resolve([]);
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <SentenceBuilderWorkspace rule={MOCK_RULE} />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: '2026-12-01 触发 3 次' }));
    await waitFor(() => {
      expect(screen.getByText(/writeback_index 小时聚合失败: ES 400/)).toBeInTheDocument();
    });
  });
});
