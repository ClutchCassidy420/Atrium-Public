"""Per-chat reasoning effort: the stored level rides on every run in that chat, and the first message of a
brand-new chat can carry it. The fake agent API records what /v1/runs received (RUNS[id]["body"])."""
import chat_reasoning
import pytest

from conftest import PW, PW2
from test_chat import P, RUNS, chat, fake, send   # noqa: F401  (fake: the chat fixture's fake agent API)

SID = "atrium-chat-abcdef123"


# --- the storage module on its own -------------------------------------------

def test_levels_roundtrip(tmp_path):
    chat_reasoning.configure(tmp_path)
    chat_reasoning.save(SID, "low")
    assert chat_reasoning.get(SID) == "low"
    assert chat_reasoning.run_fields(SID) == {"model_options": {"reasoning": {"effort": "low"}}}


def test_default_removes_and_unknown_is_refused(tmp_path):
    chat_reasoning.configure(tmp_path)
    chat_reasoning.save(SID, "high")
    chat_reasoning.save(SID, "default")
    assert chat_reasoning.get(SID) is None
    assert chat_reasoning.run_fields(SID) == {}
    with pytest.raises(ValueError):
        chat_reasoning.save(SID, "turbo")


def test_damaged_files_are_ignored(tmp_path):
    chat_reasoning.configure(tmp_path)
    file = chat_reasoning.path(SID)
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_text("not json at all", encoding="utf-8")
    assert chat_reasoning.get(SID) is None
    file.write_text('{"effort": "nope"}', encoding="utf-8")
    assert chat_reasoning.get(SID) is None
    file.write_text('{"effort": "default"}', encoding="utf-8")     # never stored meaningfully
    assert chat_reasoning.get(SID) is None
    file.write_text('{"effort": 7}', encoding="utf-8")
    assert chat_reasoning.get(SID) is None


def test_forget_drops_the_file(tmp_path):
    chat_reasoning.configure(tmp_path)
    chat_reasoning.save(SID, "medium")
    chat_reasoning.forget(SID)
    assert chat_reasoning.get(SID) is None
    assert not chat_reasoning.path(SID).exists()


# --- through the app ------------------------------------------------------------

def test_level_is_stored_and_rides_on_every_run(chat):
    chat.as_("bob", PW2, "10.5.0.3")
    assert send(chat, SID).status_code == 200
    assert next(iter(RUNS.values()))["body"].get("model_options") is None   # nothing stored yet

    assert chat.get(P + "/reasoning/" + SID).json()["effort"] == "default"
    assert chat.post(P + "/reasoning/" + SID, json={"effort": "low"}).json()["effort"] == "low"
    assert chat.get(P + "/reasoning/" + SID).json()["effort"] == "low"

    RUNS.clear()
    assert send(chat, SID).status_code == 200
    assert next(iter(RUNS.values()))["body"]["model_options"] == {"reasoning": {"effort": "low"}}

    # back to default: no override again
    assert chat.post(P + "/reasoning/" + SID, json={"effort": "default"}).json()["effort"] == "default"
    RUNS.clear()
    assert send(chat, SID).status_code == 200
    assert next(iter(RUNS.values()))["body"].get("model_options") is None


def test_first_message_of_a_new_chat_carries_and_remembers_the_level(chat):
    chat.as_("bob", PW2, "10.5.0.4")
    RUNS.clear()
    r = chat.post(P + "/send", json={"session_id": SID, "message": "hi", "reasoning": "xhigh"},
                  headers={"origin": "https://app.test"})
    assert r.status_code == 200
    assert next(iter(RUNS.values()))["body"]["model_options"] == {"reasoning": {"effort": "xhigh"}}
    assert chat.get(P + "/reasoning/" + SID).json()["effort"] == "xhigh"     # remembered for the rest of the chat
    RUNS.clear()
    assert send(chat, SID).status_code == 200                                 # a plain later send still carries it
    assert next(iter(RUNS.values()))["body"]["model_options"] == {"reasoning": {"effort": "xhigh"}}


def test_unknown_levels_are_refused(chat):
    chat.as_("bob", PW2, "10.5.0.5")
    assert send(chat, SID).status_code == 200
    assert chat.post(P + "/reasoning/" + SID, json={"effort": "turbo"}).status_code == 400
    assert chat.post(P + "/send", json={"session_id": SID, "message": "x", "reasoning": "turbo"},
                     headers={"origin": "https://app.test"}).status_code == 400


def test_someone_elses_chat_is_not_found(chat):
    chat.as_("bob", PW2, "10.5.0.6")
    assert send(chat, SID).status_code == 200
    chat.as_("carol", PW2, "10.5.0.7")
    assert chat.get(P + "/reasoning/" + SID).status_code == 404
    assert chat.post(P + "/reasoning/" + SID, json={"effort": "low"}).status_code == 404


def test_an_owner_may_set_any_chat(chat):
    chat.as_("bob", PW2, "10.5.0.8")
    assert send(chat, SID).status_code == 200
    chat.as_("alice", PW, "10.5.0.9")
    assert chat.post(P + "/reasoning/" + SID, json={"effort": "medium"}).status_code == 200
    assert chat.get(P + "/reasoning/" + SID).json()["effort"] == "medium"