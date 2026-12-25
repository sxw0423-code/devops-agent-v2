# DevOps Agent V2 · 自助主机运维（HostOps）运维机落地指南

> **架构特性**：单轨统一「策略分级受控命令引擎」——零新增端口、零常驻进程、零 `pip install`（100% Python 3.9+ 标准库）、零 `.sh`/`.yml` 脚本膨胀；所有只读排查与受控变更共用同一份 `/etc/devops-host-ops/catalog.yaml`、同一条 `opsadmin → ssh root@localhost /usr/local/sbin/devops-host-ops` 通路与同一套参数格式/Scope/审计护栏。

---

## 1. 3 分钟运维机安装步骤

将仓库中的 `deploy/host-ops/` 目录拷贝至目标运维机（例如 `/tmp/host-ops`），以 `root` 身份执行幂等安装脚本：

```bash
cd /tmp/host-ops
sudo sh install-bastion.sh
```

安装脚本会自动完成以下工作（**默认不改动 `/root/.ssh/authorized_keys`**）：
1. 安装 `/usr/local/sbin/devops-host-ops`（`root:root 0755`），`opsadmin` 只可执行、不可篡改；
2. 安装 `/etc/devops-host-ops/catalog.yaml` 与 `/etc/devops-host-ops/catalog.json`（`root:root 0644`），JSON 在打包时由 YAML 自动生成，源码安装时由安装脚本生成，仅需维护 YAML。内置 **18 条**开箱即用策略命令（主机巡检、磁盘与 inode 概览、目录 Top 排行、大文件定位、未释放句柄排查、服务状态、端口监听、受控日志尾部、journalctl 日志、多源网络 ICMP Ping / TCP 端口探测 / Traceroute 路由追踪 / DNS 解析检查、批量创建应用用户、NTP 时钟同步、hosts 检查与配置、NFS 挂载）；
3. 生成 `/etc/devops-host-ops/runner.env`（强制 `root:root 0600`）用于存放高敏感常量（如新用户统一初始密码哈希与内网 NTP 时钟源）。

---

## 2. 配置 `runner.env`（合规 SHA-512 哈希与 NTP 源）

在运维机上生成合规的 `$6$` SHA-512 密码哈希（平台与模型全程永不可见明文或哈希）：

```bash
python3 -c 'import crypt; print(crypt.crypt("请替换为合规初始密码", crypt.mksalt(crypt.METHOD_SHA512)))'
```

编辑 `/etc/devops-host-ops/runner.env`（确保权限严格为 `0600`，否则包装器会主动拒绝启动和执行）：

```ini
HOST_OPS_USER_PASSWORD_HASH=$6$<替换为上面生成的完整哈希>
HOST_OPS_NTP_SERVER=<替换为内网 NTP/Chrony 服务器 IP 或域名>
```

修正权限并自检探活：

```bash
chmod 600 /etc/devops-host-ops/runner.env
chown root:root /etc/devops-host-ops/runner.env

# 以 root 本地自检
printf '{"action":"health"}\n' | /usr/local/sbin/devops-host-ops

# 以 opsadmin 模拟平台双跳自检
su - opsadmin -c 'printf "{\"action\":\"health\"}\n" | ssh -o BatchMode=yes -o ConnectTimeout=5 root@localhost /usr/local/sbin/devops-host-ops'
```

使用内置目录时，预期返回 JSON 中 `"ok": true`、`"actions_count": 18`、`"password_hash_configured": true`、`"ntp_server_configured": true`。

---

## 3. 在 DevOps Agent V2 设置中心完成接入

1. 登录 V2 Web 控制台，进入 **「设置中心 → 受控主机与 SSH 凭据库」**；
2. 点击 **「新增受控主机」**：
   - 填写主机 ID（如 `dev_bastion_01`）、名称、运维机 IP、SSH 端口（默认 `22`）、SSH 用户（`opsadmin`）；
   - 勾选角色 **`host_ops_bastion`**；
   - 填写 `opsadmin` 的 **SSH 私钥** 或 **SSH 登录口令**（均经 `SecretBox` 加密落库、只写不回显；两者都填时优先私钥）；
   - 点击 **保存**；
