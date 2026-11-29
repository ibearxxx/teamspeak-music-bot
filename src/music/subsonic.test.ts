import { createHash } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SubsonicProvider } from "./subsonic.js";
import { subsonicRestUrl } from "../data/config.js";

const password = "测试密码& +";
const song = { id: "track-歌+1", title: "测试曲", artist: "演唱者", album: "专辑", duration: 190, coverArt: "tr-123" };
const urls: URL[] = [];

function send(res: ServerResponse, payload: object = {}) {
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({ "subsonic-response": {
    status: "ok", version: "1.16.1", serverVersion: "1.0.0", type: "test-server", ...payload,
  } }));
}

const server = createServer((req, res) => {
  const url = new URL(req.url!, "http://localhost");
  urls.push(url);
  if (req.headers["user-agent"] !== "tsmusicbot/1.0" || req.headers.accept !== "application/json, */*") {
    res.writeHead(403).end();
    return;
  }
  const p = url.searchParams;
  if (p.get("u") !== "listener" || !p.get("s") ||
      p.get("t") !== createHash("md5").update(password + p.get("s")).digest("hex")) {
    send(res, { status: "failed", error: { code: 40, message: url.href } });
    return;
  }
  switch (url.pathname) {
    case "/proxy/rest/ping.view":
      return send(res);
    case "/proxy/rest/search3.view": {
      const candidates = Array.from({ length: 6 }, (_, i) => ({ ...song, id: `track-${i}` }));
      const count = Number(p.get("songCount"));
      const offset = Number(p.get("songOffset"));
      return send(res, { searchResult3: {
        song: candidates.slice(offset, offset + count),
        album: Number(p.get("albumCount")) > 0 && Number(p.get("albumOffset")) === 0
          ? [{ id: "album-1", name: "专辑", songCount: 1, coverArt: "al-1" }] : [],
      } });
    }
    case "/proxy/rest/getPlaylists.view":
      return send(res, { playlists: { playlist: [{ id: "list/一", name: "同步歌单", songCount: 1 }] } });
    case "/proxy/rest/getPlaylist.view":
      return send(res, { playlist: { id: p.get("id"), name: "同步歌单", comment: "说明", entry: [song] } });
    case "/proxy/rest/getAlbum.view":
      return send(res, { album: { song: [song] } });
    case "/proxy/rest/getSong.view":
      return p.get("id") === "missing"
        ? send(res, { status: "failed", error: { code: 70 } })
        : send(res, { song });
    case "/proxy/rest/getLyricsBySongId.view":
      return p.get("id") === "legacy"
        ? send(res, { status: "failed", error: { code: 0 } })
        : send(res, { lyricsList: { structuredLyrics: [
            { lang: "und", synced: false, line: [{ value: "Unsynchronized lyrics" }] },
            { lang: "zh", synced: true, line: [{ start: 1500, value: "歌词" }] },
          ] } });
    case "/proxy/rest/getLyrics.view":
      return send(res, { lyrics: { value: "[00:02.50]旧版歌词" } });
    case "/proxy/rest/getCoverArt.view":
      res.setHeader("Content-Type", p.get("id") === "html" ? "text/html" : "image/png");
      return res.end("cover bytes");
    case "/proxy/rest/stream.view":
      if (req.headers.range !== "bytes=0-4") return res.writeHead(416).end();
      res.writeHead(206, { "Content-Type": "audio/mpeg", "Content-Range": "bytes 0-4/5" });
      return res.end("audio");
    default:
      res.writeHead(404).end();
  }
});

let provider: SubsonicProvider;
let serverUrl: string;
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  serverUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/proxy/rest/`;
  provider = new SubsonicProvider({ serverUrl, username: "listener", password });
});
beforeEach(() => { urls.length = 0; });
afterAll(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });

describe("SubsonicProvider", () => {
  it("authenticates with a fresh salt and exposes safe connection errors", async () => {
    await expect(provider.testConnection()).resolves.toEqual({ ok: true, serverName: "test-server", version: "1.0.0" });
    await expect(provider.testConnection({ serverUrl, username: "listener", password: "wrong" }))
      .resolves.toEqual({ ok: false, error: "Subsonic 用户名或密码错误" });
    expect(urls[0].searchParams.get("s")).not.toBe(urls[1].searchParams.get("s"));
    expect(urls.every((url) => !url.searchParams.has("p"))).toBe(true);
    expect(subsonicRestUrl("https://host/prefix")?.href).toBe("https://host/prefix/rest/");
    expect(subsonicRestUrl("https://user:pass@host/rest")).toBeNull();
  });

  it("uses standard counts and offsets for search3", async () => {
    const first = await provider.search("歌手", 2);
    const second = await provider.search("歌手", 2, 2);
    expect(first.songs.map(({ id }) => id)).toEqual(["track-0", "track-1"]);
    expect(second.songs.map(({ id }) => id)).toEqual(["track-2", "track-3"]);
    expect(first.albums[0]).toMatchObject({ platform: "subsonic", coverUrl: "/api/music/subsonic/cover?id=al-1" });
    const searches = urls.filter((url) => url.pathname.endsWith("search3.view"));
    expect(searches.map(({ searchParams }) => [
      searchParams.get("query"), searchParams.get("songCount"), searchParams.get("songOffset"),
    ])).toEqual([["歌手", "2", "0"], ["歌手", "2", "2"]]);
    expect((await provider.search("同步")).playlists[0]).toMatchObject({ id: "list/一", platform: "subsonic" });
  });

  it("loads albums, playlists, song details and both lyric APIs", async () => {
    await expect(provider.getSongDetail("missing")).resolves.toBeNull();
    const detail = await provider.getSongDetail(song.id);
    expect(detail).toMatchObject({
      id: song.id, name: song.title, platform: "subsonic", duration: 190, coverUrl: "/api/music/subsonic/cover?id=tr-123",
    });
    await expect(provider.getAlbumSongs("album-1")).resolves.toEqual([detail]);
    await expect(provider.getPlaylistSongs("list/一")).resolves.toEqual([detail]);
    await expect(provider.getPlaylistDetail("list/一")).resolves.toMatchObject({ description: "说明", songCount: 1 });
    await expect(provider.getLyrics(song.id)).resolves.toEqual([{ time: 1.5, text: "歌词" }]);
    await expect(provider.getLyrics("legacy")).resolves.toEqual([{ time: 2.5, text: "旧版歌词" }]);
  });

  it("opens the authenticated stream with a Range request and serves only image covers", async () => {
    const stream = await provider.getSongUrl(song.id);
    expect(urls).toHaveLength(0);
    const response = await fetch(stream!.url, { headers: {
      Range: "bytes=0-4", "User-Agent": stream!.httpHeaders.userAgent, Accept: stream!.httpHeaders.accept,
    } });
    expect(response.status).toBe(206);
    expect(await response.text()).toBe("audio");
    expect(urls[0].searchParams.get("id")).toBe(song.id);
    await expect(provider.getCover("tr-123")).resolves.toMatchObject({ contentType: "image/png", data: Buffer.from("cover bytes") });
    await expect(provider.getCover("html")).resolves.toBeNull();
    const requestCount = urls.length;
    await expect(provider.getCover("al-https://example.test/cover.jpg")).resolves.toBeNull();
    expect(urls).toHaveLength(requestCount);
  });
});
