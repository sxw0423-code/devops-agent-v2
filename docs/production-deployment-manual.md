# DevOps Agent V2 生产环境部署操作手册

> **适用版本**：`devops-agent-v2:<TAG>`（例如 `2.x.y-amd64`）
> **架构平台**：`linux/amd64`（主应用容器内置 React 19 SPA + FastAPI 后端；发版计划自动同步使用独立 `wps-fetcher` sidecar）
> **已包含生产能力**：
> - **现代悬浮式 AI 对话台（`/`）**：居中 Hero + 底部悬浮输入舱（内联领域切换与动态占位符）、占位符模板卡（点击仅填充不误发）、左侧按时间分组最近会话与底部用户胶囊卡；
> - **ES 运维智能体（`es_ops`）**：五阶段客诉分诊引擎（自动画像编译 + 必要参数校验 + 并发 30s 首跳只读探针消歧与缓存复用）、统一单出口 + 连线条件（含 `else` 兜底）React Flow DAG 画布、节点内联字典映射、多步对话式复杂 DAG 剧本构建、V1 剧本无损导入、统一机器接口 `POST /api/v1/triage`（同步/异步）与 `POST /api/v1/playbooks/{id}/run`；
> - **自助主机运维智能体（`host_ops`）**：单轨统一「策略分级受控命令引擎」（统一收敛主机巡检、磁盘钻取、多源网络连通性诊断与低风险受控变更；零固定脚本、零新增端口/常驻进程、Python 3.9+ 标准库零 pip），支持运维机 `catalog.yaml` 声明式一键同步（15 项内置能力 + 零代码扩展）、IP/CIDR 默认拒绝 Scope 白名单、只读直出结果卡与变更本人确认卡（CAS + `preview_digest` + 5 分钟 TTL + 可选接入统一审批）；
> - **ElastAlert 告警规则智能体（`elastalert`）**：规则目录浏览、模糊告警反查、保注释单条/批量 AST Patch 预览、统一审批与独立 Gateway 落盘；
> - **发版计划自动同步**：主应用通过 HTTP 调用独立 `wps-fetcher` 无头浏览器 sidecar 拉取在线表格 `.xlsx`，再完成解析、分析、提醒与拓扑确认；主应用镜像不内置 Chromium；
> - **平台底座**：统一审批流、精简设置控制面、RESP2 兼容及自动重连 Redis 总线、LDAP/RBAC/API Key 安全认证。

---

## 1. 交付物清单与完整性校验

生产离线交付包位于构建仓库 `.artifacts/` 与根目录：

| 文件 | 用途 |
| --- | --- |
| `.artifacts/devops-agent-v2_<TAG>.tar` | 离线 Docker 镜像包（强制核验 `linux/amd64`） |
| `.artifacts/devops-agent-v2_<TAG>.tar.sha256` | 主镜像 SHA256 校验文件（由 `deploy/export-image.sh` 生成） |
| `.artifacts/wps-fetcher_<TAG>.tar` | 发版计划自动同步使用的独立无头浏览器 sidecar 镜像（`linux/amd64`，例如 `1.0.0-amd64`） |
| `.artifacts/wps-fetcher_<TAG>.tar.sha256` | `wps-fetcher` 离线镜像 SHA256 校验文件 |
| `docker-compose.yml` | 生产推荐 Compose（对接企业已有 MySQL 8 + Redis 7，包含 `wps-fetcher` sidecar） |
| `deploy/docker-compose.yml` | 一体化 Compose（内置 MySQL 8 + Redis 7，适用于独立单机） |
| `deploy/.env.example` | 主应用环境变量配置模板（部署时复制为 `deploy.env`，含 `WPS_FETCHER_URL` / `WPS_FETCHER_TOKEN`） |
| `deploy/wps-fetcher.env.example` | `wps-fetcher` 环境变量模板（同 Compose 部署时复制为 `wps-fetcher.env`） |
| `deploy/host-ops/` | HostOps 运维机受控包装器（`devops-host-ops`、`catalog.yaml` 和自动生成的 `catalog.json`、`install-bastion.sh`，含网络连通性探测），详见 `docs/host-ops-bastion-runbook.md` |
| `.artifacts/elastalert-gateway-v2-<VERSION>-linux-amd64.tar.gz` | 独立单进程 ElastAlert Gateway V2 服务包（零 Python / 无容器依赖，`linux/amd64`） |
| `.artifacts/elastalert-gateway-v2-<VERSION>-linux-amd64.tar.gz.sha256` | Gateway 离线服务包 SHA256 校验文件 |

