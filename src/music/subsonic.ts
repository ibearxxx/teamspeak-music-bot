import { createHash, randomBytes } from "node:crypto";
import axios from "axios";
import { subsonicRestUrl, type SubsonicConfig } from "../data/config.js";
import { parseLyrics } from "./netease.js";
import { SongUrlUnavailable, type Album, type LyricLine, type MusicProvider, type Playlist, type Song } from "./provider.js";

interface SubsonicSong {
  id: string;
  title: string;
  artist?: string;
  album?: string;
  duration?: number;
  coverArt?: string;
}

interface SubsonicCollection {
  id: string;
  name: string;
  artist?: string;
  coverArt?: string;
  songCount?: number;
}

interface SubsonicPlaylist extends SubsonicCollection {
  comment?: string;
  entry?: SubsonicSong[];
}

interface SearchResponse {
  searchResult3?: { song?: SubsonicSong[]; album?: SubsonicCollection[] };
}

interface StructuredLyrics {
  line?: { start?: number; value: string }[];
}

const RASTER_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif", "image/avif", "image/bmp"]);
const COVER_LIMIT = 8 * 1024 * 1024;
const TIMEOUT = 20_000;
const HTTP_HEADERS = { userAgent: "tsmusicbot/1.0", accept: "application/json, */*" };
const COVER_PATH = "/api/music/subsonic/cover";
const http = axios.create({
  timeout: TIMEOUT,
  maxRedirects: 0,
  headers: { "User-Agent": HTTP_HEADERS.userAgent, Accept: HTTP_HEADERS.accept },
});

class SubsonicError extends Error {
  constructor(message: string, readonly code?: number) {
    super(message);
  }
}

function requestError(err: unknown): SubsonicError {
  if (axios.isAxiosError(err)) {
    if (err.response) return new SubsonicError(`Subsonic 请求失败（HTTP ${err.response.status}）`);
    if (err.code === "ECONNABORTED" || err.code === "ETIMEDOUT") return new SubsonicError("连接 Subsonic 超时");
  }
  return new SubsonicError("无法连接 Subsonic，请检查服务地址和网络");
}

function isCoverId(id: string): boolean {
  return !!id.trim() && id.length <= 1024 && !/[\x00-\x1f\x7f\\]/u.test(id) && !id.includes("://") && !id.trimStart().startsWith("//");
}

export class SubsonicProvider implements MusicProvider {
  readonly platform = "subsonic" as const;

  constructor(private config: SubsonicConfig) {}

  configure(config: SubsonicConfig): void {
    this.config = config;
  }

