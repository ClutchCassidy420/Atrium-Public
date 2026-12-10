/**
 * Sign-in page: "Sign in with fingerprint" (a passkey, see app/passkeys.py).
 *
 * Shown only when this device can check the person itself (fingerprint or screen lock). The device asks for the
 * fingerprint, signs the server's challenge with a key that never leaves it, and the server checks the signature.
 * The password form above stays as the way in on any other device.
 */
(function () {
  "use strict";
  var box = document.getElementById("passkey-signin");
  var button = document.getElementById("passkey-button");
  var error = document.getElementById("passkey-error");
  if (!box || !button || !window.PublicKeyCredential || !navigator.credentials) return;

  function toBytes(text) {
    var s = text.replace(/-/g, "+").replace(/_/g, "/");
    while (s.length % 4) s += "=";
    var raw = atob(s), out = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out.buffer;
  }
  function toText(buffer) {
    var bytes = new Uint8Array(buffer), s = "";
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }
  function show(message) { error.textContent = message; error.hidden = !message; }
  function send(url, body) {
    return fetch(url, { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) })
      .then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (data) {
          if (!res.ok) throw new Error((data && data.detail) || "Something went wrong. Try again.");
          return data;
        });
      });
  }

  function signIn() {
    show("");
    button.disabled = true;
    send("/login/passkey/options").then(function (opts) {
      var pk = opts.publicKey;
      pk.challenge = toBytes(pk.challenge);
      return navigator.credentials.get({ publicKey: pk }).then(function (cred) {
        if (!cred) throw new Error("No passkey was chosen.");
        var r = cred.response;
        return send("/login/passkey", {
          token: opts.token, id: toText(cred.rawId),
          response: {
            clientDataJSON: toText(r.clientDataJSON), authenticatorData: toText(r.authenticatorData),
            signature: toText(r.signature), userHandle: r.userHandle ? toText(r.userHandle) : null
          }
        });
      });
    }).then(function (done) {
      window.location.assign((done && done.next) || "/");
    }).catch(function (e) {
      button.disabled = false;
      var name = e && e.name;
      if (name === "NotAllowedError" || name === "AbortError") show("Cancelled, or no passkey for this site on this device. Add one in Settings after signing in with your password.");
      else show((e && e.message) || "That did not work. Sign in with your password.");
    });
  }

  var check = window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable;
  (check ? check.call(window.PublicKeyCredential) : Promise.resolve(false)).then(function (ok) {
    if (!ok) return;
    box.hidden = false;
    button.addEventListener("click", signIn);
  }).catch(function () { /* no fingerprint or screen lock here: the password form is the way in */ });
})();
