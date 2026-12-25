import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { MarkdownContent } from './MarkdownContent';

describe('MarkdownContent', () => {
  it('renders GFM tables with horizontal scroll wrapper, lists, task items, and copyable code blocks', () => {
    const md = [
      '### 核验结果',
      '',
      '| 字段 | 客诉值 | 系统值 |',
      '| --- | --- | --- |',
      '| 姓名 | 测试王五 | 上海测试科技有限公司 |',
      '',
      '- 第一项清单',
      '- 第二项清单',
      '',
      '- [x] 已完成核验',
      '- [ ] 待人工复核',
      '',
      '```sql',
      'SELECT * FROM "gsp-*" LIMIT 10',
      '```',
    ].join('\n');

    const { container } = render(<MarkdownContent content={md} />);

    expect(screen.getByRole('heading', { name: '核验结果' })).toBeInTheDocument();
    const table = container.querySelector('table');
    expect(table).not.toBeNull();
    expect(table?.parentElement?.className).toContain('overflow-x-auto');
    expect(screen.getByText('上海测试科技有限公司')).toBeInTheDocument();

    expect(container.querySelectorAll('ul li').length).toBeGreaterThanOrEqual(4);
    const checkboxes = container.querySelectorAll('input[type="checkbox"]');
    expect(checkboxes.length).toBe(2);

    expect(screen.getByText('sql')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '复制' })).toBeInTheDocument();
  });
});
