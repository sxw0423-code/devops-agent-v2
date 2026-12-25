import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { NodeIoOverlay, type NodeRunOverlay } from './NodeIoOverlay';

function Harness({ overlay }: { overlay: NodeRunOverlay }) {
  const [expanded, setExpanded] = useState(false);
  return <NodeIoOverlay nodeType="query" overlay={overlay} expanded={expanded} onToggle={() => setExpanded((v) => !v)} />;
}

describe('NodeIoOverlay', () => {
  it('toggles node inputs and outputs cleanly on click', () => {
    const ov: NodeRunOverlay = {
      status: 'completed',
      latency_ms: 42,
      hit_count: 2,
      branch_taken: 'hit',
      inputs: { datasource: 'es_prod', bound_vars: { 'vars.phone_sm3': 'abc123' }, query: "SELECT * FROM gw WHERE p='abc123'" },
      outputs: { count: 2, has_hits: true, trace_id: 'tr-001' },
    };
    render(<Harness overlay={ov} />);

    const toggleBtn = screen.getByRole('button', { name: /命中 2 条 · 展开输入\/输出/ });
    expect(screen.queryByText('输入 (Input)')).not.toBeInTheDocument();

    fireEvent.click(toggleBtn);
    expect(screen.getByText('输入 (Input)')).toBeInTheDocument();
    expect(screen.getByText('输出 (Output)')).toBeInTheDocument();
    expect(screen.getByText(/vars\.phone_sm3/)).toBeInTheDocument();
    expect(screen.getByText(/tr-001/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /命中 2 条 · 收起输入\/输出/ }));
    expect(screen.queryByText('输入 (Input)')).not.toBeInTheDocument();
  });

  it('displays error and captured inputs when a node fails', () => {
    const ov: NodeRunOverlay = {
      status: 'failed',
      latency_ms: 15,
      hit_count: 0,
      error: 'RuntimeError: ES SQL syntax error',
      inputs: { datasource: 'es_prod', query: 'SELECT BAD FROM logs' },
      outputs: {},
    };
    render(<Harness overlay={ov} />);

    fireEvent.click(screen.getByRole('button', { name: /执行失败 · 展开输入\/错误/ }));
    expect(screen.getByText('RuntimeError: ES SQL syntax error')).toBeInTheDocument();
    expect(screen.getByText(/SELECT BAD FROM logs/)).toBeInTheDocument();
    expect(screen.getByText('（执行失败，无输出）')).toBeInTheDocument();
  });
});
