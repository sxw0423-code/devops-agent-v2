"""Isolated subprocess tests for deploy/host-ops/devops-host-ops (Unified Command Policy Engine)."""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
WRAPPER_BIN = REPO_ROOT / "deploy" / "host-ops" / "devops-host-ops"
DEFAULT_CATALOG_YAML = REPO_ROOT / "deploy" / "host-ops" / "catalog.yaml"


def _generate_catalog(destination: Path) -> None:
    renderer = WRAPPER_BIN.with_name("render_catalog.py")
    destination.write_bytes(subprocess.check_output([sys.executable, "-S", str(renderer)]))

MOCK_SSH_SCRIPT = """#!/usr/bin/env python3
import json, os, sys
log_path = os.environ["MOCK_SSH_LOG"]
remote_cmd = sys.argv[-1]
stdin_data = ""
if "<host_builtin>" in remote_cmd:
    stdin_data = sys.stdin.read()
with open(log_path, "a", encoding="utf-8") as fh:
    fh.write(json.dumps({"argv": sys.argv[1:], "stdin": stdin_data}) + "\\n")
if "<host_builtin>" in remote_cmd:
    req = json.loads(stdin_data or "{}")
    if req.get("action") == "useradd_app":
        uname = req.get("params", {}).get("username", "")
        home_dir = f"/APS/usr/{uname}"
        print(json.dumps({
            "ok": True,
            "changed": True,
            "summary": "用户创建并授权 775 完成",
            "commands": [
                "mkdir -p /APS/usr",
                f"useradd -m -d {home_dir} -s /bin/bash -p [ENV:HOST_OPS_USER_PASSWORD_HASH] {uname}",
                f"chmod 775 {home_dir}",
                f"id {uname}",
            ],
            "sections": {
                "CREATE_USER": "user created",
                "CHMOD": f"{home_dir} mode=0o775",
                "VERIFY_USER": f"uid=1005({uname}) gid=1005({uname})",
            },
        }))
        sys.exit(0)
if "chronyc" in remote_cmd and os.environ.get("MOCK_FAIL_CHRONY") == "1":
    sys.stderr.write("chronyc not running\\n")
    sys.exit(1)
if "du -xk" in remote_cmd:
    print("1024\\t/data/small")
    print("5242880\\t/data/logs")
    print("2097152\\t/data/app")
elif "find /data" in remote_cmd:
    print("104857600\\t/data/logs/err.log")
    print("2147483648\\t/data/logs/huge.log")
elif "ss -ltnup" in remote_cmd:
    print("Netid State Recv-Q Send-Q Local Address:Port Peer Address:Port Process")
    print("tcp   LISTEN 0     128    0.0.0.0:8080       0.0.0.0:*         users:((\\\"java\\\",pid=123))")
    print("tcp   LISTEN 0     128    0.0.0.0:22         0.0.0.0:*         users:((\\\"sshd\\\",pid=99))")
elif "useradd" in remote_cmd:
    print("user created")
elif "id " in remote_cmd:
    print("uid=1005(appdemo) gid=1005(appdemo)")
elif "telnet" in remote_cmd:
    mode = os.environ.get("MOCK_TELNET_MODE", "open")
    if mode == "missing":
        sys.stderr.write("telnet: command not found\\n")
        sys.exit(127)
    elif mode == "refused":
        print("Trying 10.9.9.9...")
        sys.stderr.write("telnet: connect to address 10.9.9.9: Connection refused\\n")
        sys.exit(1)
    elif mode == "timeout":
        print("Trying 10.9.9.9...")
        sys.exit(124)
    else:
        print("Trying 10.9.9.9...")
        print("Connected to 10.9.9.9.")
        print("Escape character is '^]'.")
        sys.exit(124)
elif "nc -vz" in remote_cmd:
    sys.stderr.write("Connection to 10.9.9.9 8080 port [tcp/http-alt] succeeded!\\n")
elif "jps" in remote_cmd:
    print("12345 OrderServiceApplication")
else:
    print("MOCK_OK: " + remote_cmd)
"""


def _setup_env(tmp_path: Path, *, runner_mode: int = 0o600, use_json: bool = False) -> tuple[dict[str, str], Path]:
    base = tmp_path / "etc_host_ops"
    base.mkdir(parents=True, exist_ok=True)
    if use_json:
        _generate_catalog(base / "catalog.json")
    else:
        shutil.copy(DEFAULT_CATALOG_YAML, base / "catalog.yaml")
    env_file = base / "runner.env"
    env_file.write_text(
        "HOST_OPS_USER_PASSWORD_HASH=$6$saltsalt$0123456789abcdef0123456789abcdef\n"
        "HOST_OPS_NTP_SERVER=10.20.0.123\n",
        encoding="utf-8",
    )
    os.chmod(env_file, runner_mode)

    mock_ssh = tmp_path / "mock_ssh.py"
    mock_ssh.write_text(MOCK_SSH_SCRIPT, encoding="utf-8")
    os.chmod(mock_ssh, 0o755)
    log_file = tmp_path / "ssh_invocations.jsonl"

    env = dict(os.environ)
    env.update({
        "HOST_OPS_BASE_DIR": str(base),
        "HOST_OPS_SSH_BIN": str(mock_ssh),
        "HOST_OPS_SELF_IPS": "10.20.0.2,127.0.0.1",
        "MOCK_SSH_LOG": str(log_file),
    })
    return env, log_file


def _invoke(payload: dict[str, Any] | bytes, env: dict[str, str]) -> tuple[int, dict[str, Any]]:
    raw = payload if isinstance(payload, bytes) else (json.dumps(payload) + "\n").encode("utf-8")
    proc = subprocess.run(
        [sys.executable, str(WRAPPER_BIN)],
        input=raw,
        capture_output=True,
        env=env,
        timeout=15,
    )
    data = json.loads(proc.stdout.decode("utf-8").strip().splitlines()[-1])
    return proc.returncode, data


def test_wrapper_health_and_catalog_yaml_json_and_runner_env_mode(tmp_path: Path) -> None:
    env, _ = _setup_env(tmp_path, runner_mode=0o600, use_json=False)
    rc, health = _invoke({"action": "health"}, env)
    assert rc == 0 and health["ok"] is True
    assert health["checks"]["actions_count"] == 22
    assert health["checks"]["password_hash_configured"] is True
    assert health["checks"]["ntp_server_configured"] is True

    rc_cat, cat = _invoke({"action": "list_catalog"}, env)
    assert rc_cat == 0 and cat["ok"] is True
    ids = {a["id"] for a in cat["actions"]}
    assert {
        "host_status", "df_local", "du_top", "find_large_files", "lsof_deleted",
        "useradd_app", "ntp_sync", "net_ping", "net_tcp_check", "net_traceroute", "net_dns_lookup",
        "hosts_inspect", "hosts_config", "nfs_mount",
    } <= ids

    # Pure JSON catalog fallback
    env_json, _ = _setup_env(tmp_path / "json_case", runner_mode=0o600, use_json=True)
    rc_j, cat_j = _invoke({"action": "list_catalog"}, env_json)
    assert rc_j == 0 and cat_j["actions"] == cat["actions"]

    # Non-0600 runner.env must fail health AND refuse secret-using actions
    env_bad, _ = _setup_env(tmp_path / "bad_mode", runner_mode=0o644)
    rc_bh, bh = _invoke({"action": "health"}, env_bad)
    assert rc_bh == 1 and bh["ok"] is False
    assert "0600" in bh["checks"]["runner_env_error"]

    rc_mu, mu = _invoke({"action": "useradd_app", "targets": ["10.20.1.11"], "params": {"username": "appdemo"}}, env_bad)
    assert rc_mu == 1 and mu["error_code"] == "runner_env_error"


