# ElastAlert Gateway V2 生产环境部署手册

> **适用版本**：`elastalert-gateway-v2 2.0.1`
> **目标架构**：`linux/amd64`（x86_64 独立离线服务包，零 Python / 无 pip / 无 uv / 无容器依赖）
> **配合平台**：`devops-agent-v2`（单进程极简接入，1 行共享 Token + HMAC-SHA256 防重放）

---

## 1. 架构概览与 V1/V2 差异

`elastalert-gateway-v2` 是部署在生产 ElastAlert 规则宿主机上的独立写入与观测网关，用于将平台侧（`devops-agent-v2`）的规则浏览、语法校验、审批落盘、原子回滚与只读触发统计安全隔离在生产边界内。

单进程整合了以下核心能力：
- **请求鉴权与防重放**：全接口强制校验 `HMAC-SHA256` 签名、±5 分钟时间窗与 300 秒 Nonce 去重缓存，可选来源 IP 白名单；
- **脱敏增量台账**：扫描 `GATEWAY_RULES_DIR` 下 `.yaml`/`.yml` 文件，自动将密码、Token、Webhook 等敏感字段脱敏为 `[REDACTED]` 后返回平台；更新时自动从本地原文件还原凭据，敏感信息永不出主机；
- **安全校验与 CAS 落盘**：校验 YAML 语法、必填字段与高危黑名单（拦截 `command`/`enhancements`/`import`/`*script*` 等），支持可选本机 `elastalert-test-rule --schema-only` 预检；所有写入均执行 SHA256 乐观锁（CAS）与临时文件 `fsync + os.replace` 原子落盘；
- **原子备份与可逆回滚**：每次变更生成独立备份台账（`gwop_<id>.json`），支持按操作 ID 执行带 CAS 校验的原子回滚；
- **零侵入 7~30 日触发统计（可选）**：只读查询 ElastAlert 写入 ES 的 `writeback_index`（及 `_error` 索引），在平台侧展示各规则每日告警趋势与报错统计。

| 对比项 | V1 (`elastalert-gateway`) | V2 (`elastalert-gateway-v2`) |
| --- | --- | --- |
| 进程形态 | 双进程（Gateway + Validator） | **单进程**（内嵌隔离校验） |
| 鉴权机制 | Ed25519 双向非对称密钥对文件 | **1 行共享 `GATEWAY_TOKEN` + HMAC-SHA256 + Nonce** |
| 配置文件 | 多份 YAML + 密钥目录 + SQLite 迁移 | **单份 `gateway.env`** + 备份台账目录 |
| 部署方式 | systemd / 用户态脚本 | systemd（`install-service.sh`）/ 非 root 用户态（`install-user.sh`） |

---

## 2. 交付物清单与离线构建

### 2.1 交付物清单与校验

离线构建产物位于 `devops-agent-v2/.artifacts/` 目录：

| 文件 | 体积 | 说明 |
| --- | --- | --- |
| `elastalert-gateway-v2-<VERSION>-linux-amd64.tar.gz` | 约 24 MB | `linux/amd64` 独立可执行程序与部署脚本包 |
| `elastalert-gateway-v2-<VERSION>-linux-amd64.tar.gz.sha256` | 约 113 B | 由 `build-service-bundle.sh` 生成的 SHA256 校验文件 |

上传至目标生产主机后，**先执行完整性校验再解压**：

```bash
sha256sum -c elastalert-gateway-v2-2.0.1-linux-amd64.tar.gz.sha256
# 预期输出：elastalert-gateway-v2-2.0.1-linux-amd64.tar.gz: OK

tar -xzf elastalert-gateway-v2-2.0.1-linux-amd64.tar.gz
cd elastalert-gateway-v2-2.0.1-linux-amd64
```

解压后目录结构如下：

```text
elastalert-gateway-v2-2.0.1-linux-amd64/
├── bin/
│   ├── elastalert-gateway-v2   # PyInstaller 打包入口二进制
│   └── _internal/              # 内置 CPython 3.12 运行时与 tzdata/依赖库
└── deploy/
    ├── gateway.env.example     # 环境变量配置模板
    ├── install-service.sh      # Root / systemd 安装脚本
    └── install-user.sh         # 非 Root 用户态安装脚本（nohup + pidfile）
```

