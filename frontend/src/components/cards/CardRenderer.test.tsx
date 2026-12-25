import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { toast } from 'sonner';
import * as api from '@/api/client';
import { draftEditsForMessage } from '@/components/knowledge/draftEdits';
import { CardRenderer } from '@/components/cards/CardRenderer';

describe('CardRenderer', () => {
  it('edits a knowledge draft and persists only after confirmation under the router base path', async () => {
    const client = new QueryClient();
    const toastSpy = vi.spyOn(toast, 'success').mockReturnValue(1);
    const fetch = vi.spyOn(api, 'apiFetch').mockImplementation(async (_path, init) =>
      init?.method === 'POST' ? { ...JSON.parse(String(init.body)), id: 'okn_saved' } : { systems: [], items: [], can_manage_global: true });
    try {
      render(
        <QueryClientProvider client={client}>
          <MemoryRouter basename="/ops" initialEntries={['/ops/']}>
            <CardRenderer card={{ kind: 'knowledge_draft', title: '运维知识草稿', payload: {
              title: '应用故障', tags: ['网关'], content_md: '联系 138****8000', source_ref: 'turn',
            } }} />
          </MemoryRouter>
        </QueryClientProvider>,
      );
      fireEvent.change(await screen.findByLabelText('标题'), { target: { value: '网关超时' } });
      fireEvent.change(screen.getByLabelText('标签'), { target: { value: '网关，重试' } });
      fireEvent.change(screen.getByLabelText('Markdown 正文'), { target: { value: '核对上游' } });
      expect(fetch.mock.calls.every(([, init]) => !init?.method)).toBe(true);
      fireEvent.click(screen.getByRole('button', { name: '确认入库' }));
      expect(await screen.findByRole('link', { name: '查看知识' })).toHaveAttribute('href', '/ops/knowledge?entry=okn_saved');
      expect(screen.getByRole('status')).toHaveTextContent('已入库网关超时全局公共 · 故障排查');
      expect(screen.queryByRole('button', { name: '确认入库' })).toBeNull();
      expect(toastSpy).not.toHaveBeenCalled();
      const writes = fetch.mock.calls.filter(([, init]) => init?.method === 'POST');
      expect(writes).toHaveLength(1);
      expect(writes[0][0]).toBe('/api/v2/knowledge/entries');
      expect(JSON.parse(String(writes[0][1]?.body))).toMatchObject({
        title: '网关超时', tags: ['网关', '重试'], content_md: '核对上游', source: 'chat_draft', source_ref: 'turn',
      });
    } finally {
      fetch.mockRestore();
      toastSpy.mockRestore();
    }
  });

  it('keeps user edits after a failed save and submits once while pending', async () => {
    let reject!: (reason: Error) => void;
    const firstSave = new Promise((_, fail) => { reject = fail; });
    let writes = 0;
    const fetch = vi.spyOn(api, 'apiFetch').mockImplementation(async (_path, init) => {
      if (init?.method !== 'POST') return { systems: [], items: [], can_manage_global: true };
      if (++writes === 1) return firstSave;
      return { ...JSON.parse(String(init.body)), id: 'okn_retry' };
    });
    try {
      render(
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter>
            <CardRenderer card={{ kind: 'knowledge_draft', title: '知识草稿', payload: {
              title: '网关', content_md: '核对上游', source_ref: 'retry',
            } }} />
          </MemoryRouter>
        </QueryClientProvider>,
      );
      fireEvent.change(await screen.findByLabelText('标题'), { target: { value: '网关排障' } });
      const confirm = screen.getByRole('button', { name: '确认入库' });
      fireEvent.click(confirm);
      fireEvent.click(confirm);
      expect(await screen.findByRole('button', { name: '正在保存…' })).toBeDisabled();
      expect(screen.getByLabelText('标题')).toBeDisabled();
      expect(writes).toBe(1);
      reject(new Error('服务不可用'));
      expect(await screen.findByRole('alert')).toHaveTextContent('服务不可用');
      expect(screen.getByLabelText('标题')).toHaveValue('网关排障');
      fireEvent.click(screen.getByRole('button', { name: '确认入库' }));
      expect(await screen.findByRole('status')).toHaveTextContent('已入库网关排障');
      expect(writes).toBe(2);
    } finally {
      fetch.mockRestore();
    }
  });

  it('applies a revision to the submitted draft without overwriting changes made while waiting', async () => {
    const fetch = vi.spyOn(api, 'apiFetch').mockResolvedValue({ systems: [], items: [], can_manage_global: true });
    const client = new QueryClient();
    const card = { kind: 'knowledge_draft' as const, title: '知识草稿', payload: {
      title: '原始标题', content_md: '检查网关', source_ref: 'update',
    } };
    const view = (patch: Record<string, unknown>) => (
      <QueryClientProvider client={client}>
        <MemoryRouter><CardRenderer card={{ ...card, payload: { ...card.payload, ...patch } }} /></MemoryRouter>
      </QueryClientProvider>
    );
    try {
      const { rerender } = render(view({}));
      fireEvent.change(await screen.findByLabelText('Markdown 正文'), { target: { value: '检查网关日志' } });
      const submitted = draftEditsForMessage([{ cards: [card] }], '补充一下根因分析');
      expect(submitted.knowledge_draft?.content_md).toBe('检查网关日志');
      fireEvent.change(screen.getByLabelText('标题'), { target: { value: '手写标题' } });
      rerender(view({ title: '模型标题', content_md: '检查网关日志，根因是上游超时', revision: 'next' }));
      expect(screen.getByLabelText('标题')).toHaveValue('手写标题');
      expect(screen.getByLabelText('Markdown 正文')).toHaveValue('检查网关日志，根因是上游超时');
      expect(fetch.mock.calls.every(([, init]) => !init?.method)).toBe(true);
    } finally {
      fetch.mockRestore();
    }
  });

  it.each([{}, { saved_entry_id: 'saved' }, { saved_entry_id: 'removed' }])('restores the saved card from its source or entry ID (%j)', async (patch) => {
    const fetch = vi.spyOn(api, 'apiFetch').mockResolvedValue({
      systems: [{ id: 'biz', name: '订单系统' }], items: [{
        id: 'saved', title: '保存后的标题', source_ref: 'history', source: 'chat_draft',
        scope: 'system', system_id: 'biz', category: 'runbook',
      }],
    });
    try {
      render(
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter>
            <CardRenderer card={{ kind: 'knowledge_draft', title: '知识草稿', payload: {
              title: '原始标题', source_ref: patch.saved_entry_id ? 'other' : 'history', ...patch,
            } }} />
          </MemoryRouter>
        </QueryClientProvider>,
      );
      if (patch.saved_entry_id === 'removed') {
        expect(await screen.findByText('该知识已删除或不可见')).toBeInTheDocument();
        expect(screen.queryByRole('link', { name: '查看知识' })).toBeNull();
      } else {
        expect(await screen.findByText('保存后的标题')).toBeInTheDocument();
        expect(screen.getByRole('status')).toHaveTextContent('订单系统 · 操作手册');
        expect(screen.getByRole('link', { name: '查看知识' })).toHaveAttribute('href', '/knowledge?entry=saved');
      }
      expect(screen.queryByRole('button', { name: '确认入库' })).toBeNull();
    } finally {
      fetch.mockRestore();
    }
  });

  it('renders ES Ops timeline_evidence card with steps and typed vars', () => {
    render(
      <CardRenderer
        card={{
          kind: 'timeline_evidence',
          title: 'ES 排查剧本执行 · 领券失败排查',
          payload: {
            status: 'completed',
            total_ms: 42,
            steps: [{ node_id: 'q1', label: '查网关日志', type: 'query', status: 'completed', latency_ms: 18, hit_count: 3 }],
            vars: { trace_id: 'tr-8899' },
          },
        }}
      />,
    );
    expect(screen.getByText('ES 排查剧本执行 · 领券失败排查')).toBeInTheDocument();
    expect(screen.getByText('查网关日志')).toBeInTheDocument();
    expect(screen.getByText('tr-8899')).toBeInTheDocument();
  });

  it('renders ElastAlert diff_proposal cards for submitted approvals and unsubmitted create previews', () => {
    render(
      <MemoryRouter>
        <CardRenderer
          card={{
            kind: 'diff_proposal',
            title: '保注释 Patch 预检 · pay/core/timeout.yaml',
            payload: {
              action: 'update',
              relative_path: 'pay/core/timeout.yaml',
              approval_id: 'apr_test01',
              validation: { ok: true },
              semantic_diff: [{ op: 'replace', path: '/num_events', before: 5, after: 12 }],
              unified_diff: '--- a/pay/core/timeout.yaml\n+++ b/pay/core/timeout.yaml\n-num_events: 5\n+num_events: 12',
            },
          }}
        />
        <CardRenderer
          card={{
            kind: 'diff_proposal',
            title: '新建规则预览 · core/order/timeout.yaml',
            payload: {
              action: 'create',
              target_id: 'local-ea',
              relative_path: 'core/order/timeout.yaml',
              cluster_id: 'es_pay_demo',
              preview_digest: 'abcdef123456',
              redacted_yaml: 'name: timeout\n',
              es_routing: { label: '审批落盘将注入生产 es_host (es-pay-prod.example:9200)，与 OA 地址隔离' },
              validation: { ok: true },
              semantic_diff: [{ op: 'add', path: '/', after: { name: 'timeout' } }],
              unified_diff: '+++ b/core/order/timeout.yaml\n+name: timeout',
            },
          }}
        />
      </MemoryRouter>,
    );
    expect(screen.getAllByText(/Gateway 干跑通过/)).toHaveLength(2);
    expect(screen.getByText('/num_events')).toBeInTheDocument();
    expect(screen.getByText(/前往审批 apr_test01/)).toBeInTheDocument();
    expect(screen.getByText(/审批落盘将注入生产 es_host/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /确认提交审批/ })).toBeInTheDocument();
  });

  it('triggers onQuickPrompt from interactive rule_table candidate buttons', () => {
    const onQuick = vi.fn();
    render(
      <MemoryRouter>
        <CardRenderer
          onQuickPrompt={onQuick}
          card={{
            kind: 'rule_table',
            title: 'ElastAlert 规则候选（命中 1 条）',
            payload: {
              items: [
                {
                  id: 'ear_123',
                  path: 'core/order/timeout.yaml',
                  name: 'gsp_timeout_01',
                  alert_subject: '中央平台请求超时',
                  system: '订单中心',
                  index: 'order-api*',
                  type: 'frequency',
                  notify: ['ops_bob', 'ops_alice'],
                  trigger_summary: '5 分钟内 ≥ 3 次',
                  total_7d_triggers: 18,
                  enabled: true,
                },
              ],
            },
          }}
        />
      </MemoryRouter>,
    );
    expect(screen.getByText('中央平台请求超时')).toBeInTheDocument();
    expect(screen.getByText('7日 18 次')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '调优/修改' }));
    expect(onQuick).toHaveBeenCalledWith(expect.stringContaining('rule_id=ear_123'), false, 'elastalert');
    fireEvent.click(screen.getByRole('button', { name: '详情' }));
    expect(onQuick).toHaveBeenCalledWith(expect.stringContaining('rule_id=ear_123'), true, 'elastalert');
    fireEvent.click(screen.getByRole('button', { name: '克隆' }));
    expect(onQuick).toHaveBeenLastCalledWith(expect.stringContaining('克隆'), false, 'elastalert');
  });

  it('renders batch_diff_proposal card with selectable rules and skipped notice', () => {
    render(
      <MemoryRouter>
        <CardRenderer
          card={{
            kind: 'batch_diff_proposal',
            title: '批量规则保注释 Patch 预览 · 通知人交接（ops_bob → zhangsan）',
            payload: {
              mode_label: '通知人交接（ops_bob → zhangsan）',
              items: [
                {
                  rule_id: 'r1',
                  target_id: 'local-ea',
                  relative_path: 'core/order/a.yaml',
                  alert_subject: '规则A',
                  preview_digest: 'dig1',
                  redacted_yaml: 'name: a\n',
                  before_summary: 'notify: ops_bob,ops_alice',
                  after_summary: 'notify: zhangsan,ops_alice',
                  validation: { ok: true },
                },
                {
                  rule_id: 'r2',
                  target_id: 'local-ea',
                  relative_path: 'core/order/b.yaml',
                  alert_subject: '规则B',
                  preview_digest: 'dig2',
                  redacted_yaml: 'name: b\n',
                  before_summary: 'notify: ops_bob',
                  after_summary: 'notify: zhangsan',
                  validation: { ok: true },
                },
              ],
              skipped: [{ rule_id: 'r3', relative_path: 'core/order/c.yaml', alert_subject: '规则C', reason: '不含目标通知人' }],
            },
          }}
        />
      </MemoryRouter>,
    );
    expect(screen.getByText('通过 2 条')).toBeInTheDocument();
    expect(screen.getByText('跳过 1 条')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /批量提交审批 \(2 条\)/ })).toBeInTheDocument();
    const checkboxes = screen.getAllByRole('checkbox');
    fireEvent.click(checkboxes[1]);
    expect(screen.getByRole('button', { name: /批量提交审批 \(1 条\)/ })).toBeInTheDocument();
  });

  it('renders ES Ops playbook_select and need_input interactive cards', () => {
    const onQuick = vi.fn();
    render(
      <MemoryRouter>
        <CardRenderer
          onQuickPrompt={onQuick}
          card={{
            kind: 'playbook_select',
            title: '请确认排查剧本',
            payload: {
              complaint_text: '用户 13800138000 以旧换新报错',
              candidates: [
                { playbook_id: 'pb_redeem', name: '以旧换新核销排查', business_system: '以旧换新', probe_hit_count: 5, probe_error_hit: true, probe_default_hours: 72 },
              ],
            },
          }}
        />
        <CardRenderer
          onQuickPrompt={onQuick}
          card={{
            kind: 'need_input',
            title: '需要补充必要参数 · 以旧换新领券',
            payload: {
              playbook_id: 'gsp_qvo_elasticsearch',
              playbook_name: '以旧换新客诉查询',
              complaint_text: '买空调领券失败',
              missing_params: [{ key: 'phone', label: '用户手机号', hint: '11 位手机号' }],
            },
          }}
        />
      </MemoryRouter>,
    );
    expect(screen.getByText(/首跳命中 5 条 · 含异常/)).toBeInTheDocument();
    expect(screen.getByText(/回溯 72h/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /立即运行/ }));
    expect(onQuick).toHaveBeenCalledWith(expect.stringContaining('playbook_id=pb_redeem'), true, 'es_ops');

    fireEvent.change(screen.getByPlaceholderText('11 位手机号'), { target: { value: '13800138000' } });
    fireEvent.click(screen.getByRole('button', { name: /补充并继续排查/ }));
    expect(onQuick).toHaveBeenCalledWith(expect.stringContaining('13800138000'), true, 'es_ops');
  });

  it('allows submitting NeedInputCard with only ONE alternative in OR missing_param_groups', () => {
    const onQuick = vi.fn();
    render(
      <MemoryRouter>
        <CardRenderer
          onQuickPrompt={onQuick}
          card={{
            kind: 'need_input',
            title: '需要补充必要参数 · 以旧换新核验',
            payload: {
              playbook_id: 'ord-audit-mch-elasticsearch-not-name-1',
              playbook_name: '以旧换新核验问题',
              complaint_text: '三方姓名不一致',
              missing_params: [
                { key: 'merchant_orderid', label: '商户订单号', hint: '商户侧交易订单号' },
                { key: 'invoice', label: '发票号 / 发票代码', hint: '发票号码或发票代码' },
              ],
              missing_param_groups: [
                [{ key: 'merchant_orderid', label: '商户订单号', hint: '商户侧交易订单号' }],
                [{ key: 'invoice', label: '发票号 / 发票代码', hint: '发票号码或发票代码' }],
              ],
              required_rule: '满足以下任意一组即可（任选其一，无需全部提供）：[商户订单号] 或 [发票号 / 发票代码]',
            },
          }}
        />
      </MemoryRouter>,
    );
    const btn = screen.getByRole('button', { name: /补充并继续排查/ });
    expect(btn).toBeDisabled();
    fireEvent.change(screen.getByPlaceholderText('发票号码或发票代码'), { target: { value: 'INV20260001' } });
    expect(btn).not.toBeDisabled();
    fireEvent.click(btn);
    expect(onQuick).toHaveBeenCalledWith(expect.stringContaining('INV20260001'), true, 'es_ops');
    expect(onQuick).not.toHaveBeenCalledWith(expect.stringContaining('merchant_orderid='), true, 'es_ops');
  });

  it('renders ES Ops playbook_draft card with nodes, edges, studio link and continue prompt', () => {
    const onQuick = vi.fn();
    render(
      <MemoryRouter>
        <CardRenderer
          onQuickPrompt={onQuick}
          card={{
            kind: 'playbook_draft',
            title: 'DAG 剧本草稿 · 订单异常复杂排查 (v4)',
            payload: {
              playbook_id: 'gov_coupon_complex',
              name: '订单异常复杂排查',
              business_system: '以旧换新',
              version: 4,
              enabled: false,
              change_summary: '已新增未命中结论节点 llm_miss',
              nodes: [
                { id: 'intake_1', type: 'intake', label: '客诉解析' },
                { id: 'query_1', type: 'query', label: '查主网关日志' },
                { id: 'llm_miss', type: 'llm', label: '未命中结论' },
              ],
              edges: [
                { id: 'e1', source: 'intake_1', source_handle: 'default', target: 'query_1' },
                { id: 'e2', source: 'query_1', source_handle: 'miss', target: 'llm_miss', label: '未命中' },
              ],
              required_input_groups: [['phone']],
              probe_ready: true,
            },
          }}
        />
      </MemoryRouter>,
    );
    expect(screen.getByText(/已新增未命中结论节点 llm_miss/)).toBeInTheDocument();
    expect(screen.getByText('首跳探针就绪')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /在画布中打开/ })).toHaveAttribute('href', '/es-ops?playbook=gov_coupon_complex');
    fireEvent.click(screen.getByRole('button', { name: /继续加节点\/分支/ }));
    expect(onQuick).toHaveBeenCalledWith(expect.stringContaining('playbook_id=gov_coupon_complex'), false, 'es_ops');
  });

  it('renders HostOps host_ops_result card with collapsible sections and copy button', () => {
    render(
      <MemoryRouter>
        <CardRenderer
          card={{
            kind: 'host_ops_result',
            title: '主机基础状态巡检（1/1 台成功）',
            payload: {
              action_id: 'host_status',
              action_name: '主机基础状态巡检',
              duration_ms: 128,
              total_targets: 1,
              succeeded_targets: 1,
              failed_targets: 0,
              hosts: [
                {
                  host: '10.20.10.11',
                  ok: true,
                  duration_ms: 112,
                  summary: '执行成功',
                  commands: ['uptime', 'free -h'],
                  sections: { UPTIME: 'load average: 0.12, 0.10, 0.08', MEMORY: 'Mem: 16Gi total, 4.2Gi used' },
                },
              ],
            },
          }}
        />
      </MemoryRouter>,
    );
    expect(screen.getByText('主机基础状态巡检')).toBeInTheDocument();
    expect(screen.getByText('成功 1/1')).toBeInTheDocument();
    expect(screen.getByText('10.20.10.11')).toBeInTheDocument();
    expect(screen.getByText(/load average: 0\.12/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /复制/ })).toBeInTheDocument();
  });

  it('renders HostOps host_ops_preview card for confirm and approval flows', async () => {
    render(
      <MemoryRouter>
        <CardRenderer
          card={{
            kind: 'host_ops_preview',
            title: '主机变更确认 · 批量创建应用用户',
            payload: {
              id: 'hop_test01',
              bastion_host_id: 'dev_bastion',
              action_id: 'useradd_app',
              action_name: '批量创建应用用户',
              title: '批量创建应用用户 · 10.20.10.11',
              summary: '为联调环境创建应用用户 appdemo',
              targets: ['10.20.10.11', '10.20.10.12'],
              params: { username: 'appdemo' },
              command_previews: [
                'mkdir -p /APS/usr',
                'useradd -m -d /APS/usr/appdemo -s /bin/bash -p [运维机密文:HOST_OPS_USER_PASSWORD_HASH] appdemo',
                'chmod 775 /APS/usr/appdemo',
                'id appdemo',
              ],
              file_diffs: [
                {
                  host: '10.20.10.11',
                  file_path: '/etc/hosts',
                  diff: '--- /etc/hosts (before)\n+++ /etc/hosts (after)\n+10.2.2.2\tapi.internal',
                  changed: true,
                },
              ],
              requested_by: 'admin',
              preview_digest: 'abcdef1234567890',
              approval_mode: 'confirm',
              status: 'pending',
              version: 1,
              expires_at: new Date(Date.now() + 240_000).toISOString(),
            },
          }}
        />
        <CardRenderer
          card={{
            kind: 'host_ops_preview',
            title: '主机变更确认 · 重启服务',
            payload: {
              id: 'hop_apr01',
              bastion_host_id: 'dev_bastion',
              action_id: 'high_risk_restart',
              action_name: '重启关键服务',
              title: '重启关键服务 · 10.20.10.11',
              summary: '需审批重启',
              targets: ['10.20.10.11'],
              params: { service_name: 'order-api' },
              requested_by: 'admin',
              preview_digest: '1234567890abcdef',
              approval_mode: 'approval',
              approval_id: 'apr_hostops01',
              status: 'pending',
              version: 1,
            },
          }}
        />
      </MemoryRouter>,
    );
    expect(screen.getByText('appdemo')).toBeInTheDocument();
    expect(screen.getByText('配置文件变更 Diff 预览')).toBeInTheDocument();
    expect(screen.getByText('10.20.10.11 · /etc/hosts')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /确认执行/ })).not.toBeInTheDocument();
    expect(screen.getAllByText('待管理员审批').length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByRole('button', { name: '取消' }).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByRole('link', { name: /已提交管理员审批 apr_hostops01/ })).toHaveAttribute('href', '/approvals');
    const cancelSpy = vi.spyOn(api, 'apiFetch').mockResolvedValue({
      status: 'cancelled',
    });
    const successSpy = vi.spyOn(toast, 'success').mockReturnValue(1);
    try {
      fireEvent.click(screen.getAllByRole('button', { name: '取消' })[0]);
      expect((await screen.findAllByText('已取消')).length).toBeGreaterThanOrEqual(1);
      expect(cancelSpy).toHaveBeenCalledWith('/api/v2/host-ops/operations/hop_test01/cancel', { method: 'POST' });
      expect(successSpy).toHaveBeenCalledWith('已取消本次主机变更操作');
    } finally {
      cancelSpy.mockRestore();
      successSpy.mockRestore();
    }
  });

  it('reuses approvalId on NginxChangePreviewCard retry after approve failure without calling propose twice', async () => {
    let proposeCalls = 0;
    let approveCalls = 0;
    const fetchSpy = vi.spyOn(api, 'apiFetch').mockImplementation(async (path) => {
      if (path.endsWith('/propose')) {
        proposeCalls += 1;
        return { approval_id: 'apr_ngx_1', version: 1 };
      }
      if (path.endsWith('/approve')) {
        approveCalls += 1;
        if (approveCalls === 1) throw new Error('gateway timeout');
        return { version: 2 };
      }
      return {};
    });
    const errSpy = vi.spyOn(toast, 'error').mockReturnValue(1);
    const okSpy = vi.spyOn(toast, 'success').mockReturnValue(1);
    try {
      render(
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter>
            <CardRenderer
              card={{
                kind: 'nginx_change_preview',
                title: 'Nginx 变更预览',
                payload: {
                  instance_id: 'ngx_1',
                  owner_username: 'alice',
                  nodes: ['10.20.10.11'],
                  can_self_approve: true,
                  preview_digest: 'abcdef123456',
                  unified_diff: '--- a/nginx.conf\n+++ b/nginx.conf\n+worker_processes 4;',
                  reason: '调优',
                },
              }}
            />
          </MemoryRouter>
        </QueryClientProvider>,
      );
      fireEvent.click(screen.getByRole('button', { name: /自审并滚动生效/ }));
      expect(await screen.findByText(/已提交审批单/)).toBeInTheDocument();
      expect(proposeCalls).toBe(1);
      expect(approveCalls).toBe(1);

      fireEvent.click(screen.getByRole('button', { name: /自审并滚动生效/ }));
      expect(await screen.findByText(/已生效/)).toBeInTheDocument();
      expect(proposeCalls).toBe(1);
      expect(approveCalls).toBe(2);
    } finally {
      fetchSpy.mockRestore();
      errSpy.mockRestore();
      okSpy.mockRestore();
    }
  });
});
