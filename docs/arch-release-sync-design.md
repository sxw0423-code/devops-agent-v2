# 基于在线表格发版计划的部署架构自动提醒与更新闭环设计方案

## 1. 背景与建设目标

许多研发与运维团队将周度发版计划维护在私有化在线协作表格（如私有化部署的 WPS WebOffice 文档）中，且未提供标准开放 API。为避免架构拓扑图随每周发版逐渐失真，本方案将**定时调度、Excel 解析、LLM 变更影响分析、SMTP 邮件提醒、落地建图/确认与卡片「未确认更新」状态机**保留在 **`devops-agent-v2` 主应用**内，并将**按需无头浏览器拉取**拆分为独立的 **`wps-fetcher` HTTP 服务**（主镜像不安装 Chromium）：

1. **按计划自动拉取**：按配置的每周时间窗口（默认周一 08:30，可在设置页调整），主应用通过 HTTP 调用独立 `wps-fetcher` 的 `POST /v1/fetch`；服务启动一次性隔离无头浏览器会话，按配置完成文档访问与 `.xlsx` 导出，结束后立即销毁临时目录与进程。
2. **锁定本周发版与负责人**：按可配置的 Sheet 名与表头/列位映射解析表格（穿透合并单元格与多格式日期），筛选本周发版记录并按系统归并变更摘要与负责人。
3. **LLM 变更影响分析（Fail-Open）**：结合变更摘要与涉及模块信息，自动提炼变更内容与架构影响等级；LLM 未配置或异常时不阻断主流程。
4. **邮件提醒与直达落地**：通过平台 SMTP 向对应负责人发信并附带受鉴权的站内直达链接；进入后按系统名/别名匹配已有部署拓扑，或引导新建拓扑图。
5. **画布确认与状态闭环**：进入画布后弹窗确认本次发版是否需要更新拓扑，并在架构部署台系统卡片上实时维护「未确认更新」徽章，直至发布新版本或明确确认无需更新。

---

## 2. 总体架构与镜像边界

```mermaid
flowchart LR
    S["设置中心: 发版计划同步<br/>文档链接 + 认证配置 (SecretBox加密)"] -->|"同步前解密注入"| R
    T["主应用定时调度器<br/>每周定时 (Redis锁防重)"] --> R["主应用 release_sync<br/>协调同步、解析与发信"]
    R -->|"POST /v1/fetch<br/>WPS_FETCHER_TOKEN 认证"| B["独立 wps-fetcher HTTP 服务<br/>一次性无头 Chromium + CDP<br/>访问文档 -> 导出 .xlsx"]
    R -.->|"GET /healthz"| B
    B -->|"返回 .xlsx / 明确错误<br/>立即销毁浏览器与临时目录"| R
    R -->|"拉取失败/遇异常告警"| A["管理员邮箱"]
    R -->|"按发版日期筛选并归并系统"| C["平台 LLM 变更分析<br/>变更内容 + 架构影响等级"]
    C -->|"SMTP 邮件<br/>直达 task_id 链接"| D["系统负责人邮箱"]
    D -->|"点击链接 (支持登录后回跳)"| E["/architecture/release-entry"]
    E -->|"匹配系统名或别名"| F{"已有部署拓扑?"}
    F -->|"有"| G["进入画布 + 确认弹窗<br/>更新 / 无需更新 / 稍后"]
    F -->|"无"| H["创建新系统部署拓扑<br/>(或关联已有系统记别名)"]
    H --> G
    G --> I["架构部署台系统卡片<br/>显示/消除「未确认更新」徽章"]
```

### 独立无头拉取服务边界

| 项目 | 设计说明 |
| --- | --- |
| **主应用镜像（`deploy/Dockerfile`）** | `devops-agent-v2` 运行层不安装 Chromium，仅保留调度、解析、分析、发信及 HTTP 调用；通过 `sh deploy/export-image.sh` 独立构建 `linux/amd64` 镜像 |
| **独立拉取镜像（`wps-fetcher/Dockerfile`）** | 独立 `wps-fetcher` 镜像封装 Chromium 与纯标准库 CDP 客户端，默认端口 `8090`；通过 `sh deploy/export-wps-fetcher.sh` 独立导出 `linux/amd64` 镜像 |
| **主服务调用与认证** | 主应用使用 `deploy.env` 中的 `WPS_FETCHER_URL` 与 `WPS_FETCHER_TOKEN` 调用 `POST /v1/fetch` 和 `GET /healthz`；生产环境令牌至少 16 字符且两端一致 |
| **无状态一次性运行** | 每次拉取使用独立临时 `user-data-dir`，任务结束（无论成败）强制清理整棵浏览器进程树并删除临时目录，**不保留任何长期登录态或 Cookie** |
| **可选 SSO 表单登录** | 当目标站点重定向至配置的标准账号密码登录页（由 `login_url_keywords` 与可选选择器配置）时，使用从 `SecretBox` 解密注入的凭据完成授权登录；若检测到验证码、二次验证或登录失败，**立即中止并邮件通知管理员改用手工上传**，绝不绕过安全校验 |
| **多 Worker 调度安全** | 复用平台后台调度 + Redis 分布式锁模式，MySQL + Redis 双 Worker 拓扑下保证每周期仅执行一次拉取与发信 |
| **网络前置条件** | `wps-fetcher` 需能访问目标在线表格站点与对应认证站点；主应用仅需访问 `WPS_FETCHER_URL`（同 Compose 默认经内部网络 `8090/tcp` 通信） |

