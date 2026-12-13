"""Passkey (fingerprint) sign-in: a pretend device makes and uses real WebAuthn keys against the app."""
import base64
import hashlib
import json
import struct

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec, ed25519

import passkeys as pk
from conftest import PW, login

ORIGIN = "https://app.test"
H = {"origin": ORIGIN, "x-real-ip": "10.0.0.1"}


def b64u(b):
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def unb64u(s):
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def cbor(v):
    """Just enough CBOR encoding for an attestation object and a COSE key."""
    def head(major, n):
        if n < 24:
            return bytes([major << 5 | n])
        for info, size in ((24, 1), (25, 2), (26, 4), (27, 8)):
            if n < 1 << (8 * size):
                return bytes([major << 5 | info]) + n.to_bytes(size, "big")
    if isinstance(v, bool):
        return bytes([0xF5 if v else 0xF4])
    if isinstance(v, int):
        return head(0, v) if v >= 0 else head(1, -1 - v)
    if isinstance(v, bytes):
        return head(2, len(v)) + v
    if isinstance(v, str):
        return head(3, len(v.encode())) + v.encode()
    if isinstance(v, list):
        return head(4, len(v)) + b"".join(cbor(x) for x in v)
    if isinstance(v, dict):
        return head(5, len(v)) + b"".join(cbor(k) + cbor(x) for k, x in v.items())
    raise TypeError(v)


class Device:
    """A phone with a fingerprint reader: keeps private keys, signs challenges, never shares the key."""

    def __init__(self, kind="es256", rp_id="app.test", flags=pk.FLAG_UP | pk.FLAG_UV, counter=0):
        self.kind, self.rp_id, self.flags, self.counter = kind, rp_id, flags, counter
        self.key = ec.generate_private_key(ec.SECP256R1()) if kind == "es256" else ed25519.Ed25519PrivateKey.generate()
        self.cred_id = bytes(range(32)) if kind == "es256" else bytes(range(1, 33))
        self.handle = None

    def cose(self):
        if self.kind == "es256":
            n = self.key.public_key().public_numbers()
            return {1: 2, 3: -7, -1: 1, -2: n.x.to_bytes(32, "big"), -3: n.y.to_bytes(32, "big")}
        from cryptography.hazmat.primitives import serialization
        raw = self.key.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
        return {1: 1, 3: -8, -1: 6, -2: raw}

    def auth_data(self, with_key):
        out = hashlib.sha256(self.rp_id.encode()).digest() + bytes([self.flags | (pk.FLAG_AT if with_key else 0)])
        out += struct.pack(">I", self.counter)
        if with_key:
            out += bytes(16) + struct.pack(">H", len(self.cred_id)) + self.cred_id + cbor(self.cose())
        return out

    def create(self, options, origin=ORIGIN):
        self.handle = options["publicKey"]["user"]["id"]
        client = json.dumps({"type": "webauthn.create", "challenge": options["publicKey"]["challenge"], "origin": origin}).encode()
        att = cbor({"fmt": "none", "attStmt": {}, "authData": self.auth_data(True)})
        return {"clientDataJSON": b64u(client), "attestationObject": b64u(att)}

    def get(self, options, origin=ORIGIN, kind="webauthn.get"):
        if self.counter:
            self.counter += 1
        client = json.dumps({"type": kind, "challenge": options["publicKey"]["challenge"], "origin": origin}).encode()
        auth = self.auth_data(False)
        signed = auth + hashlib.sha256(client).digest()
        sig = self.key.sign(signed, ec.ECDSA(hashes.SHA256())) if self.kind == "es256" else self.key.sign(signed)
        return {"id": b64u(self.cred_id), "response": {"clientDataJSON": b64u(client), "authenticatorData": b64u(auth),
                                                      "signature": b64u(sig), "userHandle": self.handle}}


def add_passkey(c, device, name="Android phone"):
    opts = c.post("/api/passkeys/options", headers=H)
    assert opts.status_code == 200, opts.text
    return c.post("/api/passkeys", json={"token": opts.json()["token"], "name": name, "response": device.create(opts.json())}, headers=H)


def passkey_sign_in(c, device, **kw):
    opts = c.post("/login/passkey/options", headers=H).json()
    body = device.get(opts, **kw)
    body["token"] = opts["token"]
    return c.post("/login/passkey", json=body, headers=H)


def test_add_then_sign_in_with_fingerprint(make):
    c = make()
    login(c)
    phone = Device()
    r = add_passkey(c, phone)
    assert r.status_code == 201, r.text
    listed = c.get("/api/passkeys").json()["passkeys"]
    assert [k["name"] for k in listed] == ["Android phone"] and "cose" not in listed[0]
    c.cookies.clear()
    assert c.get("/api/me").status_code == 401
    r = passkey_sign_in(c, phone)
    assert r.status_code == 200 and r.json() == {"next": "/"}
    sc = r.headers["set-cookie"].lower()
    assert "httponly" in sc and "secure" in sc and "samesite=lax" in sc
    assert c.get("/api/me").json()["user"] == "alice"
    assert c.get("/api/passkeys").json()["passkeys"][0]["used"]


