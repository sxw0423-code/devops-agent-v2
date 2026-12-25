import { transferableAbortController } from 'node:util';
import { useState } from 'react';
import { createMemoryRouter, RouterProvider, useNavigate } from 'react-router-dom';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { NativeSelect } from '../primitives';
import {
  ChipMultiSelect,
  FloatingSaveBar,
  NumberInput,
  SecretInput,
  TagChipInput,
  RouteBlockerBridge,
  UnsavedGuardProvider,
  createSecretValue,
  toSecretPayload,
  useRegisterUnsavedGuard,
  useUnsavedGuardContext,
  validateNumberRange,
  type SecretValue,
} from './index';

describe('form-kit primitives', () => {
  it('retains empty values and disabled options through the NativeSelect compatibility entry', async () => {
    if (!HTMLElement.prototype.scrollIntoView) HTMLElement.prototype.scrollIntoView = vi.fn();
    const change = vi.fn();
    render(
      <NativeSelect value="active" aria-label="筛选状态" onChange={e => change(e.target.value)}>
        <option value="">全部</option>
        <option value="active">启用</option>
        <option value="disabled" disabled>停用</option>
      </NativeSelect>,
    );
    fireEvent.keyDown(screen.getByRole('combobox', { name: '筛选状态' }), { key: 'ArrowDown' });
    expect(await screen.findByRole('option', { name: '停用' })).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(screen.getByRole('option', { name: '全部' }));
    expect(change).toHaveBeenCalledWith('');
  });

  it('allows changing selection in uncontrolled WellSelect with defaultValue', async () => {
    if (!HTMLElement.prototype.scrollIntoView) HTMLElement.prototype.scrollIntoView = vi.fn();
    const change = vi.fn();
    render(
      <NativeSelect defaultValue="active" aria-label="非受控状态" onChange={e => change(e.target.value)}>
        <option value="active">启用</option>
        <option value="disabled">停用</option>
      </NativeSelect>,
    );
    const trigger = screen.getByRole('combobox', { name: '非受控状态' });
    expect(trigger).toHaveTextContent('启用');
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: '停用' }));
    expect(change).toHaveBeenCalledWith('disabled');
    expect(trigger).toHaveTextContent('停用');
  });

  it('SecretInput supports 4-state transitions aligned with clear_* backend contract', () => {
    const payloads: Array<{ value: string | null; clear: boolean }> = [];
    function Harness() {
      const [secret, setSecret] = useState<SecretValue>(() => createSecretValue(true));
      payloads.push(toSecretPayload(secret));
      return <SecretInput ariaLabel="API Key" value={secret} onChange={setSecret} />;
    }

    render(<Harness />);
    expect(screen.getByText('已加密保存')).toBeInTheDocument();
    expect(payloads.at(-1)).toEqual({ value: null, clear: false });

    // saved -> replacing
    fireEvent.click(screen.getByRole('button', { name: '更换' }));
    const input = screen.getByLabelText('API Key') as HTMLInputElement;
    expect(input.type).toBe('password');
    fireEvent.click(screen.getByRole('button', { name: '显示凭据' }));
    expect(input.type).toBe('text');
    fireEvent.change(input, { target: { value: 'sk-new-key' } });
    expect(payloads.at(-1)).toEqual({ value: 'sk-new-key', clear: false });

    // replacing -> saved via 取消
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.getByText('已加密保存')).toBeInTheDocument();

    // saved -> clearing -> saved via 撤销
    fireEvent.click(screen.getByRole('button', { name: '清除' }));
    expect(screen.getByText('保存后将清除现有凭据')).toBeInTheDocument();
    expect(payloads.at(-1)).toEqual({ value: null, clear: true });

    fireEvent.click(screen.getByRole('button', { name: '撤销' }));
    expect(screen.getByText('已加密保存')).toBeInTheDocument();
  });

  it('NumberInput preserves raw user input and validateNumberRange reports bounds', () => {
    function Harness() {
      const [raw, setRaw] = useState('45');
      const err = validateNumberRange(raw, { min: 1, max: 65535, integer: true, required: true });
      return (
        <div>
          <NumberInput aria-label="端口" value={raw} onValueChange={setRaw} unit="端口" invalid={Boolean(err)} />
          {err && <p role="alert">{err}</p>}
        </div>
      );
    }

    render(<Harness />);
    const input = screen.getByLabelText('端口') as HTMLInputElement;
    expect(screen.getByText('端口')).toBeInTheDocument();

    fireEvent.change(input, { target: { value: '99999' } });
    expect(input.value).toBe('99999');
    expect(screen.getByRole('alert')).toHaveTextContent('允许范围：1 ~ 65535');

    fireEvent.change(input, { target: { value: '22.5' } });
    expect(screen.getByRole('alert')).toHaveTextContent('请输入整数');

    fireEvent.change(input, { target: { value: '2222' } });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('ChipMultiSelect toggles selected options with aria-pressed', () => {
    const onChange = vi.fn();
    render(
      <ChipMultiSelect
        options={[
          { value: 'host_ops_bastion', label: 'host_ops_bastion', description: '运维跳板机' },
          { value: 'nginx', label: 'nginx', description: 'Nginx 宿主' },
        ]}
        value={['host_ops_bastion']}
        onChange={onChange}
      />,
    );

    const bastionBtn = screen.getByRole('button', { name: /host_ops_bastion/ });
    const nginxBtn = screen.getByRole('button', { name: /nginx/ });
    expect(bastionBtn).toHaveAttribute('aria-pressed', 'true');
    expect(nginxBtn).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(nginxBtn);
    expect(onChange).toHaveBeenCalledWith(['host_ops_bastion', 'nginx']);
  });

  it('TagChipInput commits on Enter/comma, splits pasted list, and deletes via Backspace', () => {
    function Harness() {
      const [tags, setTags] = useState<string[]>(['10.20.0.0/16']);
      return <TagChipInput ariaLabel="网段标签" value={tags} onChange={setTags} />;
    }

    render(<Harness />);
    const input = screen.getByLabelText('网段标签');

    fireEvent.change(input, { target: { value: '支付区,' } });
    expect(screen.getByText('支付区')).toBeInTheDocument();

    fireEvent.change(input, { target: { value: '172.16.0.0/24' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByText('172.16.0.0/24')).toBeInTheDocument();

    fireEvent.keyDown(input, { key: 'Backspace' });
    expect(screen.queryByText('172.16.0.0/24')).not.toBeInTheDocument();
  });

  it('FloatingSaveBar and UnsavedGuardProvider intercept leave and shake on dirty state', () => {
    const onProceed = vi.fn();
    const onNudge = vi.fn();

    function Harness() {
      const [dirty, setDirty] = useState(true);
      const { requestLeave } = useUnsavedGuardContext();
      useRegisterUnsavedGuard('test-form', {
        dirty,
        onNudge,
        onDiscard: () => setDirty(false),
      });
      return (
        <div>
          <button type="button" onClick={() => requestLeave(onProceed)}>
            离开页面
          </button>
          <FloatingSaveBar
            dirtyCount={dirty ? 2 : 0}
            onDiscard={() => setDirty(false)}
            onSave={() => setDirty(false)}
          />
        </div>
      );
    }

    render(
      <UnsavedGuardProvider>
        <Harness />
      </UnsavedGuardProvider>,
    );

    expect(screen.getByText('有 2 项未保存更改')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '离开页面' }));
    expect(onNudge).toHaveBeenCalledTimes(1);
    expect(onProceed).not.toHaveBeenCalled();
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '继续编辑' }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(onProceed).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '离开页面' }));
    fireEvent.click(screen.getByRole('button', { name: '放弃并离开' }));
    expect(onProceed).toHaveBeenCalledTimes(1);
  });
});