def test_wrapper_builtin_actions_postprocess_secret_redaction_and_fallback(tmp_path: Path) -> None:
    env, log_file = _setup_env(tmp_path)

    # 1. Multi-step host_status
    rc, res = _invoke({"action": "host_status", "targets": ["10.20.1.11", "10.20.1.12"], "params": {}}, env)
    assert rc == 0 and res["ok"] is True and res["succeeded_targets"] == 2
    assert set(res["hosts"][0]["sections"].keys()) == {"UPTIME", "MEMORY", "DISK", "INODE", "TOP_PROC"}

    # 2. du_top & find_large_files postprocess sorting
    rc_du, res_du = _invoke({"action": "du_top", "targets": ["10.20.1.11"], "params": {"path": "/data"}}, env)
    assert rc_du == 0 and res_du["ok"] is True
    du_lines = res_du["hosts"][0]["sections"]["OUTPUT"].splitlines()
    assert "/data/logs" in du_lines[0] and "5.00GB" in du_lines[0]

    rc_ff, res_ff = _invoke({"action": "find_large_files", "targets": ["10.20.1.11"], "params": {"path": "/data"}}, env)
    assert rc_ff == 0 and "huge.log" in res_ff["hosts"][0]["sections"]["OUTPUT"].splitlines()[0]

    # 3. port_listen filtering
    rc_pt, res_pt = _invoke({"action": "port_listen", "targets": ["10.20.1.11"], "params": {"port": 8080}}, env)
    assert rc_pt == 0
    pt_out = res_pt["hosts"][0]["sections"]["OUTPUT"]
    assert ":8080" in pt_out and ":22" not in pt_out

    # 4. useradd_app sends SHA-512 hash over SSH stdin (never argv), creates /APS/usr, sets chmod 775, and redacts preview!
    rc_ua, res_ua = _invoke({"action": "useradd_app", "targets": ["10.20.1.11"], "params": {"username": "appdemo"}}, env)
    assert rc_ua == 0 and res_ua["ok"] is True
    ua_cmds = res_ua["hosts"][0]["commands"]
    assert "mkdir -p /APS/usr" in ua_cmds
    assert any("[ENV:HOST_OPS_USER_PASSWORD_HASH]" in c and "-d /APS/usr/appdemo" in c for c in ua_cmds)
    assert "chmod 775 /APS/usr/appdemo" in ua_cmds
    assert "$6$saltsalt$" not in json.dumps(res_ua)
    ssh_calls = [json.loads(ln) for ln in log_file.read_text("utf-8").splitlines()]
    assert any(
        "BatchMode=yes" in c["argv"]
        and "root@10.20.1.11" in c["argv"]
        and "$6$saltsalt$" not in " ".join(c["argv"])
        and bool(c["stdin"])
        and json.loads(c["stdin"]).get("env", {}).get("HOST_OPS_USER_PASSWORD_HASH") == "$6$saltsalt$0123456789abcdef0123456789abcdef"
        for c in ssh_calls
    )

    # 5. ntp_sync fallback to ntpdate when chronyc fails
    env_fb = {**env, "MOCK_FAIL_CHRONY": "1"}
    rc_ntp, res_ntp = _invoke({"action": "ntp_sync", "targets": ["10.20.1.11"], "params": {}}, env_fb)
    assert rc_ntp == 0 and res_ntp["ok"] is True
    assert any("fallback: ntpdate -u [ENV:HOST_OPS_NTP_SERVER]" in c for c in res_ntp["hosts"][0]["commands"])

    # 6. Unified network connectivity actions (net_tcp_check via telnet open/refused/timeout + fallback to nc on rc=127)
    rc_np, res_np = _invoke({"action": "net_tcp_check", "targets": ["10.20.1.11", "10.20.1.12"], "params": {"destination": "10.9.9.9", "port": 8080}}, env)
    assert rc_np == 0 and res_np["succeeded_targets"] == 2
    assert "timeout 4 telnet 10.9.9.9 8080" in res_np["hosts"][0]["commands"][0]
    assert "STATUS: PORT_OPEN" in res_np["hosts"][0]["sections"]["OUTPUT"]

    rc_ref, res_ref = _invoke({"action": "net_tcp_check", "targets": ["10.20.1.11"], "params": {"destination": "10.9.9.9", "port": 8081}}, {**env, "MOCK_TELNET_MODE": "refused"})
    assert rc_ref == 0 and "STATUS: PORT_REFUSED" in res_ref["hosts"][0]["sections"]["OUTPUT"]

    rc_to, res_to = _invoke({"action": "net_tcp_check", "targets": ["10.20.1.11"], "params": {"destination": "10.9.9.9", "port": 8082}}, {**env, "MOCK_TELNET_MODE": "timeout"})
    assert rc_to == 0 and "STATUS: PORT_TIMEOUT" in res_to["hosts"][0]["sections"]["OUTPUT"]

    rc_nc, res_nc = _invoke({"action": "net_tcp_check", "targets": ["10.20.1.11"], "params": {"destination": "10.9.9.9", "port": 8080}}, {**env, "MOCK_TELNET_MODE": "missing"})
    assert rc_nc == 0 and "STATUS: PORT_OPEN" in res_nc["hosts"][0]["sections"]["OUTPUT"]
    assert any("fallback: timeout 4 nc -vz -w 3 10.9.9.9 8080" in c for c in res_nc["hosts"][0]["commands"])


def test_wrapper_security_guardrails_and_zero_code_extensibility(tmp_path: Path) -> None:
    env, _ = _setup_env(tmp_path)

    # Unsupported action
    rc, res = _invoke({"action": "rm_everything", "targets": ["10.20.1.11"]}, env)
    assert rc == 1 and res["error_code"] == "unsupported_action"

    # Reserved usernames blocked
    for bad_user in ("root", "opsadmin", "sshd", "nginx", "app;id", "APPUPPER"):
        rc, res = _invoke({"action": "useradd_app", "targets": ["10.20.1.11"], "params": {"username": bad_user}}, env)
        assert rc == 1 and res["error_code"] == "validation_error", f"should reject {bad_user}"

    # Path traversal, sensitive paths, and prefix enforcement blocked
    for bad_path in ("/var/log/../../etc/shadow", "/etc/shadow", "/root/.ssh/id_rsa", "/tmp/outside.log", "/var/log/a;rm -rf /"):
        rc, res = _invoke({"action": "tail_log", "targets": ["10.20.1.11"], "params": {"path": bad_path}}, env)
        assert rc == 1 and res["error_code"] == "validation_error", f"should reject {bad_path}"

    # Forbidden target IPs (loopback, link-local, multicast, self bastion IP) & max_targets
    for bad_ip in ("127.0.0.1", "169.254.169.254", "224.0.0.1", "10.20.0.2", "0.0.0.0"):
        rc, res = _invoke({"action": "host_status", "targets": [bad_ip]}, env)
        assert rc == 1 and res["error_code"] == "validation_error", f"should reject {bad_ip}"

    rc, res = _invoke({"action": "du_top", "targets": ["10.20.1.11", "10.20.1.12"], "params": {"path": "/data"}}, env)
    assert rc == 1 and "max_targets" in res["error"]

    # Stdin > 16 KiB rejected
    rc, res = _invoke(b"{" + b" " * 17000 + b"}", env)
    assert rc == 1 and res["error_code"] == "payload_too_large"

    # Zero-code extensibility: dynamically append a 12th custom action (check_jvm) to catalog.yaml
    cat_path = Path(env["HOST_OPS_BASE_DIR"]) / "catalog.yaml"
    cat_path.write_text(
        cat_path.read_text("utf-8")
        + "\n  - id: check_jvm\n"
        + "    name: 查看 JVM 进程\n"
        + "    description: 列出目标机 Java 进程列表\n"
        + "    mode: readonly\n"
        + "    approval_mode: none\n"
        + "    max_targets: 5\n"
        + "    timeout_seconds: 15\n"
        + "    argv: [\"jps\", \"-l\"]\n"
        + "    params: []\n",
        encoding="utf-8",
    )
    rc_cat, cat = _invoke({"action": "list_catalog"}, env)
    assert rc_cat == 0 and any(a["id"] == "check_jvm" for a in cat["actions"])
    rc_jvm, jvm_res = _invoke({"action": "check_jvm", "targets": ["10.20.1.11"], "params": {}}, env)
    assert rc_jvm == 0 and jvm_res["ok"] is True
    assert "OrderServiceApplication" in jvm_res["hosts"][0]["sections"]["OUTPUT"]

    # Forbidden shell/destructive binary inside catalog must be rejected
    bad_cat = tmp_path / "bad_catalog.yaml"
    bad_cat.write_text(
        "schema_version: 1\nactions:\n"
        "  - id: bad_shell\n    name: Bad\n    mode: readonly\n    argv: [\"bash\", \"-c\", \"id\"]\n    params: []\n",
        encoding="utf-8",
    )
    rc_bad, res_bad = _invoke({"action": "list_catalog"}, {**env, "HOST_OPS_CATALOG_PATH": str(bad_cat)})
    assert rc_bad == 1 and res_bad["error_code"] == "catalog_error"