---

## 3. 核心业务链路与规则设计

### 3.1 定时调度与按需无头拉取

1. **主应用发起拉取**：按计划触发后调用 `GET /healthz` 与 `POST /v1/fetch`；`wps-fetcher` 启动一次性临时无头浏览器访问已配置的在线表格链接（如 `https://docs.example.com/weboffice/l/demo-release-plan`）。
2. **可选标准表单认证**：若重定向到匹配的登录页关键字，按配置的表单选择器填充授权凭据并等待跳回文档页；遇到验证码/MFA 立即终止。
3. **可配置导出步骤与下载校验**：等待表格加载完成后，按设置页配置的可定制导出步骤（`export_steps`）触发 `.xlsx` 导出，捕获下载响应并校验 ZIP 魔数与 SHA256。
4. **会话销毁与失败兜底**：下载完成后强制清理浏览器进程组与临时目录；若拉取或登录失败，记录失败批次并邮件通知管理员，可在设置中心使用「手工上传 Excel」应急补跑。

### 3.2 Excel 解析与本周窗口筛选

表格解析模块（`backend/app/domains/architecture/release_plan_parser.py`）支持自定义 Sheet 名（`sheet_name`）与排除状态（`excluded_statuses`），核心提取语义如下：

| 业务字段 | 用途 |
| --- | --- |
| **发版时间** | 判定记录是否落在目标自然周（默认 `Asia/Shanghai` 周一 00:00 ～ 周日 23:59） |
| **负责人 / 小组** | 支持常见分隔符拆分多人，映射至邮箱与平台用户 |
| **系统名称** | 匹配 `ArchSystem` 名称、编码或别名的主键 |
| **变更摘要与涉及模块** | 作为 LLM 变更影响分析的主输入 |
| **需求编号与版本状态** | 上下文展示与已上线/已关闭记录过滤 |

解析边界处理包括：**合并单元格穿透**（`openpyxl` 自动回填合并区左上角值）、**多格式日期解析**（Excel 序列号、`YYYY-MM-DD`、`YYYY/M/D`、`M月D日` 等）以及按 `(week_key, 归一化系统名)` 聚合归并。

### 3.3 负责人解析、邮件提醒与状态闭环

- **负责人中文名 → 邮箱三级解析**：
  1. **设置页通讯录覆盖表（最高优先级）**：解决重名或特殊人员映射；
  2. **LDAP 姓名倒查**：复用后端 `LDAP_URI` / `LDAP_BASE_DN`，按转义过滤器查询 `mail`、`sAMAccountName`/`uid`、`department`（支持可选部门关键字消歧及设置页「测试 LDAP 查姓名」）；
  3. **管理员兜底告警**：未匹配或重名未消歧时抄送管理员并标记 `mail_status = missing_email`。
- **直达链接与安全回跳**：邮件链接指向 `<PLATFORM_PUBLIC_URL><APP_BASE_PATH>/architecture/release-entry?task_id=<task_id>`；未登录用户跳 `/login?redirect=...`，严格限制站内相对路径防开放重定向。
- **状态机流转**：

```mermaid
stateDiagram-v2
    [*] --> pending: 本周发版命中(未确认更新)
    pending --> in_update: 点击「需要更新，立即修改拓扑」
    in_update --> updated: 画布点击「发布版本」(自动关联版本号)
    pending --> updated: 负责人直接修改并发布新版本
    pending --> confirmed_no_change: 点击「确认无需更新」(留痕备注)
    in_update --> confirmed_no_change: 评估后确认无需改动
```

- **系统未匹配处理**：落地页提供「创建新部署拓扑图（预填系统名，由负责人填写业务系统编码如 `order_api`、`pay_gw`）」或「关联已有系统并记住别名」二选一。
- **权限最小化**：通过邮件链接进入并命中为该发版任务负责人的用户，即使仅具备默认只读权限，也自动获得该任务确认权及对应系统协作者编辑权。

---

## 4. 数据模型与配置存储（兼容 SQLite 与 MySQL 8）

