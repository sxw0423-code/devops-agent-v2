import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UnsavedGuardProvider } from '@/components/ui/form-kit';
import { ElastAlertRulesPage } from './ElastAlertRulesPage';
import type { ElastAlertRuleDetail, ElastAlertRuleSummary, ElastAlertTargetItem } from './types';

vi.mock('./LogToSentenceSheet', () => ({
  LogToSentenceSheet: () => null,
}));

vi.mock('./RuleAiDrawer', () => ({
  RuleAiDrawer: () => null,
}));

const apiFetchMock = vi.fn();
vi.mock('@/api/client', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}));

const TARGETS: ElastAlertTargetItem[] = [
  {
    id: 'gw-1',
    name: 'prod-gw',
    env: 'prod',
    gateway_url: 'http://gw.local',
    has_token: true,
    default_cluster_id: 'es-1',
    status: 'online',
    last_cursor: 1,
    last_synced_at: null,
    enabled: true,
  },
];

const RULES: ElastAlertRuleSummary[] = [
  {
    id: 'rule-1',
    target_id: 'gw-1',
    normalized_path: 'pay/order_timeout.yaml',
    sha256: 'aaaa1111bbbb2222',
    team: 'core',
    system: 'pay-core',
    module: 'order',
    rule_name: 'order_timeout',
    alert_subject: '支付订单超时',
    rule_type: 'frequency',
    index_pattern: 'pay-order-*',
    is_enabled: true,
    cluster_id: 'es-1',
    synced_at: null,
    notify: ['alice', 'bob'],
    is_ump: true,
    is_im_notify: true,
    ump_app: 'order_api',
  },
  {
    id: 'rule-2',
    target_id: 'gw-1',
    normalized_path: 'pay/refund_err.yaml',
    sha256: 'cccc3333dddd4444',
    team: 'core',
    system: 'pay-core',
    module: 'refund',
    rule_name: 'refund_err',
    alert_subject: '退款失败告警',
    rule_type: 'frequency',
    index_pattern: 'pay-refund-*',
    is_enabled: true,
    cluster_id: 'es-1',
    synced_at: null,
    notify: ['charlie'],
  },
  {
    id: 'rule-3',
    target_id: 'gw-1',
    normalized_path: 'acct/login_err.yaml',
    sha256: 'eeee5555ffff6666',
    team: 'acct',
    system: 'acct-sys',
    module: 'auth',
    rule_name: 'login_err',
    alert_subject: '登录异常',
    rule_type: 'any',
    index_pattern: 'acct-auth-*',
    is_enabled: true,
    cluster_id: 'es-1',
    synced_at: null,
    notify: ['alice'],
  },
];

