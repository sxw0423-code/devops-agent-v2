"""One-shot in-container headless Chromium fetcher for the WPS release-plan workbook.

Flow (stateless, no long-lived cookies): launch a throwaway Chromium (temp user-data-dir, own process
group) -> open the fixed WPS link -> if redirected to the enterprise SSO password form, fill the
provided account via CDP `Input.insertText` (never embedded in JS / logs) -> export the sheet
-> capture the same-domain MinIO presigned URL -> stream-download with Cookie/Referer -> verify ZIP magic
and SHA256 -> kill the whole process group and delete the temp directory, whatever the outcome.

Captcha / SMS / MFA prompts are never bypassed: the run aborts with `captcha_detected`.
"""
from __future__ import annotations

import asyncio
import base64
from collections.abc import Mapping
from dataclasses import dataclass, field
import hashlib
import ipaddress
import json
import logging
import os
from pathlib import Path
import shutil
import signal
import ssl
import subprocess
import sys
import tempfile
import threading
import time
from typing import Any
import urllib.error
import urllib.request
from urllib.parse import unquote, urlsplit

from .cdp_client import CdpSession, find_browser_executable, pick_free_port, wait_for_cdp_ws

logger = logging.getLogger("wps_fetcher_service.fetcher")

DEFAULT_EXPORT_STEPS = "xy:96,20>xy:115,149"
DEFAULT_LOGIN_URL_KEYWORDS = ("/account/login",)
FALLBACK_EXPORT_SEQUENCES: list[list[str]] = [
    ["@top-left-menu", "下载"],
    ["@top-left-menu", "hover:下载", "xlsx"],
    ["@top-left-menu", "hover:导出", "本地表格"],
    ["文件", "下载"],
    ["下载"],
]
MAX_XLSX_BYTES = 30 * 1024 * 1024
ZIP_MAGIC = b"PK\x03\x04"


