from pathlib import Path

try:
    SERVICE_VERSION = (Path(__file__).resolve().parent.parent / "VERSION").read_text(encoding="utf-8").strip() or "1.0.0-amd64"
except OSError:
    SERVICE_VERSION = "1.0.0-amd64"

__all__ = ["SERVICE_VERSION"]
