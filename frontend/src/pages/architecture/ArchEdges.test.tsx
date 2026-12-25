import type { ReactNode } from 'react';
import { Position, ReactFlowProvider } from '@xyflow/react';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { ArchFlowEdge } from './ArchEdges';
import { ARCH_BUNDLE_DOT_RADIUS, ARCH_EDGE_COLOR, buildArchSvgString } from './archMeta';

vi.mock('@xyflow/react', async importOriginal => ({
  ...await importOriginal<typeof import('@xyflow/react')>(),
  EdgeLabelRenderer: ({ children }: { children: ReactNode }) => <foreignObject>{children}</foreignObject>,
}));

it('offers one expansion button per trunk without selecting its edge or changing the graph', () => {
  const selectEdge = vi.fn();
  const expand = vi.fn();
  const bundle = { x: 120, y: 100, ids: ['a', 'b'] };
  render(
    <ReactFlowProvider>
      <svg onClick={selectEdge}>
        {bundle.ids.map(id => (
          <ArchFlowEdge
            key={id} id={id} source="hub" target={id}
            sourcePosition={Position.Bottom} targetPosition={Position.Top}
            sourceX={120} sourceY={0} targetX={id === 'a' ? 0 : 240} targetY={200}
            data={{ _onExpandBundle: expand, _route: { path: 'M120 0V100', bundle } }}
          />
        ))}
      </svg>
    </ReactFlowProvider>,
  );
  const button = screen.getByRole('button', { name: '展开 2 条汇聚连线' });
  expect(button).toHaveStyle({ left: '120px', top: '100px' });
  expect(button).toHaveAttribute('title', '展开 2 条汇聚连线');
  expect(button.textContent).toBe('');
  const dot = button.querySelector('circle')!;
  expect(dot).toHaveAttribute('r', String(ARCH_BUNDLE_DOT_RADIUS));
  expect(dot).toHaveAttribute('fill', ARCH_EDGE_COLOR.internal.static);
  expect(dot).not.toHaveAttribute('stroke');
  fireEvent.click(dot);
  expect(expand).toHaveBeenCalledWith(['a', 'b']);
  expect(selectEdge).not.toHaveBeenCalled();
});

it('exports the same solid junction dot without a count or outline', () => {
  const nodes = ['hub', 'a', 'b'].map((id, i) => ({
    id, type: 'external' as const, position: { x: [120, 0, 240][i], y: i ? 240 : 0 }, data: { label: id },
  }));
  const edges = ['a', 'b'].map(id => ({ id, source: 'hub', target: id }));
  const svg = buildArchSvgString(nodes, edges, 'Trunk', 'orthogonal');
  const marker = new DOMParser().parseFromString(svg, 'image/svg+xml').querySelector('[data-arch-bundle]')!;
  expect(marker.querySelector('path, text')).toBeNull();
  const dot = marker.querySelector('circle')!;
  expect(dot.getAttribute('r')).toBe(String(ARCH_BUNDLE_DOT_RADIUS));
  expect(dot.getAttribute('fill')).toBe(ARCH_EDGE_COLOR.external.static);
  expect(dot.getAttribute('stroke')).toBeNull();
});