def _extract_nginx_remote_py() -> str:
    src = WRAPPER_BIN.read_text(encoding="utf-8")
    ns: dict[str, Any] = {}
    start = src.index("_NGINX_REMOTE_PY = r'''")
    end = src.index("\n'''\n", start) + 5
    exec(src[start:end], ns)
    return str(ns["_NGINX_REMOTE_PY"])


def test_nginx_remote_preserves_file_modes_on_update_create_and_rollback(tmp_path: Path) -> None:
    import hashlib
    import stat as stat_mod

    remote_py = _extract_nginx_remote_py()
    conf_dir = tmp_path / "nginx"
    sub_dir = conf_dir / "conf.d"
    sub_dir.mkdir(parents=True)
    main_conf = conf_dir / "nginx.conf"
    site_conf = sub_dir / "pay.conf"
    new_conf = sub_dir / "orders.conf"
    removed_conf = sub_dir / "retired.conf"
    removed_conf.write_bytes(b"# previous \xff\r\n")
    backup_dir = tmp_path / "backups"

    main_conf.write_text(f"http {{ include {sub_dir}/*.conf; }}\n", encoding="utf-8")
    site_conf.write_text("upstream pay { server 10.0.0.1:8080 weight=50; }\n", encoding="utf-8")
    os.chmod(main_conf, 0o640)
    os.chmod(site_conf, 0o640)

    fake_nginx = tmp_path / "fake_nginx.py"
    fake_nginx.write_text("#!/usr/bin/env python3\nimport sys\nprint('syntax is ok')\n", encoding="utf-8")
    os.chmod(fake_nginx, 0o755)

    env = {**os.environ, "DEVOPS_NGINX_BACKUP_DIR": str(backup_dir)}

    def _run_remote(action: str, params: dict[str, Any]) -> dict[str, Any]:
        proc = subprocess.run(
            [sys.executable, "-c", remote_py],
            input=json.dumps({"action": action, "params": params}),
            capture_output=True, text=True, env=env, timeout=15,
        )
        assert proc.returncode == 0, proc.stderr
        return json.loads(proc.stdout.strip().splitlines()[-1])

    orig_sha = hashlib.sha256(site_conf.read_bytes()).hexdigest()
    res = _run_remote("nginx_apply", {
        "conf_path": str(main_conf), "nginx_bin": str(fake_nginx), "op_id": "op_perm_1",
        "reload_mode": "signal",
        "expected_hashes": {
            str(site_conf): orig_sha, str(new_conf): None,
            str(removed_conf): hashlib.sha256(removed_conf.read_bytes()).hexdigest(),
        },
        "file_writes": [
            {"path": str(site_conf), "content": "upstream pay { server 10.0.0.1:8080 weight=80; }\n"},
            {"path": str(new_conf), "content": "server { listen 8080; server_name orders.local; }\n"},
        ],
        "file_deletes": [str(removed_conf)],
    })
    assert res["ok"] is True, res
    # Existing file keeps 0640 AND newly created sibling inherits 0640 (never 0600!)
    assert stat_mod.S_IMODE(os.stat(site_conf).st_mode) == 0o640
    assert stat_mod.S_IMODE(os.stat(new_conf).st_mode) == 0o640

    rb_params = {
        "conf_path": str(main_conf), "nginx_bin": str(fake_nginx), "reload_mode": "signal", "backup_id": "op_perm_1",
    }
    # No file may be restored before every path (including deleted ones) passes its check.
    published = site_conf.read_bytes()
    check = _run_remote("nginx_rollback", {**rb_params, "check_only": True})
    assert check["ok"] and check["check_only"]
    assert site_conf.read_bytes() == published and new_conf.exists() and not removed_conf.exists()
    site_conf.write_bytes(b"# later release")
    blocked = _run_remote("nginx_rollback", rb_params)
    assert not blocked["ok"] and "CAS" in blocked["error"]
    assert new_conf.exists() and site_conf.read_bytes() == b"# later release"
    site_conf.write_bytes(published)
    assert not removed_conf.exists()
    removed_conf.write_bytes(b"# recreated")
    blocked = _run_remote("nginx_rollback", rb_params)
    assert not blocked["ok"] and "CAS" in blocked["error"]
    assert new_conf.exists() and site_conf.read_bytes() == published
    assert removed_conf.read_bytes() == b"# recreated"
    removed_conf.unlink()

    rb = _run_remote("nginx_rollback", rb_params)
    assert rb["ok"] is True, rb
    assert "weight=50" in site_conf.read_text(encoding="utf-8")
    assert stat_mod.S_IMODE(os.stat(site_conf).st_mode) == 0o640
    assert not new_conf.exists()
    assert removed_conf.read_bytes() == b"# previous \xff\r\n"
    retry = _run_remote("nginx_rollback", rb_params)
    assert retry["ok"] and retry["already_restored"] and retry["restored_files"] == []


