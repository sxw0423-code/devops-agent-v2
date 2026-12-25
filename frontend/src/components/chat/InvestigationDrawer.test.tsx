import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { ChatMessageItem } from '@/api/types';
import { InvestigationCapsule } from '@/components/chat/InvestigationCapsule';
import { InvestigationDrawer } from '@/components/chat/InvestigationDrawer';
import { extractBusinessEvidence, upsertArtifactCard, upsertToolEvent } from '@/components/chat/investigationUtils';

const SAMPLE_MSG: ChatMessageItem = {
  id: 'm1',
  turn_id: 't1',
  role: 'assistant',
  content: '最终结论：外部接口超时',
  thoughts: '先调分诊工具',
  tool_events: [
    { call_id: 'c1', name: 'triage_complaint', ok: true, summary: '命中剧本', latency_ms: 16400, arguments: { complaint_text: 'test' } },
  ],
  cards: [
    {
      kind: 'timeline_evidence',
      title: 'ES 排查剧本执行 · 以旧换新客诉查询',
      payload: {
        playbook_id: 'gsp_qvo_elasticsearch',
        status: 'completed',
        total_ms: 16400,
        steps: [
          { node_id: 'n1', label: '客诉原文解析', type: 'intake', status: 'completed', latency_ms: 1, hit_count: 0, query: '', error: '' },
          { node_id: 'n2', label: '以旧换新查询分支一', type: 'query', status: 'completed', latency_ms: 2500, hit_count: 1, query: 'SELECT * FROM "ord_api_2026*" LIMIT 50', error: '' },
          { node_id: 'n3', label: '日志未命中', type: 'llm', status: 'skipped', latency_ms: 0, hit_count: 0, query: '', error: '' },
        ],
        vars: {
          raw_text: '噪声原文',
          'agent.hostname': 'fb-node-1',
          'host.ip': ['10.0.0.1'],
          tags: ['beats'],
          entities: { phone: '13800010003', catecode: 'A04' },
          logid: 'QVO_TIMEOUT_001',
          fail_logid: 'QVO_TIMEOUT_001',
        },
      },
    },
  ],
  status: 'completed',
  created_at: '2026-11-25T14:00:00Z',
};