class WpsFetchError(RuntimeError):
    """Safe, credential-free fetch failure with a stable machine-readable code."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass
class WpsFetchConfig:
    doc_url: str
    sso_username: str = ""
    sso_password: str = field(default="", repr=False)
    export_steps: str = DEFAULT_EXPORT_STEPS
    ignore_https_errors: bool = False
    browser_path: str = ""
    login_url_keywords: tuple[str, ...] = DEFAULT_LOGIN_URL_KEYWORDS
    username_selector: str = ""
    password_selector: str = ""
    submit_selector: str = ""
    allowed_download_hosts: tuple[str, ...] = ()
    timeout_seconds: int = 180
    page_settle_seconds: float = 8.0
    work_dir: str = ""


@dataclass
class WpsFetchResult:
    content: bytes = field(repr=False)
    file_name: str
    sha256: str
    size: int
    logged_in: bool
    steps_log: list[str] = field(default_factory=list)


def redact_url(url: str) -> str:
    """Drop query/fragment (presigned tokens) and credentials from a URL for logs and errors."""
    try:
        p = urlsplit(str(url or ""))
        host = p.hostname or ""
        port = f":{p.port}" if p.port else ""
        return f"{p.scheme}://{host}{port}{p.path}" if p.scheme else str(url or "")[:120]
    except ValueError:
        return "<invalid-url>"


def is_sso_login_url(url: str, keywords: tuple[str, ...] = DEFAULT_LOGIN_URL_KEYWORDS) -> bool:
    """Judge by host + path only (ignore returnUrl query strings that may embed the login host)."""
    p = urlsplit(str(url or ""))
    hp = f"{(p.hostname or '').lower()}{(p.path or '').lower()}"
    return any(k and k.lower() in hp for k in keywords)


def host_allowed(url: str, allowed_hosts: tuple[str, ...]) -> bool:
    p = urlsplit(str(url or ""))
    if p.scheme not in ("http", "https"):
        return False
    host = (p.hostname or "").lower()
    for raw in allowed_hosts:
        h = str(raw or "").strip().lower().lstrip(".")
        if h and (host == h or host.endswith("." + h)):
            return True
    return False


def extract_presigned_download(events: list[dict[str, Any]]) -> tuple[str, str] | None:
    """Detect MinIO / attachment download URLs triggered inside CDP network events."""
    for ev in reversed(events):
        method = ev.get("method")
        p = ev.get("params", {})
        url, disp, ctype = "", "", ""
        if method == "Network.responseReceived":
            resp = p.get("response", {})
            url = str(resp.get("url", ""))
            ctype = str(resp.get("mimeType", "")).lower()
            disp = str((resp.get("headers") or {}).get("content-disposition", ""))
        elif method == "Network.requestWillBeSent":
            url = str(p.get("request", {}).get("url", ""))
        elif method == "Page.downloadWillBegin":
            url = str(p.get("url", ""))
            disp = f"attachment; filename={p.get('suggestedFilename', '')}"
        ul = url.lower()
        if not ul.startswith(("http://", "https://")):
            continue
        is_dl = (
            "/minio/wpsfile/" in ul
            or "response-content-disposition=attachment" in ul
            or "attachment" in disp.lower()
            or ("octet-stream" in ctype and ("download" in ul or "export" in ul))
        )
        if not is_dl:
            continue
        fname = "release_plan.xlsx"
        if "filename*=" in ul:
            raw_fn = unquote(url.split("filename*=", 1)[1].split("&", 1)[0])
            fname = raw_fn.split("''", 1)[-1] or fname
        elif "filename=" in disp.lower():
            fname = unquote(disp.split("filename=", 1)[1].strip('"; ')) or fname
        fname = "".join(c if c not in '<>:"/\\|?*\r\n' else "_" for c in fname)[:120]
        if not fname.lower().endswith((".xlsx", ".xls", ".et", ".csv")):
            fname += ".xlsx"
        return url, fname
    return None


def cookie_header_for_host(cookies: list[dict[str, Any]], host: str) -> str:
    pairs: list[str] = []
    hl = host.lower()
    for c in cookies:
        dom = str(c.get("domain", "")).lstrip(".").lower()
        name = str(c.get("name", ""))
        val = str(c.get("value", ""))
        if name and dom and (hl == dom or hl.endswith("." + dom)):
            pairs.append(f"{name}={val}")
    return "; ".join(pairs)


def validate_xlsx_bytes(content: bytes) -> str:
    if len(content) > MAX_XLSX_BYTES:
        raise WpsFetchError("file_too_large", f"导出文件超过 {MAX_XLSX_BYTES // 1024 // 1024} MB 上限")
    if not content.startswith(ZIP_MAGIC):
        raise WpsFetchError("invalid_file", "下载内容不是合法的 .xlsx（ZIP 魔数校验失败，可能被重定向到登录页）")
    return hashlib.sha256(content).hexdigest()


_FORBIDDEN_METADATA_HOSTS = {
    "169.254.169.254",
    "metadata.google.internal",
    "metadata.goog",
    "100.100.100.200",
}


def validate_outbound_url(raw_url: str, *, allow_http: bool = True) -> str:
    """Block cloud metadata, link-local, userinfo, and invalid schemes on outbound URLs."""
    url = (raw_url or "").strip()
    parsed = urlsplit(url)
    allowed_schemes = {"http", "https"} if allow_http else {"https"}
    if parsed.scheme not in allowed_schemes or not parsed.hostname:
        raise ValueError("URL 协议或主机名无效")
    if parsed.username is not None or parsed.password is not None:
        raise ValueError("URL 不允许内嵌用户名或密码，请使用独立凭据字段")
    host = parsed.hostname.rstrip(".").lower()
    if host in _FORBIDDEN_METADATA_HOSTS or host.endswith(".metadata.google.internal"):
        raise ValueError("禁止访问云元数据端点")
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        ip = None
    if ip is not None:
        ip = getattr(ip, "ipv4_mapped", None) or ip
        if ip.is_link_local or ip.is_multicast or ip.is_unspecified:
            raise ValueError("禁止访问 link-local / 保留地址")
    return url


def _get_url_and_title(cdp: CdpSession, fallback_url: str) -> tuple[str, str]:
    """Read current URL/title from Browser process so heavy renderer JS never blocks."""
    try:
        hist = cdp.send("Page.getNavigationHistory", timeout=5.0)
        idx = int(hist.get("currentIndex", -1))
        entries = hist.get("entries") or []
        if 0 <= idx < len(entries):
            e = entries[idx]
            return str(e.get("url") or fallback_url), str(e.get("title") or "")
    except Exception:  # noqa: BLE001
        pass
    return (
        str(cdp.eval_js("window.location.href", timeout=10.0) or fallback_url),
        str(cdp.eval_js("document.title", timeout=10.0) or ""),
    )


def _get_cookies(cdp: CdpSession) -> list[dict[str, Any]]:
    res = cdp.send("Network.getAllCookies")
    return list(res.get("cookies", []))


def _detect_captcha_or_mfa(cdp: CdpSession) -> str | None:
    """Detect visible captcha/SMS/MFA/QR challenges; never attempt to bypass them."""
    js = """(() => {
      const isVis = (el) => {
        if (!el) return false;
        const st = window.getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 4 && r.height > 4;
      };
      const kw = /(captcha|vcode|verifycode|checkcode|geetest|recaptcha|turnstile|hcaptcha|验证码|短信验证|二次验证|动态口令|扫码登录)/i;
      for (const el of Array.from(document.querySelectorAll('img, canvas, iframe, input, div[class], span[class]'))) {
        if (!isVis(el)) continue;
        const bag = [
          el.id || '', el.className || '', el.getAttribute('name') || '',
          el.getAttribute('placeholder') || '', el.getAttribute('alt') || '',
          el.getAttribute('src') || ''
        ].join(' ');
        if (kw.test(bag)) return bag.trim().slice(0, 80);
      }
      const txt = (document.body && document.body.innerText || '').slice(0, 2000);
      if (/(短信验证码|动态口令|图形验证码|请完成安全验证|滑动验证)/.test(txt)) return 'text_challenge';
      return null;
    })()"""
    try:
        hit = cdp.eval_js(js, timeout=8.0)
        return str(hit) if hit else None
    except Exception:  # noqa: BLE001
        return None


def _focus_and_type(cdp: CdpSession, selectors: list[str], text: str) -> bool:
    """Focus input via JS and inject text via CDP Input.insertText (secret never enters JS source)."""
    js = f"""(() => {{
      const sels = {json.dumps(selectors)};
      for (const s of sels) {{
        if (!s) continue;
        for (const el of Array.from(document.querySelectorAll(s))) {{
          const st = window.getComputedStyle(el);
          const r = el.getBoundingClientRect();
          if (st.display === 'none' || st.visibility === 'hidden' || r.width === 0 || r.height === 0 || el.disabled) continue;
          el.focus();
          el.value = '';
          el.dispatchEvent(new Event('input', {{ bubbles: true }}));
          return true;
        }}
      }}
      return false;
    }})()"""
    if not cdp.eval_js(js, timeout=8.0):
        return False
    cdp.send("Input.insertText", {"text": text})
    return True


def _has_visible_password_input(cdp: CdpSession) -> bool:
    try:
        return bool(
            cdp.eval_js(
                "Array.from(document.querySelectorAll('input[type=\"password\"]')).some(el => {const r=el.getBoundingClientRect(); return r.width>0 && r.height>0 && !el.disabled;})",
                timeout=6.0,
            )
        )
    except Exception:  # noqa: BLE001
        return False


def _perform_sso_login(cdp: CdpSession, cfg: WpsFetchConfig, steps_log: list[str]) -> None:
    captcha = _detect_captcha_or_mfa(cdp)
    if captcha:
        raise WpsFetchError("captcha_detected", "检测到企业登录页存在验证码或二次验证，已中止自动登录，请改用手工上传")
    if not cfg.sso_username or not cfg.sso_password:
        raise WpsFetchError("sso_credentials_missing", "尚未配置企业 SSO 登录账号或密码，请在设置页配置后重试")

    user_sels = [cfg.username_selector] if cfg.username_selector else [
        'input[name*="user" i]', 'input[id*="user" i]', 'input[name*="account" i]',
        'input[id*="account" i]', 'input[name*="login" i]', 'input[type="text"]', 'input[type="email"]',
    ]
    pwd_sels = [cfg.password_selector] if cfg.password_selector else ['input[type="password"]']

    if not _focus_and_type(cdp, user_sels, cfg.sso_username):
        raise WpsFetchError("sso_form_not_found", "未能定位 SSO 登录用户名输入框")
    if not _focus_and_type(cdp, pwd_sels, cfg.sso_password):
        raise WpsFetchError("sso_form_not_found", "未能定位 SSO 登录密码输入框")
    steps_log.append("filled_sso_credentials")

    submit_js = f"""(() => {{
      const custom = {json.dumps(cfg.submit_selector)};
      if (custom) {{
        const btn = document.querySelector(custom);
        if (btn) {{ btn.click(); return 'custom'; }}
      }}
      const btn = document.querySelector('button[type="submit"], input[type="submit"]');
      if (btn) {{ btn.click(); return 'submit'; }}
      for (const b of Array.from(document.querySelectorAll('button, input[type="button"], a[role="button"]'))) {{
        const t = (b.innerText || b.value || '').trim().toLowerCase();
        if (t && (t.includes('登录') || t.includes('login') || t.includes('sign in'))) {{
          b.click();
          return 'text_btn';
        }}
      }}
      return '';
    }})()"""
    clicked = cdp.eval_js(submit_js, timeout=8.0)
    if not clicked:
        cdp.send("Input.dispatchKeyEvent", {"type": "keyDown", "key": "Enter", "windowsVirtualKeyCode": 13})
        cdp.send("Input.dispatchKeyEvent", {"type": "keyUp", "key": "Enter", "windowsVirtualKeyCode": 13})
    steps_log.append(f"submitted_sso:{clicked or 'enter'}")

    deadline = time.time() + 25.0
    while time.time() < deadline:
        cdp.drain_events(0.5)
        cur_url, _ = _get_url_and_title(cdp, "")
        if cur_url and not is_sso_login_url(cur_url, cfg.login_url_keywords) and not _has_visible_password_input(cdp):
            steps_log.append(f"sso_redirected:{redact_url(cur_url)}")
            return
        if _detect_captcha_or_mfa(cdp):
            raise WpsFetchError("captcha_detected", "SSO 登录后触发验证码或二次验证，已中止自动拉取")
    raise WpsFetchError("sso_login_failed", "SSO 登录超时或账号密码被拒绝，请核对凭据或改用手工上传")


def _cdp_mouse(cdp: CdpSession, x: float, y: float, *, hover_only: bool = False) -> None:
    cdp.send("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": x, "y": y})
    if hover_only:
        return
    cdp.send("Input.dispatchMouseEvent", {"type": "mousePressed", "x": x, "y": y, "button": "left", "clickCount": 1})
    cdp.send("Input.dispatchMouseEvent", {"type": "mouseReleased", "x": x, "y": y, "button": "left", "clickCount": 1})


def _find_element_center(cdp: CdpSession, step: str) -> tuple[float, float] | None:
    if step.startswith("xy:"):
        xs, ys = step[3:].split(",", 1)
        return float(xs.strip()), float(ys.strip())
    if step == "@top-left-menu":
        js = """(() => {
          const visit = (doc, ox, oy) => {
            const cands = [];
            for (const el of Array.from(doc.querySelectorAll('button, [role="button"], a, svg, i, span, div'))) {
              const r = el.getBoundingClientRect();
              if (r.width < 12 || r.height < 12 || r.width > 56 || r.height > 56) continue;
              const x = ox + r.left + r.width / 2, y = oy + r.top + r.height / 2;
              if (x < 6 || x > 110 || y < 6 || y > 72) continue;
              const cls = String(el.className || '').toLowerCase();
              const bonus = (cls.includes('menu') || cls.includes('more') || cls.includes('file') || el.tagName === 'BUTTON') ? -200 : 0;
              cands.push({ x, y, score: bonus + x * 2 + y + el.children.length * 10 });
            }
            cands.sort((a, b) => a.score - b.score);
            if (cands.length) return [cands[0].x, cands[0].y];
            for (const f of Array.from(doc.querySelectorAll('iframe'))) {
              try { const fr = f.getBoundingClientRect(); const hit = f.contentDocument && visit(f.contentDocument, ox + fr.left, oy + fr.top); if (hit) return hit; } catch (e) {}
            }
            return null;
          };
          return visit(document, 0, 0);
        })()"""
    elif step.startswith("css:"):
        sel = step[4:].strip()
        js = f"""(() => {{
          const visit = (doc, ox, oy) => {{
            const el = doc.querySelector({json.dumps(sel)});
            if (el) {{ const r = el.getBoundingClientRect(); if (r.width > 0 && r.height > 0) return [ox + r.left + r.width / 2, oy + r.top + r.height / 2]; }}
            for (const f of Array.from(doc.querySelectorAll('iframe'))) {{
              try {{ const fr = f.getBoundingClientRect(); const hit = f.contentDocument && visit(f.contentDocument, ox + fr.left, oy + fr.top); if (hit) return hit; }} catch (e) {{}}
            }}
            return null;
          }};
          return visit(document, 0, 0);
        }})()"""
    else:
        aliases = {"@download": "下载", "@export": "导出", "@saveas": "另存为", "@xlsx": "xlsx"}
        resolved = aliases.get(step.lower(), step)
        js = f"""(() => {{
          const target = {json.dumps(resolved)}.toLowerCase();
          const visit = (root, ox, oy) => {{
            let best = null, bestScore = 1e9;
            for (const el of Array.from(root.querySelectorAll('*'))) {{
              if (el.shadowRoot) {{ const hit = visit(el.shadowRoot, ox, oy); if (hit) return hit; }}
              const r = el.getBoundingClientRect();
              if (r.width === 0 || r.height === 0) continue;
              const texts = [(el.innerText || '').trim(), (el.getAttribute && el.getAttribute('title') || '').trim(), (el.getAttribute && el.getAttribute('aria-label') || '').trim()].filter(Boolean);
              for (const raw of texts) {{
                if (raw.length > 48) continue;
                const t = raw.toLowerCase();
                if (t === target || t.includes(target)) {{
                  const score = (t === target ? 0 : 100000) + r.width * r.height + el.children.length * 500;
                  if (score <= bestScore) {{ bestScore = score; best = [ox + r.left + r.width / 2, oy + r.top + r.height / 2]; }}
                }}
              }}
            }}
            if (best) return best;
            for (const f of Array.from(root.querySelectorAll('iframe'))) {{
              try {{ const fr = f.getBoundingClientRect(); const hit = f.contentDocument && visit(f.contentDocument, ox + fr.left, oy + fr.top); if (hit) return hit; }} catch (e) {{}}
            }}
            return null;
          }};
          return visit(document, 0, 0);
        }})()"""
    pt = cdp.eval_js(js)
    return (float(pt[0]), float(pt[1])) if isinstance(pt, list) and len(pt) == 2 else None


def _click_step(cdp: CdpSession, step: str) -> bool:
    hover_only = step.startswith("hover:")
    raw = step[6:].strip() if hover_only else step
    pt = _find_element_center(cdp, raw)
    if not pt:
        return False
    _cdp_mouse(cdp, pt[0], pt[1], hover_only=hover_only)
    return True


def _fetch_direct_api_js_bytes(cdp: CdpSession, api_url: str) -> bytes:
    js = f"""(async () => {{
      const toB64 = async (resp) => {{
        const buf = new Uint8Array(await resp.arrayBuffer());
        let s = '';
        for (let i = 0; i < buf.length; i += 8192) s += String.fromCharCode(...buf.subarray(i, i + 8192));
        return btoa(s);
      }};
      let r = await fetch({json.dumps(api_url)}, {{ credentials: 'include' }});
      if (!r.ok) return {{ error: 'HTTP ' + r.status }};
      return {{ b64: await toB64(r) }};
    }})()"""
    res = cdp.eval_js(js, await_promise=True, timeout=60.0)
    if not isinstance(res, dict) or res.get("error") or not res.get("b64"):
        raise WpsFetchError("download_failed", f"浏览器内拉取导出文件失败: {res}")
    return base64.b64decode(res["b64"])


def _download_presigned_bytes(
    cdp: CdpSession,
    url: str,
    *,
    referer: str,
    ignore_https_errors: bool,
    allowed_hosts: tuple[str, ...],
) -> bytes:
    if not host_allowed(url, allowed_hosts):
        raise WpsFetchError("disallowed_download_host", f"拒绝从非同源/未授权主机下载文件: {redact_url(url)}")
    ctx = ssl._create_unverified_context() if ignore_https_errors else None
    host = (urlsplit(url).hostname or "").lower()
    headers = {"User-Agent": "Mozilla/5.0"}
    if referer:
        headers["Referer"] = referer
    cookie_hdr = cookie_header_for_host(_get_cookies(cdp), host)
    if cookie_hdr:
        headers["Cookie"] = cookie_hdr
    req = urllib.request.Request(url, headers=headers)
    handlers: list[Any] = [urllib.request.HTTPSHandler(context=ctx)]
    if host in ("127.0.0.1", "localhost"):
        handlers.append(urllib.request.ProxyHandler({}))
    opener = urllib.request.build_opener(*handlers)
    try:
        chunks: list[bytes] = []
        total = 0
        with opener.open(req, timeout=60) as resp:
            while True:
                chunk = resp.read(65536)
                if not chunk:
                    break
                total += len(chunk)
                if total > MAX_XLSX_BYTES:
                    raise WpsFetchError("file_too_large", "导出文件超过大小上限")
                chunks.append(chunk)
        return b"".join(chunks)
    except urllib.error.HTTPError as exc:
        if exc.code in (401, 403):
            return _fetch_direct_api_js_bytes(cdp, url)
        raise WpsFetchError("download_failed", f"下载导出文件 HTTP {exc.code}: {redact_url(url)}") from exc


def _wait_disk_download(downloads_dir: Path, before: set[str], timeout_sec: float) -> tuple[bytes, str] | None:
    deadline = time.time() + timeout_sec
    while time.time() < deadline:
        for p in sorted(downloads_dir.iterdir()):
            if p.name in before or p.name.endswith((".crdownload", ".tmp", ".part")) or not p.is_file():
                continue
            if p.stat().st_size > 0:
                time.sleep(0.15)
                return p.read_bytes(), p.name
        time.sleep(0.2)
    return None


def _kill_process_tree(proc: subprocess.Popen[bytes] | None) -> None:
    if proc is None:
        return
    try:
        proc.wait(timeout=2.0)
        return
    except Exception:  # noqa: BLE001
        pass
    if os.name == "posix":
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        except Exception:  # noqa: BLE001
            try:
                proc.kill()
            except Exception:  # noqa: BLE001
                pass
    else:
        try:
            proc.kill()
        except Exception:  # noqa: BLE001
            pass


def _build_browser_env(tmp_root: Path, base_env: Mapping[str, str] | None = None) -> dict[str, str]:
    env = dict(os.environ if base_env is None else base_env)
    env.pop("WPS_FETCHER_TOKEN", None)
    env.update({
        "HOME": str(tmp_root),
        "XDG_CONFIG_HOME": str(tmp_root / ".config"),
        "XDG_CACHE_HOME": str(tmp_root / ".cache"),
    })
    return env


def fetch_wps_workbook(
    cfg: WpsFetchConfig,
    *,
    cancel_event: threading.Event | None = None,
    proc_holder: list[subprocess.Popen[bytes] | None] | None = None,
) -> WpsFetchResult:
    """Launch stateless headless Chromium, perform optional SSO login, export .xlsx, and wipe session."""
    try:
        validate_outbound_url(cfg.doc_url, allow_http=True)
    except ValueError as exc:
        raise WpsFetchError("invalid_url", f"WPS 文档链接不合法: {exc}") from exc

    exe = find_browser_executable(cfg.browser_path)
    tmp_root = Path(tempfile.mkdtemp(prefix="release_wps_", dir=cfg.work_dir or None))
    profile_dir = tmp_root / "profile"
    downloads_dir = tmp_root / "downloads"
    profile_dir.mkdir(parents=True, exist_ok=True)
    downloads_dir.mkdir(parents=True, exist_ok=True)

    proc: subprocess.Popen[bytes] | None = None
    cdp: CdpSession | None = None
    steps_log: list[str] = []
    logged_in = False
    try:
        port = pick_free_port()
        cmd = [
            exe, f"--remote-debugging-port={port}", f"--user-data-dir={profile_dir}",
            "--headless=new", "--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu",
            "--disable-extensions", "--disable-background-networking", "--no-first-run",
            "--no-default-browser-check", "--window-size=1440,900",
        ]
        if sys.platform == "darwin":
            # Keep this temporary profile independent of the macOS login keychain.
            cmd.extend(["--use-mock-keychain", "--password-store=basic"])
        if cfg.ignore_https_errors:
            cmd.append("--ignore-certificate-errors")
        cmd.append("about:blank")
        child_env = _build_browser_env(tmp_root)
        proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=child_env, start_new_session=True)
        if proc_holder is not None:
            proc_holder[0] = proc
        if cancel_event is not None and cancel_event.is_set():
            raise WpsFetchError("fetch_cancelled", "无头拉取任务已超时取消")
        cdp = CdpSession(wait_for_cdp_ws(port, timeout_sec=20.0))
        cdp.send("Page.enable")
        cdp.send("Network.enable", {"maxTotalBufferSize": 2 * 1024 * 1024, "maxResourceBufferSize": 512 * 1024})
        try:
            cdp.send("Browser.setDownloadBehavior", {"behavior": "allow", "downloadPath": str(downloads_dir)})
        except Exception:  # noqa: BLE001
            cdp.send("Page.setDownloadBehavior", {"behavior": "allow", "downloadPath": str(downloads_dir)})

        cdp.drain_events(0.1)
        cdp.send("Page.navigate", {"url": cfg.doc_url})
        cdp.drain_events(min(max(cfg.page_settle_seconds, 1.0), 15.0))
        cur_url, _ = _get_url_and_title(cdp, cfg.doc_url)
        steps_log.append(f"landed:{redact_url(cur_url)}")

        if is_sso_login_url(cur_url, cfg.login_url_keywords) or _has_visible_password_input(cdp):
            _perform_sso_login(cdp, cfg, steps_log)
            logged_in = True
            cdp.drain_events(min(max(cfg.page_settle_seconds, 1.0), 10.0))
            after_url, _ = _get_url_and_title(cdp, cur_url)
            doc_host = (urlsplit(cfg.doc_url).hostname or "").lower()
            if (urlsplit(after_url).hostname or "").lower() != doc_host:
                cdp.send("Page.navigate", {"url": cfg.doc_url})
                cdp.drain_events(min(max(cfg.page_settle_seconds, 1.0), 10.0))
                after_url, _ = _get_url_and_title(cdp, cfg.doc_url)
            cur_url = after_url
        elif _detect_captcha_or_mfa(cdp):
            raise WpsFetchError("captcha_detected", "检测到验证码或安全验证页面，已中止自动拉取")

        allowed_hosts = tuple(
            h for h in {urlsplit(cfg.doc_url).hostname or "", urlsplit(cur_url).hostname or "", *cfg.allowed_download_hosts} if h
        )
        custom = [s.strip() for s in (cfg.export_steps or "").split(">") if s.strip()]
        sequences = [custom, *FALLBACK_EXPORT_SEQUENCES] if custom else list(FALLBACK_EXPORT_SEQUENCES)

        dl_bytes: bytes | None = None
        dl_name = "release_plan.xlsx"
        for idx, seq in enumerate(sequences):
            if cancel_event is not None and cancel_event.is_set():
                raise WpsFetchError("fetch_cancelled", "无头拉取任务已超时取消")
            if idx > 0:
                cdp.send("Input.dispatchKeyEvent", {"type": "keyDown", "key": "Escape", "windowsVirtualKeyCode": 27})
                cdp.send("Input.dispatchKeyEvent", {"type": "keyUp", "key": "Escape", "windowsVirtualKeyCode": 27})
                time.sleep(0.2)
            before = {p.name for p in downloads_dir.iterdir()}
            cdp.drain_events(0.1)
            collected: list[dict[str, Any]] = []
            ok = True
            for step in seq:
                if not _click_step(cdp, step):
                    ok = False
                    break
                steps_log.append(f"click:{step}")
                collected.extend(cdp.drain_events(0.8))
                presigned = extract_presigned_download(collected)
                if presigned:
                    dl_url, dl_name = presigned
                    dl_bytes = _download_presigned_bytes(
                        cdp, dl_url, referer=cur_url, ignore_https_errors=cfg.ignore_https_errors, allowed_hosts=allowed_hosts
                    )
                    break
            if dl_bytes is not None:
                break
            if not ok:
                continue
            deadline = time.time() + 10.0
            while time.time() < deadline:
                if cancel_event is not None and cancel_event.is_set():
                    raise WpsFetchError("fetch_cancelled", "无头拉取任务已超时取消")
                collected.extend(cdp.drain_events(0.4))
                disk_hit = _wait_disk_download(downloads_dir, before, timeout_sec=0.25)
                if disk_hit:
                    dl_bytes, dl_name = disk_hit
                    break
                presigned = extract_presigned_download(collected)
                if presigned:
                    dl_url, dl_name = presigned
                    dl_bytes = _download_presigned_bytes(
                        cdp, dl_url, referer=cur_url, ignore_https_errors=cfg.ignore_https_errors, allowed_hosts=allowed_hosts
                    )
                    break
            if dl_bytes is not None:
                break

        if dl_bytes is None:
            raise WpsFetchError("export_failed", "未能触发 WPS 表格导出下载，请检查导出点击步骤或使用手工上传")
        sha256 = validate_xlsx_bytes(dl_bytes)
        return WpsFetchResult(
            content=dl_bytes, file_name=dl_name, sha256=sha256, size=len(dl_bytes), logged_in=logged_in, steps_log=steps_log
        )
    except WpsFetchError:
        raise
    except Exception as exc:  # noqa: BLE001
        msg = str(exc)
        if cfg.sso_password:
            msg = msg.replace(cfg.sso_password, "***")
        raise WpsFetchError("fetch_error", f"无头拉取异常（{type(exc).__name__}）: {msg[:200]}") from exc
    finally:
        if cdp is not None:
            try:
                cdp.send("Browser.close", timeout=2.0)
            except Exception:  # noqa: BLE001
                pass
            cdp.close()
        _kill_process_tree(proc)
        shutil.rmtree(tmp_root, ignore_errors=True)


_FETCH_LOCK = asyncio.Lock()


async def fetch_wps_workbook_async(cfg: WpsFetchConfig) -> WpsFetchResult:
    """Serialize in-container headless Chromium runs to bound memory and CPU usage."""
    async with _FETCH_LOCK:
        cancel_ev = threading.Event()
        proc_holder: list[subprocess.Popen[bytes] | None] = [None]
        task = asyncio.create_task(
            asyncio.to_thread(fetch_wps_workbook, cfg, cancel_event=cancel_ev, proc_holder=proc_holder)
        )
        try:
            return await asyncio.wait_for(asyncio.shield(task), timeout=max(30, cfg.timeout_seconds))
        except (asyncio.TimeoutError, asyncio.CancelledError):
            cancel_ev.set()
            _kill_process_tree(proc_holder[0])
            await asyncio.gather(task, return_exceptions=True)
            raise