def test_ed25519_keys_work_too(make):
    c = make()
    login(c)
    dev = Device(kind="ed25519")
    assert add_passkey(c, dev).status_code == 201
    c.cookies.clear()
    assert passkey_sign_in(c, dev).status_code == 200


def test_the_login_page_offers_the_button_and_its_script_loads(make):
    c = make()
    page = c.get("/login").text
    assert 'id="passkey-signin" hidden' in page and "/static/passkey-login.js" in page
    assert c.get("/static/passkey-login.js").status_code == 200


def test_a_wrong_key_another_site_or_a_reused_challenge_is_refused(make):
    c = make()
    login(c)
    phone = Device()
    assert add_passkey(c, phone).status_code == 201
    c.cookies.clear()
    # a different device claiming the same passkey id: signature does not match
    impostor = Device()
    impostor.handle = phone.handle
    assert passkey_sign_in(c, impostor).status_code == 401
    # a look-alike site asked the device
    assert passkey_sign_in(c, phone, origin="https://app.test.evil.example").status_code == 401
    # a passkey made for another site
    other = Device(rp_id="evil.example")
    other.cred_id, other.key, other.handle = phone.cred_id, phone.key, phone.handle
    assert passkey_sign_in(c, other).status_code == 401
    # a registration answer offered as a sign-in
    assert passkey_sign_in(c, phone, kind="webauthn.create").status_code == 401
    # the same challenge twice
    opts = c.post("/login/passkey/options", headers=H).json()
    body = phone.get(opts)
    body["token"] = opts["token"]
    assert c.post("/login/passkey", json=body, headers=H).status_code == 200
    c.cookies.clear()
    assert c.post("/login/passkey", json=body, headers=H).status_code == 401
    assert c.get("/api/me").status_code == 401


def test_the_device_must_have_checked_the_person(make):
    c = make()
    login(c)
    no_check = Device(flags=pk.FLAG_UP)                  # touched, but no fingerprint or screen lock
    r = add_passkey(c, no_check)
    assert r.status_code == 400 and "fingerprint" in r.json()["detail"]


def test_a_copied_passkey_is_refused(make):
    c = make()
    login(c)
    phone = Device(counter=5)
    assert add_passkey(c, phone).status_code == 201
    c.cookies.clear()
    assert passkey_sign_in(c, phone).status_code == 200      # counter 6
    c.cookies.clear()
    phone.counter = 4                                          # a clone still at an older count
    assert passkey_sign_in(c, phone).status_code == 401


def test_cross_site_requests_are_refused(make):
    c = make()
    login(c)
    evil = {"origin": "https://evil.example"}
    assert c.post("/api/passkeys/options", headers=evil).status_code == 403
    assert c.post("/login/passkey/options", headers=evil).status_code == 403
    assert c.post("/login/passkey", json={}, headers=evil).status_code == 403


def test_adding_needs_a_signed_in_person_with_a_permanent_password(make):
    c = make()
    assert c.post("/api/passkeys/options", headers=H).status_code == 401


def test_remove_and_owner_actions_take_passkeys_away(make):
    c = make(users=(("alice", "owner", PW), ("carol", "user", PW)))
    login(c, "carol")
    phone = Device()
    assert add_passkey(c, phone).status_code == 201
    # she removes it herself
    kid = c.get("/api/passkeys").json()["passkeys"][0]["id"]
    assert c.post("/api/passkeys/remove", json={"id": kid}, headers=H).status_code == 200
    assert c.get("/api/passkeys").json()["passkeys"] == []
    phone2 = Device(kind="ed25519")
    assert add_passkey(c, phone2).status_code == 201
    # the owner signs her out everywhere (lost phone): the passkey stops working too
    c.cookies.clear()
    login(c, "alice")
    assert c.post("/api/people/carol/sign-out", headers=H).status_code == 200
    c.cookies.clear()
    assert passkey_sign_in(c, phone2).status_code == 401


def test_a_paused_person_cannot_use_a_passkey(make):
    c = make(users=(("alice", "owner", PW), ("carol", "user", PW)))
    login(c, "carol")
    phone = Device()
    assert add_passkey(c, phone).status_code == 201
    c.cookies.clear()
    login(c, "alice")
    assert c.put("/api/people/carol/status", json={"paused": True}, headers=H).status_code == 200
    c.cookies.clear()
    assert passkey_sign_in(c, phone).status_code == 403


def test_failed_passkey_tries_count_toward_the_lockout(make):
    c = make()
    for _ in range(5):
        opts = c.post("/login/passkey/options", headers=H).json()
        c.post("/login/passkey", json={"token": opts["token"], "id": "x", "response": {}}, headers=H)
    assert c.post("/login/passkey/options", headers=H).status_code == 429
    assert login(c).status_code == 429


def test_cbor_reader_refuses_junk():
    import pytest
    for junk in (b"", b"\xff", b"\x5a\xff\xff\xff\xff", b"\x9f"):
        with pytest.raises(pk.PasskeyError):
            pk.cbor_decode(junk)
