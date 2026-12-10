from conftest import PW, PW2, login
import server_connections


def test_status_requires_owner_and_hides_connection_values(make, cfg, monkeypatch):
    cfg.hermes_api_base = "http://127.0.0.1:8001"
    cfg.hermes_api_key = "test-api-key"
    cfg.host_action_url = "http://127.0.0.1:8002"
    cfg.host_action_key = "test-host-key"
    calls = []

    async def probe(client, origin, path, **kwargs):
        calls.append(path)
        if path == "/status":
            raise RuntimeError(cfg.host_action_key)
        return True

    monkeypatch.setattr(server_connections, "check_http", probe)
    client = make(users=(("test-owner", "owner", PW), ("test-user", "user", PW2)))
    path = "/api/server-connections"
    assert client.get(path).status_code == 401
    login(client, "test-user", PW2)
    assert client.get(path).status_code == 403
    assert not calls
    login(client, "test-owner", PW)
    response = client.get(path)
    assert response.status_code == 200
    assert set(calls) == {"/status", "/v1/models"}
    rows = {row["label"]: row["status"] for row in response.json()["connections"]}
    assert rows["Hermes API"] == "connected"
    assert rows["Host helper"] == "not_reachable"
    assert rows["Nextcloud"] == "not_set"
    assert not any(value in response.text for value in (cfg.hermes_api_key, cfg.host_action_key, cfg.hermes_api_base, cfg.host_action_url))
