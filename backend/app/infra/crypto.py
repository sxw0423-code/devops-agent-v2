"""SecretBox credential encryption, password hashing, SM3/Base64 helpers, and redaction."""
from __future__ import annotations

import base64
import hashlib
import hmac
import re
import secrets
from pathlib import Path
from typing import Any

from cryptography.fernet import Fernet, InvalidToken

_SECRET_KEY_PATTERN = re.compile(
    r"(password|passwd|secret|token|api[_-]?key|private[_-]?key|authorization|cookie|credential)",
    re.IGNORECASE,
)


class SecretBox:
    """Symmetric authenticated encryption for credentials stored in DB."""

    def __init__(self, master_secret: str | bytes) -> None:
        raw = master_secret.encode("utf-8") if isinstance(master_secret, str) else master_secret
        derived = base64.urlsafe_b64encode(hashlib.sha256(raw).digest())
        self._fernet = Fernet(derived)
        self._hmac_key = hashlib.sha256(b"hmac:" + raw).digest()

    def sign(self, payload: bytes) -> str:
        return hmac.new(self._hmac_key, payload, hashlib.sha256).hexdigest()

    def verify(self, payload: bytes, sig: str) -> bool:
        expected = self.sign(payload)
        return bool(sig) and hmac.compare_digest(expected, sig)

    @classmethod
    def from_settings(cls, secret_key: str, data_dir: Path) -> "SecretBox":
        if secret_key.strip():
            return cls(secret_key.strip())
        key_file = data_dir / ".dev_secret_key"
        if key_file.exists():
            return cls(key_file.read_text(encoding="utf-8").strip())
        generated = secrets.token_urlsafe(32)
        key_file.parent.mkdir(parents=True, exist_ok=True)
        key_file.write_text(generated, encoding="utf-8")
        try:
            key_file.chmod(0o600)
        except OSError:
            pass
        return cls(generated)

    def encrypt(self, plaintext: str) -> str:
        if not plaintext:
            return ""
        return "enc:v1:" + self._fernet.encrypt(plaintext.encode("utf-8")).decode("ascii")

    def decrypt(self, ciphertext: str | None) -> str:
        if not ciphertext:
            return ""
        if not ciphertext.startswith("enc:v1:"):
            return ciphertext
        try:
            return self._fernet.decrypt(ciphertext.removeprefix("enc:v1:").encode("ascii")).decode("utf-8")
        except InvalidToken as exc:
            raise ValueError("Unable to decrypt stored secret with current APP_SECRET_KEY") from exc


def hash_password(password: str) -> str:
    salt = secrets.token_hex(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("ascii"), 200_000)
    return f"pbkdf2_sha256$200000${salt}${dk.hex()}"


def verify_password(password: str, encoded: str) -> bool:
    try:
        scheme, iterations, salt, expected = encoded.split("$", 3)
        if scheme != "pbkdf2_sha256":
            return False
        dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("ascii"), int(iterations))
        return hmac.compare_digest(dk.hex(), expected)
    except Exception:
        return False


PHONE_RE = re.compile(r"(?<!\d)(1[3-9]\d{9})(?!\d)")
# A UUID's final 12 hex digits can contain an otherwise valid mobile number.
_UUID_OR_PHONE = re.compile(
    r"(?i)[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|" + PHONE_RE.pattern
)
ID_CARD_RE = re.compile(
    r"(?<!\d)([1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx])(?!\d)"
)
_PRIVATE_KEY = re.compile(
    r"-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----.*?(?:-----END \1-----|\Z)", re.DOTALL
)
_BEARER = re.compile(
    r"""(?i)(authorization["']?\s*:\s*["']?bearer\s+)[a-z0-9._~+/-]+=*"""
)
_JWT = re.compile(r"eyJ[\w-]*\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]*", re.ASCII)
_SECRET_VALUE = re.compile(
    r"""(?i)((?<![a-z0-9])(?:password|passwd|secret|token|api[_-]?key)["']?\s*[:=：]\s*)"""
    r"""(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;，；。&"'<>}]+)"""
)
_ORDER_VALUE = re.compile(
    r"""(?i)((?<![a-z0-9])(?:(?:mer(?:chant)?[_-]?)?(?:order|trade|trans(?:action)?)[_-]?(?:no|id|number)"""
    r"""|订单号|交易号|流水号)["']?\s*[:=：]\s*["']?)[a-z0-9_-]+"""
)
_SENSITIVE_PATH = re.compile(
    r"(?<![\w.-])(?:[~\w./-]*/)?(?:etc/shadow|\.ssh/[\w./-]*|id_rsa(?:\.pub)?|runner\.env)(?![\w-])",
    re.ASCII,
)


