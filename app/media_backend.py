"""Media: browse and play what is on a person's own Jellyfin or Emby server, from inside Atrium.

Every route works on the signed-in person's own connections (app/media_servers.py). The browser never receives the server's token or
address-bearing links: pictures and playback go through this server, which adds the token itself. The browser names only a connection
and an item id (letters, digits and dashes), never a web address.

Playback is the file as the server stores it ("direct", with Range so seeking works). A format a browser cannot play (most .mkv files) can be
"converted": the media server turns it into H.264/AAC (video) or MP3 (audio) as it streams, which cannot be seeked.
"""
from __future__ import annotations

import asyncio
import logging
import re
import secrets
from typing import Optional
from urllib.parse import urlsplit

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import Response, StreamingResponse

from guards import role_guard
import media_servers as ms
from media_servers import MediaError

TIMEOUT = httpx.Timeout(connect=10.0, read=60.0, write=20.0, pool=10.0)
MAX_IMAGE = 3 * 1024 * 1024
ID = re.compile(r"^[A-Za-z0-9-]{4,64}$")
SID = re.compile(r"^[0-9a-f]{8}$")
TRANSPORT: Optional[httpx.AsyncBaseTransport] = None        # tests put a fake server here
CLIENT = 'MediaBrowser Client="Atrium", Device="Atrium", DeviceId="%s", Version="1.0"'
DIRECT_OK = {"mp4", "m4v", "webm", "mov", "mp3", "m4a", "aac", "ogg", "oga", "opus", "flac", "wav"}
VIDEO_CONVERT = "VideoCodec=h264&AudioCodec=aac&MaxStreamingBitrate=8000000&TranscodingMaxAudioChannels=2&SubtitleMethod=Hide"
AUDIO_CONVERT = "AudioCodec=mp3&AudioBitRate=192000&TranscodingMaxAudioChannels=2"
IMAGE_MAGIC = ((b"\xff\xd8\xff", "image/jpeg"), (b"\x89PNG\r\n\x1a\n", "image/png"), (b"GIF8", "image/gif"), (b"BM", "image/bmp"))
_DEVICE = {}                                                 # a steady device id per person, so the server does not list many "devices"


def _sniff(data: bytes) -> Optional[str]:
    for magic, kind in IMAGE_MAGIC:
        if data.startswith(magic):
            return kind
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return None


def _device(user: str) -> str:
    return _DEVICE.setdefault(user, "atrium-" + secrets.token_hex(6))


class Link:
    """One checked way to reach a media server: requests go to the resolved address, with the name kept for the Host header and the certificate."""

    def __init__(self, url: str, private_ok: bool):
        self.url, self.private_ok = url, private_ok
        parts = urlsplit(url)
        self.scheme, self.host, self.port, self.base = parts.scheme, parts.hostname or "", parts.port or (443 if parts.scheme == "https" else 80), parts.path

    async def build(self, client: httpx.AsyncClient, method: str, path: str, params=None, headers=None, json=None):
        ip = await asyncio.to_thread(ms.resolve, self.host, self.port, self.private_ok)
        target = "[%s]" % ip if ":" in ip else ip
        hostport = self.host if (self.scheme, self.port) in (("https", 443), ("http", 80)) else "%s:%d" % (self.host, self.port)
        head = dict(headers or {}, Host=hostport)
        extensions = {"sni_hostname": self.host} if self.scheme == "https" else {}
        return client.build_request(method, "%s://%s:%d%s%s" % (self.scheme, target, self.port, self.base, path), params=params, headers=head, json=json,
                                    extensions=extensions)


def _client() -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=TRANSPORT, timeout=TIMEOUT, follow_redirects=False)


def _fail(response: httpx.Response) -> MediaError:
    if response.status_code in (401, 403):
        return MediaError("The server no longer accepts your sign-in. Remove this connection and connect again.", 409)
    if response.status_code == 404:
        return MediaError("The server does not have that.", 404)
    return MediaError("The media server answered with an error (%d)." % response.status_code, 502)


async def ask(link: Link, srv: dict, method: str, path: str, params=None, json=None, user: str = "", forbidden: str = "") -> object:
    headers = {"X-Emby-Authorization": CLIENT % _device(user) + ', Token="%s"' % srv["token"], "X-Emby-Token": srv["token"], "Accept": "application/json"}
    try:
        async with _client() as client:
            response = await client.send(await link.build(client, method, path, params, headers, json))
    except MediaError:
        raise
    except (httpx.HTTPError, OSError, ValueError):
        raise MediaError("Could not reach the media server.", 502) from None
    if response.status_code in (401, 403) and forbidden:      # the sign-in is fine but this account may not do this
        raise MediaError(forbidden, 403)
    if response.status_code >= 300:
        raise _fail(response)
    try:
        return response.json() if response.content else {}
    except ValueError:
        raise MediaError("The media server sent something unexpected.", 502) from None