在生产目标宿主机上传交付物后，**首先校验 SHA256**：

```bash
sha256sum -c devops-agent-v2_<TAG>.tar.sha256
sha256sum -c wps-fetcher_<WPS_TAG>.tar.sha256
```

`wps-fetcher` 在构建仓库独立导出，不与主应用镜像捆绑：

```bash
sh deploy/export-wps-fetcher.sh
# 输出：.artifacts/wps-fetcher_<TAG>.tar 与 .artifacts/wps-fetcher_<TAG>.tar.sha256
# 如需指定版本：RELEASE_TAG=1.0.0-amd64 sh deploy/export-wps-fetcher.sh
```

该 sidecar 镜像在目标主机**导入一次即可跨常规 `devops-agent-v2` 版本升级复用**；仅需要升级 WPS 拉取服务时，才重新导出、校验并导入新的 `wps-fetcher` 镜像。

---

## 2. 宿主机与外部基础设施前置要求

### 2.1 宿主机要求
- **操作系统**：Linux x86_64（`amd64`），建议 4C 8G 及以上，磁盘预留 ≥ 20 GB。
- **容器运行时**：Docker Engine ≥ 24.0 + Docker Compose v2（`docker compose version`）。
- **网络放通**：
  - 入站：反向代理 / Nginx → 容器 `8000/tcp`（推荐前置 HTTPS 终止）；
  - 出站：主应用容器 → 企业 MySQL `3306/tcp`、Redis `6379/tcp`、OpenAI 兼容大模型推理端点（Fast / Reasoning）、只读 ES 集群、只读业务 MySQL、LDAP/LDAPS 服务，以及受控运维机 SSH `22/tcp`；
  - 发版计划自动同步：主应用 → `WPS_FETCHER_URL`（同 Compose 时为 `wps-fetcher:8090`），`wps-fetcher` → 目标在线表格站点及对应企业 SSO 认证站点；主应用不再直接运行浏览器或访问在线文档页面。

### 2.2 企业 MySQL 8 预建库与最小权限账号（推荐）
在企业 MySQL 8 实例执行以下 SQL 创建独立业务库（首次启动容器会自动创建全部 11 张表）：

```sql
CREATE DATABASE IF NOT EXISTS devops_agent_v2
  DEFAULT CHARACTER SET utf8mb4
  DEFAULT COLLATE utf8mb4_unicode_ci;

CREATE USER IF NOT EXISTS 'devops_v2'@'%' IDENTIFIED BY '<请替换为强随机密码>';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, REFERENCES
  ON devops_agent_v2.* TO 'devops_v2'@'%';
FLUSH PRIVILEGES;
```

### 2.3 企业 Redis 7（推荐）
- 准备 Redis 连接地址，**推荐使用默认库 `/0`**（如 `redis://:<password>@<redis-host>:6379/0`；多数企业 Redis 代理/集群仅允许 DB `0`，且平台已强制 RESP2 协议并支持自动重连）。
- 同时配置 **MySQL + Redis** 后，容器启动脚本 `entrypoint.sh` 会自动以 **2 workers** 模式运行，并通过 Redis 实现多 worker 跨进程流式停止、限流与协作；若未配置 Redis 则自动降级为单 worker 模式。

---

## 3. 生产安装与启动步骤

### 3.1 准备部署目录并导入离线镜像

```bash
mkdir -p /opt/devops-agent-v2/data
cd /opt/devops-agent-v2

# 1. 导入主应用与 wps-fetcher 离线镜像
docker load -i /path/to/devops-agent-v2_<TAG>.tar
docker load -i /path/to/wps-fetcher_<WPS_TAG>.tar

# 2. 核验两个镜像架构均为 linux/amd64
docker image inspect devops-agent-v2:<TAG> --format '{{.Os}}/{{.Architecture}}'
docker image inspect wps-fetcher:<WPS_TAG> --format '{{.Os}}/{{.Architecture}}'
# 预期输出：均为 linux/amd64

# 3. 修正主应用数据卷权限（容器内非 root 用户 UID=10001）
chown -R 10001:10001 /opt/devops-agent-v2/data
```

### 3.2 生成并配置 `deploy.env`（安全红线必读）