1. **扩展 `arch_systems`**：新增 `aliases: JSON`（默认 `[]`），存储发版表格中的历史曾用名或别名。
2. **新增 `arch_release_batches`（同步批次表）**：记录 `week_key`、`source`（`wps_scheduled | wps_manual_trigger | manual_upload`）、`file_sha256`、`sheet_name`、`total_rows`、`matched_system_count`、`mail_sent_count`、`status`、`error_message`、`triggered_by`。
3. **新增 `arch_release_tasks`（系统级发版确认任务表）**：记录 `(week_key, normalized_system_name)` 唯一键、`matched_system_id`、`release_date`、`owner_names`、`owner_emails`、LLM 摘要与影响等级、`status`、`mail_status`、`confirmed_by`、`published_version_no`。
4. **系统配置（`system_settings`）**：
   - `arch_release_sync`（非密配置）：`enabled`、`wps_doc_url`、`sso_username`、`export_steps`、`ignore_https_errors`、`login_url_keywords`、`schedule_weekday`、`schedule_time`、`platform_public_url`、`sheet_name`、`excluded_statuses`、`owner_directory`、`admin_alert_emails`。
   - `arch_release_sync_secret`（**`SecretBox` 加密存储**）：仅保存可选 SSO 密码与 LDAP 绑定密码，API 永不回传明文（仅回传 `has_password: bool`）。

---

## 5. REST API 契约

| 方法与路径 | 鉴权要求 | 核心用途 |
| --- | --- | --- |
| `GET /api/v2/settings/arch-release-sync` | 管理员 / `arch:manage` | 读取同步计划、文档链接、认证状态、通讯录与只读 `fetcher_status` |
| `PUT /api/v2/settings/arch-release-sync` | 管理员 / `arch:manage` | 更新同步计划与配置（密码留空不覆盖，`SecretBox` 加密落库） |
| `POST /api/v2/settings/arch-release-sync/test` | 管理员 / `arch:manage` | 调用 `wps-fetcher` 试跑拉取并校验 Sheet 解析预览（不落库、不发邮件） |
| `POST /api/v2/settings/arch-release-sync/test-ldap` | 管理员 / `arch:manage` | 测试按中文姓名查询 LDAP `mail` / `username` / `department` |
| `POST /api/v2/architecture/release-sync/run` | 管理员 / `arch:manage` | 立即触发完整拉取、解析、LLM 分析与发信（支持 `dry_run`、`target_date`、`send_mail`） |
| `POST /api/v2/architecture/release-sync/upload` | 管理员 / `arch:manage` | 设置中心应急手工上传 `.xlsx` 触发同等解析与发信流程 |
| `GET /api/v2/architecture/systems` | `arch:read` | 向后兼容扩展 `pending_release_count` 与 `latest_pending_release` |
| `GET /api/v2/architecture/release-tasks` | `arch:read` | 按 `week_key`、`status`、`system_id`、`unmatched_only` 查询发版任务 |
| `GET /api/v2/architecture/release-tasks/{task_id}` | `arch:read` | 落地页读取任务详情、匹配结果与候选系统 |
| `POST /api/v2/architecture/release-tasks/{task_id}/bind-or-create` | 编辑权 / 匹配负责人 | 创建新 `ArchSystem` 绑定或关联已有系统并追加别名 |
| `POST /api/v2/architecture/release-tasks/{task_id}/confirm` | 编辑权 / 匹配负责人 | 流转 `in_update` 或 `confirmed_no_change` 并写审计日志 |
| `POST /api/v2/architecture/systems/{system_id}/publish` | 已有接口 | 发布新版拓扑时自动核销该系统待确认发版任务为 `updated` |
| `POST /api/v2/architecture/release-tasks/{task_id}/remind` | `arch:manage` | 手工补发或催办提醒邮件 |

---

## 6. 安全与合规约束

- **零凭据泄漏**：SSO/LDAP 密码全程经 `SecretBox` 加密存储，`WPS_FETCHER_TOKEN` 仅保存于权限受控的 `deploy.env` / `wps-fetcher.env`，严禁进入日志、报错、API 响应或前端状态；每次拉取完立即销毁临时浏览器目录，不落盘长期 Cookie。
- **服务间认证与网络隔离**：生产环境 `WPS_FETCHER_TOKEN` 必须 ≥ 16 字符且两端一致；Compose 默认仅在内部网络暴露 `8090`，外部部署时应限制访问来源并按需启用 TLS。
- **严禁绕过反爬/验证码**：仅支持受授权的标准账号密码表单；遇到图形验证码、短信或二次验证立即中止并告警管理员改走手工上传。
- **进程与资源清理**：无头 Chromium 仅在 `wps-fetcher` 内以单实例互斥锁运行，超时强制 `os.killpg` 清理进程组并删除临时下载文件。
- **防开放重定向与越权**：登录回跳 `redirect` 仅允许 `/` 开头且非 `//` 的站内路径；所有绑定、建图与确认操作均由后端强制鉴权并记录审计日志。
