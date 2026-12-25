import { ReactFlowProvider, type NodeProps } from '@xyflow/react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { MiddlewareNode, StorageNode } from './ArchNodes';

const props = (resolved: NodeProps['data'], trace = true): NodeProps => ({
  id: 'resource', type: resolved.storage ? 'storage' : 'middleware', data: { _trace: trace, resolved },
  draggable: false, dragging: false, selectable: false, deletable: false, selected: false,
  isConnectable: false, positionAbsoluteX: 0, positionAbsoluteY: 0, zIndex: 0,
});

describe('resource cards in chain exploration', () => {
  it('shows the primary address inline and all IPv4 and IPv6 addresses and metadata on hover', () => {
    const middleware = {
      name: '订单缓存', mw_type: 'redis', architecture: '主备', version: '7.2', setmeal: '8C16G',
      endpoints: ['192.0.2.1:6379', '192.0.2.2:6379'], endpoints_v6: ['[2001:db8::1]:6379'],
    };
    const { container, rerender } = render(
      <ReactFlowProvider><MiddlewareNode {...props({ middleware })} /></ReactFlowProvider>,
    );
    expect(container).toHaveTextContent('192.0.2.1:6379');
    expect(container).toHaveTextContent('+2');
    fireEvent.mouseEnter(screen.getByText('192.0.2.1:6379'));
    const popup = document.querySelector('[data-arch-hover-popover]')!;
    for (const field of [...middleware.endpoints, ...middleware.endpoints_v6, '主备', '7.2', '8C16G']) {
      expect(popup).toHaveTextContent(field);
    }
    rerender(<ReactFlowProvider><MiddlewareNode {...props({ middleware }, false)} /></ReactFlowProvider>);
    expect(container).not.toHaveTextContent('192.0.2.1:6379');
    expect(container).toHaveTextContent('2 端点');
  });

  it('keeps middleware details accessible without endpoints and shows full storage paths and mounts', () => {
    const middleware = { name: '消息队列', architecture: '集群', version: '3.6' };
    const storage = {
      nfs_direct_name: '192.0.2.50:/backup', local_dir: '/mnt/backup', nfs_size: '200G', nfs_data_size: '6G',
      mount_hosts: [{ host_name: 'vm-01', service_ip: '192.0.2.31' }],
    };
    render(<ReactFlowProvider>
      <MiddlewareNode {...props({ middleware })} />
      <StorageNode {...props({ storage })} />
    </ReactFlowProvider>);
    fireEvent.mouseEnter(screen.getByText('消息队列'));
    expect(document.querySelector('[data-arch-hover-popover]')).toHaveTextContent('3.6');
    fireEvent.mouseEnter(screen.getByText(storage.nfs_direct_name));
    const popup = document.querySelector<HTMLElement>('[data-arch-hover-popover]')!;
    expect(document.querySelectorAll('[data-arch-hover-popover]')).toHaveLength(1);
    expect(within(popup).getByText(storage.local_dir)).toBeVisible();
    for (const field of [storage.nfs_direct_name, '200G', '6G', 'vm-01', '192.0.2.31']) {
      expect(popup).toHaveTextContent(field);
    }
  });
});
