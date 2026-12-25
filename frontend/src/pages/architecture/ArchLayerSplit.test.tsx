import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { ArchGraphNode } from '@/api/types';
import { ArchInspectorDrawer } from './ArchInspectorDrawer';

const layer: ArchGraphNode = { id: 'layer', type: 'middleware_layer', position: { x: 0, y: 0 }, data: {} };
const other = { ...layer, id: 'other' };
const children: ArchGraphNode[] = [
  { ...layer, parentId: layer.id, id: 'mw-a', type: 'middleware', data: { middleware_id: 'redis-id', resolved: { middleware: { name: 'Redis' } } } },
  { ...layer, parentId: layer.id, id: 'mw-b', type: 'middleware', data: { label: 'Kafka' } },
  { ...layer, parentId: layer.id, id: 'stg', type: 'storage', data: { label: '共享存储' } },
];

function props() {
  return {
    selectedNode: layer, selectedEdge: null, canEdit: true, availableHosts: [],
    canvasNodes: [layer, ...children, other, ...children.map(n => ({ ...n, parentId: other.id, id: 'other-' + n.id }))],
    onSplitLayer: vi.fn(), onAssignNodeToLayer: vi.fn(), onUpdateNodeData: vi.fn(), onBindHost: vi.fn(),
    onUnbindHost: vi.fn(), onDeleteNode: vi.fn(), onUpdateEdge: vi.fn(), onDeleteEdge: vi.fn(),
    onToggleMiddlewareMode: vi.fn(), onClose: vi.fn(),
  };
}

const split = () => fireEvent.click(screen.getByRole('button', { name: '拆分到新层' }));
const choose = (name: string) => fireEvent.click(screen.getByRole('checkbox', { name: `将${name}移入新层` }));
const create = () => screen.getByRole('button', { name: '创建新层' });

describe('middleware layer split', () => {
  it('moves a proper subset by canvas node ID, including storage, without detaching individual items', () => {
    const p = props();
    render(<ArchInspectorDrawer {...p} />);
    split();
    expect(screen.getAllByRole('checkbox')).toHaveLength(3);
    expect(screen.queryByText('全部移出')).not.toBeInTheDocument();
    expect(screen.getByText(/同时关联新旧两层，原有连线端点不变/)).toBeVisible();
    expect(create()).toBeDisabled();
    choose('共享存储');
    choose('Redis');
    choose('Kafka');
    expect(create()).toBeDisabled();
    fireEvent.click(create());
    expect(p.onSplitLayer).not.toHaveBeenCalled();
    choose('Kafka');
    fireEvent.click(create());
    expect(p.onSplitLayer).toHaveBeenCalledExactlyOnceWith('layer', ['mw-a', 'stg']);
    expect(p.onAssignNodeToLayer).not.toHaveBeenCalled();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  });

  it('does not offer splitting on read-only, unsupported, external or single-component layers', () => {
    const p = props();
    const { rerender } = render(<ArchInspectorDrawer {...p} canEdit={false} />);
    expect(screen.queryByText('拆分到新层')).not.toBeInTheDocument();
    rerender(<ArchInspectorDrawer {...p} onSplitLayer={undefined} />);
    expect(screen.queryByText('拆分到新层')).not.toBeInTheDocument();
    rerender(<ArchInspectorDrawer {...p} selectedNode={{ ...layer, type: 'external_layer' }} />);
    expect(screen.queryByText('拆分到新层')).not.toBeInTheDocument();
    rerender(<ArchInspectorDrawer {...p} canvasNodes={[layer, children[0]]} />);
    expect(screen.queryByText('拆分到新层')).not.toBeInTheDocument();
  });

  it('clears pending checks when cancelled, closed or switched to another layer', () => {
    const p = props();
    const { rerender } = render(<ArchInspectorDrawer {...p} />);
    split();
    choose('Redis');
    fireEvent.click(screen.getByText('取消拆分'));
    split();
    expect(create()).toBeDisabled();
    choose('Kafka');
    rerender(<ArchInspectorDrawer {...p} selectedNode={other} />);
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    split();
    choose('Redis');
    rerender(<ArchInspectorDrawer {...p} selectedNode={null} />);
    rerender(<ArchInspectorDrawer {...p} selectedNode={other} />);
    split();
    expect(create()).toBeDisabled();
    expect(p.onSplitLayer).not.toHaveBeenCalled();
  });

  it('filters out a component moved by another editor before confirmation', () => {
    const p = props();
    const { rerender } = render(<ArchInspectorDrawer {...p} />);
    split();
    choose('Redis');
    rerender(<ArchInspectorDrawer {...p} canvasNodes={[layer, ...children.slice(1)]} />);
    expect(create()).toBeDisabled();
    choose('Kafka');
    fireEvent.click(create());
    expect(p.onSplitLayer).toHaveBeenCalledExactlyOnceWith('layer', ['mw-b']);
  });
});