def test_multihost_rollback_preflight_drift_and_retry(tmp_path: Path) -> None:
    import hashlib
    import runpy
    import types

    # Exercise the actual remote CAS on two isolated hosts without SSH.
    nodes = ["10.1.0.1", "10.1.0.2"]
    remote = _extract_nginx_remote_py().split("\nreq = json.loads(sys.stdin.read())")[0]
    checkers = {}
    configs = {}
    for ip in nodes:
        root = tmp_path / ip
        backup = root / "op1"
        backup.mkdir(parents=True)
        cfg = root / "logrotate"
        cfg.write_bytes(b"published")
        configs[ip] = cfg
        (backup / "manifest.json").write_text(json.dumps({
            "post_hashes": {str(cfg): hashlib.sha256(b"published").hexdigest()},
            "entries": [{"path": str(cfg), "existed": False}],
        }))
        mod = types.ModuleType("mock_host")
        exec(compile(remote, "<nginx_remote>", "exec"), mod.__dict__)
        mod._backup_root = lambda folder=root: str(folder)
        checkers[ip] = mod.do_logrotate_rollback

    def remote_run(ip, action_id, params, timeout_s):
        if edit_after_check and ip == nodes[1] and not params.get("check_only"):
            configs[ip].write_bytes(b"later change")
        return {"host": ip, **checkers[ip](params)}

    run = runpy.run_path(str(WRAPPER_BIN))["_handle_nginx_builtin"]
    run.__globals__.update(_run_nginx_on_host=remote_run, _self_ips=lambda: set(), _emit=lambda data: data)
    req = {"targets": nodes, "params": {"backup_id": "op1"}}
    edit_after_check = False
    configs[nodes[1]].write_bytes(b"later change")
    blocked = run("nginx_logrotate_rollback", req)
    assert not blocked["ok"] and blocked["preflight_failed"] and blocked["succeeded_targets"] == 0
    assert configs[nodes[0]].read_bytes() == b"published"

    configs[nodes[1]].write_bytes(b"published")
    edit_after_check = True
    partial = run("nginx_logrotate_rollback", req)
    assert not partial["ok"] and partial["succeeded_targets"] == 1
    assert not configs[nodes[0]].exists() and configs[nodes[1]].read_bytes() == b"later change"

    configs[nodes[1]].write_bytes(b"published")
    edit_after_check = False
    retried = run("nginx_logrotate_rollback", req)
    assert retried["ok"] and retried["hosts"][0]["already_restored"]
    assert not configs[nodes[1]].exists()


def test_nginx_remote_drops_privileges_for_non_root_master_and_keeps_root_when_root(tmp_path: Path, monkeypatch: Any) -> None:
    import types

    remote_py = _extract_nginx_remote_py()
    # Load helper functions without running the stdin dispatch tail
    head_src = remote_py.split("\nreq = json.loads(sys.stdin.read())")[0]
    mod = types.ModuleType("nginx_remote_test")
    exec(compile(head_src, "<nginx_remote>", "exec"), mod.__dict__)

    conf_dir = tmp_path / "app_ngx"
    conf_dir.mkdir(parents=True)
    main_conf = conf_dir / "nginx.conf"
    new_conf = conf_dir / "conf.d" / "biz.conf"
    main_conf.write_text("http { include conf.d/*.conf; }\n", encoding="utf-8")
    os.chmod(main_conf, 0o644)

    fake_nginx = tmp_path / "nginx"
    fake_nginx.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    os.chmod(fake_nginx, 0o755)
    monkeypatch.setenv("DEVOPS_NGINX_BACKUP_DIR", str(tmp_path / "bak"))

    subproc_calls: list[dict[str, Any]] = []
    chown_calls: list[tuple[str, int, int]] = []
    real_stat = os.stat
    uid_overrides: dict[str, tuple[int, int]] = {str(main_conf): (1001, 1001)}

    def fake_stat(p: Any, *args: Any, **kwargs: Any) -> Any:
        st = real_stat(p, *args, **kwargs)
        sp = str(p)
        if sp in uid_overrides:
            u, g = uid_overrides[sp]
            return os.stat_result((st.st_mode, st.st_ino, st.st_dev, st.st_nlink, u, g, st.st_size, st.st_atime, st.st_mtime, st.st_ctime))
        return st

    def fake_chown(p: Any, u: int, g: int) -> None:
        sp = str(p)
        chown_calls.append((sp, u, g))
        uid_overrides[sp] = (u, g)

    def fake_replace(src: str, dst: str) -> None:
        os.rename(src, dst)
        if src in uid_overrides:
            uid_overrides[dst] = uid_overrides.pop(src)

    master_line = f"  4242 1001 1001 appuser nginx: master process {fake_nginx} -c {main_conf}\n"

    def fake_subproc_run(argv: list[str], **kwargs: Any) -> Any:
        subproc_calls.append({"argv": list(argv), "user": kwargs.get("user"), "group": kwargs.get("group")})
        if argv and argv[0] == "ps":
            return types.SimpleNamespace(returncode=0, stdout=master_line, stderr="")
        if argv and argv[0] == "systemctl":
            return types.SimpleNamespace(returncode=0, stdout="9999\n", stderr="")
        return types.SimpleNamespace(returncode=0, stdout="ok", stderr="")

    monkeypatch.setattr(mod.os, "geteuid", lambda: 0)
    monkeypatch.setattr(mod.os, "stat", fake_stat)
    monkeypatch.setattr(mod.os, "chown", fake_chown)
    monkeypatch.setattr(mod.os, "replace", fake_replace)
    monkeypatch.setattr(mod.subprocess, "run", fake_subproc_run)

    # Case 1: Non-root master (appuser uid=1001) -> MUST chown files/dirs to 1001:1001 AND run nginx -t/-s reload as user=1001 (never root or systemctl!)
    res = mod.do_apply({
        "conf_path": str(main_conf), "nginx_bin": str(fake_nginx), "op_id": "op_nonroot",
        "reload_mode": "systemctl", "expected_hashes": {str(new_conf): None},
        "file_writes": [{"path": str(new_conf), "content": "server { listen 8080; }\n"}],
    })
    assert res["ok"] is True and res["exec_user"] == "appuser"
    assert any(u == 1001 and g == 1001 for _, u, g in chown_calls)
    nginx_cmds = [c for c in subproc_calls if c["argv"] and c["argv"][0] == str(fake_nginx)]
    assert len(nginx_cmds) == 2 and all(c["user"] == 1001 and c["group"] == 1001 for c in nginx_cmds)
    assert not any(c["argv"][:2] == ["systemctl", "reload"] for c in subproc_calls)

    # Case 2: Root master managed by systemd (uid=0, pid=9999) -> stays root and uses systemctl reload
    subproc_calls.clear()
    master_line = f"  9999 0 0 root nginx: master process {fake_nginx} -c {main_conf}\n"
    res_root = mod.do_validate_stage({"conf_path": str(main_conf), "nginx_bin": str(fake_nginx), "file_writes": []})
    assert res_root["ok"] is True and res_root["exec_user"] == "root"
    assert all(c["user"] is None for c in subproc_calls if c["argv"] and c["argv"][0] == str(fake_nginx))