function renderPage(initialEntry = '/elastalert') {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <UnsavedGuardProvider><ElastAlertRulesPage /></UnsavedGuardProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('ElastAlertRulesPage filter persistence', () => {
  beforeEach(() => {
    if (!Element.prototype.scrollIntoView) {
      Element.prototype.scrollIntoView = vi.fn();
    }
    apiFetchMock.mockReset();
    apiFetchMock.mockImplementation((url: string) => {
      if (url === '/api/v2/elastalert/targets') return Promise.resolve(TARGETS);
      if (url === '/api/v2/elastalert/channels') return Promise.resolve([]);
      if (url.startsWith('/api/v2/elastalert/rules?')) return Promise.resolve(RULES);
      if (url.startsWith('/api/v2/elastalert/stats/daily')) return Promise.resolve({ has_data: false });
      if (url === '/api/v2/elastalert/rules/rule-1') {
        return Promise.resolve({
          ...RULES[0],
          redacted_yaml: 'name: order_timeout',
          parsed_meta: {},
          form_schema: { sections: [], fields: [] },
        } satisfies ElastAlertRuleDetail);
      }
      return Promise.resolve([]);
    });
  });

  it('guards real threshold edits before leaving the rule or switching views', async () => {
    renderPage('/elastalert?rule=rule-1');
    fireEvent.click(await screen.findByText('累计达到 1 次'));
    fireEvent.click(screen.getByLabelText('增加阈值'));
    fireEvent.click(screen.getByText('返回规则表'));
    fireEvent.click(screen.getByText('继续编辑'));
    expect(screen.getByText('累计达到 2 次')).toBeInTheDocument();
    fireEvent.click(screen.getByText('目录树'));
    fireEvent.click(screen.getByText('放弃并离开'));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByText('累计达到 1 次')).toBeInTheDocument();
    expect(screen.queryByText('返回规则表')).toBeNull();
    if (!screen.queryByLabelText('增加阈值')) fireEvent.click(screen.getByText('累计达到 1 次'));
    fireEvent.click(screen.getByLabelText('增加阈值'));
    fireEvent.click(screen.getByText('refund_err.yaml'));
    fireEvent.click(screen.getByText('继续编辑'));
    expect(screen.getByText('累计达到 2 次')).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('减少阈值'));
    fireEvent.click(screen.getByText('业务表'));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(await screen.findByText('支付订单超时')).toBeInTheDocument();
  });

  it('keeps the filter list outside the toolbar and reserves the reset button while selecting', async () => {
    renderPage();
    const trigger = await screen.findByRole('combobox', { name: '按系统筛选' });
    const reset = screen.getByRole('button', { name: /清空/ });
    expect(reset).toBeDisabled();
    fireEvent.click(trigger);
    const list = screen.getByRole('listbox', { name: '按系统筛选' });
    expect(list.parentElement).toBe(document.body);
    expect(list).toHaveStyle({ position: 'fixed' });
    expect(trigger).toHaveAttribute('aria-controls', list.id);
    const item = await screen.findByRole('option', { name: /pay-core/ });
    fireEvent.mouseDown(item);
    fireEvent.click(item);
    expect(list).toBeInTheDocument();
    expect(reset).toBeEnabled();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(list).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    fireEvent.click(reset);
    expect(reset).toBeDisabled();
  });

  it('supports multi-select filters and preserves filters after returning from detail', async () => {
    renderPage();

    expect(await screen.findByText('支付订单超时')).toBeInTheDocument();
    expect(screen.getByText('退款失败告警')).toBeInTheDocument();
    expect(screen.getByText('登录异常')).toBeInTheDocument();

    expect(screen.getByRole('button', { name: /同步数据/ })).toBeInTheDocument();

    // Multi-select system filter (pay-core)
    fireEvent.click(screen.getByRole('combobox', { name: '按系统筛选' }));
    fireEvent.click(screen.getByRole('option', { name: /pay-core/ }));
    fireEvent.click(screen.getByRole('combobox', { name: '按系统筛选' }));

    expect(screen.getByText('支付订单超时')).toBeInTheDocument();
    expect(screen.getByText('退款失败告警')).toBeInTheDocument();
    expect(screen.queryByText('登录异常')).not.toBeInTheDocument();

    // Multi-select notify person filter (alice + charlie)
    fireEvent.click(screen.getByRole('combobox', { name: '按通知人检索' }));
    fireEvent.click(screen.getByRole('option', { name: /alice/ }));
    fireEvent.click(screen.getByRole('option', { name: /charlie/ }));
    fireEvent.click(screen.getByRole('combobox', { name: '按通知人检索' }));

    expect(screen.getByText('支付订单超时')).toBeInTheDocument();
    expect(screen.getByText('退款失败告警')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: '按通知人检索' })).toHaveTextContent('alice +1');

    // Narrow with search keyword
    const searchInput = screen.getByPlaceholderText(/搜索告警标题/) as HTMLInputElement;
    expect(screen.getByText('UMP · order_api')).toBeInTheDocument();
    fireEvent.change(searchInput, { target: { value: 'ump' } });
    expect(screen.getByText('支付订单超时')).toBeInTheDocument();
    expect(screen.queryByText('退款失败告警')).not.toBeInTheDocument();

    fireEvent.change(searchInput, { target: { value: '订单' } });
    expect(screen.getByText('支付订单超时')).toBeInTheDocument();
    expect(screen.queryByText('退款失败告警')).not.toBeInTheDocument();

    // Open rule detail view and return
    fireEvent.click(screen.getByText('支付订单超时'));
    expect(await screen.findByText('累计达到 1 次')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /返回规则表/ }));

    expect(await screen.findByText('支付订单超时')).toBeInTheDocument();
    expect(screen.queryByText('退款失败告警')).not.toBeInTheDocument();
    expect(screen.queryByText('登录异常')).not.toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: '按系统筛选' })).toHaveTextContent('pay-core');
    expect(screen.getByRole('combobox', { name: '按通知人检索' })).toHaveTextContent('alice +1');
    expect((screen.getByPlaceholderText(/搜索告警标题/) as HTMLInputElement).value).toBe('订单');
  });

  it('preserves multi-select filters across tree view switch and restores from URL params', async () => {
    renderPage('/elastalert?system=pay-core&person=alice&person=charlie');

    expect(await screen.findByText('支付订单超时')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByText('退款失败告警')).toBeInTheDocument();
      expect(screen.queryByText('登录异常')).not.toBeInTheDocument();
    });
    expect(screen.getByRole('combobox', { name: '按系统筛选' })).toHaveTextContent('pay-core');
    expect(screen.getByRole('combobox', { name: '按通知人检索' })).toHaveTextContent('alice +1');

    // Switch to tree view then back to business table
    fireEvent.click(screen.getByRole('button', { name: /目录树/ }));
    fireEvent.click(screen.getByRole('button', { name: /业务表/ }));

    expect(await screen.findByText('支付订单超时')).toBeInTheDocument();
    expect(screen.getByText('退款失败告警')).toBeInTheDocument();
    expect(screen.queryByText('登录异常')).not.toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: '按系统筛选' })).toHaveTextContent('pay-core');
    expect(screen.getByRole('combobox', { name: '按通知人检索' })).toHaveTextContent('alice +1');
  });

  it('opens rule detail directly when navigated with ?rule=<id> deep-link', async () => {
    renderPage('/elastalert?rule=rule-1');

    expect(await screen.findByText('累计达到 1 次')).toBeInTheDocument();
    expect(screen.getByText('支付订单超时')).toBeInTheDocument();
  });
});


