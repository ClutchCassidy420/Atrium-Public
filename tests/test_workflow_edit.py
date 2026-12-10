import pytest

from conftest import PW, PW2, login
from hermes import Hermes


@pytest.mark.parametrize(("method", "suffix", "expected", "upstream"), [
    ("GET", "/123456abcdef/edit", 200, "/api/jobs/123456abcdef"),
    ("POST", "", 201, "/api/jobs"),
    ("PATCH", "/123456abcdef", 200, "/api/jobs/123456abcdef"),
    ("DELETE", "/123456abcdef", 200, "/api/jobs/123456abcdef"),
])
def test_workflow_management_permissions_and_cron_api(make, method, suffix, expected, upstream):
    calls = []
    fields = {"name": "Test job", "schedule": "0 9 * * *", "prompt": "Prepare a test summary."}

    class Scheduler(Hermes):
        async def api_call(self, method, path, payload=None):
            calls.append((method, path, payload))
            return (200, {"job": fields}) if method == "GET" else (204, None)

    client = make(users=(("test-owner", "owner", PW), ("test-user", "user", PW2)), hermes=Scheduler())
    path = "/api/plugins/atrium-workflows/jobs" + suffix
    payload = fields if method in ("POST", "PATCH") else None
    assert client.request(method, path, json=payload).status_code == 401
    login(client, "test-user", PW2)
    assert client.request(method, path, json=payload).status_code == 403
    assert not calls
    login(client, "test-owner", PW)
    response = client.request(method, path, json=payload)
    assert response.status_code == expected
    if method == "GET":
        assert response.json() == fields
    assert calls == [(method, upstream, dict(fields, deliver="local") if method == "POST" else payload)]
