import os
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from agent_endpoints import url_id
from conftest import PW, PW2, login

PREFIX = "/api/plugins/atrium-chat/made"
AGENT = "http://127.0.0.1:6199"


def test_guest_file_list_requires_a_signed_in_separate_account(make):
    client = make(users=(("test-owner", "owner", PW), ("test-user", "user", PW2)))
    assert client.get(PREFIX + "/list").status_code == 401
    login(client, "test-user", PW2)
    assert client.get(PREFIX + "/list").status_code == 403


@pytest.mark.skipif(os.open not in os.supports_dir_fd, reason="Guest mounts require Linux directory descriptors")
def test_guest_can_only_download_from_their_assigned_mount(make, cfg, tmp_path, monkeypatch):
    cfg.mail_accounts_key = "test-encryption-key-for-separate-agents"
    cfg.guest_outputs_root = str(tmp_path / "guest-mounts")
    cfg.hermes_data_dir = str(tmp_path / "default-agent")
    monkeypatch.setenv("HERMES_HOME", cfg.hermes_data_dir)
    owner = make(users=(("test-owner", "owner", PW), ("test-guest", "user", PW2), ("test-other", "user", PW2)))
    login(owner, "test-owner", PW)
    assert owner.put("/api/people/test-guest/agent", json={"agent_url": AGENT, "agent_key": "synthetic-key"}).status_code == 200
    mount = Path(cfg.guest_outputs_root) / "test-guest" / url_id(AGENT)
    mount.mkdir(parents=True)
    (mount / "report.txt").write_bytes(b"guest test report")
    owner_path = Path(cfg.hermes_data_dir) / "atrium" / "outputs" / "test-owner" / "report.txt"
    owner_path.parent.mkdir(parents=True)
    owner_path.write_text("owner test report")
    (mount / "owner.txt").symlink_to(owner_path)
    guest = TestClient(owner.app, base_url="https://app.test", follow_redirects=False)
    login(guest, "test-guest", PW2)
    listing = guest.get(PREFIX + "/list").json()["files"]
    assert [item["name"] for item in listing] == ["report.txt"]
    assert listing[0]["path"] == "/opt/data/documents/report.txt"
    assert str(mount) not in str(listing)
    assert guest.get(PREFIX + "/info", params={"path": listing[0]["path"]}).json() == listing[0]
    downloaded = guest.get(PREFIX + "/file", params={"path": listing[0]["path"]})
    assert downloaded.content == b"guest test report"
    assert downloaded.headers["Content-Disposition"].startswith("attachment")
    assert guest.get(PREFIX + "/preview", params={"path": listing[0]["path"]}).status_code == 404
    for path in (str(owner_path), "/opt/data/documents/owner.txt", "/opt/data/documents/../report.txt"):
        assert guest.get(PREFIX + "/file", params={"path": path}).status_code == 404
    other_agent = AGENT + "/other"
    assert owner.put("/api/people/test-other/agent", json={"agent_url": other_agent, "agent_key": "other-key"}).status_code == 200
    other_user = mount.parent.with_name("test-other")
    other_user.mkdir()
    (other_user / url_id(other_agent)).symlink_to(mount, target_is_directory=True)
    other = TestClient(owner.app, base_url="https://app.test", follow_redirects=False)
    login(other, "test-other", PW2)
    assert other.get(PREFIX + "/list").status_code == 404
    assert other.get(PREFIX + "/file", params={"path": listing[0]["path"]}).status_code == 404
    assert owner.get(PREFIX + "/file", params={"path": str(owner_path)}).content == b"owner test report"
    assert owner.get(PREFIX + "/file", params={"path": listing[0]["path"]}).status_code == 404
    assert owner.put("/api/people/test-guest/agent", json={"agent_url": AGENT + "/new", "agent_key": "new-test-key"}).status_code == 200
    assert guest.get(PREFIX + "/list").status_code == 404