3. 在运维机行依次点击三个按钮：
   - **「信任指纹」**：拉取并固化运维机 SSH 公钥 `SHA256` 指纹（未信任前所有执行均被拦截）；
   - **「探活包装器」**：核验 `devops-host-ops`、`catalog.yaml` 与 `runner.env`（`0600`）全部就绪；
   - **「同步能力目录」**：将运维机 `catalog.yaml` 同步至 V2 数据库；
4. 在同页下方 **「自助运维授权范围（Scope 白名单）」** 点击 **「新增授权范围」**：
   - 绑定上述运维机，填入允许自助操作的 dev 虚机 IP/CIDR（如 `10.20.10.0/24`，系统严禁 `0.0.0.0/0`、回环/多播/链路本地及运维机自身 IP）；
   - 选择允许动作（默认 `*` 全部已同步动作，或精细勾选指定动作）与允许角色/用户，保存后即生效。

---

## 4. 零改代码扩展新运维动作（示例）

后续新增任意只读排查或受控变更命令，**无需写 `.sh`、无需写 Playbook、无需改平台代码或重发镜像**。

只需在运维机编辑 `/etc/devops-host-ops/catalog.yaml`（`root:root 0644`），追加策略规则，再在 V2 设置中心点一次 **「同步能力目录」**，Coordinator 路由、参数格式校验、结果/确认卡片与 Scope 授权自动解锁：

```yaml
  # 示例 A：新增只读动作（检查目标虚机 JVM 进程）
  - id: check_jvm
    name: 查看 JVM 进程列表
    description: 列出目标虚机当前运行的 Java 服务进程与主类
    mode: readonly
    approval_mode: none
    max_targets: 10
    timeout_seconds: 15
    argv: ["jps", "-l"]
    params: []

  # 示例 B：新增带严格格式约束的变更动作（仅允许重启 app-* 前缀服务，并走统一审批）
  - id: restart_app_service
    name: 重启受控业务服务
    description: 仅允许重启命名以 app- 开头的业务 systemd 服务
    mode: mutation
    approval_mode: approval   # confirm = 发起人本人确认；approval = 接入 V2 统一审批中心
    max_targets: 5
    timeout_seconds: 30
    argv: ["systemctl", "restart", "--", "{{service_name}}"]
    params:
      - { key: service_name, label: 业务服务名, type: string, required: true, pattern: "^app-[a-z0-9-]{2,48}$" }
```

> **内置安全后处理（无需远程 shell 管道）**：支持在动作或步骤中声明 `postprocess: { head_lines: N }`、`sort_kb_desc_top: N`、`sort_bytes_desc_top: N`、`filter_port_param: "port"`，所有排序与截断均在运维机 Python 包装器内安全执行，彻底杜绝管道/重定向注入。

---

## 5. 可选安全加固（未来启用 `authorized_keys` 强制命令）

当前默认零侵入复用现有 `opsadmin → ssh root@localhost` 通路。若后续安全审计要求在运维机本机进一步锁死 `root` 执行面，可按以下 3 步零代码平滑升级：

1. 在运维机为 `opsadmin` 生成专用无密密钥对：
   ```bash
   su - opsadmin -c 'ssh-keygen -t ed25519 -N "" -f ~/.ssh/id_ed25519_hostops'
   ```
2. 在 `/root/.ssh/authorized_keys` 追加一行强制命令公钥：
   ```text
   from="127.0.0.1,::1",command="/usr/local/sbin/devops-host-ops",no-port-forwarding,no-X11-forwarding,no-agent-forwarding,no-pty <粘贴 id_ed25519_hostops.pub 内容>
   ```
3. 在 V2「设置中心 → 受控主机与 SSH」编辑该运维机，将「本机 root 专用密钥路径（`local_root_key_path`）」填写为 `/home/opsadmin/.ssh/id_ed25519_hostops` 并保存即可生效。
