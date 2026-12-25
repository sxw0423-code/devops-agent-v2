import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { BookOpen, CheckCheck, CircleAlert, FileText, Folder, Globe2, Library, Pencil, Plus, Search, Trash2, Upload } from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import { toast } from 'sonner';
import { apiFetch } from '@/api/client';
import type { KnowledgeDraftPayload, OpsKnowledgeDetail } from '@/api/types';
import { MarkdownContent } from '@/components/chat/MarkdownContent';
import { CATEGORIES, ENTRIES, KnowledgeEditor, useKnowledgeLibrary } from '@/components/knowledge/KnowledgeEditor';
import { Badge, Button, Card, Input, NativeSelect, Sheet } from '@/components/ui/primitives';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { useRegisterUnsavedGuard, useUnsavedGuardContext } from '@/components/ui/form-kit';
import { cn } from '@/lib/utils';

function dateLabel(value: string) {
  return new Date(value).toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' });
}

export function KnowledgeBasePage() {
  const client = useQueryClient();
  const [params, setParams] = useSearchParams();
  const selected = params.get('entry');
  const [group, setGroup] = useState('all');
  const [category, setCategory] = useState('');
  const [staleOnly, setStaleOnly] = useState(false);
  const [query, setQuery] = useState('');
  const [keyword, setKeyword] = useState('');
  const [mode, setMode] = useState<'read' | 'edit' | 'create' | 'import'>('read');
  const [deleteTarget, setDeleteTarget] = useState<OpsKnowledgeDetail | null>(null);
  const [editorDirty, setEditorDirty] = useState(false);
  const { requestLeave, runBypassingBlocker } = useUnsavedGuardContext();

  function resetEditor() {
    setMode('read');
    setEditorDirty(false);
    setDeleteTarget(null);
  }

  useRegisterUnsavedGuard('knowledge-editor-drawer', {
    dirty: mode !== 'read' && editorDirty,
    description: '关闭后，未保存的知识内容和所选文件将丢失。',
    onDiscard: resetEditor,
  });

  useEffect(resetEditor, [selected]);

  useEffect(() => {
    const timer = window.setTimeout(() => setKeyword(query.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [query]);

  const filters = new URLSearchParams();
  if (group === 'global') filters.set('scope', 'global');
  else if (group !== 'all') filters.set('system_id', group);
  if (category) filters.set('category', category);
  if (staleOnly) filters.set('stale_only', 'true');
  if (keyword) filters.set('q', keyword);
  const library = useKnowledgeLibrary(filters.size ? '?' + filters : '');
  const systems = library.data?.systems ?? [];
  const items = library.data?.items ?? [];
  const global = library.data?.can_manage_global;
  const target = systems.find((s) => s.id === group);
  const canCreate = target ? target.can_edit : global || (group === 'all' && systems.some((s) => s.can_edit));
  const defaultSystem = target ?? (global ? undefined : systems.find((s) => s.can_edit));
  const initial: KnowledgeDraftPayload = {
    scope: defaultSystem ? 'system' : 'global', system_id: defaultSystem?.id ?? null, category: 'troubleshooting',
    title: '', tags: [], content_md: '', source: 'manual', source_ref: '',
  };

  const detail = useQuery({
    queryKey: ['knowledge', 'entry', selected],
    queryFn: () => apiFetch<OpsKnowledgeDetail>(ENTRIES + '/' + encodeURIComponent(selected!)),
    enabled: !!selected,
  });
  const entry = detail.data;

  function showEntry(id?: string) {
    resetEditor();
    if (id || selected) setParams(id ? { entry: id } : {}, { replace: !!selected });
  }

  const verify = useMutation({
    mutationFn: (id: string) => apiFetch<OpsKnowledgeDetail>(ENTRIES + '/' + id + '/verify', { method: 'POST' }),
    onSuccess: (saved) => {
      client.setQueryData(['knowledge', 'entry', saved.id], saved);
      void client.invalidateQueries({ queryKey: ['knowledge', 'entries'] });
      toast.success('已更新核实时间');
    },
    onError: (e) => toast.error(e.message),
  });
  const remove = useMutation({
    mutationFn: (id: string) => apiFetch(ENTRIES + '/' + id, { method: 'DELETE' }),
    onSuccess: () => {
      showEntry();
      void client.invalidateQueries({ queryKey: ['knowledge', 'entries'] });
      toast.success('知识已删除');
    },
    onError: (e) => toast.error(e.message),
  });

  function groupButton(id: string, name: string, Icon: typeof Folder) {
    return (
      <button key={id} aria-pressed={id === group} onClick={() => setGroup(id)}
        className={cn('flex max-w-full shrink-0 cursor-pointer items-center gap-2 rounded-xl px-3 py-2.5 text-left text-sm transition-colors md:w-full',
          id === group ? 'bg-[var(--accent-soft)] font-medium text-[var(--accent)]' : 'text-[var(--text-muted)] hover:bg-slate-500/10')}>
        <Icon className="size-4 shrink-0" /><span className="truncate">{name}</span>
      </button>
    );
  }

  return (
    <div className="flex h-full flex-col gap-3 overflow-hidden p-3 text-[var(--text)] md:px-4">
      <header className="lg-chrome lg-lens-refract flex min-h-[52px] shrink-0 flex-wrap items-center justify-between gap-2 rounded-2xl px-4 py-2">
        <h1 className="flex items-center gap-2 text-[15px] font-semibold tracking-tight">
          <BookOpen className="size-[18px] text-[var(--brand-blue)]" />运维知识库
        </h1>
        {canCreate && (
          <div className="flex gap-2">
            <Button size="sm" variant="outline" onClick={() => setMode('import')}><Upload className="size-3.5" />导入 Markdown</Button>
            <Button size="sm" onClick={() => setMode('create')}><Plus className="size-3.5" />新建知识</Button>
          </div>
        )}
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-3 md:flex-row">
        <Card className="shrink-0 overflow-auto p-2 md:w-52 xl:w-60">
          <nav aria-label="知识范围" className="flex items-center md:block">
            {groupButton('all', '全部', Library)}
            {groupButton('global', '全局公共', Globe2)}
            <h2 className="mx-3 mt-3 mb-1 border-t border-[var(--border)] pt-3 text-xs font-medium text-[var(--text-subtle)] max-md:sr-only">我的业务系统</h2>
            {systems.map((s) => groupButton(s.id, s.name, Folder))}
            {!systems.length && !library.isLoading && <p className="shrink-0 px-3 py-2 text-xs text-[var(--text-muted)]">暂无可见系统</p>}
          </nav>
        </Card>
        <section className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
          <div className="lg-pill flex shrink-0 flex-wrap items-center gap-2 rounded-2xl p-2.5">
            <div className="relative min-w-44 flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-[var(--text-subtle)]" />
              <Input type="search" className="pl-9" aria-label="搜索知识" placeholder="搜索标题、标签、错误码或正文"
                value={query} onChange={(e) => setQuery(e.target.value)} />
            </div>
            <NativeSelect aria-label="筛选分类" className="w-32" value={category} onChange={(e) => setCategory(e.target.value)}>
              <option value="">全部分类</option>
              {Object.entries(CATEGORIES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </NativeSelect>
            <label className="flex cursor-pointer items-center gap-1.5 px-2 text-xs text-[var(--text-muted)]">
              <input type="checkbox" className="size-3.5 accent-[var(--accent)]" checked={staleOnly}
                onChange={(e) => setStaleOnly(e.target.checked)} />仅看超期（&gt;180 天）
            </label>
          </div>
          <Card className="min-h-0 flex-1 overflow-y-auto">
            <div className="flex items-center justify-between border-b border-[var(--border)] px-5 py-3">
              <h2 className="text-sm font-semibold">{target?.name ?? (group === 'global' ? '全局公共知识' : '全部知识')}</h2>
              <span className="text-xs text-[var(--text-subtle)]">{keyword ? '按相关性排序' : '最近更新优先'} · {items.length} 篇</span>
            </div>
            {!items.length && (
              <div className="flex min-h-48 flex-col items-center justify-center gap-2 px-5 py-10 text-center">
                <BookOpen className="mb-1 size-7 text-[var(--accent)]" strokeWidth={1.5} />
                <p className="text-sm font-medium">{library.error?.message ?? (library.isLoading ? '正在加载…' : filters.has('q') || staleOnly || category ? '没有符合条件的知识' : '暂无知识条目')}</p>
                {!library.isLoading && !library.error && <p className="text-xs text-[var(--text-muted)]">
                  {keyword || staleOnly || category ? '试试其他关键词或调整筛选条件。' : canCreate ? '新建一篇操作手册，或导入已有的 Markdown 文档。' : '可切换范围查看其他知识。'}
                </p>}
              </div>
            )}
            <div className="divide-y divide-[var(--border)]">
              {items.map((row) => (
                <article key={row.id} className="flex flex-wrap items-center gap-3 px-5 py-4 transition-colors hover:bg-slate-500/[0.04]">
                  <div className="min-w-0 flex-[1_1_280px] space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge tone="accent">{CATEGORIES[row.category]}</Badge>
                      <span className="text-xs text-[var(--text-muted)]">{row.system_name || '全局公共'}</span>
                      {row.is_stale && <Badge tone="warning"><CircleAlert className="size-3" />超期未核实</Badge>}
                    </div>
                    <button className="group block w-full cursor-pointer space-y-1 text-left" onClick={() => showEntry(row.id)}>
                      <span className="block text-[15px] font-semibold break-words group-hover:text-[var(--accent)]">{row.title}</span>
                      <span className="line-clamp-2 text-[13px] leading-5 break-words text-[var(--text-muted)]">{row.snippet}</span>
                    </button>
                    <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--text-subtle)]">
                      {row.tags.map((tag) => <Badge key={tag}>#{tag}</Badge>)}
                      <span>{row.updated_by} 更新于 {dateLabel(row.updated_at)}</span>
                      <span>· 核实于 {dateLabel(row.verified_at)}</span>
                    </div>
                  </div>
                  {row.can_edit && row.is_stale && (
                    <Button size="sm" variant="outline" disabled={verify.isPending} onClick={() => verify.mutate(row.id)}>
                      <CheckCheck className="size-4" />标为已核实
                    </Button>
                  )}
                </article>
              ))}
            </div>
          </Card>
        </section>
      </div>

      <Sheet open={!!selected || mode === 'create' || mode === 'import'} widthClass="max-w-2xl"
        closeDisabled={remove.isPending} onClose={() => requestLeave(() => showEntry())} title={{ read: '知识详情', edit: '编辑知识', create: '新建知识', import: '导入 Markdown' }[mode]}>
        {selected && !entry ? <p>{detail.error?.message ?? '正在加载…'}</p> : mode !== 'read' && library.data ? (
          <KnowledgeEditor onDirtyChange={setEditorDirty} initial={entry ?? initial} entryId={entry?.id} library={library.data} importing={mode === 'import'}
            onSaved={(saved) => {
              client.setQueryData(['knowledge', 'entry', saved.id], saved);
              runBypassingBlocker(() => showEntry(mode === 'import' ? undefined : saved.id));
            }} />
        ) : entry && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone="accent">{CATEGORIES[entry.category]}</Badge>
              <span className="text-xs text-[var(--text-muted)]">
                {entry.scope === 'global' ? '全局公共' : systems.find((s) => s.id === entry.system_id)?.name}
              </span>
              {entry.is_stale && <Badge tone="warning">超过 180 天未核实</Badge>}
            </div>
            <h2 className="flex items-start gap-2 text-xl font-semibold break-all"><FileText className="mt-1 size-5 shrink-0 text-[var(--accent)]" />{entry.title}</h2>
            <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--text-muted)]">
              {entry.tags.map((tag) => <Badge key={tag}>#{tag}</Badge>)}
              {entry.updated_by} 更新 · 上次核实 {dateLabel(entry.verified_at)}
            </div>
            {entry.can_edit && (
              <div className="flex flex-wrap gap-2">
                <Button size="sm" onClick={() => setMode('edit')}><Pencil className="size-3.5" />编辑</Button>
                <Button size="sm" variant="outline" disabled={verify.isPending} onClick={() => verify.mutate(entry.id)}>
                  <CheckCheck className="size-4" />标为已核实
                </Button>
                <Button size="sm" className="ml-auto" variant="ghost" disabled={remove.isPending}
                  onClick={() => setDeleteTarget(entry)}>
                  <Trash2 className="size-3.5" />删除
                </Button>
              </div>
            )}
            <MarkdownContent className="border-t border-[var(--border)] pt-4" content={entry.content_md} />
          </div>
        )}
      </Sheet>
      <ConfirmDialog
        open={!!deleteTarget}
        title="删除知识条目"
        targetLabel={deleteTarget?.title}
        description="将永久删除条目及其正文，知识库将无法再检索此内容。"
        confirmLabel="确认删除"
        loading={remove.isPending}
        loadingLabel="删除中…"
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => deleteTarget && remove.mutate(deleteTarget.id)}
      />
    </div>
  );
}