### 2.2 重新构建离线服务包（构建机操作）

生产宿主机不参与构建；如需构建新版本服务包，在构建机（仓库根 `devops-agent-v2/`）执行：

```bash
# 在 Linux x86_64 构建机直接原生打包（需 uv + binutils + tar + sha256sum）；
# 在 macOS / ARM64 开发机执行时，脚本会自动拉起 python:3.12-slim (--platform linux/amd64) 容器构建
sh gateway/deploy/build-service-bundle.sh 2.0.1
```

产物自动输出至 `.artifacts/elastalert-gateway-v2-<VERSION>-linux-amd64.tar.gz` 与同名 `.sha256`（可用 `OUT_DIR` 环境变量覆盖输出目录）。

---

## 3. 目标主机前置要求

| 检查项 | 生产要求 | 说明 |
| --- | --- | --- |
| 操作系统与架构 | Linux x86_64（`amd64`） | 无需安装 Python、pip、uv 或 Docker |
| 网络入站 | 平台宿主机出口 IP → Gateway `9100/tcp` | 端口由 `GATEWAY_PORT` 控制；建议仅对平台内网网段放通 |
| 网络出站（可选） | Gateway → ElastAlert ES 集群 `9200/tcp` | 仅在开启 `writeback_index` 每日触发统计时需要，严格只读 `_search` |
| 系统时钟 | NTP / chrony 正常同步 | 平台与 Gateway 时钟偏差必须 **≤ ±5 分钟**，否则请求被 `401 auth_timestamp_expired` 拒绝 |
| 文件系统权限 | 运行账户对规则目录与备份目录可读写 | 需具备 `GATEWAY_RULES_DIR` 与 `GATEWAY_BACKUP_DIR` 读写权；如配置 `GATEWAY_ELASTALERT_CONFIG` 需具备只读权 |
| ElastAlert 联动 | `rules_folder` 一致且未启用 `--pin_rules` | 确保 ElastAlert 进程自动扫描规则目录变更，且子目录扫描配置与实际目录结构一致 |

> **关于前置反向代理与 `GATEWAY_ALLOWED_IPS`**：Gateway 校验来源 IP 时直接读取 TCP 连接对端地址（`request.client.host`），不信任可伪造的 `X-Forwarded-For`。生产推荐平台内网直连 Gateway；若中间经过 L7 代理/NAT，需将代理出口内网 IP 写入 `GATEWAY_ALLOWED_IPS`。

---

## 4. 环境变量配置详解（`gateway.env`）

### 4.1 完整参数说明

