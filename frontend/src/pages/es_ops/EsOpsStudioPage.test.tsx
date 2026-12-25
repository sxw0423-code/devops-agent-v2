import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { UnsavedGuardProvider } from '@/components/ui/form-kit';
import { EsOpsStudioPage } from './EsOpsStudioPage';
import type { EsOpsPlaybookItem } from '@/api/types';

let canvasRenderCount = 0;

vi.mock('@xyflow/react', async (importOriginal) => ({
  ...await importOriginal<typeof import('@xyflow/react')>(),
  ReactFlow: () => {
    canvasRenderCount += 1;
    return <div data-testid="dag-canvas" />;
  },
}));
vi.mock('@/pages/es_ops/PlaybookTransferSheet', () => ({
  PlaybookTransferSheet: () => null,
}));

const apiFetchMock = vi.fn();
vi.mock('@/api/client', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}));

const PLAYBOOKS: EsOpsPlaybookItem[] = [
  {
    id: 'pb_long',
    name: '订单中心以旧换新多渠道领券核销全链路排查',
    description: '测试超长业务系统名下版本号与节点数不换行',
    business_system: '主渠道App政务民生全国以旧换新补贴核心系统',
    tags: [],
    enabled: false,
    version: 12,
    updated_by: 'admin',
    graph: {
      schema_version: 2,
      nodes: [
        { id: 'n1', type: 'intake', label: '入口', position: { x: 0, y: 0 }, config: {} },
        { id: 'n2', type: 'query', label: '查询', position: { x: 200, y: 0 }, config: {} },
        { id: 'n3', type: 'llm', label: '总结', position: { x: 400, y: 0 }, config: {} },
      ],
      edges: [],
    },
  },
];

