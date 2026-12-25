"""Internal-only tools. Creating a draft never commits an entry."""

import re

from fastapi import HTTPException
from pydantic import BaseModel, Field

from app.agent_sdk.tools import ToolCard, ToolOutput, ToolSpec
from app.coordinator.orchestrator import DomainContext
from app.domains.knowledge import chat, service


class SearchArgs(BaseModel):
    query: str = Field(min_length=1, max_length=500)
    category: service.Category | None = None
    system_id: str | None = None
    limit: int = Field(default=5, ge=1, le=10)


async def _search(args: SearchArgs, ctx: DomainContext) -> ToolOutput:
    rows = await service.search_entries(
        ctx.db,
        ctx.principal,
        args.query,
        system_id=args.system_id,
        category=args.category,
        limit=args.limit,
    )
    return ToolOutput(
        data=service.summaries(rows), summary=f"找到 {len(rows)} 篇相关运维知识"
    )


_DRAFT_INTENT = re.compile(
    r"记一下|记下来|沉淀(?:到|为|成|一下)?(?:运维)?知识|(?:写入|加入|存入|保存到|录入|整理到|收录到|记录?到|记入)(?:运维)?知识库"
    r"|(?:生成|创建|整理)(?:一份|一篇)?(?:运维)?知识草稿"
)
_NEGATION = re.compile(
    r"不要|不必|不用|不需要|无需|别|禁止|不想|取消|暂不|如何|怎么|是否|能否不|请勿"
)


def requests_draft(message: str) -> bool:
    # Ignore examples in code blocks or quoted passages. Only this turn can request a card.
    clauses = re.split(r"[，,。；;！!\n]", chat.request_text(message))
    return any(
        (intent := _DRAFT_INTENT.search(part))
        and not _NEGATION.search(part[: intent.start()])
        for part in clauses
    )


async def _draft(args: service.EntryInput, ctx: DomainContext) -> ToolOutput:
    original = ctx.knowledge_draft
    if not original and not requests_draft(ctx.raw_user_message):
        return ToolOutput(
            data={"error": "仅限用户本轮明确要求记录知识时生成草稿"}, is_error=True
        )
    try:
        # A body-only revision must not reset user-selected metadata to model defaults.
        if original:
            text = chat.request_text(ctx.raw_user_message)
            fields = {
                "title": "标题|题目",
                "tags": "标签",
                "category": "分类|类别",
                "scope": "范围|业务系统|全局公共",
                "system_id": "范围|业务系统|全局公共",
            }
            args = args.model_copy(
                update={
                    key: original[key]
                    for key, pattern in fields.items()
                    if key in original and not re.search(pattern, text)
                }
            )
        if args.scope == "system":
            await service.check_access(
                ctx.db, ctx.principal, args.scope, args.system_id, write=False
            )
        payload = service.clean_entry(args)
    except HTTPException as exc:
        return ToolOutput(data={"error": exc.detail}, is_error=True)
    payload.update(
        source="chat_draft",
        source_ref=original["source_ref"] if original else ctx.turn_id,
    )
    if original:
        payload["revision"] = ctx.turn_id
    return ToolOutput(
        data={"status": "draft", "message": "草稿仅可通过卡片按钮保存"},
        summary="已更新知识草稿" if original else "已生成知识草稿",
        cards=[ToolCard("knowledge_draft", "运维知识草稿", payload)],
        direct_reply=chat.UPDATED if original else chat.INTRO,
    )


def create_knowledge_tools() -> list[ToolSpec]:
    return [
        ToolSpec(
            "search_ops_knowledge",
            "按关键词搜索可见的知识摘要，超期内容需复核",
            SearchArgs,
            _search,
            "read",
            parallel_safe=True,
        ),
        ToolSpec(
            "draft_ops_knowledge",
            "明确要求记录知识或补充当前知识草稿时，返回完整的脱敏 Markdown 草稿。只能通过卡片按钮保存",
            service.EntryInput,
            _draft,
            "read",
            parallel_safe=False,
            may_reply_directly=True,
        ),
    ]
