// Media page: connect a server, browse, search, open an item and play it (falling back to a converted copy). Synthetic only (no network).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

const ROOT = path.join(__dirname, "../app/static");
const settle = (ms = 120) => new Promise(resolve => setTimeout(resolve, ms));
const ITEM = "0123456789abcdef0123456789abcdef", SHOW = "fedcba9876543210fedcba9876543210", MUSIC = "aaaabbbbccccddddaaaabbbbccccdddd";
const TRACKS = ["1111", "2222", "3333"].map((n, i) => ({ id: n.repeat(8), name: "Song " + (i + 1), type: "Audio", media: "audio", artist: "The Band", artist_id: "7777cccc7777cccc7777cccc7777cccc", album: "Big Album", album_id: "5555eeee5555eeee5555eeee5555eeee", seconds: 185, minutes: 3, has_image: false }));

async function open(handler) {
  const dom = new JSDOM('<main id="root"></main>', { url: "https://app.test/media", runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window, load = f => w.eval(fs.readFileSync(path.join(ROOT, f), "utf8"));
  load("vendor/react.production.min.js"); load("vendor/react-dom.production.min.js");
  const calls = [], pages = {};
  w.__HERMES_PLUGINS__ = { register: (n, c) => { pages[n] = c; }, registerSlot() {} };
  w.__HERMES_PLUGIN_SDK__ = { React: w.React, hooks: w.React, fetchJSON: async (url, o) => { calls.push([(o && o.method) || "GET", url, o && o.body ? JSON.parse(o.body) : null]); return handler(url, o || {}); } };
  w.__APP_CONFIG__ = { brand: "", agentName: "Robo", name: "", user: "" };
  w.atriumEvery = () => () => {};
  w.confirm = () => true;
  w.HTMLMediaElement.prototype.play = () => Promise.resolve();
  ["pages/common.js", "pages/kit.js", "pages/media/index.js"].forEach(load);
  w.ReactDOM.createRoot(w.document.getElementById("root")).render(w.React.createElement(pages["media-page"]));
  await settle(200);
  return { w, calls };
}
const click = (w, el) => el.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
const btn = (w, re) => [...w.document.querySelectorAll("button")].find(b => re.test(b.textContent));
const named = (w, re) => [...w.document.querySelectorAll("button")].find(b => re.test(b.getAttribute("aria-label") || ""));
const typeInto = (w, el, value) => { const set = Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype, "value").set; set.call(el, value); el.dispatchEvent(new w.Event("input", { bubbles: true })); };

const PLAYLIST = "9999aaaa9999aaaa9999aaaa9999aaaa", ALBUM = "5555eeee5555eeee5555eeee5555eeee", ARTIST = "7777cccc7777cccc7777cccc7777cccc";
const MUSIC_ROWS = {
  playlists: [{ id: PLAYLIST, name: "My Mix", type: "Playlist", folder: true, count: 3, has_image: false }],
  albums: [{ id: ALBUM, name: "Big Album", type: "MusicAlbum", folder: true, artist: "The Band", artist_id: ARTIST, year: 2020, has_image: false }],
  recent: [{ id: ALBUM, name: "Big Album", type: "MusicAlbum", folder: true, artist: "The Band", artist_id: ARTIST, year: 2020, has_image: false }],
  artists: [{ id: ARTIST, name: "The Band", type: "MusicArtist", folder: true, has_image: false }]
};

function fake() {
  const state = { servers: [], play: "direct" };
  const handler = async (url, o) => {
    const [p, query = ""] = url.split("?");
    const qs = new URLSearchParams(query);
    if (p === "/api/media/servers" && !o.method) return { servers: state.servers, max: 8, kinds: [{ id: "jellyfin", label: "Jellyfin" }, { id: "emby", label: "Emby" }], local_ok: false };
    if (p === "/api/media/servers" && o.method === "POST") { state.servers = [{ id: "abcd1234", kind: "jellyfin", label: "Home", url: "https://m.example.org", user_name: "bob" }]; return { server: state.servers[0] }; }
    if (p === "/api/media/servers/abcd1234" && o.method === "DELETE") { state.servers = []; return { ok: true }; }
    if (p.endsWith("/home")) return { libraries: [{ id: SHOW, name: "Shows", type: "CollectionFolder", folder: true, collection: "tvshows", has_image: false }, { id: MUSIC, name: "Songs", type: "CollectionFolder", folder: true, collection: "music", has_image: false }],
      resume: [{ id: ITEM, name: "Half Seen", type: "Movie", media: "video", progress: 40, has_image: true }], latest: [], can_delete: true };
    if (p.endsWith("/music")) {
      const kind = qs.get("kind");
      if (kind === "played" || kind === "tracks" || kind === "top") return { items: TRACKS, total: 3 };
      if (kind === "songs") return { items: TRACKS.filter(t => !state.deleted || t.id !== state.deleted).filter(t => !qs.get("q") || t.name.toLowerCase().includes(qs.get("q").toLowerCase())), total: qs.get("q") ? 1 : 3 };
      if (kind === "favorites") return { items: [Object.assign({}, TRACKS[0], { favorite: true })], total: 1 };
      return { items: MUSIC_ROWS[kind] || [], total: 1 };
    }
    if (p.endsWith("/items") && /parent=/.test(query)) return { items: [{ id: ITEM, name: "Pilot", type: "Episode", series: "Show", season: 1, episode: 1, media: "video", has_image: false }], total: 1 };
    if (p.endsWith("/items") && /q=/.test(query)) return { items: [{ id: ITEM, name: "Found It", type: "Movie", media: "video" }], total: 1 };
    if (p.includes("/item/") && o.method === "DELETE") { state.deleted = p.split("/").pop(); return { ok: true }; }
    if (p.endsWith("/item/" + PLAYLIST)) return MUSIC_ROWS.playlists[0];
    if (p.endsWith("/item/" + ARTIST)) return MUSIC_ROWS.artists[0];
    if (p.includes("/item/")) return { id: ITEM, name: "Pilot", type: "Episode", media: "video", overview: "The first one.", genres: ["Drama"], container: "mkv", play: state.play };
    if (p.includes("/played/")) return { ok: true };
    if (p.includes("/favorite/")) return state.favFails ? Promise.reject(new Error("502: {\"detail\":\"Could not reach the media server.\"}")) : { ok: true };
    return {};
  };
  return { handler, state };
}

(async () => {
  const { handler, state } = fake();
  const { w, calls } = await open(handler);
  const text = () => w.document.body.textContent;

  // nobody connected yet: the connect form, never a server list
  assert.match(text(), /Connect your media server/);
  assert.ok(w.document.querySelector('input[type="password"]'));
  const inputs = [...w.document.querySelectorAll("input")];
  typeInto(w, inputs[0], "https://m.example.org"); typeInto(w, inputs[1], "bob"); typeInto(w, inputs[2], "pw-123");
  await settle();
  w.document.querySelector("form").dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true }));
  await settle(250);
  const post = calls.find(c => c[0] === "POST");
  assert.deepEqual(post[2], { kind: "jellyfin", url: "https://m.example.org", username: "bob", password: "pw-123", label: "" });

  // connected: libraries, continue watching and a search box; the password is gone from the page
  assert.match(text(), /Home · signed in as bob/);
  assert.match(text(), /Shows/); assert.match(text(), /Continue watching/); assert.match(text(), /Half Seen/);
  assert.ok(!/pw-123/.test(w.document.body.innerHTML));
  const img = w.document.querySelector(".md-hero-art");
  assert.equal(img.getAttribute("src"), "/api/media/servers/abcd1234/image/" + ITEM, "pictures come through this server, never a media server address");
  assert.ok(![...w.document.querySelectorAll("img,video,audio,a")].some(e => /m\.example\.org/.test(e.getAttribute("src") || e.getAttribute("href") || "")));

  // open a library from its pill, then an episode
  click(w, [...w.document.querySelectorAll(".md-pill")].find(t => /Shows/.test(t.textContent)));
  await settle();
  assert.ok(calls.some(c => c[1].startsWith("/api/media/servers/abcd1234/items?parent=" + SHOW)));
  assert.match(text(), /Pilot/); assert.match(text(), /Show S1E1/);
  click(w, w.document.querySelector(".md-tile"));
  await settle(250);
  assert.match(text(), /The first one\./);
  assert.ok(btn(w, /Play/));

  // play: the file as it is, then a converted copy when the browser cannot play it
  click(w, btn(w, /Play/));
  await settle();
  let media = w.document.querySelector("video");
  assert.match(media.getAttribute("src"), /\/stream\/0123456789abcdef0123456789abcdef\?mode=direct&kind=video$/);
  media.dispatchEvent(new w.Event("error"));
  await settle();
  media = w.document.querySelector("video");
  assert.match(media.getAttribute("src"), /mode=convert/);
  assert.match(text(), /converted copy/);
  media.dispatchEvent(new w.Event("ended"));
  await settle();
  assert.ok(calls.some(c => c[0] === "POST" && c[1] === "/api/media/servers/abcd1234/played/" + ITEM), "finishing marks it watched");
  click(w, btn(w, /^Close$/));
  await settle();

  // search, then Back
  typeInto(w, w.document.querySelector('form.md-search input[type="search"]'), "found");
  await settle();
  w.document.querySelector("form.md-search").dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true }));
  await settle(250);
  assert.ok(calls.some(c => c[1].includes("/items?q=found")));
  assert.match(text(), /Found It/);
  click(w, btn(w, /^Back$/));
  await settle();
  assert.ok(!/Found It/.test(text()));

  // the music library: a greeting, quick picks, shelves and "Your Library" down the side
  click(w, [...w.document.querySelectorAll(".md-pill")].find(t => /Songs/.test(t.textContent)));
  await settle(300);
  assert.match(text(), /Good (morning|afternoon|evening)/);
  assert.match(text(), /Your Library/);
  for (const kind of ["played", "recent", "playlists", "artists"]) assert.ok(calls.some(c => c[1].includes("/music?kind=" + kind)), kind);
  assert.ok(calls.some(c => c[1].includes("/music?kind=recent") && c[1].includes("library=" + MUSIC)), "shelves stay inside the music library");
  assert.ok(w.document.querySelector(".md-qp"), "quick picks");
  assert.match(w.document.querySelector(".md-side").textContent, /My Mix/);

  // a playlist page: its songs in their own order, a header and a track list
  click(w, [...w.document.querySelectorAll(".md-side-item")].find(b => /My Mix/.test(b.textContent)));
  await settle(300);
  assert.ok(calls.some(c => c[1].includes("/music?kind=tracks&parent=" + PLAYLIST + "&order=list")));
  assert.equal(w.document.querySelector(".md-mh-title").textContent, "My Mix");
  assert.match(text(), /3 songs, 9 min/);
  assert.equal(w.document.querySelectorAll(".md-track").length, 3);
  assert.match(w.document.querySelector(".md-track").textContent, /3:05/);

  // tapping a song plays it in the player bar, which goes on to the next one
  click(w, w.document.querySelectorAll(".md-track")[1]);
  await settle();
  let song = w.document.querySelector(".md-pbar audio");
  assert.match(song.getAttribute("src"), /\/stream\/2{32}\?mode=direct&kind=audio$/);
  assert.match(w.document.querySelector(".md-pbar").textContent, /Song 2/);
  assert.ok(w.document.querySelectorAll(".md-track")[1].classList.contains("md-now"));
  // the next song starts on the same element, inside the "ended" event: a locked phone will not start a new element by itself
  const played = [];
  song.play = function () { played.push(this.getAttribute("src")); return Promise.resolve(); };
  song.dispatchEvent(new w.Event("ended"));
  assert.match(played[0] || "", /\/stream\/3{32}\?mode=direct/, "the next song is started before the page redraws");
  await settle();
  assert.ok(calls.some(c => c[0] === "POST" && c[1].endsWith("/played/22222222222222222222222222222222")));
  assert.equal(w.document.querySelector(".md-pbar audio"), song, "one audio element for the whole queue");
  assert.equal(played.length, 1, "the song is not loaded twice");
  assert.match(w.document.querySelector(".md-pbar audio").getAttribute("src"), /\/stream\/3{32}\?/);
  assert.ok(named(w, /^Next track$/).disabled, "no next track after the last one");
  click(w, named(w, /^Repeat: off$/));
  await settle();
  assert.ok(named(w, /^Repeat: all$/) && !named(w, /^Next track$/).disabled, "repeat all goes round again");
  click(w, named(w, /^Next track$/));
  await settle();
  assert.match(w.document.querySelector(".md-pbar audio").getAttribute("src"), /\/stream\/1{32}\?/);
  click(w, named(w, /^Shuffle$/));
  await settle();
  assert.equal(named(w, /^Shuffle$/).getAttribute("aria-pressed"), "true");
  w.document.querySelector(".md-pbar audio").dispatchEvent(new w.Event("error"));
  await settle();
  assert.match(w.document.querySelector(".md-pbar audio").getAttribute("src"), /mode=convert/);
  assert.ok(w.document.querySelector(".md-pbar .md-range").disabled, "a converted copy cannot be skipped ahead");

  // hearting a song saves it on the server, everywhere it shows
  const heart = () => w.document.querySelectorAll(".md-track .md-heart")[1];
  assert.equal(heart().getAttribute("aria-label"), "Add Song 2 to Favorites");
  click(w, heart());
  await settle();
  assert.deepEqual(calls.filter(c => c[1].includes("/favorite/")).pop(), ["POST", "/api/media/servers/abcd1234/favorite/" + "2".repeat(32), { on: true }]);
  assert.equal(heart().getAttribute("aria-pressed"), "true");
  w.alert = () => {}; state.favFails = true;
  click(w, heart());
  await settle();
  assert.equal(heart().getAttribute("aria-pressed"), "true", "a heart that could not be saved goes back");
  state.favFails = false;
  assert.ok(w.document.querySelector(".md-pbar .md-heart"), "the player bar has a heart too");

  // Favorites: pinned at the top of Your Library; un-hearting a song takes it off
  click(w, [...w.document.querySelectorAll(".md-side-item")].find(b => /Favorites/.test(b.textContent)));
  await settle(300);
  assert.ok(calls.some(c => c[1].includes("/music?kind=favorites")));
  assert.equal(w.document.querySelector(".md-mh-title").textContent, "Favorites");
  assert.equal(w.document.querySelectorAll(".md-track").length, 1);
  click(w, w.document.querySelector(".md-track .md-heart"));
  await settle();
  assert.deepEqual(calls.filter(c => c[1].includes("/favorite/")).pop()[2], { on: false });
  assert.match(text(), /No favorites yet/);
  click(w, btn(w, /^Back$/));
  await settle(250);

  // All songs: pinned in Your Library, a page at a time, with a search
  click(w, [...w.document.querySelectorAll(".md-side-item")].find(b => /All songs/.test(b.textContent)));
  await settle(300);
  assert.ok(calls.some(c => c[1].includes("/music?kind=songs&limit=100&start=0&library=" + MUSIC)));
  assert.equal(w.document.querySelector(".md-mh-title").textContent, "All songs");
  assert.match(text(), /3 songs/);
  assert.equal(w.document.querySelectorAll(".md-track").length, 3);
  typeInto(w, w.document.querySelector('.md-songs-filter input'), "song 3");
  await settle(700);
  assert.ok(calls.some(c => c[1].includes("&q=song%203")));
  assert.equal(w.document.querySelectorAll(".md-track").length, 1);
  typeInto(w, w.document.querySelector('.md-songs-filter input'), "");
  await settle(700);
  assert.equal(w.document.querySelectorAll(".md-track").length, 3);

  // the "…" menu: go to album or artist, and delete (after a confirmation) when the server allows it
  click(w, named(w, /^More options for Song 1$/));
  await settle();
  const menu = w.document.querySelector('[role="menu"]');
  assert.deepEqual([...menu.querySelectorAll('[role="menuitem"]')].map(b => b.textContent), ["Add to Favorites", "Go to album", "Go to artist", "Delete from server"]);
  click(w, [...menu.querySelectorAll("button")].find(b => /Delete from server/.test(b.textContent)));
  await settle();
  assert.match(w.document.querySelector('[role="alertdialog"]').textContent, /cannot be undone/);
  assert.ok(!calls.some(c => c[0] === "DELETE" && c[1].includes("/item/")), "nothing is deleted before the confirmation");
  click(w, [...w.document.querySelectorAll('[role="alertdialog"] button')].find(b => /^Delete$/.test(b.textContent)));
  await settle(250);
  assert.ok(calls.some(c => c[0] === "DELETE" && c[1] === "/api/media/servers/abcd1234/item/" + "1".repeat(32)));
  assert.equal(w.document.querySelector('[role="alertdialog"]'), null);
  assert.equal(w.document.querySelectorAll(".md-track").length, 2, "a deleted song leaves the list");
  click(w, btn(w, /^Back$/));
  await settle(250);

  // the artist link opens the artist page with popular songs and albums; Back returns
  click(w, [...w.document.querySelectorAll(".md-track .md-link")].find(b => /The Band/.test(b.textContent)));
  await settle(300);
  assert.ok(calls.some(c => c[1].includes("/music?kind=top&limit=20&artist=" + ARTIST)));
  assert.ok(calls.some(c => c[1].includes("/music?kind=albums&limit=60&artist=" + ARTIST)));
  assert.match(text(), /Popular/); assert.match(text(), /Big Album/);
  click(w, btn(w, /^Back$/));
  await settle(250);
  assert.equal(w.document.querySelector(".md-mh-title").textContent, "My Mix");
  assert.ok(w.document.querySelector(".md-pbar"), "music keeps playing while you browse");
  assert.ok(![...w.document.querySelectorAll("img,video,audio,a")].some(e => /m\.example\.org/.test(e.getAttribute("src") || e.getAttribute("href") || "")));
  click(w, named(w, /^Close player$/));
  await settle();
  assert.equal(w.document.querySelector(".md-pbar"), null);

  // removing the only server goes back to the connect form
  click(w, btn(w, /^Remove$/));
  await settle(250);
  assert.ok(calls.some(c => c[0] === "DELETE"));
  assert.match(text(), /Connect your media server/);

  console.log("media tests passed");
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