| 变量名 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `GATEWAY_TOKEN` | **是** | 无 | 共享鉴权密钥，**必须 ≥ 16 字符**（否则进程拒绝启动）；推荐 `openssl rand -hex 24` 生成 48 位十六进制串 |
| `GATEWAY_HOST` | 否 | `0.0.0.0` | HTTP 监听地址（可按需收敛为内网网卡 IP） |
| `GATEWAY_PORT` | 否 | `9100` | HTTP 监听端口 |
| `GATEWAY_RULES_DIR` | 推荐显式配置 | `./rules` | 生产 ElastAlert 规则根目录绝对路径（启动时不存在会自动创建） |
| `GATEWAY_BACKUP_DIR` | 推荐显式配置 | `./backups` | 原子变更与回滚台账存储目录（每次写入生成 `gwop_<id>.json`） |
| `GATEWAY_ALLOWED_IPS` | 否 | 空（不限制） | 允许访问 `/v2/*` 接口的平台来源 IP 或 CIDR 地址段白名单，英文逗号分隔（如 `10.10.1.20,10.10.2.0/24`） |
| `GATEWAY_TEST_RULE_BIN` | **否（默认留空）** | 空 | 仅当目标机安装了独立 `elastalert-test-rule` 命令时选填绝对路径（**切勿填写 `elastalertd` 守护进程路径**；无该命令请直接留空，使用 Gateway 内置校验即可） |
| `GATEWAY_ELASTALERT_CONFIG` | 否 | 空 | 本机 ElastAlert `config.yaml` 绝对路径；配置后自动复用其中的 `es_host`/`es_port`/`use_ssl`/`es_username`/`es_password`/`writeback_index` 开启近 7~30 日触发统计（凭据仅留本机，绝不回传平台） |
| `GATEWAY_WRITEBACK_ES_URL` | 否 | 空 | 显式指定 writeback ES 地址（如 `https://10.88.1.9:9200`），优先级高于 `config.yaml` 的 `es_host` |
| `GATEWAY_WRITEBACK_INDEX` | 否 | `elastalert_status` | 显式指定 ElastAlert 状态写回索引名，优先级高于 `config.yaml` 的 `writeback_index` |
| `GATEWAY_WRITEBACK_ES_USERNAME` | 否 | 空 | 显式指定 writeback ES 只读账号（覆盖 `config.yaml`） |
| `GATEWAY_WRITEBACK_ES_PASSWORD` | 否 | 空 | 显式指定 writeback ES 只读密码（覆盖 `config.yaml`） |
| `GATEWAY_WRITEBACK_VERIFY_CERTS` | 否 | `true` | 查询 writeback ES 时是否校验证书；注意若 `config.yaml` 中显式包含 `verify_certs` 键，会优先沿用 `config.yaml` 的值 |
| `GATEWAY_IM_WEBHOOK_URL` | 否 | 空 | 企业 IM 网关推送接口地址（如 `http://im-gateway.internal:11111/im-gateway/api/v1/multinotify`）；与 `GATEWAY_IM_API_KEY` 同时配置后启用 `/im/deliver` 与 `/im/notify` |
| `GATEWAY_IM_API_KEY` | 否 | 空 | 企业 IM 应用 `apikey`（仅保存在本地 `gateway.env`，绝不回传或写入日志/报错） |
| `GATEWAY_IM_PROXY` | 否 | 空（直连） | 可选 HTTP 代理地址，兼容 `http://host:port` 与旧式 `host:port` 写法；留空则忽略系统环境变量代理并直连 |
| `GATEWAY_IM_MSG_TYPE` | 否 | `1` | 企业 IM 网关表单参数 `type` |
| `GATEWAY_IM_VERIFY_TLS` | 否 | `true` | 访问 HTTPS 企业 IM 网关时是否校验 TLS 证书；内网自签证书可设为 `false` |
| `GATEWAY_IM_TIMEOUT_SECONDS` | 否 | `10` | 单次推送请求超时时间（秒，范围 `1~60`） |
| `GATEWAY_IM_MAX_RETRIES` | 否 | `2` | 遇到网络异常、超时或 HTTP `429`/`5xx` 时的最大有界重试次数（范围 `0~5`，指数退避） |
| `GATEWAY_IM_TIMEZONE` | 否 | `Asia/Shanghai` | 企业 IM消息前缀时间（`YYYY-MM-DD HH:MM:SS`）使用的时区 |
| `GATEWAY_ALLOW_SELF_APPROVAL` | 否 | `false` | **生产安全红线：必须保持 `false`！** 设为 `true` 仅允许本地联调，生产开启会破坏“提案人与审批人分离”校验 |

### 4.2 生产 `gateway.env` 配置示例

