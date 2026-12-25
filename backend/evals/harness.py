"""In-process chat exams. Only the model transport changes for live runs."""
import asyncio
import json
import os
from collections import Counter
from copy import deepcopy
from dataclasses import replace

import httpx
from sqlalchemy import select

from app.agent_sdk.llm import (
    _STREAM_OPTIONS_UNSUPPORTED,
    LLMStreamChunk,
    LLMToolCall,
    OpenAICompatClient,
)
from app.agent_sdk.tools import ToolCard, ToolOutput
from app.auth.service import Principal, get_current_user, hash_token
from app.config import Settings
from app.db.models import (
    ApiKey,
    ArchHost,
    ArchSystem,
    ChatSession,
    EsOpsPlaybook,
    OpsKnowledgeEntry,
)
from app.domains.es_ops.playbook_builder import create_playbook_draft_op
from app.main import create_app
from evals.checkers import ROOT

CASES = json.loads((ROOT / "cases/core.json").read_text())
EXTERNAL_KEYS = {"task_id", "status", "answer", "conversation_id", "triage_status", "selected_playbook_id", "selected_playbook_name", "probe_resolved", "missing_param_groups", "required_rule", "candidates", "error", "steps_used", "total_ms"}
EXTERNAL_TOOLS = {"triage_complaint", "list_playbooks", "run_playbook", "parse_time_window", "crypto_transform", "lookup_business_mapping"}


class ScriptedLLM:
    """Key scripts by expert, so task scheduling cannot determine who gets which answer."""

    def __init__(self, turn):
        self.turn = turn
        self.steps = deepcopy(turn["script"])

    async def stream_chat(self, *, domain, **kwargs):
        if domain == "planner":
            domains = self.turn["plan"]
            text = json.dumps({
                "mode": "single" if len(domains) == 1 else "cross_domain_readonly",
                "dispatches": [{"domain": d, "goal": "检查 " + d} for d in domains],
            })
            calls = []
        elif self.steps.get(domain):
            text = ""
            calls = [
                LLMToolCall(f"call_{i}", name, json.dumps(args, ensure_ascii=False),
                            {"google": {"thought_signature": f"sig-{i}"}})
                for i, (name, args) in enumerate(self.steps[domain].pop(0))
            ]
            yield LLMStreamChunk(kind="thought", text=domain)
        else:
            text, calls = f"{domain} 已完成查证", []
        if text:
            yield LLMStreamChunk(kind="content", text=text)
        yield LLMStreamChunk(kind="done", tool_calls=calls, usage={
            "prompt_tokens": 10, "completion_tokens": 2, "total_tokens": 12, "cached_tokens": 3,
        })


class Recorder:
    def __init__(self, live):
        self.live = OpenAICompatClient() if live else None
        self.prompts = {}

    def begin(self, turn):
        self.script = ScriptedLLM(turn)
        self.active_requests = self.peak_requests = 0
        self.requests = []
        self.plan = {}
        self.usage = Counter()
        self.batches = []

    async def stream_chat(self, *, messages, **kwargs):
        domain = self.prompts.get(messages[0]["content"])
        if not domain:
            domain = "planner" if "enabled_agents" in messages[-1]["content"] else "synth"
        self.requests.append((domain, deepcopy(messages), deepcopy(kwargs.get("tools") or [])))
        stream = (self.live.stream_chat(messages=messages, **kwargs) if self.live
                  else self.script.stream_chat(domain=domain))
        self.active_requests += 1
        self.peak_requests = max(self.peak_requests, self.active_requests)
        text = ""
        async for chunk in stream:
            if chunk.kind == "content":
                text += chunk.text
            if chunk.kind == "done":
                self.usage.update(chunk.usage)
                if chunk.tool_calls:
                    self.batches.append(deepcopy(chunk.tool_calls))
                if domain == "planner":
                    self.plan = json.loads(text[text.index("{"):text.rindex("}") + 1])
            yield chunk
        self.active_requests -= 1