def _id_or_blank(value) -> str:
    value = str(value or "")
    return value if ID.match(value) else ""


def _first_id(rows) -> str:
    for row in rows or []:
        if isinstance(row, dict) and _id_or_blank(row.get("Id")):
            return str(row["Id"])
    return ""


def norm(it: dict) -> dict:
    data = it.get("UserData") or {}
    ticks, pos = it.get("RunTimeTicks") or 0, data.get("PlaybackPositionTicks") or 0
    media = (it.get("MediaType") or "").lower()
    artists = it.get("Artists") or ([it["AlbumArtist"]] if it.get("AlbumArtist") else [])
    album_id = _id_or_blank(it.get("AlbumId"))
    # the picture to show: the item's own, else (for a song) its album's
    image = str(it.get("Id") or "") if (it.get("ImageTags") or {}).get("Primary") else album_id if it.get("AlbumPrimaryImageTag") else ""
    count = it.get("ChildCount") if isinstance(it.get("ChildCount"), int) else it.get("SongCount") if isinstance(it.get("SongCount"), int) else None
    return {"id": str(it.get("Id") or ""), "name": str(it.get("Name") or "")[:300], "type": str(it.get("Type") or ""),
            "year": it.get("ProductionYear") if isinstance(it.get("ProductionYear"), int) else None,
            "overview": str(it.get("Overview") or "")[:1500], "minutes": round(ticks / 6e8) if ticks else None,
            "seconds": int(ticks / 1e7) if ticks else None, "count": count,
            "played": bool(data.get("Played")), "favorite": bool(data.get("IsFavorite")), "progress": min(100, round(100 * pos / ticks)) if ticks and pos else 0,
            "folder": bool(it.get("IsFolder")), "has_image": bool(image), "image": image,
            "album_id": album_id, "artist_id": _first_id(it.get("ArtistItems")) or _first_id(it.get("AlbumArtists")),
            "series": str(it.get("SeriesName") or "")[:200], "season": it.get("ParentIndexNumber") if isinstance(it.get("ParentIndexNumber"), int) else None,
            "episode": it.get("IndexNumber") if isinstance(it.get("IndexNumber"), int) else None, "album": str(it.get("Album") or "")[:200],
            "artist": ", ".join(str(a) for a in artists)[:200], "media": media if media in ("video", "audio") else "",
            "collection": str(it.get("CollectionType") or "")}


def _items(result) -> list[dict]:
    rows = result if isinstance(result, list) else (result or {}).get("Items") or []
    return [norm(r) for r in rows if isinstance(r, dict) and ID.match(str(r.get("Id") or ""))]


def _album_order(row: dict) -> tuple:
    """Disc, then track, then name. Sorted here because Emby ignores these sort keys; a song with no disc number counts as disc 1."""
    return (row["season"] if row["season"] is not None else 1, row["episode"] if row["episode"] is not None else 10 ** 6, row["name"].lower())


def _may_delete(account) -> bool:
    """Whether the person's account on the media server may delete media (Jellyfin and Emby keep this in the user's policy)."""
    policy = account.get("Policy") if isinstance(account, dict) else None
    if not isinstance(policy, dict):
        return False
    return bool(policy.get("EnableContentDeletion")) or bool(policy.get("EnableContentDeletionFromFolders"))


NO_DELETE = ("Your account on the media server is not allowed to delete media. An administrator of that server can allow it "
             "(Users, your user, \"Allow media deletion\").")


def _favorite_order(row: dict) -> tuple:
    return (row["artist"].lower(), row["album"].lower()) + _album_order(row)


