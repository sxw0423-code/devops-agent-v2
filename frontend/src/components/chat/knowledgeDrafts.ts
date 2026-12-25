import { useMemo } from 'react';
import type { ArtifactCardData } from '@/api/types';
import { useKnowledgeLibrary } from '@/components/knowledge/KnowledgeEditor';

type Message = {
  id: string;
  role: string;
  content: string;
  cards: ArtifactCardData[];
  status?: string;
  streaming?: boolean;
};

// Live turns and replay use the same ordering. Keep revisions in the first
// draft's slot without changing the original message history.
export function useKnowledgeDrafts<T extends Message>(messages: T[]) {
  // Observe the same data as the cards. Loading the form changes the timeline
  // height, and a successful save retires the original confirmation prompts.
  const { data } = useKnowledgeLibrary('', false);
  const saved = useMemo(() => new Set(data?.items.filter((entry) => entry.source === 'chat_draft')
    .map((entry) => entry.source_ref)), [data]);
  return useMemo(() => withKnowledgeDrafts(messages, saved), [messages, saved]);
}

function withKnowledgeDrafts<T extends Message>(messages: T[], saved: Set<string>) {
  const originals = new Map<string, { drafts: ArtifactCardData[]; index: number }>();
  let latestSaved = false;
  return messages.map((message): T & { knowledgeDrafts?: ArtifactCardData[] } => {
    if (message.role !== 'assistant') return message;
    if (latestSaved && message.content === '入库需要点击上方草稿卡片的「确认入库」按钮。文字回复不会保存知识。') {
      return { ...message, content: '文字回复没有提交知识，保存结果见上方卡片。' };
    }
    if (!message.cards.some((c) => c.kind === 'knowledge_draft')) return message;
    const cards = message.cards.filter((c) => c.kind !== 'knowledge_draft');
    if (message.streaming || message.status !== 'completed') return { ...message, cards };

    const knowledgeDrafts: ArtifactCardData[] = [];
    for (const card of message.cards) {
      if (card.kind !== 'knowledge_draft') continue;
      const ref = String(card.payload.source_ref || message.id);
      latestSaved = !!card.payload.saved_entry_id || saved.has(ref);
      const original = originals.get(ref);
      if (original) {
        original.drafts[original.index] = card;
      } else {
        originals.set(ref, { drafts: knowledgeDrafts, index: knowledgeDrafts.length });
        knowledgeDrafts.push(card);
      }
    }
    let content = message.content;
    if (!content.trim() || /(?:回复|输入)[^。！？\n]{0,40}入库/.test(content)) {
      content = knowledgeDrafts.length ? '已整理好知识草稿，请核对下方内容。' : '已更新上方的知识草稿。';
    }
    if (latestSaved && knowledgeDrafts.length && /草稿|核对|确认入库/.test(content)) content = '';
    return { ...message, cards, content, knowledgeDrafts };
  });
}