  private coverUrl(id?: string): string {
    // Some servers hand back a ready-made absolute URL instead of an opaque cover
    // id; pass it straight through so clients can load it.
    if (id && /^https?:\/\//i.test(id)) return id;
    return id && isCoverId(id) ? `${COVER_PATH}?${new URLSearchParams({ id })}` : "";
  }

  private mapSong(song: SubsonicSong): Song {
    return {
      id: song.id, name: song.title, artist: song.artist ?? "", album: song.album ?? "",
      duration: song.duration ?? 0, coverUrl: this.coverUrl(song.coverArt), platform: this.platform,
    };
  }

  private mapPlaylist(playlist: SubsonicPlaylist): Playlist {
    return {
      id: playlist.id, name: playlist.name, coverUrl: this.coverUrl(playlist.coverArt),
      songCount: playlist.songCount ?? playlist.entry?.length ?? 0, platform: this.platform,
    };
  }

  private url(method: string, params: Record<string, string | number>, config = this.config): URL {
    const rest = subsonicRestUrl(config.serverUrl);
    if (!rest || !config.username || !config.password) {
      throw new SubsonicError("请填写有效的 Subsonic 服务器地址、用户名和密码");
    }
    const url = new URL(`${method}.view`, rest);
    const salt = randomBytes(16).toString("hex");
    const token = createHash("md5").update(config.password + salt, "utf8").digest("hex");
    url.search = new URLSearchParams({ u: config.username, s: salt, t: token, v: "1.16.1", c: "tsmusicbot", f: "json" }).toString();
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
    return url;
  }

  private async request<T>(method: string, params: Record<string, string | number> = {}, config = this.config): Promise<T> {
    const url = this.url(method, params, config);
    type Envelope = { "subsonic-response"?: T & { status: string; error?: { code?: number } } };
    let data: Envelope;
    try {
      ({ data } = await http.get<Envelope>(url.href, { responseType: "json" }));
    } catch (err) {
      throw requestError(err);
    }
    const result = data?.["subsonic-response"];
    if (result?.status === "ok") return result;
    if (result?.status !== "failed") throw new SubsonicError("服务器未返回有效的 Subsonic JSON 响应");
    const code = result.error?.code;
    if (code === 40) throw new SubsonicError("Subsonic 用户名或密码错误", code);
    if (code === 50) throw new SubsonicError("Subsonic 账户无权执行此操作", code);
    if (code === 70) throw new SubsonicError("Subsonic 中找不到该项目", code);
    throw new SubsonicError(`Subsonic 请求失败${Number.isInteger(code) ? `（错误码 ${code}）` : ""}`, code);
  }

  async testConnection(config = this.config): Promise<{ ok: boolean; serverName?: string; version?: string; error?: string }> {
    try {
      const result = await this.request<{ type?: string; serverVersion?: string; version?: string }>("ping", {}, config);
      return { ok: true, serverName: result.type, version: result.serverVersion ?? result.version };
    } catch (err) {
      return { ok: false, error: err instanceof SubsonicError ? err.message : "Subsonic 连接失败" };
    }
  }

  async search(query: string, limit = 20, offset = 0): Promise<{ songs: Song[]; playlists: Playlist[]; albums: Album[] }> {
    limit = Math.min(100, Math.max(1, limit));
    offset = Math.max(0, offset);
    const config = this.config;
    const params = { query, songCount: limit, songOffset: offset, albumCount: limit, albumOffset: offset, artistCount: 0 };
    const [result, playlists] = await Promise.all([
      this.request<SearchResponse>("search3", params, config),
      this.listPlaylists(config).catch(() => []),
    ]);
    const playlistQuery = query.trim().toLowerCase();
    return {
      songs: (result.searchResult3?.song ?? []).map((song) => this.mapSong(song)),
      albums: (result.searchResult3?.album ?? []).map((album) => ({
        id: album.id, name: album.name, artist: album.artist ?? "",
        coverUrl: this.coverUrl(album.coverArt), songCount: album.songCount ?? 0, platform: this.platform,
      })),
      // The Subsonic search endpoint only covers tracks, albums and artists.
      playlists: playlists.filter((playlist) => playlist.name.toLowerCase().includes(playlistQuery)).slice(offset, offset + limit),
    };
  }

  async getSongUrl(id: string) {
    if (!id) return null;
    try {
      // FFmpeg opens the stream directly and can issue Range requests.
      return { url: this.url("stream", { id }).href, httpHeaders: HTTP_HEADERS };
    } catch (err) {
      throw new SongUrlUnavailable({
        platform: this.platform, songId: id, code: "upstream_request_failed",
        message: err instanceof SubsonicError ? err.message : "无法生成 Subsonic 播放地址",
      });
    }
  }

  getQuality(): string { return "direct"; }
  setQuality(): void {}

  private async song(id: string, config = this.config): Promise<SubsonicSong | undefined> {
    const result = await this.request<{ song?: SubsonicSong }>("getSong", { id }, config);
    return result.song;
  }

  async getSongDetail(id: string): Promise<Song | null> {
    try {
      const song = await this.song(id);
      return song ? this.mapSong(song) : null;
    } catch (err) {
      if (err instanceof SubsonicError && err.code === 70) return null;
      throw err;
    }
  }

  private async playlist(id: string): Promise<SubsonicPlaylist | undefined> {
    try {
      return (await this.request<{ playlist?: SubsonicPlaylist }>("getPlaylist", { id })).playlist;
    } catch (err) {
      if (err instanceof SubsonicError && err.code === 70) return undefined;
      throw err;
    }
  }

  async getPlaylistSongs(id: string): Promise<Song[]> {
    return ((await this.playlist(id))?.entry ?? []).map((song) => this.mapSong(song));
  }

  async getPlaylistDetail(id: string) {
    const playlist = await this.playlist(id);
    if (!playlist) return null;
    return { ...this.mapPlaylist(playlist), description: playlist.comment ?? "" };
  }

  async getAlbumSongs(id: string): Promise<Song[]> {
    try {
      const { album } = await this.request<{ album?: { song?: SubsonicSong[] } }>("getAlbum", { id });
      return (album?.song ?? []).map((song) => this.mapSong(song));
    } catch (err) {
      if (err instanceof SubsonicError && err.code === 70) return [];
      throw err;
    }
  }

  private async listPlaylists(config: SubsonicConfig): Promise<Playlist[]> {
    const result = await this.request<{ playlists?: { playlist?: SubsonicPlaylist[] } }>("getPlaylists", {}, config);
    return (result.playlists?.playlist ?? []).map((playlist) => this.mapPlaylist(playlist));
  }

  getUserPlaylists(): Promise<Playlist[]> { return this.listPlaylists(this.config); }
  async getRecommendPlaylists(): Promise<Playlist[]> { return []; }

  async getLyrics(id: string): Promise<LyricLine[]> {
    const config = this.config;
    try {
      const { lyricsList } = await this.request<{ lyricsList?: { structuredLyrics?: StructuredLyrics[] } }>(
        "getLyricsBySongId", { id }, config,
      );
      for (const lyrics of lyricsList?.structuredLyrics ?? []) {
        const lines = (lyrics.line ?? []).filter((line): line is { start: number; value: string } =>
          typeof line.start === "number" && Number.isFinite(line.start));
        if (lines.length) {
          return lines.map((line) => ({
            time: line.start / 1000, text: line.value,
          })).sort((a, b) => a.time - b.time);
        }
      }
    } catch {
      // Older Subsonic servers only provide the artist/title lookup.
    }
    try {
      const song = await this.song(id, config);
      if (!song?.artist || !song.title) return [];
      const { lyrics } = await this.request<{ lyrics?: { value?: string } }>(
        "getLyrics", { artist: song.artist, title: song.title }, config,
      );
      return parseLyrics(lyrics?.value ?? "");
    } catch {
      return [];
    }
  }

  async getCover(id: string, size = 300): Promise<{ data: Buffer; contentType: string } | null> {
    if (!isCoverId(id)) return null;
    const url = this.url("getCoverArt", { id, size });
    try {
      const res = await http.get<Buffer>(url.href, {
        responseType: "arraybuffer", maxContentLength: COVER_LIMIT,
        validateStatus: (status) => status === 200 || status === 204 || status === 404,
      });
      const contentType = String(res.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
      return res.status === 200 && RASTER_TYPES.has(contentType) ? { data: res.data, contentType } : null;
    } catch (err) {
      throw requestError(err);
    }
  }

  getProfileCover(coverUrl: string): Promise<Buffer | null> | undefined {
    if (!coverUrl.startsWith(`${COVER_PATH}?`)) return undefined;
    const id = new URLSearchParams(coverUrl.slice(COVER_PATH.length)).get("id");
    return id ? this.getCover(id, 200).then((cover) => cover?.data ?? null) : undefined;
  }

  async getAuthStatus() {
    return { loggedIn: (await this.testConnection()).ok };
  }

  async getQrCode(): Promise<never> { throw new Error("请在设置中配置 Subsonic 连接"); }
  async checkQrCodeStatus(): Promise<"expired"> { return "expired"; }
  setCookie(): void {}
  getCookie(): string { return ""; }
}
