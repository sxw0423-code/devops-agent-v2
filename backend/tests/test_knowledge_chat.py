"""Web chat → editable draft → explicit confirmation → replay, using local SQLite."""

import json

import httpx
import pytest

from app.agent_sdk.llm import LLMStreamChunk, LLMToolCall
from app.config import Settings
from app.db.models import ChatMessage
from app.domains.knowledge import chat
from app.main import create_app

ENTRIES = "/api/v2/knowledge/entries"


class DraftLLM:
    def __init__(self):
        self.requests = []

    async def stream_chat(self, *, profile, messages, tools=None):
        self.requests.append(list(messages))
        if not tools:
            yield LLMStreamChunk(
                kind="content",
                text='{"mode":"single","dispatches":[{"domain":"nginx","goal":"生成知识草稿"}]}',
            )
            yield LLMStreamChunk(kind="done")
            return
        prompt = messages[-1]["content"]
        if "继续排查" in prompt:
            yield LLMStreamChunk(kind="content", text="继续分析网关。")
            yield LLMStreamChunk(kind="done")
            return
        # Neither a premature model claim nor a free-form confirmation prompt
        # may be shown before or after the actual draft.
        yield LLMStreamChunk(kind="content", text="已保存，请回复确认入库。")
        if "没有工具" in prompt:
            yield LLMStreamChunk(kind="done")
            return
        content = "检查网关，联系 13800138000"
        if "补充" in prompt:
            content = "手工补充的记录，根因是连接超时"
        yield LLMStreamChunk(
            kind="done",
            tool_calls=[
                LLMToolCall(
                    id="draft",
                    name="draft_ops_knowledge",
                    arguments=json.dumps({"title": "网关", "content_md": content}),
                )
            ],
        )


@pytest.fixture
async def client(tmp_path):
    llm = DraftLLM()
    config = Settings(
        _env_file=None,
        APP_ENV="development",
        APP_AUTH_DISABLED=True,
        APP_DATA_DIR=tmp_path,
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'chat.db'}",
        REDIS_URL="",
    )
    app = create_app(settings=config, llm_client=llm, start_schedulers=False)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://app"
        ) as api,
    ):
        yield api, llm


async def turn(api, message, **kwargs):
    response = await api.post(
        "/api/v2/chat/stream", json={"message": message, **kwargs}
    )
    assert response.status_code == 200, response.text
    assert "已保存，请回复" not in response.text and "13800138000" not in response.text
    events = [
        json.loads(line[5:])
        for line in response.text.splitlines()
        if line.startswith("data:")
    ]
    assert events[-1]["type"] == "run.done"
    assert events[-1]["data"]["status"] == "completed"
    return events


async def test_card_is_the_only_write_and_revisions_keep_the_original_slot(client):
    api, llm = client
    first = await turn(api, "帮我记一下网关超时")
    sid = first[0]["data"]["session_id"]
    assert first[1]["data"]["label"] == "正在整理知识草稿…"
    assert [e["type"] for e in first[-3:]] == [
        "message.delta",
        "artifact.card",
        "run.done",
    ]
    assert first[-3]["data"]["delta"] == chat.INTRO
    draft = first[-2]["data"]["payload"]
    assert draft["content_md"] == "检查网关，联系 138****8000"
    assert draft["source_ref"] == first[0]["turn_id"]
    count = len(llm.requests)
    for prefix in (
        "",
        "[当前选中规则 id=1 path=abc target=xyz]\n",
        "[当前 Nginx 实例上下文: name=demo]\n",
    ):
        hint = await turn(api, prefix + "确认入库", session_id=sid)
        assert [e["type"] for e in hint] == ["run.start", "message.delta", "run.done"]
        assert hint[1]["data"]["delta"] == chat.CONFIRM
    assert len(llm.requests) == count
    edits = {
        **draft,
        "content_md": "手工补充的记录，token=placeholder",
        "category": "runbook",
        "title": "自定义网关手册",
        "tags": ["手工标签"],
    }
    updated = await turn(api, "补充一下根因分析", session_id=sid, knowledge_draft=edits)
    prompt = llm.requests[-1][-1]["content"]
    assert "手工补充的记录" in prompt and "placeholder" not in prompt
    assert updated[-3]["data"]["delta"] == chat.UPDATED
    revised = updated[-2]["data"]["payload"]
    assert revised["source_ref"] == draft["source_ref"]
    assert revised["revision"] == updated[0]["turn_id"]
    assert revised["title"] == edits["title"] and revised["category"] == "runbook"
    assert revised["tags"] == ["手工标签"] and "连接超时" in revised["content_md"]
    assert (await api.get(ENTRIES)).json()["items"] == []
    detail = (await api.get(f"/api/v2/chat/sessions/{sid}")).json()
    assert detail["messages"][1]["cards"][0]["payload"] == revised
    assert not any(m["cards"] for m in detail["messages"][2:])
    assert "placeholder" not in json.dumps(detail)

    entry = (await api.post(ENTRIES, json={**revised, "title": "核对后标题"})).json()
    assert "id" in entry
    replay = (await api.get(f"/api/v2/chat/sessions/{sid}")).json()
    card = replay["messages"][1]["cards"][0]["payload"]
    assert card["saved_entry_id"] == entry["id"]
    assert card["title"] == "核对后标题"
    saved = await turn(api, "确认入库", session_id=sid)
    assert saved[1]["data"]["delta"] == chat.SAVED
    assert len((await api.get(ENTRIES)).json()["items"]) == 1
    await turn(api, "继续排查", session_id=sid, explicit_domain="nginx")
    history = "\n".join(
        m["content"] for m in llm.requests[-1] if m["role"] == "assistant"
    )
    assert "已入库，无需再次确认" in history and "核对后标题" in history
    assert "待确认" not in history and "手工补充的记录" not in history
    assert chat.CONFIRM not in history


async def test_model_claim_without_card_never_reports_success(client):
    api, _ = client
    events = await turn(api, "帮我记一下没有工具的情况", explicit_domain="nginx")
    assert "未能生成" in events[-2]["data"]["delta"]
    assert not any(e["type"] == "artifact.card" for e in events)


def test_followup_does_not_consume_unrelated_requests_or_other_sessions():
    card = {"kind": "knowledge_draft", "payload": {"source_ref": "a", "title": "网关"}}
    draft = ChatMessage(role="assistant", turn_id="a", status="completed", cards=[card])
    other = ChatMessage(
        role="assistant", turn_id="b", status="completed", content="正在排查"
    )
    for text in (
        "修改告警规则",
        "修改告警规则标题",
        "不要补充根因",
        "如何修改知识草稿",
        "继续聊",
        "更新剧本草稿",
        "日志写着“补充根因”",
    ):
        assert chat.followup([draft], text, None, {}) == ("", None)
    assert chat.followup([draft, other], "补充根因", None, {}) == ("", None)
    assert chat.followup([draft], "确认入库", None, {"a": "saved"}) == (
        chat.SAVED,
        None,
    )