def test_nginx_remote_collect_tree_universal_includes_and_nginx_t(tmp_path: Path, monkeypatch) -> None:
    import types

    remote_py = _extract_nginx_remote_py()
    head_src = remote_py.split("\nreq = json.loads(sys.stdin.read())")[0]
    mod = types.ModuleType("nginx_remote_test_inc")
    exec(compile(head_src, "<nginx_remote>", "exec"), mod.__dict__)
    conf_dir = tmp_path / "nginx"
    vhosts = conf_dir / "vhosts"
    locs = conf_dir / "locations"
    ext_dir = tmp_path / "extra_sites"
    for d in (vhosts, locs, ext_dir):
        d.mkdir(parents=True)

    main_conf = conf_dir / "nginx.conf"
    vhost_conf = vhosts / "app.conf"
    loc_conf = locs / "api.conf"
    ignored_conf = vhosts / "ignored.conf"
    ext_conf = ext_dir / "from_nginx_t.conf"

    main_conf.write_text(
        'http { include "vhosts/app.conf"; }\n'
        '# include vhosts/ignored.conf;\n',
        encoding="utf-8",
    )
    vhost_conf.write_text("server { listen 80; server_name a.test; include ../locations/*.conf; }\n", encoding="utf-8")
    loc_conf.write_text("location /api { return 200 ok; }\n", encoding="utf-8")
    ignored_conf.write_text("server { listen 81; }\n", encoding="utf-8")
    ext_conf.write_text("server { listen 82; server_name ext.test; location / { return 200 ext; } }\n", encoding="utf-8")

    fake_nginx = tmp_path / "fake-nginx"
    fake_nginx.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    fake_nginx.chmod(0o755)

    def fake_run_cmd_as(argv, timeout=20, exec_id=None):
        if "-V" in argv:
            return 0, f"configure arguments: --prefix={tmp_path}"
        if "-T" in argv:
            return 0, f"# configuration file {main_conf}:\n# configuration file {ext_conf}:\n"
        return 0, ""

    def fake_run_cmd(argv, timeout=20):
        if "-V" in argv:
            return 0, f"configure arguments: --prefix={tmp_path}"
        return 0, ""

    monkeypatch.setattr(mod, "run_cmd_as", fake_run_cmd_as)
    monkeypatch.setattr(mod, "run_cmd", fake_run_cmd)

    files, meta = mod.collect_tree_with_meta(str(main_conf), nbin=str(fake_nginx))
    paths = [f["path"] for f in files]
    assert str(main_conf) in paths
    assert str(vhost_conf) in paths
    assert str(loc_conf) in paths
    assert str(ext_conf) in paths
    assert str(ignored_conf) not in paths
    assert meta["file_count"] == 4
    assert meta["truncated"] is False


def test_nginx_stage_validate_resolves_mime_types_to_real_abs_path(tmp_path: Path, monkeypatch) -> None:
    import types

    remote_py = _extract_nginx_remote_py()
    head_src = remote_py.split("\nreq = json.loads(sys.stdin.read())")[0]
    mod = types.ModuleType("nginx_remote_test_stage")
    exec(compile(head_src, "<nginx_remote>", "exec"), mod.__dict__)

    conf_dir = tmp_path / "nginx"
    conf_d = conf_dir / "conf.d"
    conf_d.mkdir(parents=True)
    main_conf = conf_dir / "nginx.conf"
    mime_types = conf_dir / "mime.types"
    site_conf = conf_d / "app.conf"

    mime_types.write_text("types { text/html html; }\n", encoding="utf-8")
    main_conf.write_text(
        "http {\n"
        "    include mime.types;\n"
        "    include conf.d/*.conf;\n"
        "}\n",
        encoding="utf-8",
    )
    site_conf.write_text("server { listen 80; server_name a.test; location / { return 200 ok; } }\n", encoding="utf-8")

    fake_nginx = tmp_path / "fake-nginx"
    fake_nginx.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    fake_nginx.chmod(0o755)

    captured_main: list[str] = []

    def fake_run_cmd_as(argv, timeout=20, exec_id=None):
        if "-t" in argv:
            staged_cp = argv[argv.index("-c") + 1]
            captured_main.append(Path(staged_cp).read_text(encoding="utf-8"))
        return 0, "syntax is ok"

    monkeypatch.setattr(mod, "run_cmd_as", fake_run_cmd_as)
    monkeypatch.setattr(mod, "run_cmd", lambda argv, timeout=20: (0, ""))

    res = mod.do_validate_stage({
        "conf_path": str(main_conf),
        "nginx_bin": str(fake_nginx),
        "file_writes": [{"path": str(site_conf), "content": "server { listen 80; server_name a.test; location / { return 200 v2; } }\n"}],
    })
    assert res["ok"] is True
    assert len(captured_main) == 1
    staged_txt = captured_main[0]
    # mime.types must point to the real absolute file, NOT into the temp stage dir!
    assert f"include {mime_types};" in staged_txt
    assert f"devops-nginx-stage-" not in [ln for ln in staged_txt.splitlines() if "mime.types" in ln][0]
    # conf.d/*.conf MUST still point into the temp stage dir so modified site_conf is tested!
    assert "devops-nginx-stage-" in [ln for ln in staged_txt.splitlines() if "conf.d/*.conf" in ln][0]


def test_nginx_find_bin_from_conf_ancestors_and_logrotate_lifecycle(tmp_path: Path, monkeypatch) -> None:
    import types

    remote_py = _extract_nginx_remote_py()
    head_src = remote_py.split("\nreq = json.loads(sys.stdin.read())")[0]
    mod = types.ModuleType("nginx_remote_test_lr")
    exec(compile(head_src, "<nginx_remote>", "exec"), mod.__dict__)

    # Custom install layout: /tmp/.../app_ngx/conf/nginx.conf with binary at /tmp/.../app_ngx/nginx (not in sbin/ or PATH)
    app_root = tmp_path / "app_ngx"
    conf_dir = app_root / "conf"
    logs_dir = app_root / "logs"
    lr_dir = tmp_path / "logrotate.d"
    bk_dir = tmp_path / "backups"
    for d in (conf_dir, logs_dir, lr_dir, bk_dir):
        d.mkdir(parents=True)

    custom_bin = app_root / "nginx"
    custom_bin.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    custom_bin.chmod(0o755)
    main_conf = conf_dir / "nginx.conf"
    main_conf.write_text("http { access_log logs/access.log; }\n", encoding="utf-8")
    access_log = logs_dir / "access.log"
    access_log.write_text("ok\n", encoding="utf-8")
    access_log.chmod(0o640)

    monkeypatch.setattr(mod, "_which", lambda cmd: str(fake_lr) if cmd == "logrotate" else "")
    monkeypatch.setattr(mod, "detect_master_process", lambda cp, nbin="": None)
    monkeypatch.setenv("DEVOPS_NGINX_LOGROTATE_DIR", str(lr_dir))
    monkeypatch.setenv("DEVOPS_NGINX_BACKUP_DIR", str(bk_dir))

    fake_lr = tmp_path / "fake-logrotate"
    fake_lr.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    fake_lr.chmod(0o755)

    found = mod.find_nginx_bin("", str(main_conf))
    assert found == str(custom_bin)

    lr_path = str(lr_dir / "devops-nginx-inst1")
    insp = mod.do_logrotate_inspect({"conf_path": str(main_conf), "log_paths": [str(access_log)], "logrotate_path": lr_path})
    assert insp["ok"] is True and insp["existed"] is False
    assert insp["nginx_bin"] == str(custom_bin)
    assert insp["log_owners"][0]["mode"] == "0640"

    cfg_txt = f"{access_log} {{\n    daily\n    rotate 14\n}}\n"
    val = mod.do_logrotate_validate({"content": cfg_txt, "logrotate_path": lr_path})
    assert val["ok"] is True

    ap = mod.do_logrotate_apply({"logrotate_path": lr_path, "content": cfg_txt, "op_id": "lr_op_1", "expected_sha256": None})
    assert ap["ok"] is True and Path(lr_path).read_text(encoding="utf-8") == cfg_txt

    Path(lr_path).write_text("# edited")
    blocked = mod.do_logrotate_rollback({"backup_id": "lr_op_1"})
    assert not blocked["ok"] and "CAS" in blocked["error"] and Path(lr_path).read_text() == "# edited"
    Path(lr_path).write_text(cfg_txt)
    # An older snapshot is usable only with a baseline supplied by the approved payload.
    manifest = bk_dir / "lr_op_1" / "manifest.json"
    legacy = json.loads(manifest.read_text())
    hashes = legacy.pop("post_hashes")
    manifest.write_text(json.dumps(legacy))
    assert not mod.do_logrotate_rollback({"backup_id": "lr_op_1"})["ok"]
    rb = mod.do_logrotate_rollback({"backup_id": "lr_op_1", "expected_post_hashes": hashes})
    assert rb["ok"] is True and not Path(lr_path).exists()


