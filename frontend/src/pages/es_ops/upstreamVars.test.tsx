import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { Edge, Node } from '@xyflow/react';
import { collectUpstreamVariables } from './upstreamVars';
import { VarTextarea } from './VarTemplateField';

describe('DAG upstream variable resolver & {{ autocomplete', () => {
  const nodes: Node[] = [
    { id: 'n1', position: { x: 0, y: 0 }, data: { label: '客诉解析', nodeType: 'intake', config: { patterns: [{ key: 'order_no', regex: '(\\d+)' }] } } },
    { id: 'n2', position: { x: 100, y: 0 }, data: { label: '手机号加密', nodeType: 'transform', config: { assignments: { phone_sm3: '{{ inputs.phone | sm3 }}' } } } },
    { id: 'n3', position: { x: 200, y: 0 }, data: { label: '查网关日志', nodeType: 'query', config: { sql: 'SELECT trace_id, err_code AS code FROM gw' } } },
    { id: 'n4', position: { x: 300, y: 0 }, data: { label: '根因总结', nodeType: 'llm', config: {} } },
  ];
  const edges: Edge[] = [
    { id: 'e1', source: 'n1', target: 'n2' },
    { id: 'e2', source: 'n2', target: 'n3' },
    { id: 'e3', source: 'n3', target: 'n4' },
  ];

  it('collects only true upstream variables (intake + transform + SQL auto-inferred + count)', () => {
    const varsForQuery = collectUpstreamVariables('n3', nodes, edges);
    const exprsQ = varsForQuery.map((v) => v.expr);
    expect(exprsQ).toContain('vars.phone_sm3');
    expect(exprsQ).toContain('vars.order_no');
    expect(exprsQ).not.toContain('vars.trace_id'); // n3's own output is NOT upstream of n3

    const varsForLlm = collectUpstreamVariables('n4', nodes, edges);
    const exprsL = varsForLlm.map((v) => v.expr);
    expect(exprsL).toContain('vars.trace_id');
    expect(exprsL).toContain('vars.code');
    expect(exprsL).toContain('nodes.n3.count');
    expect(exprsL).toContain('vars.phone_sm3');
  });

  it('opens autocomplete listbox when typing {{ and inserts selected upstream variable', () => {
    const vars = collectUpstreamVariables('n4', nodes, edges);
    function Wrapper() {
      const [val, setVal] = useState('');
      return <VarTextarea value={val} onChange={setVal} variables={vars} />;
    }
    render(<Wrapper />);
    const ta = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(ta, { target: { value: '请分析 {{ tr', selectionStart: 9 } });
    ta.setSelectionRange(9, 9);
    fireEvent.keyUp(ta, { key: 'r' });

    expect(screen.getByRole('listbox', { name: '上游可用变量补全' })).toBeInTheDocument();
    const opt = screen.getByRole('option', { name: /vars\.trace_id/ });
    fireEvent.mouseDown(opt);
    expect(ta.value).toBe('请分析 {{ vars.trace_id }}');
  });
});
