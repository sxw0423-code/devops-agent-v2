import { useState } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ConfirmDialog } from './ConfirmDialog';
import { Sheet } from './primitives';

describe('ConfirmDialog', () => {
  it('portals a labelled, centered dialog and traps and restores keyboard focus', () => {
    function Example() {
      const [open, setOpen] = useState(false);
      return <>
        <button onClick={() => setOpen(true)}>操作</button>
        <ConfirmDialog open={open} title="删除配置" description="无法撤销" targetLabel="demo"
          onCancel={() => setOpen(false)} onConfirm={() => setOpen(false)}>
          <input aria-label="备注" />
        </ConfirmDialog>
      </>;
    }
    render(<Example />);
    const trigger = screen.getByText('操作');
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = screen.getByRole('alertdialog', { name: '删除配置', description: 'demo 无法撤销' });
    expect(dialog.parentElement).toBe(document.body);
    expect(dialog).toHaveClass('items-center', 'justify-center', 'z-[90]');
    expect(dialog).toHaveTextContent('demo');
    const close = within(dialog).getByLabelText('关闭');
    expect(close).toHaveFocus();
    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true });
    expect(screen.getByText('确认')).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: 'Tab' });
    expect(close).toHaveFocus();
    fireEvent.click(close);
    expect(trigger).toHaveFocus();
  });

  it('locks every dismissal path and repeat submission while loading', () => {
    const cancel = vi.fn();
    const confirm = vi.fn();
    render(<ConfirmDialog open title="删除配置" loading loadingLabel="正在删除" onCancel={cancel} onConfirm={confirm} />);
    const dialog = screen.getByRole('alertdialog');
    for (const button of within(dialog).getAllByRole('button')) {
      expect(button).toBeDisabled();
      fireEvent.click(button);
    }
    expect(dialog).toHaveTextContent('正在删除');
    fireEvent.click(dialog);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(cancel).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });

  it('keeps Escape on the top layer even while disabled, then restores focus to the sheet', () => {
    const close = vi.fn();
    function Example({ loading }: { loading: boolean }) {
      const [open, setOpen] = useState(false);
      return <>
        <Sheet open title="详情" onClose={close}>
          <button onClick={() => setOpen(true)}>删除</button>
        </Sheet>
        <ConfirmDialog open={open} loading={loading} title="删除配置" onCancel={() => setOpen(false)} onConfirm={vi.fn()} />
      </>;
    }
    const view = render(<Example loading />);
    const trigger = screen.getByText('删除');
    trigger.focus();
    fireEvent.click(trigger);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    view.rerender(<Example loading={false} />);
    expect(fireEvent.keyDown(window, { key: 'Escape' })).toBe(false);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(trigger).toHaveFocus();
    expect(close).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('locks sheet backdrop, close and Escape during save', () => {
    const close = vi.fn();
    render(<Sheet open title="任务" closeDisabled onClose={close}>表单</Sheet>);
    fireEvent.click(screen.getByRole('dialog'));
    fireEvent.click(screen.getByLabelText('关闭'));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(close).not.toHaveBeenCalled();
  });
});
