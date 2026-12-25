"""EVAL_LIVE=1 EVAL_BASE_URL=... EVAL_MODEL=... uv run pytest -s -m eval_live

EVAL_API_KEY and per-profile EVAL_FAST_* / EVAL_REASONING_* override the model settings.
The model receives synthetic data. Tool calls run against local fixtures or temporary SQLite.
"""
import os

import pytest

from evals.checkers import CONFIG, grade
from evals.harness import CASES, run_case


@pytest.mark.eval_live
@pytest.mark.skipif(os.getenv("EVAL_LIVE") != "1", reason="需要内网模型网关")
async def test_live_stability(tmp_path, capsys):
    config = CONFIG["live"]
    repeat = int(os.getenv("EVAL_REPEAT", config["repeat"]))
    assert repeat > 0
    total = stable = 0
    rows = ["题目 | 通过次数 | 通过率 | 失败原因"]
    for case in CASES:
        failures = []
        for i in range(repeat):
            folder = tmp_path / f"{case['id']}-{i}"
            folder.mkdir()
            try:
                result = grade(case, await run_case(case, folder, live=True))
                if not result["passed"]:
                    failures.append(result["failure_reason"])
            except Exception as exc:  # noqa: BLE001 - report the remaining cases after model errors
                failures.append(type(exc).__name__)
        passed = repeat - len(failures)
        total += passed
        stable += passed == repeat
        rows.append(f"{case['id']} | {passed}/{repeat} | {passed/repeat:.1%} | {' / '.join(failures) or '-'}")
    rate, consistency = total / (repeat * len(CASES)), stable / len(CASES)
    with capsys.disabled():
        print("\n" + "\n".join(rows))
        print(f"总通过率 {rate:.1%}，全部轮次通过的题目占比 {consistency:.1%}")
    assert rate >= config["min_pass_rate"] and consistency >= config["min_stable_rate"]
