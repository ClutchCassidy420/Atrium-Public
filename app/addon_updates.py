"""Continue a successful host app update. No separate timer, installer or unattended consent."""
from __future__ import annotations

import asyncio
import json
import logging
import time
from urllib.parse import quote

from fastapi import HTTPException

from agentkit import atomic_write_text
import market_manage
from market_skills import ident_ok

LOG = logging.getLogger(__name__)
HERMES_IDS = ("hermes", "hermes-agent")


class AddonUpdates:
    def __init__(self, path, market, skills, host):
        self.path, self.market, self.skills, self.host = path, market, skills, host
        self.task = None
        self.watchers = set()

    def status(self):
        try:
            state = json.loads(self.path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return {}
        if state.get("running") and (not self.task or self.task.done()):
            state.update(running=False, interrupted=True)
        return state

    def save(self, state):
        atomic_write_text(self.path, json.dumps(state), mode=0o600)

    async def job(self):
        code, data = await asyncio.to_thread(self.host, "GET", "/apps/updates")
        if code != 200 or not isinstance(data, dict) or not isinstance(data.get("job"), dict):
            raise HTTPException(502, "Could not verify the Hermes update.")
        return data["job"]

    def watch(self, app_id, started):
        # Follow only this submitted host job, even after the owner leaves the page.
        task = asyncio.create_task(self.follow(app_id, started))
        self.watchers.add(task)
        task.add_done_callback(self.watchers.discard)

    async def follow(self, app_id, started):
        for _ in range(720):
            await asyncio.sleep(5)
            try:
                job = await self.job()
            except Exception:
                # A brief outage of the host or the dashboard must not stop the watcher.
                continue
            if job.get("id") != app_id or job.get("op") != "update":
                return
            if job.get("state") in ("failed", "done"):
                if job["state"] == "done" and job.get("finished", 0) >= started:
                    self.start(job)
                return

    def start(self, job):
        finished = job.get("finished")
        if (job.get("id") not in HERMES_IDS or job.get("op") != "update" or job.get("state") != "done"
                or type(finished) not in (int, float) or not 0 < finished <= time.time() + 60):
            raise HTTPException(409, "No successful Hermes update to continue.")
        previous = self.status()
        interrupted_again = previous.get("interrupted") and previous.get("finished") == finished
        if finished <= previous.get("finished", 0) and not interrupted_again:
            return False
        if self.task and not self.task.done():
            raise HTTPException(409, "Add-ons are already being checked.")
        state = {"finished": finished, "checked": previous.get("checked"), "running": True,
                 "plugins": "pending", "skills": "pending"}
        self.save(state)  # claim this completion before dispatching any writes
        self.task = asyncio.create_task(self.run(state))
        return True

    async def run(self, state):
        try:
            for key, action in (("plugins", self.plugins), ("skills", self.update_skills)):
                try:
                    state[key] = await action()
                except Exception:
                    # Never copy dashboard responses, plugin keys or job logs to the status file.
                    LOG.warning("Hermes add-on step failed (%s)", key)
                    state[key] = "failed"
                self.save(state)
            if "failed" not in (state["plugins"], state["skills"]):
                state["checked"] = time.time()
        finally:
            state["running"] = False
            self.save(state)

    async def plugins(self):
        result = await market_manage.ws_call(self.market.hermes, "plugins.manage", {"action": "check"})
        if not isinstance(result.get("check_results"), list):
            return "failed"
        self.market.loaded = self.market.inventory_until = 0
        prefs = await self.skills.call("GET", "/api/dashboard/plugins/auto-update")
        if not isinstance(prefs.get("auto_apply"), bool):
            return "failed"
        if not prefs["auto_apply"]:
            return "manual"
        data = await self.skills.call("POST", "/api/dashboard/agent-plugins/update-all",
                                      timeout=market_manage.INSTALL_TIMEOUT)
        self.market.loaded = self.market.inventory_until = 0
        if not isinstance(data.get("results"), list):
            return "failed"
        statuses = {r.get("status") for r in data["results"]}
        if "failed" in statuses:
            return "failed"
        return "review" if "needs_review" in statuses or data.get("skipped") else "done"

    async def update_skills(self):
        data = await self.skills.call("GET", "/api/skills/hub/updates")
        updates = data.get("updates")
        if not isinstance(updates, list):
            return "failed"
        if not updates:
            return "current"
        # Hermes exposes one batch action. Hold the whole batch if even one skill needs consent.
        review = False
        for row in updates:
            ident = row.get("identifier")
            if not isinstance(ident, str) or not ident_ok(ident):
                return "failed"
            scan = await self.skills.call("GET", "/api/skills/hub/scan?identifier=" + quote(ident, safe=""), timeout=120)
            if scan.get("policy") != "allow":
                review = True
        if review:
            return "review"
        job = await self.skills.call("POST", "/api/skills/hub/update", {})
        if job.get("name") != "skills-update":
            return "failed"
        for _ in range(300):
            await asyncio.sleep(2)
            status = await self.skills.call("GET", "/api/actions/skills-update/status?lines=1")
            if status.get("running") is False:
                self.skills.forget()
                code = status.get("exit_code")
                return "done" if type(code) is int and code == 0 else "failed"
        return "failed"