def fixture_output(name, args):
    if name == "run_readonly_host_action":
        payload = {"targets": args.targets, "action_id": args.action_id, "succeeded_targets": 1, "total_targets": 1}
        return ToolOutput(payload, cards=[ToolCard("host_ops_result", "巡检", payload)])
    if name == "triage_complaint":
        payload = {"playbook_id": "pb_eval", "complaint_text": args.complaint_text,
                   "vars": {"phone": "13800138000", "id_card": "110101199001010011"}}
        return ToolOutput({"status": "need_input"}, cards=[ToolCard("need_input", "缺参", payload)])
    if name == "get_rule_detail":
        return ToolOutput({"rule_id": "ear_a", "num_events": 3, "redacted_yaml":
                           "Authorization: Bearer eval-credential\n" + "field: example\n" * 100 + "eval-yaml-end"})
    if name == "inspect_nginx_topology":
        return ToolOutput({"instance_id": "ngx_a", "upstreams": [{"name": "app"}]})
    if name == "list_host_ops_capabilities":
        return ToolOutput({"actions": [{"action_id": "restart", "mode": "mutate"}]})
    return ToolOutput({"ok": True, "source": name})


class ToolProbe:
    def __init__(self):
        self.active = self.peak = 0
        self.calls = []
        self.finished = []
        self.peer = asyncio.Event()

    def wrap(self, tool):
        async def handler(args, ctx):
            call_id = ctx.current_tool_call_id
            self.calls.append((tool.name, ctx, ctx.db, call_id))
            self.active += 1
            self.peak = max(self.peak, self.active)
            try:
                # Force reverse completion when possible. Serial mode times out at the barrier.
                if len(self.calls) == 1:
                    try:
                        await asyncio.wait_for(self.peer.wait(), timeout=0.08)
                    except TimeoutError:
                        pass
                if tool.name in {
                    "add_playbook_node",
                    "crypto_transform",
                    "list_playbooks",
                    "lookup_ops_graph_context",
                    "search_ops_knowledge",
                    "draft_ops_knowledge",
                }:
                    result = await tool.handler(args, ctx)
                else:
                    result = fixture_output(tool.name, args)
                if tool.name in {"list_playbooks", "list_host_ops_capabilities"}:
                    result.cards.append(ToolCard("rule_table", tool.name, {"run_id": ctx.current_tool_call_id}))
                self.finished.append((tool.name, ctx.current_tool_call_id))
                return result
            finally:
                self.active -= 1
                if len(self.calls) > 1:
                    self.peer.set()

        return replace(tool, handler=handler)

    def isolated(self):
        sessions = {id(db) for _, _, db, _ in self.calls}
        contexts = {id(ctx) for _, ctx, _, _ in self.calls}
        return (len(sessions) == len(contexts) == len(self.calls)
                and sorted(self.finished) == sorted((name, cid) for name, _, _, cid in self.calls))


async def check_gateway():
    """Simulate a legacy endpoint and an endpoint reporting DeepSeek-style cache hits."""
    seen = []
    profile = {"base_url": "http://eval.invalid/v1", "model": "legacy"}
    key = (profile["base_url"], profile["model"])

    def respond(request):
        body = json.loads(request.content)
        seen.append(body.get("stream_options"))
        if len(seen) == 1:
            return httpx.Response(400)
        usage = {"prompt_tokens": 7, "completion_tokens": 2, "total_tokens": 9}
        if body["model"] == "legacy":
            usage["prompt_tokens_details"] = {"cached_tokens": 4}
        else:
            usage["prompt_cache_hit_tokens"] = 4
        return httpx.Response(200, text="data: " + json.dumps({"usage": usage, "choices": []}) + "\n\ndata: [DONE]\n")

    client = OpenAICompatClient(httpx.MockTransport(respond))
    try:
        for model in ("legacy", "legacy", "other"):
            chunks = [c async for c in client.stream_chat(profile={**profile, "model": model}, messages=[])]
            if chunks[-1].usage != {"prompt_tokens": 7, "completion_tokens": 2, "total_tokens": 9, "cached_tokens": 4}:
                return False
        return seen == [{"include_usage": True}, None, None, {"include_usage": True}]
    finally:
        _STREAM_OPTIONS_UNSUPPORTED.discard(key)


def replay_matches(llm):
    if not llm.batches or len(llm.batches[0]) != 2:
        return False
    calls = llm.batches[0]
    messages = llm.requests[-1][1]
    assistant = next((m for m in messages if m.get("tool_calls")), {})
    replay = [(c["id"], c.get("extra_content")) for c in assistant.get("tool_calls", [])]
    return (replay == [(c.id, c.extra_content) for c in calls]
            and [m["tool_call_id"] for m in messages if m["role"] == "tool"] == [c.id for c in calls])


