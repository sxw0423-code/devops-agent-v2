# 火山引擎 HiAgent 工作流 HTTP 节点对接指南（日志运维智能体 `es_ops`）

本文档说明如何将 DevOps Agent V2 的日志运维智能体（`es_ops`）接入**火山引擎 HiAgent 工作流 HTTP 请求节点**（适用于 HiAgent 侧无 LLM、纯工作流透传调用的场景）。

---

## 1. 准备工作：签发 API Key

1. 使用管理员账号登录 DevOps Agent V2 Web 控制面，进入 **「设置中心 → 用户与 API Keys」**；
2. 点击 **「签发 API Key」**：
   - **客户端名称**：如 `hiagent-es-ops`
   - **Scopes**：推荐 `es_ops:chat,es_ops:triage`（仅授权对外只读对话与分诊；也兼容 `es_ops:run` 或 `*`）
   - **每分钟限流**：按并发量设置（默认 `30/min`，上限 `600/min`）
3. 复制保存一次性明文密钥（形如 `ops_v2_xxxx...`）。

**鉴权方式**（二选一，均已豁免 CSRF）：
- `Authorization: Bearer ops_v2_xxxx...`
- 或 `X-API-Key: ops_v2_xxxx...`

> **安全边界**：对外对话接口 `/api/v1/es-ops/chat` 已强制做只读安全裁剪，仅开放已发布 DAG 剧本分诊与只读辅助工具，彻底禁止新建/修改剧本及无剧本盲扫生产 ES。

---

## 2. 推荐主力接口：`POST /api/v1/es-ops/chat`（多轮对话 / 零硬编码）

适合 HiAgent 面向用户（飞书/企微/客服/问答窗口）的纯工作流场景：
- 命中剧本时**零延迟直出**剧本结论 `report`；
- 缺参数、多剧本撞车、未命中、数据源异常时，由本平台内置 LLM 生成自然语言追问或说明放入 `answer`；
- 传同一个 `conversation_id` 即自动延续多轮上下文（第 2 轮用户补发手机号/订单号自动衔接上轮客诉）。

### 2.1 HiAgent HTTP 节点配置（同步模式，推荐节点超时 ≥ 90s）

- **Method**：`POST`
- **URL**：`https://<你的域名>[<APP_BASE_PATH>]/api/v1/es-ops/chat`
- **Headers**：
  - `Content-Type: application/json`
  - `Authorization: Bearer <API_KEY>`（或 `X-API-Key: <API_KEY>`）
- **Body（JSON）**（下方 `{{...}}` 为占位示意，请在 HiAgent HTTP 节点的变量选择器 `{x}` 中点选实际变量）：

```json
{
  "message": "{{开始节点.用户输入变量}}",
  "conversation_id": "{{HiAgent会话ID变量，如无则留空}}",
  "user_id": "{{HiAgent用户ID变量，可选}}",
  "inputs": null,
  "explicit_playbook_id": "",
  "async_mode": false,
  "include_details": false
}
```

> 模板变量未赋值时传入 `null`、`""` 或 `"null"` 均会自动忽略，不会触发 `422`。`conversation_id` 为**任意唯一字符串**即可（如 HiAgent 对话流内置的会话 ID、飞书群/私聊会话 ID 等）；留空时后端会自动生成新的 `conversation_id`（仅单轮生效，多轮需传入同一值）。

### 2.2 响应结构（固定扁平字段，永不缺键）

```json
{
  "task_id": "cht_a1b2c3d4e5f6...",
  "status": "completed",
  "answer": "核销失败原因：该券已于 2026-11-27 过期（错误码 ERR_COUPON_EXPIRED）。",
  "conversation_id": "hi_conv_001",
  "triage_status": "resolved",
  "selected_playbook_id": "pb_coupon_redeem",
  "selected_playbook_name": "优惠券核销排查",
  "probe_resolved": false,
  "missing_param_groups": [],
  "required_rule": "",
  "candidates": [],
  "error": "",
  "steps_used": 1,
  "total_ms": 2410.5
}
```

**关键字段说明**：
- `status`：`running | completed | failed`（工作流总状态；`completed` 时直接展示 `answer`，`failed` 时展示 `error`）。
- `triage_status`：`resolved | need_input | ambiguous | probe_empty | unsupported_scenario | failed | none`（可供 HiAgent 条件分支进一步分流）。
- `answer`：可直接返回给终端用户的中文结论或追问文本。

### 2.3 异步轮询模式（当 HiAgent HTTP 节点超时 < 60s 时推荐）

1. **HTTP 节点 1（提交任务）**：将上面 Body 中 `"async_mode": true`，接口立即返回 HTTP `202`：
   ```json
   {
     "task_id": "cht_xxx",
     "status": "running",
     "conversation_id": "hi_conv_001",
     "poll_url": "/api/v1/es-ops/chat/cht_xxx"
   }
   ```
2. **循环节点（每 3 秒轮询，上限 30 次）**：
   - **HTTP 节点 2**：`GET https://<你的域名>[<APP_BASE_PATH>]/api/v1/es-ops/chat/{{http1.task_id}}`（同样带 `Authorization` 或 `X-API-Key`）；
   - **跳出条件**：`status != "running"`；
   - 循环结束后直接输出 `answer`（若 `status == "failed"` 则输出 `error`）。

> 后台任务已内置超时保护与异常兜底，任何异常都会将状态置为 `failed` 并写入 `error`，不会永久停留在 `running`。不同 API Key 之间严格隔离，无法跨 Key 查询任务。

---

## 3. 备选接口：单次无状态分诊 & 剧本目录

| 接口 | 用途 | 适用场景 |
| --- | --- | --- |
| `POST /api/v1/triage` | 五阶段客诉自动分诊（支持 `async_mode: true`、`include_traces: false` 响应瘦身） | 工单系统/告警流水线单次触发，不需要多轮追问 |
| `GET /api/v1/triage/{run_id}?include_traces=false` | 轮询异步分诊结果 | 搭配 `POST /api/v1/triage` 异步模式 |
| `GET /api/v1/playbooks` | 拉取已启用剧本列表与 `required_rule` 入参契约 | HiAgent 动态展示可用剧本清单或指定 `explicit_playbook_id` |
| `POST /api/v1/playbooks/{pb_id}/run` | 显式直调指定剧本 | 已知剧本 ID 的确定性调用 |

---

## 4. 上线前 `curl` 联调自测

```bash
export BASE_URL="https://<你的域名>"
export API_KEY="ops_v2_<你的密钥>"

# 1. 验证鉴权与可用剧本目录
curl -fsS -H "X-API-Key: ${API_KEY}" "${BASE_URL}/api/v1/playbooks"

# 2. 同步多轮对话联调（第 1 轮）
curl -fsS -X POST "${BASE_URL}/api/v1/es-ops/chat" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer ${API_KEY}" \
  -d '{"message":"优惠券核销失败","conversation_id":"smoke_001"}'

# 3. 同步多轮对话联调（第 2 轮补参）
curl -fsS -X POST "${BASE_URL}/api/v1/es-ops/chat" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer ${API_KEY}" \
  -d '{"message":"手机号 13800138000","conversation_id":"smoke_001"}'
```
