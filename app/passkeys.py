"""Passkeys: sign in with the phone's or computer's own lock (fingerprint, PIN), the WebAuthn standard.

How it works, in short: when a person adds a passkey, their device makes a key pair. The private half never leaves the
device and is unlocked only by the device's own check (fingerprint, face or screen PIN, whichever the person set up there);
this server keeps only the public half. Signing in, the server sends a random challenge, the device signs it after the
fingerprint check, and the server verifies the signature with the stored public key. No fingerprint, picture or secret
ever reaches the server, and a passkey only works on this site's own address, so a look-alike site cannot use it.

Only what a passkey sign-in needs is implemented: attestation "none" (the device's make is not checked), user
verification required, and the three key types devices use (ES256, RS256, EdDSA). Standard library plus ``cryptography``.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import secrets
import struct
import threading
import time
from pathlib import Path

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec, ed25519, padding, rsa

from agentkit import atomic_write_text
from auth import file_lock

CHALLENGE_S = 300                  # a sign-in or add must finish within five minutes
MAX_PER_USER = 10
MAX_PENDING = 2000                 # cap on open challenges, so a flood cannot grow memory
FLAG_UP, FLAG_UV, FLAG_AT = 0x01, 0x04, 0x40
ALGS = (-7, -257, -8)              # ES256, RS256, EdDSA: what phones, Windows Hello and security keys use


class PasskeyError(Exception):
    """A plain-words reason a passkey could not be added or used."""


def b64u(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def unb64u(text: str) -> bytes:
    if not isinstance(text, str) or len(text) > 20000:
        raise PasskeyError("The device sent something unreadable.")
    try:
        return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))
    except (ValueError, TypeError):
        raise PasskeyError("The device sent something unreadable.") from None


# ---- a small CBOR reader (RFC 8949): only the parts WebAuthn uses --------------------------------------------------

def cbor_decode(data: bytes, pos: int = 0, depth: int = 0):
    """Returns (value, position after it). Integers, byte and text strings, arrays, maps, true/false/null."""
    if depth > 16:
        raise PasskeyError("The device sent something unreadable.")
    try:
        first = data[pos]
    except IndexError:
        raise PasskeyError("The device sent something unreadable.") from None
    major, info = first >> 5, first & 0x1F
    pos += 1
    if info < 24:
        arg = info
    elif info in (24, 25, 26, 27):
        size = 1 << (info - 24)
        if pos + size > len(data):
            raise PasskeyError("The device sent something unreadable.")
        arg = int.from_bytes(data[pos:pos + size], "big")
        pos += size
    else:
        raise PasskeyError("The device sent something unreadable.")
    if major == 0:
        return arg, pos
    if major == 1:
        return -1 - arg, pos
    if major in (2, 3):
        if pos + arg > len(data):
            raise PasskeyError("The device sent something unreadable.")
        raw = data[pos:pos + arg]
        return (bytes(raw) if major == 2 else raw.decode("utf-8")), pos + arg
    if major == 4:
        items = []
        for _ in range(min(arg, 1000)):
            item, pos = cbor_decode(data, pos, depth + 1)
            items.append(item)
        return items, pos
    if major == 5:
        out = {}
        for _ in range(min(arg, 1000)):
            key, pos = cbor_decode(data, pos, depth + 1)
            out[key], pos = cbor_decode(data, pos, depth + 1)
        return out, pos
    if major == 7 and info in (20, 21, 22):
        return {20: False, 21: True, 22: None}[info], pos
    raise PasskeyError("The device sent something unreadable.")


# ---- keys ----------------------------------------------------------------------------------------------------------

def load_cose_key(cose: dict):
    """The public key from a COSE key map, and its algorithm. Only the three WebAuthn types are accepted."""
    alg, kty = cose.get(3), cose.get(1)
    if alg == -7 and kty == 2 and cose.get(-1) == 1:
        x, y = cose.get(-2), cose.get(-3)
        if not (isinstance(x, bytes) and isinstance(y, bytes) and len(x) == len(y) == 32):
            raise PasskeyError("This device's key is not one this site can use.")
        return ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), b"\x04" + x + y), alg
    if alg == -257 and kty == 3:
        n, e = cose.get(-1), cose.get(-2)
        if not (isinstance(n, bytes) and isinstance(e, bytes) and len(n) >= 256):
            raise PasskeyError("This device's key is not one this site can use.")
        return rsa.RSAPublicNumbers(int.from_bytes(e, "big"), int.from_bytes(n, "big")).public_key(), alg
    if alg == -8 and kty == 1 and cose.get(-1) == 6:
        x = cose.get(-2)
        if not (isinstance(x, bytes) and len(x) == 32):
            raise PasskeyError("This device's key is not one this site can use.")
        return ed25519.Ed25519PublicKey.from_public_bytes(x), alg
    raise PasskeyError("This device's key is not one this site can use.")


def verify_signature(cose: dict, signature: bytes, signed: bytes) -> bool:
    key, alg = load_cose_key(cose)
    try:
        if alg == -7:
            key.verify(signature, signed, ec.ECDSA(hashes.SHA256()))
        elif alg == -257:
            key.verify(signature, signed, padding.PKCS1v15(), hashes.SHA256())
        else:
            key.verify(signature, signed)
        return True
    except (InvalidSignature, ValueError):
        return False


# ---- the checks every response gets ---------------------------------------------------------------------------------

def check_client_data(raw: bytes, kind: str, challenge: bytes, origin: str) -> None:
    try:
        data = json.loads(raw.decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        raise PasskeyError("The device sent something unreadable.") from None
    if not isinstance(data, dict) or data.get("type") != kind:
        raise PasskeyError("The device answered a different question.")
    if not hmac.compare_digest(str(data.get("challenge", "")), b64u(challenge)):
        raise PasskeyError("That attempt has expired. Try again.")
    if data.get("origin") != origin or data.get("crossOrigin") is True:
        raise PasskeyError("That passkey request did not come from this site.")


def parse_auth_data(auth: bytes, rp_id: str, *, need_credential: bool) -> dict:
    if len(auth) < 37:
        raise PasskeyError("The device sent something unreadable.")
    if not hmac.compare_digest(auth[:32], hashlib.sha256(rp_id.encode()).digest()):
        raise PasskeyError("That passkey belongs to a different site.")
    flags = auth[32]
    if not flags & FLAG_UP or not flags & FLAG_UV:
        raise PasskeyError("The device did not check that it is you (fingerprint or screen lock). Try again.")
    out = {"flags": flags, "sign_count": struct.unpack(">I", auth[33:37])[0]}
    if need_credential:
        if not flags & FLAG_AT or len(auth) < 55:
            raise PasskeyError("The device did not send a key.")
        length = struct.unpack(">H", auth[53:55])[0]
        cred_id = auth[55:55 + length]
        if len(cred_id) != length or not 16 <= length <= 1023:
            raise PasskeyError("The device sent something unreadable.")
        cose, _ = cbor_decode(auth, 55 + length)
        if not isinstance(cose, dict):
            raise PasskeyError("The device sent something unreadable.")
        load_cose_key(cose)                                       # refuses a key type this site cannot verify
        out.update(cred_id=cred_id, cose=cose)
    return out


def _cose_to_json(cose: dict) -> dict:
    return {str(k): (b64u(v) if isinstance(v, bytes) else v) for k, v in cose.items()}


def _cose_from_json(stored: dict) -> dict:
    return {int(k): (unb64u(v) if isinstance(v, str) else v) for k, v in stored.items()}


# ---- storage and the four steps ---------------------------------------------------------------------------------------

class Passkeys:
    """Each person's passkeys, kept in ``<data>/passkeys.json`` (public keys only), and the open challenges in memory."""

    def __init__(self, path: Path):
        self.path = path
        self.lock = threading.Lock()
        self.pending: dict[str, dict] = {}

    # storage
    def _read(self) -> dict:
        try:
            data = json.loads(self.path.read_text())
            return data if isinstance(data, dict) else {}
        except FileNotFoundError:
            return {}
        except (ValueError, OSError):
            return {}

    def _edit(self, change):
        with self.lock, file_lock(self.path.with_suffix(".lock")):
            data = self._read()
            result = change(data)
            atomic_write_text(self.path, json.dumps(data), 0o600)
            return result

    def _person(self, data: dict, username: str) -> dict:
        person = data.setdefault(username, {})
        person.setdefault("handle", b64u(os.urandom(16)))         # a random id the device stores; it never reveals the username
        person.setdefault("keys", [])
        return person

    def list(self, username: str) -> list[dict]:
        person = self._read().get(username) or {}
        return [{"id": k["id"], "name": k.get("name") or "Passkey", "created": k.get("created"), "used": k.get("used")}
                for k in person.get("keys", [])]

    def count(self, username: str) -> int:
        return len((self._read().get(username) or {}).get("keys", []))

    def remove(self, username: str, cred_id: str) -> bool:
        def change(data):
            person = data.get(username) or {}
            keys = person.get("keys", [])
            kept = [k for k in keys if k["id"] != cred_id]
            person["keys"] = kept
            return len(kept) != len(keys)
        return self._edit(change)

    def forget(self, username: str) -> int:
        """Remove every passkey a person has (lost phone, password reset by an owner, account removed)."""
        def change(data):
            person = data.pop(username, None) or {}
            return len(person.get("keys", []))
        return self._edit(change) if (self._read().get(username) or {}).get("keys") else 0

    # challenges
    def _challenge(self, purpose: str, username: str = "") -> tuple[str, bytes]:
        now = time.time()
        with self.lock:
            for key in [k for k, v in self.pending.items() if v["until"] < now]:
                del self.pending[key]
            if len(self.pending) >= MAX_PENDING:
                raise PasskeyError("Too many sign-ins at once. Try again in a minute.")
            token, challenge = secrets.token_urlsafe(24), os.urandom(32)
            self.pending[token] = {"purpose": purpose, "user": username, "challenge": challenge, "until": now + CHALLENGE_S}
        return token, challenge

    def _take(self, token: str, purpose: str, username: str = "") -> bytes:
        with self.lock:
            item = self.pending.pop(str(token or ""), None)       # one use only, right or wrong
        if not item or item["until"] < time.time() or item["purpose"] != purpose or item["user"] != username:
            raise PasskeyError("That attempt has expired. Try again.")
        return item["challenge"]

    # adding a passkey (signed in)
    def add_options(self, username: str, display: str, rp_id: str, rp_name: str) -> dict:
        data = self._read()
        person = data.get(username) or {}
        if len(person.get("keys", [])) >= MAX_PER_USER:
            raise PasskeyError("You already have %d passkeys. Remove one first." % MAX_PER_USER)
        handle = person.get("handle") or self._edit(lambda d: self._person(d, username)["handle"])
        token, challenge = self._challenge("add", username)
        return {"token": token, "publicKey": {
            "challenge": b64u(challenge),
            "rp": {"id": rp_id, "name": rp_name},
            "user": {"id": handle, "name": username, "displayName": display or username},
            "pubKeyCredParams": [{"type": "public-key", "alg": a} for a in ALGS],
            "timeout": CHALLENGE_S * 1000,
            "attestation": "none",
            "excludeCredentials": [{"type": "public-key", "id": k["id"]} for k in person.get("keys", [])],
            "authenticatorSelection": {"residentKey": "required", "requireResidentKey": True, "userVerification": "required"},
        }}

    def add(self, username: str, token: str, response: dict, name: str, rp_id: str, origin: str) -> dict:
        challenge = self._take(token, "add", username)
        client = unb64u(response.get("clientDataJSON", ""))
        check_client_data(client, "webauthn.create", challenge, origin)
        att, _ = cbor_decode(unb64u(response.get("attestationObject", "")))
        if not isinstance(att, dict) or not isinstance(att.get("authData"), bytes):
            raise PasskeyError("The device sent something unreadable.")
        auth = parse_auth_data(att["authData"], rp_id, need_credential=True)
        cred_id = b64u(auth["cred_id"])
        label = " ".join(str(name or "").split())[:60] or "Passkey"

        def change(data):
            if any(cred_id == k["id"] for person in data.values() for k in person.get("keys", [])):
                raise PasskeyError("This passkey is already added.")
            person = self._person(data, username)
            if len(person["keys"]) >= MAX_PER_USER:
                raise PasskeyError("You already have %d passkeys. Remove one first." % MAX_PER_USER)
            person["keys"].append({"id": cred_id, "cose": _cose_to_json(auth["cose"]), "count": auth["sign_count"],
                                   "name": label, "created": int(time.time()), "used": None})
            return {"id": cred_id, "name": label}
        return self._edit(change)

    # signing in (signed out)
    def sign_in_options(self, rp_id: str) -> dict:
        token, challenge = self._challenge("sign-in")
        return {"token": token, "publicKey": {"challenge": b64u(challenge), "rpId": rp_id, "timeout": CHALLENGE_S * 1000,
                                              "userVerification": "required", "allowCredentials": []}}

    def sign_in(self, token: str, cred_id: str, response: dict, rp_id: str, origin: str) -> str:
        """The username the passkey belongs to, once its signature checks out. Raises PasskeyError otherwise."""
        challenge = self._take(token, "sign-in")
        client = unb64u(response.get("clientDataJSON", ""))
        check_client_data(client, "webauthn.get", challenge, origin)
        auth_raw = unb64u(response.get("authenticatorData", ""))
        auth = parse_auth_data(auth_raw, rp_id, need_credential=False)
        signature = unb64u(response.get("signature", ""))
        found = None
        for username, person in self._read().items():
            for key in person.get("keys", []):
                if hmac.compare_digest(key["id"], str(cred_id or "")):
                    found = (username, person, key)
        if not found:
            raise PasskeyError("This passkey is not known here. It may have been removed; sign in with your password.")
        username, person, key = found
        handle = response.get("userHandle")
        if handle and not hmac.compare_digest(str(handle), person.get("handle", "")):
            raise PasskeyError("This passkey is not known here. It may have been removed; sign in with your password.")
        if not verify_signature(_cose_from_json(key["cose"]), signature, auth_raw + hashlib.sha256(client).digest()):
            raise PasskeyError("That passkey did not check out.")
        new_count = auth["sign_count"]
        if new_count and key.get("count") and new_count <= key["count"]:
            raise PasskeyError("This passkey looks copied, so it was refused. Sign in with your password and remove it.")

        def change(data):
            for k in (data.get(username) or {}).get("keys", []):
                if k["id"] == key["id"]:
                    k["count"], k["used"] = new_count, int(time.time())
        self._edit(change)
        return username
