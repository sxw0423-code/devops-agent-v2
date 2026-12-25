import { useState } from 'react';
import { ChevronDown, ChevronRight, Plus, Sparkles, Trash2 } from 'lucide-react';
import { Badge, Button, Input, NativeSelect } from '@/components/ui/primitives';

export interface ExtractRuleItem {
  key: string;
  field: string;
  method: string;
  regex?: string;
  pattern_ref?: string;
  hint?: string;
  description?: string;
}

/** Parse SQL `SELECT col1, t.col2 AS alias2 FROM ...` into auto-exported output names. */
function inferSqlOutputColumns(sql: string): string[] {
  const m = (sql || '').match(/^\s*SELECT\s+(?:DISTINCT\s+)?([\s\S]+?)\s+FROM\b/i);
  if (!m) return [];
  const proj = m[1].trim();
  if (proj === '*') return [];
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  const parts: string[] = [];
  for (const ch of proj) {
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) {
      parts.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());

  for (const raw of parts) {
    if (!raw || raw === '*' || raw.endsWith('.*')) continue;
    const asMatch = raw.match(/\bAS\s+["`]?([a-zA-Z_][a-zA-Z0-9_]*)["`]?$/i);
    if (asMatch) {
      out.push(asMatch[1]);
      continue;
    }
    const clean = raw.replace(/["`]/g, '').trim();
    const idMatch = clean.match(/^(?:[a-zA-Z_][a-zA-Z0-9_]*\.)?([a-zA-Z_][a-zA-Z0-9_]*)$/);
    if (idMatch) out.push(idMatch[1]);
  }
  return Array.from(new Set(out));
}

export function collectQueryOutputNames(config: Record<string, unknown>): string[] {
  const sqlCols = inferSqlOutputColumns(String(config.sql || ''));
  const rawExtract = Array.isArray(config.extract) ? (config.extract as Array<Record<string, unknown>>) : [];
  const rawOutputs = Array.isArray(config.outputs) ? (config.outputs as Array<Record<string, unknown>>) : [];
  const extra = [
    ...rawExtract.map((r) => String(r.key || r.name || '').trim()),
    ...rawOutputs.map((o) => String(o.name || '').trim()),
  ].filter(Boolean);
  return Array.from(new Set([...sqlCols, ...extra]));
}

function normalizeExtractRules(config: Record<string, unknown>): ExtractRuleItem[] {
  const rawExtract = Array.isArray(config.extract) ? (config.extract as Array<Record<string, unknown>>) : [];
  const list: ExtractRuleItem[] = [];
  for (const r of rawExtract) {
    const rawKey = r.key ?? r.name;
    const rawField = r.field ?? r.source;
    list.push({
      key: typeof rawKey === 'string' ? rawKey : String(rawKey ?? ''),
      field: typeof rawField === 'string' ? rawField : String(rawField ?? ''),
      method: String(r.method || 'regex'),
      regex: typeof r.regex === 'string' ? r.regex : undefined,
      pattern_ref: typeof r.pattern_ref === 'string' ? r.pattern_ref : undefined,
      hint: typeof r.hint === 'string' ? r.hint : undefined,
    });
  }
  return list;
}

export function QueryExtractEditor({
  config,
  onChange,
}: {
  config: Record<string, unknown>;
  onChange: (nextConfig: Record<string, unknown>) => void;
}) {
  const sqlCols = inferSqlOutputColumns(String(config.sql || ''));
  const items = normalizeExtractRules(config);
  const hasSecondary = items.some((i) => i.method !== 'doc_field') || items.some((i) => !sqlCols.includes(i.key));
  const [open, setOpen] = useState(hasSecondary);

  const commit = (next: ExtractRuleItem[]) => {
    onChange({ ...config, extract: next });
  };
  const updateRow = (idx: number, patch: Partial<ExtractRuleItem>) =>
    commit(items.map((row, i) => (i === idx ? { ...row, ...patch } : row)));
  const addRow = () => {
    setOpen(true);
    commit([...items, { key: '', field: '', method: 'regex', regex: '' }]);
  };
  const removeRow = (idx: number) => commit(items.filter((_, i) => i !== idx));

  const autoNames = collectQueryOutputNames(config);

  return (
    <div className="space-y-3">
      <div className="rounded-xl border border-[var(--brand-teal)]/30 bg-[var(--brand-teal-soft)]/35 p-3">
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--brand-teal)]">
            <Sparkles className="h-3.5 w-3.5" />输出变量
          </span>
        </div>
        <div className="mt-2 flex flex-wrap gap-1.5">
          {autoNames.length > 0 ? (
            autoNames.map((name) => (
              <Badge key={name} tone="accent" className="font-mono text-[11px]">
                {name}
              </Badge>
            ))
          ) : (
            <span className="text-[11px] text-[var(--text-muted)]">默认导出查询返回列</span>
          )}
          <Badge tone="neutral" className="font-mono text-[11px]">count</Badge>
        </div>
      </div>

      <div className="lg-well rounded-xl p-2.5">
        <div className="flex items-center justify-between">
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            className="flex items-center gap-1.5 text-xs font-medium text-[var(--text-muted)] hover:text-[var(--text)]"
          >
            {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
            <span>二次字段提取（可选）</span>
            {items.length > 0 && <Badge tone="neutral">{items.length}</Badge>}
          </button>
          <Button variant="ghost" size="sm" onClick={addRow}>
            <Plus className="h-3.5 w-3.5" />添加提取
          </Button>
        </div>

        {open && (
          <div className="mt-2.5 space-y-2">
            {items.length === 0 ? (
              <div className="py-2 text-center text-[11px] text-[var(--text-subtle)]">暂无二次提取规则</div>
            ) : items.map((row, idx) => (
              <div key={idx} className="lg-card-dense space-y-1.5 rounded-lg p-2">
                <div className="grid grid-cols-12 items-center gap-1.5">
                  <Input className="col-span-4 h-8 font-mono text-xs" value={row.key} placeholder="输出变量名" onChange={(e) => updateRow(idx, { key: e.target.value })} />
                  <Input className="col-span-4 h-8 font-mono text-xs" value={row.field} placeholder="源列(如 message)" onChange={(e) => updateRow(idx, { field: e.target.value })} />
                  <NativeSelect className="col-span-3 h-8 text-xs" value={row.method} onChange={(e) => updateRow(idx, { method: e.target.value })}>
                    <option value="regex">正则</option><option value="doc_field">直接列</option><option value="grok">Grok</option><option value="llm">AI 提取</option>
                  </NativeSelect>
                  <Button variant="ghost" size="icon" className="col-span-1" aria-label="删除提取" onClick={() => removeRow(idx)}>
                    <Trash2 className="h-3.5 w-3.5 text-[var(--danger)]" />
                  </Button>
                </div>
                {row.method !== 'doc_field' && (
                  <Input
                    className="h-8 font-mono text-xs"
                    value={row.method === 'regex' ? (row.regex || row.pattern_ref || '') : row.method === 'grok' ? (row.pattern_ref || '') : (row.hint || '')}
                    onChange={(e) => updateRow(idx, row.method === 'regex' ? { regex: e.target.value } : row.method === 'grok' ? { pattern_ref: e.target.value } : { hint: e.target.value })}
                    placeholder={row.method === 'regex' ? '正则表达式，如 orderId=([0-9]+)' : row.method === 'grok' ? 'Grok 模板名' : 'AI 抽取提示'}
                  />
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
