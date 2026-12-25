import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Position, ReactFlowProvider } from '@xyflow/react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ArchGraphData, ArchGraphNode } from '@/api/types';
import { UnsavedGuardProvider } from '@/components/ui/form-kit';
import { ArchLayoutControls } from './ArchLayoutControls';
import { ArchFlowEdge } from './ArchEdges';
import { ArchInspectorDrawer } from './ArchInspectorDrawer';
import { DatacenterNode, ExternalLayerNode, ExternalNode, ExternalSourceNode, MiddlewareNode, ServiceNode } from './ArchNodes';
import { ArchitectureHomePage } from './ArchitectureHomePage';
import { ArchitectureStudioPage } from './ArchitectureStudioPage';
import { ARCH_EDGE_COLOR, applyEdgeMarkers, buildArchSvgString, resolveEdgeLinkScope } from './archMeta';
import { computeArchEdgePath, computePortOffsets } from './archRouting';

const apiFetchMock = vi.fn();
const apiFetchBlobMock = vi.fn();
const exportArchPngMock = vi.fn();
const downloadTextFileMock = vi.fn();
const renderArchPngDataUrlMock = vi.fn();

vi.mock('@/api/client', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
  apiFetchBlob: (...args: unknown[]) => apiFetchBlobMock(...args),
}));

vi.mock('./archMeta', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./archMeta')>();
  return {
    ...actual,
    exportArchPng: (...args: unknown[]) => exportArchPngMock(...args),
    downloadTextFile: (...args: unknown[]) => downloadTextFileMock(...args),
    renderArchPngDataUrl: (...args: unknown[]) => renderArchPngDataUrlMock(...args),
  };
});

vi.mock('@xyflow/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@xyflow/react')>();
  return {
    ...actual,
    EdgeLabelRenderer: ({ children }: any) => children,
    ReactFlow: ({ nodes = [], edges = [], onReconnect, onPaneClick, onNodeClick, onNodeMouseEnter, onNodeMouseLeave,
      onNodesChange, onNodeDragStart, onNodeDragStop }: any) => (
      <div data-testid="arch-canvas">
        <button data-testid="pane" onClick={onPaneClick} />
        {edges[0] && <button data-testid="reconnect" onClick={() => onReconnect(edges[0], {
          source: edges[0].source, target: 'c', sourceHandle: 'right', targetHandle: 'top',
        })} />}
        {edges.map((edge: any) => !edge.hidden && (
          <span key={edge.id} data-edge-id={edge.id} data-highlight={edge.data?._highlightState} />
        ))}
        {nodes.map((node: any) => (
          <div
            key={node.id}
            data-node-id={node.id}
            data-position={JSON.stringify(node.position)}
            onMouseDown={event => onNodeDragStart(event, node)}
            onMouseMove={event => {
              if (event.buttons !== 1) return;
              const position = { x: event.clientX, y: event.clientY };
              onNodesChange([{ type: 'position', id: node.id, position, dragging: true }]);
            }}
            onMouseUp={event => {
              const position = { x: event.clientX, y: event.clientY };
              onNodesChange([{ type: 'position', id: node.id, position, dragging: false }]);
              onNodeDragStop(event, { ...node, position });
            }}
            onClick={event => onNodeClick?.(event, node)}
            onMouseEnter={event => onNodeMouseEnter?.(event, node)}
            onMouseLeave={event => onNodeMouseLeave?.(event, node)}
            onDoubleClick={() => onNodesChange?.([{ type: 'dimensions', id: node.id, dimensions: { width: 200, height: 64 }, setAttributes: true }])}
            data-node-type={node.type}
            data-direction={node.data?.direction}
            data-peer-ips={JSON.stringify(node.data?.peer_ips || [])}
            data-peer-ports={JSON.stringify(node.data?.peer_ports || [])}
          >
            {node.data?.label}
            {node.data?._onToggleLayer && node.data._childCount > 0 && (
              <button data-testid={`toggle-layer-${node.id}`} aria-expanded={!node.data._collapsed}
                onClick={event => { event.stopPropagation(); node.data._onToggleLayer(node.id); }} />
            )}
          </div>
        ))}
      </div>
    ),
  };
});

const mockAuthState = {
  isAdmin: false,
  permissions: ['arch:read', 'arch:edit'] as string[],
};

vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({
    user: {
      id: 'u1',
      username: 'alice',
      display_name: 'Alice',
      role: mockAuthState.isAdmin ? 'admin' : 'operator',
      permissions: mockAuthState.permissions,
      is_admin: mockAuthState.isAdmin,
    },
    loading: false,
    isAdmin: mockAuthState.isAdmin,
    hasPerm: (p: string) => mockAuthState.isAdmin || mockAuthState.permissions.includes(p),
    canAccessDomain: () => true,
  }),
}));