def redact_text_pii_and_secrets(text: str) -> tuple[str, bool]:
    """Scrub free text before truncation, Markdown splitting or persistence."""
    out = _PRIVATE_KEY.sub("[REDACTED_PRIVATE_KEY]", text)
    out = _BEARER.sub(r"\1[REDACTED]", out)
    out = _SECRET_VALUE.sub(r"\1[REDACTED]", out)
    out = _JWT.sub("[REDACTED]", out)
    out = _ORDER_VALUE.sub(r"\1[REDACTED]", out)
    out = _SENSITIVE_PATH.sub("[REDACTED_PATH]", out)
    out = _UUID_OR_PHONE.sub(
        lambda m: f"{m[1][:3]}****{m[1][-4:]}" if m[1] else m[0], out
    )
    out = ID_CARD_RE.sub(lambda m: f"{m[1][:6]}********{m[1][-4:]}", out)
    out = re.sub(r"(?<!\d)\d{16,}(?!\d)", "[REDACTED]", out)
    return out, out != text


def redact_text(text: str) -> str:
    return redact_text_pii_and_secrets(text)[0]


def redact_sensitive(obj: Any) -> Any:
    """Recursively redact sensitive keys before logging, SSE streaming, or audit storage."""
    if isinstance(obj, dict):
        return {
            k: "[REDACTED]" if _SECRET_KEY_PATTERN.search(str(k)) else redact_sensitive(v)
            for k, v in obj.items()
        }
    if isinstance(obj, list):
        return [redact_sensitive(item) for item in obj]
    if isinstance(obj, str) and "BEGIN " in obj and "PRIVATE KEY" in obj:
        return "[REDACTED_PRIVATE_KEY]"
    return obj


def _rotl(x: int, n: int) -> int:
    n &= 31
    return ((x << n) | (x >> (32 - n))) & 0xFFFFFFFF


def sm3_hex(text: str | bytes) -> str:
    """Compute GB/T 32905 SM3 digest (uses OpenSSL if available, pure-Python fallback otherwise)."""
    data = text.encode("utf-8") if isinstance(text, str) else text
    if "sm3" in hashlib.algorithms_available:
        return hashlib.new("sm3", data).hexdigest()
    iv = [
        0x7380166F, 0x4914B2B9, 0x172442D7, 0xDA8A0600,
        0xA96F30BC, 0x163138AA, 0xE38DEE4D, 0xB0FB0E4E,
    ]
    bit_len = len(data) * 8
    padded = bytearray(data) + b"\x80"
    while (len(padded) % 64) != 56:
        padded.append(0)
    padded.extend(bit_len.to_bytes(8, "big"))

    v = list(iv)
    for offset in range(0, len(padded), 64):
        block = padded[offset : offset + 64]
        w = [int.from_bytes(block[i * 4 : i * 4 + 4], "big") for i in range(16)]
        for j in range(16, 68):
            x = w[j - 16] ^ w[j - 9] ^ _rotl(w[j - 3], 15)
            p1 = x ^ _rotl(x, 15) ^ _rotl(x, 23)
            w.append((p1 ^ _rotl(w[j - 13], 7) ^ w[j - 6]) & 0xFFFFFFFF)
        w1 = [(w[j] ^ w[j + 4]) & 0xFFFFFFFF for j in range(64)]
        a, b, c, d, e, f, g, h = v
        for j in range(64):
            tj = 0x79CC4519 if j < 16 else 0x7A879D8A
            ss1 = _rotl((_rotl(a, 12) + e + _rotl(tj, j)) & 0xFFFFFFFF, 7)
            ss2 = ss1 ^ _rotl(a, 12)
            ff = (a ^ b ^ c) if j < 16 else ((a & b) | (a & c) | (b & c))
            gg = (e ^ f ^ g) if j < 16 else ((e & f) | ((~e & 0xFFFFFFFF) & g))
            tt1 = (ff + d + ss2 + w1[j]) & 0xFFFFFFFF
            tt2 = (gg + h + ss1 + w[j]) & 0xFFFFFFFF
            d = c
            c = _rotl(b, 9)
            b = a
            a = tt1
            h = g
            g = _rotl(f, 19)
            f = e
            e = tt2 ^ _rotl(tt2, 9) ^ _rotl(tt2, 17)
        v = [(v[i] ^ cur) & 0xFFFFFFFF for i, cur in enumerate((a, b, c, d, e, f, g, h))]
    return "".join(f"{word:08x}" for word in v)


def crypto_transform(value: str, op: str) -> str:
    """Deterministic safe transforms shared by ES Ops Agent & DAG expression pipeline."""
    op_norm = op.strip().lower()
    if op_norm == "sm3":
        return sm3_hex(value)
    if op_norm == "md5":
        return hashlib.md5(value.encode("utf-8")).hexdigest()
    if op_norm == "sha256":
        return hashlib.sha256(value.encode("utf-8")).hexdigest()
    if op_norm == "base64_encode":
        return base64.b64encode(value.encode("utf-8")).decode("ascii")
    if op_norm == "base64_decode":
        padded = value.strip() + "=" * (-len(value.strip()) % 4)
        return base64.b64decode(padded.encode("ascii")).decode("utf-8", errors="replace")
    raise ValueError(f"Unsupported crypto transform: {op}")