> **生产安全硬红线（违反时容器将主动拒绝启动）**：
> 1. 必须设置 `APP_ENV=production` 与 `APP_AUTH_DISABLED=false`；
> 2. 必须设置高熵随机主密钥 `APP_SECRET_KEY`（至少 24 字符，用于加密数据库中所有 ES/MySQL/SSH/LLM 凭据，**切勿丢失或随意更换**）；
> 3. 首次启动必须设置强随机初始管理员密码 `APP_ADMIN_PASSWORD`，登录后建议立刻在「设置中心 → 个人偏好」修改。

```bash
# 生成 48 字节高熵主密钥
openssl rand -hex 32
```

在 `/opt/devops-agent-v2/deploy.env` 写入生产配置（参考模板 `deploy/.env.example`）：

```ini
APP_ENV=production
APP_LOG_LEVEL=DEBUG
APP_PORT=8000
APP_AUTH_DISABLED=false
# 前置 HTTPS 反向代理时务必设为 true；纯内网 HTTP 访问时设为 false
APP_COOKIE_SECURE=true
APP_DATA_DIR=/app/data
APP_SECRET_KEY=<此处粘贴 openssl rand -hex 32 生成的值>

# 企业 MySQL 8 + Redis 7（Redis 代理/集群仅支持 DB 0，建议统一使用 /0）
DATABASE_URL=mysql+aiomysql://devops_v2:<密码>@<mysql-host>:3306/devops_agent_v2?charset=utf8mb4
REDIS_URL=redis://:<redis-password>@<redis-host>:6379/0

# 首次建库引导管理员（仅首次用户表为空时生效）
APP_ADMIN_USERNAME=admin
APP_ADMIN_PASSWORD=<首次强随机密码>

# 双模型默认值（启动后也可在「设置中心 → 双模型与编排预算」热更新）
LLM_FAST_BASE_URL=http://<llm-gateway>/v1
LLM_FAST_MODEL=<fast-model-name>
LLM_FAST_API_KEY=<可选>
LLM_REASONING_BASE_URL=http://<llm-gateway>/v1
LLM_REASONING_MODEL=<reasoning-model-name>
LLM_REASONING_API_KEY=<可选>

# 发版计划自动同步：独立 wps-fetcher 服务
# 同 Compose 部署使用 http://wps-fetcher:8090；外部服务替换为其实际 HTTP(S) URL
WPS_FETCHER_URL=http://wps-fetcher:8090
WPS_FETCHER_TOKEN=<与 wps-fetcher.env 相同的高熵令牌，生产至少 16 字符>
WPS_FETCHER_TIMEOUT_SECONDS=210
WPS_FETCHER_VERIFY_TLS=true

# 多进程反代透传客户端 IP 白名单（如前置 Nginx 内网 IP）
FORWARDED_ALLOW_IPS=127.0.0.1,<nginx-proxy-ip>
```

保护配置文件权限：

```bash
chmod 600 /opt/devops-agent-v2/deploy.env
```

### 3.3 配置独立 `wps-fetcher` sidecar（发版计划自动同步）

`wps-fetcher` 是独立的 WPS 无头浏览器 HTTP 服务，镜像由 `wps-fetcher/Dockerfile` 构建，默认监听 `8090`。主应用通过 `POST /v1/fetch` 请求拉取，通过 `GET /healthz` 检查健康状态；Chromium 不安装在 `devops-agent-v2` 主镜像中。

生成独立高熵共享令牌，并将同一个值填入 `deploy.env` 与 `wps-fetcher.env`：

```bash
openssl rand -hex 24
```

同 Compose 部署时，在 `/opt/devops-agent-v2/wps-fetcher.env` 写入（参考 `deploy/wps-fetcher.env.example`）：

```ini
# 生产环境至少 16 字符，必须与 deploy.env 的 WPS_FETCHER_TOKEN 完全一致
WPS_FETCHER_TOKEN=<此处粘贴生成的高熵令牌>
# WPS_FETCHER_PORT=8090
# WPS_FETCHER_MAX_TIMEOUT_SECONDS=300
```

```bash
chmod 600 /opt/devops-agent-v2/wps-fetcher.env
```

如使用外部 `wps-fetcher`，在其服务主机配置上述 `wps-fetcher.env`，并将主应用 `deploy.env` 的 `WPS_FETCHER_URL` 改为该服务可达的 HTTP(S) 地址；两端令牌仍须一致。Compose 默认仅在内部网络暴露 `8090`，不发布宿主机端口。

