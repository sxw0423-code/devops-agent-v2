import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UnsavedGuardProvider } from '@/components/ui/form-kit';
import { SettingsModelsPage } from './SettingsModelsPage';
import { MemoryRouter } from 'react-router-dom';
import { SettingsDatasourcesPage } from './SettingsDatasourcesPage';
import { SettingsElastAlertPage } from './SettingsElastAlertPage';
import { SettingsHostsPage } from './SettingsHostsPage';

const apiFetchMock = vi.fn();

vi.mock('@/api/client', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

vi.mock('./SettingsElastAlertWeeklyReportSection', () => ({
  SettingsElastAlertWeeklyReportSection: () => null,
}));

function wrap(ui: React.ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return (
    <QueryClientProvider client={qc}>
      <UnsavedGuardProvider>{ui}</UnsavedGuardProvider>
    </QueryClientProvider>
  );
}

describe('Upgraded SettingsModelsPage & SettingsHostsPage', () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
  });

  it('SettingsModelsPage switches slots, clears API key, and saves both endpoints via unified FloatingSaveBar', async () => {
    const llmResp = {
      fast: {
        base_url: 'http://vllm-fast.local:8000/v1',
        model: 'qwen3-32b',
        has_api_key: true,
        temperature: 0.2,
        timeout_seconds: 45,
      },
      reasoning: {
        base_url: 'http://vllm-reason.local:8000/v1',
        model: 'deepseek-r1',
        has_api_key: false,
        temperature: 0.1,
        timeout_seconds: 120,
      },
    };
    const agentsResp = {
      cross_domain_readonly: true,
      max_steps: 12,
      tool_timeout_seconds: 30,
      turn_timeout_seconds: 180,
      context_char_budget: 32000,
      domains: {
        es_ops: { enabled: true, profile: 'reasoning', label: 'ES 日志运维' },
        host_ops: { enabled: true, profile: 'fast', label: '受控主机运维' },
      },
    };

    const putPayloads: Record<string, unknown> = {};
    apiFetchMock.mockImplementation((url: string, opts?: RequestInit) => {
      if (url === '/api/v2/settings/llm' && (!opts || opts.method === 'GET')) return Promise.resolve(llmResp);
      if (url === '/api/v2/settings/agents' && (!opts || opts.method === 'GET')) return Promise.resolve(agentsResp);
      if (url === '/api/v2/settings/llm' && opts?.method === 'PUT') {
        putPayloads.llm = JSON.parse(String(opts.body));
        return Promise.resolve({
          ...llmResp,
          fast: { ...llmResp.fast, has_api_key: false },
        });
      }
      if (url === '/api/v2/settings/agents' && opts?.method === 'PUT') {
        putPayloads.agents = JSON.parse(String(opts.body));
        return Promise.resolve(putPayloads.agents);
      }
      return Promise.resolve({});
    });

    render(wrap(<SettingsModelsPage />));

    expect(await screen.findByText('qwen3-32b')).toBeInTheDocument();
    expect(screen.getByText('密钥已加密保存')).toBeInTheDocument();

    // Mark Fast API key for clearing
    fireEvent.click(screen.getByRole('button', { name: '清除' }));
    expect(screen.getByText('保存后将清空现有密钥')).toBeInTheDocument();

    // Edit max_steps
    const maxStepsInput = screen.getByLabelText('单轮最大执行步数');
    fireEvent.change(maxStepsInput, { target: { value: '16' } });

    // Unified FloatingSaveBar appears and saves both changed endpoints
    expect(screen.getByText('有 2 项修改未保存')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '保存配置' }));

    await waitFor(() => {
      expect(putPayloads.llm).toBeDefined();
      expect(putPayloads.agents).toBeDefined();
    });
    expect((putPayloads.llm as { fast: { clear_api_key: boolean } }).fast.clear_api_key).toBe(true);
    expect((putPayloads.agents as { max_steps: number }).max_steps).toBe(16);
  });

  it.each([
    ['删除主机', 'settings/hosts', '测试主机', <SettingsHostsPage />],
    ['删除范围', 'host-ops/scopes', '10.0.0.0/24', <SettingsHostsPage />],
    ['删除数据源', 'settings/datasources', '测试数据源', <SettingsDatasourcesPage />],
    ['删除目标', 'elastalert/targets', '测试网关', <SettingsElastAlertPage />],
    ['删除渠道', 'elastalert/channels', '测试渠道', <SettingsElastAlertPage />],
  ] as const)('confirms %s before sending DELETE', async (label, endpoint, target, page) => {
    const path = '/api/v2/' + endpoint;
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/settings/hosts')) return [{ id: 'item', name: '测试主机', host: 'demo', roles: ['host_ops_bastion'] }];
      if (url === path) return [{ id: 'item', name: target, cidrs: [target], kind: 'elasticsearch', config: {} }];
      return [];
    });
    render(wrap(<MemoryRouter>{page}</MemoryRouter>));
    fireEvent.click(await screen.findByLabelText(label));
    expect(screen.getByRole('alertdialog')).toHaveTextContent(target);
    fireEvent.click(screen.getByText('取消'));
    expect(apiFetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
    fireEvent.click(screen.getByLabelText(label));
    fireEvent.click(screen.getByText('确认删除'));
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith(path + '/item', { method: 'DELETE' }));
  });

  it('SettingsHostsPage opens drawer with live preview, supports clear_password & dirty close guard', async () => {
    const hostsResp = [
      {
        id: 'prod-bastion-01',
        name: '支付核心区跳板机',
        host: '10.20.1.10',
        port: 22,
        ssh_user: 'opsadmin',
        has_private_key: true,
        has_password: true,
        private_key_path: '',
        host_key_fingerprint: 'SHA256:abc',
        host_key_trusted: true,
        roles: ['host_ops_bastion'],
        cidr_tags: ['10.20.0.0/16'],
        zone: 'prod',
        options: { local_root_key_path: '/home/opsadmin/.ssh/id_ed25519' },
        enabled: true,
      },
    ];

    const saved: { body?: Record<string, unknown> } = {};
    apiFetchMock.mockImplementation((url: string, opts?: RequestInit) => {
      if (url === '/api/v2/settings/hosts' && (!opts || opts.method === 'GET')) return Promise.resolve(hostsResp);
      if (url === '/api/v2/settings/hosts/prod-bastion-01' && opts?.method === 'PUT') {
        saved.body = JSON.parse(String(opts.body));
        return Promise.resolve(hostsResp[0]);
      }
      return Promise.resolve([]);
    });

    render(wrap(<SettingsHostsPage />));

    expect(await screen.findByText('支付核心区跳板机')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));

    expect(screen.getByText('优先使用私钥登录')).toBeInTheDocument();
    expect(screen.getByText('口令已加密保存')).toBeInTheDocument();

    // Clear password -> drawer becomes dirty -> clicking 取消 triggers UnsavedChangesDialog
    const clearButtons = screen.getAllByRole('button', { name: '清除' });
    fireEvent.click(clearButtons[1]);
    expect(screen.getByText('保存后将清空已保存口令')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '继续编辑' }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();

    // Save sends clear_password: true
    fireEvent.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => expect(saved.body).toBeDefined());
    expect(saved.body?.clear_password).toBe(true);
    expect(saved.body?.clear_private_key).toBe(false);
  });
});