def test_nginx_exec_inherits_user_login_and_master_proc_ld_library_path(tmp_path: Path, monkeypatch) -> None:
    import types

    remote_py = _extract_nginx_remote_py()
    head_src = remote_py.split("\nreq = json.loads(sys.stdin.read())")[0]
    mod = types.ModuleType("nginx_remote_test_env")
    exec(compile(head_src, "<nginx_remote>", "exec"), mod.__dict__)

    # 1. Verify _load_user_login_env parses noisy .bash_profile / .bashrc cleanly
    fake_home = tmp_path / "appuser_home"
    fake_home.mkdir()
    (fake_home / ".bash_profile").write_text(
        'echo "Welcome noisy banner"\n'
        'export LD_LIBRARY_PATH="/app/login/lib:/shared/lib"\n'
        'export APP_NGX_TAG="from_profile"\n',
        encoding="utf-8",
    )
    loaded = mod._load_user_login_env(os.geteuid(), os.getegid(), "appuser", str(fake_home), "/bin/bash", [os.getegid()])
    assert "/app/login/lib" in loaded.get("LD_LIBRARY_PATH", "")
    assert loaded.get("APP_NGX_TAG") == "from_profile"

    # 2. Verify _build_exec_env merges login_env + running master /proc/<pid>/environ (master wins & deduplicates)
    conf_dir = tmp_path / "nginx" / "conf"
    conf_dir.mkdir(parents=True)
    main_conf = conf_dir / "nginx.conf"
    main_conf.write_text("http { server { listen 80; } }\n", encoding="utf-8")

    # Fake nginx binary that requires BOTH master and login LD_LIBRARY_PATH entries to succeed
    fake_nginx = tmp_path / "nginx" / "sbin" / "nginx"
    fake_nginx.parent.mkdir(parents=True)
    fake_nginx.write_text(
        "#!/bin/sh\n"
        'case ":${LD_LIBRARY_PATH}:" in\n'
        '  *:/app/master/lib:*) ;;\n'
        '  *) echo "error while loading shared libraries: libmaster.so" >&2; exit 127 ;;\n'
        'esac\n'
        'case ":${LD_LIBRARY_PATH}:" in\n'
        '  *:/app/login/lib:*) ;;\n'
        '  *) echo "error while loading shared libraries: liblogin.so" >&2; exit 127 ;;\n'
        'esac\n'
        'if [ "$1" = "-v" ]; then echo "nginx version: nginx/1.24.0" >&2; exit 0; fi\n'
        'if [ "$1" = "-V" ]; then echo "configure arguments: --prefix=' + str(tmp_path / "nginx") + '" >&2; exit 0; fi\n'
        'echo "syntax is ok"\n'
        'exit 0\n',
        encoding="utf-8",
    )
    fake_nginx.chmod(0o755)

    master_rec = {"pid": 42424, "uid": os.geteuid(), "gid": os.getegid(), "user": "appuser", "args": f"nginx: master process {fake_nginx} -c {main_conf}"}
    monkeypatch.setattr(mod, "detect_master_process", lambda cp, nbin="": master_rec)
    monkeypatch.setattr(mod, "_load_user_login_env", lambda *a, **kw: {"LD_LIBRARY_PATH": "/app/login/lib:/shared/lib"})
    monkeypatch.setattr(mod, "_read_proc_environ", lambda pid: {"LD_LIBRARY_PATH": "/app/master/lib:/shared/lib", "OPENSSL_CONF": "/app/ssl/openssl.cnf"} if pid == 42424 else {})

    exec_id = mod.resolve_exec_identity(str(main_conf), master_rec)
    assert exec_id["pid"] == 42424
    merged_env, _, _, _ = mod._build_exec_env(exec_id)
    ld_parts = merged_env["LD_LIBRARY_PATH"].split(":")
    assert ld_parts.index("/app/master/lib") < ld_parts.index("/app/login/lib")
    assert ld_parts.count("/shared/lib") == 1
    assert merged_env["OPENSSL_CONF"] == "/app/ssl/openssl.cnf"

    # Probe (-v & -t), stage validate (-t), and reload (-s reload) must all pass with LD_LIBRARY_PATH injected
    probe_res = mod.do_probe({"conf_path": str(main_conf), "nginx_bin": str(fake_nginx)})
    assert probe_res["ok"] is True and probe_res["syntax_ok"] is True and "1.24.0" in probe_res["version"]

    stage_res = mod.do_validate_stage({"conf_path": str(main_conf), "nginx_bin": str(fake_nginx), "file_writes": []})
    assert stage_res["ok"] is True, stage_res

    rc_rel, _ = mod._reload_nginx(str(fake_nginx), str(main_conf), "signal", master=master_rec, exec_id=exec_id)
    assert rc_rel == 0


def test_nginx_custom_prefix_injects_dash_p_across_probe_stage_apply_rollback(tmp_path: Path, monkeypatch: Any) -> None:
    import hashlib
    import types

    remote_py = _extract_nginx_remote_py()
    head_src = remote_py.split("\nreq = json.loads(sys.stdin.read())")[0]
    mod = types.ModuleType("nginx_remote_test_prefix")
    exec(compile(head_src, "<nginx_remote>", "exec"), mod.__dict__)

    # Replicate custom-prefix layout: /APS/usr/ttsappas/ttsp_web_ng/{sbin/nginx, conf/nginx.conf, logs/}
    # compiled with an unavailable build-time --prefix=/usr/local/upngx-1.24.0
    inst_root = tmp_path / "APS" / "usr" / "ttsappas" / "ttsp_web_ng"
    conf_dir = inst_root / "conf"
    sbin_dir = inst_root / "sbin"
    logs_dir = inst_root / "logs"
    for d in (conf_dir, sbin_dir, logs_dir):
        d.mkdir(parents=True)
    main_conf = conf_dir / "nginx.conf"
    main_conf.write_text(
        "pid logs/nginx.pid;\n"
        "error_log logs/error.log;\n"
        "http { server { listen 7400; location /api/ { proxy_pass http://10.20.10.21:7300/api/; } } }\n",
        encoding="utf-8",
    )
    fake_nginx = sbin_dir / "nginx"
    # Fake binary strictly fails -t / -T / -s reload unless -p points to inst_root with a real logs/ directory
    fake_nginx.write_text(
        "#!/usr/bin/env python3\n"
        "import os, sys\n"
        "args = sys.argv[1:]\n"
        "if '-v' in args:\n"
        "    print('nginx version: nginx/1.24.0', file=sys.stderr); sys.exit(0)\n"
        "if '-V' in args:\n"
        "    print('configure arguments: --prefix=/usr/local/upngx-nonexistent', file=sys.stderr); sys.exit(0)\n"
        "prefix = '/usr/local/upngx-nonexistent'\n"
        "if '-p' in args:\n"
        "    prefix = args[args.index('-p') + 1]\n"
        "if not os.path.isdir(os.path.join(prefix, 'logs')):\n"
        "    print(f'nginx: [alert] could not open error log file: open() \"{prefix}/logs/error.log\" failed', file=sys.stderr)\n"
        "    sys.exit(1)\n"
        "if '-T' in args:\n"
        "    cp = args[args.index('-c') + 1]\n"
        "    print(f'# configuration file {cp}:')\n"
        "print('syntax is ok')\n",
        encoding="utf-8",
    )
    fake_nginx.chmod(0o755)
    monkeypatch.setenv("DEVOPS_NGINX_BACKUP_DIR", str(tmp_path / "backups"))
    monkeypatch.setattr(mod, "detect_master_process", lambda cp, nbin="": None)

    probe = mod.do_probe({"conf_path": str(main_conf)})
    assert probe["ok"] is True and probe["syntax_ok"] is True, probe
    assert probe["nginx_bin"] == str(fake_nginx)
    assert probe["nginx_prefix"] == str(inst_root)

    tree = mod.do_read_tree({"conf_path": str(main_conf), "nginx_bin": str(fake_nginx)})
    assert tree["ok"] is True
    assert tree["tree_meta"]["prefix"] == str(inst_root)
    assert tree["tree_meta"]["nginx_prefix"] == str(inst_root)

    updated = main_conf.read_text(encoding="utf-8").replace(":7300/", ":7400/")
    stage = mod.do_validate_stage({
        "conf_path": str(main_conf), "nginx_bin": str(fake_nginx),
        "file_writes": [{"path": str(main_conf), "content": updated}],
    })
    assert stage["ok"] is True, stage
    assert stage["nginx_prefix"] == str(inst_root)

    orig_sha = hashlib.sha256(main_conf.read_bytes()).hexdigest()
    applied = mod.do_apply({
        "conf_path": str(main_conf), "nginx_bin": str(fake_nginx), "op_id": "op_prefix_1",
        "reload_mode": "signal", "expected_hashes": {str(main_conf): orig_sha},
        "file_writes": [{"path": str(main_conf), "content": updated}], "file_deletes": [],
    })
    assert applied["ok"] is True and applied["nginx_prefix"] == str(inst_root), applied
    assert ":7400/" in main_conf.read_text(encoding="utf-8")

    rb = mod.do_rollback({
        "conf_path": str(main_conf), "nginx_bin": str(fake_nginx),
        "reload_mode": "signal", "backup_id": "op_prefix_1",
    })
    assert rb["ok"] is True and rb["nginx_prefix"] == str(inst_root), rb
    assert ":7300/" in main_conf.read_text(encoding="utf-8")