```ini
# 1. 使用 openssl rand -hex 24 生成高熵随机 Token（切勿保留模板占位值）
GATEWAY_TOKEN=<替换为48位随机十六进制Token>
GATEWAY_HOST=0.0.0.0
GATEWAY_PORT=9100

# 2. 生产规则目录与备份台账目录（请确认运行用户有读写权限）
GATEWAY_RULES_DIR=/etc/elastalert/rules
GATEWAY_BACKUP_DIR=/var/lib/elastalert-gateway/backups

# 3. 建议限制仅允许 DevOps Agent V2 平台出口 IP 或内网网段访问（支持逗号分隔多 IP 与 CIDR）
GATEWAY_ALLOWED_IPS=10.10.1.20,10.10.2.0/24

# 4. 可选（默认留空即可；仅机器上有 elastalert-test-rule 时才可开启，切勿填 elastalertd）
GATEWAY_TEST_RULE_BIN=

# 5. 可选：启用近 7~30 日规则触发统计（推荐直接指向本机 ElastAlert config.yaml）
GATEWAY_ELASTALERT_CONFIG=/etc/elastalert/config.yaml
# 如不读取 config.yaml，也可改用下方显式只读 ES 连接参数：
# GATEWAY_WRITEBACK_ES_URL=https://10.88.1.9:9200
# GATEWAY_WRITEBACK_INDEX=elastalert_status
# GATEWAY_WRITEBACK_ES_USERNAME=ea_readonly
# GATEWAY_WRITEBACK_ES_PASSWORD=<只读密码>
# GATEWAY_WRITEBACK_VERIFY_CERTS=true

# 6. 可选：启用内嵌 企业 IM中转能力（替代原 legacy IM webhook，供 Alertmanager / 脚本调用）
# GATEWAY_IM_WEBHOOK_URL=http://im-gateway.internal:11111/im-gateway/api/v1/multinotify
# GATEWAY_IM_API_KEY=<替换为企业 IM应用apikey>
# GATEWAY_IM_PROXY=http://proxy.internal:8080
# GATEWAY_IM_MSG_TYPE=1
# GATEWAY_IM_VERIFY_TLS=true
# GATEWAY_IM_TIMEOUT_SECONDS=10
# GATEWAY_IM_MAX_RETRIES=2
# GATEWAY_IM_TIMEZONE=Asia/Shanghai

# 7. 生产安全红线：严禁开启自审批！
GATEWAY_ALLOW_SELF_APPROVAL=false
```

---

## 5. 安装与启动步骤

根据目标主机权限选择 **方式 A（systemd，推荐）** 或 **方式 B（非 root 用户态）**。

### 5.1 方式 A：Root / systemd 服务安装（推荐）

`deploy/install-service.sh` 会将程序安装至 `/opt/elastalert-gateway-v2/releases/<bundle>`、创建 `/opt/elastalert-gateway-v2/current` 原子软链，并注册 `elastalert-gateway-v2.service`（可通过环境变量 `INSTALL_BASE` 修改安装根目录）。

> **操作建议**：先预置并填好 `/etc/elastalert-gateway-v2/gateway.env`，再执行安装脚本，避免首次拉起时仍加载占位 Token 或默认路径。

```bash
# 1. 生成高熵共享 Token（记录下来，稍后填入平台设置中心）
openssl rand -hex 24

# 2. 预创建配置目录并编辑生产配置
sudo mkdir -p /etc/elastalert-gateway-v2 /var/lib/elastalert-gateway/backups
sudo cp deploy/gateway.env.example /etc/elastalert-gateway-v2/gateway.env
sudo chmod 600 /etc/elastalert-gateway-v2/gateway.env
sudo vi /etc/elastalert-gateway-v2/gateway.env

# 3. 执行安装并启用 systemd 服务
sudo sh deploy/install-service.sh

# 4. 检查服务状态与启动日志
sudo systemctl status elastalert-gateway-v2 --no-pager
sudo journalctl -u elastalert-gateway-v2 -n 50 --no-pager
```

若您直接先执行了 `sudo sh deploy/install-service.sh`，脚本会自动复制模板到 `/etc/elastalert-gateway-v2/gateway.env`（权限 `600`）；此时修改完 `gateway.env` 后务必执行重启：

```bash
sudo systemctl restart elastalert-gateway-v2
sudo systemctl status elastalert-gateway-v2 --no-pager
```