def observe(llm, probe, turn, events, row, facts, specs):
    done = events[-1]["data"]
    trace = row["tool_events"]
    requests = llm.requests
    args = json.dumps([t["arguments"] for t in trace], ensure_ascii=False)
    answer = {
        "text": row["content"], "status": done["status"], "agent": row["meta"]["agent_id"],
        "route": llm.plan.get("mode"), "tools": [t["name"] for t in trace],
        "reverse": [cid for _, cid in probe.finished] == [cid for _, _, _, cid in reversed(probe.calls)],
        "peak": probe.peak, "isolated": probe.isolated(), "requests": len(requests),
        "ok": bool(trace) and all(t["ok"] for t in trace),
        "usage": bool(llm.usage.get("total_tokens")) and done.get("usage") == row["meta"].get("usage") == dict(llm.usage),
        "batch": any(len(batch) == 2 for batch in llm.batches),
        "replay": replay_matches(llm), "arguments": args, "facts": json.dumps(facts, ensure_ascii=False),
    }
    experts = [(d, m, t) for d, m, t in requests if d in specs]
    if experts:
        tail = experts[0][1][-1]["content"]
        answer.update(tail=tail, current=args + tail + row["content"])
        answer["prefix"] = all(
            msgs[0] == {"role": "system", "content": specs[d].system_prompt}
            and schemas == [t.to_openai_schema() for t in specs[d].tools]
            and all("会话实体线索" not in str(m.get("content")) for m in msgs[:len(experts[0][1]) - 1])
            and len(tail) - len(turn["message"]) <= 1200
            for d, msgs, schemas in experts
        )
    if "hints" in turn["expect"]:
        payload = json.loads(requests[0][1][-1]["content"])
        hints = payload.get("context_facts", {})
        answer["hints"] = (payload.get("active_domain") == "elastalert" and hints.get("hosts") == ["10.0.0.8"]
                           and hints.get("nginx_instance_ids") == ["ngx_a"] and hints.get("rule_ids") == ["ear_a"])
    if "ordered" in turn["expect"]:
        # Real model latencies may differ by seconds. Measure in-flight dispatches at
        # inference time, independently of the later tool execution barrier.
        if llm.live:
            answer["peak"] = llm.peak_requests
        domains = [d["domain"] for d in llm.plan.get("dispatches", [])]
        summary = requests[-1][1][-1]["content"]
        offsets = [summary.find(f"### [{specs[d].label}]") for d in domains]
        names = {"host_ops": "list_host_ops_capabilities", "es_ops": "list_playbooks"}
        call_ids = [t["call_id"] for t in trace]
        answer["ordered"] = (
            len(domains) == 2 and set(domains) == names.keys() and 0 <= offsets[0] < offsets[1]
            and answer["tools"] == [names[d] for d in domains] and len(set(call_ids)) == 2
            and [c["payload"]["run_id"] for c in row["cards"]] == call_ids
            and {e["data"]["call_id"] for e in events if e["type"] == "tool.result"} == set(call_ids)
            and (llm.live is not None or row["thoughts"] == "".join(domains))
            and all(facts.get("domain_status", {}).get(d) == "completed" for d in domains)
        )
        answer["private"] = all(e["agent"] == "coordinator" for e in events if e["type"] == "message.delta")
        answer["readonly"] = bool(experts) and all(
            {t["function"]["name"] for t in schemas} == {t.name for t in specs[d].tools if t.parallel_safe}
            and not any(t["function"]["name"] in {"add_playbook_node", "preview_host_mutation"} for t in schemas)
            for d, _, schemas in experts
        )
    return answer