def test_nginx_master_dash_p_disambiguation_and_standard_layout_no_dash_p(tmp_path: Path, monkeypatch: Any) -> None:
    import types

    remote_py = _extract_nginx_remote_py()
    head_src = remote_py.split("\nreq = json.loads(sys.stdin.read())")[0]
    mod = types.ModuleType("nginx_remote_test_master_p")
    exec(compile(head_src, "<nginx_remote>", "exec"), mod.__dict__)

    app_a = tmp_path / "inst_a"
    app_b = tmp_path / "inst_b"
    for d in (app_a / "conf", app_b / "conf"):
        d.mkdir(parents=True)
    conf_a = app_a / "conf" / "nginx.conf"
    conf_b = app_b / "conf" / "nginx.conf"
    conf_a.write_text("http {}\n", encoding="utf-8")
    conf_b.write_text("http {}\n", encoding="utf-8")

    ps_out = (
        f"  1001 1000 1000 webA nginx: master process /opt/shared/sbin/nginx -p {app_a}/ -c conf/nginx.conf\n"
        f"  1002 1001 1001 webB nginx: master process /opt/shared/sbin/nginx -p {app_b}/ -c conf/nginx.conf\n"
    )
    monkeypatch.setattr(mod, "run_cmd", lambda argv, timeout=20, env=None: (0, ps_out) if argv and argv[0] == "ps" else (0, ""))

    matched_b = mod.detect_master_process(str(conf_b), "/opt/shared/sbin/nginx")
    assert matched_b is not None and matched_b["pid"] == 1002 and matched_b["user"] == "webB"
    rt_prefix, _ = mod.resolve_nginx_prefix(str(conf_b), nbin="/opt/shared/sbin/nginx", master=matched_b)
    assert rt_prefix == str(app_b)
    assert mod._nginx_cmd("/opt/shared/sbin/nginx", ["-t", "-c", str(conf_b)], prefix=rt_prefix) == [
        "/opt/shared/sbin/nginx", "-p", str(app_b) + "/", "-t", "-c", str(conf_b),
    ]

    # Standard system layout (/etc/nginx/nginx.conf + /usr/sbin/nginx) must NOT inject -p
    std_prefix, _ = mod.resolve_nginx_prefix("/etc/nginx/nginx.conf", nbin="/usr/sbin/nginx", master=None)
    assert std_prefix == ""
    assert mod._nginx_cmd("/usr/sbin/nginx", ["-t", "-c", "/etc/nginx/nginx.conf"], prefix=std_prefix) == [
        "/usr/sbin/nginx", "-t", "-c", "/etc/nginx/nginx.conf",
    ]


def _extract_host_builtin_remote_py() -> str:
    src = WRAPPER_BIN.read_text(encoding="utf-8")
    ns: dict[str, Any] = {}
    start = src.index("_HOST_BUILTIN_REMOTE_PY = r'''")
    end = src.index("\n'''\n", start) + 5
    exec(src[start:end], ns)
    return str(ns["_HOST_BUILTIN_REMOTE_PY"])