**安装后目录布局与最小权限加固（可选）**：
- 版本目录：`/opt/elastalert-gateway-v2/releases/elastalert-gateway-v2-2.0.1-linux-amd64/`
- 激活软链：`/opt/elastalert-gateway-v2/current`
- 配置文件：`/etc/elastalert-gateway-v2/gateway.env`（权限 `600`）
- 单元文件：`/etc/systemd/system/elastalert-gateway-v2.service`
- 如需以 ElastAlert 同属业务账号运行（避免新写规则文件属主为 `root`），可通过 systemd drop-in 指定 `User=`/`Group=` 并同步 `chown` `gateway.env` 与 `GATEWAY_BACKUP_DIR`：

```bash
sudo systemctl edit elastalert-gateway-v2
# 在打开的 override 中加入：
# [Service]
# User=elastalert
# Group=elastalert
sudo chown elastalert:elastalert /etc/elastalert-gateway-v2/gateway.env /var/lib/elastalert-gateway/backups
sudo systemctl restart elastalert-gateway-v2
```

### 5.2 方式 B：非 Root 普通用户态安装（无 systemd 权限）

适用于无 `sudo`/无 `systemd` 权限的生产宿主机。`deploy/install-user.sh` 默认安装到 `$HOME/elastalert-gateway-v2`（可用 `INSTALL_BASE` 覆盖），使用 `current` 软链 + `nohup` + `gateway.pid` 管理进程。

```bash
# 1. 生成高熵共享 Token
openssl rand -hex 24

# 2. 首次执行：释放二进制、初始化目录并生成 ~/elastalert-gateway-v2/gateway.env
sh deploy/install-user.sh

# 3. 编辑配置文件（务必填写真实 GATEWAY_TOKEN、GATEWAY_RULES_DIR 与用户可写的 GATEWAY_BACKUP_DIR，
#    例如 GATEWAY_BACKUP_DIR=$HOME/elastalert-gateway-v2/backups）
chmod 600 ~/elastalert-gateway-v2/gateway.env
vi ~/elastalert-gateway-v2/gateway.env

# 4. 再次执行安装脚本，自动停止旧进程并加载新配置重启
sh deploy/install-user.sh

# 5. 验证进程与日志
ps -p "$(cat ~/elastalert-gateway-v2/gateway.pid)" -o pid,ppid,cmd
tail -n 30 ~/elastalert-gateway-v2/logs/gateway.log
```

**用户态日常启停命令**：

```bash
# 查看运行状态
kill -0 "$(cat ~/elastalert-gateway-v2/gateway.pid)" && echo "RUNNING" || echo "STOPPED"

# 停止服务
kill "$(cat ~/elastalert-gateway-v2/gateway.pid)" && rm -f ~/elastalert-gateway-v2/gateway.pid

# 手动拉起服务（读取 gateway.env）
(set -a && . ~/elastalert-gateway-v2/gateway.env && set +a && \
  nohup ~/elastalert-gateway-v2/current/bin/elastalert-gateway-v2 >> ~/elastalert-gateway-v2/logs/gateway.log 2>&1 & \
  echo $! > ~/elastalert-gateway-v2/gateway.pid)
```

### 5.3 源码本地联调启动（仅开发/测试环境）

```bash
cd gateway
uv sync
GATEWAY_TOKEN="local-dev-shared-token-2026" \
GATEWAY_RULES_DIR="../data/demo_gateway_rules" \
GATEWAY_BACKUP_DIR="../data/demo_gateway_backups" \
GATEWAY_ALLOW_SELF_APPROVAL=true \
uv run python -m elastalert_gateway_v2.app
```

---

## 6. 平台侧对接与上线验证

### 6.1 在 DevOps Agent V2 中登记 Gateway 目标

1. 使用管理员账号登录 DevOps Agent V2，进入 **「设置中心 → ElastAlert 目标与渠道」**（`/settings/elastalert`）。
2. 点击右上角 **「新增 Gateway 目标」**，按表填写：
   - **目标 ID**：小写字母/数字/短横线，如 `prod-ea-sh`；
   - **显示名称**：如 `上海生产核心告警节点`；
   - **所属环境**：`prod` / `uat` / `test`；
   - **默认回测 ES 集群**（可选）：绑定「统一数据源中心」中已录入的只读 ES 集群，用于规则 24h 试算回测；
   - **Gateway 地址**：如 `http://10.x.x.x:9100`；
   - **1 行共享 `GATEWAY_TOKEN`**：粘贴目标机 `gateway.env` 中的 `GATEWAY_TOKEN`（平台端加密托管，保存后绝不回显）。