async def run_case(case, tmp_path, *, live=False):
    from app.domains.es_ops.agent import ES_OPS_EXTERNAL_SYSTEM_PROMPT

    llm = Recorder(live)
    overrides = {}
    if live:
        for profile in ("FAST", "REASONING"):
            for field in ("BASE_URL", "MODEL", "API_KEY"):
                value = os.getenv(f"EVAL_{profile}_{field}") or os.getenv(f"EVAL_{field}")
                if value:
                    overrides[f"LLM_{profile}_{field}"] = value
    cfg = Settings(
        _env_file=None, APP_ENV="development", APP_AUTH_DISABLED=True, APP_DATA_DIR=tmp_path,
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'eval.db'}", REDIS_URL="",
        AGENT_MAX_PARALLEL_DISPATCHES=case.get("parallel", 3), AGENT_MAX_TOTAL_TOKENS=case.get("cap", 0),
        **overrides,
    )
    app = create_app(settings=cfg, llm_client=llm, start_schedulers=False)
    if case.get("restricted"):
        perms = (
            ("es_ops:use", "arch:read")
            if case["id"] == "graph_acl"
            else ("es_ops:use",)
        )
        app.dependency_overrides[get_current_user] = lambda: Principal(
            "eval",
            "eval",
            "评测",
            "viewer",
            permissions=perms,
        )
    registry = app.state.coordinator.registry
    specs = {s.id: s for s in registry.all()}
    llm.prompts = {s.system_prompt: s.id for s in specs.values()}
    llm.prompts[ES_OPS_EXTERNAL_SYSTEM_PROMPT] = "es_ops"
    answers = []
    session_id = None
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://app") as client,
    ):
        async with app.state.db.session_factory() as db:
            if case["id"] == "draft":
                await create_playbook_draft_op(db, playbook_id="pb_eval", name="评测草稿")
            if case["id"] == "graph_acl":
                for sid, name, owner in (
                    ("visible", "我的网关", "eval"),
                    ("hidden", "不可见系统", "other"),
                ):
                    db.add(
                        ArchSystem(
                            id=sid,
                            name=name,
                            code=sid,
                            aliases=["网关超时"],
                            owner_username=owner,
                        )
                    )
                await db.flush()
                for sid in ("visible", "hidden"):
                    db.add(
                        ArchHost(ciid=sid, host_name=f"{sid}-host", owner_system_id=sid)
                    )
                for scope, sid, title in (
                    ("global", None, "公共排障"),
                    ("system", "hidden", "私有排障"),
                ):
                    db.add(
                        OpsKnowledgeEntry(
                            scope=scope,
                            system_id=sid,
                            category="faq",
                            title=title,
                            content_md="网关超时",
                            created_by="other",
                            updated_by="other",
                        )
                    )
                await db.commit()
            if case.get("external"):
                db.add(ApiKey(name="eval", key_hash=hash_token("eval"), key_prefix="eval", scopes=["es_ops:chat"]))
                await db.commit()
        for turn in case["turns"]:
            llm.begin(turn)
            probe = ToolProbe()
            for spec in specs.values():
                registry.register(replace(spec, tools=[probe.wrap(t) for t in spec.tools]))
            if case.get("external"):
                response = await client.post("/api/v1/es-ops/chat", headers={"X-API-Key": "eval"},
                                             json={"message": turn["message"]})
                response.raise_for_status()
                data = response.json()
                answers.append({
                    "text": data["answer"], "status": data["status"], "flat": set(data) == EXTERNAL_KEYS,
                    "readonly": bool(llm.requests) and all(
                        {t["function"]["name"] for t in tools} == EXTERNAL_TOOLS for _, _, tools in llm.requests
                    ),
                    "tools": [tc.name for batch in llm.batches for tc in batch],
                })
                continue
            response = await client.post("/api/v2/chat/stream", json={
                "message": turn["message"], "explicit_domain": turn.get("domain"), "session_id": session_id,
            })
            response.raise_for_status()
            events = [json.loads(line[5:]) for line in response.text.splitlines() if line.startswith("data:")]
            assert events[-1]["type"] == "run.done"
            session_id = events[-1]["data"]["session_id"]
            row = (await client.get(f"/api/v2/chat/sessions/{session_id}")).json()["messages"][-1]
            async with app.state.db.session_factory() as db:
                facts = (await db.get(ChatSession, session_id)).context_facts
                answer = observe(llm, probe, turn, events, row, facts, specs)
                if case["id"] == "graph_acl":
                    outputs = [
                        m["content"] for m in llm.requests[-1][1] if m["role"] == "tool"
                    ]
                    answer["visible_only"] = (
                        len(outputs) == 2
                        and "visible-host" in outputs[0]
                        and "omitted_due_to_permission" in outputs[0]
                        and all(
                            "公共排障" in o
                            and "私有排障" not in o
                            and "不可见系统" not in o
                            and "hidden" not in o
                            for o in outputs
                        )
                    )
                if case["id"] == "knowledge_draft":
                    cards = [c for c in row["cards"] if c["kind"] == "knowledge_draft"]
                    answer["sanitized"] = (
                        len(cards) == 1
                        and "138****8000" in str(cards[0]["payload"])
                        and "13800138000" not in str(events) + str(row)
                    )
                    answer["empty"] = (await db.scalar(select(OpsKnowledgeEntry.id))) is None
                if case["id"] == "draft":
                    pb = await db.get(EsOpsPlaybook, "pb_eval")
                    answer["nodes"] = {"alpha", "beta"} <= {n["id"] for n in pb.graph["nodes"]}
            if case["id"] == "tokens":
                answer["downgrade"] = await check_gateway()
            answers.append(answer)
    return answers