### 3.4 启动服务与健康验证

```bash
cd /opt/devops-agent-v2
IMAGE_TAG=<TAG> WPS_FETCHER_IMAGE_TAG=<WPS_TAG> docker compose up -d

# 查看启动日志与容器健康状态
docker compose logs --tail=50 devops-agent-v2 wps-fetcher
docker compose ps
curl -fsS http://127.0.0.1:8000/api/v2/healthz
# 预期输出：{"status":"ok","version":"...","agents":["es_ops","host_ops","elastalert"]}

# 检查独立拉取服务健康端点
docker compose exec -T wps-fetcher curl -fsS http://127.0.0.1:8090/healthz
```

### 3.5 前置 Nginx HTTPS 反向代理关键配置（务必关闭 SSE 缓冲！）

```nginx
location / {
    proxy_pass http://127.0.0.1:8000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    # SSE 流式对话和架构图实时协同都需要关闭缓冲并放宽读超时
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 300s;
}
```

---

### 3.6 架构图多人实时协同

主应用前后端需配套升级，无需新开端口或升级运维机包装器。协同使用同源 HTTP POST 和 SSE。单进程可以使用内存记录在线状态。多进程或多副本部署时，各实例须使用同一数据库和同一 Redis 库，并确保上方反向代理配置覆盖 `/api/v2/architecture/systems/{id}/collaboration`。

用两个有编辑权限的账号打开同一系统的「工作草稿」，确认双方能看到在线成员和对方的光标。移动节点、修改属性或增删连线后，检查另一端能否看到变化。多人在线时修改自动保存到草稿，发布仍需手动确认。切至「已发布视图」会退出草稿协同。

断线时请保持页面打开。重连会读取最新草稿，合并不冲突的修改。同一字段有冲突时，先核对双方的内容，再选择「保留我的修改」或「采用对方修改」。尚未同步的改动只在当前页面内存中，刷新或关闭页面会丢失。

## 4. 首次上线初始化清单（在 Web 控制面完成）

1. **登录与改密**：访问 `https://<你的域名>/login`，使用 `APP_ADMIN_USERNAME` / `APP_ADMIN_PASSWORD` 登录，在「设置中心 → 个人偏好」立即修改管理员密码。
2. **验证系统健康**：打开「设置中心 → 系统健康总览」，确认数据库（`mysql`）与 Redis（`redis`）状态均为 **正常**。
3. **验证双模型 Function Calling**：进入「设置中心 → 双模型与编排预算」，分别点击 Fast 与 Reasoning 模型右侧 **「测 FC」** 确认连通与工具调用正常；按需调整步数与超时预算。
4. **接入统一数据源（ES / 只读 MySQL）**：进入「设置中心 → 统一数据源中心」，录入生产只读 ES 集群与只读业务 MySQL，点击 **「测试」** 确认返回集群版本。
5. **迁移或新建 ES 运维 DAG 剧本**：
   - 进入一级导航 **「ES 运维画布」**，点击右上角 **「导入 / 导出」**，可一键导出当前或全部 V2 剧本 JSON，或直接上传/粘贴 V1 或 V2（单个/批量）JSON 自动识别导入（支持跨环境一键覆盖目标数据源 ID）；也可在对话台通过多轮对话直接构建复杂剧本草稿并点击「在画布中打开」「启用发布」。
   - 业务分类等字典码表直接在 `客诉解析 (intake)` 节点的 **「内联码表映射」** 中维护（支持两列批量粘贴导入）；顶部 **「路由画像与探针」** 抽屉可维护业务系统、典型例句、排除边界并实时模拟五阶段路由。
6. **接入 HostOps 自助主机运维与网络连通性诊断（受控虚机下放）**：
   - 将 `deploy/host-ops/` 拷贝至运维机并以 root 执行 `sh install-bastion.sh`（自动安装 `/usr/local/sbin/devops-host-ops` 与 `/etc/devops-host-ops/catalog.yaml`，内置 15 项巡检/磁盘钻取/多源网络连通性/建用户/NTP 规则，不改动 `/root/.ssh/authorized_keys`），按 `docs/host-ops-bastion-runbook.md` 在 `0600` 的 `/etc/devops-host-ops/runner.env` 中填好 `$6$` SHA-512 初始密码哈希与内网 NTP 地址；
   - 在「设置中心 → 受控主机与 SSH」录入运维机、勾选 `host_ops_bastion` 角色并填好 `opsadmin` 私钥或加密口令，依次点击 **「信任指纹」** → **「探活包装器」** → **「同步能力目录」**，最后在同页下方新增 dev 网段 Scope 白名单即可在对话台启用；后续新增运维命令只需在运维机 `catalog.yaml` 追加规则并点击同步，零改代码。
