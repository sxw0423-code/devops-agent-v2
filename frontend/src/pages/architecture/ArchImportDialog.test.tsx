import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createEvent, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ArchSystem } from '@/api/types';
import { ArchImportDialog } from './ArchImportDialog';

const toastErrorMock = vi.fn();

vi.mock('sonner', () => ({
  toast: {
    error: (...args: unknown[]) => toastErrorMock(...args),
    success: vi.fn(),
  },
}));

const SYSTEMS: ArchSystem[] = [
  {
    id: 'sys-1',
    name: '清算核心',
    code: 'CLEAR',
    can_edit: true,
  } as ArchSystem,
];

function renderDialog(open = true) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ArchImportDialog open={open} onClose={vi.fn()} systems={SYSTEMS} defaultSystemId="sys-1" />
    </QueryClientProvider>,
  );
}

describe('ArchImportDialog drag and drop', () => {
  beforeEach(() => {
    toastErrorMock.mockReset();
  });

  it('accepts dropped xlsx/csv files and prevents browser default download', () => {
    renderDialog(true);
    const dropZone = screen.getByText('点击选择或拖拽 Excel / CSV 文件').closest('label')!;
    const file = new File(['dummy'], 'ledger-2026.csv', { type: 'text/csv' });

    const dragOverEvent = createEvent.dragOver(dropZone);
    Object.defineProperty(dragOverEvent, 'dataTransfer', {
      value: { files: [file], types: ['Files'], dropEffect: 'none' },
    });
    fireEvent(dropZone, dragOverEvent);
    expect(dragOverEvent.defaultPrevented).toBe(true);

    const dropEvent = createEvent.drop(dropZone);
    Object.defineProperty(dropEvent, 'dataTransfer', {
      value: { files: [file], types: ['Files'] },
    });
    fireEvent(dropZone, dropEvent);

    expect(dropEvent.defaultPrevented).toBe(true);
    expect(screen.getByText('ledger-2026.csv')).toBeTruthy();
    expect(screen.getByText('CSV 对应资源类型')).toBeTruthy();
  });

  it('rejects unsupported file extensions on drop', () => {
    renderDialog(true);
    const dropZone = screen.getByText('点击选择或拖拽 Excel / CSV 文件').closest('label')!;
    const badFile = new File(['hello'], 'notes.pdf', { type: 'application/pdf' });

    const dropEvent = createEvent.drop(dropZone);
    Object.defineProperty(dropEvent, 'dataTransfer', {
      value: { files: [badFile], types: ['Files'] },
    });
    fireEvent(dropZone, dropEvent);

    expect(dropEvent.defaultPrevented).toBe(true);
    expect(toastErrorMock).toHaveBeenCalledWith('仅支持 .xlsx、.xlsm 或 .csv 格式的资源台账文件');
    expect(screen.queryByText('notes.pdf')).toBeNull();
  });

  it('prevents window-level file drop navigation while dialog is open', () => {
    const { unmount } = renderDialog(true);

    const winDrop = new Event('drop', { cancelable: true });
    Object.defineProperty(winDrop, 'dataTransfer', { value: { types: ['Files'] } });
    window.dispatchEvent(winDrop);
    expect(winDrop.defaultPrevented).toBe(true);

    unmount();

    const afterCloseDrop = new Event('drop', { cancelable: true });
    Object.defineProperty(afterCloseDrop, 'dataTransfer', { value: { types: ['Files'] } });
    window.dispatchEvent(afterCloseDrop);
    expect(afterCloseDrop.defaultPrevented).toBe(false);
  });
});
