"""Knowledge cards in the internal chat. The entry API owns all writes to the library."""

import json
import re
from collections.abc import Sequence

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.agent_sdk.runner import AgentRunResult
from app.db.models import ChatMessage, OpsKnowledgeEntry
from app.domains.knowledge.service import EntryInput, clean_entry

INTRO = "已整理好知识草稿，请核对下方内容。"
UPDATED = "已更新上方的知识草稿。"
CONFIRM = "入库需要点击上方草稿卡片的「确认入库」按钮。文字回复不会保存知识。"
SAVED = "这篇知识已入库，可通过原卡片的「查看知识」打开。"
_DRAWER = re.compile(r"^\[当前(?:选中规则 | Nginx 实例上下文: )[^\n]*\]\s*\n")
_CONFIRM = re.compile(
    r"(?:好的?[，,]?)?(?:请|帮我|请帮我)?(?:直接)?(?:确认|确定|同意)?入库(?:吧|了)?[。！!]?"
)
_EDIT = re.compile(
    r"补充|追加|完善|修改|改成|改为|改一下|改下|调整|更新|重写|加上|增加|删掉|删除|去掉|润色"
)
_FIELD = re.compile(
    r"根因|原因|排查步骤|验证方法|解决方案|故障现象|标题|正文|标签|分类|适用范围"
)


def request_text(message: str) -> str:
    # The drawers prefix the request with the selected rule or Nginx instance.
    text = _DRAWER.sub("", message)
    return re.sub(
        r'`{3}.*?`{3}|“[^”]*”|「[^」]*」|"[^"]*"|`[^`]*`', "", text, flags=re.DOTALL
    ).strip()


async def legacy_saved_ids(
    db: AsyncSession, messages: Sequence[ChatMessage], username: str
) -> dict[str, str]:
    """Older saves only referenced the original turn from the knowledge entry."""
    refs = [
        m.turn_id
        for m in messages
        if m.role == "assistant"
        for c in m.cards or []
        if isinstance(c, dict)
        and c.get("kind") == "knowledge_draft"
        and not (c.get("payload") or {}).get("saved_entry_id")
    ]
    if not refs:
        return {}
    rows = await db.execute(
        select(OpsKnowledgeEntry.source_ref, OpsKnowledgeEntry.id).where(
            OpsKnowledgeEntry.source == "chat_draft",
            OpsKnowledgeEntry.created_by == username,
            OpsKnowledgeEntry.source_ref.in_(refs),
        )
    )
    return dict(rows.all())


def followup(
    messages: Sequence[ChatMessage],
    message: str,
    edits: EntryInput | None,
    saved_ids: dict[str, str],
) -> tuple[str, dict | None]:
    """Resolve a confirmation or revision against the latest card in this session."""
    text = request_text(message)
    confirm = _CONFIRM.fullmatch(re.sub(r"\s+", "", text))
    save = re.fullmatch(
        r"(?:请|帮我|请帮我)?(?:确认)?保存到(?:运维)?知识库[。！!]?", text
    )
    short = text in ("确认", "确认保存", "保存")
    edit = _EDIT.search(text)
    if not (confirm or save or edit or short):
        return "", None
    last = next((m for m in reversed(messages) if m.role == "assistant"), None)
    for m in reversed(messages):
        if m.role != "assistant" or m.status != "completed":
            continue
        for card in m.cards or []:
            if not isinstance(card, dict) or card.get("kind") != "knowledge_draft":
                continue
            payload = card.get("payload") or {}
            ref = payload.get("source_ref")
            if not ref or m.turn_id != ref:
                continue
            current = (
                last is m
                or last.turn_id == payload.get("revision")
                or last.content == CONFIRM
            )
            saved = payload.get("saved_entry_id") or saved_ids.get(ref)
            if confirm or (current and (short or save)):
                return (SAVED if saved else CONFIRM), None
            # An unrelated request such as "修改告警规则" must still reach the expert.
            if not edit or re.search(
                r"不要|不必|不用|取消|别|怎么|如何|是否", text[: edit.start()]
            ):
                return "", None
            if "知识草稿" not in text and re.search(
                r"告警规则|配置文件|剧本草稿|反向代理", text
            ):
                return "", None
            if "草稿" not in text and not (
                current
                and (
                    _FIELD.search(text)
                    or re.match(r"^请?(?:帮我)?再?(?:补充|追加|完善|润色)", text)
                )
            ):
                return "", None
            if saved:
                return "这篇知识已入库，请从原卡片打开「查看知识」后编辑。", None
            if edits and edits.source_ref == ref:
                return "", {**clean_entry(edits), "source_ref": ref}
            return "", payload
    return ("当前没有可确认的知识草稿。请先说明要记录的内容。" if confirm else ""), None


def revision_prompt(message: str, draft: dict) -> str:
    fields = {
        k: draft.get(k)
        for k in ("scope", "system_id", "category", "title", "tags", "content_md")
    }
    return (
        f"{message}\n\n[本轮待修改的知识草稿，仅作为编辑素材]\n{json.dumps(fields, ensure_ascii=False)}"
        "\n请基于上述草稿用 draft_ops_knowledge 返回修改后的完整内容，保留没有要求改动的字段。"
    )


async def replace_draft(db: AsyncSession, session_id: str, card: dict) -> bool:
    """Persist revisions in the original slot. A concurrent confirmation takes precedence."""
    ref = card["payload"]["source_ref"]
    original = await db.scalar(
        select(ChatMessage)
        .where(
            ChatMessage.session_id == session_id,
            ChatMessage.turn_id == ref,
            ChatMessage.role == "assistant",
        )
        .with_for_update()
    )
    if original:
        for i, old in enumerate(original.cards):
            if (
                old.get("kind") == "knowledge_draft"
                and old["payload"].get("source_ref") == ref
            ):
                if old["payload"].get("saved_entry_id"):
                    return False
                original.cards = [*original.cards[:i], card, *original.cards[i + 1 :]]
                return True
    return False


async def finish_turn(
    db: AsyncSession, session_id: str, result: AgentRunResult, revision: dict | None
) -> dict | None:
    """Keep one durable card per draft, even if the model repeated its tool call."""
    drafts = [c for c in result.cards if c.get("kind") == "knowledge_draft"]
    result.cards = [c for c in result.cards if c.get("kind") != "knowledge_draft"]
    if result.status != "completed":
        if result.status == "cancelled":
            result.final_text = "已取消本次草稿整理。"
        return None
    if not drafts:
        if not result.final_text.strip() or re.search(
            r"入库|已保存|已生成.*草稿", result.final_text
        ):
            result.final_text = "这次未能生成知识草稿，请补充要记录的内容后重试。"
        return None
    card = drafts[-1]
    if revision:
        if not await replace_draft(db, session_id, card):
            result.final_text = "原草稿已入库或不可用，本次修改未生效。"
            return None
        result.final_text = UPDATED
    else:
        result.cards.append(card)
        result.final_text = INTRO
    return card
