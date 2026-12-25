import { useState } from 'react';
import { ArrowUpRight, BookOpenCheck } from 'lucide-react';
import { Link } from 'react-router-dom';
import type { KnowledgeDraftPayload, OpsKnowledgeDetail } from '@/api/types';
import { CATEGORIES, KnowledgeEditor, useKnowledgeLibrary } from '@/components/knowledge/KnowledgeEditor';
import { Badge, Card } from '@/components/ui/primitives';

export function KnowledgeDraftCard({ title, payload }: { title: string; payload: Record<string, unknown> }) {
  const library = useKnowledgeLibrary();
  const [saved, setSaved] = useState<OpsKnowledgeDetail>();
  const draft = payload as Partial<KnowledgeDraftPayload>;
  const entryId = draft.saved_entry_id || saved?.id;
  const previous = library.data?.items.find((row) => entryId
    ? row.id === entryId
    : draft.source_ref && row.source === 'chat_draft' && row.source_ref === draft.source_ref);
  const entry = previous ?? saved ?? draft;
  const id = previous?.id || entryId;
  if (id) {
    const unavailable = library.data && !previous && !saved && !library.isFetching;
    const scope = entry.scope === 'system'
      ? previous?.system_name ?? saved?.system_name ?? library.data?.systems.find((s) => s.id === entry.system_id)?.name ?? '业务系统'
      : '全局公共';
    return (
      <Card className="my-3 flex max-w-3xl flex-wrap items-center gap-3 p-4">
        <div role="status" className="min-w-0 flex-1 space-y-1">
          <Badge tone="success"><BookOpenCheck className="size-3.5" />已入库</Badge>
          <p className="text-sm font-semibold break-words">{entry.title}</p>
          <p className="text-xs text-[var(--text-muted)]">{scope}{entry.category && ` · ${CATEGORIES[entry.category]}`}</p>
        </div>
        {unavailable ? <span className="text-xs text-[var(--text-muted)]">该知识已删除或不可见</span> : (
          <Link to={`/knowledge?entry=${encodeURIComponent(id)}`} className="inline-flex items-center gap-1 text-sm text-[var(--accent)] hover:underline">
            查看知识<ArrowUpRight className="size-4" />
          </Link>
        )}
      </Card>
    );
  }
  return (
    <Card className="my-3 max-w-3xl space-y-3 p-4">
      {library.data ? (
        <KnowledgeEditor draftTitle={title} library={library.data} initial={{
          scope: draft.scope ?? 'global', system_id: draft.system_id ?? null, category: draft.category ?? 'troubleshooting',
          title: draft.title ?? '', content_md: draft.content_md ?? '', tags: draft.tags ?? [],
          source: 'chat_draft', source_ref: draft.source_ref ?? '', revision: draft.revision,
        }} onSaved={setSaved} />
      ) : <p className="text-sm">{library.error?.message ?? '正在载入知识范围…'}</p>}
    </Card>
  );
}