3. 点击 **「保存目标」**。

### 6.2 连通性、台账同步与安全验收

1. **测试连通**：点击目标卡片右侧 **「测试连通」**（调用 `GET /v2/health`）：
   - 预期提示：`Gateway v2.0.0 连通正常（规则目录就绪 · 每日统计已开启 (elastalert_status)）`（未配 `GATEWAY_ELASTALERT_CONFIG` 时显示未开启每日统计）。
2. **同步台账**：点击 **「同步台账」**（调用 `GET /v2/inventory/changes`）：
   - 预期返回新增/更新规则总数；打开一级导航 **「ElastAlert 告警规则」**，随机查看一条含 `es_password` 或 `webhook` 的规则 YAML，确认敏感值均已显示为 `"[REDACTED]"`。
3. **（可选）配置受控渠道模板**：在同页下方新增 `alertmanager` / `email` / `webhook` 受控模板，新建规则时可安全注入，避免人工手写配置。
4. **端到端写入验收（建议上线前执行一次）**：在测试子目录发起一条无害测试规则的预览/校验与审批落盘，验证新文件权限、属主及 ElastAlert 加载无异常，随后通过平台执行一次回滚，确认原状态精确恢复。

---

## 7. 升级、回滚、Token 轮换与备份

### 7.1 版本平滑升级

安装脚本不会覆盖已有 `gateway.env`，且保留旧版本在 `releases/` 目录下：

```bash
# 1. 校验并解压新版本包
sha256sum -c elastalert-gateway-v2-<NEW_VERSION>-linux-amd64.tar.gz.sha256
tar -xzf elastalert-gateway-v2-<NEW_VERSION>-linux-amd64.tar.gz
cd elastalert-gateway-v2-<NEW_VERSION>-linux-amd64

# 2. 按原部署方式执行安装（自动切换 current 软链并重启服务）
# 方式 A（systemd）：
sudo sh deploy/install-service.sh && sudo systemctl restart elastalert-gateway-v2
# 方式 B（非 root 用户态）：
# sh deploy/install-user.sh
```

随后在平台「设置中心 → ElastAlert 目标与渠道」点击 **「测试连通」** 确认新版本健康在线。

### 7.2 程序版本快速回滚

仅切换 `current` 软链指向旧版 release 目录并重启服务（**不影响**规则目录与回滚台账）：

```bash
# 方式 A（systemd）
ls -1 /opt/elastalert-gateway-v2/releases/
sudo ln -sfn /opt/elastalert-gateway-v2/releases/elastalert-gateway-v2-<OLD_VERSION>-linux-amd64 \
  /opt/elastalert-gateway-v2/current
sudo systemctl restart elastalert-gateway-v2

# 方式 B（非 root 用户态）
ls -1 ~/elastalert-gateway-v2/releases/
ln -sfn ~/elastalert-gateway-v2/releases/elastalert-gateway-v2-<OLD_VERSION>-linux-amd64 \
  ~/elastalert-gateway-v2/current
kill "$(cat ~/elastalert-gateway-v2/gateway.pid)" 2>/dev/null || true; sleep 1
(set -a && . ~/elastalert-gateway-v2/gateway.env && set +a && \
  nohup ~/elastalert-gateway-v2/current/bin/elastalert-gateway-v2 >> ~/elastalert-gateway-v2/logs/gateway.log 2>&1 & \
  echo $! > ~/elastalert-gateway-v2/gateway.pid)
```

### 7.3 规则变更回滚与 Token 轮换