7. **（可选）企业 LDAP、ElastAlert Gateway 与 `/api/v1` 机器接口 API Keys**：
   - 如需接入 ElastAlert 规则管理，在「设置中心 → ElastAlert 网关」登记生产侧独立 `elastalert-gateway-v2` 地址与共享令牌并同步台账；
   - 在「设置中心 → 用户与 API Keys」签发外部工单系统 Bearer Key（支持 `POST /api/v1/triage` 自动分诊/异步轮询 `GET /api/v1/triage/{run_id}`，以及向后兼容的 `POST /api/v1/playbooks/{id}/run`）；企业 LDAP 参数统一通过 `deploy.env`（`LDAP_*`）管理。

---

## 5. 升级、回滚与备份手册

### 5.1 版本升级

升级前请核对以下兼容性变化。

- 主应用前后端配套升级。外部程序通过 `PUT /api/v2/es-ops/playbooks/{id}` 修改已有剧本时，需用读取到的 `version` 填写 `expected_version`。省略该字段仅用于新建。遇到 HTTP 409 时请重新读取并核对改动，避免覆盖他人的编辑。
- 架构图页面在保存、发布、还原草稿和回滚时均提交 `expected_draft_revision`。旧客户端仍可不带版本号调用还原和回滚，此时只能检查请求处理期间的并发写入，无法识别旧页面。建议一并更新这些客户端。
- 单独更新 ElastAlert Gateway 才能启用写入前备份和回滚校验。旧备份与原文件哈希不符时，网关会拒绝覆盖。审批已成功但提示台账同步或审计异常时，请先核对执行结果，避免重复下发。
- 更新运维机上的 `devops-host-ops`，使 Nginx 和 logrotate 回滚支持发布后哈希检查。缺少发布后基线或文件已被另行修改时，请人工核对。多机回滚先预检，再逐台执行，部分失败时可按审批回执核对节点后重试。

```bash
cd /opt/devops-agent-v2
# 1. 升级前先备份 MySQL 与 deploy.env
mysqldump -h <mysql-host> -u devops_v2 -p devops_agent_v2 > backup_$(date +%Y%m%d_%H%M%S).sql

# 2. 导入新版本离线包并校验 SHA256
sha256sum -c devops-agent-v2_<NEW_TAG>.tar.sha256
docker load -i devops-agent-v2_<NEW_TAG>.tar

# 3. 切换标签并重启
IMAGE_TAG=<NEW_TAG> docker compose up -d
curl -fsS http://127.0.0.1:8000/api/v2/healthz
```

常规主应用升级无需重新导入或升级 `wps-fetcher`，已运行的 sidecar 会继续复用。仅在发布新的 WPS 拉取服务版本时，校验并导入对应 `wps-fetcher_<NEW_WPS_FETCHER_TAG>.tar`，再以 `WPS_FETCHER_IMAGE_TAG=<NEW_WPS_FETCHER_TAG> docker compose up -d wps-fetcher` 独立升级。

### 5.2 快速回滚
```bash
cd /opt/devops-agent-v2
IMAGE_TAG=2.0.0-amd64 docker compose up -d
# 如涉及表结构回退，再恢复升级前备份的 SQL
```

### 5.3 关键备份资产（切勿遗漏）
- **MySQL `devops_agent_v2` 全库**（含所有用户、剧本、数据源密文、会话与审计日志）；
- **`/opt/devops-agent-v2/deploy.env` 中的 `APP_SECRET_KEY`**（丢失该主密钥将无法解密数据库中已加密的凭据！务必存入企业密钥库/堡垒机安全备份）。

---

## 6. 常见故障排错速查

