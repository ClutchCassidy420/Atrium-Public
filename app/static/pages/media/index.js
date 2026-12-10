/* Media: browse and play what is on your own Jellyfin or Emby server. Each person connects their own server with their own sign-in there;
   the token stays on the Atrium server, and pictures and playback come through it. Talks to the app only through /api/media
   (see app/media_backend.py).
   Layout: a header with search and one pill per library; a home page with a "continue watching" banner and scrolling rows; a music
   library laid out like a music player (a "Your Library" panel, album, playlist and artist pages with track lists); and a player bar
   at the bottom with shuffle, repeat, a seek bar and volume, which keeps playing while you browse. */
(function () {
  "use strict";
  var SDK = window.__HERMES_PLUGIN_SDK__, REG = window.__HERMES_PLUGINS__, UI = window.__APP_UI__;
  if (!SDK || !REG || !UI) return;
  var h = UI.h, useState = SDK.hooks.useState, useEffect = SDK.hooks.useEffect, useRef = SDK.hooks.useRef;
  var API = "/api/media", JSONH = { "Content-Type": "application/json" }, VOLUME_KEY = "atrium.media.volume";
  var enc = encodeURIComponent;

  function errText(e) { var m = String((e && e.message) || e || "Something went wrong"), i = m.indexOf("{"); if (i >= 0) { try { var j = JSON.parse(m.slice(i)); if (j && typeof j.detail === "string") return j.detail; } catch (x) { /* plain */ } } return m.replace(/^\d+:\s*/, ""); }
  function S(sid, path) { return API + "/servers/" + enc(sid) + path; }
  /* an item's picture, through this server; a song without its own picture uses its album's */
  function pic(sid, it, size) { return S(sid, "/image/" + enc(it.image || it.id) + (size ? "?size=" + size : "")); }
  function isAudio(it) { return it.media === "audio" || it.type === "Audio"; }
  var MUSIC_TYPES = { MusicAlbum: 1, MusicArtist: 1, Playlist: 1, Audio: 1, Favorites: 1, Songs: 1 };
  var FAVORITES = { id: "favorites", type: "Favorites", name: "Favorites" }, ALL_SONGS = { id: "songs", type: "Songs", name: "All songs" };
  function isMusic(it) { return !!MUSIC_TYPES[it.type] || it.collection === "music"; }
  /* the picture shape that suits the item: episodes and clips are wide, music is square, everything else is a poster */
  function shape(it) { var t = it.type; return t === "Episode" || t === "Video" || t === "MusicVideo" ? "wide" : isMusic(it) ? "square" : "poster"; }
  function sub(it) {
    var bits = [];
    if (it.type === "Episode") bits.push((it.series ? it.series + " " : "") + (it.season != null && it.episode != null ? "S" + it.season + "E" + it.episode : ""));
    else if (it.type === "Audio") bits.push(it.artist || it.album);
    else if (it.type === "MusicAlbum") bits.push(it.artist);
    if (it.year && it.type !== "Episode") bits.push(it.year);
    if (it.minutes && !it.folder) bits.push(it.minutes + " min");
    return bits.filter(Boolean).join(" · ");
  }
  function cardSub(it) {
    if (it.type === "Favorites") return "Your hearted songs";
    if (it.type === "Songs") return "Every song in your library";
    if (it.type === "MusicArtist") return "Artist";
    if (it.type === "Playlist") return "Playlist" + (it.count ? " · " + it.count + " songs" : "");
    if (it.type === "MusicAlbum") return [it.year, it.artist].filter(Boolean).join(" · ") || "Album";
    if (it.type === "Audio") return it.artist || it.album || "Song";
    return sub(it);
  }
  function clock(sec) {
    sec = Math.max(0, Math.floor(sec || 0));
    var hr = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60;
    return (hr ? hr + ":" + (m < 10 ? "0" : "") : "") + m + ":" + (s < 10 ? "0" : "") + s;
  }
  function runtime(items) {
    var s = 0; items.forEach(function (x) { s += x.seconds || 0; });
    var m = Math.round(s / 60);
    return m >= 60 ? Math.floor(m / 60) + " hr " + (m % 60) + " min" : m + " min";
  }
  function greeting() { var hr = new Date().getHours(); return hr >= 5 && hr < 12 ? "Good morning" : hr >= 12 && hr < 18 ? "Good afternoon" : "Good evening"; }
  function tracksOf(sid, it) {
    var url = it.type === "Favorites" ? S(sid, "/music?kind=favorites&limit=2000")
      : it.type === "MusicArtist" ? S(sid, "/music?kind=top&limit=20&artist=" + enc(it.id))
      : S(sid, "/music?kind=tracks&parent=" + enc(it.id) + (it.type === "Playlist" ? "&order=list" : ""));
    return SDK.fetchJSON(url).then(function (r) { return ((r && r.items) || []).filter(isAudio); });
  }

  /* ---- icons: one stroke family, drawn here so nothing is fetched ------------------------------------------------ */
  var ICONS = {
    play: [1, "M8 5.14v13.72a1 1 0 0 0 1.5.86l11-6.86a1 1 0 0 0 0-1.72l-11-6.86A1 1 0 0 0 8 5.14z"],
    pause: [1, "M6 4h4v16H6zM14 4h4v16h-4z"],
    prev: [1, "M5 5h2.5v14H5zM20 6.2v11.6a1 1 0 0 1-1.5.86l-9-5.8a1 1 0 0 1 0-1.72l9-5.8A1 1 0 0 1 20 6.2z"],
    next: [1, "M16.5 5H19v14h-2.5zM4 6.2v11.6a1 1 0 0 0 1.5.86l9-5.8a1 1 0 0 0 0-1.72l-9-5.8A1 1 0 0 0 4 6.2z"],
    shuffle: [0, "M16 3h5v5M4 20 21 3M21 16v5h-5M15 15l6 6M4 4l5 5"],
    repeat: [0, "M17 2l4 4-4 4M3 11v-1a4 4 0 0 1 4-4h14M7 22l-4-4 4-4M21 13v1a4 4 0 0 1-4 4H3"],
    volume: [0, "M11 5 6 9H2v6h4l5 4zM15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14"],
    mute: [0, "M11 5 6 9H2v6h4l5 4zM22 9l-6 6M16 9l6 6"],
    clock: [0, "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5l3 2"],
    search: [0, "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM21 21l-4.3-4.3"],
    x: [0, "M18 6 6 18M6 6l12 12"],
    plus: [0, "M12 5v14M5 12h14"],
    back: [0, "M15 18l-6-6 6-6"],
    home: [0, "M3 11l9-8 9 8M5 10v10h14V10"],
    note: [0, "M9 18V5l12-2v13M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM18 19a3 3 0 1 0 0-6 3 3 0 0 0 0 6z"],
    film: [0, "M4 3h16a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM7 3v18M17 3v18M3 8h4M3 16h4M17 8h4M17 16h4M3 12h18"],
    tv: [0, "M4 7h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2zM17 2l-5 5-5-5"],
    folder: [0, "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"],
    library: [0, "M5 4v16M10 4v16M15 4l4 16"],
    list: [0, "M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"],
    user: [0, "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21a8 8 0 0 1 16 0"],
    disc: [0, "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 14a2 2 0 1 0 0-4 2 2 0 0 0 0 4z"],
    check: [0, "M5 12l5 5L20 7"],
    trash: [0, "M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"],
    dots: [1, "M5 10.3a1.7 1.7 0 1 0 0 3.4 1.7 1.7 0 0 0 0-3.4zM12 10.3a1.7 1.7 0 1 0 0 3.4 1.7 1.7 0 0 0 0-3.4zM19 10.3a1.7 1.7 0 1 0 0 3.4 1.7 1.7 0 0 0 0-3.4z"],
    heart: [0, "M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7z"]
  };
  function Icon(p) {
    var d = ICONS[p.name] || ICONS.note, size = p.size || 20;
    return h("svg", { className: "md-ic" + (p.className ? " " + p.className : ""), viewBox: "0 0 24 24", width: size, height: size, "aria-hidden": "true", focusable: "false",
      fill: d[0] || p.fill ? "currentColor" : "none", stroke: d[0] ? "none" : "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round" }, h("path", { d: d[1] }));
  }
  function itemIcon(it) {
    return it.type === "Favorites" ? "heart" : it.type === "Songs" ? "note" : it.type === "MusicArtist" ? "user" : it.type === "Playlist" || it.collection === "playlists" ? "list" : isMusic(it) ? (it.type === "MusicAlbum" ? "disc" : "note")
      : it.collection === "tvshows" || it.type === "Series" || it.type === "Episode" ? "tv" : it.collection === "movies" || it.type === "Movie" ? "film" : it.folder ? "folder" : "film";
  }
  function Art(p) {
    var it = p.item;
    if (it.type === "Favorites") return h("span", { className: "md-ph md-ph-fav", "aria-hidden": "true" }, h(Icon, { name: "heart", fill: true, size: p.glyph || 32 }));
    if (it.type === "Songs") return h("span", { className: "md-ph md-ph-songs", "aria-hidden": "true" }, h(Icon, { name: "note", size: p.glyph || 32 }));
    return it.has_image ? h("img", { src: pic(p.sid, it, p.size), alt: "", loading: "lazy", decoding: "async" })
      : h("span", { className: "md-ph", "aria-hidden": "true" }, h(Icon, { name: itemIcon(it), size: p.glyph || 32 }));
  }
  /* three bars that bounce while a song plays (still when reduced motion is asked for) */
  /* the heart: adds a song to Favorites on your media server, or takes it off */
  function Heart(p) {
    var P = p.player, on = P.isFav(p.item);
    return h("button", { type: "button", className: "md-heart" + (on ? " md-on" : "") + (p.className ? " " + p.className : ""), "aria-pressed": on ? "true" : "false",
      "aria-label": (on ? "Remove " : "Add ") + p.item.name + (on ? " from Favorites" : " to Favorites"), title: on ? "Remove from Favorites" : "Add to Favorites",
      onClick: function (e) { e.stopPropagation(); P.toggleFav(p.sid, p.item); } }, h(Icon, { name: "heart", fill: on, size: p.size || 18 }));
  }
  /* the "…" menu on a song: favorite, go to its album or artist, and (when the media server allows this account) delete it */
  function TrackMenu(p) {
    var K = UI.kit, t = p.item, P = p.player;
    var o = useState(false), open = o[0], setOpen = o[1], c = useState(false), asking = c[0], setAsking = c[1], u = useState(false), up = u[0], setUp = u[1];
    var box = useRef(null), btn = useRef(null);
    useEffect(function () {
      if (!open) return;
      var first = box.current && box.current.querySelector("[role=menuitem]");
      if (first) first.focus();
      function away(e) { if (box.current && !box.current.contains(e.target)) setOpen(false); }
      function key(e) {
        if (e.key === "Escape") { e.preventDefault(); setOpen(false); if (btn.current) btn.current.focus(); return; }
        if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
        var all = [].slice.call(box.current.querySelectorAll("[role=menuitem]")), i = all.indexOf(document.activeElement);
        e.preventDefault();
        var next = all[(i + (e.key === "ArrowDown" ? 1 : -1) + all.length) % all.length];
        if (next) next.focus();
      }
      document.addEventListener("mousedown", away); document.addEventListener("keydown", key);
      return function () { document.removeEventListener("mousedown", away); document.removeEventListener("keydown", key); };
    }, [open]);
    function pick(fn) { return function (e) { e.stopPropagation(); setOpen(false); fn(); }; }
    function item(key, icon, label, fn, cls, fill) {
      return h("button", { key: key, type: "button", role: "menuitem", className: "md-menu-item" + (cls ? " " + cls : ""), onClick: pick(fn) }, h(Icon, { name: icon, size: 16, fill: fill }), h("span", null, label));
    }
    var fav = P.isFav(t), items = [item("f", "heart", fav ? "Remove from Favorites" : "Add to Favorites", function () { P.toggleFav(p.sid, t); }, "", fav)];
    if (t.album_id && !p.inAlbum) items.push(item("al", "disc", "Go to album", function () { p.onOpen({ id: t.album_id, type: "MusicAlbum", name: t.album || "Album", image: t.image, has_image: t.has_image }); }));
    if (t.artist_id) items.push(item("ar", "user", "Go to artist", function () { p.onOpen({ id: t.artist_id, type: "MusicArtist", name: t.artist || "Artist" }); }));
    if (p.canDelete) items.push(item("d", "trash", "Delete from server", function () { setAsking(true); }, "md-menu-danger"));
    function toggle(e) {
      e.stopPropagation();
      if (!open && btn.current && btn.current.getBoundingClientRect) setUp(btn.current.getBoundingClientRect().bottom > window.innerHeight - 260);
      setOpen(!open);
    }
    return h("span", { className: "md-menu", ref: box, onClick: function (e) { e.stopPropagation(); } },
      h("button", { ref: btn, type: "button", className: "md-iconbtn md-more-btn", "aria-label": "More options for " + t.name, "aria-haspopup": "menu", "aria-expanded": open ? "true" : "false", onClick: toggle }, h(Icon, { name: "dots", size: 18 })),
      open ? h("div", { className: "md-menu-pop" + (up ? " md-up" : ""), role: "menu", "aria-label": t.name }, items) : null,
      asking ? h(K.ConfirmDialog, { open: true, danger: true, title: "Delete \u201c" + t.name + "\u201d?", confirmLabel: "Delete", onClose: function () { setAsking(false); }, onConfirm: function () { return P.removeSong(p.sid, t); } },
        h("p", null, "This deletes the song\u2019s file from your media server" + (t.artist ? " (" + t.name + " by " + t.artist + ")" : "") + ". It cannot be undone, and the song disappears from every app that uses that server.")) : null);
  }
  function Eq() { return h("span", { className: "md-eq", "aria-hidden": "true" }, h("i"), h("i"), h("i")); }

  /* A dark tint taken from a cover, for the band behind an album or artist header. Kept dark so white text stays readable. */
  function useTint(src) {
    var s = useState(""), tint = s[0], setTint = s[1];
    useEffect(function () {
      setTint("");
      if (!src || typeof window.Image !== "function") return;
      var alive = true, im = new window.Image();
      im.onload = function () {
        try {
          var c = document.createElement("canvas"), x = c.getContext && c.getContext("2d");
          if (!x) return;
          c.width = c.height = 12; x.drawImage(im, 0, 0, 12, 12);
          var d = x.getImageData(0, 0, 12, 12).data, r = 0, g = 0, b = 0, n = 0;
          for (var i = 0; i < d.length; i += 4) { r += d[i]; g += d[i + 1]; b += d[i + 2]; n++; }
          r /= n; g /= n; b /= n;
          var k = Math.min(1.6, 118 / Math.max(r, g, b, 1));
          if (alive) setTint("rgb(" + Math.round(r * k) + "," + Math.round(g * k) + "," + Math.round(b * k) + ")");
        } catch (e) { /* a picture the canvas cannot read: keep the theme colour */ }
      };
      im.src = src;
      return function () { alive = false; };
    }, [src]);
    return tint;
  }

  /* ---- connect ------------------------------------------------------------------------------------------------ */
  function Connect(props) {
    var K = UI.kit, kinds = props.info.kinds || [];
    var shared = props.info.shared;          // a server the owner offers to everyone: pick it, then only your own user name and password
    var s = useState({ kind: kinds.length ? kinds[0].id : "jellyfin", url: "", username: "", password: "", label: "", shared: !!shared }), f = s[0], setF = s[1];
    var b = useState(false), busy = b[0], setBusy = b[1], e = useState(""), err = e[0], setErr = e[1];
    function set(k, v) { var n = Object.assign({}, f); n[k] = v; setF(n); }
    function submit(ev) {
      ev.preventDefault(); setBusy(true); setErr("");
      var body = f.shared ? { shared: true, username: f.username.trim(), password: f.password, label: f.label.trim() }
        : { kind: f.kind, url: f.url.trim(), username: f.username.trim(), password: f.password, label: f.label.trim() };
      SDK.fetchJSON(API + "/servers", { method: "POST", headers: JSONH, body: JSON.stringify(body) })
        .then(function (r) { setF(Object.assign({}, f, { password: "" })); props.done(r && r.server ? r.server.id : ""); }, function (x) { setBusy(false); setErr(errText(x)); });
    }
    function field(label, key, opts) {
      return h(K.Field, { label: label, required: !opts.optional, hint: opts.hint }, function (ip) {
        return h("input", Object.assign({}, ip, { className: "hm-input", type: opts.type || "text", autoComplete: opts.type === "password" ? "off" : "on", maxLength: opts.max || 200, required: !opts.optional, value: f[key], onChange: function (x) { set(key, x.target.value); } }));
      });
    }
    return h("div", { className: "md" }, h("h1", { className: "md-title" }, "Media"),
      h("form", { className: "hm-card md-connect", onSubmit: submit },
        h("h2", null, props.adding ? "Add another server" : "Connect your media server"),
        h("p", { className: "hm-sub" }, "Browse and play your own library here. Use the name and password you sign in with on that server. The password is used once and is not saved; Atrium keeps only a sign-in token, encrypted on this server."),
        err ? h(K.Alert, { tone: "danger" }, err) : null,
        shared ? h(K.Field, { label: "Server" }, function (ip) {
          return h("select", Object.assign({}, ip, { className: "hm-select", value: f.shared ? "shared" : "other", onChange: function (x) { set("shared", x.target.value === "shared"); } }),
            h("option", { value: "shared" }, shared.name), h("option", { value: "other" }, "Another server (enter its address)"));
        }) : null,
        f.shared ? null : h(K.Field, { label: "Server type" }, function (ip) {
          return h("select", Object.assign({}, ip, { className: "hm-select", value: f.kind, onChange: function (x) { set("kind", x.target.value); } }),
            kinds.map(function (k) { return h("option", { key: k.id, value: k.id }, k.label); }));
        }),
        f.shared ? null : field("Server address", "url", { hint: props.info.local_ok ? "Such as https://media.example.com, or http://192.168.1.20:8096 for a server on your network." : "Its public https address, such as https://media.example.com.", max: 300 }),
        field("User name", "username", { max: 128 }),
        field("Password", "password", { type: "password", max: 512 }),
        f.shared ? null : field("Name for this server (optional)", "label", { optional: true, max: 60 }),
        h("div", { className: "md-row" }, h(K.Button, { type: "submit", variant: "primary", loading: busy }, "Connect"),
          props.onCancel ? h(K.Button, { variant: "ghost", disabled: busy, onClick: props.onCancel }, "Cancel") : null)));
  }

  /* ---- films and shows: tiles and rows -------------------------------------------------------------------------- */
  function Tile(p) {
    var it = p.item;
    return h("button", { type: "button", className: "md-tile md-s-" + shape(it), onClick: function () { p.onOpen(it, p.queue); } },
      h("span", { className: "md-art" }, h(Art, { item: it, sid: p.sid }),
        it.progress ? h("span", { className: "md-bar", style: { width: it.progress + "%" } }) : null,
        it.played ? h("span", { className: "md-seen", title: "Watched" }, h(Icon, { name: "check", size: 14 }), h("span", { className: "kit-sr" }, "Watched")) : null),
      h("span", { className: "md-name" }, it.name), h("span", { className: "md-sub" }, sub(it)));
  }
  function Row(p) {
    if (!p.items || !p.items.length) return null;
    return h("section", { className: "md-section" }, h("h2", { className: "md-h2" }, p.title),
      h("div", { className: "md-rail" }, p.items.map(function (it) { return h(Tile, { key: it.id, item: it, sid: p.sid, queue: p.items, onOpen: p.onOpen }); })));
  }

  /* ---- music: cards, shelves and track lists --------------------------------------------------------------------- */
  function canPlay(it) { return isAudio(it) || it.type === "MusicAlbum" || it.type === "Playlist" || it.type === "MusicArtist"; }
  function Fab(p) {
    return h("button", { type: "button", className: "md-fab" + (p.className ? " " + p.className : "") + (p.on ? " md-on" : ""), "aria-label": (p.on ? "Pause " : "Play ") + p.label,
      onClick: function (e) { e.stopPropagation(); p.onClick(); } }, h(Icon, { name: p.on ? "pause" : "play", size: p.size || 22 }));
  }
  function Card(p) {
    var it = p.item, P = p.player, round = it.type === "MusicArtist";
    var on = !!(P.now && !P.paused && (P.now.ctx === it.id || (P.item && P.item.id === it.id)));
    return h("div", { className: "md-card" + (round ? " md-card-round" : "") },
      h("button", { type: "button", className: "md-card-hit", "aria-label": it.name + ", " + cardSub(it), onClick: function () { p.onOpen(it, p.queue); } }),
      h("span", { className: "md-card-art" }, h(Art, { item: it, sid: p.sid, glyph: 40 }),
        canPlay(it) ? h(Fab, { className: "md-card-fab", on: on, label: it.name, onClick: function () { p.onPlay(it, p.queue); } }) : null),
      h("span", { className: "md-card-name" }, it.name), h("span", { className: "md-card-sub" }, cardSub(it)));
  }
  function Shelf(p) {
    if (!p.items || !p.items.length) return null;
    return h("section", { className: "md-section" }, p.title ? h("h2", { className: "md-h2" }, p.title) : null,
      h("div", { className: p.grid ? "md-cards" : "md-rail md-rail-cards" }, p.items.map(function (it, i) {
        return h(Card, { key: it.id + ":" + i, item: it, sid: p.sid, queue: p.items, player: p.player, onOpen: p.onOpen, onPlay: p.onPlay });
      })));
  }
  /* what a card's play button does: a song plays with its neighbours; an album, playlist or artist plays all of its songs */
  function playerFor(sid, P) {
    return function (it, queue) { if (isAudio(it)) P.play(sid, it, queue || [it], ""); else P.playCollection(sid, it); };
  }

  function TrackTable(p) {
    var P = p.player, cur = P.item && P.now && P.now.sid === p.sid ? P.item.id : "";
    var rows = p.items.filter(function (t) { return !P.isGone(t); });
    return h("div", { className: "md-tt" + (p.showAlbum ? " md-tt-wide" : "") },
      h("div", { className: "md-tt-head", "aria-hidden": "true" }, h("span", { className: "md-tno" }, "#"), h("span", null, "Title"),
        p.showAlbum ? h("span", { className: "md-tt-album" }, "Album") : null, h("span", null), h("span", { className: "md-tt-dur" }, h(Icon, { name: "clock", size: 16 })), h("span", null)),
      h("ol", { className: "md-tt-list", "aria-label": p.label || "Songs" }, rows.map(function (t, i) {
        var on = cur === t.id, sounding = on && !P.paused;
        function start() { if (on) P.toggle(); else P.play(p.sid, t, rows, p.ctx || ""); }
        function link(target) { return function (e) { e.stopPropagation(); p.onOpen(target); }; }
        return h("li", { key: t.id + ":" + i, className: "md-track" + (on ? " md-now" : ""),
            onClick: function (e) { if (!(e.target.closest && e.target.closest("button"))) start(); },
            onDoubleClick: function (e) { e.preventDefault(); } },
          h("span", { className: "md-tno" }, sounding ? h(Eq) : h("span", { className: "md-tno-n" }, String(p.trackNo && t.episode ? t.episode : i + 1)),
            h("button", { type: "button", className: "md-tno-play", "aria-label": (sounding ? "Pause " : "Play ") + t.name, onClick: start }, h(Icon, { name: sounding ? "pause" : "play", size: 16 }))),
          h("span", { className: "md-tt-title" },
            p.showArt ? h("span", { className: "md-tt-art" }, h(Art, { item: t, sid: p.sid, size: 120, glyph: 18 })) : null,
            h("span", { className: "md-tt-text" }, h("span", { className: "md-tt-name" }, t.name),
              t.artist && !p.hideArtist ? (t.artist_id ? h("button", { type: "button", className: "md-link md-tt-sub", onClick: link({ id: t.artist_id, type: "MusicArtist", name: t.artist }) }, t.artist)
                : h("span", { className: "md-tt-sub" }, t.artist)) : null)),
          p.showAlbum ? h("span", { className: "md-tt-album" }, t.album ? (t.album_id ? h("button", { type: "button", className: "md-link", onClick: link({ id: t.album_id, type: "MusicAlbum", name: t.album, image: t.image, has_image: t.has_image }) }, t.album) : t.album) : "") : null,
          h("span", { className: "md-tt-fav" }, h(Heart, { item: t, sid: p.sid, player: P, size: 18 })),
          h("span", { className: "md-tt-dur" }, t.seconds ? clock(t.seconds) : t.minutes ? t.minutes + " min" : ""),
          h("span", { className: "md-tt-more" }, h(TrackMenu, { item: t, sid: p.sid, player: P, onOpen: p.onOpen, canDelete: p.canDelete, inAlbum: p.trackNo })));
      })));
  }

  /* ---- music: pages ---------------------------------------------------------------------------------------------- */
  function QuickPicks(p) {
    if (!p.items.length) return null;
    var P = p.player;
    return h("div", { className: "md-quick" }, p.items.map(function (it) {
      var on = !!(P.now && !P.paused && P.now.ctx === it.id);
      return h("div", { key: it.id, className: "md-qp" + (on ? " md-now" : "") },
        h("button", { type: "button", className: "md-card-hit", "aria-label": it.name, onClick: function () { p.onOpen(it); } }),
        h("span", { className: "md-qp-art" }, h(Art, { item: it, sid: p.sid, size: 160, glyph: 22 })),
        h("span", { className: "md-qp-name" }, it.name),
        h(Fab, { className: "md-qp-fab", size: 18, on: on, label: it.name, onClick: function () { P.playCollection(p.sid, it); } }));
    }));
  }
  function MusicHome(p) {
    var K = UI.kit, sid = p.sid, lib = p.lib ? "&library=" + enc(p.lib.id) : "";
    var played = K.useAsync(function () { return SDK.fetchJSON(S(sid, "/music?kind=played&limit=40" + lib)); }, [sid, lib]);
    var recent = K.useAsync(function () { return SDK.fetchJSON(S(sid, "/music?kind=recent&limit=16" + lib)); }, [sid, lib]);
    var lists = K.useAsync(function () { return SDK.fetchJSON(S(sid, "/music?kind=playlists&limit=16")); }, [sid]);
    var artists = K.useAsync(function () { return SDK.fetchJSON(S(sid, "/music?kind=artists&limit=16" + lib)); }, [sid, lib]);
    function items(st) { return st.data && st.data.items ? st.data.items : []; }
    /* quick picks: the albums you played last, topped up with new ones */
    var seen = {}, picks = [FAVORITES, ALL_SONGS];
    items(played).forEach(function (t) { if (t.album_id && !seen[t.album_id] && picks.length < 8) { seen[t.album_id] = 1; picks.push({ id: t.album_id, type: "MusicAlbum", name: t.album || t.name, artist: t.artist, image: t.image, has_image: t.has_image }); } });
    items(recent).forEach(function (a) { if (!seen[a.id] && picks.length < 8) { seen[a.id] = 1; picks.push(a); } });
    var loading = played.status === "loading" && recent.status === "loading";
    var empty = !loading && picks.length < 3 && !items(lists).length && !items(artists).length;
    var common = { sid: sid, player: p.player, onOpen: p.onOpen, onPlay: playerFor(sid, p.player) };
    return h("div", { className: "md-mpage" },
      h("header", { className: "md-mh md-mh-home" }, h("h2", { className: "md-greet" }, greeting())),
      h("div", { className: "md-mbody" },
        loading ? h(K.Skeleton, { lines: 4 }) : null,
        empty ? h(K.EmptyState, { icon: h(Icon, { name: "note", size: 32 }), title: "No music yet", description: "Add some to this library on your media server." }) : null,
        empty ? null : h(QuickPicks, { items: picks, sid: sid, player: p.player, onOpen: p.onOpen }),
        h(Shelf, Object.assign({ title: "Recently played", items: items(played).slice(0, 16) }, common)),
        h(Shelf, Object.assign({ title: "New albums", items: items(recent) }, common)),
        h(Shelf, Object.assign({ title: "Your playlists", items: items(lists) }, common)),
        h(Shelf, Object.assign({ title: "Artists", items: items(artists) }, common))));
  }
  function Collection(p) {
    var K = UI.kit, sid = p.sid, it = p.item, P = p.player, favs = it.type === "Favorites", list = it.type === "Playlist" || favs;
    var info = K.useAsync(function () { return favs ? Promise.resolve(it) : SDK.fetchJSON(S(sid, "/item/" + enc(it.id))); }, [sid, it.id]);
    var tracks = K.useAsync(function () { return tracksOf(sid, it); }, [sid, it.id]);
    var d = Object.assign({ name: "" }, it, info.data || {}), songs = tracks.data || [];
    if (favs) songs = songs.filter(function (t) { return P.isFav(t); });       // un-hearting a song here takes it off the list
    /* an album with no picture of its own borrows one from its songs, and songs with none show the album's */
    if (!d.has_image) { var withArt = songs.filter(function (t) { return t.has_image; })[0]; if (withArt && !favs) d = Object.assign({}, d, { image: withArt.image || withArt.id, has_image: true }); }
    if (d.has_image && !list) songs = songs.map(function (t) { return t.has_image ? t : Object.assign({}, t, { image: d.image || d.id, has_image: true }); });
    var tint = useTint(d.has_image ? pic(sid, d, 300) : "");
    var on = !!(P.now && P.now.ctx === it.id), sounding = on && !P.paused;
    function playAll(shuffle) {
      if (!songs.length) return;
      if (on && !shuffle) return P.toggle();
      P.play(sid, songs[shuffle ? Math.floor(Math.random() * songs.length) : 0], songs, it.id, !!shuffle);
    }
    var meta = [d.artist ? (d.artist_id ? h("button", { key: "a", type: "button", className: "md-link md-strong", onClick: function () { p.onOpen({ id: d.artist_id, type: "MusicArtist", name: d.artist }); } }, d.artist) : h("strong", { key: "a" }, d.artist)) : null,
      d.year ? h("span", { key: "y" }, String(d.year)) : null,
      songs.length ? h("span", { key: "n" }, songs.length + (songs.length === 1 ? " song, " : " songs, ") + runtime(songs)) : null].filter(Boolean);
    return h("div", { className: "md-mpage", style: tint ? { "--md-tint": tint } : null },
      h("header", { className: "md-mh" },
        h("span", { className: "md-mh-art" }, h(Art, { item: d, sid: sid, size: 600, glyph: 64 })),
        h("div", { className: "md-mh-text" }, h("span", { className: "md-eyebrow" }, list ? "Playlist" : d.type === "MusicAlbum" ? "Album" : "Collection"),
          h("h2", { className: "md-mh-title" + (String(d.name || "").length > 28 ? " md-long" : "") }, d.name),
          d.overview ? h("p", { className: "md-mh-over" }, d.overview) : null,
          h("p", { className: "md-mh-meta" }, meta.map(function (m, i) { return i ? [h("span", { key: "d" + i, "aria-hidden": "true" }, " • "), m] : m; })))),
      h("div", { className: "md-mbody" },
        h("div", { className: "md-actions" },
          h(Fab, { className: "md-fab-lg", size: 26, on: sounding, label: d.name, onClick: function () { playAll(false); } }),
          h("button", { type: "button", className: "md-iconbtn md-iconbtn-lg" + (P.now && P.now.shuffle ? " md-on" : ""), "aria-label": "Shuffle play " + d.name, disabled: !songs.length, onClick: function () { playAll(true); } }, h(Icon, { name: "shuffle", size: 26 }))),
        h(K.AsyncView, { state: tracks, skeleton: h(K.Skeleton, { lines: 6 }), isEmpty: function () { return !songs.length; },
            empty: favs ? h(K.EmptyState, { icon: h(Icon, { name: "heart", size: 32 }), title: "No favorites yet", description: "Tap the heart next to a song to keep it here." }) : h(K.EmptyState, { title: "No songs here" }) },
          function () { return h(TrackTable, { items: songs, sid: sid, player: P, ctx: it.id, onOpen: p.onOpen, canDelete: p.canDelete, showAlbum: list, showArt: list, trackNo: !list, label: d.name }); })));
  }
  function Artist(p) {
    var K = UI.kit, sid = p.sid, it = p.item, P = p.player;
    var info = K.useAsync(function () { return SDK.fetchJSON(S(sid, "/item/" + enc(it.id))); }, [sid, it.id]);
    var top = K.useAsync(function () { return tracksOf(sid, it); }, [sid, it.id]);
    var albums = K.useAsync(function () { return SDK.fetchJSON(S(sid, "/music?kind=albums&limit=60&artist=" + enc(it.id))); }, [sid, it.id]);
    var m = useState(false), more = m[0], setMore = m[1];
    var d = Object.assign({ name: "" }, it, info.data || {}), songs = top.data || [];
    var tint = useTint(d.has_image ? pic(sid, d, 300) : "");
    var on = !!(P.now && P.now.ctx === it.id), sounding = on && !P.paused;
    function playAll(shuffle) {
      if (!songs.length) return;
      if (on && !shuffle) return P.toggle();
      P.play(sid, songs[shuffle ? Math.floor(Math.random() * songs.length) : 0], songs, it.id, !!shuffle);
    }
    return h("div", { className: "md-mpage", style: tint ? { "--md-tint": tint } : null },
      h("header", { className: "md-mh md-mh-artist" },
        h("span", { className: "md-mh-art md-round" }, h(Art, { item: d, sid: sid, size: 600, glyph: 64 })),
        h("div", { className: "md-mh-text" }, h("span", { className: "md-eyebrow" }, "Artist"), h("h2", { className: "md-mh-title" + (String(d.name || "").length > 28 ? " md-long" : "") }, d.name))),
      h("div", { className: "md-mbody" },
        h("div", { className: "md-actions" },
          h(Fab, { className: "md-fab-lg", size: 26, on: sounding, label: d.name, onClick: function () { playAll(false); } }),
          h("button", { type: "button", className: "md-iconbtn md-iconbtn-lg", "aria-label": "Shuffle play " + d.name, disabled: !songs.length, onClick: function () { playAll(true); } }, h(Icon, { name: "shuffle", size: 26 }))),
        songs.length ? h("section", { className: "md-section" }, h("h2", { className: "md-h2" }, "Popular"),
          h(TrackTable, { items: songs.slice(0, more ? 10 : 5), sid: sid, player: P, ctx: it.id, onOpen: p.onOpen, canDelete: p.canDelete, showArt: true, hideArtist: true, label: "Popular" }),
          songs.length > 5 ? h("button", { type: "button", className: "md-more", onClick: function () { setMore(!more); } }, more ? "Show less" : "See more") : null) : null,
        h(Shelf, { title: "Albums", grid: true, items: albums.data ? albums.data.items : [], sid: sid, player: P, onOpen: p.onOpen, onPlay: playerFor(sid, P) })));
  }
  /* every song in the library, a hundred at a time (more load as you scroll), with a search and a sort */
  function AllSongs(p) {
    var K = UI.kit, sid = p.sid, P = p.player, lib = p.lib ? "&library=" + enc(p.lib.id) : "";
    var f = useState(""), filter = f[0], setFilter = f[1], term = K.useDebounce(filter, 350).trim();
    var o = useState("name"), sort = o[0], setSort = o[1];
    var st = useState({ items: [], total: null, loading: true, error: "" }), data = st[0], setData = st[1];
    var gen = useRef(0), end = useRef(null);
    function load(from, fresh) {
      var mine = fresh ? ++gen.current : gen.current;
      setData(function (d) { return Object.assign({}, fresh ? { items: [], total: null } : d, { loading: true, error: "" }); });
      SDK.fetchJSON(S(sid, "/music?kind=songs&limit=100&start=" + from + lib + (term ? "&q=" + enc(term) : "") + (sort === "recent" ? "&sort=recent" : "")))
        .then(function (r) { if (mine === gen.current) setData(function (d) { return { items: (fresh ? [] : d.items).concat((r && r.items) || []), total: r && r.total != null ? r.total : null, loading: false, error: "" }; }); },
          function (x) { if (mine === gen.current) setData(function (d) { return Object.assign({}, d, { loading: false, error: errText(x) }); }); });
    }
    useEffect(function () { load(0, true); }, [sid, lib, term, sort]);
    var more = !data.loading && !data.error && (data.total == null ? false : data.items.length < data.total);
    useEffect(function () {
      if (!more || !end.current || typeof window.IntersectionObserver !== "function") return;
      var seen = new window.IntersectionObserver(function (e) { if (e[0] && e[0].isIntersecting) load(data.items.length, false); }, { rootMargin: "400px" });
      seen.observe(end.current);
      return function () { seen.disconnect(); };
    }, [more, data.items.length]);
    var songs = data.items.filter(function (t) { return !P.isGone(t); });
    var on = !!(P.now && P.now.ctx === "songs"), sounding = on && !P.paused;
    function playAll(shuffle) {
      if (!songs.length) return;
      if (on && !shuffle) return P.toggle();
      P.play(sid, songs[shuffle ? Math.floor(Math.random() * songs.length) : 0], songs, "songs", !!shuffle);
    }
    var count = data.total == null ? "" : (term ? data.total + (data.total === 1 ? " match" : " matches") : data.total.toLocaleString() + " songs");
    return h("div", { className: "md-mpage" },
      h("header", { className: "md-mh" },
        h("span", { className: "md-mh-art" }, h(Art, { item: ALL_SONGS, sid: sid, glyph: 64 })),
        h("div", { className: "md-mh-text" }, h("span", { className: "md-eyebrow" }, "Library"), h("h2", { className: "md-mh-title" }, "All songs"),
          h("p", { className: "md-mh-meta" }, count))),
      h("div", { className: "md-mbody" },
        h("div", { className: "md-actions md-actions-wrap" },
          h(Fab, { className: "md-fab-lg", size: 26, on: sounding, label: "All songs", onClick: function () { playAll(false); } }),
          h("button", { type: "button", className: "md-iconbtn md-iconbtn-lg", "aria-label": "Shuffle play all songs", disabled: !songs.length, onClick: function () { playAll(true); } }, h(Icon, { name: "shuffle", size: 26 })),
          h("span", { className: "md-actions-gap" }),
          h("label", { className: "md-side-filter md-songs-filter" }, h(Icon, { name: "search", size: 16 }), h("span", { className: "kit-sr" }, "Search all songs"),
            h("input", { type: "search", placeholder: "Search songs", maxLength: 100, value: filter, onChange: function (x) { setFilter(x.target.value); } })),
          h("label", { className: "md-sort" }, h("span", { className: "kit-sr" }, "Sort songs"),
            h("select", { className: "hm-select", value: sort, onChange: function (x) { setSort(x.target.value); } },
              h("option", { value: "name" }, "Title A–Z"), h("option", { value: "recent" }, "Recently added")))),
        data.error && !songs.length ? h(K.Alert, { tone: "danger", action: h(K.Button, { size: "sm", onClick: function () { load(0, true); } }, "Try again") }, data.error)
          : !songs.length && !data.loading ? h(K.EmptyState, { icon: h(Icon, { name: term ? "search" : "note", size: 32 }), title: term ? "No songs match" : "No songs yet" })
            : h(TrackTable, { items: songs, sid: sid, player: P, ctx: "songs", onOpen: p.onOpen, canDelete: p.canDelete, showAlbum: true, showArt: true, label: "All songs" }),
        data.loading ? h("div", { className: "md-loadmore" }, h(K.Skeleton, { lines: 3 })) : null,
        data.error && songs.length ? h(K.Alert, { tone: "danger", action: h(K.Button, { size: "sm", onClick: function () { load(data.items.length, false); } }, "Try again") }, data.error) : null,
        more ? h("div", { ref: end, className: "md-loadmore" }, h("button", { type: "button", className: "md-textbtn", onClick: function () { load(data.items.length, false); } },
          "Load more (" + (data.total - data.items.length).toLocaleString() + " left)")) : null));
  }

  /* "Your Library": playlists, albums or artists in one list down the side */
  var SHELVES = [["playlists", "Playlists"], ["albums", "Albums"], ["artists", "Artists"]];
  function LibPanel(p) {
    var K = UI.kit, sid = p.sid, lib = p.lib && p.shelf !== "playlists" ? "&library=" + enc(p.lib.id) : "";
    var list = K.useAsync(function () { return SDK.fetchJSON(S(sid, "/music?kind=" + p.shelf + "&limit=200" + lib)); }, [sid, p.shelf, lib]);
    var f = useState(""), filter = f[0], setFilter = f[1];
    var P = p.player, items = (list.data && list.data.items) || [], needle = filter.trim().toLowerCase();
    if (needle) items = items.filter(function (x) { return (x.name + " " + (x.artist || "")).toLowerCase().indexOf(needle) >= 0; });
    return h("aside", { className: "md-side", "aria-label": "Your Library" },
      h("div", { className: "md-side-head" }, h(Icon, { name: "library", size: 22 }), h("h2", null, "Your Library")),
      h("div", { className: "md-side-pills", role: "group", "aria-label": "Show" }, SHELVES.map(function (s) {
        return h("button", { key: s[0], type: "button", className: "md-pill md-pill-sm" + (p.shelf === s[0] ? " md-on" : ""), "aria-pressed": p.shelf === s[0] ? "true" : "false", onClick: function () { setFilter(""); p.setShelf(s[0]); } }, s[1]);
      })),
      h("label", { className: "md-side-filter" }, h(Icon, { name: "search", size: 16 }), h("span", { className: "kit-sr" }, "Filter Your Library"),
        h("input", { type: "search", placeholder: "Filter", maxLength: 80, value: filter, onChange: function (x) { setFilter(x.target.value); } })),
      h("div", { className: "md-side-list" },
        list.status === "loading" && !list.data ? h(K.Skeleton, { lines: 6 }) : list.status === "error" ? h("p", { className: "hm-fine" }, errText(list.error))
          : h("ul", null, [FAVORITES, ALL_SONGS].filter(function (x) { return !needle || x.name.toLowerCase().indexOf(needle) >= 0; }).concat(items).map(function (it) {
              var active = p.current === it.id, sounding = !!(P.now && !P.paused && P.now.ctx === it.id);
              return h("li", { key: it.id }, h("button", { type: "button", className: "md-side-item" + (active ? " md-active" : "") + (sounding ? " md-now" : ""), "aria-current": active ? "page" : undefined, onClick: function () { p.onOpen(it); } },
                h("span", { className: "md-side-art" + (it.type === "MusicArtist" ? " md-round" : "") }, h(Art, { item: it, sid: sid, size: 120, glyph: 20 })),
                h("span", { className: "md-side-text" }, h("span", { className: "md-side-name" }, it.name), h("span", { className: "md-side-sub" }, cardSub(it))),
                sounding ? h(Icon, { name: "volume", size: 16, className: "md-side-on" }) : null));
            }), !items.length ? h("li", { key: "none", className: "hm-fine md-side-empty" }, needle ? "Nothing else matches." : "No " + p.shelf + " yet.") : null)));
  }
  function MusicView(p) {
    var v = p.view, common = { sid: p.sid, player: p.player, onOpen: p.onOpen, canDelete: p.canDelete };
    var page = v.page === "songs" ? h(AllSongs, Object.assign({ key: "songs", lib: v.lib }, common))
      : v.page === "artist" ? h(Artist, Object.assign({ key: "ar" + v.item.id, item: v.item }, common))
      : v.page === "collection" ? h(Collection, Object.assign({ key: "co" + v.item.id, item: v.item }, common))
        : h(MusicHome, Object.assign({ key: "home", lib: v.lib }, common));
    return h("div", { className: "md-music" },
      h(LibPanel, Object.assign({ lib: v.lib, shelf: p.shelf, setShelf: p.setShelf, current: v.page !== "home" ? v.item.id : "" }, common)),
      h("div", { className: "md-mmain" }, page));
  }

  /* ---- films and shows: details and the video player ------------------------------------------------------------- */
  function Player(p) {
    var K = UI.kit, it = p.item, audio = isAudio(it);
    var a = useState(it.play === "convert" ? "convert" : "direct"), mode = a[0], setMode = a[1], b = useState(""), note = b[0], setNote = b[1];
    var src = S(p.sid, "/stream/" + enc(it.id) + "?mode=" + mode + "&kind=" + (audio ? "audio" : "video"));
    function failed() { if (mode === "direct") { setNote("Your browser could not play this file as it is. Trying a converted copy…"); setMode("convert"); } else setNote("This could not be played. Open it in your media server's own app."); }
    function ended() { SDK.fetchJSON(S(p.sid, "/played/" + enc(it.id)), { method: "POST" }).catch(function () { /* marking it watched is optional */ }); }
    return h("div", { className: "md-player" }, note ? h(K.Alert, { tone: "info" }, note) : null,
      h(audio ? "audio" : "video", { key: mode, className: "md-media", controls: true, autoPlay: true, preload: "metadata", src: src, onError: failed, onEnded: ended }),
      mode === "convert" ? h("p", { className: "hm-fine" }, "Playing a converted copy: it can start slowly and cannot be skipped ahead.") : null);
  }
  function Detail(p) {
    var K = UI.kit, it = p.item, st = K.useAsync(function () { return SDK.fetchJSON(S(p.sid, "/item/" + enc(it.id))); }, [it.id]);
    var a = useState(!!it.autoplay), play = a[0], setPlay = a[1];
    var d = st.data || it;
    return h(K.Dialog, { open: true, onClose: p.onClose, title: it.name, footer: h(K.Button, { onClick: p.onClose }, "Close") },
      st.status === "error" ? h(K.Alert, { tone: "danger" }, errText(st.error)) : null,
      play && st.data ? h(Player, { sid: p.sid, item: st.data }) : h("div", { className: "md-detail" },
        h("div", { className: "md-poster" }, h(Art, { item: it, sid: p.sid, size: 600, glyph: 40 })),
        h("div", null, h("p", { className: "hm-sub" }, sub(d)), (d.genres || []).length ? h("p", { className: "hm-fine" }, d.genres.join(", ")) : null,
          d.overview ? h("p", null, d.overview) : null,
          d.progress ? h("p", { className: "hm-fine" }, d.progress + "% watched") : null,
          d.media ? h(K.Button, { variant: "primary", disabled: !st.data, icon: h(Icon, { name: "play", size: 16 }), onClick: function () { setPlay(true); } }, d.progress ? "Resume" : "Play") : null)));
  }
  function Hero(p) {
    var K = UI.kit, it = p.item;
    return h("section", { className: "md-hero" },
      it.has_image ? h("img", { className: "md-hero-bg", src: pic(p.sid, it, 600), alt: "", "aria-hidden": "true" }) : null,
      h("div", { className: "md-hero-body" },
        it.has_image ? h("img", { className: "md-hero-art md-s-" + shape(it), src: pic(p.sid, it), alt: "" }) : null,
        h("div", { className: "md-hero-text" },
          h("span", { className: "md-eyebrow" }, "Continue watching"),
          h("h2", null, it.series || it.name), it.series ? h("p", { className: "md-hero-ep" }, (it.season != null && it.episode != null ? "S" + it.season + "E" + it.episode + " · " : "") + it.name) : null,
          it.overview ? h("p", { className: "md-hero-over" }, it.overview) : null,
          it.progress ? h("span", { className: "md-hero-prog", "aria-label": it.progress + "% watched" }, h("span", { style: { width: it.progress + "%" } })) : null,
          h("p", { className: "hm-fine" }, [it.progress ? it.progress + "% watched" : "", it.minutes ? it.minutes + " min" : ""].filter(Boolean).join(" · ")),
          h("div", { className: "md-row" }, h(K.Button, { variant: "primary", icon: h(Icon, { name: "play", size: 16 }), onClick: function () { p.onOpen(Object.assign({}, it, { autoplay: true })); } }, "Resume"),
            h(K.Button, { onClick: function () { p.onOpen(it); } }, "Details")))));
  }
  function Home(p) {
    var d = p.data, vids = (d.resume || []).filter(function (x) { return !isAudio(x); }), songs = (d.resume || []).filter(isAudio);
    var hero = vids[0], latestMusic = (d.latest || []).filter(isMusic), latestVideo = (d.latest || []).filter(function (x) { return !isMusic(x); });
    var music = { sid: p.sid, player: p.player, onOpen: p.onOpen, onPlay: playerFor(p.sid, p.player) };
    return h("div", { className: "md-home" },
      hero ? h(Hero, { item: hero, sid: p.sid, onOpen: function (it) { p.onOpen(it); } }) : null,
      h(Row, { title: hero ? "Also in progress" : "Continue watching", items: vids.slice(hero ? 1 : 0), sid: p.sid, onOpen: p.onOpen }),
      h(Shelf, Object.assign({ title: "Jump back into music", items: songs }, music)),
      h(Row, { title: "Recently added", items: latestVideo, sid: p.sid, onOpen: p.onOpen }),
      h(Shelf, Object.assign({ title: "New music", items: latestMusic }, music)));
  }
  /* a folder or a search: songs as a track list, music as cards, films and shows as tiles */
  function Results(p) {
    var items = p.items, songs = items.filter(isAudio), music = items.filter(function (x) { return isMusic(x) && !isAudio(x); }), rest = items.filter(function (x) { return !isMusic(x); });
    var kinds = {}; rest.forEach(function (x) { kinds[shape(x)] = 1; });
    var one = Object.keys(kinds).length === 1 ? Object.keys(kinds)[0] : "mixed";
    return h("div", null,
      songs.length ? h("section", { className: "md-section" }, music.length || rest.length ? h("h2", { className: "md-h2" }, "Songs") : null,
        h(TrackTable, { items: songs, sid: p.sid, player: p.player, onOpen: p.onOpen, canDelete: p.canDelete, showArt: true, showAlbum: true })) : null,
      h(Shelf, { title: songs.length || rest.length ? "Music" : "", grid: true, items: music, sid: p.sid, player: p.player, onOpen: p.onOpen, onPlay: playerFor(p.sid, p.player) }),
      rest.length ? h("div", { className: "md-grid md-grid-" + one }, rest.map(function (it) { return h(Tile, { key: it.id, item: it, sid: p.sid, queue: rest, onOpen: p.onOpen }); })) : null);
  }
  function Browse(p) {
    var K = UI.kit, it = p.item, term = p.term;
    var list = K.useAsync(function () { return SDK.fetchJSON(S(p.sid, term ? "/items?q=" + enc(term) : "/items?parent=" + enc(it.id) + "&limit=100")); }, [p.sid, term, it && it.id]);
    return h("section", null, h("h2", { className: "md-h1" }, term ? "Results for “" + term + "”" : it.name),
      h(K.AsyncView, { state: list, skeleton: h(K.Skeleton, { lines: 4 }), isEmpty: function (d) { return !d || !d.items.length; },
        empty: h(K.EmptyState, { icon: h(Icon, { name: term ? "search" : "folder", size: 32 }), title: term ? "Nothing found" : "This is empty" }) },
      function (d) { return h(Results, { items: d.items, sid: p.sid, player: p.player, onOpen: p.onOpen, canDelete: p.canDelete }); }));
  }

  /* ---- one server: header, library pills and whatever is open ---------------------------------------------------- */
  function Library(p) {
    var K = UI.kit, sid = p.server.id, P = p.player;
    var st = useState([{ mode: "home" }]), stack = st[0], setStack = st[1];
    var q = useState(""), query = q[0], setQuery = q[1];
    var o = useState(null), open = o[0], setOpen = o[1];
    var sh = useState("playlists"), shelf = sh[0], setShelf = sh[1];
    var top = useRef(null), first = useRef(true);
    var view = stack[stack.length - 1];
    var home = K.useAsync(function () { return SDK.fetchJSON(S(sid, "/home")); }, [sid]);
    var libs = home.data ? home.data.libraries : [];
    var musicLib = libs.filter(function (x) { return x.collection === "music"; })[0] || null;
    useEffect(function () { if (first.current) { first.current = false; return; } if (top.current && top.current.scrollIntoView) top.current.scrollIntoView({ block: "start" }); }, [stack]);
    function push(v) { setStack(stack.concat([v])); }
    function openItem(it, queue) {
      var t = it.type;
      if (t === "Songs") return push({ mode: "music", lib: view.lib || musicLib, page: "songs", item: it });
      if (t === "MusicAlbum" || t === "Playlist" || t === "MusicArtist" || t === "Favorites") return push({ mode: "music", lib: view.lib || musicLib, page: t === "MusicArtist" ? "artist" : "collection", item: it });
      if (it.collection === "music") return setStack([{ mode: "music", lib: it, page: "home", item: it }]);
      if (it.collection) return setStack([{ mode: "browse", item: it }]);
      if (it.folder) return push({ mode: "browse", item: it });
      if (isAudio(it)) return P.play(sid, it, queue || [it], "");
      setOpen(it);
    }
    p.openRef.current = openItem;
    function search(ev) { ev.preventDefault(); var term = query.trim(); if (term) push({ mode: "search", term: term }); }
    var root = stack[0], common = { sid: sid, player: P, onOpen: openItem, canDelete: !!(home.data && home.data.can_delete) };
    var body = view.mode === "music" ? h(MusicView, Object.assign({ view: view, shelf: shelf, setShelf: setShelf }, common))
      : view.mode === "browse" ? h(Browse, Object.assign({ key: "b" + view.item.id, item: view.item }, common))
        : view.mode === "search" ? h(Browse, Object.assign({ key: "s" + view.term, term: view.term }, common))
          : h(K.AsyncView, { state: home, skeleton: h(K.Skeleton, { lines: 5 }), isEmpty: function (d) { return !d.libraries.length; }, empty: h(K.EmptyState, { icon: h(Icon, { name: "film", size: 32 }), title: "No libraries yet", description: "Add some on your media server." }) },
            function (d) { return h(Home, Object.assign({ data: d }, common)); });
    function pill(key, label, icon, active, onClick) {
      return h("button", { key: key, type: "button", className: "md-pill" + (active ? " md-on" : ""), "aria-current": active ? "page" : undefined, onClick: onClick }, h(Icon, { name: icon, size: 16 }), h("span", null, label));
    }
    return h("div", { className: "md-lib" },
      h("header", { className: "md-top", ref: top },
        h("div", { className: "md-top-row" }, h("h1", { className: "md-title" }, "Media"),
          h("form", { className: "md-search", onSubmit: search, role: "search" }, h(Icon, { name: "search", size: 18 }),
            h("input", { type: "search", placeholder: "What do you want to play?", "aria-label": "Search this server", maxLength: 100, value: query, onChange: function (x) { setQuery(x.target.value); } }),
            h("button", { type: "submit", className: "kit-sr" }, "Search")),
          p.toolbar),
        h("nav", { className: "md-nav", "aria-label": "Libraries" },
          pill("home", "Home", "home", root.mode === "home" && stack.length === 1, function () { setStack([{ mode: "home" }]); }),
          libs.map(function (lib) { return pill(lib.id, lib.name, itemIcon(lib), !!(root.item && root.item.id === lib.id), function () { openItem(lib); }); }))),
      stack.length > 1 ? h("button", { type: "button", className: "md-back", onClick: function () { setStack(stack.slice(0, -1)); } }, h(Icon, { name: "back", size: 18 }), h("span", null, "Back")) : null,
      body,
      open ? h(Detail, { key: open.id, sid: sid, item: open, onClose: function () { setOpen(null); if (home.reload) home.reload(); } }) : null);
  }

  /* ---- the player bar ------------------------------------------------------------------------------------------- */
  function readVolume() { try { var v = parseFloat(window.localStorage.getItem(VOLUME_KEY)); return v >= 0 && v <= 1 ? v : 0.8; } catch (e) { return 0.8; } }
  function PlayerBar(p) {
    var P = p.player, q = P.now, it = P.item, ref = P.audio;
    // one <audio> element plays the whole queue: a phone that is locked or showing another app lets a page carry on with the
    // element that is already playing, but will not start a new one by itself, so songs would stop at the end of each one.
    var here = it.id + ":" + q.pos;
    var a = useState({ at: "", mode: "direct" }), mode = a[0].at === here ? a[0].mode : "direct", setModeFor = a[1], b = useState(""), note = b[0], setNote = b[1];
    function setMode(m) { setModeFor({ at: here, mode: m }); }
    var t = useState(0), time = t[0], setTime = t[1], d = useState(it.seconds || 0), dur = d[0], setDur = d[1];
    var v = useState(readVolume), vol = v[0], setVol = v[1], mu = useState(false), muted = mu[0], setMuted = mu[1];
    useEffect(function () { setNote(""); setTime(0); setDur(it.seconds || 0); }, [it.id, q.pos]);
    useEffect(function () { var el = ref.current; if (el) { el.volume = vol; el.muted = muted; } try { window.localStorage.setItem(VOLUME_KEY, String(vol)); } catch (e) { /* private mode */ } }, [vol, muted, it.id, mode]);
    function streamOf(song, how) { return S(q.sid, "/stream/" + enc(song.id) + "?mode=" + how + "&kind=audio"); }
    var src = streamOf(it, mode);
    var last = q.pos >= q.order.length - 1, canNext = !last || q.repeat === "all";
    function start(el, url) {
      el.setAttribute("data-src", url);
      el.src = url;
      var r = el.play();
      if (r && r.catch) r.catch(function () { /* blocked until the person taps play */ });
    }
    // a new song (or the converted copy of this one): load it into the same element and play it
    useEffect(function () { var el = ref.current; if (el && el.getAttribute("data-src") !== src) start(el, src); }, [src]);
    function prev() { var el = ref.current; if (el && el.currentTime > 3) { el.currentTime = 0; setTime(0); } else P.step(-1); }
    function failed() { if (mode === "direct") { setNote("Converting…"); setMode("convert"); } else setNote("Could not play this one."); }
    function ended() {
      SDK.fetchJSON(S(q.sid, "/played/" + enc(it.id)), { method: "POST" }).catch(function () { /* optional */ });
      var el = ref.current;
      if (q.repeat === "one" && el) { el.currentTime = 0; var r = el.play(); if (r && r.catch) r.catch(function () { /* blocked */ }); }
      else if (canNext && el) {
        // start the next song now, while the browser still counts this element as playing; the queue catches up after
        var next = q.queue[q.order[last ? 0 : q.pos + 1]];
        if (next) start(el, streamOf(next, "direct"));
        P.step(1);
      } else if (canNext) P.step(1);
    }
    useEffect(function () {
      var ms = navigator.mediaSession;
      if (!ms || typeof window.MediaMetadata !== "function") return;
      try {
        ms.metadata = new window.MediaMetadata({ title: it.name, artist: it.artist || "", album: it.album || "", artwork: it.has_image ? [{ src: pic(q.sid, it, 512), sizes: "512x512" }] : [] });
        ms.setActionHandler("previoustrack", prev);
        ms.setActionHandler("nexttrack", function () { P.step(1); });
      } catch (e) { /* not supported here */ }
    }, [it.id]);
    var pct = dur ? Math.min(100, 100 * time / dur) : 0, seekable = mode === "direct" && dur > 0;
    function goAlbum() { if (it.album_id) p.onOpen({ id: it.album_id, type: "MusicAlbum", name: it.album, image: it.image, has_image: it.has_image }); }
    return h("div", { className: "md-pbar", role: "region", "aria-label": "Now playing" },
      h("div", { className: "md-pb-left" },
        h("button", { type: "button", className: "md-pb-art", "aria-label": it.album ? "Open " + it.album : it.name, disabled: !it.album_id, onClick: goAlbum }, h(Art, { item: it, sid: q.sid, size: 160, glyph: 22 })),
        h("span", { className: "md-pb-text" },
          it.album_id ? h("button", { type: "button", className: "md-link md-pb-name", onClick: goAlbum }, it.name) : h("strong", { className: "md-pb-name" }, it.name),
          h("span", { className: "md-pb-sub" }, note ? note + " " : "",
            it.artist_id ? h("button", { type: "button", className: "md-link", onClick: function () { p.onOpen({ id: it.artist_id, type: "MusicArtist", name: it.artist }); } }, it.artist) : (it.artist || it.album || ""))),
        h(Heart, { item: it, sid: q.sid, player: P, size: 18, className: "md-pb-heart" })),
      h("div", { className: "md-pb-mid" },
        h("div", { className: "md-pb-ctl" },
          h("button", { type: "button", className: "md-iconbtn md-pb-opt" + (q.shuffle ? " md-on" : ""), "aria-label": "Shuffle", "aria-pressed": q.shuffle ? "true" : "false", onClick: P.toggleShuffle }, h(Icon, { name: "shuffle", size: 18 })),
          h("button", { type: "button", className: "md-iconbtn", "aria-label": "Previous track", onClick: prev }, h(Icon, { name: "prev", size: 20 })),
          h("button", { type: "button", className: "md-pb-play", "aria-label": P.paused ? "Play" : "Pause", onClick: P.toggle }, h(Icon, { name: P.paused ? "play" : "pause", size: 20 })),
          h("button", { type: "button", className: "md-iconbtn", "aria-label": "Next track", disabled: !canNext, onClick: function () { P.step(1); } }, h(Icon, { name: "next", size: 20 })),
          h("button", { type: "button", className: "md-iconbtn md-pb-opt" + (q.repeat !== "off" ? " md-on" : ""), "aria-label": q.repeat === "one" ? "Repeat: this song" : q.repeat === "all" ? "Repeat: all" : "Repeat: off", onClick: P.cycleRepeat },
            h(Icon, { name: "repeat", size: 18 }), q.repeat === "one" ? h("span", { className: "md-one", "aria-hidden": "true" }, "1") : null)),
        h("div", { className: "md-pb-seek" },
          h("span", { className: "md-pb-time" }, clock(time)),
          h("input", { type: "range", className: "md-range", min: 0, max: Math.max(1, Math.floor(dur)), step: 1, value: Math.floor(time), disabled: !seekable, style: { "--pct": pct + "%" },
            "aria-label": "Seek", "aria-valuetext": clock(time) + " of " + clock(dur),
            onChange: function (x) { var s = Number(x.target.value), el = ref.current; setTime(s); if (el) el.currentTime = s; } }),
          h("span", { className: "md-pb-time" }, dur ? clock(dur) : "–:––"))),
      h("div", { className: "md-pb-right" },
        h("button", { type: "button", className: "md-iconbtn", "aria-label": muted || !vol ? "Unmute" : "Mute", "aria-pressed": muted ? "true" : "false", onClick: function () { setMuted(!muted); } }, h(Icon, { name: muted || !vol ? "mute" : "volume", size: 18 })),
        h("input", { type: "range", className: "md-range md-vol", min: 0, max: 100, step: 1, value: Math.round((muted ? 0 : vol) * 100), style: { "--pct": (muted ? 0 : vol * 100) + "%" }, "aria-label": "Volume",
          onChange: function (x) { setVol(Number(x.target.value) / 100); setMuted(false); } }),
        h("button", { type: "button", className: "md-iconbtn", "aria-label": "Close player", onClick: P.close }, h(Icon, { name: "x", size: 18 }))),
      h("audio", { ref: ref, preload: "metadata", onError: failed, onEnded: ended,
        onPlay: function () { P.setPaused(false); }, onPause: function () { P.setPaused(true); },
        onTimeUpdate: function (e) { setTime(e.target.currentTime || 0); },
        onLoadedMetadata: function (e) { if (isFinite(e.target.duration) && e.target.duration > 0) setDur(e.target.duration); } }));
  }

  /* ---- the play queue: one list, an order (shuffled or not) and a place in it -------------------------------------- */
  function makeOrder(n, start, shuffle) {
    var order = [], i;
    for (i = 0; i < n; i++) order.push(i);
    if (!shuffle) return { order: order, pos: start };
    order.splice(start, 1);
    for (i = order.length - 1; i > 0; i--) { var j = Math.floor(Math.random() * (i + 1)), x = order[i]; order[i] = order[j]; order[j] = x; }
    return { order: [start].concat(order), pos: 0 };
  }
  function usePlayer() {
    var m = useState(null), now = m[0], setNow = m[1], z = useState(true), paused = z[0], setPaused = z[1];
    var audio = useRef(null), f = useState({}), favs = f[0], setFavs = f[1], g = useState({}), gone = g[0], setGone = g[1], goneRef = useRef({});
    var item = now ? now.queue[now.order[now.pos]] : null;
    function isGone(it) { return !!gone[it.id]; }
    function isFav(it) { return Object.prototype.hasOwnProperty.call(favs, it.id) ? favs[it.id] : !!it.favorite; }
    function mark(id, on) { setFavs(function (cur) { var n = Object.assign({}, cur); n[id] = on; return n; }); }
    function play(sid, it, queue, ctx, shuffle) {
      var songs = (queue || [it]).filter(isAudio), i = songs.findIndex(function (x) { return x.id === it.id; });
      if (i < 0) { songs = [it]; i = 0; }
      setPaused(false);
      setNow(function (cur) {
        var mix = shuffle === undefined ? !!(cur && cur.shuffle) : shuffle, o = makeOrder(songs.length, i, mix);
        return { sid: sid, queue: songs, order: o.order, pos: o.pos, shuffle: mix, repeat: cur ? cur.repeat : "off", ctx: ctx || "" };
      });
    }
    function toggle() {
      var el = audio.current;
      if (!el) return;
      if (el.paused) { var r = el.play(); if (r && r.catch) r.catch(function () { /* blocked until the person taps */ }); setPaused(false); } else { el.pause(); setPaused(true); }
    }
    return {
      now: now, item: item, paused: paused, audio: audio, setPaused: setPaused, play: play, toggle: toggle, isFav: isFav,
      isGone: isGone,
      /* delete a song on the media server; it leaves every list here, and the player moves past it */
      removeSong: function (sid, it) {
        return SDK.fetchJSON(S(sid, "/item/" + enc(it.id)), { method: "DELETE" }).then(function () {
          goneRef.current[it.id] = true;
          setGone(function (cur) { var n = Object.assign({}, cur); n[it.id] = true; return n; });
          setNow(function (cur) {
            if (!cur) return cur;
            var left = cur.order.filter(function (i) { return !goneRef.current[cur.queue[i].id]; });
            if (!left.length) { setPaused(true); return null; }
            var at = cur.order[cur.pos], pos = left.indexOf(at);
            if (pos < 0) pos = Math.min(left.length - 1, cur.order.slice(0, cur.pos).filter(function (i) { return !goneRef.current[cur.queue[i].id]; }).length);
            return Object.assign({}, cur, { order: left, pos: pos });
          });
        }, function (x) { throw new Error(errText(x)); });
      },
      toggleFav: function (sid, it) {
        var on = !isFav(it);
        mark(it.id, on);
        SDK.fetchJSON(S(sid, "/favorite/" + enc(it.id)), { method: "POST", headers: JSONH, body: JSON.stringify({ on: on }) })
          .catch(function (x) { mark(it.id, !on); window.alert(errText(x)); });
      },
      playCollection: function (sid, coll) {
        if (now && now.ctx === coll.id) return toggle();
        tracksOf(sid, coll).then(function (songs) { if (songs.length) play(sid, songs[0], songs, coll.id); }, function () { /* the page shows the error when opened */ });
      },
      step: function (d) {
        setNow(function (cur) {
          if (!cur) return cur;
          var n = cur.order.length, pos = cur.pos + d;
          if (pos >= n) { if (cur.repeat !== "all") return cur; pos = 0; }
          if (pos < 0) pos = cur.repeat === "all" ? n - 1 : 0;
          return Object.assign({}, cur, { pos: pos });
        });
      },
      toggleShuffle: function () {
        setNow(function (cur) { if (!cur) return cur; var at = cur.order[cur.pos], o = makeOrder(cur.queue.length, at, !cur.shuffle); return Object.assign({}, cur, { shuffle: !cur.shuffle, order: o.order, pos: o.pos }); });
      },
      cycleRepeat: function () { setNow(function (cur) { return cur ? Object.assign({}, cur, { repeat: cur.repeat === "off" ? "all" : cur.repeat === "all" ? "one" : "off" }) : cur; }); },
      close: function () { setNow(null); setPaused(true); }
    };
  }

  function Page() {
    var K = UI.kit;
    var a = useState(null), info = a[0], setInfo = a[1], b = useState(""), pick = b[0], setPick = b[1], c = useState(false), adding = c[0], setAdding = c[1], n = useState(0), tick = n[0], setTick = n[1];
    var P = usePlayer(), openRef = useRef(function () {});
    useEffect(function () { var live = true; SDK.fetchJSON(API + "/servers").then(function (r) { if (live) setInfo(r); }, function (x) { if (live) setInfo({ servers: [], kinds: [], error: errText(x) }); }); return function () { live = false; }; }, [tick]);
    function reload(id) { if (id) setPick(id); setAdding(false); setInfo(null); setTick(tick + 1); }
    if (!info) return h("div", { className: "md" }, h(K.Loading, { label: "Loading…" }));
    if (info.error) return h("div", { className: "md" }, h("h1", { className: "md-title" }, "Media"), h(K.Alert, { tone: "danger" }, info.error));
    if (!info.servers.length || adding) return h(Connect, { info: info, adding: adding, onCancel: adding ? function () { setAdding(false); } : null, done: reload });
    var server = info.servers.filter(function (s) { return s.id === pick; })[0] || info.servers[0];
    var toolbar = h("div", { className: "md-server" },
      info.servers.length > 1 ? h("select", { className: "hm-select", "aria-label": "Media server", value: server.id, onChange: function (x) { setPick(x.target.value); } },
        info.servers.map(function (s) { return h("option", { key: s.id, value: s.id }, s.label + " (" + s.user_name + ")"); })) : h("span", { className: "md-server-name" }, server.label + " · signed in as " + server.user_name),
      info.servers.length < info.max ? h("button", { type: "button", className: "md-iconbtn", "aria-label": "Add another server", title: "Add another server", onClick: function () { setAdding(true); } }, h(Icon, { name: "plus", size: 18 })) : null,
      h("button", { type: "button", className: "md-textbtn", onClick: function () {
        if (window.confirm("Remove " + server.label + "? Atrium forgets your sign-in for it. Nothing changes on the server.")) {
          SDK.fetchJSON(API + "/servers/" + enc(server.id), { method: "DELETE" }).then(function () { setPick(""); P.close(); reload(""); }, function (x) { window.alert(errText(x)); });
        }
      } }, "Remove"));
    return h("div", { className: "md" + (P.item ? " md-playing" : "") },
      h(Library, { key: server.id, server: server, player: P, toolbar: toolbar, openRef: openRef }),
      P.item ? h(PlayerBar, { player: P, onOpen: function (it) { openRef.current(it); } }) : null);
  }
  REG.register("media-page", Page);
})();