- **规则变更回滚**：已发布的规则改动请通过平台发起回滚（调用 `POST /v2/rollback`）。Gateway 会核对当前磁盘文件 SHA256 与台账 `post_sha256` 一致后才原子恢复原内容（或删除新建文件），防止覆盖后续手工变更。
- **共享 `GATEWAY_TOKEN` 轮换**：
  1. 在目标机生成新 Token（`openssl rand -hex 24`）并更新 `gateway.env`；
  2. 重启 Gateway 服务；
  3. 立即在平台「设置中心 → ElastAlert 目标与渠道」点击目标 **「编辑」**，填入新 Token 保存，并点击 **「测试连通」** 验证。

### 7.4 关键备份资产

- `/etc/elastalert-gateway-v2/gateway.env`（或 `~/elastalert-gateway-v2/gateway.env`）；
- `GATEWAY_RULES_DIR`（生产规则 YAML 全量目录）；
- `GATEWAY_BACKUP_DIR`（`gwop_*.json` 原子回滚台账目录，切勿清理近期仍可能回滚的记录）。

---

## 8. 接口契约与安全护栏速查

### 8.1 HTTP 接口清单（全接口强制 HMAC 签名）

所有请求必须携带 3 个签名头：`x-gw-timestamp`（Unix 秒）、`x-gw-nonce`（8~128 字符随机串）、`x-gw-signature`（`HMAC-SHA256(GATEWAY_TOKEN, "{ts}\n{nonce}\n{METHOD}\n{path}\n{sha256(body)}")`）。

| 方法与路径 | 用途 | 关键说明 |
| --- | --- | --- |
| `GET /v2/health` | 健康检查 | 返回 `ok`、`version`、`rules_dir_exists`、`has_test_rule_bin`、`writeback_configured`、`writeback_index`、`im_configured` |
| `GET /v2/stats/daily?days=7&tz=Asia/Shanghai` | 近 1~30 日触发统计 | 只读聚合 `writeback_index` 与 `{writeback_index}_error`，ES 凭据永不外泄 |
| `GET /v2/inventory/changes?cursor=...` | 增量规则台账扫描 | 返回全量 `active_paths` 及 `mtime_ns > cursor` 的脱敏 YAML 与元数据 |
| `POST /v2/validate` | 规则语法与安全校验 | 2 MB 大小护栏 + 隔离校验 + 可选 `elastalert-test-rule --schema-only` |
| `POST /v2/apply` | 审批落盘（`create`/`update`/`delete`） | 强校验非自审批、安全路径、规则校验、SHA256 CAS、脱敏凭据还原、原子写盘与备份台账 |
| `POST /v2/rollback` | 原子回滚 | 按 `parent_operation_id` 核验未重复回滚且当前文件未被二次修改后恢复 |

### 8.2 企业 IM中转接口（内网直连，无额外认证）

为兼容原 `legacy IM webhook` 服务，Gateway 内嵌以下两个独立中转入口（不校验 `/v2/*` HMAC 签名，不受 `GATEWAY_ALLOWED_IPS` 限制，参数统一由 `gateway.env` 中的 `GATEWAY_IM_*` 控制）：

| 方法与路径 | 用途 | 请求体与行为说明 |
| --- | --- | --- |
| `POST /im/deliver` | Alertmanager Webhook 回调 | 接收 `{ "alerts": [...], "commonLabels": { "notify": "..." } }`（忽略额外标准字段）；遍历全部 `status == "firing"` 告警，优先取单条 `labels.notify` 否则回退 `commonLabels.notify`，正文优先取 `annotations.description` 否则回退 `annotations.summary`，逐条异步转发至 企业 IM网关并返回汇总 JSON |
| `POST /im/notify` | 通用 企业 IM文本推送 | 接收 `{ "notify": "...", "description": "..." }`，以 `PlainTextResponse`（HTTP 200）返回解码且脱敏后的上游响应文本 |

### 8.3 内置安全护栏