async def borrow_covers(link: "Link", srv: dict, user: str, rows: list[dict]) -> list[dict]:
    """Some servers (Emby, with art embedded in the files) keep the cover only on songs: an album then has no picture of its own,
    and some of its songs have none either. Give each such album, and each such song, a picture from a song of the same album.
    One extra request; if it fails the rows stay as they were."""
    want = {row["id"] for row in rows if row["type"] == "MusicAlbum" and not row["has_image"]}
    want |= {row["album_id"] for row in rows if row["type"] == "Audio" and not row["has_image"] and row["album_id"]}
    if not want:
        return rows
    try:
        found = await ask(link, srv, "GET", "/Users/%s/Items" % srv["user_id"],
                          {"IncludeItemTypes": "Audio", "Recursive": "true", "AlbumIds": ("|" if srv.get("kind") == "emby" else ",").join(sorted(want)[:200]), "ImageTypes": "Primary",
                           "Limit": 1000}, user=user)
    except MediaError:
        return rows
    cover = {}
    for song in _items(found):
        if song["album_id"] in want and song["image"] == song["id"]:
            cover.setdefault(song["album_id"], song["id"])
    for row in rows:
        key = row["id"] if row["type"] == "MusicAlbum" else row["album_id"]
        if not row["has_image"] and cover.get(key):
            row["image"], row["has_image"] = cover[key], True
    return rows


