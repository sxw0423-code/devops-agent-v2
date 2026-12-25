import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Code2, Eye, FileUp, NotebookPen } from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/api/client';
import type { KnowledgeCategory, KnowledgeDraftPayload, KnowledgeLibrary, OpsKnowledgeDetail } from '@/api/types';
import { MarkdownContent } from '@/components/chat/MarkdownContent';
import { Badge, Button, Field, Input, NativeSelect, Textarea } from '@/components/ui/primitives';
import { submittedDraft, trackDraftEdits } from './draftEdits';

export const ENTRIES = '/api/v2/knowledge/entries';
export const CATEGORIES: Record<KnowledgeCategory, string> = {
  troubleshooting: '故障排查', runbook: '操作手册', pitfall: '避坑经验', architecture: '架构说明', faq: '常见问题',
};

export function useKnowledgeLibrary(filters = '', enabled = true) {
  return useQuery({
    queryKey: ['knowledge', 'entries', filters],
    enabled,
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) => apiFetch<KnowledgeLibrary>(ENTRIES + filters, { signal }),
  });
}

export function KnowledgeEditor({
  initial, library, entryId, importing = false, draftTitle, onDirtyChange, onSaved,
}: {
  initial: KnowledgeDraftPayload;
  library: KnowledgeLibrary;
  entryId?: string;
  importing?: boolean;
  draftTitle?: string;
  onDirtyChange?: (dirty: boolean) => void;
  onSaved: (entry: OpsKnowledgeDetail) => void;
}) {
  const client = useQueryClient();
  const [scope, setScope] = useState(initial.scope);
  const [systemId, setSystemId] = useState(initial.system_id ?? '');
  const [category, setCategory] = useState(initial.category);
  const [title, setTitle] = useState(initial.title);
  const [tags, setTags] = useState(initial.tags.join('，'));
  const [text, setText] = useState(initial.content_md);
  const [preview, setPreview] = useState(false);
  const [files, setFiles] = useState<File[]>([]);
  const [base, setBase] = useState(initial);
  const chatDraft = !entryId && initial.source === 'chat_draft';
  const meta = useMemo(() => ({
    scope, system_id: scope === 'system' ? systemId : null, category,
    tags: tags.split(/[,，\n]/).map((t) => t.trim()).filter(Boolean),
  }), [scope, systemId, category, tags]);

  // Keep fields edited while the assistant was revising the submitted draft.
  if (chatDraft && initial.revision !== base.revision) {
    const submitted = submittedDraft(initial.source_ref) ?? base;
    setBase(initial);
    if (scope === submitted.scope && meta.system_id === submitted.system_id) {
      setScope(initial.scope);
      setSystemId(initial.system_id ?? '');
    }
    if (category === submitted.category) setCategory(initial.category);
    if (title === submitted.title) setTitle(initial.title);
    if (meta.tags.join('，') === submitted.tags.join('，')) setTags(initial.tags.join('，'));
    if (text === submitted.content_md) setText(initial.content_md);
  }

  useEffect(() => {
    if (chatDraft && initial.source_ref) {
      return trackDraftEdits({
        ...meta, title, content_md: text, source: 'chat_draft', source_ref: initial.source_ref, revision: initial.revision,
      });
    }
  }, [chatDraft, initial.source_ref, initial.revision, meta, title, text]);

  const dirty = files.length > 0 || scope !== base.scope || meta.system_id !== (base.system_id ?? null)
    || category !== base.category || title !== base.title || tags !== base.tags.join('，') || text !== base.content_md;
  useLayoutEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);

  const editable = library.systems.filter((s) => s.can_edit);
  const allowed = scope === 'global' ? library.can_manage_global : editable.some((s) => s.id === systemId);
  const complete = importing ? !!(files.length || text.trim()) : !!(title.trim() && text.trim());

  const submitting = useRef(false);
  const save = useMutation({
    mutationFn: async () => {
      if (importing) {
        const sources = await Promise.all(files.map(async (f) => ({ filename: f.name, content: await f.text() })));
        if (text.trim()) sources.push({ filename: '粘贴内容.md', content: text });
        const result = await apiFetch<{ items: OpsKnowledgeDetail[] }>('/api/v2/knowledge/import-md', {
          method: 'POST', body: JSON.stringify({ ...meta, files: sources }),
        });
        return result.items;
      }
      const entry = await apiFetch<OpsKnowledgeDetail>(entryId ? ENTRIES + '/' + entryId : ENTRIES, {
        method: entryId ? 'PUT' : 'POST',
        body: JSON.stringify({ ...meta, title, content_md: text, source: initial.source, source_ref: initial.source_ref }),
      });
      return [entry];
    },
    onSuccess: (items) => {
      void client.invalidateQueries({ queryKey: ['knowledge'] });
      if (!chatDraft) toast.success(importing ? `已导入 ${items.length} 篇知识` : '知识已保存');
      onDirtyChange?.(false);
      onSaved(items[0]);
    },
    onError: (e) => {
      submitting.current = false;
      if (!chatDraft) toast.error(e.message);
    },
  });

  function submit() {
    // The mutation's pending state renders asynchronously after a click.
    if (submitting.current) return;
    submitting.current = true;
    save.mutate();
  }

  return (
    <fieldset className={chatDraft ? 'min-w-0 space-y-3' : 'min-w-0 space-y-4'} disabled={save.isPending} aria-busy={save.isPending}>
      {chatDraft && (
        <div className="flex items-center gap-2 text-sm font-semibold">
          <NotebookPen className="size-4 text-[var(--accent)]" />{draftTitle || '运维知识草稿'}
          {!save.isPending && <Badge tone="accent">已脱敏 · 待确认</Badge>}
        </div>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="范围">
          <NativeSelect aria-label="范围" value={scope} onChange={(e) => setScope(e.target.value as typeof scope)}>
            <option value="global" disabled={!library.can_manage_global}>全局公共</option>
            <option value="system" disabled={!editable.length}>业务系统</option>
          </NativeSelect>
        </Field>
        {scope === 'system' && (
          <Field label="业务系统">
            <NativeSelect aria-label="业务系统" value={systemId} onChange={(e) => setSystemId(e.target.value)}>
              <option value="">选择业务系统</option>
              {editable.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </NativeSelect>
          </Field>
        )}
        <Field label="分类">
          <NativeSelect aria-label="分类" value={category} onChange={(e) => setCategory(e.target.value as KnowledgeCategory)}>
            {Object.entries(CATEGORIES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </NativeSelect>
        </Field>
        {!importing && (
          <Field label="标题" className="sm:col-span-2">
            <Input aria-label="标题" maxLength={200} value={title} placeholder="输入知识标题" onChange={(e) => setTitle(e.target.value)} />
          </Field>
        )}
        <Field label="标签" className="sm:col-span-2">
          <Input aria-label="标签" value={tags} placeholder="多个标签用逗号分隔" onChange={(e) => setTags(e.target.value)} />
        </Field>
      </div>
      {importing && (
        <Field label="选择 Markdown 文件" hint="支持多选或直接粘贴。优先按二级标题拆分，其次按一级标题，最多导入 20 篇。">
          <Input type="file" aria-label="选择 Markdown 文件" accept=".md,.markdown" multiple
            className="h-auto py-2 file:mr-3 file:cursor-pointer file:text-[var(--accent)]"
            onChange={(e) => setFiles(Array.from(e.target.files ?? []))} />
        </Field>
      )}
      <div>
        <div className="mb-1.5 flex items-center justify-between">
          <span className="text-xs font-medium">{importing ? '粘贴 Markdown' : 'Markdown 正文'}</span>
          <Button size="sm" variant="ghost" onClick={() => setPreview(!preview)}>
            {preview ? <><Code2 className="size-3.5" />继续编辑</> : <><Eye className="size-3.5" />预览</>}
          </Button>
        </div>
        {preview ? (
          <MarkdownContent content={text || '暂无内容'} className="lg-well min-h-36 rounded-xl p-3" />
        ) : (
          <Textarea aria-label={importing ? '粘贴 Markdown' : 'Markdown 正文'} value={text}
            className="resize-y font-mono text-[13px] leading-6" rows={chatDraft ? 5 : 10}
            placeholder={importing ? '## 知识标题' : '记录适用场景、排查步骤和验证方法…'}
            onChange={(e) => setText(e.target.value)} />
        )}
      </div>
      {chatDraft && save.error && (
        <p role="alert" className="text-sm text-[var(--danger)]">入库失败，{save.error.message}。请核对后重试。</p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-[var(--text-muted)]">
          {allowed ? '保存时自动脱敏，请确认内容和可见范围。' : '请选择有维护权限的范围和业务系统。'}
        </span>
        <Button disabled={!allowed || !complete || save.isPending} onClick={submit}>
          {importing ? <FileUp className="size-4" /> : <Check className="size-4" />}
          {save.isPending ? '正在保存…' : importing ? '确认导入' : entryId ? '保存修改' : initial.source === 'chat_draft' ? '确认入库' : '保存知识'}
        </Button>
      </div>
    </fieldset>
  );
}