| 现象 | 排查命令与原因 |
| --- | --- |
| 容器启动立即退出 | `docker compose logs devops-agent-v2`；最常见原因：`APP_ENV=production` 时未设置 24 位以上 `APP_SECRET_KEY`，或误设 `APP_AUTH_DISABLED=true` |
| 登录后刷新或保存报 `403 CSRF 校验失败` | 检查 HTTPS/HTTP 与 `APP_COOKIE_SECURE` 是否一致（HTTP 访问必须设 `APP_COOKIE_SECURE=false`） |
| 对话流式输出卡顿或一次性整段蹦出 | 检查前置 Nginx 是否遗漏 `proxy_buffering off;` 与 `proxy_read_timeout 300s;` |
| 主机运维 / 网络探测提示 `SSH 主机指纹未信任` | 在「设置中心 → 受控主机与 SSH」对该运维机重新点击 **「信任指纹」** 并点击 **「探活包装器」** 核验 `/usr/local/sbin/devops-host-ops` 与 `0600` `runner.env` |
| MySQL 连接报错 `Access denied` / 编码异常 | 确认 `DATABASE_URL` 使用 `mysql+aiomysql://.../?charset=utf8mb4` 且目标库字符集为 `utf8mb4` |
| Redis 报错 `can not select db other than 0` 或连接重置 | 将 `REDIS_URL` 末尾改为 `/0`（代理/集群仅允许 DB 0）；平台已强制 RESP2 并在断连时自动重试一次 |

---

## 7. 独立单进程 `elastalert-gateway-v2` 生产部署（零 Python / 无容器依赖）

生产 ElastAlert 规则主机无需安装 Python、pip、uv 或 Docker，直接解压运行即可（单进程整合验签、校验、CAS 落盘、原子回滚与 `writeback_index` 近 7 日触发统计）：

### 7.1 校验并解压安装包

```bash
sha256sum -c elastalert-gateway-v2-2.0.1-linux-amd64.tar.gz.sha256
tar -xzf elastalert-gateway-v2-2.0.1-linux-amd64.tar.gz
cd elastalert-gateway-v2-2.0.1-linux-amd64
```

### 7.2 方式 A：Root / systemd 服务安装（推荐）

```bash
# 1. 生成 1 行高熵共享令牌（需与平台「设置中心 → ElastAlert 网关」保持一致）
openssl rand -hex 24

# 2. 执行安装脚本（首次自动复制模板到 /etc/elastalert-gateway-v2/gateway.env）
sudo sh deploy/install-service.sh

# 3. 编辑 /etc/elastalert-gateway-v2/gateway.env 填入真实参数：
#    GATEWAY_TOKEN=<上面生成的随机令牌>
#    GATEWAY_RULES_DIR=/etc/elastalert/rules
#    GATEWAY_BACKUP_DIR=/var/lib/elastalert-gateway/backups
#    GATEWAY_ALLOWED_IPS=<平台出口IP，逗号分隔，可选>
#    GATEWAY_TEST_RULE_BIN=/usr/local/bin/elastalert-test-rule   # 可选
#    GATEWAY_ELASTALERT_CONFIG=/etc/elastalert/config.yaml      # 可选，开启 7 日触发统计
#    GATEWAY_ALLOW_SELF_APPROVAL=false                          # 生产严禁开启！
sudo chmod 600 /etc/elastalert-gateway-v2/gateway.env
sudo systemctl restart elastalert-gateway-v2
sudo systemctl status elastalert-gateway-v2
```

### 7.3 方式 B：非 Root 普通用户态安装（无 systemd 权限）

```bash
# 安装到 $HOME/elastalert-gateway-v2，使用 current 软链 + nohup/pidfile 管理
sh deploy/install-user.sh
# 编辑 ~/elastalert-gateway-v2/gateway.env 填好 GATEWAY_TOKEN 与规则目录后再次执行即可重启生效：
sh deploy/install-user.sh
tail -n 30 ~/elastalert-gateway-v2/logs/gateway.log
```

### 7.4 可逆回滚与平台联调验证

- **版本回滚**：将 `/opt/elastalert-gateway-v2/current`（或 `~/elastalert-gateway-v2/current`）软链切回上一版本目录并重启服务即可。
- **平台对接验证**：在平台「设置中心 → ElastAlert 网关」填入 `http://<gateway-host>:9100` 与 `GATEWAY_TOKEN`，点击 **「健康检查」** 确认返回 `ok: true` 及规则目录存在，随后点击 **「同步台账」** 即可拉取全部规则与近 7 日触发趋势。