def media_router(cfg, current, same_origin, store: "ms.Servers") -> APIRouter:
    router = APIRouter()
    private_allowed = bool(getattr(cfg, "media_allow_private", False))
    # one server the owner offers to everyone (MEDIA_SHARED_URL): people pick it by name and give only their own user name and password.
    # It may be on the local network; this exact address is the only private one a non-owner can ever reach.
    try:
        shared_url = ms.clean_url(cfg.media_shared_url, True) if getattr(cfg, "media_shared_url", "") else ""
    except MediaError:
        logging.getLogger(__name__).warning("MEDIA_SHARED_URL is not a usable address; no shared media server is offered.")
        shared_url = ""
    shared_kind = getattr(cfg, "media_shared_kind", "") if getattr(cfg, "media_shared_kind", "") in ms.KINDS else "jellyfin"
    shared = {"name": getattr(cfg, "media_shared_name", "") or "The shared media server", "kind": shared_kind} if shared_url else None

    def private_ok(request: Request, who) -> None:
        request.state.private_ok = private_allowed and cfg.allows(who["role"], "admin")

    guard = role_guard(cfg, current, same_origin, "use", after=private_ok)

    api = APIRouter(dependencies=[Depends(guard)])

    def mine(request: Request, sid: str):
        if not SID.match(sid):
            raise HTTPException(status_code=404, detail="No such connection.")
        srv = store.get(request.state.who["user"], sid)
        if not srv:
            raise HTTPException(status_code=404, detail="No such connection.")
        return srv, Link(srv["url"], request.state.private_ok or (bool(shared_url) and srv["url"] == shared_url))

    def wrap(error: MediaError):
        return HTTPException(status_code=error.status, detail=str(error))

    def item_id(value: str) -> str:
        if not ID.match(value or ""):
            raise HTTPException(status_code=400, detail="Bad item.")
        return value

    @api.get("/servers")
    def servers(request: Request):
        return {"servers": store.list(request.state.who["user"]), "max": ms.MAX_SERVERS, "kinds": [{"id": k, "label": v} for k, v in ms.KINDS.items()],
                "local_ok": request.state.private_ok, "shared": shared}

    @api.post("/servers")
    async def connect(request: Request):
        user = request.state.who["user"]
        try:
            body = await request.json()
        except ValueError:
            raise HTTPException(status_code=400, detail="Bad request.")
        body = body if isinstance(body, dict) else {}
        use_shared = bool(body.get("shared")) and bool(shared_url)
        kind = shared_kind if use_shared else str(body.get("kind") or "")
        username, password = str(body.get("username") or "").strip(), str(body.get("password") or "")
        if kind not in ms.KINDS:
            raise HTTPException(status_code=400, detail="Choose Jellyfin or Emby.")
        if not username or len(username) > 128 or len(password) > 512:
            raise HTTPException(status_code=400, detail="Enter your user name and password on that server.")
        if not store.allow_attempt(user):
            raise HTTPException(status_code=429, detail="Too many tries. Wait a few minutes.")
        try:
            if use_shared:
                url, link = shared_url, Link(shared_url, True)
            else:
                url = ms.clean_url(body.get("url"), request.state.private_ok)
                link = Link(url, request.state.private_ok)
            async with _client() as client:
                try:
                    pub = await client.send(await link.build(client, "GET", "/System/Info/Public", headers={"Accept": "application/json"}))
                    info = pub.json() if pub.status_code == 200 else {}
                    if not isinstance(info, dict) or not (info.get("ServerName") or info.get("Version")):
                        raise MediaError("That address did not answer like a %s server." % ms.KINDS[kind], 400)
                    login = await client.send(await link.build(client, "POST", "/Users/AuthenticateByName",
                                                               headers={"X-Emby-Authorization": CLIENT % _device(user), "Accept": "application/json"},
                                                               json={"Username": username, "Pw": password}))
                except (httpx.HTTPError, OSError, ValueError):
                    raise MediaError("Could not reach that server. Check the address (and the port).", 502) from None
            if login.status_code in (400, 401, 403):
                raise MediaError("The server did not accept that user name and password.", 400)
            if login.status_code != 200:
                raise MediaError("The media server answered with an error (%d)." % login.status_code, 502)
            try:
                result = login.json()
                token, account = str(result["AccessToken"]), result["User"]
                user_id, user_name = str(account["Id"]), str(account.get("Name") or username)
            except (ValueError, KeyError, TypeError):
                raise MediaError("The media server sent something unexpected.", 502) from None
            if not ID.match(user_id) or not token or len(token) > 512:
                raise MediaError("The media server sent something unexpected.", 502)
            label = str(body.get("label") or "").strip() or (shared["name"] if use_shared else "") or str(info.get("ServerName") or "")
            return {"server": store.add(user, kind, url, label, user_id, user_name, token)}
        except MediaError as error:
            raise wrap(error)

    @api.delete("/servers/{sid}")
    def disconnect(sid: str, request: Request):
        if not SID.match(sid) or not store.remove(request.state.who["user"], sid):
            raise HTTPException(status_code=404, detail="No such connection.")
        return {"ok": True}

    @api.get("/servers/{sid}/home")
    async def home(sid: str, request: Request):
        srv, link = mine(request, sid)
        user = request.state.who["user"]
        uid = srv["user_id"]
        try:
            views, resume, latest, account = await asyncio.gather(
                ask(link, srv, "GET", "/Users/%s/Views" % uid, user=user),
                ask(link, srv, "GET", "/Users/%s/Items/Resume" % uid, {"Limit": 12, "MediaTypes": "Video,Audio", "Fields": "Overview"}, user=user),
                ask(link, srv, "GET", "/Users/%s/Items/Latest" % uid, {"Limit": 16, "Fields": "Overview"}, user=user),
                ask(link, srv, "GET", "/Users/%s" % uid, user=user), return_exceptions=True)
        except MediaError as error:
            raise wrap(error)
        if isinstance(views, BaseException):                  # the libraries are the one thing the page cannot do without
            raise wrap(views) if isinstance(views, MediaError) else HTTPException(status_code=502, detail="Could not reach the media server.")
        rows = {"resume": [] if isinstance(resume, BaseException) else _items(resume), "latest": [] if isinstance(latest, BaseException) else _items(latest)}
        await borrow_covers(link, srv, user, rows["resume"] + rows["latest"])
        return dict(rows, libraries=_items(views), can_delete=not isinstance(account, BaseException) and _may_delete(account))

    @api.get("/servers/{sid}/items")
    async def items(sid: str, request: Request, parent: str = "", q: str = "", start: int = 0, limit: int = 60):
        srv, link = mine(request, sid)
        params = {"Fields": "Overview", "StartIndex": max(0, min(start, 100000)), "Limit": max(1, min(limit, 100)),
                  "SortBy": "ParentIndexNumber,IndexNumber,SortName", "SortOrder": "Ascending"}
        query = q.strip()[:100]
        if query:
            params.update({"SearchTerm": query, "Recursive": "true", "SortBy": "SortName", "IncludeItemTypes": "Movie,Series,Episode,Audio,MusicAlbum,MusicArtist,Video"})
        elif parent:
            params["ParentId"] = item_id(parent)
        else:
            raise HTTPException(status_code=400, detail="Choose a library or search.")
        try:
            result = await ask(link, srv, "GET", "/Users/%s/Items" % srv["user_id"], params, user=request.state.who["user"])
        except MediaError as error:
            raise wrap(error)
        rows = await borrow_covers(link, srv, request.state.who["user"], _items(result))
        return {"items": rows, "total": result.get("TotalRecordCount") if isinstance(result, dict) else None}

    @api.get("/servers/{sid}/music")
    async def music(sid: str, request: Request, kind: str = "albums", library: str = "", artist: str = "", parent: str = "", order: str = "",
                    limit: int = 60, start: int = 0, q: str = "", sort: str = ""):
        """Music shelves: albums, recently added albums, recently played songs, playlists, artists, an artist's top songs, and the
        songs of one album or playlist (a playlist keeps its own order)."""
        srv, link = mine(request, sid)
        uid, user = srv["user_id"], request.state.who["user"]
        params = {"Fields": "ChildCount,Overview", "Recursive": "true", "Limit": max(1, min(limit, 200)), "EnableTotalRecordCount": "true"}
        if library:
            params["ParentId"] = item_id(library)
        if artist:
            params["ArtistIds"] = item_id(artist)
        path = "/Users/%s/Items" % uid
        if kind == "albums":
            params.update({"IncludeItemTypes": "MusicAlbum", "SortBy": "SortName", "SortOrder": "Ascending"})
        elif kind == "recent":
            params.update({"IncludeItemTypes": "MusicAlbum", "SortBy": "DateCreated,SortName", "SortOrder": "Descending"})
        elif kind == "played":
            params.update({"IncludeItemTypes": "Audio", "Filters": "IsPlayed", "SortBy": "DatePlayed", "SortOrder": "Descending"})
        elif kind == "songs":                                  # every song, a page at a time, optionally searched
            params.update({"IncludeItemTypes": "Audio", "StartIndex": max(0, min(start, 1000000)),
                           "SortBy": "DateCreated,SortName" if sort == "recent" else "SortName", "SortOrder": "Descending" if sort == "recent" else "Ascending"})
            if q.strip():
                params["SearchTerm"] = q.strip()[:100]
        elif kind == "favorites":
            params.update({"IncludeItemTypes": "Audio", "Filters": "IsFavorite", "Limit": max(1, min(limit, 2000))})
        elif kind == "top":
            if not artist:
                raise HTTPException(status_code=400, detail="Choose an artist.")
            params.update({"IncludeItemTypes": "Audio", "SortBy": "PlayCount,SortName", "SortOrder": "Descending"})
        elif kind == "playlists":
            params.pop("ParentId", None)                       # playlists live in their own place, not inside the music library
            params.update({"IncludeItemTypes": "Playlist", "SortBy": "SortName", "SortOrder": "Ascending"})
        elif kind == "artists":
            path = "/Artists/AlbumArtists"
            params.update({"UserId": uid, "SortBy": "SortName", "SortOrder": "Ascending"})
            params.pop("Recursive")
        elif kind == "tracks":
            params = {"Fields": "ChildCount", "ParentId": item_id(parent), "Limit": max(1, min(limit, 2000))}
        else:
            raise HTTPException(status_code=400, detail="Unknown music list.")
        try:
            result = await ask(link, srv, "GET", path, params, user=user)
        except MediaError as error:
            raise wrap(error)
        rows = _items(result)
        if kind == "favorites":
            rows.sort(key=_favorite_order)
        elif kind == "tracks" and order != "list":                 # an album in disc and track order; a playlist keeps its own order
            rows.sort(key=_album_order)
        if kind != "artists" and kind != "playlists":
            rows = await borrow_covers(link, srv, user, rows)
        return {"items": rows, "total": result.get("TotalRecordCount") if isinstance(result, dict) else None}

    @api.get("/servers/{sid}/item/{iid}")
    async def item(sid: str, iid: str, request: Request):
        srv, link = mine(request, sid)
        try:
            raw = await ask(link, srv, "GET", "/Users/%s/Items/%s" % (srv["user_id"], item_id(iid)), user=request.state.who["user"])
        except MediaError as error:
            raise wrap(error)
        if not isinstance(raw, dict):
            raise HTTPException(status_code=502, detail="The media server sent something unexpected.")
        out = norm(dict(raw, Id=raw.get("Id") or iid))
        await borrow_covers(link, srv, request.state.who["user"], [out])
        sources = raw.get("MediaSources") or []
        container = str((sources[0].get("Container") if sources and isinstance(sources[0], dict) else raw.get("Container")) or "").lower().split(",")[0]
        out["container"] = container
        out["play"] = "direct" if container in DIRECT_OK else "convert"
        out["genres"] = [str(g)[:40] for g in (raw.get("Genres") or [])[:8]]
        return out

    @api.delete("/servers/{sid}/item/{iid}")
    async def delete_item(sid: str, iid: str, request: Request):
        """Delete a song from the person's media server, file and all. The server itself decides whether this account may.

        Only a single song: the item is looked up first, and anything else (an album, a series, a folder, a film) is
        refused here, because the media server would delete it with every file inside."""
        srv, link = mine(request, sid)
        iid, who = item_id(iid), request.state.who["user"]
        try:
            raw = await ask(link, srv, "GET", "/Users/%s/Items/%s" % (srv["user_id"], iid), user=who)
            if not isinstance(raw, dict) or raw.get("Type") != "Audio" or raw.get("IsFolder"):
                raise HTTPException(status_code=400, detail="Only a single song can be deleted from here.")
            await ask(link, srv, "DELETE", "/Items/%s" % iid, user=who, forbidden=NO_DELETE)
        except MediaError as error:
            raise wrap(error)
        return {"ok": True}

    @api.get("/servers/{sid}/image/{iid}")
    async def image(sid: str, iid: str, request: Request, size: int = 360):
        srv, link = mine(request, sid)
        try:
            async with _client() as client:
                req = await link.build(client, "GET", "/Items/%s/Images/Primary" % item_id(iid), {"maxHeight": max(60, min(size, 900)), "quality": 85},
                                       {"X-Emby-Token": srv["token"], "Accept": "image/*"})
                response = await client.send(req)
        except MediaError as error:
            raise wrap(error)
        except (httpx.HTTPError, OSError, ValueError):
            raise HTTPException(status_code=502, detail="Could not reach the media server.")
        data = response.content
        kind = _sniff(data) if response.status_code == 200 and len(data) <= MAX_IMAGE else None
        if not kind:
            raise HTTPException(status_code=404, detail="No picture.")
        return Response(content=data, media_type=kind, headers={"Cache-Control": "private, max-age=3600", "X-Content-Type-Options": "nosniff"})

    @api.get("/servers/{sid}/stream/{iid}")
    async def stream(sid: str, iid: str, request: Request, mode: str = "direct", kind: str = "video"):
        srv, link = mine(request, sid)
        iid = item_id(iid)
        audio = kind == "audio"
        if mode == "convert":
            path = ("/Audio/%s/stream.mp3?%s" if audio else "/Videos/%s/stream.mp4?%s") % (iid, AUDIO_CONVERT if audio else VIDEO_CONVERT)
        else:
            path = ("/Audio/%s/stream?static=true" if audio else "/Videos/%s/stream?static=true") % iid
        headers = {"X-Emby-Token": srv["token"], "Accept-Encoding": "identity"}
        if mode != "convert" and request.headers.get("range"):
            headers["Range"] = request.headers["range"]
        client = _client()
        try:
            response = await client.send(await link.build(client, "GET", path, headers=headers), stream=True)
        except MediaError as error:
            await client.aclose()
            raise wrap(error)
        except (httpx.HTTPError, OSError, ValueError):
            await client.aclose()
            raise HTTPException(status_code=502, detail="Could not reach the media server.")
        ctype = (response.headers.get("content-type") or "").split(";")[0].strip().lower()
        if response.status_code not in (200, 206) or not (ctype.startswith("video/") or ctype.startswith("audio/")):
            code = response.status_code
            await response.aclose()
            await client.aclose()
            raise HTTPException(status_code=409 if code in (401, 403) else 404 if code == 404 else 502,
                                detail="The server would not play that." if code != 404 else "The server does not have that.")
        out = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"}
        for name in ("content-length", "content-range", "accept-ranges"):
            if response.headers.get(name):
                out[name.title()] = response.headers[name]

        async def body():
            try:
                async for chunk in response.aiter_bytes():
                    yield chunk
            finally:
                await response.aclose()
                await client.aclose()
        return StreamingResponse(body(), status_code=response.status_code, media_type=ctype, headers=out)

    @api.post("/servers/{sid}/played/{iid}")
    async def played(sid: str, iid: str, request: Request):
        srv, link = mine(request, sid)
        try:
            await ask(link, srv, "POST", "/Users/%s/PlayedItems/%s" % (srv["user_id"], item_id(iid)), user=request.state.who["user"])
        except MediaError as error:
            raise wrap(error)
        return {"ok": True}

    @api.post("/servers/{sid}/favorite/{iid}")
    async def favorite(sid: str, iid: str, request: Request):
        """Heart or un-heart an item on the person's own media server: {"on": true|false}."""
        srv, link = mine(request, sid)
        try:
            body = await request.json()
        except ValueError:
            body = {}
        on = bool(body.get("on")) if isinstance(body, dict) else False
        try:
            await ask(link, srv, "POST" if on else "DELETE", "/Users/%s/FavoriteItems/%s" % (srv["user_id"], item_id(iid)), user=request.state.who["user"])
        except MediaError as error:
            raise wrap(error)
        return {"ok": True, "favorite": on}

    router.include_router(api)
    return router