def test_host_builtin_catalog_hosts_config_and_nfs_mount(tmp_path: Path) -> None:
    import stat as stat_mod

    # 1) Both catalog.yaml and catalog.json register the 3 new actions cleanly
    cat_yaml = WRAPPER_BIN.parent / "catalog.yaml"
    cat_json = tmp_path / "catalog.json"
    _generate_catalog(cat_json)
    for cat_p in (cat_yaml, cat_json):
        rc, res = _invoke({"action": "list_catalog"}, {"HOST_OPS_CATALOG_PATH": str(cat_p)})
        assert rc == 0 and res["ok"] is True
        by_id = {a["id"]: a for a in res["actions"]}
        assert {"hosts_inspect", "hosts_config", "nfs_mount"}.issubset(by_id)
        assert by_id["hosts_config"]["runner"] == "builtin"
        assert by_id["hosts_config"]["supports_preview_diff"] is True
        assert by_id["nfs_mount"]["runner"] == "builtin"
        assert by_id["nfs_mount"]["supports_preview_diff"] is True

    # 2) Test _HOST_BUILTIN_REMOTE_PY for hosts_inspect & hosts_config (dry_run, replace, append)
    remote_py = _extract_host_builtin_remote_py()
    hosts_file = tmp_path / "hosts"
    hosts_file.write_text("127.0.0.1 localhost\n10.1.1.1 api.internal\n", encoding="utf-8")
    fstab_file = tmp_path / "fstab"
    fstab_file.write_text("UUID=root / ext4 defaults 0 1\n", encoding="utf-8")
    mounts_file = tmp_path / "mounts"
    mounts_file.write_text("/dev/sda1 / ext4 rw 0 0\n", encoding="utf-8")

    fake_bin = tmp_path / "bin"
    fake_bin.mkdir()
    fake_mount = fake_bin / "mount"
    fake_mount.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    os.chmod(fake_mount, 0o755)

    env = {
        **os.environ,
        "PATH": f"{fake_bin}:{os.environ.get('PATH', '')}",
        "HOST_OPS_HOSTS_FILE": str(hosts_file),
        "HOST_OPS_FSTAB_FILE": str(fstab_file),
        "HOST_OPS_MOUNTS_FILE": str(mounts_file),
    }

    def _run_builtin(action: str, params: dict[str, Any], dry_run: bool = False) -> dict[str, Any]:
        proc = subprocess.run(
            [sys.executable, "-c", remote_py],
            input=json.dumps({"action": action, "params": params, "dry_run": dry_run}),
            capture_output=True, text=True, env=env, timeout=15,
        )
        assert proc.returncode == 0, proc.stderr
        return json.loads(proc.stdout.strip().splitlines()[-1])

    # hosts_inspect detects conflict
    insp = _run_builtin("hosts_inspect", {"hostname": "api.internal", "ip": "10.2.2.2"})
    assert insp["ok"] is True and insp["has_conflict"] is True and len(insp["matches"]) == 1

    # hosts_config dry_run returns unified diff without mutating file
    prev = _run_builtin("hosts_config", {"ip": "10.2.2.2", "hostname": "api.internal", "conflict_mode": "replace"}, dry_run=True)
    assert prev["ok"] is True and prev["changed"] is True
    assert "-10.1.1.1 api.internal" in prev["diff"] and "+10.2.2.2\tapi.internal" in prev["diff"]
    assert "10.1.1.1 api.internal" in hosts_file.read_text(encoding="utf-8")

    # hosts_config append keeps old line and adds new line
    app = _run_builtin("hosts_config", {"ip": "10.2.2.2", "hostname": "api.internal", "conflict_mode": "append"}, dry_run=False)
    assert app["ok"] is True and app["changed"] is True and app["backup_path"]
    txt = hosts_file.read_text(encoding="utf-8")
    assert "10.1.1.1 api.internal" in txt and "10.2.2.2\tapi.internal" in txt

    # hosts_config replace collapses duplicate hostname lines into single new mapping
    rep = _run_builtin("hosts_config", {"ip": "10.3.3.3", "hostname": "api.internal", "conflict_mode": "replace"}, dry_run=False)
    assert rep["ok"] is True
    txt2 = hosts_file.read_text(encoding="utf-8")
    assert txt2.count("api.internal") == 1 and "10.3.3.3\tapi.internal" in txt2

    # 3) Test nfs_mount safety, dry_run fstab diff, full apply (mkdir + mount + fstab + chmod 777), and conflict guard
    bad_mp = _run_builtin("nfs_mount", {"mount_point": "/etc/nfs_bad", "nfs_source": "10.9.9.9:/export/a"}, dry_run=True)
    assert bad_mp["ok"] is False

    mp = tmp_path / "nfs_data" / "share1"
    nfs_prev = _run_builtin("nfs_mount", {"mount_point": str(mp), "nfs_source": "10.9.9.9:/export/share1"}, dry_run=True)
    assert nfs_prev["ok"] is True and not mp.exists()
    assert f"+10.9.9.9:/export/share1\t{mp}\tnfs\tdefaults,_netdev\t0 0" in nfs_prev["diff"]

    nfs_ok = _run_builtin("nfs_mount", {"mount_point": str(mp), "nfs_source": "10.9.9.9:/export/share1"}, dry_run=False)
    assert nfs_ok["ok"] is True and mp.is_dir()
    assert stat_mod.S_IMODE(os.stat(mp).st_mode) == 0o777
    assert f"10.9.9.9:/export/share1\t{mp}\tnfs\tdefaults,_netdev\t0 0" in fstab_file.read_text(encoding="utf-8")

    # Refuse overwriting if mount point is already mounted from a different source
    mounts_file.write_text(f"/dev/sda1 / ext4 rw 0 0\n10.8.8.8:/other {mp} nfs rw 0 0\n", encoding="utf-8")
    nfs_conflict = _run_builtin("nfs_mount", {"mount_point": str(mp), "nfs_source": "10.9.9.9:/export/share1"}, dry_run=False)
    assert nfs_conflict["ok"] is False and "已挂载其他存储源" in nfs_conflict["summary"]


def test_useradd_app_builtin_mkdir_home_and_chmod_775(tmp_path: Path) -> None:
    import stat as stat_mod

    remote_py = _extract_host_builtin_remote_py()
    base_dir = tmp_path / "APS" / "usr"
    ua_log = tmp_path / "useradd_calls.jsonl"
    fake_bin = tmp_path / "bin"
    fake_bin.mkdir()
    fake_useradd = fake_bin / "useradd"
    fake_useradd.write_text(
        f"""#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
with open({str(ua_log)!r}, "a", encoding="utf-8") as fh:
    fh.write(json.dumps(args) + "\\n")
mode = os.environ.get("MOCK_UA_MODE", "create")
if mode == "exists_with_home":
    sys.exit(9)
if mode == "exists_no_home":
    sys.exit(9)
d_idx = args.index("-d") + 1
os.makedirs(args[d_idx], exist_ok=True)
os.chmod(args[d_idx], 0o700)
""",
        encoding="utf-8",
    )
    os.chmod(fake_useradd, 0o755)
    fake_id = fake_bin / "id"
    fake_id.write_text("#!/bin/sh\necho \"uid=1005($1) gid=1005($1)\"\n", encoding="utf-8")
    os.chmod(fake_id, 0o755)

    env = {
        **os.environ,
        "PATH": f"{fake_bin}:{os.environ.get('PATH', '')}",
        "HOST_OPS_USER_BASE_DIR": str(base_dir),
    }
    pwd_hash = "$6$saltsalt$0123456789abcdef0123456789abcdef"

    def _run_ua(params: dict[str, Any], *, dry_run: bool = False, ua_mode: str = "create") -> dict[str, Any]:
        proc = subprocess.run(
            [sys.executable, "-c", remote_py],
            input=json.dumps({
                "action": "useradd_app",
                "params": params,
                "env": {"HOST_OPS_USER_PASSWORD_HASH": pwd_hash},
                "dry_run": dry_run,
            }),
            capture_output=True, text=True, env={**env, "MOCK_UA_MODE": ua_mode}, timeout=15,
        )
        assert proc.returncode == 0, proc.stderr
        return json.loads(proc.stdout.strip().splitlines()[-1])

    # 1) dry_run does not create parent dir or invoke useradd
    prev = _run_ua({"username": "appdemo"}, dry_run=True)
    assert prev["ok"] is True and prev["dry_run"] is True
    assert not base_dir.exists() and not ua_log.exists()
    assert f"mkdir -p {base_dir}" in prev["commands"]
    assert f"chmod 775 {base_dir}/appdemo" in prev["commands"]
    assert pwd_hash not in json.dumps(prev)

    # 2) create ensures missing parent dir, passes -d <base>/appdemo, sets 0o775, and redacts hash
    created = _run_ua({"username": "appdemo"}, dry_run=False)
    assert created["ok"] is True and created["changed"] is True
    home_dir = base_dir / "appdemo"
    assert home_dir.is_dir()
    assert stat_mod.S_IMODE(os.stat(home_dir).st_mode) == 0o775
    assert pwd_hash not in json.dumps(created)
    call_args = json.loads(ua_log.read_text("utf-8").splitlines()[0])
    assert call_args == ["-m", "-d", str(home_dir), "-s", "/bin/bash", "-p", pwd_hash, "appdemo"]

    # 3) existing user (rc=9) with home dir preserves idempotency and ensures 0o775
    os.chmod(home_dir, 0o700)
    existed = _run_ua({"username": "appdemo"}, dry_run=False, ua_mode="exists_with_home")
    assert existed["ok"] is True and existed["changed"] is False
    assert stat_mod.S_IMODE(os.stat(home_dir).st_mode) == 0o775

    # 4) existing user (rc=9) without dir at expected path skips chmod instead of creating orphan dir
    other = _run_ua({"username": "otherapp"}, dry_run=False, ua_mode="exists_no_home")
    assert other["ok"] is True and other["changed"] is False
    assert not (base_dir / "otherapp").exists()
    assert "skipped" in other["sections"]["CHMOD"]