describe('ArchitectureHomePage & archMeta', () => {
  beforeEach(() => {
    mockAuthState.isAdmin = false;
    mockAuthState.permissions = ['arch:read', 'arch:edit'];
    apiFetchMock.mockReset();
    apiFetchBlobMock.mockReset();
    exportArchPngMock.mockReset();
    downloadTextFileMock.mockReset();
    renderArchPngDataUrlMock.mockReset();
    renderArchPngDataUrlMock.mockResolvedValue('');
  });

  it('exports valid SVG with vector node icons and applies edge markers', () => {
    const nodes: ArchGraphNode[] = [
      { id: 'ext', type: 'external', position: { x: 420, y: 40 }, data: { label: '主渠道App', resolved: { external: { peer_system_name: '主渠道App', peer_ips: ['198.51.100.9'] } } } },
      { id: 'dom', type: 'domain', position: { x: 420, y: 210 }, data: { label: 'app.local', domain: 'app.local' } },
      { id: 'lb', type: 'load_balancer', position: { x: 420, y: 380 }, data: { label: 'F5-VIP', vip: '10.1.1.10' } },
      { id: 'svc', type: 'service', position: { x: 280, y: 550 }, data: { label: '订单服务', bound_host_ids: ['h1'] } },
      { id: 'hc', type: 'host_container', position: { x: 560, y: 550 }, data: { label: 'vm-host', services: [{ id: 's1', name: 'auth-svc' }], resolved: { host: { host_name: 'vm-host', service_ip: '10.88.1.99' } } } },
      { id: 'mw', type: 'middleware', position: { x: 280, y: 720 }, data: { label: 'db01', resolved: { middleware: { name: 'db01', mw_type: 'redis', category: 'cache', display_name: '主缓存', endpoints: ['10.2.2.2:6379'] } } } },
      { id: 'stg', type: 'storage', position: { x: 560, y: 720 }, data: { label: 'NFS-01', resolved: { storage: { nfs_size: '2TB', nfs_direct_name: '/data/nfs' } } } },
    ];

    const svg = buildArchSvgString(nodes, [{ id: 'e1', source: 'dom', target: 'svc', label: 'HTTPS', data: { direction: 'bidirectional' } }], '测试拓扑');
    expect(svg).toContain('<svg');
    expect(svg).toContain('订单服务');
    expect(svg).toContain('marker-start="url(#arrow)"');
    expect(svg).toContain('>HTTPS</text>');
    expect(svg).toContain('stroke="#dde5ef"');
    for (const iconType of ['domain', 'load_balancer', 'service', 'host_container', 'middleware', 'storage', 'external']) {
      expect(svg).toContain(`data-icon="${iconType}"`);
    }
    expect(svg).toContain('#C8740A');
    expect(svg).not.toContain('预留');
    expect(svg).not.toContain('198.51.100.9');
    expect(svg).not.toContain('10.88.1.99');

    const oneway = applyEdgeMarkers({ id: 'e1', source: 'dom', target: 'svc', data: { direction: 'oneway' } });
    expect(oneway.markerEnd).toBeDefined();
    expect(oneway.markerStart).toBeUndefined();

    const bidi = applyEdgeMarkers({ id: 'e2', source: 'dom', target: 'svc', data: { direction: 'bidirectional' } });
    expect(bidi.markerStart).toBeDefined();
    expect(bidi.markerEnd).toBeDefined();
  });

  it('supports searchable multi-select batch VM binding in ArchInspectorDrawer', () => {
    const onBindHosts = vi.fn();
    const availList = [
      { id: 'h1', ciid: 'C1', host_name: 'order-vm-01', manage_ip: '10.99.0.1', service_ip: '10.88.1.1', setmeal: '8C16G', allocation_mode: 'exclusive' as const, status: 'active' as const },
      { id: 'h2', ciid: 'C2', host_name: 'order-vm-02', manage_ip: '10.99.0.2', service_ip: '10.88.1.2', setmeal: '8C16G', allocation_mode: 'exclusive' as const, status: 'active' as const },
      { id: 'h3', ciid: 'C3', host_name: 'pay-vm-01', manage_ip: '10.99.0.3', service_ip: '10.88.1.3', setmeal: '8C16G', allocation_mode: 'exclusive' as const, status: 'active' as const },
    ];
    const sharedHost = { id: 'h4', ciid: 'C4', host_name: 'gw-shared-01', manage_ip: '10.99.0.4', service_ip: '10.88.1.4', setmeal: '8C16G', allocation_mode: 'exclusive' as const, status: 'active' as const };
    render(
      <ArchInspectorDrawer
        selectedNode={{ id: 'svc-1', type: 'service', position: { x: 0, y: 0 }, data: { label: '订单服务', bound_host_ids: [], resolved: { hosts: [] } } }}
        selectedEdge={null}
        canEdit
        availableHosts={availList}
        allHosts={[...availList, sharedHost]}
        hostUsageMap={{ h4: ['网关服务'] }}
        onUpdateNodeData={vi.fn()}
        onBindHost={vi.fn()}
        onBindHosts={onBindHosts}
        onUnbindHost={vi.fn()}
        onDeleteNode={vi.fn()}
        onUpdateEdge={vi.fn()}
        onDeleteEdge={vi.fn()}
        onToggleMiddlewareMode={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(screen.queryByRole('button', { name: /批量绑定/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '可分配 (3)' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '全部 (4)' })).toBeInTheDocument();
    expect(screen.queryByText('gw-shared-01')).not.toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText('筛选主机名 / IP / 子系统…'), { target: { value: 'order' } });
    fireEvent.click(screen.getByText('order-vm-01'));
    expect(onBindHosts).toHaveBeenCalledWith('svc-1', ['h1']);
    fireEvent.click(screen.getByText('全选当前 (2)'));
    expect(onBindHosts).toHaveBeenCalledWith('svc-1', ['h1', 'h2']);

    // Switch to 全部 -> shared host appears with 已用 badge and can be bound to multiple services
    fireEvent.change(screen.getByPlaceholderText('筛选主机名 / IP / 子系统…'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: '全部 (4)' }));
    expect(screen.getByText('gw-shared-01')).toBeInTheDocument();
    expect(screen.getByText('已用')).toBeInTheDocument();
    fireEvent.click(screen.getByText('gw-shared-01'));
    expect(onBindHosts).toHaveBeenCalledWith('svc-1', ['h4']);
  });

  it('shows grouped host spec*count summary and opens compact Liquid Glass portal popover only on compact header hover', async () => {
    const mkHost = (idx: number, setmeal = '4C16G20G') => ({
      id: `h${idx}`, host_name: `order-vm-0${idx}`, service_ip: `10.88.1.${idx}`, setmeal, status: 'active',
    });
    const shortProps: any = {
      id: 'svc-1',
      selected: false,
      data: { label: '订单服务', description: '负责订单中心核心出票与核销', resolved: { hosts: [mkHost(1), mkHost(2)], has_missing: false } },
    };
    const { container, rerender } = render(
      <ReactFlowProvider>
        <ServiceNode {...shortProps} />
      </ReactFlowProvider>,
    );
    expect(screen.getByText('4C16G*2')).toBeInTheDocument();
    expect(screen.queryByText('已绑定 2 台虚机')).not.toBeInTheDocument();
    expect(screen.queryByText('悬停看 IP')).not.toBeInTheDocument();
    expect(screen.queryByText('10.88.1.1')).not.toBeInTheDocument();

    // Hovering outer card / handle area does NOT open the IP popover
    fireEvent.mouseEnter(container.querySelector('.relative')!);
    expect(screen.queryByText('10.88.1.1')).not.toBeInTheDocument();

    // Hovering compact header trigger opens an interactive document.body portal popover
    fireEvent.mouseEnter(container.querySelector('[data-arch-hover-trigger="true"]')!);
    expect(screen.getByText('10.88.1.1')).toBeInTheDocument();
    const shortGrid = screen.getByText('10.88.1.1').closest('.grid');
    expect(shortGrid?.className).toContain('grid-cols-1');
    const portalWrap = shortGrid?.closest('[data-arch-hover-popover="true"]');
    expect(portalWrap).toBeInTheDocument();
    expect(portalWrap?.parentElement).toBe(document.body);

    // Moving pointer from header trigger into popover keeps it open for scrolling
    fireEvent.mouseLeave(container.querySelector('[data-arch-hover-trigger="true"]')!);
    fireEvent.mouseEnter(portalWrap!);
    await new Promise((r) => setTimeout(r, 220));
    expect(screen.getByText('10.88.1.1')).toBeInTheDocument();

    const mixedHosts = [mkHost(1), mkHost(2), mkHost(3), mkHost(4, '8C32G20G'), mkHost(5, '8C32G20G')];
    const longProps: any = {
      id: 'svc-1',
      selected: false,
      data: { label: '订单服务', resolved: { hosts: mixedHosts, has_missing: false } },
    };
    rerender(
      <ReactFlowProvider>
        <ServiceNode {...longProps} />
      </ReactFlowProvider>,
    );
    expect(screen.getByText('4C16G*3 + 8C32G*2')).toBeInTheDocument();
    expect(screen.getByText('10.88.1.5').closest('.grid')?.className).toContain('grid-cols-2');

    // Leaving popover closes it after grace delay
    fireEvent.mouseLeave(screen.getByText('10.88.1.5').closest('[data-arch-hover-popover="true"]')!);
    await waitFor(() => expect(screen.queryByText('10.88.1.5')).not.toBeInTheDocument());
  });

  it('shows only peer_system_name on ExternalNode and switches Liquid Glass popover to 2 columns only when > 6 IPs', () => {
    const mkExtProps = (ips: string[]): any => ({
      id: 'ext-1',
      selected: false,
      data: {
        label: '主渠道App网关',
        resolved: {
          external: {
            id: 'aext_1',
            owner_system_id: 'asys_1',
            peer_system_name: '主渠道App网关',
            direction: 'downstream',
            peer_ips: ips,
            peer_ports: ['6289'],
            allocation_mode: 'exclusive',
            status: 'active',
          },
          has_missing: false,
        },
      },
    });
    const { container, rerender } = render(
      <ReactFlowProvider>
        <ExternalNode {...mkExtProps(['10.200.1.1', '10.200.1.2'])} />
      </ReactFlowProvider>,
    );
    expect(screen.getByText('主渠道App网关')).toBeInTheDocument();
    expect(screen.queryByText(/10\.200\.1\.1/)).not.toBeInTheDocument();

    fireEvent.mouseEnter(container.querySelector('[data-arch-hover-trigger="true"]')!);
    expect(screen.queryByText(/端口:/)).not.toBeInTheDocument();
    const shortGrid = screen.getByText('10.200.1.1:6289').closest('.grid');
    expect(shortGrid?.className).toContain('grid-cols-1');
    expect(shortGrid?.closest('.arch-liquid-glass')).toBeInTheDocument();

    rerender(
      <ReactFlowProvider>
        <ExternalNode {...mkExtProps(['10.200.1.1', '10.200.1.2', '10.200.1.3', '10.200.1.4', '10.200.1.5', '10.200.1.6', '10.200.1.7'])} />
      </ReactFlowProvider>,
    );
    expect(screen.getByText('10.200.1.7:6289').closest('.grid')?.className).toContain('grid-cols-2');
  });

  it('shows custom ExternalNode peer addresses from local node data on hover', () => {
    const { container } = render(
      <ReactFlowProvider>
        <ExternalNode
          {...({
            id: 'ext-custom',
            selected: false,
            data: { label: '人行清算前置', peer_ips: ['10.10.1.1', '10.10.1.2'], peer_ports: ['8443'] },
          } as any)}
        />
      </ReactFlowProvider>,
    );

    expect(screen.getByText('外部系统')).toBeInTheDocument();
    expect(screen.getByText('人行清算前置')).toBeInTheDocument();
    fireEvent.mouseEnter(container.querySelector('[data-arch-hover-trigger="true"]')!);
    expect(screen.getByText('10.10.1.1:8443')).toBeInTheDocument();
    expect(screen.getByText('10.10.1.2:8443')).toBeInTheDocument();
  });

  it('edits and cleans custom external peer fields while keeping imported external details read-only', () => {
    const onUpdateNodeData = vi.fn();
    const commonProps: any = {
      selectedEdge: null,
      canEdit: true,
      availableHosts: [],
      onUpdateNodeData,
      onBindHost: vi.fn(),
      onUnbindHost: vi.fn(),
      onDeleteNode: vi.fn(),
      onUpdateEdge: vi.fn(),
      onDeleteEdge: vi.fn(),
      onToggleMiddlewareMode: vi.fn(),
      onClose: vi.fn(),
    };
    const customNode: ArchGraphNode = {
      id: 'ext-custom',
      type: 'external',
      position: { x: 0, y: 0 },
      data: {
        label: '人行清算前置',
        direction: 'downstream',
        peer_ips: ['10.10.1.1', '10.10.1.2'],
        peer_ports: ['8443'],
        description: '',
      },
    };
    const { rerender } = render(<ArchInspectorDrawer {...commonProps} selectedNode={customNode} />);

    const ipsInput = screen.getByPlaceholderText('每行或逗号分隔，如 10.200.1.10 或 10.200.1.10:8443');
    const portsInput = screen.getByPlaceholderText('可选，多个用逗号分隔，如 443, 8443');
    const descriptionInput = screen.getByPlaceholderText('例如：第三方支付渠道前置或合作方接口');
    expect(ipsInput).toHaveValue('10.10.1.1\n10.10.1.2');
    expect(portsInput).toHaveValue('8443');
    expect(screen.getByText('对端地址（2）：')).toBeInTheDocument();
    expect(screen.getByText('10.10.1.1:8443')).toBeInTheDocument();
    expect(screen.getByText('10.10.1.2:8443')).toBeInTheDocument();

    const ipsText = '10.10.1.1, 10.10.1.2\n10.10.1.1；10.10.1.3,';
    fireEvent.change(ipsInput, { target: { value: ipsText } });
    expect(ipsInput).toHaveValue(ipsText);
    expect(onUpdateNodeData).toHaveBeenCalledWith('ext-custom', { peer_ips: ['10.10.1.1', '10.10.1.2', '10.10.1.3'] });

    fireEvent.change(portsInput, { target: { value: '443, 8443/443；9443' } });
    expect(onUpdateNodeData).toHaveBeenCalledWith('ext-custom', { peer_ports: ['443', '8443', '9443'] });
    fireEvent.change(descriptionInput, { target: { value: '合作方清算接口' } });
    expect(onUpdateNodeData).toHaveBeenCalledWith('ext-custom', { description: '合作方清算接口' });

    rerender(
      <ArchInspectorDrawer
        {...commonProps}
        selectedNode={{
          id: 'ext-imported',
          type: 'external',
          position: { x: 0, y: 0 },
          data: {
            label: '主渠道App导入节点',
            external_id: 'aext_1',
            resolved: {
              external: {
                id: 'aext_1',
                peer_system_name: '主渠道App网关',
                direction: 'downstream',
                peer_ips: ['198.51.100.9'],
                peer_ports: ['443'],
              },
            },
          },
        }}
      />,
    );
    expect(screen.getByText('对端系统：')).toBeInTheDocument();
    expect(screen.getByText('主渠道App网关')).toBeInTheDocument();
    expect(screen.getByText('198.51.100.9:443')).toBeInTheDocument();
    expect(screen.queryByText('对端 IP / 地址')).not.toBeInTheDocument();
    expect(screen.queryByText('对端端口')).not.toBeInTheDocument();
    expect(screen.queryByText('备注说明')).not.toBeInTheDocument();
  });

  it('renders 4-direction handles on nodes and routes side handles cleanly in edges and SVG export', () => {
    const { container } = render(
      <ReactFlowProvider>
        <ServiceNode {...({ id: 'svc-1', selected: false, data: { label: '订单服务', resolved: { hosts: [] } } } as any)} />
      </ReactFlowProvider>,
    );
    for (const side of ['top', 'right', 'bottom', 'left']) {
      expect(container.querySelector(`[data-handleid="${side}"]`)).toBeInTheDocument();
    }

    const legacy = applyEdgeMarkers({ id: 'e1', source: 'a', target: 'b', data: { protocol: 'TCP', direction: 'oneway' } });
    expect(legacy.sourceHandle).toBe('bottom');
    expect(legacy.targetHandle).toBe('top');

    const sideEdge = applyEdgeMarkers({
      id: 'e2', source: 'a', target: 'b', sourceHandle: 'right', targetHandle: 'left',
      data: { protocol: 'HTTP', direction: 'oneway' },
    });
    expect(sideEdge.sourceHandle).toBe('right');
    expect(sideEdge.targetHandle).toBe('left');

    const svg = buildArchSvgString(
      [
        { id: 'a', type: 'service', position: { x: 0, y: 0 }, data: { label: '左节点' } },
        { id: 'b', type: 'external', position: { x: 400, y: 0 }, data: { label: '右节点' } },
      ],
      [sideEdge],
      '侧边连线验证',
    );
    // The canvas path is translated once for the SVG margins.
    expect(svg).toContain('transform="translate(60,88)"><g>');
    expect(svg).toContain('M176,39 C');
    expect(svg).toContain(' 400,39"');
  });

  it('renders edge labels and sequential comet flow phases', () => {
    const mkEdgeProps = (data: Record<string, any>, label?: string): any => ({
      id: 'e-seq',
      source: 'n1',
      target: 'n2',
      sourceX: 10,
      sourceY: 20,
      targetX: 220,
      targetY: 20,
      sourcePosition: 'right',
      targetPosition: 'left',
      label,
      data,
    });
    const { container, rerender } = render(
      <ReactFlowProvider>
        <svg>
          <ArchFlowEdge {...mkEdgeProps({ order: 1, protocol: 'HTTPS', port: '443', _flowPhase: 'active', _flowCycle: 1 }, 'HTTPS')} />
        </svg>
      </ReactFlowProvider>,
    );
    expect(container.querySelector('[data-arch-flow-beam="forward"]')).toBeInTheDocument();
    expect(container.querySelector('.arch-edge-flow')).toBeInTheDocument();
    expect(screen.queryByText('1')).not.toBeInTheDocument();
    expect(screen.getByText('HTTPS').closest('[data-arch-edge-label]')).toBeInTheDocument();

    rerender(
      <ReactFlowProvider>
        <svg>
          <ArchFlowEdge {...mkEdgeProps({ order: 2, _flowPhase: 'waiting', _flowCycle: 1 })} />
        </svg>
      </ReactFlowProvider>,
    );
    expect(container.querySelector('[data-arch-flow-beam="forward"]')).not.toBeInTheDocument();
    expect(container.querySelector('.arch-edge-flow-waiting')).toBeInTheDocument();
    expect(screen.queryByText('2')).not.toBeInTheDocument();

    // When flow toggle is in static mode (_flowPhase omitted), ordered edges stay static with no comet beam or dash animation
    rerender(
      <ReactFlowProvider>
        <svg>
          <ArchFlowEdge {...mkEdgeProps({ order: 1 })} />
        </svg>
      </ReactFlowProvider>,
    );
    expect(container.querySelector('[data-arch-flow-beam="forward"]')).not.toBeInTheDocument();
    expect(container.querySelector('.arch-edge-flow')).not.toBeInTheDocument();
    expect(container.querySelector('.arch-edge-flow-waiting')).not.toBeInTheDocument();
  });

  it('edits edge order and middleware_layer children in ArchInspectorDrawer', () => {
    const onUpdateEdge = vi.fn();
    const onAssignNodeToLayer = vi.fn();
    const edge = applyEdgeMarkers({ id: 'e-ord', source: 'svc-1', target: 'layer-1', data: { protocol: 'TCP', direction: 'oneway', order: 2 } });
    const canvasNodes: ArchGraphNode[] = [
      { id: 'layer-1', type: 'middleware_layer', position: { x: 100, y: 200 }, data: { label: '缓存消息层' } },
      { id: 'mw-in', type: 'middleware', parentId: 'layer-1', position: { x: 20, y: 40 }, data: { label: 'Redis-01' } },
      { id: 'mw-out', type: 'middleware', position: { x: 500, y: 200 }, data: { label: 'Kafka-01' } },
    ];
    const commonProps: any = {
      canEdit: true,
      availableHosts: [],
      allHosts: [],
      hostUsageMap: {},
      canvasNodes,
      onUpdateNodeData: vi.fn(),
      onBindHost: vi.fn(),
      onBindHosts: vi.fn(),
      onUnbindHost: vi.fn(),
      onAssignNodeToLayer,
      onDeleteNode: vi.fn(),
      onUpdateEdge,
      onDeleteEdge: vi.fn(),
      onToggleMiddlewareMode: vi.fn(),
      onClose: vi.fn(),
    };

    const { rerender } = render(<ArchInspectorDrawer {...commonProps} selectedNode={null} selectedEdge={edge} />);
    const orderInput = screen.getByPlaceholderText('例如 1 / 2（可同号并行）') as HTMLInputElement;
    expect(orderInput.value).toBe('2');
    fireEvent.change(orderInput, { target: { value: '3' } });
    expect(onUpdateEdge).toHaveBeenCalledWith('e-ord', { data: expect.objectContaining({ order: 3 }) });
    fireEvent.click(screen.getByRole('button', { name: '清除' }));
    expect(onUpdateEdge).toHaveBeenCalledWith('e-ord', { data: expect.objectContaining({ order: null }) });

    rerender(<ArchInspectorDrawer {...commonProps} selectedNode={canvasNodes[0]} selectedEdge={null} />);
    expect(screen.getByText('层内组件')).toBeInTheDocument();
    expect(screen.getByText('1 个')).toBeInTheDocument();
    fireEvent.click(screen.getByTitle('移出中间件层'));
    expect(onAssignNodeToLayer).toHaveBeenCalledWith('mw-in', null);
    fireEvent.click(screen.getByText(/Kafka-01/));
    expect(onAssignNodeToLayer).toHaveBeenCalledWith('mw-out', 'layer-1');
  });

  it('uses resized middleware_layer dimensions (width/height and measured) over stale initial style in SVG export', () => {
    const svgByWidth = buildArchSvgString(
      [
        {
          id: 'layer-1',
          type: 'middleware_layer',
          position: { x: 100, y: 100 },
          style: { width: 400, height: 200 },
          width: 720,
          height: 360,
          data: { label: '中间件层' },
        },
        { id: 'mw-1', type: 'middleware', parentId: 'layer-1', position: { x: 16, y: 46 }, data: { label: 'Redis' } },
        { id: 'mw-2', type: 'middleware', parentId: 'layer-1', position: { x: 220, y: 46 }, data: { label: 'Kafka' } },
        { id: 'mw-3', type: 'middleware', parentId: 'layer-1', position: { x: 440, y: 180 }, data: { label: 'MySQL' } },
      ],
      [],
      '调整大小导出验证',
    );
    expect(svgByWidth).toContain('width="720" height="360" rx="16"');
    expect(svgByWidth).toContain('x="706" y="22" text-anchor="end" font-size="10" font-weight="600" fill="#007b84">3 节点</text>');
    expect(svgByWidth).not.toContain('width="400" height="200"');

    const svgByMeasured = buildArchSvgString(
      [
        {
          id: 'layer-2',
          type: 'middleware_layer',
          position: { x: 0, y: 0 },
          style: { width: 400, height: 200 },
          measured: { width: 640, height: 310 },
          data: { label: '存储层' },
        },
      ],
      [],
      'Measured 尺寸回退验证',
    );
    expect(svgByMeasured).toContain('width="640" height="310" rx="16"');
  });

  it('supports edge strokeWidth, lineStyle, opacity, and distinct colors for internal vs external links', () => {
    const nodeTypes = new Map<string, any>([
      ['svc-1', 'service'],
      ['mw-1', 'middleware'],
      ['ext-1', 'external'],
    ]);
    const internalEdge = applyEdgeMarkers(
      { id: 'e-int', source: 'svc-1', target: 'mw-1', data: { strokeWidth: 3.5, lineStyle: 'dashed', opacity: 0.65 } },
      { linkScope: resolveEdgeLinkScope({ source: 'svc-1', target: 'mw-1' }, nodeTypes) },
    );
    const externalEdge = applyEdgeMarkers(
      { id: 'e-ext', source: 'svc-1', target: 'ext-1', data: { strokeWidth: 4, lineStyle: 'dotted', opacity: 0.8 } },
      { linkScope: resolveEdgeLinkScope({ source: 'svc-1', target: 'ext-1' }, nodeTypes) },
    );

    expect(ARCH_EDGE_COLOR.internal.static).toBe('#d97706');
    expect(ARCH_EDGE_COLOR.external.static).toBe('#00447c');

    expect(internalEdge.style.stroke).toBe(ARCH_EDGE_COLOR.internal.static);
    expect(internalEdge.style.strokeWidth).toBe(3.5);
    expect(internalEdge.style.strokeDasharray).toBe('7 5');
    expect(internalEdge.style.opacity).toBe(0.65);

    expect(externalEdge.style.stroke).toBe(ARCH_EDGE_COLOR.external.static);
    expect(externalEdge.style.strokeWidth).toBe(4);
    expect(externalEdge.style.strokeDasharray).toBe('2 4');
    expect(externalEdge.style.opacity).toBe(0.8);

    // Ordered edge without _flowPhase stays on static color and width
    const orderedStaticEdge = applyEdgeMarkers(
      { id: 'e-ord-static', source: 'svc-1', target: 'mw-1', data: { order: 1 } },
      { linkScope: 'internal' },
    );
    expect(orderedStaticEdge.style.stroke).toBe(ARCH_EDGE_COLOR.internal.static);
    expect(orderedStaticEdge.style.strokeWidth).toBe(1.8);

    const svg = buildArchSvgString(
      [
        { id: 'svc-1', type: 'service', position: { x: 0, y: 0 }, data: { label: '订单服务' } },
        { id: 'mw-1', type: 'middleware', position: { x: 260, y: 0 }, data: { label: 'Redis' } },
        { id: 'ext-1', type: 'external', position: { x: 520, y: 0 }, data: { label: '平台网关' } },
      ],
      [internalEdge, externalEdge],
      '连线样式与内外色区分',
    );
    expect(svg).toContain('stroke="#d97706" stroke-width="3.5" stroke-dasharray="7 5"');
    expect(svg).toContain('stroke="#00447c" stroke-width="4" stroke-dasharray="2 4"');
    expect(svg).toContain('id="arrow"');
    expect(svg).toContain('fill="#d97706"');
    expect(svg).toContain('id="arrow-external"');
    expect(svg).toContain('fill="#00447c"');
    expect(svg).toContain('marker-end="url(#arrow-external)"');
    expect(svg).toContain('opacity="0.65"');

    const onUpdateEdge = vi.fn();
    render(
      <ArchInspectorDrawer
        selectedNode={null}
        selectedEdge={externalEdge}
        canEdit
        availableHosts={[]}
        canvasNodes={[
          { id: 'svc-1', type: 'service', position: { x: 0, y: 0 }, data: { label: '订单服务' } },
          { id: 'ext-1', type: 'external', position: { x: 300, y: 0 }, data: { label: '平台网关' } },
        ]}
        onUpdateNodeData={vi.fn()}
        onBindHost={vi.fn()}
        onUnbindHost={vi.fn()}
        onDeleteNode={vi.fn()}
        onUpdateEdge={onUpdateEdge}
        onDeleteEdge={vi.fn()}
        onToggleMiddlewareMode={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByText('外部跨界连接')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '虚线' }));
    expect(onUpdateEdge).toHaveBeenCalledWith('e-ext', { data: expect.objectContaining({ lineStyle: 'dashed' }) });
    fireEvent.change(screen.getByLabelText('线条粗细'), { target: { value: '5' } });
    expect(onUpdateEdge).toHaveBeenCalledWith('e-ext', { data: expect.objectContaining({ strokeWidth: 5 }) });
    fireEvent.change(screen.getByLabelText('连线透明度'), { target: { value: '50' } });
    expect(onUpdateEdge).toHaveBeenCalledWith('e-ext', { data: expect.objectContaining({ opacity: 0.5 }) });
    fireEvent.click(screen.getByRole('button', { name: '双向（源 ⇄ 目标）' }));
    expect(onUpdateEdge).toHaveBeenCalledWith('e-ext', { data: expect.objectContaining({ direction: 'bidirectional' }) });
  });

  it('links on-canvas externals and middlewares to a service node and renders relation highlights', () => {
    const onUpdateNodeData = vi.fn();
    const canvasNodes: ArchGraphNode[] = [
      { id: 'svc-1', type: 'service', position: { x: 0, y: 0 }, data: { label: '出票服务', bound_host_ids: [], linked_external_node_ids: ['ext-1'], linked_middleware_node_ids: ['mw-1'], resolved: { hosts: [] } } },
      { id: 'ext-1', type: 'external', position: { x: 300, y: 0 }, data: { label: '主渠道App', resolved: { external: { peer_system_name: '主渠道App', peer_ips: ['10.2.2.1'] } } } },
      { id: 'ext-2', type: 'external', position: { x: 300, y: 120 }, data: { label: '航信网关' } },
      { id: 'layer-1', type: 'middleware_layer', position: { x: 0, y: 200 }, data: { label: '核心中间件层' } },
      { id: 'mw-1', type: 'middleware', parentId: 'layer-1', position: { x: 16, y: 46 }, data: { label: 'Redis集群', resolved: { middleware: { name: 'Redis集群', mw_type: 'redis', endpoints: ['10.1.1.1:6379'] } } } },
      { id: 'mw-2', type: 'middleware', parentId: 'layer-1', position: { x: 200, y: 46 }, data: { label: 'Kafka集群', resolved: { middleware: { name: 'Kafka集群', mw_type: 'kafka', endpoints: ['10.1.1.2:9092'] } } } },
    ];

    render(
      <ArchInspectorDrawer
        selectedNode={canvasNodes[0]}
        selectedEdge={null}
        canEdit
        availableHosts={[]}
        canvasNodes={canvasNodes}
        onUpdateNodeData={onUpdateNodeData}
        onBindHost={vi.fn()}
        onUnbindHost={vi.fn()}
        onDeleteNode={vi.fn()}
        onUpdateEdge={vi.fn()}
        onDeleteEdge={vi.fn()}
        onToggleMiddlewareMode={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByText('已关联外部系统')).toBeInTheDocument();
    expect(screen.getByText('已关联中间件')).toBeInTheDocument();
    fireEvent.click(screen.getByText('航信网关'));
    expect(onUpdateNodeData).toHaveBeenCalledWith('svc-1', { linked_external_node_ids: ['ext-1', 'ext-2'] });
    fireEvent.click(screen.getByText('Kafka集群'));
    expect(onUpdateNodeData).toHaveBeenCalledWith('svc-1', { linked_middleware_node_ids: ['mw-1', 'mw-2'] });

    const { container } = render(
      <ReactFlowProvider>
        <ExternalNode {...({ id: 'ext-1', selected: false, data: { label: '主渠道App', _highlightRelation: 'external' } } as any)} />
        <MiddlewareNode {...({ id: 'mw-1', selected: false, data: { label: 'Redis集群', _highlightRelation: 'middleware', resolved: { middleware: { name: 'Redis集群', mw_type: 'redis', endpoints: ['10.1.1.1:6379'] } } } } as any)} />
      </ReactFlowProvider>,
    );
    expect(container.querySelector('[data-arch-relation-highlight="external"]')).toBeInTheDocument();
    expect(container.querySelector('[data-arch-relation-highlight="middleware"]')).toBeInTheDocument();
  });

  it('keeps only one middleware hover popover open at a time to prevent stacking overlap', () => {
    const { container } = render(
      <ReactFlowProvider>
        <MiddlewareNode {...({ id: 'mw-a', selected: false, data: { label: 'Redis-A', resolved: { middleware: { name: 'Redis-A', mw_type: 'redis', endpoints: ['10.10.1.11:6379'] } } } } as any)} />
        <MiddlewareNode {...({ id: 'mw-b', selected: false, data: { label: 'Kafka-B', resolved: { middleware: { name: 'Kafka-B', mw_type: 'kafka', endpoints: ['10.10.2.22:9092'] } } } } as any)} />
      </ReactFlowProvider>,
    );
    const triggers = container.querySelectorAll('[data-arch-hover-trigger="true"]');
    expect(triggers.length).toBe(2);

    fireEvent.mouseEnter(triggers[0]);
    expect(screen.getByText('10.10.1.11:6379')).toBeInTheDocument();
    expect(document.querySelectorAll('[data-arch-hover-popover="true"]').length).toBe(1);

    // Moving quickly onto the second middleware immediately closes the first popover (no stacking)
    fireEvent.mouseLeave(triggers[0]);
    fireEvent.mouseEnter(triggers[1]);
    expect(screen.queryByText('10.10.1.11:6379')).not.toBeInTheDocument();
    expect(screen.getByText('10.10.2.22:9092')).toBeInTheDocument();
    expect(document.querySelectorAll('[data-arch-hover-popover="true"]').length).toBe(1);
  });

  it('supports external_layer container grouping, inspector management, external-colored edges, and SVG export', () => {
    const onAssignNodeToLayer = vi.fn();
    const { container } = render(
      <ReactFlowProvider>
        <ExternalLayerNode {...({ id: 'ext-layer-1', selected: false, data: { label: '第三方外部系统层', _childCount: 2, _highlightRelation: 'external' } } as any)} />
      </ReactFlowProvider>,
    );
    expect(screen.getByText('第三方外部系统层')).toBeInTheDocument();
    expect(screen.getByText('2 个组件')).toBeInTheDocument();
    expect(container.querySelector('[data-arch-relation-highlight="external"]')).toBeInTheDocument();

    const canvasNodes: ArchGraphNode[] = [
      { id: 'svc-1', type: 'service', position: { x: 0, y: 0 }, data: { label: '出票服务' } },
      { id: 'ext-layer-1', type: 'external_layer', position: { x: 300, y: 0 }, width: 380, height: 190, data: { label: '渠道外部系统层' } },
      { id: 'ext-in', type: 'external', parentId: 'ext-layer-1', position: { x: 16, y: 46 }, data: { label: '主渠道App' } },
      { id: 'ext-out', type: 'external', position: { x: 760, y: 0 }, data: { label: '航信网关' } },
    ];
    const nodeTypes = new Map(canvasNodes.map((n) => [n.id, n.type]));
    const extLayerEdge = applyEdgeMarkers(
      { id: 'e-ext-layer', source: 'svc-1', target: 'ext-layer-1', data: { protocol: 'TCP', direction: 'oneway' } },
      { linkScope: resolveEdgeLinkScope({ source: 'svc-1', target: 'ext-layer-1' }, nodeTypes) },
    );
    expect(extLayerEdge.style.stroke).toBe(ARCH_EDGE_COLOR.external.static);

    const svg = buildArchSvgString(canvasNodes, [extLayerEdge], '外部系统层导出');
    expect(svg).toContain('渠道外部系统层');
    expect(svg).toContain('1 节点');
    expect(svg).toContain('marker-end="url(#arrow-external)"');

    render(
      <ArchInspectorDrawer
        selectedNode={canvasNodes[1]}
        selectedEdge={null}
        canEdit
        availableHosts={[]}
        canvasNodes={canvasNodes}
        onAssignNodeToLayer={onAssignNodeToLayer}
        onUpdateNodeData={vi.fn()}
        onBindHost={vi.fn()}
        onUnbindHost={vi.fn()}
        onDeleteNode={vi.fn()}
        onUpdateEdge={vi.fn()}
        onDeleteEdge={vi.fn()}
        onToggleMiddlewareMode={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByText('将画布外部系统纳入本层')).toBeInTheDocument();
    fireEvent.click(screen.getByTitle('移出外部系统层'));
    expect(onAssignNodeToLayer).toHaveBeenCalledWith('ext-in', null);
    fireEvent.click(screen.getByText('航信网关'));
    expect(onAssignNodeToLayer).toHaveBeenCalledWith('ext-out', 'ext-layer-1');
  });

  it('automatically detects blocking nodes and routes edges around obstacles while preserving direct bezier when clear', () => {
    const clear = computeArchEdgePath({
      sourceId: 'n1',
      targetId: 'n2',
      sourceX: 100,
      sourceY: 80,
      targetX: 100,
      targetY: 360,
      sourcePosition: Position.Bottom,
      targetPosition: Position.Top,
      obstacles: [
        { id: 'n1', x: 16, y: 0, w: 168, h: 80 },
        { id: 'n2', x: 16, y: 360, w: 168, h: 80 },
        { id: 'side', x: 400, y: 180, w: 168, h: 80 },
      ],
    });
    expect(clear.avoided).toBe(false);
    expect(clear.path).toContain('C');

    // Place a blocker right between n1 (top) and n2 (bottom)
    const blocker = { id: 'mid-blocker', x: 16, y: 180, w: 168, h: 80 };
    const routed = computeArchEdgePath({
      sourceId: 'n1',
      targetId: 'n2',
      sourceX: 100,
      sourceY: 80,
      targetX: 100,
      targetY: 360,
      sourcePosition: Position.Bottom,
      targetPosition: Position.Top,
      obstacles: [
        { id: 'n1', x: 16, y: 0, w: 168, h: 80 },
        blocker,
        { id: 'n2', x: 16, y: 360, w: 168, h: 80 },
      ],
    });
    expect(routed.avoided).toBe(true);
    expect(routed.path).toContain('Q');
    // Label point must lie outside the blocker box
    const labelInsideBlocker =
      routed.labelX > blocker.x &&
      routed.labelX < blocker.x + blocker.w &&
      routed.labelY > blocker.y &&
      routed.labelY < blocker.y + blocker.h;
    expect(labelInsideBlocker).toBe(false);

    // SVG export also switches to obstacle-avoiding rounded orthogonal path
    const svg = buildArchSvgString(
      [
        { id: 'n1', type: 'domain', position: { x: 0, y: 0 }, data: { label: '入口' } },
        { id: 'mid', type: 'load_balancer', position: { x: 0, y: 180 }, data: { label: '阻挡节点' } },
        { id: 'n2', type: 'service', position: { x: 0, y: 360 }, data: { label: '目标服务' } },
      ],
      [{ id: 'e-skip', source: 'n1', target: 'n2', sourceHandle: 'bottom', targetHandle: 'top', label: 'DIRECT' }],
      '避障导出验证',
    );
    expect(svg).toContain(' Q ');
  });

  it('spreads multi-edge ports by target order, supports orthogonal bendOffset, and exports halo crossing gaps', () => {
    const boxMap = new Map([
      ['api', { x: 200, y: 0, w: 168, h: 78 }],
      ['left-svc', { x: 0, y: 240, w: 168, h: 78 }],
      ['mid-svc', { x: 200, y: 240, w: 168, h: 78 }],
      ['right-svc', { x: 400, y: 240, w: 168, h: 78 }],
    ]);
    const offsets = computePortOffsets(
      [
        { id: 'e-right', source: 'api', target: 'right-svc', sourceHandle: 'bottom', targetHandle: 'top' },
        { id: 'e-left', source: 'api', target: 'left-svc', sourceHandle: 'bottom', targetHandle: 'top' },
        { id: 'e-mid', source: 'api', target: 'mid-svc', sourceHandle: 'bottom', targetHandle: 'top' },
      ],
      boxMap,
    );
    expect(offsets.get('e-left')!.sdx).toBeLessThan(offsets.get('e-mid')!.sdx);
    expect(offsets.get('e-mid')!.sdx).toBeLessThan(offsets.get('e-right')!.sdx);

    const ortho = computeArchEdgePath({
      sourceId: 'api',
      targetId: 'right-svc',
      sourceX: 284,
      sourceY: 78,
      targetX: 484,
      targetY: 240,
      sourcePosition: Position.Bottom,
      targetPosition: Position.Top,
      obstacles: [],
      routingMode: 'orthogonal',
      bendOffset: 40,
    });
    expect(ortho.path).toContain('Q');
    expect(ortho.draggableSegment).toBeDefined();
    expect(ortho.draggableSegment?.axis).toBe('y');
    expect(ortho.draggableSegment?.midY).toBeCloseTo(199, 0);

    const svg = buildArchSvgString(
      [
        { id: 'api', type: 'service', position: { x: 200, y: 0 }, data: { label: '网关' } },
        { id: 'left-svc', type: 'service', position: { x: 0, y: 240 }, data: { label: '左服务' } },
        { id: 'right-svc', type: 'service', position: { x: 400, y: 240 }, data: { label: '右服务' } },
      ],
      [
        { id: 'e1', source: 'api', target: 'left-svc', sourceHandle: 'bottom', targetHandle: 'top' },
        { id: 'e2', source: 'api', target: 'right-svc', sourceHandle: 'bottom', targetHandle: 'top' },
      ],
      '正交静态图导出',
      'orthogonal',
    );
    expect(svg).toContain('data-arch-edge-halo="true"');
    expect(svg).toContain('stroke="#f4f7fa"');
    expect(svg).toContain(' Q ');
  });

  it('supports 可分配 / 全部 searchable reusable pickers for middleware_layer and external_layer in ArchInspectorDrawer', () => {
    const onAddLayerResources = vi.fn();
    const mwAvail = {
      id: 'mw-1', mw_type: 'redis', category: 'cache', name: 'order-redis-01', endpoints: ['10.88.2.1:6379'],
      allocation_mode: 'exclusive' as const, status: 'active' as const,
    };
    const mwUsed = {
      id: 'mw-2', mw_type: 'kafka', category: 'mq', name: 'shared-kafka-01', endpoints: ['10.88.2.2:9092'],
      allocation_mode: 'exclusive' as const, status: 'active' as const,
    };
    const stgAvail = {
      id: 'stg-1', nfs_direct_name: '10.88.9.1:/share_01', nfs_size: '200G', mount_hosts: [],
      allocation_mode: 'exclusive' as const, status: 'active' as const,
    };
    const extAvail = {
      id: 'ext-1', owner_system_id: 'sys-1', peer_system_name: '航信渠道网关', direction: 'downstream' as const,
      peer_ips: ['10.200.1.10'], peer_ports: ['8080'], status: 'active' as const,
    };
    const extUsed = {
      id: 'ext-2', owner_system_id: 'sys-1', peer_system_name: '主渠道App网关', direction: 'upstream' as const,
      peer_ips: ['10.200.2.10'], peer_ports: ['443'], status: 'active' as const,
    };

    const mwLayerNode: ArchGraphNode = { id: 'ml-2', type: 'middleware_layer', position: { x: 0, y: 0 }, data: { label: '边缘中间件层' } };
    const extLayerNode: ArchGraphNode = { id: 'el-2', type: 'external_layer', position: { x: 0, y: 0 }, data: { label: '渠道外部层B' } };

    const commonProps: any = {
      selectedEdge: null,
      canEdit: true,
      availableHosts: [],
      availableMiddlewares: [mwAvail],
      allMiddlewares: [mwAvail, mwUsed],
      mwUsageMap: { 'mw-2': ['核心中间件层'] },
      availableStorages: [stgAvail],
      allStorages: [stgAvail],
      stgUsageMap: {},
      availableExternals: [extAvail],
      allExternals: [extAvail, extUsed],
      extUsageMap: { 'ext-2': ['渠道外部层A'] },
      canvasNodes: [mwLayerNode, extLayerNode],
      onAssignNodeToLayer: vi.fn(),
      onAddLayerResources,
      onUpdateNodeData: vi.fn(),
      onBindHost: vi.fn(),
      onUnbindHost: vi.fn(),
      onDeleteNode: vi.fn(),
      onUpdateEdge: vi.fn(),
      onDeleteEdge: vi.fn(),
      onToggleMiddlewareMode: vi.fn(),
      onClose: vi.fn(),
    };

    const { rerender } = render(<ArchInspectorDrawer {...commonProps} selectedNode={mwLayerNode} />);
    expect(screen.getByRole('button', { name: '可分配 (2)' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '全部 (3)' })).toBeInTheDocument();
    expect(screen.queryByText('shared-kafka-01')).not.toBeInTheDocument();

    fireEvent.click(screen.getByText('全选当前 (2)'));
    expect(onAddLayerResources).toHaveBeenCalledWith('ml-2', [
      { kind: 'middleware', resourceId: 'mw-1' },
      { kind: 'storage', resourceId: 'stg-1' },
    ]);

    fireEvent.click(screen.getByRole('button', { name: '全部 (3)' }));
    expect(screen.getByText('shared-kafka-01')).toBeInTheDocument();
    expect(screen.getByText('已用')).toBeInTheDocument();
    fireEvent.click(screen.getByText('shared-kafka-01'));
    expect(onAddLayerResources).toHaveBeenCalledWith('ml-2', [{ kind: 'middleware', resourceId: 'mw-2' }]);

    // Switch to external_layer -> resets scope to 可分配 and supports reuse via 全部
    rerender(<ArchInspectorDrawer {...commonProps} selectedNode={extLayerNode} />);
    expect(screen.getByRole('button', { name: '可分配 (1)' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '全部 (2)' })).toBeInTheDocument();
    expect(screen.queryByText('主渠道App网关')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '全部 (2)' }));
    expect(screen.getByText('主渠道App网关')).toBeInTheDocument();
    fireEvent.click(screen.getByText('主渠道App网关'));
    expect(onAddLayerResources).toHaveBeenCalledWith('el-2', [{ kind: 'external', resourceId: 'ext-2' }]);
  });

  it('supports datacenter container, external_source node, auto/manual cross-center edges, and SVG export', () => {
    render(
      <ReactFlowProvider>
        <DatacenterNode {...({ id: 'dc-1', selected: false, data: { label: '上海主中心', role: 'primary', site_code: 'SH-PD', _childCount: 2 } } as any)} />
        <ExternalSourceNode {...({ id: 'src-1', selected: false, data: { label: '主渠道App APP', source_kind: 'app', description: 'C端移动端入口' } } as any)} />
      </ReactFlowProvider>,
    );
    expect(screen.getByText('上海主中心')).toBeInTheDocument();
    expect(screen.getByText('SH-PD')).toBeInTheDocument();
    expect(screen.getByText('主渠道App APP')).toBeInTheDocument();
    expect(screen.getByText('外部来源 · APP')).toBeInTheDocument();

    const canvasNodes: ArchGraphNode[] = [
      { id: 'src-1', type: 'external_source', position: { x: 0, y: 0 }, data: { label: '合作银行', source_kind: 'institution' } },
      { id: 'dc-a', type: 'datacenter', position: { x: 0, y: 140 }, width: 520, height: 320, data: { label: '上海主中心', role: 'primary', site_code: 'SH' } },
      { id: 'dc-b', type: 'datacenter', position: { x: 600, y: 140 }, width: 520, height: 320, data: { label: '异地灾备中心', role: 'remote_dr', site_code: 'BJ' } },
      { id: 'svc-a', type: 'service', parentId: 'dc-a', position: { x: 30, y: 60 }, data: { label: '核心交易A' } },
      { id: 'ml-a', type: 'middleware_layer', parentId: 'dc-a', position: { x: 30, y: 160 }, width: 320, height: 140, data: { label: '数据层A' } },
      { id: 'mw-a', type: 'middleware', parentId: 'ml-a', position: { x: 20, y: 46 }, data: { label: 'MySQL主库' } },
      { id: 'mw-b', type: 'middleware', parentId: 'dc-b', position: { x: 30, y: 160 }, data: { label: 'MySQL备库' } },
    ];
    const nodeMap = new Map(canvasNodes.map((n) => [n.id, n]));

    const srcToSvc = { id: 'e-ext', source: 'src-1', target: 'svc-a', label: '机构接入', data: { direction: 'oneway' } };
    const crossEdge = { id: 'e-cc', source: 'mw-a', target: 'mw-b', label: '半同步复制', data: { direction: 'oneway', lineStyle: 'dashed' as const, crossCenterKind: 'replication' as const } };

    expect(resolveEdgeLinkScope(srcToSvc, nodeMap)).toBe('external');
    expect(resolveEdgeLinkScope(crossEdge, nodeMap)).toBe('cross_center');

    const markedCross = applyEdgeMarkers(crossEdge, { linkScope: 'cross_center' });
    expect(markedCross.style.stroke).toBe(ARCH_EDGE_COLOR.cross_center.static);

    const svg = buildArchSvgString(canvasNodes, [srcToSvc, crossEdge], '两地三中心架构');
    expect(svg).toContain('上海主中心');
    expect(svg).toContain('异地灾备中心');
    expect(svg).toContain('合作银行');
    expect(svg).toContain('arrow-cross-center');
    expect(svg).toContain('半同步复制');

    // Inspector: datacenter assign/remove + cross-center edge type switch
    const onAssignNodeToLayer = vi.fn();
    const onUpdateEdge = vi.fn();
    const { rerender } = render(
      <ArchInspectorDrawer
        selectedNode={canvasNodes[1]}
        selectedEdge={null}
        canEdit
        availableHosts={[]}
        canvasNodes={canvasNodes}
        onAssignNodeToLayer={onAssignNodeToLayer}
        onUpdateNodeData={vi.fn()}
        onBindHost={vi.fn()}
        onUnbindHost={vi.fn()}
        onDeleteNode={vi.fn()}
        onUpdateEdge={onUpdateEdge}
        onDeleteEdge={vi.fn()}
        onToggleMiddlewareMode={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByText('中心内组件')).toBeInTheDocument();
    fireEvent.click(screen.getAllByTitle('移出数据中心')[0]);
    expect(onAssignNodeToLayer).toHaveBeenCalledWith('svc-a', null);

    rerender(
      <ArchInspectorDrawer
        selectedNode={null}
        selectedEdge={crossEdge}
        canEdit
        availableHosts={[]}
        canvasNodes={canvasNodes}
        onAssignNodeToLayer={onAssignNodeToLayer}
        onUpdateNodeData={vi.fn()}
        onBindHost={vi.fn()}
        onUnbindHost={vi.fn()}
        onDeleteNode={vi.fn()}
        onUpdateEdge={onUpdateEdge}
        onDeleteEdge={vi.fn()}
        onToggleMiddlewareMode={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByText('跨中心连接')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '灾备切换' }));
    expect(onUpdateEdge).toHaveBeenCalledWith('e-cc', expect.objectContaining({
      data: expect.objectContaining({ crossCenterKind: 'failover', lineStyle: 'dotted' }),
    }));
  });

  it('paginates global production resource pool across pages, page sizes, tabs, and filters', async () => {
    const allHosts = Array.from({ length: 25 }, (_, i) => ({
      id: `h-${i + 1}`,
      ciid: `CI-${String(i + 1).padStart(2, '0')}`,
      host_name: `prod-vm-${String(i + 1).padStart(2, '0')}`,
      manage_ip: `10.99.0.${i + 1}`,
      service_ip: `10.88.0.${i + 1}`,
      setmeal: '8C16G',
      owner_system_name: '订单中心系统',
      allocation_mode: 'exclusive',
      status: 'active',
      allocated_to: [],
      is_allocated: false,
    }));
    const allMws = Array.from({ length: 12 }, (_, i) => ({
      id: `m-${i + 1}`,
      mw_type: 'redis',
      name: `redis-cluster-${String(i + 1).padStart(2, '0')}`,
      display_name: `缓存集群 ${i + 1}`,
      endpoints: [`10.88.2.${i + 1}:6379`],
      architecture: '主备',
      setmeal: '4G',
      allocation_mode: 'shared',
      status: 'active',
      allocated_to: [],
      reference_count: 1,
      is_allocated: false,
    }));

    const requestedUrls: string[] = [];
    apiFetchMock.mockImplementation(async (path: string) => {
      requestedUrls.push(path);
      if (path === '/api/v2/architecture/systems') {
        return [{
          id: 'asys_1', code: 'eticket', name: '订单中心系统', description: '',
          owner_username: 'alice', collaborators: [], draft_revision: 1, published_version: 1,
          has_unpublished_changes: false, can_edit: true, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
        }];
      }
      if (path.startsWith('/api/v2/architecture/pool')) {
        const url = new URL(path, 'http://localhost');
        const kind = (url.searchParams.get('kind') || 'hosts') as 'hosts' | 'middlewares' | 'storages' | 'externals';
        const page = Number(url.searchParams.get('page') || 1);
        const pageSize = Number(url.searchParams.get('page_size') || 20);
        const kw = (url.searchParams.get('q') || '').toLowerCase();
        const fHosts = allHosts.filter((h) => !kw || h.host_name.includes(kw));
        const fMws = allMws.filter((m) => !kw || m.name.includes(kw));
        const bucket = kind === 'hosts' ? fHosts : kind === 'middlewares' ? fMws : [];
        const total = bucket.length;
        const totalPages = Math.max(1, Math.ceil(total / pageSize));
        const safePage = Math.min(page, totalPages);
        const start = (safePage - 1) * pageSize;
        return {
          hosts: kind === 'hosts' ? fHosts.slice(start, start + pageSize) : [],
          middlewares: kind === 'middlewares' ? fMws.slice(start, start + pageSize) : [],
          storages: [],
          externals: [],
          filtered_counts: { hosts: fHosts.length, middlewares: fMws.length, storages: 0, externals: 0 },
          pagination: { kind, page: safePage, page_size: pageSize, total, total_pages: totalPages },
          summary: { host_total: 25, host_available: 25, mw_total: 12, mw_shared: 2, mw_available: 9, storage_total: 0, external_total: 0, external_available: 0, missing_count: 0 },
        };
      }
      return [];
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <ArchitectureHomePage />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(screen.getByText('订单中心系统')).toBeInTheDocument());
    expect(screen.getByText('v1')).toBeInTheDocument();
    fireEvent.click(screen.getByText('全局生产资源池'));

    await waitFor(() => expect(screen.getByText('prod-vm-01')).toBeInTheDocument());
    expect(screen.queryByText('prod-vm-21')).not.toBeInTheDocument();
    expect(screen.getByText('虚机/主机 (25)')).toBeInTheDocument();
    expect(screen.getByText('中间件集群 (12)')).toBeInTheDocument();
    const mwKpiCard = screen.getByText('中间件集群（可用 / 总计）').parentElement;
    expect(mwKpiCard).toHaveTextContent('9/12');
    expect(screen.getByText(/第 1\/2 页/)).toBeInTheDocument();

    // Go to page 2
    fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    await waitFor(() => expect(screen.getByText('prod-vm-21')).toBeInTheDocument());
    expect(screen.queryByText('prod-vm-01')).not.toBeInTheDocument();
    expect(screen.getByText(/第 2\/2 页/)).toBeInTheDocument();

    // Change page size to 10 -> resets to page 1 (3 pages total)
    if (!HTMLElement.prototype.scrollIntoView) {
      HTMLElement.prototype.scrollIntoView = vi.fn();
    }
    fireEvent.keyDown(screen.getByLabelText('每页条数'), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByText('10 条/页'));
    await waitFor(() => expect(screen.getByText('prod-vm-01')).toBeInTheDocument());
    expect(screen.queryByText('prod-vm-11')).not.toBeInTheDocument();
    expect(screen.getByText(/第 1\/3 页/)).toBeInTheDocument();

    // Switch to middlewares tab -> requests kind=middlewares&page=1&page_size=10
    fireEvent.click(screen.getByText('中间件集群 (12)'));
    await waitFor(() => expect(screen.getByText('redis-cluster-01')).toBeInTheDocument());
    expect(screen.queryByText('redis-cluster-11')).not.toBeInTheDocument();
    expect(screen.getByText(/第 1\/2 页/)).toBeInTheDocument();
    expect(requestedUrls.some((u) => u.includes('kind=middlewares') && u.includes('page=1') && u.includes('page_size=10'))).toBe(true);
  });

  it('toggles host allocation_mode between exclusive and shared in pool manager and inspector', async () => {
    const calls: Array<{ path: string; body?: string }> = [];
    apiFetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      calls.push({ path, body: typeof init?.body === 'string' ? init.body : undefined });
      if (path === '/api/v2/architecture/systems') {
        return [
          {
            id: 'asys_1', code: 'eticket', name: '订单中心系统', description: '',
            owner_username: 'alice', collaborators: [], draft_revision: 1, published_version: 1,
            has_unpublished_changes: false, can_edit: true, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
          },
          {
            id: 'asys_2', code: 'loyalty', name: '积分系统', description: '',
            owner_username: 'bob', collaborators: [], draft_revision: 1, published_version: 1,
            has_unpublished_changes: false, can_edit: false, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
          },
        ];
      }
      if (path.startsWith('/api/v2/architecture/pool?')) {
        return {
          hosts: [
            { id: 'h-ex', ciid: 'CI-EX', host_name: 'vm-exclusive', manage_ip: '10.99.1.1', service_ip: '10.88.1.1', setmeal: '8C16G', owner_system_id: 'asys_1', owner_system_name: '订单中心系统', allocation_mode: 'exclusive', shared_system_ids: [], can_share: true, status: 'active', allocated_to: [], allocated_systems: [], reference_count: 0, is_allocated: false },
            { id: 'h-sh', ciid: 'CI-SH', host_name: 'vm-shared', manage_ip: '10.99.1.2', service_ip: '10.88.1.2', setmeal: '8C16G', owner_system_id: 'asys_1', owner_system_name: '订单中心系统', allocation_mode: 'shared', shared_system_ids: [], can_share: true, status: 'active', allocated_to: [{ system_id: 's1', system_name: '系统一', node_id: 'n1', node_label: '服务A', usage_kind: 'service' }, { system_id: 's2', system_name: '系统二', node_id: 'n2', node_label: '服务B', usage_kind: 'service' }], allocated_systems: [{ id: 's1', name: '系统一' }, { id: 's2', name: '系统二' }], reference_count: 2, is_allocated: true },
          ],
          middlewares: [],
          storages: [],
          externals: [],
          filtered_counts: { hosts: 2, middlewares: 0, storages: 0, externals: 0 },
          pagination: { kind: 'hosts', page: 1, page_size: 20, total: 2, total_pages: 1 },
          summary: { host_total: 2, host_shared: 1, host_available: 2, mw_total: 0, mw_shared: 0, mw_available: 0, storage_total: 0, external_total: 0, external_available: 0, missing_count: 0 },
        };
      }
      return { ok: true };
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <ArchitectureHomePage />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(screen.getByText('全局生产资源池')).toBeInTheDocument());
    fireEvent.click(screen.getByText('全局生产资源池'));
    await waitFor(() => expect(screen.getByText('vm-exclusive')).toBeInTheDocument());
    expect(screen.getByText('分配状态')).toBeInTheDocument();
    expect(screen.getAllByText('未分配').length).toBeGreaterThan(0);
    expect(screen.getByText('系统一')).toBeInTheDocument();
    expect(screen.getByText('系统二')).toBeInTheDocument();

    const shareBtns = screen.getAllByRole('button', { name: '分享' });
    fireEvent.click(shareBtns[0]);
    await waitFor(() => expect(screen.getByText('分享资源给应用系统')).toBeInTheDocument());
    fireEvent.click(screen.getByLabelText(/积分系统/));
    fireEvent.click(screen.getByRole('button', { name: '保存分享' }));
    await waitFor(() =>
      expect(calls.some((c) => c.path === '/api/v2/architecture/pool/hosts/h-ex/action' && c.body === JSON.stringify({ action: 'set_share', share_all: false, shared_system_ids: ['asys_2'] }))).toBe(true),
    );

    // Also verify inspector drawer toggle button for host_container
    const onToggleHostMode = vi.fn();
    render(
      <ArchInspectorDrawer
        selectedNode={{
          id: 'hc-1',
          type: 'host_container',
          position: { x: 0, y: 0 },
          data: {
            label: '宿主机',
            host_id: 'h-ex',
            resolved: { host: { id: 'h-ex', host_name: 'vm-exclusive', service_ip: '10.88.1.1', manage_ip: '10.99.1.1', allocation_mode: 'exclusive', status: 'active' } },
          },
        }}
        selectedEdge={null}
        canEdit
        availableHosts={[]}
        onUpdateNodeData={vi.fn()}
        onBindHost={vi.fn()}
        onUnbindHost={vi.fn()}
        onDeleteNode={vi.fn()}
        onUpdateEdge={vi.fn()}
        onDeleteEdge={vi.fn()}
        onToggleHostMode={onToggleHostMode}
        onToggleMiddlewareMode={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '设为共用虚机' }));
    expect(onToggleHostMode).toHaveBeenCalledWith('h-ex', 'shared');
  });

  it('separates VMs and containers in ArchPoolManager, ArchInspectorDrawer, and ServiceNode with service name and IP', async () => {
    const requestedUrls: string[] = [];
    apiFetchMock.mockImplementation(async (path: string) => {
      requestedUrls.push(path);
      if (path === '/api/v2/architecture/systems') {
        return [{
          id: 'asys_1', code: 'smt', name: '受理营销', description: '',
          owner_username: 'alice', collaborators: [], draft_revision: 1, published_version: 1,
          has_unpublished_changes: false, can_edit: true, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
        }];
      }
      if (path.startsWith('/api/v2/architecture/pool?')) {
        const url = new URL(path, 'http://localhost');
        const kind = url.searchParams.get('kind');
        return {
          hosts: kind === 'hosts' ? [
            { id: 'vm-1', ciid: 'CI-VM1', resource_type: 'vm', host_name: 'smt-vm-01', manage_ip: '10.99.0.1', service_ip: '10.88.1.1', setmeal: '8C16G', allocation_mode: 'exclusive', status: 'active', allocated_to: [], reference_count: 0, is_allocated: false },
          ] : [],
          containers: kind === 'containers' ? [
            { id: 'ctr-1', ciid: 'ctr:smt-show:19.17.112.68', resource_type: 'container', host_name: 'smt-show', manage_ip: '', service_ip: '19.17.112.68', cluster: 'upkenet-fmncr', area_name: 'APP', setmeal: '2C9G', allocation_mode: 'exclusive', status: 'active', allocated_to: [], reference_count: 0, is_allocated: false },
            { id: 'ctr-2', ciid: 'ctr:smt-show:19.21.144.68', resource_type: 'container', host_name: 'smt-show', manage_ip: '', service_ip: '19.21.144.68', cluster: 'upkenet-nlg3', area_name: 'APP', setmeal: '2C9G', allocation_mode: 'exclusive', status: 'active', allocated_to: [], reference_count: 0, is_allocated: false },
          ] : [],
          middlewares: [],
          storages: [],
          externals: [],
          filtered_counts: { hosts: 1, containers: 2, middlewares: 0, storages: 0, externals: 0 },
          pagination: { kind: kind || 'hosts', page: 1, page_size: 20, total: kind === 'containers' ? 2 : 1, total_pages: 1 },
          summary: { host_total: 1, host_available: 1, container_total: 2, container_available: 2, mw_total: 0, mw_shared: 0, mw_available: 0, storage_total: 0, external_total: 0, external_available: 0, missing_count: 0 },
        };
      }
      return [];
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <ArchitectureHomePage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getByText('全局生产资源池')).toBeInTheDocument());
    fireEvent.click(screen.getByText('全局生产资源池'));
    await waitFor(() => expect(screen.getByText('smt-vm-01')).toBeInTheDocument());
    expect(screen.getByText('容器实例 (2)')).toBeInTheDocument();

    fireEvent.click(screen.getByText('容器实例 (2)'));
    await waitFor(() => expect(screen.getByText('19.17.112.68')).toBeInTheDocument());
    expect(screen.getByText('19.21.144.68')).toBeInTheDocument();
    expect(screen.getByText('upkenet-fmncr')).toBeInTheDocument();
    expect(requestedUrls.some((u) => u.includes('kind=containers'))).toBe(true);

    // Inspector drawer separates 虚机 / 容器 tabs and displays service name + IP on bound chips and picker rows
    const onBindHosts = vi.fn();
    const vmList = [
      { id: 'vm-1', ciid: 'CI-VM1', resource_type: 'vm' as const, host_name: 'smt-vm-01', manage_ip: '10.99.0.1', service_ip: '10.88.1.1', setmeal: '8C16G', allocation_mode: 'exclusive' as const, status: 'active' as const },
    ];
    const ctrList = [
      { id: 'ctr-1', ciid: 'ctr:smt-show:19.17.112.68', resource_type: 'container' as const, host_name: 'smt-show', manage_ip: '', service_ip: '19.17.112.68', cluster: 'upkenet-fmncr', area_name: 'APP', setmeal: '2C9G', allocation_mode: 'exclusive' as const, status: 'active' as const },
      { id: 'ctr-2', ciid: 'ctr:smt-show:19.21.144.68', resource_type: 'container' as const, host_name: 'smt-show', manage_ip: '', service_ip: '19.21.144.68', cluster: 'upkenet-nlg3', area_name: 'APP', setmeal: '2C9G', allocation_mode: 'exclusive' as const, status: 'active' as const },
      { id: 'ctr-3', ciid: 'ctr:smt-bat:19.17.112.53', resource_type: 'container' as const, host_name: 'smt-bat', manage_ip: '', service_ip: '19.17.112.53', cluster: 'upkenet-fmncr', area_name: 'APP', setmeal: '2C17G', allocation_mode: 'exclusive' as const, status: 'active' as const },
    ];
    render(
      <ArchInspectorDrawer
        selectedNode={{
          id: 'svc-c1',
          type: 'service',
          position: { x: 0, y: 0 },
          data: {
            label: 'smt-show',
            bound_host_ids: ['ctr-1'],
            resolved: { hosts: [ctrList[0]] },
          },
        }}
        selectedEdge={null}
        canEdit
        availableHosts={[...vmList, ctrList[1], ctrList[2]]}
        allHosts={[...vmList, ...ctrList]}
        onUpdateNodeData={vi.fn()}
        onBindHost={vi.fn()}
        onBindHosts={onBindHosts}
        onUnbindHost={vi.fn()}
        onDeleteNode={vi.fn()}
        onUpdateEdge={vi.fn()}
        onDeleteEdge={vi.fn()}
        onToggleMiddlewareMode={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByText('已绑定容器')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '虚机 (1)' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '容器 (2)' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '容器 (2)' }));
    fireEvent.change(screen.getByPlaceholderText('筛选服务名 / IP / 网络 / 安全域…'), { target: { value: 'smt-show' } });
    expect(screen.getAllByText('19.21.144.68').length).toBeGreaterThanOrEqual(2);
    fireEvent.click(screen.getByText('全选当前 (1)'));
    expect(onBindHosts).toHaveBeenCalledWith('svc-c1', ['ctr-2']);

    // ServiceNode shows container badge, spec*count, and service name + IP in hover popover
    const { container: nodeContainer } = render(
      <ReactFlowProvider>
        <ServiceNode
          {...({
            id: 'svc-c1',
            selected: false,
            data: {
              label: 'smt-show',
              resolved: { hosts: [ctrList[0], ctrList[1]], has_missing: false },
            },
          } as any)}
        />
      </ReactFlowProvider>,
    );
    expect(screen.getByText('容器*2')).toBeInTheDocument();
    expect(screen.queryByText('2C9G*2')).toBeNull();
    expect(screen.queryByText('2C9G')).toBeNull();
    fireEvent.mouseEnter(nodeContainer.querySelector('[data-arch-hover-trigger="true"]')!);
    expect(screen.getByText('已绑定容器明细')).toBeInTheDocument();
    expect(screen.getAllByText('19.17.112.68').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('19.21.144.68').length).toBeGreaterThanOrEqual(1);
  });

  it('applies only layout metadata, preserves later data edits on undo and ignores stale worker replies', () => {
    const original: ArchGraphData = {
      nodes: [
        { id: 'a', type: 'service', position: { x: 0, y: 0 }, data: { label: '服务 A', bound_host_ids: ['host'] } },
        { id: 'b', type: 'service', position: { x: 400, y: 0 }, data: { label: '服务 B' } },
      ],
      edges: [{ id: 'ab', source: 'a', target: 'b', sourceHandle: 'top', targetHandle: 'top',
        data: { protocol: 'HTTP', order: 1, bendOffset: 120 } }],
    };
    const next = {
      nodes: original.nodes,
      edges: [{ ...original.edges[0], sourceHandle: 'right', targetHandle: 'left', data: { protocol: 'HTTP', order: 1 } }],
    };
    const onApply = vi.fn();
    const send = vi.fn();
    let deliver: () => void;
    vi.stubGlobal('Worker', class {
      onmessage?: (event: unknown) => void;
      postMessage(input: unknown) {
        send(input);
        deliver = () => this.onmessage?.({ data: { graph: next } });
      }
      terminate() {}
    });
    const controls = (graph: ArchGraphData, revision: number) => (
      <ReactFlowProvider>
        <ArchLayoutControls {...graph} revision={revision} routingMode="orthogonal" disabled={false} onApply={onApply} />
      </ReactFlowProvider>
    );
    try {
      const { rerender } = render(controls(original, 1));
      const route = () => fireEvent.click(screen.getByRole('button', { name: '仅优化连线' }));
      route();
      expect(send.mock.calls[0][0].edgesOnly).toBe(true);
      expect(send.mock.calls[0][0].nodes[0].data).not.toHaveProperty('bound_host_ids');
      expect(screen.getByRole('button', { name: '仅优化连线' })).toBeDisabled();
      fireEvent.click(screen.getByRole('button', { name: '取消优化' }));
      act(() => deliver());
      expect(onApply).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: '优化布局' }));
      expect(send.mock.calls[1][0].edgesOnly).toBe(false);
      rerender(controls(original, 2));
      act(() => deliver());
      expect(onApply).not.toHaveBeenCalled();
      route();
      act(() => deliver());
      const updated = onApply.mock.calls[0][0] as ArchGraphData;
      expect(updated.nodes).toEqual(original.nodes);
      expect(updated.edges[0]).toEqual({ ...original.edges[0],
        layoutRoute: { sourceHandle: 'right', targetHandle: 'left', resetBend: true } });
      expect(buildArchSvgString(updated.nodes, updated.edges, '图', 'orthogonal'))
        .toEqual(buildArchSvgString(next.nodes, next.edges, '图', 'orthogonal'));
      // An inspector edit and a new measurement after expanding a layer are both local to the current graph.
      const renamed = updated.nodes.map(n => ({
        ...n, measured: { width: 164, height: 85 }, data: { ...n.data, label: '新名称' },
      }));
      rerender(controls({ ...updated, nodes: renamed }, 3));
      fireEvent.click(screen.getByRole('button', { name: '撤销上次优化' }));
      expect(onApply).toHaveBeenLastCalledWith({ nodes: renamed, edges: original.edges });
      rerender(controls(original, 4));
      route();
      act(() => deliver());
      const resized = updated.nodes.map(n => ({ ...n, width: 500 }));
      rerender(controls({ ...updated, nodes: resized }, 5));
      fireEvent.click(screen.getByRole('button', { name: '撤销上次优化' }));
      expect(onApply).toHaveBeenCalledTimes(3);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('guards draft restore, version rollback and leaving the edited studio', async () => {
    const system = { id: 'demo', name: '支付架构', can_edit: true, draft_revision: 5, published_version: 3, has_unpublished_changes: true };
    const canvas = { system, draft_graph: {
      nodes: [{ id: 'a', type: 'service', position: { x: 10, y: 0 }, data: { label: '网关' } }], edges: [],
    } };
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/canvas') || url.endsWith('/draft/discard')) return canvas;
      if (url.endsWith('/versions')) return [{ id: 'v2', version_no: 2, published_at: '2026-12-01T00:00:00Z' }];
      return [];
    });
    render(<QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={['/architecture/demo']}>
        <UnsavedGuardProvider>
          <Routes>
            <Route path="/architecture/:systemId" element={<ArchitectureStudioPage />} />
            <Route path="/architecture" element={<p>架构总览</p>} />
          </Routes>
        </UnsavedGuardProvider>
      </MemoryRouter>
    </QueryClientProvider>);
    fireEvent.click(await screen.findByText('还原草稿'));
    expect(screen.getByRole('alertdialog')).toHaveTextContent(system.name);
    expect(apiFetchMock.mock.calls.some(([url]) => url.endsWith('/draft/discard'))).toBe(false);
    fireEvent.click(screen.getByText('确认还原'));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(apiFetchMock).toHaveBeenCalledWith('/api/v2/architecture/systems/demo/draft/discard',
      expect.objectContaining({ body: JSON.stringify({ expected_draft_revision: 5 }) }));
    fireEvent.click(screen.getByText('版本与 Diff'));
    fireEvent.click(await screen.findByText('回滚至此版'));
    expect(screen.getByRole('alertdialog')).toHaveTextContent('v2');
    expect(apiFetchMock.mock.calls.some(([url]) => url.endsWith('/rollback'))).toBe(false);
    fireEvent.click(screen.getByText('确认回滚'));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(apiFetchMock).toHaveBeenCalledWith('/api/v2/architecture/systems/demo/rollback',
      expect.objectContaining({ method: 'POST', body: expect.stringContaining('"target_version":2') }));
    fireEvent.click(screen.getByRole('button', { name: '外部系统' }));
    fireEvent.click(screen.getByTitle('返回系统总览'));
    fireEvent.click(screen.getByText('继续编辑'));
    fireEvent.click(screen.getByTitle('返回系统总览'));
    fireEvent.click(screen.getByText('放弃并离开'));
    expect(await screen.findByText('架构总览')).toBeInTheDocument();
  });

  it('uses the snapped position for drop containment and draft saving, with an opt-out for free dragging', async () => {
    const system = { id: 'demo', name: '支付架构', can_edit: true, draft_revision: 1, published_version: 1 };
    const nodes = [
      { id: 'a', type: 'service', position: { x: 100, y: 0 }, width: 164, height: 80, data: { label: '网关' } },
      { id: 'b', type: 'service', position: { x: 350, y: 500 }, width: 164, height: 80, data: { label: '订单' } },
      { id: 'dc', type: 'datacenter', position: { x: 184, y: 140 }, width: 500, height: 200, data: { label: '机房' } },
    ];
    const saves: ArchGraphData[] = [];
    apiFetchMock.mockImplementation(async (url: string, options?: RequestInit) => {
      if (url.endsWith('/draft')) saves.push(JSON.parse(String(options?.body)).graph);
      if (url.endsWith('/canvas') || url.endsWith('/draft')) return { system, draft_graph: saves.at(-1) ?? { nodes, edges: [] } };
      return [];
    });
    render(<QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={['/architecture/demo']}>
        <Routes><Route path="/architecture/:systemId" element={<ArchitectureStudioPage />} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>);
    const button = await screen.findByRole('button', { name: '锚点对齐' });
    const node = await screen.findByText('订单');
    function drag(y: number, x: number, altKey = false) {
      const event = { clientX: 104, clientY: y, altKey };
      fireEvent.mouseDown(node, event);
      fireEvent.mouseMove(node, { ...event, buttons: 1 });
      expect(node).toHaveAttribute('data-position', JSON.stringify({ x, y }));
      fireEvent.mouseUp(node, event);
      expect(node).toHaveAttribute('data-position', JSON.stringify({ x, y }));
    }
    expect(button).toHaveAttribute('aria-pressed', 'true');
    drag(410, 104, true);
    fireEvent.click(button);
    drag(390, 104);
    fireEvent.click(button);
    // Raw centre (186) would enter the datacenter, snapped centre (182) stays outside.
    drag(210, 100);
    fireEvent.click(screen.getByRole('button', { name: '保存草稿' }));
    await waitFor(() => expect(saves).toHaveLength(1));
    expect(saves[0].nodes[1].position).toEqual({ x: 100, y: 210 });
    expect(saves[0].nodes[1].parentId).toBeUndefined();
    fireEvent.click(screen.getByRole('button', { name: '链路探索' }));
    expect(screen.queryByRole('button', { name: '锚点对齐' })).toBeNull();
  });

  it('keeps local collapse, persistent chain exploration and unconnected resources out of the shared draft', async () => {
    const nodes: ArchGraphNode[] = [
      { id: 'api', type: 'service', position: { x: 10, y: 0 }, data: { label: '支付接口', linked_middleware_node_ids: ['layer'] } },
      { id: 'core', type: 'service', position: { x: 40, y: 250 }, data: { label: '支付核心' } },
      { id: 'layer', type: 'middleware_layer', position: { x: 220, y: 360 }, width: 440, height: 170, data: { label: '缓存层' } },
      { id: 'cache', parentId: 'layer', type: 'middleware', position: { x: 28, y: 55 }, data: { label: 'Redis & DB' } },
    ];
    const edges = [{ id: 'one', source: 'api', target: 'core' }];
    const system = { id: 'demo', name: '支付架构', code: 'PAY', can_edit: true, draft_revision: 1, published_version: 1 };
    const saves: ArchGraphData[] = [];
    apiFetchMock.mockImplementation(async (url: string, options?: RequestInit) => {
      if (url.endsWith('/draft')) saves.push(JSON.parse(String(options?.body)).graph);
      if (url.endsWith('/canvas') || url.endsWith('/draft')) return { system, draft_graph: { nodes, edges } };
      return [];
    });
    const { container } = render(<QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={['/architecture/demo']}>
        <Routes><Route path="/architecture/:systemId" element={<ArchitectureStudioPage />} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>);
    const button = (name: string) => screen.getByRole('button', { name });
    const node = (id: string) => container.querySelector(`[data-node-id="${id}"]`)!;
    await screen.findByTestId('reconnect');
    expect(screen.queryByRole('button', { name: /^(精简|完整)$/ })).not.toBeInTheDocument();
    expect(node('cache')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('toggle-layer-layer'));
    expect(node('cache')).toBeNull();
    fireEvent.doubleClick(node('layer'));
    fireEvent.click(screen.getByTestId('toggle-layer-layer'));
    expect(node('cache')).toBeInTheDocument();
    fireEvent.click(node('api'));
    expect(screen.getByText('节点属性与详情')).toBeInTheDocument();
    expect(screen.queryByText('上游节点')).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: '链路探索' })).toHaveLength(1);
    fireEvent.click(button('链路探索'));
    expect(screen.queryByText('节点属性与详情')).not.toBeInTheDocument();
    fireEvent.click(node('api'));
    expect(button('链路探索')).toHaveAttribute('aria-pressed', 'true');
    expect(node('layer')).toBeNull();
    expect(node('cache')).toHaveTextContent('Redis & DB');
    expect(container.querySelector('[data-arch-associations]')).toBeNull();
    expect(container.querySelectorAll('[data-edge-id]')).toHaveLength(2);
    expect(screen.getByText('1 条调用连线')).toBeInTheDocument();
    expect(screen.getByText('1 条配置关联')).toBeInTheDocument();
    fireEvent.doubleClick(node('api'));
    fireEvent.click(screen.getByTestId('reconnect'));
    fireEvent.keyDown(window, { key: 'Delete' });
    fireEvent.click(button('上游'));
    expect(node('core')).toBeNull();
    fireEvent.click(button('下游'));
    expect(node('core')).toBeInTheDocument();
    fireEvent.click(button('导出'));
    fireEvent.click(screen.getByRole('menuitem', { name: '导出 SVG' }));
    const svg = downloadTextFileMock.mock.calls[0][0] as string;
    expect(svg).toContain('Redis &amp; DB');
    expect(svg.match(/marker-end=/g)).toHaveLength(2);
    expect(svg).toContain('stroke-dasharray="7 5"');
    expect(svg).not.toContain('data-arch-associations');
    fireEvent.click(node('cache'));
    expect(node('api')).toHaveTextContent('支付接口');
    expect(node('core')).toBeNull();
    expect(container.querySelectorAll('[data-edge-id]')).toHaveLength(1);
    expect(container.querySelector('[data-arch-associations]')).toBeNull();
    fireEvent.click(button('返回全图'));
    expect(button('链路探索')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(node('api'));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(node('layer')).toBeInTheDocument();
    fireEvent.click(node('core'));
    fireEvent.click(screen.getByTestId('pane'));
    expect(button('链路探索')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(button('链路探索'));
    expect(button('链路探索')).toHaveAttribute('aria-pressed', 'false');
    expect(node('cache')).toBeInTheDocument();
    expect(screen.queryByText('草稿未发布')).not.toBeInTheDocument();
    expect(saves).toHaveLength(0);
    fireEvent.click(button('保存草稿'));
    await waitFor(() => expect(saves).toHaveLength(1));
    expect(saves[0]).toMatchObject({ nodes, edges });
    expect(saves[0].nodes.some(n => '_collapsed' in n.data)).toBe(false);
  });

  it('reveals each external layer member while tracing wired and configured services without changing the folded draft', async () => {
    const members = ['结算', '清算', '通知', '对账'].map((label, i): ArchGraphNode => ({
      id: 'peer-' + i, parentId: 'partners', type: 'external', position: { x: 20 + i % 2 * 180, y: 50 + Math.floor(i / 2) * 100 },
      data: { label, resolved: { external: { peer_system_name: label, peer_ips: ['192.0.2.' + (i + 1)], peer_ports: ['8443'] } } },
    }));
    const nodes: ArchGraphNode[] = [
      { id: 'wired', type: 'service', position: { x: 0, y: 0 }, data: { label: '交易服务' } },
      { id: 'configured', type: 'service', position: { x: 250, y: 0 }, data: { label: '支付服务', linked_external_node_ids: ['partners'] } },
      { id: 'partners', type: 'external_layer', position: { x: 0, y: 180 }, width: 400, height: 250, data: { label: '渠道层' } },
      ...members,
    ];
    const edges = [{ id: 'call', source: 'wired', target: 'partners' }];
    const system = { id: 'demo', name: '支付架构', code: 'PAY', can_edit: true, draft_revision: 1, published_version: 1 };
    apiFetchMock.mockImplementation(async (url: string) => url.endsWith('/canvas') ? { system, draft_graph: { nodes, edges } } : []);
    const { container } = render(<QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={['/architecture/demo']}>
        <Routes><Route path="/architecture/:systemId" element={<ArchitectureStudioPage />} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>);
    const button = (name: string) => screen.getByRole('button', { name });
    const node = (id: string) => container.querySelector(`[data-node-id="${id}"]`)!;
    fireEvent.click(await screen.findByTestId('toggle-layer-partners'));
    expect(node('peer-0')).toBeNull();
    fireEvent.click(button('链路探索'));
    for (const id of ['wired', 'partners']) {
      fireEvent.click(node(id));
      for (const member of members) expect(node(member.id)).toHaveTextContent(member.data.label);
      expect(container.querySelectorAll('[data-edge-id]')).toHaveLength(1);
    }
    fireEvent.click(button('返回全图'));
    fireEvent.click(node('configured'));
    expect(container.querySelectorAll('[data-edge-id]')).toHaveLength(0);
    expect(container.querySelectorAll('[data-arch-association]')).toHaveLength(4);
    for (const member of members) {
      expect(container.querySelector(`[data-arch-association="${member.id}"]`)).toHaveTextContent(member.data.label);
    }
    expect(container.querySelector('[data-arch-association="peer-0"]')).toHaveTextContent('192.0.2.1:8443');
    fireEvent.click(button('返回全图'));
    expect(button('链路探索')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('toggle-layer-partners')).toHaveAttribute('aria-expanded', 'false');
    expect(node('peer-0')).toBeNull();
    expect(screen.queryByText('草稿未发布')).not.toBeInTheDocument();
    expect(apiFetchMock.mock.calls.some(([url]) => url.endsWith('/draft'))).toBe(false);
  });

  it('shows every link, highlights direct calls on hover and preserves the graph through exploration and saving', async () => {
    const nodes: ArchGraphNode[] = ['abcde', 'fgh'].flatMap((branch, i) =>
      [...branch].map((id, j): ArchGraphNode => ({
        id, type: j === 0 ? 'load_balancer' : 'service', position: { x: i * 500, y: j * 220 }, data: { label: id },
      })),
    );
    const all = ['ab', 'ac', 'bc', 'cd', 'ce', 'de', 'fg', 'fh', 'gh'];
    const edges = all.map(id => ({ id, source: id[0], target: id[1] }));
    const system = { id: 'demo', name: '支付架构', code: 'PAY', can_edit: true, draft_revision: 1, published_version: 1 };
    const saves: ArchGraphData[] = [];
    apiFetchMock.mockImplementation(async (url: string, options?: RequestInit) => {
      if (url.endsWith('/draft')) saves.push(JSON.parse(String(options?.body)).graph);
      if (url.endsWith('/canvas') || url.endsWith('/draft')) return { system, draft_graph: { nodes, edges } };
      return [];
    });
    const { container } = render(<QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={['/architecture/demo']}>
        <Routes><Route path="/architecture/:systemId" element={<ArchitectureStudioPage />} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>);
    const node = (id: string) => container.querySelector(`[data-node-id="${id}"]`)!;
    const visible = (state?: string) => Array.from(
      container.querySelectorAll(state ? `[data-edge-id][data-highlight="${state}"]` : '[data-edge-id]'),
      el => el.getAttribute('data-edge-id'),
    ).sort();
    const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
    await screen.findByTestId('reconnect');
    expect(visible()).toEqual(all);
    expect(container.querySelector('[data-edge-id][data-highlight]')).toBeNull();
    for (const id of ['a', 'c']) {
      fireEvent.mouseEnter(node(id));
      expect(visible()).toEqual(all);
      expect(visible('highlighted')).toEqual(all.filter(edge => edge.includes(id)));
      expect(visible('dimmed')).toEqual(all.filter(edge => !edge.includes(id)));
      expect(screen.queryByText('节点属性与详情')).not.toBeInTheDocument();
      fireEvent.mouseLeave(node(id));
      expect(visible()).toEqual(all);
      expect(container.querySelector('[data-edge-id][data-highlight]')).toBeNull();
    }
    fireEvent.click(node('c'));
    expect(screen.getByText('节点属性与详情')).toBeInTheDocument();
    click('流动');
    expect(visible()).toEqual(all);
    click('静止');
    expect(visible()).toEqual(all);
    click('链路探索');
    fireEvent.click(node('c'));
    click('1 层');
    expect(visible()).toEqual(['ac', 'bc', 'cd', 'ce']);
    click('链路探索');
    expect(visible()).toEqual(all);
    expect(saves).toHaveLength(0);
    click('保存草稿');
    await waitFor(() => expect(saves).toHaveLength(1));
    expect(saves[0]).toMatchObject({ nodes, edges });
  });

  it('skips autosave after a clean undo and preserves a manual reconnection over computed ports', async () => {
    const nodes = ['a', 'b', 'c'].map((id, i) => ({ id, type: 'service', position: { x: i * 250, y: 0 }, data: { label: id } }));
    const edge = { id: 'link', source: 'a', target: 'b', data: { protocol: 'HTTP', bendOffset: 100 } };
    const system = { id: 'demo', name: 'Test', can_edit: true, draft_revision: 1, published_version: 1 };
    const saves: ArchGraphData[] = [];
    apiFetchMock.mockImplementation(async (url: string, options?: RequestInit) => {
      if (url.endsWith('/draft')) saves.push(JSON.parse(String(options?.body)).graph);
      if (url.endsWith('/canvas') || url.endsWith('/draft')) {
        return { system, draft_graph: saves.at(-1) || { nodes, edges: [edge] } };
      }
      return [];
    });
    vi.stubGlobal('Worker', class {
      onmessage?: (event: unknown) => void;
      postMessage() {
        this.onmessage?.({ data: { graph: {
          nodes, edges: [{ ...edge, sourceHandle: 'right', targetHandle: 'left', data: { protocol: 'HTTP' } }],
        } } });
      }
      terminate() {}
    });
    try {
      render(
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter initialEntries={['/architecture/demo']}>
            <Routes><Route path="/architecture/:systemId" element={<ArchitectureStudioPage />} /></Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
      await screen.findByTestId('reconnect');
      const optimize = screen.getByRole('button', { name: '仅优化连线' });
      expect(optimize).not.toHaveAttribute('aria-pressed');
      expect(screen.getByRole('button', { name: '优化布局' })).not.toHaveAttribute('aria-pressed');
      expect(screen.getByRole('button', { name: '正交' })).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getByRole('button', { name: '曲线' })).toHaveAttribute('aria-pressed', 'false');
      fireEvent.click(optimize);
      expect(screen.getByText('草稿未发布')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: '撤销上次优化' }));
      expect(screen.queryByText('草稿未发布')).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId('pane'));
      await act(async () => {});
      expect(saves).toHaveLength(0);
      fireEvent.click(optimize);
      fireEvent.click(screen.getByTestId('reconnect'));
      fireEvent.click(screen.getByTestId('pane'));
      await waitFor(() => expect(saves).toHaveLength(1));
      expect(saves[0].edges).toEqual([{
        id: 'link', source: 'a', target: 'c', sourceHandle: 'right', targetHandle: 'top', data: { protocol: 'HTTP' },
      }]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps edits made during a save and never adopts a newer revision behind an unsaved draft', async () => {
    const client = new QueryClient();
    const system = { id: 'demo', name: 'Test', can_edit: true, draft_revision: 1, published_version: 1 };
    const nodes = ['a', 'b', 'c'].map((id, i) => ({ id, type: 'service', position: { x: i * 250, y: 0 }, data: { label: id } }));
    const graph = { nodes, edges: [{ id: 'link', source: 'a', target: 'b', data: {} }] };
    const canvas = { system, draft_graph: graph, published_graph: graph };
    const writes: { graph: ArchGraphData; expected_draft_revision: number }[] = [];
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    apiFetchMock.mockImplementation(async (url: string, options?: RequestInit) => {
      if (url.endsWith('/canvas')) return canvas;
      if (!url.endsWith('/draft')) return [];
      const body = JSON.parse(String(options?.body));
      writes.push(body);
      if (writes.length === 1) await pending;
      return { ...canvas, system: { ...system, draft_revision: body.expected_draft_revision + 1 }, draft_graph: body.graph };
    });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/architecture/demo']}>
          <Routes><Route path="/architecture/:systemId" element={<ArchitectureStudioPage />} /></Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await screen.findByTestId('reconnect');
    const save = screen.getByRole('button', { name: '保存草稿' });
    fireEvent.click(save);
    await waitFor(() => expect(writes).toHaveLength(1));
    fireEvent.click(screen.getByTestId('reconnect'));
    await act(async () => finish());
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(screen.getByText('已发布视图'));
    fireEvent.click(screen.getByText('工作草稿'));
    await act(async () => {
      client.setQueryData(['arch-canvas', 'demo'], { ...canvas, system: { ...system, draft_revision: 3 } });
    });
    expect(screen.getByText('草稿未发布')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('pane'));
    await waitFor(() => expect(writes).toHaveLength(2));
    expect(writes[1].expected_draft_revision).toBe(2);
    expect(writes[1].graph.edges[0].target).toBe('c');
  });

  it('adds custom external nodes and opens clickable export actions above the studio canvas', async () => {
    const system = {
      id: 'sys-1',
      code: 'eticket',
      name: '订单中心系统',
      description: '',
      owner_username: 'alice',
      collaborators: [],
      draft_revision: 1,
      published_version: 0,
      has_unpublished_changes: false,
      can_edit: true,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    };
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/v2/architecture/systems') return [system];
      if (path === '/api/v2/architecture/systems/sys-1/canvas') {
        return {
          system,
          draft_graph: { nodes: [], edges: [] },
          published_graph: null,
          pending_release_tasks: [],
          latest_version: null,
        };
      }
      if (path === '/api/v2/architecture/pool') {
        return {
          hosts: [],
          middlewares: [],
          storages: [],
          externals: [],
          summary: {
            host_total: 0,
            host_available: 0,
            mw_total: 0,
            mw_shared: 0,
            mw_available: 0,
            storage_total: 0,
            external_total: 0,
            external_available: 0,
            missing_count: 0,
          },
        };
      }
      return [];
    });
    apiFetchBlobMock.mockImplementation(() => new Promise(() => {}));

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/architecture/sys-1']}>
          <Routes>
            <Route path="/architecture/:systemId" element={<ArchitectureStudioPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const addExternalButton = await screen.findByRole('button', { name: /^外部系统$/ });
    expect(container.querySelector('header')).toHaveClass('relative', 'z-30');
    fireEvent.click(addExternalButton);
    await waitFor(() => expect(container.querySelector('[data-testid="arch-canvas"] [data-node-type="external"]')).toBeInTheDocument());
    const externalCanvasNode = container.querySelector('[data-testid="arch-canvas"] [data-node-type="external"]')!;
    expect(externalCanvasNode).toHaveTextContent('外部系统');
    expect(externalCanvasNode).toHaveAttribute('data-direction', 'downstream');
    expect(externalCanvasNode).toHaveAttribute('data-peer-ips', '[]');
    expect(externalCanvasNode).toHaveAttribute('data-peer-ports', '[]');

    fireEvent.click(screen.getByRole('button', { name: /^导出$/ }));
    expect(screen.getByRole('menu')).toHaveClass('z-40');
    expect(screen.getByRole('menuitem', { name: '导出 PNG' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: '导出 SVG' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: '导出 PDF' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('menuitem', { name: '导出 PNG' }));
    expect(exportArchPngMock).toHaveBeenCalledWith(expect.any(Array), expect.any(Array), '订单中心系统', 'eticket-arch.png', 'orthogonal', undefined);

    fireEvent.click(screen.getByRole('button', { name: /^导出$/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: '导出 SVG' }));
    expect(downloadTextFileMock).toHaveBeenCalledWith(expect.stringContaining('<svg'), 'eticket-arch.svg', 'image/svg+xml');

    fireEvent.click(screen.getByRole('button', { name: /^导出$/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: '导出 PDF' }));
    await waitFor(() => expect(apiFetchBlobMock).toHaveBeenCalledWith(
      '/api/v2/architecture/systems/sys-1/export-pdf',
      expect.objectContaining({ method: 'POST' }),
    ));
  });

  it('supports linked registered systems on ExternalNode hover/jump, inspector service picker, and ?focusService targeting', async () => {
    const onNav = vi.fn();
    const { container: extContainer } = render(
      <ReactFlowProvider>
        <ExternalNode
          {...({
            id: 'ext-linked-1',
            selected: false,
            data: {
              label: '支付核心',
              linked_system_id: 'sys-pay',
              linked_service_ids: ['svc-pay-1', 'svc-pay-2'],
              peer_ips: ['10.66.1.8'],
              peer_ports: ['8443'],
              _onNavigateSystem: onNav,
              resolved: {
                has_missing: false,
                linked_system: {
                  id: 'sys-pay',
                  code: 'PAY',
                  name: '支付核心',
                  source: 'published',
                  published_version: 2,
                  missing: false,
                  services: [
                    { id: 'svc-pay-1', label: '统一收单服务', bound_host_count: 1, ips: ['10.66.1.8'], missing: false },
                    { id: 'svc-pay-2', label: '清分结算服务', bound_host_count: 0, ips: [], missing: false },
                  ],
                },
              },
            },
          } as any)}
        />
      </ReactFlowProvider>,
    );

    expect(screen.getByText('关联系统 · PAY')).toBeInTheDocument();
    expect(screen.getByText('2 个')).toBeInTheDocument();
    fireEvent.click(extContainer.querySelector('[data-arch-jump-btn="true"]')!);
    expect(onNav).toHaveBeenCalledWith('sys-pay', undefined, false);

    fireEvent.mouseEnter(extContainer.querySelector('[data-arch-hover-trigger="true"]')!);
    expect(screen.getByText('已发布 v2')).toBeInTheDocument();
    expect(screen.getByText('10.66.1.8:8443')).toBeInTheDocument();
    const svcBtn = screen.getByText('统一收单服务').closest('button')!;
    fireEvent.pointerDown(svcBtn);
    expect(screen.getByText('统一收单服务')).toBeInTheDocument();
    fireEvent.click(svcBtn);
    expect(onNav).toHaveBeenCalledWith('sys-pay', 'svc-pay-1', false);

    // Inspector drawer fetches target services and toggles linked_service_ids
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/v2/architecture/systems/sys-pay/services') {
        return {
          system_id: 'sys-pay',
          system_code: 'PAY',
          system_name: '支付核心',
          source: 'published',
          published_version: 2,
          services: [
            { id: 'svc-pay-1', label: '统一收单服务', bound_host_count: 1, ips: ['10.66.1.8'] },
            { id: 'svc-pay-2', label: '清分结算服务', bound_host_count: 0, ips: [] },
          ],
        };
      }
      return [];
    });

    const onUpdateNodeData = vi.fn();
    render(
      <ArchInspectorDrawer
        selectedNode={{
          id: 'ext-linked-2',
          type: 'external',
          position: { x: 0, y: 0 },
          data: {
            label: '支付核心',
            linked_system_id: 'sys-pay',
            linked_service_ids: [],
          },
        }}
        selectedEdge={null}
        canEdit
        availableHosts={[]}
        currentSystemId="sys-order"
        allSystems={[
          { id: 'sys-order', code: 'ORDER', name: '订单中心', description: '', owner_username: 'a', collaborators: [], draft_revision: 1, published_version: 0, has_unpublished_changes: false, can_edit: true, created_at: '', updated_at: '' },
          { id: 'sys-pay', code: 'PAY', name: '支付核心', description: '', owner_username: 'a', collaborators: [], draft_revision: 1, published_version: 2, has_unpublished_changes: false, can_edit: true, created_at: '', updated_at: '' },
        ]}
        onNavigateSystem={onNav}
        onUpdateNodeData={onUpdateNodeData}
        onBindHost={vi.fn()}
        onUnbindHost={vi.fn()}
        onDeleteNode={vi.fn()}
        onUpdateEdge={vi.fn()}
        onDeleteEdge={vi.fn()}
        onToggleMiddlewareMode={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByText('清分结算服务')).toBeInTheDocument());
    fireEvent.click(screen.getByText('清分结算服务'));
    expect(onUpdateNodeData).toHaveBeenCalledWith(
      'ext-linked-2',
      expect.objectContaining({
        linked_system_id: 'sys-pay',
        linked_service_ids: ['svc-pay-2'],
      }),
    );
  });

  it('centers SVG text inside compact measured node heights, clips long CJK labels, and enforces readonly linked preview mode', async () => {
    const svg = buildArchSvgString(
      [
        {
          id: 'ext-compact',
          type: 'external',
          position: { x: 0, y: 0 },
          measured: { width: 156, height: 46 },
          data: { label: '超长中文外部合作方渠道清算网关系统名称' },
        },
        {
          id: 'svc-compact',
          type: 'service',
          position: { x: 260, y: 0 },
          measured: { width: 164, height: 66 },
          data: {
            label: '核心交易联机清分服务',
            resolved: { hosts: [{ id: 'c1', resource_type: 'container', service_ip: '19.17.1.1', setmeal: '2C9G' }] },
          },
        },
      ],
      [
        { id: 'e-cjk', source: 'ext-compact', target: 'svc-compact', sourceHandle: 'right', targetHandle: 'left', label: '跨中心实时同步' },
      ],
      '文字防错位导出验证',
    );

    // Compact 46px ExternalNode: icon/text vertically centered inside [0, 46], never at y=48
    expect(svg).toContain('clip-path="url(#arch-card-clip-0)"');
    expect(svg).toContain('y="32.5" font-size="11.5"');
    expect(svg).not.toContain('y="48"');
    // Long CJK title truncated with ellipsis so it fits inside 156px card width
    expect(svg).toContain('…');
    expect(svg).not.toContain('超长中文外部合作方渠道清算网关系统名称');
    // CJK edge label width > 70px
    expect(svg).toContain('>跨中心实时同步</text>');

    // Readonly linked preview locks editing for systems the user does not own/edit (can_edit=false)
    const targetSys = {
      id: 'sys-pay',
      code: 'pay',
      name: '支付核心',
      description: '',
      owner_username: 'bob',
      collaborators: [],
      draft_revision: 1,
      published_version: 1,
      has_unpublished_changes: false,
      can_edit: false,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    };
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/v2/architecture/systems' || path === '/api/v2/architecture/systems/linkable') return [targetSys];
      if (path === '/api/v2/architecture/systems/sys-pay/canvas') {
        const g = {
          nodes: [{ id: 'svc-pay-1', type: 'service', position: { x: 100, y: 100 }, data: { label: '统一收单服务', resolved: { hosts: [] } } }],
          edges: [],
        };
        return { system: targetSys, draft_graph: g, published_graph: g, pending_release_tasks: [], latest_version: { version_no: 1, release_batch: '', summary: 'v1', published_by: 'bob', published_at: '' } };
      }
      return { hosts: [], containers: [], middlewares: [], storages: [], externals: [], summary: { host_total: 0, host_available: 0, mw_total: 0, mw_shared: 0, mw_available: 0, storage_total: 0, external_total: 0, external_available: 0, missing_count: 0 } };
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { unmount } = render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/architecture/sys-pay?readonly=1&focusService=svc-pay-1']}>
          <Routes>
            <Route path="/architecture/:systemId" element={<ArchitectureStudioPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(await screen.findByText('临时关联跳转 · 只读浏览')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /保存草稿/ })).not.toBeInTheDocument();
    expect(screen.queryByText('拓扑结构组件')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByDisplayValue('统一收单服务')).toBeDisabled());
    unmount();

    // When the linked system IS editable by the current user (can_edit=true), keep full editing capability
    const ownSys = { ...targetSys, owner_username: 'alice', can_edit: true };
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/v2/architecture/systems' || path === '/api/v2/architecture/systems/linkable') return [ownSys];
      if (path === '/api/v2/architecture/systems/sys-pay/canvas') {
        const g = {
          nodes: [{ id: 'svc-pay-1', type: 'service', position: { x: 100, y: 100 }, data: { label: '统一收单服务', resolved: { hosts: [] } } }],
          edges: [],
        };
        return { system: ownSys, draft_graph: g, published_graph: g, pending_release_tasks: [], latest_version: { version_no: 1, release_batch: '', summary: 'v1', published_by: 'alice', published_at: '' } };
      }
      return { hosts: [], containers: [], middlewares: [], storages: [], externals: [], summary: { host_total: 0, host_available: 0, mw_total: 0, mw_shared: 0, mw_available: 0, storage_total: 0, external_total: 0, external_available: 0, missing_count: 0 } };
    });

    const qc2 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc2}>
        <MemoryRouter initialEntries={['/architecture/sys-pay?readonly=1&focusService=svc-pay-1']}>
          <Routes>
            <Route path="/architecture/:systemId" element={<ArchitectureStudioPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(await screen.findByRole('button', { name: /保存草稿/ })).toBeInTheDocument();
    expect(screen.queryByText('临时关联跳转 · 只读浏览')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByDisplayValue('统一收单服务')).not.toBeDisabled());
  });

  it('allows editing system code and aliases in ArchitectureHomePage edit sheet', async () => {
    let putPayload: Record<string, unknown> | null = null;
    apiFetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/api/v2/architecture/systems' && (!init?.method || init.method === 'GET')) {
        return [{
          id: 'asys_edit_1',
          code: 'order_api',
          name: '订单中心系统',
          aliases: ['客票系统', 'eticket'],
          description: '核心客票链路',
          owner_username: 'alice',
          collaborators: ['bob'],
          draft_revision: 1,
          published_version: 1,
          has_unpublished_changes: false,
          can_edit: true,
          created_at: '2026-01-01T00:00:00Z',
          updated_at: '2026-01-01T00:00:00Z',
        }];
      }
      if (path === '/api/v2/architecture/systems/asys_edit_1' && init?.method === 'PUT') {
        putPayload = JSON.parse(String(init.body || '{}'));
        return {
          id: 'asys_edit_1',
          code: String(putPayload?.code || 'order_api'),
          name: String(putPayload?.name || '订单中心系统'),
          aliases: (putPayload?.aliases as string[]) || [],
          description: String(putPayload?.description || ''),
          owner_username: 'alice',
          collaborators: (putPayload?.collaborators as string[]) || [],
          draft_revision: 1,
          published_version: 1,
          has_unpublished_changes: false,
          can_edit: true,
          created_at: '2026-01-01T00:00:00Z',
          updated_at: '2026-01-01T00:00:00Z',
        };
      }
      return [];
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <ArchitectureHomePage />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const editBtn = await screen.findByTitle('编辑系统与协作者');
    fireEvent.click(editBtn);

    const codeInput = await screen.findByDisplayValue('order_api');
    const aliasesInput = screen.getByDisplayValue('客票系统, eticket');

    fireEvent.change(codeInput, { target: { value: 'order_api_new' } });
    fireEvent.change(aliasesInput, { target: { value: '订单中心，客票二期、eticket' } });
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }));

    await waitFor(() => expect(putPayload).not.toBeNull());
    expect(putPayload).toMatchObject({
      code: 'order_api_new',
      name: '订单中心系统',
      aliases: ['订单中心', '客票二期', 'eticket'],
      description: '核心客票链路',
      collaborators: ['bob'],
    });
  });

  it('restricts pool asset deletion to admins and blocks deleting allocated assets', async () => {
    const deleteCalls: string[] = [];
    const buildPoolResponse = (canDelete: boolean) => ({
      hosts: [
        {
          id: 'h-free', ciid: 'CI-FREE', host_name: 'vm-free-01', manage_ip: '10.99.1.1', service_ip: '10.88.1.1',
          setmeal: '8C16G', owner_system_id: 'asys_1', owner_system_name: '订单中心系统',
          allocation_mode: 'exclusive', shared_system_ids: [], can_share: true, can_delete: canDelete, status: 'active',
          allocated_to: [], allocated_systems: [], reference_count: 0, is_allocated: false,
        },
        {
          id: 'h-used', ciid: 'CI-USED', host_name: 'vm-used-01', manage_ip: '10.99.1.2', service_ip: '10.88.1.2',
          setmeal: '8C16G', owner_system_id: 'asys_1', owner_system_name: '订单中心系统',
          allocation_mode: 'exclusive', shared_system_ids: [], can_share: true, can_delete: canDelete, status: 'active',
          allocated_to: [{ system_id: 'asys_1', system_name: '订单中心系统', node_id: 'n1', node_label: '订单服务', usage_kind: 'service' }],
          allocated_systems: [{ id: 'asys_1', name: '订单中心系统' }], reference_count: 1, is_allocated: true,
        },
      ],
      containers: [],
      middlewares: [],
      storages: [],
      externals: [],
      filtered_counts: { hosts: 2, containers: 0, middlewares: 0, storages: 0, externals: 0 },
      pagination: { kind: 'hosts', page: 1, page_size: 20, total: 2, total_pages: 1 },
      summary: { host_total: 2, host_shared: 0, host_available: 1, container_total: 0, container_available: 0, mw_total: 0, mw_shared: 0, mw_available: 0, storage_total: 0, external_total: 0, external_available: 0, missing_count: 0 },
    });

    apiFetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/api/v2/architecture/systems') {
        return [{
          id: 'asys_1', code: 'eticket', name: '订单中心系统', description: '',
          owner_username: 'alice', collaborators: [], draft_revision: 1, published_version: 1,
          has_unpublished_changes: false, can_edit: true, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
        }];
      }
      if (path.startsWith('/api/v2/architecture/pool?')) {
        return buildPoolResponse(mockAuthState.isAdmin);
      }
      if (init?.method === 'DELETE') {
        deleteCalls.push(path);
        return { deleted: 'h-free', kind: 'host' };
      }
      return [];
    });

    // Non-admin user: delete button is hidden
    const qc1 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { unmount } = render(
      <QueryClientProvider client={qc1}>
        <MemoryRouter>
          <ArchitectureHomePage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getByText('全局生产资源池')).toBeInTheDocument());
    fireEvent.click(screen.getByText('全局生产资源池'));
    await waitFor(() => expect(screen.getByText('vm-free-01')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: '删除' })).not.toBeInTheDocument();
    unmount();

    // Admin user: allocated asset blocks delete confirm; unallocated asset deletes via API
    mockAuthState.isAdmin = true;
    mockAuthState.permissions = ['*'];
    const qc2 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc2}>
        <MemoryRouter>
          <ArchitectureHomePage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getByText('全局生产资源池')).toBeInTheDocument());
    fireEvent.click(screen.getByText('全局生产资源池'));
    await waitFor(() => expect(screen.getByText('vm-used-01')).toBeInTheDocument());

    const deleteBtns = screen.getAllByRole('button', { name: '删除' });
    expect(deleteBtns).toHaveLength(2);

    // Click delete on allocated host -> confirm button disabled with hint
    fireEvent.click(deleteBtns[1]);
    await waitFor(() => expect(screen.getByText('确认删除资源')).toBeInTheDocument());
    expect(screen.getByText(/仍在系统「订单中心系统」的架构图中使用/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '确认删除' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));

    // Click delete on free host -> executes DELETE
    fireEvent.click(screen.getAllByRole('button', { name: '删除' })[0]);
    await waitFor(() => expect(screen.getByText('确认删除资源')).toBeInTheDocument());
    const confirmBtn = screen.getByRole('button', { name: '确认删除' });
    expect(confirmBtn).not.toBeDisabled();
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(deleteCalls).toContain('/api/v2/architecture/pool/hosts/h-free'));
  });

  it('allows owner/admin to edit imported external systems in pool manager and inspector drawer', async () => {
    let putExtPayload: Record<string, unknown> | null = null;
    apiFetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/api/v2/architecture/systems') {
        return [{
          id: 'asys_1', code: 'eticket', name: '订单中心系统', description: '',
          owner_username: 'alice', collaborators: [], draft_revision: 1, published_version: 1,
          has_unpublished_changes: false, can_edit: true, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
        }];
      }
      if (path.startsWith('/api/v2/architecture/pool?')) {
        return {
          hosts: [],
          containers: [],
          middlewares: [],
          storages: [],
          externals: [
            {
              id: 'ext_1', owner_system_id: 'asys_1', owner_system_name: '订单中心系统',
              peer_system_name: '网联网关', direction: 'downstream',
              peer_ips: ['10.200.1.10'], peer_ports: ['8443'],
              allocation_mode: 'exclusive', can_edit: true, can_delete: false, status: 'active',
              allocated_to: [], allocated_systems: [], is_allocated: false,
            },
            {
              id: 'ext_2', owner_system_id: 'asys_other', owner_system_name: '其他系统',
              peer_system_name: '只读外部系统', direction: 'upstream',
              peer_ips: ['10.200.2.10'], peer_ports: ['443'],
              allocation_mode: 'exclusive', can_edit: false, can_delete: false, status: 'active',
              allocated_to: [], allocated_systems: [], is_allocated: false,
            },
          ],
          filtered_counts: { hosts: 0, containers: 0, middlewares: 0, storages: 0, externals: 2 },
          pagination: { kind: 'externals', page: 1, page_size: 20, total: 2, total_pages: 1 },
          summary: { host_total: 0, host_shared: 0, host_available: 0, container_total: 0, container_available: 0, mw_total: 0, mw_shared: 0, mw_available: 0, storage_total: 0, external_total: 2, external_available: 2, missing_count: 0 },
        };
      }
      if (path === '/api/v2/architecture/pool/externals/ext_1' && init?.method === 'PUT') {
        putExtPayload = JSON.parse(String(init.body || '{}'));
        return {
          id: 'ext_1', owner_system_id: 'asys_1', owner_system_name: '订单中心系统',
          ...putExtPayload, allocation_mode: 'exclusive', can_edit: true, can_delete: false, status: 'active',
        };
      }
      return [];
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { unmount } = render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <ArchitectureHomePage />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(screen.getByText('全局生产资源池')).toBeInTheDocument());
    fireEvent.click(screen.getByText('全局生产资源池'));
    fireEvent.click(await screen.findByText('外部系统 (2)'));
    await waitFor(() => expect(screen.getByText('网联网关')).toBeInTheDocument());

    // Only ext_1 (can_edit: true) shows edit button; ext_2 (can_edit: false) does not
    const editButtons = screen.getAllByRole('button', { name: '编辑' });
    expect(editButtons).toHaveLength(1);
    fireEvent.click(editButtons[0]);

    await waitFor(() => expect(screen.getByText('编辑外部系统信息')).toBeInTheDocument());
    fireEvent.change(screen.getByDisplayValue('网联网关'), { target: { value: '网联清算新前置' } });
    fireEvent.change(screen.getByDisplayValue('10.200.1.10'), { target: { value: '10.200.1.10, 10.200.1.11' } });
    fireEvent.change(screen.getByDisplayValue('8443'), { target: { value: '8443, 9443' } });
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }));

    await waitFor(() => expect(putExtPayload).not.toBeNull());
    expect(putExtPayload).toEqual({
      peer_system_name: '网联清算新前置',
      direction: 'downstream',
      peer_ips: ['10.200.1.10', '10.200.1.11'],
      peer_ports: ['8443', '9443'],
    });
    unmount();

    // Inspector drawer inline editing for imported external node
    const onUpdateExternal = vi.fn().mockResolvedValue({});
    render(
      <ArchInspectorDrawer
        selectedNode={{
          id: 'ext-node-1',
          type: 'external',
          position: { x: 0, y: 0 },
          data: {
            label: '网联网关',
            external_id: 'ext_1',
            resolved: {
              external: {
                id: 'ext_1',
                owner_system_id: 'asys_1',
                peer_system_name: '网联网关',
                direction: 'downstream',
                peer_ips: ['10.200.1.10'],
                peer_ports: ['8443'],
                allocation_mode: 'exclusive',
                status: 'active',
              },
            },
          },
        }}
        selectedEdge={null}
        canEdit
        availableHosts={[]}
        onUpdateNodeData={vi.fn()}
        onBindHost={vi.fn()}
        onUnbindHost={vi.fn()}
        onDeleteNode={vi.fn()}
        onUpdateEdge={vi.fn()}
        onDeleteEdge={vi.fn()}
        onToggleMiddlewareMode={vi.fn()}
        onUpdateExternal={onUpdateExternal}
        onClose={vi.fn()}
      />,
    );

    const drawerEditBtn = screen.getByRole('button', { name: '编辑' });
    fireEvent.click(drawerEditBtn);
    const nameInputs = screen.getAllByDisplayValue('网联网关');
    fireEvent.change(nameInputs[nameInputs.length - 1], { target: { value: '网联二期' } });
    fireEvent.change(screen.getByDisplayValue('10.200.1.10'), { target: { value: '10.200.1.20' } });
    fireEvent.change(screen.getByDisplayValue('8443'), { target: { value: '18443' } });
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }));

    await waitFor(() => expect(onUpdateExternal).toHaveBeenCalledWith('ext_1', {
      peer_system_name: '网联二期',
      direction: 'downstream',
      peer_ips: ['10.200.1.20'],
      peer_ports: ['18443'],
    }));
  });

  it('searches, filters, sorts, highlights aliases, and switches between list and card views on ArchitectureHomePage', async () => {
    window.localStorage.removeItem('arch.home.viewMode');
    const mockSystems = [
      {
        id: 'sys_a',
        code: 'order_api',
        name: '订单中心系统',
        aliases: ['客票平台', '票务'],
        description: '核心订单中心服务',
        owner_username: 'alice',
        collaborators: ['bob'],
        draft_revision: 2,
        published_version: 3,
        has_unpublished_changes: true,
        can_edit: true,
        pending_release_count: 1,
        latest_pending_release: {
          id: 't1',
          week_key: '2026-W50',
          release_date: '2026-12-10',
          status: 'pending',
          llm_impact_level: 'high',
          llm_summary: '新增清算前置节点',
        },
        stats: { node_count: 12, host_count: 5, container_count: 2, middleware_count: 3, missing_count: 1 },
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-18T10:00:00Z',
      },
      {
        id: 'sys_b',
        code: 'clear',
        name: '清分结算平台',
        aliases: ['清分中心'],
        description: '日终资金清分',
        owner_username: 'charlie',
        collaborators: [],
        draft_revision: 1,
        published_version: 0,
        has_unpublished_changes: false,
        can_edit: false,
        pending_release_count: 0,
        latest_pending_release: null,
        stats: { node_count: 4, host_count: 2, container_count: 0, middleware_count: 1, missing_count: 0 },
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-17T10:00:00Z',
      },
    ];
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path.includes('/api/v2/architecture/release-tasks')) return [];
      if (path.includes('/api/v2/architecture/systems')) return mockSystems;
      return [];
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/architecture']}>
          <ArchitectureHomePage />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    // Defaults to compact table list view
    expect(await screen.findByText('订单中心系统')).toBeInTheDocument();
    expect(screen.getByRole('table')).toBeInTheDocument();
    expect(screen.getByText('清分结算平台')).toBeInTheDocument();

    // Multi-field search by alias + collaborator with hit hint
    const searchInput = screen.getByLabelText('搜索业务系统');
    fireEvent.change(searchInput, { target: { value: '票务 bob' } });
    expect(screen.getByText(/别名：/)).toBeInTheDocument();
    expect(screen.getByText(/协作者：/)).toBeInTheDocument();
    expect(screen.queryByText('清分结算平台')).not.toBeInTheDocument();

    // Clear button restores all items
    fireEvent.click(screen.getByRole('button', { name: /清空 \(1\/2\)/ }));
    expect(screen.getByText('清分结算平台')).toBeInTheDocument();

    // Status filter & owner filter (NativeSelect uses Radix Select button)
    if (!HTMLElement.prototype.scrollIntoView) {
      HTMLElement.prototype.scrollIntoView = vi.fn();
    }
    fireEvent.keyDown(screen.getByLabelText('按状态筛选'), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: '有未发布草稿' }));
    expect(screen.getByText('订单中心系统')).toBeInTheDocument();
    expect(screen.queryByText('清分结算平台')).not.toBeInTheDocument();

    fireEvent.keyDown(screen.getByLabelText('按状态筛选'), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: '全部状态' }));
    fireEvent.keyDown(screen.getByLabelText('按负责人筛选'), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: 'charlie (1)' }));
    expect(screen.queryByText('订单中心系统')).not.toBeInTheDocument();
    expect(screen.getByText('清分结算平台')).toBeInTheDocument();

    // Empty search result offers clear action
    fireEvent.change(searchInput, { target: { value: '不存在的系统' } });
    expect(screen.getByText('没有匹配的业务系统')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '清空筛选条件' }));
    expect(screen.getByText('订单中心系统')).toBeInTheDocument();

    // Switch to card view and persist preference
    fireEvent.click(screen.getByRole('button', { name: '卡片' }));
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(window.localStorage.getItem('arch.home.viewMode')).toBe('cards');
    window.localStorage.removeItem('arch.home.viewMode');
  });
});