describe('ElastAlertRulesPage default 7d sort and pagination', () => {
  it('sorts by total_7d descending by default and paginates 25 rules across 2 pages', async () => {
    const manyRules: ElastAlertRuleSummary[] = Array.from({ length: 25 }, (_, idx) => {
      const n = idx + 1;
      const total7d = n === 25 ? 99 : n; // Rule #25 has highest 7d trigger count (99), so it must appear first on page 1
      return {
        id: `rule-p-${n}`,
        target_id: 'gw-1',
        normalized_path: `team/r${String(n).padStart(2, '0')}.yaml`,
        sha256: `sha-${n}`,
        team: 'core',
        system: 'pay-core',
        module: 'mod',
        rule_name: `rule_${n}`,
        alert_subject: `告警规则-${String(n).padStart(2, '0')}`,
        rule_type: 'frequency',
        index_pattern: 'pay-*',
        is_enabled: true,
        cluster_id: 'es-1',
        synced_at: null,
        notify: ['alice'],
        stats: { today: 1, yesterday: 1, total_7d: total7d, sent_7d: total7d, error_7d: 0, last_triggered_at: '', daily: [{ date: '2026-11-30', count: total7d }] },
      };
    });

    apiFetchMock.mockImplementation((url: string) => {
      if (url === '/api/v2/elastalert/targets') return Promise.resolve(TARGETS);
      if (url === '/api/v2/elastalert/channels') return Promise.resolve([]);
      if (url.startsWith('/api/v2/elastalert/rules?')) return Promise.resolve(manyRules);
      if (url.startsWith('/api/v2/elastalert/stats/daily')) return Promise.resolve({ has_data: true, window_triggers: 399, yesterday_triggers: 25, today_triggers: 25, active_rules_count: 25, daily_totals: [{ date: '2026-11-30', count: 399 }] });
      return Promise.resolve([]);
    });

    renderPage();

    // Rule #25 (total_7d = 99) should appear on page 1; Rule #1 (lowest total_7d = 1) should be on page 2
    expect(await screen.findByText('告警规则-25')).toBeInTheDocument();
    expect(screen.queryByText('告警规则-01')).not.toBeInTheDocument();
    expect(screen.getByText(/第 1\/2 页/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    expect(await screen.findByText('告警规则-01')).toBeInTheDocument();
    expect(screen.queryByText('告警规则-25')).not.toBeInTheDocument();
  });
});
