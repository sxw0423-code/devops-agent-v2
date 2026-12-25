import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as api from '@/api/client';
import { UnsavedGuardProvider } from '@/components/ui/form-kit';
import { KnowledgeBasePage } from './KnowledgeBasePage';

const path = '/api/v2/knowledge/entries';
const row = {
  id: 'okn_a', title: '网关排障', category: 'runbook', tags: ['nginx'], system_name: '支付系统',
  system_id: 'a', scope: 'system', content_md: '**查看日志**', snippet: '查看日志', can_edit: true,
  verified_at: '2025-01-01T00:00:00Z', updated_at: '2025-01-01T00:00:00Z', updated_by: 'editor', is_stale: true,
};
function setup(editable = true, url = '/knowledge') {
  let verified = false;
  const fetch = vi.spyOn(api, 'apiFetch').mockImplementation(async (url, init) => {
    if (url.endsWith('/verify')) verified = true;
    if (url.endsWith('/import-md')) return { items: [row] };
    if (url.startsWith(path + '/') || init?.method) return { ...row, can_edit: editable, is_stale: !verified };
    return {
      systems: [{ id: 'a', name: '支付系统', can_edit: editable }], can_manage_global: editable,
      items: verified && url.includes('stale_only=true') ? [] : [{ ...row, can_edit: editable, is_stale: !verified }],
    };
  });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[url]}><UnsavedGuardProvider><KnowledgeBasePage /></UnsavedGuardProvider></MemoryRouter>
    </QueryClientProvider>,
  );
  return fetch;
}

afterEach(() => vi.restoreAllMocks());

describe('KnowledgeBasePage', () => {
  it('keeps the entry sheet open on Escape and deletes only on confirmation', async () => {
    const fetch = setup(true, '/knowledge?entry=okn_a');
    fireEvent.click(await screen.findByText('删除'));
    expect(screen.getByRole('alertdialog')).toHaveTextContent(row.title);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByRole('dialog', { name: '知识详情' })).toBeInTheDocument();
    expect(fetch.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
    fireEvent.click(screen.getByText('删除'));
    fireEvent.click(screen.getByText('确认删除'));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith(path + '/okn_a', { method: 'DELETE' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('preserves edits on stay, ignores reverted edits and guards imported files', async () => {
    setup(true, '/knowledge?entry=okn_a');
    fireEvent.click(await screen.findByText('编辑'));
    const title = screen.getByLabelText('标题');
    fireEvent.change(title, { target: { value: 'edited' } });
    fireEvent.click(screen.getByRole('dialog'));
    fireEvent.click(screen.getByText('继续编辑'));
    expect(title).toHaveValue('edited');
    fireEvent.change(title, { target: { value: row.title } });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    fireEvent.click(screen.getByText('导入 Markdown'));
    fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [new File(['# demo'], 'a.md')] } });
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.click(screen.getByText('放弃并离开'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('combines system, keyword and stale filters and refreshes after verification', async () => {
    const fetch = setup();
    fireEvent.click(await screen.findByRole('button', { name: '支付系统' }));
    fireEvent.change(screen.getByLabelText('搜索知识'), { target: { value: 'nginx' } });
    fireEvent.click(screen.getByRole('checkbox', { name: /仅看超期/ }));
    await waitFor(() => expect(fetch.mock.calls.some(([url]) => url.endsWith('?system_id=a&stale_only=true&q=nginx'))).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: '标为已核实' }));
    expect(await screen.findByText('没有符合条件的知识')).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledWith(path + '/okn_a/verify', { method: 'POST' });
  });

  it('opens the linked Markdown preview without presenting write actions to readers', async () => {
    setup(false, '/knowledge?entry=okn_a');
    expect((await within(screen.getByRole('dialog')).findByText('查看日志')).tagName).toBe('STRONG');
    for (const name of ['编辑', '新建知识', '导入 Markdown', '标为已核实', '删除']) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
  });

  it('previews and creates a system entry, then edits its Markdown', async () => {
    const fetch = setup();
    fireEvent.click(await screen.findByRole('button', { name: '支付系统' }));
    fireEvent.click(screen.getByRole('button', { name: '新建知识' }));
    fireEvent.change(screen.getByLabelText('标题'), { target: { value: '网关排障' } });
    fireEvent.change(screen.getByLabelText('Markdown 正文'), { target: { value: '## 定位' } });
    fireEvent.click(screen.getByRole('button', { name: '预览' }));
    expect(screen.getByRole('heading', { name: '定位' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '保存知识' }));
    fireEvent.click(await screen.findByRole('button', { name: '编辑' }));
    const create = fetch.mock.calls.find(([, init]) => init?.method === 'POST');
    expect(JSON.parse(String(create?.[1]?.body))).toMatchObject({ scope: 'system', system_id: 'a', content_md: '## 定位' });
    fireEvent.change(screen.getByLabelText('Markdown 正文'), { target: { value: '复查' } });
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith(path + '/okn_a', expect.objectContaining({ method: 'PUT' })));
  });

  it('imports pasted sections in a single request', async () => {
    const fetch = setup();
    fireEvent.click(await screen.findByRole('button', { name: '导入 Markdown' }));
    const content = '## 监控\n检查\n## 回滚\n恢复';
    fireEvent.change(screen.getByLabelText('粘贴 Markdown'), { target: { value: content } });
    fireEvent.click(screen.getByRole('button', { name: '确认导入' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const request = fetch.mock.calls.find(([url]) => url.endsWith('/import-md'));
    expect(JSON.parse(String(request?.[1]?.body)).files).toEqual([{ filename: '粘贴内容.md', content }]);
  });
});