- **路径逃逸与符号链接防护**：仅允许 `^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}\.ya?ml$` 格式相对路径，拦截 `..` 与指向 `GATEWAY_RULES_DIR` 外部的符号链接；
- **高危规则字段拦截**：禁止 `enhancements`、`command`、`pipe_match_json`、`pipe_alert_text`、`import`、任何包含 `script` 的键名，以及 `alert: command` 或带 `.` 的自定义告警插件；
- **单文件大小与类型白名单**：规则文件上限 2 MB；仅允许标准 ElastAlert 规则类型（`any`、`blacklist`、`whitelist`、`change`、`frequency`、`flatline`、`spike`、`cardinality`、`metric_aggregation`、`spike_aggregation`、`percentage_match`、`new_term`）；
- **凭据本地驻留**：匹配 `password|passwd|secret|token|api_key|private_key|smtp_auth|webhook|auth_header|credential` 的键在返回平台前自动脱敏为 `[REDACTED]`；更新时从本地原文件精确还原；新建规则若包含未还原的 `[REDACTED]` 将直接拒绝（`422`），克隆同机规则时可通过 `clone_es_from_path` 在本地安全复制 `es_*` 连接段。

---

## 9. 常见故障排错速查

| 现象 / 错误码 | 常见原因 | 排查与处理方式 |
| --- | --- | --- |
| 启动立即退出，日志提示 `GATEWAY_TOKEN (>= 16 chars) must be set` | 未配置 `GATEWAY_TOKEN` 或长度不足 16 位 | 检查 `gateway.env` 是否正确加载、Token 是否 ≥ 16 字符，并确认无多余引号/换行 |
| `401 auth_headers_missing` / `auth_signature_mismatch` | 未经平台签名直接访问，或平台与目标机 `GATEWAY_TOKEN` 不一致 | 直接 `curl /v2/health` 返回 401 属正常现象；若平台报错，核对两侧 Token 一致性（注意首尾空格） |
| `401 auth_timestamp_expired` | 平台主机与 Gateway 主机系统时间偏差超过 ±5 分钟 | 在两侧主机执行 `date -u` 对比并修复 NTP / `chronyd` 同步 |
| `403 ip_not_allowed` | 平台出口 IP 未加入 `GATEWAY_ALLOWED_IPS` 或经代理改写了源 IP | 检查报错中的实际 `client_ip`，将其加入 `GATEWAY_ALLOWED_IPS` 后重启 Gateway |
| `403 self_approval_forbidden` | 提案人与审批人为同一账号（`requester == approver`） | 生产严禁关闭该保护，必须由另一位具备审批权限的管理员审批；仅本地联调才允许设 `GATEWAY_ALLOW_SELF_APPROVAL=true` |
| `409 auth_replay_detected` | 300 秒内收到重复 `x-gw-nonce` | 正常防重放拦截；如由代理自动重试触发，关闭代理对 POST 的无脑重试 |
| `409 cas_conflict` / `rollback_cas_conflict` | 远端磁盘文件在拉取或发布后又被外部手工修改 | 在平台重新点击 **「同步台账」** 获取最新 SHA256 后重新发起变更，或人工核对磁盘差异 |
| `422 unresolved_redacted_secret` | 新建规则中携带了脱敏占位符 `[REDACTED]` | 在平台选择绑定目标 ES 集群或通过同机源规则克隆 `es_*` 连接配置，切勿手动粘贴 `[REDACTED]` |
| `422 validation_failed` | YAML 语法错误、缺少 `name/type/index`、命中高危字段，或 `elastalert-test-rule` 校验不通过 | 查看平台返回的具体错误条目；如启用了 `GATEWAY_TEST_RULE_BIN`，在宿主机确认该二进制可执行且版本匹配 |
| `502 writeback_index 聚合查询失败` | `GATEWAY_ELASTALERT_CONFIG` 或 `GATEWAY_WRITEBACK_*` 指向的 ES 不可达、认证失败或 TLS 证书校验失败 | 检查 Gateway 主机到 ES 的网络连通性、账号只读权限，自签证书需配置 `GATEWAY_WRITEBACK_VERIFY_CERTS=false`（或 `config.yaml` 中 `verify_certs: false`） |
| 新写入的规则文件 ElastAlert 无权读取 | systemd 默认以 `root` 运行导致新文件属主与 ElastAlert 进程不一致 | 参照 5.1 节配置 systemd override 的 `User=`/`Group=` 为 ElastAlert 同属用户并调整目录属主 |
