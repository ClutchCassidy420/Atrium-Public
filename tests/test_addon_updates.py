"""The host job is the only trigger. Synthetic dashboard calls, no downloads or installs."""
import asyncio
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from addon_updates import AddonUpdates
import market_manage
from market_skills import Skills

JOB = {"id": "hermes", "op": "update", "state": "done", "finished": 100}
AUTO = "/api/dashboard/plugins/auto-update"
APPLY = "/api/dashboard/agent-plugins/update-all"
HUB = "/api/skills/hub/"
BATCH = HUB + "update"


@pytest.fixture
def setup(tmp_path, monkeypatch):
    calls = []
    opts = {"enabled": True, "policy": "allow", "job": JOB, "fail": "", "exit": 0}

    async def sleep(_):
        pass

    async def rpc(h, method, params, **kwargs):
        assert method == "plugins.manage" and params == {"action": "check"}
        calls.append("check")
        return {"check_results": []}

    async def dash(method, path, payload, **kwargs):
        assert kwargs["allow_redirects"] is False
        calls.append(path)
        if opts["fail"] == path:
            return 502, {"detail": "do not retain this"}
        if path == AUTO:
            return 200, {"auto_apply": opts["enabled"]}
        if path == APPLY:
            assert method == "POST"
            return 200, {"results": [{"status": "needs_review"}]}
        if path == HUB + "updates":
            return 200, {"updates": [{"identifier": "official/a"}, {"identifier": "official/b"}]}
        if path.startswith(HUB + "scan?"):
            assert method == "GET"
            return 200, {"policy": opts["policy"] if path.endswith("a") else "allow"}
        if path == BATCH:
            assert method == "POST" and payload == {}
            return 200, {"name": "skills-update"}
        assert path == "/api/actions/skills-update/status?lines=1"
        return 200, {"running": False, "exit_code": opts["exit"]}

    monkeypatch.setattr(asyncio, "sleep", sleep)
    monkeypatch.setattr(market_manage, "ws_call", rpc)
    h = SimpleNamespace(dash_base="http://dashboard.test", dash_token="fake", dash_call=dash)
    a = AddonUpdates(tmp_path / "status.json", SimpleNamespace(hermes=h), Skills(h, lambda: 1),
                     lambda method, url: (200, {"job": opts["job"]}))
    return a, calls, opts


def run(a):
    async def once():
        await a.follow("hermes", 90)
        assert not a.start(JOB)
        await a.task
        return a.status()
    return asyncio.run(once())


def test_order_and_persistence(setup):
    a, calls, opts = setup
    state = run(a)
    assert calls == ["check", AUTO, APPLY, HUB + "updates", HUB + "scan?identifier=official%2Fa",
                     HUB + "scan?identifier=official%2Fb", BATCH, "/api/actions/skills-update/status?lines=1"]
    assert state["checked"] and state["plugins"] == "review" and state["skills"] == "done"
    assert not AddonUpdates(a.path, None, None, None).start(JOB)


@pytest.mark.parametrize("policy", ["block", "ask", "unknown"])
def test_switch_and_review_hold_the_batch(setup, policy):
    a, calls, opts = setup
    opts.update(enabled=False, policy=policy)
    state = run(a)
    assert state["plugins"] == "manual" and state["skills"] == "review"
    assert APPLY not in calls and BATCH not in calls
    assert len([x for x in calls if "scan?" in x]) == 2


def test_failed_scan_and_failed_job(setup):
    a, calls, opts = setup
    opts["fail"] = HUB + "scan?identifier=official%2Fa"
    assert run(a)["skills"] == "failed" and BATCH not in calls
    assert "do not retain" not in a.path.read_text()
    opts.update(fail=AUTO, exit=1, job=dict(JOB, finished=101))
    state = run(a)
    assert state["skills"] == state["plugins"] == "failed" and not state["checked"]


def test_an_interrupted_run_can_start_again(setup):
    a, calls, opts = setup
    a.save({"finished": 100, "running": True})   # a run that died with the app
    assert a.status()["interrupted"]

    async def once():
        assert a.start(JOB)                      # same finished time, but interrupted: run again
        await a.task
        state = a.status()
        assert state["running"] is False and state["plugins"] == "review" and state["skills"] == "done"
        assert not a.start(JOB)                  # a completed run at the same time is not repeated
        return state
    asyncio.run(once())


def test_follow_keeps_going_through_a_brief_outage(setup):
    a, calls, opts = setup
    fails = [RuntimeError("outage"), ConnectionError("outage")]
    real_host = a.host

    def flaky(method, url):
        if fails:
            raise fails.pop(0)
        return real_host(method, url)
    a.host = flaky

    async def once():
        await a.follow("hermes", 90)             # two failures, then the job is seen and followed
        assert not a.start(JOB)
        await a.task
        return a.status()
    state = asyncio.run(once())
    assert state["plugins"] == "review" and state["skills"] == "done"


def test_no_unrelated_failed_or_old_job(setup):
    a, calls, opts = setup
    for change in [{"id": "tool"}, {"state": "failed"}, {"op": "rollback"}, {"state": "running"}]:
        with pytest.raises(HTTPException):
            a.start(dict(JOB, **change))
    asyncio.run(a.follow("hermes", 110))
    assert not calls and a.status() == {}
