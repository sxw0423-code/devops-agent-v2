import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { QueryExtractEditor } from './QueryExtractEditor';

function Harness({ initial }: { initial: Record<string, unknown> }) {
  const [cfg, setCfg] = useState<Record<string, unknown>>(initial);
  return <QueryExtractEditor config={cfg} onChange={setCfg} />;
}

describe('QueryExtractEditor', () => {
  it('adds empty key/field inputs without hardcoding message and allows clearing & editing freely', () => {
    render(<Harness initial={{ sql: 'SELECT * FROM "logs-*"' }} />);

    fireEvent.click(screen.getByRole('button', { name: /添加提取/ }));

    const keyInput = screen.getByPlaceholderText('输出变量名') as HTMLInputElement;
    const fieldInput = screen.getByPlaceholderText('源列(如 message)') as HTMLInputElement;

    expect(keyInput.value).toBe('');
    expect(fieldInput.value).toBe('');

    fireEvent.change(keyInput, { target: { value: 'order_id' } });
    fireEvent.change(fieldInput, { target: { value: 'raw_body' } });
    expect(keyInput.value).toBe('order_id');
    expect(fieldInput.value).toBe('raw_body');

    // Clearing field or key must NOT snap back to "message" or delete the row
    fireEvent.change(fieldInput, { target: { value: '' } });
    expect(fieldInput.value).toBe('');
    fireEvent.change(keyInput, { target: { value: '' } });
    expect(keyInput.value).toBe('');
  });
});
