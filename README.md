# DevOps Agent V2

统一运维智能体平台 V2（React 19 SPA + FastAPI 异步后端单镜像），面向企业级日常运维排查、受控变更审批、告警治理与架构资产台账管理。

## 核心能力

- **对话工作台与读写分离 Coordinator**：支持单领域派发与只读跨域排查（严禁跨域混写），统一 SSE 流式输出、富卡片交互与跨进程任务取消。
- **ES 运维与客诉分诊（`es_ops`）**：可视化 React Flow DAG 剧本画布、SQL 参数化编译与只读护栏，以及面向外部编排平台的 `/api/v1/es-ops/chat` 接口。
- **主机受控运维（`host_ops`）**：默认拒绝的 IP/CIDR 白名单围栏、受信任运维机 SSH 通道（`opsadmin` + 零依赖 Python 包装器）、变更前预览摘要与审批流。
- **ElastAlert 告警治理与 Gateway V2（`elastalert` + `gateway/`）**：规则检索、保注释 YAML AST Patch、24h ES 回测、独立单进程签名网关（HMAC-SHA256 + Nonce 防重放 + CAS 原子落盘回滚）与企业 IM 推送转发。
- **Nginx 拓扑与无损配置管理（`nginx`）**：基于受控运维机通道的实例纳管、Owner/Share 权限隔离、无损 CST Patch、`nginx -t` 预检与回滚。
- **架构资产图谱与发版同步（`architecture` + `wps-fetcher/`）**：在线部署拓扑编辑、PDF 报告导出、发版计划自动同步提醒。
- **数据日报与企业 IM 统计（`im_stats`）**：基于 ES 的定时业务指标统计、峰值 TPS 与成功率计算、经 Gateway 转发企业 IM 群消息。
- **企业级安全底座**：本地/LDAP 认证、Cookie + CSRF 防护、细粒度 RBAC、统一审批中心、`SecretBox` 凭据加密与审计日志。

## 目录结构

```text
├── backend/         # FastAPI + SQLAlchemy 2 Async 后端（uv 管理）
├── frontend/        # React 19 + TypeScript + Vite 6 + Tailwind v4 SPA
├── gateway/         # 独立 ElastAlert Gateway V2 服务与离线打包脚本
├── wps-fetcher/     # 独立无头浏览器文档抓取 HTTP 服务
├── deploy/          # Docker Compose、平台主镜像构建、HostOps 运维机安装包
├── docs/            # 部署手册与接入文档
└── docker-compose.yml
```

## 本地快速启动

### 1. 启动后端（Python 3.12 + `uv`）

```bash
cd backend
uv sync
APP_AUTH_DISABLED=true uv run uvicorn app.main:app --reload --port 8000
```

> 生产环境严禁开启 `APP_AUTH_DISABLED=true`，并必须设置 `APP_ENV=production` 与至少 24 字符的强随机 `APP_SECRET_KEY`。

### 2. 启动前端（Node.js 20+）

```bash
cd frontend
npm install
npm run dev
```

访问 `http://localhost:5173`。

### 3. 本地启动 ElastAlert Gateway V2（可选）

```bash
cd gateway
uv sync
GATEWAY_TOKEN="local-dev-shared-token-2026" \
  GATEWAY_RULES_DIR="../data/demo_gateway_rules" \
  GATEWAY_BACKUP_DIR="../data/demo_gateway_backups" \
  GATEWAY_ALLOW_SELF_APPROVAL=true \
  uv run python -m elastalert_gateway_v2.app
```

> 生产环境严禁设置 `GATEWAY_ALLOW_SELF_APPROVAL=true`。

## 生产部署与配置

1. 复制示例配置并填入你的实际环境参数（切勿将真实配置提交到版本库）：
   - `cp deploy/.env.example deploy/deploy.env`
   - `cp deploy/wps-fetcher.env.example deploy/wps-fetcher.env`
   - `cp gateway/deploy/gateway.env.example gateway/deploy/gateway.env`
2. 详细部署拓扑、安全基线与运维机接入步骤见 [docs/production-deployment-manual.md](docs/production-deployment-manual.md)、[docs/arch-release-sync-design.md](docs/arch-release-sync-design.md)、[docs/elastalert-gateway-v2-deployment-manual.md](docs/elastalert-gateway-v2-deployment-manual.md) 与 [docs/host-ops-bastion-runbook.md](docs/host-ops-bastion-runbook.md)。

## 运行测试

```bash
# 后端单元测试
(cd backend && uv run pytest -q)

# 独立 Gateway V2 单元测试
(cd gateway && uv run pytest -q)

# 独立 wps-fetcher 单元测试
(cd wps-fetcher && uv run pytest -q)

# 前端类型检查、单元测试与生产构建
(cd frontend && npm run typecheck && npm run test && npm run build)
```
