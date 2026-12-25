import { useState } from 'react';
import { ClipboardPaste, Plus, Trash2 } from 'lucide-react';
import { Button, Input, Textarea } from '@/components/ui/primitives';

export interface MappingEntryItem {
  code: string;
  keyword: string;
  keywords?: string[];
}

export interface IntakeMappingSpec {
  source: string;
  target: string;
  group?: string;
  strategy?: string;
  entries?: MappingEntryItem[];
}

function entryKeywordsStr(e: MappingEntryItem): string {
  const all = [e.keyword, ...(Array.isArray(e.keywords) ? e.keywords : [])].map((s) => String(s || '').trim()).filter(Boolean);
  return Array.from(new Set(all)).join(', ');
}

function parseKeywordsStr(raw: string): { keyword: string; keywords: string[] } {
  const parts = raw.split(/[,，、;；\s]+/).map((s) => s.trim()).filter(Boolean);
  return { keyword: parts[0] || '', keywords: parts.slice(1) };
}

export function InlineMappingEditor({
  mappings,
  onChange,
}: {
  mappings: IntakeMappingSpec[];
  onChange: (next: IntakeMappingSpec[]) => void;
}) {
  const [pasteIdx, setPasteIdx] = useState<number | null>(null);
  const [pasteText, setPasteText] = useState('');

  function applyBulkPaste(idx: number) {
    const parsed: MappingEntryItem[] = [];
    for (const line of pasteText.split('\n')) {
      const cleaned = line.trim();
      if (!cleaned) continue;
      const [codeRaw, ...rest] = cleaned.split(/[\t,:：|]+/);
      const code = (codeRaw || '').trim();
      const kwObj = parseKeywordsStr(rest.join(','));
      if (code && kwObj.keyword) {
        parsed.push({ code, keyword: kwObj.keyword, keywords: kwObj.keywords });
      }
    }
    if (parsed.length > 0) {
      const cur = mappings[idx];
      const byCode = new Map<string, MappingEntryItem>();
      for (const e of cur.entries || []) byCode.set(e.code, e);
      for (const e of parsed) byCode.set(e.code, e);
      onChange(mappings.map((x, i) => (i === idx ? { ...x, entries: Array.from(byCode.values()) } : x)));
    }
    setPasteIdx(null);
    setPasteText('');
  }

  return (
    <div className="lg-well space-y-2.5 rounded-xl p-3">
      <div className="flex items-center justify-between">
        <span className="text-xs font-semibold text-[var(--text)]">内联码表映射 ({mappings.length})</span>
        <Button
          variant="outline"
          size="sm"
          onClick={() => onChange([...mappings, { source: 'couponName', target: 'catecode', strategy: 'keyword', entries: [{ code: 'A01', keyword: '电视机', keywords: ['电视'] }] }])}
        >
          <Plus className="h-3.5 w-3.5" />添加映射表
        </Button>
      </div>
      {mappings.map((m, i) => {
        const entries = Array.isArray(m.entries) ? m.entries : [];
        return (
          <div key={i} className="lg-card-dense space-y-2 rounded-lg p-2.5">
            <div className="grid grid-cols-12 items-center gap-1.5">
              <Input className="col-span-5 h-8 font-mono text-xs" value={m.source || ''} placeholder="源字段（如 couponName）" onChange={(e) => onChange(mappings.map((x, idx) => (idx === i ? { ...x, source: e.target.value } : x)))} />
              <Input className="col-span-5 h-8 font-mono text-xs" value={m.target || ''} placeholder="输出字段（如 catecode）" onChange={(e) => onChange(mappings.map((x, idx) => (idx === i ? { ...x, target: e.target.value } : x)))} />
              <Button variant="ghost" size="icon" className="col-span-1" title="粘贴两列批量导入" onClick={() => setPasteIdx(pasteIdx === i ? null : i)}>
                <ClipboardPaste className="h-3.5 w-3.5 text-[var(--brand-blue)]" />
              </Button>
              <Button variant="ghost" size="icon" className="col-span-1" aria-label="删除映射表" onClick={() => onChange(mappings.filter((_, idx) => idx !== i))}>
                <Trash2 className="h-3.5 w-3.5 text-[var(--danger)]" />
              </Button>
            </div>
            {pasteIdx === i && (
              <div className="space-y-1.5 rounded-md border border-[var(--brand-blue)]/30 bg-[var(--brand-blue-soft)]/20 p-2">
                <Textarea rows={3} className="font-mono text-[11px]" value={pasteText} onChange={(e) => setPasteText(e.target.value)} placeholder={'每行一条（支持 Tab / 逗号 / 冒号分隔），如：\nA01\t电视机, 电视\nA02\t电冰箱, 冰箱'} />
                <div className="flex justify-end gap-1.5">
                  <Button variant="ghost" size="sm" onClick={() => setPasteIdx(null)}>取消</Button>
                  <Button size="sm" onClick={() => applyBulkPaste(i)}>批量导入</Button>
                </div>
              </div>
            )}
            <div className="space-y-1">
              {entries.map((ent, ei) => (
                <div key={ei} className="grid grid-cols-12 items-center gap-1.5">
                  <Input className="col-span-3 h-7 font-mono text-[11px]" value={ent.code} placeholder="编码" onChange={(e) => onChange(mappings.map((x, idx) => (idx === i ? { ...x, entries: entries.map((y, j) => (j === ei ? { ...y, code: e.target.value } : y)) } : x)))} />
                  <Input className="col-span-8 h-7 text-[11px]" value={entryKeywordsStr(ent)} placeholder="关键词与别名（逗号分隔，如 电冰箱, 冰箱）" onChange={(e) => onChange(mappings.map((x, idx) => (idx === i ? { ...x, entries: entries.map((y, j) => (j === ei ? { ...y, ...parseKeywordsStr(e.target.value) } : y)) } : x)))} />
                  <Button variant="ghost" size="icon" className="col-span-1 h-7 w-7" onClick={() => onChange(mappings.map((x, idx) => (idx === i ? { ...x, entries: entries.filter((_, j) => j !== ei) } : x)))}>
                    <Trash2 className="h-3 w-3 text-[var(--danger)]" />
                  </Button>
                </div>
              ))}
              <Button variant="ghost" size="sm" className="h-7 px-2 text-[11px]" onClick={() => onChange(mappings.map((x, idx) => (idx === i ? { ...x, entries: [...entries, { code: '', keyword: '', keywords: [] }] } : x)))}>
                <Plus className="h-3 w-3" />添加编码行（共 {entries.length} 条）
              </Button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