describe('RouteBlockerBridge', () => {
  it('resets a cancelled POP, proceeds once and bypasses an already confirmed navigation', async () => {
    // React Router constructs a Node Request, which rejects jsdom AbortSignals.
    vi.stubGlobal('AbortController', transferableAbortController().constructor);
    onTestFinished(() => { vi.unstubAllGlobals(); });
    const discard = vi.fn();
    function Editor() {
      const navigate = useNavigate();
      const { requestLeave, runBypassingBlocker } = useUnsavedGuardContext();
      useRegisterUnsavedGuard('draft', { dirty: true, onDiscard: discard });
      return <>
        <button onClick={() => requestLeave(() => navigate('/next'))}>跳转</button>
        <button onClick={() => runBypassingBlocker(() => navigate('/approved'))}>已确认</button>
      </>;
    }
    const router = createMemoryRouter([{
      path: '*',
      element: <UnsavedGuardProvider><RouteBlockerBridge /><Editor /></UnsavedGuardProvider>,
    }], { initialEntries: ['/edit?a=1', '/edit?a=2'] });
    render(<RouterProvider router={router} />);
    await act(() => router.navigate('/edit?a=2#field'));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await act(() => router.navigate(-1));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await act(() => router.navigate(-1));
    fireEvent.click(await screen.findByText('继续编辑'));
    expect(router.state.location.search).toBe('?a=2');
    expect(discard).not.toHaveBeenCalled();

    await act(() => router.navigate(-1));
    fireEvent.click(await screen.findByText('放弃并离开'));
    await waitFor(() => expect(router.state.location.search).toBe('?a=1'));
    expect(discard).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    fireEvent.click(screen.getByText('跳转'));
    fireEvent.click(await screen.findByText('放弃并离开'));
    await waitFor(() => expect(router.state.location.pathname).toBe('/next'));
    expect(discard).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    fireEvent.click(screen.getByText('已确认'));
    await waitFor(() => expect(router.state.location.pathname).toBe('/approved'));
    await act(() => router.navigate(-1));
    expect(await screen.findByRole('alertdialog')).toBeInTheDocument();
  });
});