describe('EsOpsStudioPage debug drawer', () => {
  it('guards the routing form separately from canvas switches and confirms the exact playbook deletion', async () => {
    const second = { ...PLAYBOOKS[0], id: 'pb_2', name: '第二剧本' };
    apiFetchMock.mockReset().mockResolvedValue([...PLAYBOOKS, second]);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter><UnsavedGuardProvider><EsOpsStudioPage /></UnsavedGuardProvider></MemoryRouter>
      </QueryClientProvider>,
    );
    await screen.findByTestId('dag-canvas');
    fireEvent.click(screen.getByRole('button', { name: 'LLM 推理结论' }));
    fireEvent.click(screen.getByRole('button', { name: '路由画像与探针' }));
    fireEvent.change(screen.getByDisplayValue(PLAYBOOKS[0].name), { target: { value: '新画像' } });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByRole('alertdialog')).toHaveTextContent('路由画像');
    fireEvent.click(screen.getByText('继续编辑'));
    expect(screen.getByDisplayValue('新画像')).toBeInTheDocument();
    fireEvent.click(screen.getByText('关闭'));
    fireEvent.click(screen.getByText('放弃并离开'));
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(screen.getByText(second.name));
    expect(screen.getByRole('alertdialog')).toHaveTextContent('剧本画布');
    fireEvent.click(screen.getByText('继续编辑'));
    fireEvent.click(screen.getByText(second.name));
    fireEvent.click(screen.getByText('放弃并离开'));
    fireEvent.click(screen.getByText(PLAYBOOKS[0].name));
    expect(screen.queryByRole('alertdialog')).toBeNull();

    fireEvent.click(screen.getAllByLabelText('删除剧本')[1]);
    expect(screen.getByRole('alertdialog')).toHaveTextContent(second.name);
    expect(apiFetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
    fireEvent.click(screen.getByText('确认删除'));
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith('/api/v2/es-ops/playbooks/pb_2', { method: 'DELETE' }));
  });

  it('clears canvas and routing changes as soon as the saved revision is returned', async () => {
    const other = { ...PLAYBOOKS[0], id: 'other', name: '清算查询' };
    let saved = false;
    apiFetchMock.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        saved = true;
        return { ...PLAYBOOKS[0], name: '新画像', version: 13 };
      }
      if (url !== '/api/v2/es-ops/playbooks') return [];
      if (saved) throw new Error('list refresh failed');
      return [...PLAYBOOKS, other];
    });
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter><UnsavedGuardProvider><EsOpsStudioPage /></UnsavedGuardProvider></MemoryRouter>
      </QueryClientProvider>,
    );
    await screen.findByTestId('dag-canvas');
    fireEvent.click(screen.getByText('LLM 推理结论'));
    fireEvent.click(screen.getByText('路由画像与探针'));
    fireEvent.change(screen.getByDisplayValue(PLAYBOOKS[0].name), { target: { value: '新画像' } });
    fireEvent.click(screen.getByText('保存画布并重编译画像'));
    await screen.findByText('v13');
    fireEvent.click(screen.getByText(other.name));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('saves the live canvas with routing metadata and rejects a duplicate create without a PUT', async () => {
    apiFetchMock.mockReset().mockImplementation(async (url: string) => {
      if (url === '/api/v2/es-ops/playbooks') return PLAYBOOKS;
      if (url !== '/api/v2/es-ops/playbooks/pb_long') return [];
      return { ...PLAYBOOKS[0], version: 13 };
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter><EsOpsStudioPage /></MemoryRouter>
      </QueryClientProvider>,
    );
    await screen.findByTestId('dag-canvas');
    fireEvent.click(screen.getByRole('button', { name: '新建剧本' }));
    fireEvent.change(screen.getByPlaceholderText('例如 coupon_claim_fail'), { target: { value: 'pb_long' } });
    fireEvent.change(screen.getByPlaceholderText('例如 领券失败 ELK 客诉排查'), { target: { value: '重名' } });
    fireEvent.click(screen.getByRole('button', { name: '创建并进入画布' }));
    expect(apiFetchMock).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    fireEvent.click(screen.getByRole('button', { name: 'LLM 推理结论' }));
    fireEvent.click(screen.getByRole('button', { name: '路由画像与探针' }));
    fireEvent.click(screen.getByRole('button', { name: '保存画布并重编译画像' }));
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith('/api/v2/es-ops/playbooks/pb_long', expect.objectContaining({ method: 'PUT' })));
    expect(apiFetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1);
    const body = JSON.parse(apiFetchMock.mock.calls.find(([, init]) => init?.method === 'PUT')![1].body);
    expect(body.expected_version).toBe(12);
    expect(body.graph.nodes).toHaveLength(4);
    expect(body.graph.nodes[3].type).toBe('llm');
  });

  it('opens debug drawer titled 调试 and isolates typing without re-rendering the DAG canvas', async () => {
    canvasRenderCount = 0;
    apiFetchMock.mockReset();
    apiFetchMock.mockResolvedValueOnce(PLAYBOOKS);
    apiFetchMock.mockResolvedValueOnce({ status: 'completed', total_ms: 42, vars: {}, traces: [] });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <EsOpsStudioPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(screen.getByTestId('dag-canvas')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: '调试' }));
    expect(screen.getByRole('heading', { name: `调试 · ${PLAYBOOKS[0].name}` })).toBeInTheDocument();

    const rendersBeforeTyping = canvasRenderCount;
    const textarea = screen.getByRole('textbox');
    expect(textarea).toHaveValue('');
    fireEvent.change(textarea, { target: { value: '用户 13900139000 今天 10:00 核销失败' } });
    fireEvent.change(textarea, { target: { value: '用户 13900139000 今天 10:05 核销失败且报错 500' } });

    expect(canvasRenderCount).toBe(rendersBeforeTyping);

    fireEvent.click(screen.getByRole('button', { name: '开始执行' }));
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(2));
    const [, runInit] = apiFetchMock.mock.calls[1] as [string, { body: string }];
    expect(JSON.parse(runInit.body).complaint_text).toBe('用户 13900139000 今天 10:05 核销失败且报错 500');
  });
});
