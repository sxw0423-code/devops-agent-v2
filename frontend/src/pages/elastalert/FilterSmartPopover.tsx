import { useState } from 'react';
import { ChevronDown, ChevronRight, Code2, X } from 'lucide-react';
import { toast } from 'sonner';
import { handleSpecularPointerMove } from '@/components/ui/LiquidGlass';
import { Button, Field, Textarea } from '@/components/ui/primitives';

export function extractLuceneFromFilter(flt: unknown): string | null {
  if (!Array.isArray(flt) || flt.length !== 1) return null;
  const first = flt[0] as Record<string, unknown> | undefined;
  const q = first?.query as Record<string, unknown> | undefined;
  const qs = (q?.query_string || first?.query_string) as Record<string, unknown> | undefined;
  return typeof qs?.query === 'string' ? qs.query : null;
}

export function formatFilterSummary(flt: unknown): string {
  if (!flt) return '全部文档';
  const items = Array.isArray(flt) ? flt : [flt];
  if (items.length === 0) return '全部文档';
  const parts: string[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const q = (item.query && typeof item.query === 'object' ? item.query : item) as Record<string, unknown>;
    const qs = q.query_string as Record<string, unknown> | undefined;
    if (qs && typeof qs.query === 'string' && qs.query.trim()) {
      parts.push(qs.query.trim());
      continue;
    }
    let matched = false;
    for (const k of ['term', 'match_phrase', 'match', 'wildcard'] as const) {
      const obj = item[k];
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        for (const [fk, fv] of Object.entries(obj as Record<string, unknown>)) parts.push(`${fk}:${String(fv)}`);
        matched = true;
        break;
      }
    }
    if (matched) continue;
    if (item.terms && typeof item.terms === 'object') {
      for (const [fk, fv] of Object.entries(item.terms as Record<string, unknown>)) {
        const arr = Array.isArray(fv) ? fv : [fv];
        parts.push(`${fk}:(${arr.slice(0, 4).join(', ')}${arr.length > 4 ? `…共${arr.length}项` : ''})`);
      }
    } else if (item.exists && typeof item.exists === 'object') {
      const f = (item.exists as Record<string, unknown>).field;
      if (f) parts.push(`存在 ${String(f)}`);
    } else if (item.range && typeof item.range === 'object') {
      for (const [fk, fv] of Object.entries(item.range as Record<string, unknown>)) parts.push(`${fk}范围(${JSON.stringify(fv)})`);
    } else if (item.bool && typeof item.bool === 'object') {
      const b = item.bool as Record<string, unknown>;
      const sub: string[] = [];
      if (b.must) sub.push(formatFilterSummary(b.must));
      if (b.filter) sub.push(formatFilterSummary(b.filter));
      if (b.must_not) sub.push(`NOT (${formatFilterSummary(b.must_not)})`);
      parts.push(sub.filter((x) => x && x !== '全部文档').join(' AND ') || 'bool 复合过滤');
    }
  }
  return parts.length ? parts.join(' AND ') : '全部文档';
}

export function buildFilterFromLucene(queryStr: string): Array<Record<string, unknown>> {
  const s = queryStr.trim();
  if (!s || s === '*') return [];
  const mTerm = s.match(/^([A-Za-z0-9_.-]+)\s*:\s*"?([^"\s]+)"?$/);
  if (mTerm && mTerm[1].endsWith('.keyword')) {
    return [{ term: { [mTerm[1]]: mTerm[2] } }];
  }
  const hasFieldOrOp = /[A-Za-z0-9_.-]+\s*:|\b(?:AND|OR|NOT)\b/.test(s);
  const query = hasFieldOrOp ? s : `message: "${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  return [{ query: { query_string: { query } } }];
}

interface Props {
  filterValue: unknown;
  onApply: (nextFilter: unknown) => void;
  onClose: () => void;
}

export function FilterSmartPopover({ filterValue, onApply, onClose }: Props) {
  const initialLucene = extractLuceneFromFilter(filterValue);
  const [lucene, setLucene] = useState(initialLucene ?? '');
  const [rawJson, setRawJson] = useState(() => JSON.stringify(filterValue ?? [], null, 2));
  const [showRaw, setShowRaw] = useState(initialLucene === null);

  const handleConfirm = () => {
    if (showRaw && initialLucene === null && !lucene.trim()) {
      try {
        onApply(JSON.parse(rawJson));
        onClose();
      } catch {
        toast.error('原始 ES Filter 不是合法 JSON');
      }
      return;
    }
    if (showRaw && rawJson.trim() && rawJson !== JSON.stringify(buildFilterFromLucene(lucene), null, 2)) {
      try {
        onApply(JSON.parse(rawJson));
        onClose();
        return;
      } catch {
        toast.error('原始 ES Filter 不是合法 JSON');
        return;
      }
    }
    onApply(buildFilterFromLucene(lucene));
    onClose();
  };

  return (
    <div onPointerMove={handleSpecularPointerMove} className="lg-overlay lg-lens-refract lg-prism lg-specular lg-spring-pop mt-3 space-y-3 rounded-2xl p-4">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold text-[var(--text)]">编辑匹配条件 (filter)</span>
        <Button variant="ghost" size="icon" aria-label="收起条件编辑" onClick={onClose}><X className="h-3.5 w-3.5" /></Button>
      </div>

      <Field label="关键字或 Lucene 表达式（query_string）" hint='直接输关键字如 send request failed（自动包成 message: "..."），或写完整 Lucene：message: "超时" AND NOT message: "重试成功"；留空表示全量文档'>
        <Textarea
          rows={2}
          className="font-mono text-xs"
          value={lucene}
          onChange={(e) => {
            setLucene(e.target.value);
            setRawJson(JSON.stringify(buildFilterFromLucene(e.target.value), null, 2));
          }}
        />
      </Field>

      <div>
        <button
          type="button"
          onClick={() => setShowRaw((v) => !v)}
          className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-subtle)] hover:text-[var(--text)]"
        >
          {showRaw ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
          <Code2 className="h-3.5 w-3.5" />高级：原始 ES Filter JSON（复杂 bool / term / terms 嵌套兜底）
        </button>
        {showRaw && (
          <Textarea rows={5} className="mt-2 font-mono text-[11px]" value={rawJson} onChange={(e) => setRawJson(e.target.value)} />
        )}
      </div>

      <div className="flex justify-end gap-2 border-t border-[var(--border)] pt-2.5">
        <Button variant="ghost" size="sm" onClick={onClose}>取消</Button>
        <Button size="sm" onClick={handleConfirm}>应用到规则句</Button>
      </div>
    </div>
  );
}
