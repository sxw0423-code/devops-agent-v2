"""Generate the JSON fallback with the same parser as the offline wrapper."""
import json
from pathlib import Path
import runpy

if __name__ == "__main__":
    root = Path(__file__).resolve().parent
    load_catalog = runpy.run_path(str(root / "devops-host-ops"))["_load_catalog"]
    print(json.dumps(load_catalog(root / "catalog.yaml"), ensure_ascii=False, indent=2))
