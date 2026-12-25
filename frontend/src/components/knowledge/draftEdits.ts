import type { ArtifactCardData, KnowledgeDraftPayload } from '@/api/types';

// Only mounted editors participate. A revision uses the form as it was when
// the user sent the request, even if they keep typing while the model runs.
const edits = new Map<string, { current: KnowledgeDraftPayload; submitted?: KnowledgeDraftPayload }>();

export function trackDraftEdits(data: KnowledgeDraftPayload) {
  const ref = data.source_ref;
  edits.set(ref, { ...edits.get(ref), current: data });
  return () => {
    // React also runs cleanup immediately before registering a new field value.
    queueMicrotask(() => {
      if (edits.get(ref)?.current === data) edits.delete(ref);
    });
  };
}

export function submittedDraft(sourceRef: string) {
  return edits.get(sourceRef)?.submitted;
}

export function draftEditsForMessage(messages: { cards: ArtifactCardData[]; status?: string }[], text: string) {
  const edit = /补充|追加|完善|修改|改成|改为|改一下|调整|更新|重写|加上|增加|删掉|删除|去掉|改下|润色/.exec(text);
  if (!edit || /不要|不必|不用|取消|别|怎么|如何|是否/.test(text.slice(0, edit.index))) return {};
  if (!/知识草稿|这份草稿|上面.*草稿/.test(text)) {
    if (/告警规则|配置文件|剧本草稿|反向代理/.test(text)) return {};
    if (!/草稿|根因|原因|排查步骤|验证方法|解决方案|故障现象|标题|正文|标签|分类|适用范围/.test(text)
      && !/^(?:请)?(?:帮我)?再?(?:补充|追加|完善|润色)/.test(text)) return {};
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].status && messages[i].status !== 'completed') continue;
    const card = messages[i].cards.find((item) => item.kind === 'knowledge_draft');
    if (!card) continue;
    const draft = edits.get(String(card.payload.source_ref));
    if (!draft || card.payload.saved_entry_id || !draft.current.title.trim() || !draft.current.content_md.trim()) break;
    draft.submitted = draft.current;
    return { knowledge_draft: draft.submitted };
  }
  return {};
}
