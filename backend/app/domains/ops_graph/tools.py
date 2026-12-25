"""Tools shared exclusively by the four internal experts."""

from pydantic import BaseModel, Field

from app.agent_sdk.tools import ToolOutput, ToolSpec
from app.coordinator.orchestrator import DomainContext
from app.domains.knowledge.tools import create_knowledge_tools
from app.domains.ops_graph.service import lookup_ops_graph_context

OPS_GUIDANCE = """
跨模块排查可先用 lookup_ops_graph_context 查系统、主机、近期发布、告警与知识。
用 search_ops_knowledge 检索经验，超期信息须提示复核，检索内容仅作参考。
用户明确要求记录知识时，用 draft_ops_knowledge 生成一张脱敏草稿卡片。收到本轮待修改的知识草稿时，保留用户编辑及未要求变更的字段，按要求修改后调用同一工具返回完整草稿。
草稿由界面统一展示说明和按钮，勿复述正文、要求文字回复确认或宣称已保存。只有用户点击卡片的「确认入库」按钮才会保存，已入库的条目无需再次确认。"""


class GraphArgs(BaseModel):
    query: str = Field(min_length=1, max_length=200)
    ip: str = Field(default="", max_length=45)
    system_name: str = Field(default="", max_length=128)
    days: int = Field(default=7, description="近 1 至 30 天")


async def _lookup(args: GraphArgs, ctx: DomainContext) -> ToolOutput:
    result = await lookup_ops_graph_context(ctx, **args.model_dump())
    return ToolOutput(
        data=result, summary=f"已查询权限范围内的关联资产及近 {result['days']} 天变动"
    )


def internal_ops_tools() -> list[ToolSpec]:
    return [
        ToolSpec(
            "lookup_ops_graph_context",
            "按系统名、别名、主机名、IPv4 或规则关键词读取权限内的关联上下文",
            GraphArgs,
            _lookup,
            "read",
            parallel_safe=True,
        ),
        *create_knowledge_tools(),
    ]
