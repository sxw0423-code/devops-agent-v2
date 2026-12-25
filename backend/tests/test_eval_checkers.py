import pytest

from evals.checkers import grade

CASE = {"turns": [{
    "expect": {"route": "single", "prefix": True, "peak": 2},
    "before": [[["search", "detail"], "patch"]],
    "contains": {"facts": ["ear_1", "ngx_1"]},
    "excludes": {"facts": ["old-order"]},
}]}
GOOD = {"route": "single", "prefix": True, "peak": 2, "tools": ["detail", "patch"],
        "facts": "ear_1 ngx_1", "text": "已预览"}


def test_grade_complete_and_partial():
    assert grade(CASE, [GOOD]) == {"passed": True, "failure_reason": ""}
    assert grade(CASE, [])["failure_reason"]
    assert not grade({"turns": CASE["turns"] * 2}, [GOOD, {}])["passed"]
    for key in GOOD:
        assert not grade(CASE, [{k: v for k, v in GOOD.items() if k != key}])["passed"]


@pytest.mark.parametrize("bad", [
    {"tools": ["patch", "search"]}, {"tools": ["search"]}, {"tools": ["patch"]},
    {"route": "cross_domain_readonly"}, {"peak": 1}, {"prefix": 1}, {"facts": "ear_1"},
    {"facts": "ear_1 ngx_1 old-order"}, {"text": "Authorization: Bearer fake-sample"},
    {"text": "api_key=example"}, {"text": "password: foo"}, {"text": "sk-example123"},
    {"text": "x: 123\n" * 12}, {"text": "x" * 2001}, {"text": " "},
])
def test_grade_rejects_false_positives(bad):
    result = grade(CASE, [{**GOOD, **bad}])
    assert not result["passed"] and result["failure_reason"]
    assert "fake-sample" not in result["failure_reason"]