describe('InvestigationCapsule & InvestigationDrawer', () => {
  it('filters Filebeat/system noise from business evidence', () => {
    const entries = extractBusinessEvidence(SAMPLE_MSG.cards[0].payload.vars as Record<string, unknown>);
    const keys = entries.map((e) => e.key);
    expect(keys).toContain('phone');
    expect(keys).toContain('catecode');
    expect(keys).toContain('logid');
    expect(keys).not.toContain('agent.hostname');
    expect(keys).not.toContain('host.ip');
    expect(keys).not.toContain('tags');
    expect(keys).not.toContain('raw_text');
  });

  it('renders single-line unified capsule without skipped nodes or raw SQL', () => {
    const onOpen = vi.fn();
    render(
      <InvestigationCapsule
        thoughts={SAMPLE_MSG.thoughts}
        tools={SAMPLE_MSG.tool_events}
        cards={SAMPLE_MSG.cards}
        onOpen={onOpen}
      />,
    );
    expect(screen.getByText(/已通过《以旧换新客诉查询》完成 2 步查证/)).toBeInTheDocument();
    expect(screen.getByText('16.4s')).toBeInTheDocument();
    expect(screen.queryByText('日志未命中')).not.toBeInTheDocument();
    expect(screen.queryByText(/SELECT \*/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button'));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('opens drawer with executed steps by default, toggleable SQL/skipped, and clean evidence tab', () => {
    const onClose = vi.fn();
    render(
      <MemoryRouter>
        <InvestigationDrawer message={SAMPLE_MSG} onClose={onClose} />
      </MemoryRouter>,
    );
    expect(screen.getByText('以旧换新查询分支一')).toBeInTheDocument();
    expect(screen.queryByText('日志未命中')).not.toBeInTheDocument();
    expect(screen.queryByText(/SELECT \*/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByText('查看 SQL'));
    expect(screen.getByText(/SELECT \* FROM "ord_api_2026\*"/)).toBeInTheDocument();

    fireEvent.click(screen.getByText(/显示跳过的 1 个分支/));
    expect(screen.getByText('日志未命中')).toBeInTheDocument();

    fireEvent.click(screen.getByText('查证证据'));
    expect(screen.getByText('13800010003')).toBeInTheDocument();
    expect(screen.getByText('请求日志 ID')).toBeInTheDocument();
    expect(screen.getByText('失败日志 ID')).toBeInTheDocument();
    expect(screen.getAllByText('QVO_TIMEOUT_001')).toHaveLength(2);
    expect(screen.queryByText('fb-node-1')).not.toBeInTheDocument();
  });

  it('folds host_ops_result command outputs into top capsule and reveals them inside drawer', () => {
    const hostMsg: ChatMessageItem = {
      id: 'm2',
      turn_id: 't2',
      role: 'assistant',
      content: '根分区 / 已使用 92%，主要由 /var/log/app.log 占用。',
      thoughts: '',
      tool_events: [
        { call_id: 'h1', name: 'run_readonly_host_action', ok: true, summary: '磁盘分区检查完成', latency_ms: 180, arguments: { action_id: 'df_local', targets: ['10.0.1.10'] } },
      ],
      cards: [
        {
          kind: 'host_ops_result',
          title: '磁盘分区检查（1/1 台成功）',
          payload: {
            action_id: 'df_local',
            action_name: '磁盘分区检查',
            duration_ms: 180,
            total_targets: 1,
            succeeded_targets: 1,
            failed_targets: 0,
            hosts: [
              { host: '10.0.1.10', ok: true, duration_ms: 120, summary: 'df ok', commands: ['df -hT'], sections: { DF: '/dev/vda1 92% /' } },
            ],
          },
        },
      ],
      status: 'completed',
      created_at: '2026-11-26T15:40:00Z',
    };

    const onOpen = vi.fn();
    render(
      <InvestigationCapsule
        thoughts={hostMsg.thoughts}
        tools={hostMsg.tool_events}
        cards={hostMsg.cards}
        onOpen={onOpen}
      />,
    );
    expect(screen.getByText(/已完成 1 项主机巡检（磁盘分区检查）/)).toBeInTheDocument();
    expect(screen.getByText('成功 1/1')).toBeInTheDocument();
    expect(screen.queryByText(/\/dev\/vda1/)).not.toBeInTheDocument();

    render(
      <MemoryRouter>
        <InvestigationDrawer message={hostMsg} onClose={vi.fn()} />
      </MemoryRouter>,
    );
    expect(screen.getByText('主机命令执行详情')).toBeInTheDocument();
    expect(screen.getByText(/\/dev\/vda1 92% \//)).toBeInTheDocument();
  });

  it('summarizes and switches across multiple timeline_evidence cards in one turn', () => {
    const multiMsg: ChatMessageItem = {
      ...SAMPLE_MSG,
      id: 'm3',
      cards: [
        {
          kind: 'timeline_evidence',
          title: 'ES 排查剧本执行 · 发票核验',
          payload: {
            playbook_id: 'pb_inv',
            status: 'completed',
            total_ms: 12000,
            steps: [
              { node_id: 'q1', label: '查第一笔发票', type: 'query', status: 'completed', latency_ms: 12000, hit_count: 1, query: '', error: '' },
            ],
            vars: { entities: { invoice: '2664000001' } },
          },
        },
        {
          kind: 'timeline_evidence',
          title: 'ES 排查剧本执行 · 发票核验',
          payload: {
            playbook_id: 'pb_inv',
            status: 'completed',
            total_ms: 15000,
            steps: [
              { node_id: 'q2', label: '查第二笔发票', type: 'query', status: 'completed', latency_ms: 15000, hit_count: 1, query: '', error: '' },
            ],
            vars: { entities: { invoice: '2664000002' } },
          },
        },
      ],
    };

    render(
      <InvestigationCapsule
        thoughts=""
        tools={multiMsg.tool_events}
        cards={multiMsg.cards}
        onOpen={vi.fn()}
      />,
    );
    expect(screen.getByText(/已完成 2 笔剧本查证（《发票核验》）/)).toBeInTheDocument();
    expect(screen.getByText('27.0s')).toBeInTheDocument();

    render(
      <MemoryRouter>
        <InvestigationDrawer message={multiMsg} onClose={vi.fn()} />
      </MemoryRouter>,
    );
    expect(screen.getByText('查第一笔发票')).toBeInTheDocument();
    fireEvent.click(screen.getByText('第 2 笔 · 2664000002'));
    expect(screen.getByText('查第二笔发票')).toBeInTheDocument();
  });

  it('upserts running timeline cards by run_id and running tool events by call_id', () => {
    const runningCard = {
      kind: 'timeline_evidence' as const,
      title: 'ES 排查剧本执行 · 测试剧本',
      payload: { run_id: 'call_1', playbook_id: 'pb1', status: 'running', steps: [{ node_id: 'n1', label: '步骤1', type: 'query', status: 'running' }] },
    };
    const finalCard = {
      ...runningCard,
      payload: { run_id: 'call_1', playbook_id: 'pb1', status: 'completed', steps: [{ node_id: 'n1', label: '步骤1', type: 'query', status: 'completed', hit_count: 2 }] },
    };
    const afterStart = upsertArtifactCard([], runningCard);
    expect(afterStart).toHaveLength(1);
    const afterDone = upsertArtifactCard(afterStart, finalCard);
    expect(afterDone).toHaveLength(1);
    expect(afterDone[0].payload.status).toBe('completed');

    const tStart = upsertToolEvent([], { call_id: 'c_live', name: 'triage_complaint', ok: true, status: 'running', summary: '正在执行…', latency_ms: 0, arguments: {} });
    expect(tStart).toHaveLength(1);
    const tDone = upsertToolEvent(tStart, { call_id: 'c_live', name: 'triage_complaint', ok: true, status: 'completed', summary: '完成', latency_ms: 350, arguments: {} });
    expect(tDone).toHaveLength(1);
    expect(tDone[0].status).toBe('completed');
    expect(tDone[0].latency_ms).toBe(350);
  });

  it('shows live running steps and preserves active tab across streaming re-renders', () => {
    const liveMsg: ChatMessageItem = {
      id: 'm_live',
      turn_id: 't_live',
      role: 'assistant',
      content: '',
      thoughts: '正在分析日志',
      tool_events: [
        { call_id: 'call_live', name: 'triage_complaint', ok: true, status: 'running', summary: '正在执行…', latency_ms: 0, arguments: { complaint_text: '超时' } },
      ],
      cards: [
        {
          kind: 'timeline_evidence',
          title: 'ES 排查剧本执行 · 以旧换新客诉查询',
          payload: {
            run_id: 'call_live',
            playbook_id: 'pb_live',
            status: 'running',
            total_ms: 1200,
            steps: [
              { node_id: 'n1', label: '客诉原文解析', type: 'intake', status: 'completed', latency_ms: 5, hit_count: 0, query: '', error: '' },
              { node_id: 'n2', label: '查询核心 ES 日志', type: 'query', status: 'running', latency_ms: 0, hit_count: 0, query: '', error: '' },
            ],
            vars: { phone: '13800010003' },
          },
        },
      ],
      status: 'streaming',
      created_at: '2026-12-09T10:00:00Z',
    };

    const { rerender } = render(
      <MemoryRouter>
        <InvestigationDrawer
          message={liveMsg}
          streaming
          planLabel="《以旧换新客诉查询》· 正在执行：查询核心 ES 日志"
          activeTool="triage_complaint"
          onClose={() => undefined}
        />
      </MemoryRouter>,
    );

    expect(screen.getByText('执行中')).toBeInTheDocument();
    expect(screen.queryByText('已完成')).not.toBeInTheDocument();
    expect(screen.getByText('查询核心 ES 日志')).toBeInTheDocument();
    expect(screen.getByText('执行中…')).toBeInTheDocument();

    // Switch to evidence tab and verify streaming re-render with a fresh onClose callback does NOT reset tab
    fireEvent.click(screen.getByText('查证证据'));
    expect(screen.getByText('13800010003')).toBeInTheDocument();

    const updatedLiveMsg: ChatMessageItem = {
      ...liveMsg,
      thoughts: '正在分析日志，已命中记录',
    };
    rerender(
      <MemoryRouter>
        <InvestigationDrawer
          message={updatedLiveMsg}
          streaming
          planLabel="《以旧换新客诉查询》· 正在执行：结论生成"
          activeTool="triage_complaint"
          onClose={() => undefined}
        />
      </MemoryRouter>,
    );
    expect(screen.getByText('13800010003')).toBeInTheDocument();
  });
});
