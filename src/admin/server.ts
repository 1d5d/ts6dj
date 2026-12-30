import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { Config } from "../config.js";
import type { MusicController, PlayMode } from "../controller.js";
import type { TrackInfo } from "../audio/ytdlp.js";
import {
  isPlaylistUrl,
  isYouTubeUrl,
  extractVideoId,
  playerPoolStatus,
  probeCandidate,
  resetCandidateBreaker,
  resolvePlaylist,
  searchTracks,
  setCandidateEnabled,
  setCandidateOrder,
  ytdlpRuntimeInfo,
  type CandidateProbeResult,
} from "../audio/ytdlp.js";
import { enqueueTracks } from "../queue/enqueue.js";
import {
  VINYL_MODES,
  isVinylMode,
  type AvatarPreview,
  type VinylMode,
} from "../ts/avatar.js";
import type { AvatarModeChangeResult, AvatarRuntimeStatus } from "../avatarManager.js";
import { Auth } from "./auth.js";
import type { LogCapture, LogLine } from "./logcapture.js";
import { resolveClientIp, isHttpsRequest } from "./net.js";
import { RateLimiter } from "./ratelimit.js";
import { appCss, appHtml, appJs } from "./ui.js";

const ADMIN_REQUESTER = "админ-панель";
const DEFAULT_PROBE_SOURCE = "https://www.youtube.com/watch?v=A2VpR8HahKc";
const MAX_BODY_BYTES = 64 * 1024;
const THUMB_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_TITLE_LENGTH = 300;
const MAX_SEARCH_QUERY_LENGTH = 200;
const THUMB_CACHE_MAX = 100;
const THUMB_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const THUMB_MAX_BYTES = 512 * 1024;
const THUMB_TIMEOUT_MS = 5000;
const THUMB_ALLOWED_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const MAX_ACTIVE_THUMB_FETCHES = 8;
const MAX_CONCURRENT_PROBES = 2;
const MAX_SSE_PER_SESSION = 2;
const MAX_SSE_GLOBAL = 20;
const MAX_PENDING_SSE_BYTES = 1024 * 1024;
const MAX_PENDING_SSE_CHUNKS = 5000;

export interface AdminDeps {
  readonly config: Config;
  readonly capture: LogCapture;
  readonly getController: () => MusicController | null;
  readonly isTsConnected: () => boolean;
  readonly onRestart: () => void;
  readonly getAvatarMode: () => VinylMode;
  readonly setAvatarMode: (mode: VinylMode) => Promise<AvatarModeChangeResult>;
  readonly getAvatarPreview: () => AvatarPreview | null;
  readonly getAvatarStatus: () => AvatarRuntimeStatus;
}

export interface AdminServer {
  readonly server: Server;
  readonly port: number;
  readonly scheme: "http" | "https";
  readonly url: string;
  close(): Promise<void>;
}

interface AdminRuntime {
  readonly streams: Map<ServerResponse, { sessionToken: string; revoke: () => void }>;
  readonly auth: Auth;
  readonly useTls: boolean;
  readonly trustedProxies: readonly string[];
  readonly behindProxy: boolean;
  readonly publicOrigin: string | undefined;
  readonly limiters: {
    readonly api: RateLimiter;
    readonly login: RateLimiter;
    readonly search: RateLimiter;
    readonly queueAdd: RateLimiter;
    readonly thumb: RateLimiter;
    readonly playersTest: RateLimiter;
    readonly avatarMode: RateLimiter;
    readonly restart: RateLimiter;
  };
  activeProbes: number;
  activeSseTotal: number;
  readonly activeSseBySession: Map<string, number>;
}

function enforceLimit(limiter: RateLimiter, key: string, res: ServerResponse): boolean {
  const result = limiter.take(key);
  if (result.allowed) return true;
  sendError(res, 429, "слишком много запросов, попробуйте позже", {
    "Retry-After": String(result.retryAfterSec),
  });
  return false;
}

interface ProbeTask {
  status: "running" | "done";
  result?: CandidateProbeResult | undefined;
}

interface CachedThumb {
  readonly contentType: string;
  readonly data: Buffer;
}

const probeTasks = new Map<string, ProbeTask>();
const thumbCache = new Map<string, CachedThumb>();
const thumbInFlight = new Map<string, Promise<CachedThumb | null>>();
let thumbCacheBytes = 0;
let activeThumbFetches = 0;

async function readResponseLimited(response: Response, maxBytes: number): Promise<Buffer | null> {
  const rawLength = response.headers.get("content-length");
  if (rawLength !== null) {
    const length = Number.parseInt(rawLength, 10);
    if (Number.isFinite(length) && length > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
  }
  if (response.body === null) return null;
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(Buffer.from(value));
    }
  } catch {
    await reader.cancel().catch(() => undefined);
    return null;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // поток уже закрыт
    }
  }
  return total === 0 ? null : Buffer.concat(chunks, total);
}

function evictThumbCache(): void {
  while (thumbCache.size > THUMB_CACHE_MAX || thumbCacheBytes > THUMB_CACHE_MAX_BYTES) {
    const oldestKey = thumbCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = thumbCache.get(oldestKey);
    if (oldest !== undefined) thumbCacheBytes = Math.max(0, thumbCacheBytes - oldest.data.length);
    thumbCache.delete(oldestKey);
  }
}

async function fetchThumbnail(id: string): Promise<CachedThumb | null> {
  const cached = thumbCache.get(id);
  if (cached !== undefined) {
    // Освежаем позицию в LRU.
    thumbCache.delete(id);
    thumbCache.set(id, cached);
    return cached;
  }
  const pending = thumbInFlight.get(id);
  if (pending !== undefined) return pending;
  if (activeThumbFetches >= MAX_ACTIVE_THUMB_FETCHES) return null;

  activeThumbFetches++;
  const promise = (async (): Promise<CachedThumb | null> => {
    try {
      for (const file of ["mqdefault.jpg", "hqdefault.jpg"]) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), THUMB_TIMEOUT_MS);
        try {
          const response = await fetch(`https://i.ytimg.com/vi/${id}/${file}`, {
            redirect: "error",
            signal: controller.signal,
          });
          if (!response.ok) {
            await response.body?.cancel().catch(() => undefined);
            continue;
          }
          const contentType = (response.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
          if (!THUMB_ALLOWED_TYPES.has(contentType)) {
            await response.body?.cancel().catch(() => undefined);
            continue;
          }
          const data = await readResponseLimited(response, THUMB_MAX_BYTES);
          if (data === null) continue;
          const bytes = Buffer.from(data);
          const mime = bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255])) ? "image/jpeg"
            : bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" ? "image/png"
            : bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP" ? "image/webp" : null;
          if (!mime) continue;
          const entry: CachedThumb = { contentType: mime, data };
          thumbCache.set(id, entry);
          thumbCacheBytes += data.length;
          evictThumbCache();
          return entry;
        } catch {
          // Пробуем следующий размер; при неудаче всех — 404.
        } finally {
          clearTimeout(timer);
        }
      }
      return null;
    } finally {
      activeThumbFetches = Math.max(0, activeThumbFetches - 1);
    }
  })();

  thumbInFlight.set(id, promise);
  try {
    return await promise;
  } finally {
    thumbInFlight.delete(id);
  }
}

async function handleThumbnail(
  idRaw: string,
  res: ServerResponse,
  runtime: AdminRuntime,
  ip: string,
): Promise<void> {
  if (!enforceLimit(runtime.limiters.thumb, ip, res)) return;
  let id: string;
  try {
    id = decodeURIComponent(idRaw);
  } catch {
    return sendError(res, 400, "некорректный id видео");
  }
  if (!THUMB_ID_RE.test(id)) return sendError(res, 400, "некорректный id видео");
  const thumb = await fetchThumbnail(id);
  if (thumb === null) return sendError(res, 404, "превью недоступно");
  res.writeHead(200, {
    "Content-Type": thumb.contentType,
    "Content-Length": String(thumb.data.length),
    "Cache-Control": "private, max-age=86400, immutable",
  });
  res.end(thumb.data);
}

function trimProbeTasks(): void {
  if (probeTasks.size <= 50) return;
  for (const [key, task] of probeTasks) {
    if (probeTasks.size <= 50) break;
    if (task.status === "done") probeTasks.delete(key);
  }
}

function isLoopback(bind: string): boolean {
  return bind === "127.0.0.1" || bind === "::1" || bind === "localhost";
}

function setSecurityHeaders(res: ServerResponse, secure: boolean): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  );
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  if (secure) res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  res.setHeader("Cache-Control", "no-store");
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(data.length),
    ...headers,
  });
  res.end(data);
}

function sendError(res: ServerResponse, status: number, error: string, headers: Record<string, string> = {}): void {
  sendJson(res, status, { error }, headers);
}

function sendText(res: ServerResponse, status: number, contentType: string, body: string): void {
  const data = Buffer.from(body);
  res.writeHead(status, { "Content-Type": contentType, "Content-Length": String(data.length) });
  res.end(data);
}

type JsonBodyResult =
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly status: number; readonly error: string; readonly close?: boolean };

function sendBodyError(res: ServerResponse, body: Extract<JsonBodyResult, { ok: false }>): void {
  sendError(res, body.status, body.error, body.close === true ? { Connection: "close" } : {});
}

async function readJsonObject(req: IncomingMessage): Promise<JsonBodyResult> {
  const contentType = req.headers["content-type"];
  const mediaType = (Array.isArray(contentType) ? (contentType[0] ?? "") : (contentType ?? ""))
    .split(";")[0]
    ?.trim()
    .toLowerCase();
  const rawLength = req.headers["content-length"];
  const declaredLength =
    rawLength === undefined
      ? 0
      : Number.parseInt(Array.isArray(rawLength) ? (rawLength[0] ?? "") : rawLength, 10);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    return { ok: false, status: 413, error: "тело запроса слишком большое", close: true };
  }
  const hasBody = req.headers["transfer-encoding"] !== undefined || (Number.isFinite(declaredLength) && declaredLength > 0);
  if (hasBody && mediaType !== "application/json") {
    return { ok: false, status: 415, error: "ожидался Content-Type application/json", close: true };
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buffer.length;
    if (size > MAX_BODY_BYTES) {
      return { ok: false, status: 413, error: "тело запроса слишком большое", close: true };
    }
    chunks.push(buffer);
  }
  if (size === 0) return { ok: true, value: {} };
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: "ожидался JSON-объект" };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, status: 400, error: "некорректный JSON" };
  }
}

/** Защита от CSRF: кастомный заголовок, Sec-Fetch-Site и совпадение Origin. */
function checkCsrf(req: IncomingMessage, publicOrigin: string | undefined, secure: boolean): boolean {
  if (req.headers["x-requested-with"] !== "ts6dj-admin") return false;
  const fetchSite = req.headers["sec-fetch-site"];
  if (fetchSite !== undefined) {
    const value = Array.isArray(fetchSite) ? fetchSite[0] : fetchSite;
    const normalized = value?.trim().toLowerCase();
    if (normalized !== "same-origin" && normalized !== "none") return false;
  }
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  try {
    const parsed = new URL(origin);
    if (publicOrigin !== undefined) return parsed.origin === publicOrigin;
    const host = req.headers.host;
    if (host === undefined) return false;
    return parsed.origin === `${secure ? "https" : "http"}://${host}`;
  } catch {
    return false;
  }
}

function requireController(deps: AdminDeps, res: ServerResponse): MusicController | null {
  const controller = deps.getController();
  if (controller === null) {
    sendError(res, 409, "бот ещё не подключён к TeamSpeak");
    return null;
  }
  return controller;
}

function parseMode(value: unknown): PlayMode {
  return value === "next" || value === "now" ? value : "normal";
}

function parseTrackInfo(value: unknown): TrackInfo | null {
  if (typeof value !== "object" || value === null) return null;
  const obj = value as Record<string, unknown>;
  const idRaw = obj["id"];
  const titleRaw = obj["title"];
  const webpageUrl = obj["webpageUrl"];
  if (typeof idRaw !== "string" || !YOUTUBE_ID_RE.test(idRaw)) return null;
  if (typeof titleRaw !== "string") return null;
  const title = titleRaw.trim();
  if (title.length === 0) return null;
  if (typeof webpageUrl !== "string" || !/^https?:\/\//i.test(webpageUrl) || !isYouTubeUrl(webpageUrl)) {
    return null;
  }
  if (extractVideoId(webpageUrl) !== idRaw) return null;
  const durationRaw = obj["durationSec"];
  const durationSec =
    typeof durationRaw === "number" && Number.isFinite(durationRaw) && durationRaw >= 0
      ? durationRaw
      : null;
  const uploaderRaw = obj["uploader"];
  const uploader =
    typeof uploaderRaw === "string" && uploaderRaw.trim().length > 0
      ? uploaderRaw.trim().slice(0, 100)
      : undefined;
  return {
    id: idRaw,
    title: title.slice(0, MAX_TITLE_LENGTH),
    durationSec,
    webpageUrl: `https://www.youtube.com/watch?v=${idRaw}`,
    uploader,
  };
}

function requestIsSecure(req: IncomingMessage, runtime: AdminRuntime): boolean {
  if (runtime.useTls) return true;
  if (!runtime.behindProxy) return false;
  return isHttpsRequest(req, false, runtime.trustedProxies);
}

async function handleLogin(
  deps: AdminDeps,
  runtime: AdminRuntime,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  void deps;
  const ip = resolveClientIp(req, runtime.trustedProxies);
  if (!enforceLimit(runtime.limiters.login, ip, res)) return;
  const body = await readJsonObject(req);
  if (!body.ok) return sendBodyError(res, body);
  const user = typeof body.value["user"] === "string" ? body.value["user"] : "";
  const password = typeof body.value["password"] === "string" ? body.value["password"] : "";
  const result = runtime.auth.login(user, password, ip);
  if (!result.ok) {
    console.warn(`[admin] вход не удался ip=${ip} status=${result.status}`);
    const headers: Record<string, string> =
      result.retryAfterSec !== undefined ? { "Retry-After": String(result.retryAfterSec) } : {};
    return sendError(res, result.status, result.error, headers);
  }
  console.log(`[admin] вход выполнен ip=${ip}`);
  const secure = requestIsSecure(req, runtime);
  sendJson(
    res,
    200,
    { ok: true },
    { "Set-Cookie": runtime.auth.cookieHeader(result.token, result.maxAgeSec, secure) },
  );
}

async function handleState(deps: AdminDeps, res: ServerResponse): Promise<void> {
  const { config } = deps;
  const controller = deps.getController();
  const info = controller?.nowPlayingInfo ?? null;
  const avatarPreview = deps.getAvatarPreview();
  const avatarStatus = deps.getAvatarStatus();
  let cache: { files: number; bytes: number; maxBytes: number } | null = null;
  if (controller !== null) {
    try {
      cache = await controller.cacheStats();
    } catch {
      cache = null;
    }
  }
  sendJson(res, 200, {
    connected: deps.isTsConnected(),
    uptimeSec: Math.floor(process.uptime()),
    state: controller?.state ?? null,
    volume: controller?.volume ?? null,
    volumeMax: config.volumeMax,
    radioEnabled: controller?.isRadioEnabled ?? null,
    nowPlaying:
      info === null || controller === null
        ? null
        : {
            id: info.track.id,
            title: info.track.title,
            durationSec: info.track.durationSec,
            webpageUrl: info.track.webpageUrl,
            requestedBy: info.requestedBy,
            positionSec: controller.positionSec,
            positionLabel: info.positionLabel,
          },
    queueVersion: controller?.queueVersion ?? 0,
    queue:
      controller === null
        ? []
        : controller.queueSnapshot().map((item, index) => ({
            position: index + 1,
            id: item.track.id,
            title: item.track.title,
            durationSec: item.track.durationSec,
            webpageUrl: item.track.webpageUrl,
            requestedBy: item.requestedBy,
          })),
    queueMax: config.queueMax,
    playlistMax: config.playlistMax,
    searchResults: config.searchResults,
    cache,
    ytdlp: ytdlpRuntimeInfo(),
    log: { buffered: deps.capture.size, file: config.logFile ?? null },
    ts: { host: config.host, channel: config.channel, nickname: config.nickname },
    avatar: {
      mode: deps.getAvatarMode(),
      modes: [...VINYL_MODES],
      vinylEnabled: config.vinylPreviewUrl !== undefined && config.avatarVinylEnabled,
      vinylStatus: avatarStatus.vinylStatus,
      lastError: avatarStatus.lastError,
      nowPlayingEnabled: config.avatarNowPlaying,
      preview:
        avatarPreview === null
          ? null
          : {
              trackId: avatarPreview.trackId,
              source: avatarPreview.source,
              mode: avatarPreview.mode,
              contentType: avatarPreview.contentType,
              bytes: avatarPreview.bytes,
              version: avatarPreview.version,
            },
    },
  });
}

async function handleSearch(
  deps: AdminDeps,
  url: URL,
  res: ServerResponse,
  runtime: AdminRuntime,
  ip: string,
): Promise<void> {
  if (!enforceLimit(runtime.limiters.search, ip, res)) return;
  const query = (url.searchParams.get("q") ?? "").trim();
  if (query.length === 0) return sendError(res, 400, "пустой запрос");
  if (query.length > MAX_SEARCH_QUERY_LENGTH || /[\u0000-\u001f\u007f]/.test(query)) {
    return sendError(res, 400, "слишком длинный или некорректный запрос");
  }
  if (isYouTubeUrl(query)) {
    return sendJson(res, 200, {
      results: [],
      hint: "Для ссылки YouTube используйте форму «Добавить трек»",
    });
  }
  const results = await searchTracks(query, deps.config.searchResults);
  sendJson(res, 200, { results });
}

async function handleQueueAdd(
  deps: AdminDeps,
  req: IncomingMessage,
  res: ServerResponse,
  runtime: AdminRuntime,
  ip: string,
): Promise<void> {
  if (!enforceLimit(runtime.limiters.queueAdd, ip, res)) return;
  const controller = requireController(deps, res);
  if (controller === null) return;
  const stopped = controller.beginRequest("normal");
  const body = await readJsonObject(req);
  if (!body.ok) return sendBodyError(res, body);
  if (stopped.aborted) return sendError(res, 409, "заявка отменена");
  const rawMode = body.value["mode"];
  if (rawMode !== undefined && rawMode !== parseMode(rawMode)) return sendError(res, 400, "неверный режим");
  const mode = parseMode(rawMode);
  if (mode !== "now" && controller.availableSlots === 0) return sendError(res, 409, "очередь заполнена");
  const signal = controller.beginRequest(mode);

  if (body.value["track"] !== undefined) {
    const track = parseTrackInfo(body.value["track"]);
    if (track === null) return sendError(res, 400, "некорректные данные трека");
    const result = await controller.add(track, ADMIN_REQUESTER, undefined, undefined, mode);
    if (result.cancelled) return sendError(res, 409, "заявка отменена");
    const added = result.started || result.position !== null ? 1 : 0;
    return sendJson(res, 200, {
      ok: true,
      added,
      started: result.started,
      position: result.position,
      skipped: 1 - added,
    });
  }

  const sourceRaw = body.value["source"];
  if (typeof sourceRaw !== "string" || sourceRaw.trim().length === 0) {
    return sendError(res, 400, "укажите ссылку или запрос");
  }
  const source = sourceRaw.trim();
  if (/[\u0000-\u001f\u007f]/.test(source)) {
    return sendError(res, 400, "некорректный запрос");
  }
  if (!isYouTubeUrl(source)) {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(source)) {
      return sendError(res, 400, "разрешены только ссылки YouTube");
    }
    if (source.startsWith("-")) {
      return sendError(res, 400, "некорректный поисковый запрос");
    }
    if (source.length > MAX_SEARCH_QUERY_LENGTH) {
      return sendError(res, 400, "слишком длинный запрос");
    }
  }

  if (isYouTubeUrl(source) && isPlaylistUrl(source)) {
    const tracks = await resolvePlaylist(source, deps.config.playlistMax);
    if (tracks.length === 0) return sendError(res, 404, "плейлист пуст или недоступен");
    if (signal.aborted) return sendError(res, 409, "заявка отменена");
    const { added, skipped, started, cancelled } = await enqueueTracks(controller, tracks, ADMIN_REQUESTER, undefined, mode);
    if (cancelled) return sendError(res, 409, "заявка отменена");
    return sendJson(res, 200, { ok: true, added: added.length, started, position: null, skipped });
  }

  const withMeta = await controller.prepareSource(isYouTubeUrl(source) ? source : `ytsearch5:${source}`, signal);
  if (signal.aborted) return sendError(res, 409, "заявка отменена");
  const webpageUrl = `https://www.youtube.com/watch?v=${withMeta.id}`;
  const result = await controller.add(
    { id: withMeta.id, title: withMeta.title, durationSec: withMeta.durationSec, webpageUrl },
    ADMIN_REQUESTER,
    undefined,
    withMeta.path,
    mode,
  );
  if (result.cancelled) return sendError(res, 409, "заявка отменена");
  const added = result.started || result.position !== null ? 1 : 0;
  sendJson(res, 200, { ok: true, added, started: result.started, position: result.position, skipped: 1 - added });
}

async function handleQueueMutation(
  path: string,
  deps: AdminDeps,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = await readJsonObject(req);
  if (!body.ok) return sendBodyError(res, body);
  const controller = requireController(deps, res);
  if (controller === null) return;

  if (body.value["version"] !== undefined && body.value["version"] !== controller.queueVersion) {
    return sendError(res, 409, "Очередь изменилась, обновите список");
  }
  if (path === "/api/queue/clear") {
    const removed = controller.clearQueue();
    return sendJson(res, 200, { ok: true, removed });
  }

  if (path === "/api/queue/remove") {
    const position = body.value["position"];
    if (typeof position !== "number" || !Number.isInteger(position)) {
      return sendError(res, 400, "position должно быть целым числом");
    }
    const removed = controller.removeAt(position);
    if (removed === null) return sendError(res, 404, "трека с такой позицией нет");
    return sendJson(res, 200, { ok: true, removed: removed.track.title });
  }

  const from = body.value["from"];
  const to = body.value["to"];
  if (typeof from !== "number" || !Number.isInteger(from) || typeof to !== "number" || !Number.isInteger(to)) {
    return sendError(res, 400, "from и to должны быть целыми числами");
  }
  const moved = controller.moveInQueue(from, to);
  if (!moved) return sendError(res, 404, "некорректные позиции перемещения");
  sendJson(res, 200, { ok: true });
}

async function handlePlayer(deps: AdminDeps, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readJsonObject(req);
  if (!body.ok) return sendBodyError(res, body);
  const controller = requireController(deps, res);
  if (controller === null) return;
  const obj = body.value;
  const action = obj["action"];
  const volume = obj["volume"];
  const radio = obj["radio"];
  if (action === undefined && volume === undefined && radio === undefined) {
    return sendError(res, 400, "пустой запрос");
  }
  if (volume !== undefined && (typeof volume !== "number" || !Number.isInteger(volume) ||
      volume < 0 || volume > deps.config.volumeMax)) return sendError(res, 400, "некорректная громкость");
  if (radio !== undefined && typeof radio !== "boolean") return sendError(res, 400, "radio должно быть boolean");
  const result: Record<string, unknown> = { ok: true };
  if (action !== undefined) {
    if (action === "pause") result["changed"] = controller.pause();
    else if (action === "resume") result["changed"] = controller.resume();
    else if (action === "skip") result["skip"] = controller.skip();
    else if (action === "stop") result["cleared"] = controller.stopAll();
    else return sendError(res, 400, "неизвестное действие");
  }
  if (typeof volume === "number") {
    controller.setVolume(volume);
    result["volume"] = controller.volume;
  }
  if (typeof radio === "boolean") {
    result["radioEnabled"] = controller.setRadioEnabled(radio);
  }
  sendJson(res, 200, result);
}

async function handleAvatarMode(
  deps: AdminDeps,
  req: IncomingMessage,
  res: ServerResponse,
  runtime: AdminRuntime,
  ip: string,
): Promise<void> {
  if (!enforceLimit(runtime.limiters.avatarMode, ip, res)) return;
  const body = await readJsonObject(req);
  if (!body.ok) return sendBodyError(res, body);
  const mode = body.value["mode"];
  if (!isVinylMode(mode)) {
    return sendError(res, 400, `неизвестный режим; доступны: ${VINYL_MODES.join(", ")}`);
  }
  if (deps.config.vinylPreviewUrl === undefined || !deps.config.avatarVinylEnabled) {
    return sendError(
      res,
      409,
      "vinyl-preview не настроен или отключён (VINYL_PREVIEW_URL / AVATAR_VINYL_ENABLED)",
    );
  }
  let result: AvatarModeChangeResult;
  try {
    result = await deps.setAvatarMode(mode);
  } catch (error) {
    console.warn("[admin] Ошибка аватара", error);
    return sendError(res, 502, "не удалось применить режим");
  }
  sendJson(res, 200, {
    ok: true,
    mode: result.mode,
    regenerated: result.regenerated,
    source: result.source,
    warning: result.warning,
  });
}

function handleAvatarPreview(deps: AdminDeps, res: ServerResponse): void {
  const preview = deps.getAvatarPreview();
  if (preview === null) return sendError(res, 404, "превью аватарки пока недоступно");
  const data = Buffer.from(preview.data);
  res.writeHead(200, {
    "Content-Type": preview.contentType,
    "Content-Length": String(data.length),
    "Cache-Control": "no-store",
  });
  res.end(data);
}

function handleLogStream(
  deps: AdminDeps,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
  runtime: AdminRuntime,
  sessionToken: string,
): void {
  const current = runtime.activeSseBySession.get(sessionToken) ?? 0;
  if (current >= MAX_SSE_PER_SESSION || runtime.activeSseTotal >= MAX_SSE_GLOBAL) {
    sendError(res, 429, "слишком много потоков логов", { "Retry-After": "5" });
    return;
  }
  runtime.activeSseBySession.set(sessionToken, current + 1);
  runtime.activeSseTotal++;
  const sinceRaw = Number(url.searchParams.get("since") ?? "0");
  const cursor = String(req.headers["last-event-id"] ?? "").split(":");
  const generation = req.headers["last-event-id"] ? cursor[0] : url.searchParams.get("generation");
  const requested = cursor[1] === undefined ? sinceRaw : Number(cursor[1]);
  const sinceId = (!generation || generation === deps.capture.generation) && Number.isSafeInteger(requested)
    && requested > 0 ? requested : 0;

  let closed = false;
  let keepalive: NodeJS.Timeout | undefined;
  let expires: NodeJS.Timeout | undefined;
  let off: (() => void) | undefined;
  let unsubscribe: (() => void) | undefined;
  let draining = false;
  let pending: string[] = [];
  let pendingBytes = 0;
  const cleanup = (): void => {
    if (closed) return;
    closed = true;
    off?.();
    clearTimeout(expires);
    if (keepalive !== undefined) clearInterval(keepalive);
    if (unsubscribe !== undefined) unsubscribe();
    pending = [];
    pendingBytes = 0;
    runtime.streams.delete(res);
    runtime.activeSseTotal = Math.max(0, runtime.activeSseTotal - 1);
    const count = (runtime.activeSseBySession.get(sessionToken) ?? 1) - 1;
    if (count <= 0) runtime.activeSseBySession.delete(sessionToken);
    else runtime.activeSseBySession.set(sessionToken, count);
  };
  const flush = (): void => {
    while (!closed && !draining && pending.length > 0) {
      const chunk = pending.shift();
      if (chunk === undefined) break;
      pendingBytes = Math.max(0, pendingBytes - Buffer.byteLength(chunk));
      if (!res.write(chunk)) {
        draining = true;
        res.once("drain", () => {
          draining = false;
          flush();
        });
        return;
      }
    }
  };
  const revoke = (): void => {
    cleanup();
    res.end();
  };
  const send = (chunk: string): void => {
    if (!closed && runtime.auth.authenticate(req) !== sessionToken) return revoke();
    if (closed || res.writableEnded) return;
    pending.push(chunk);
    pendingBytes += Buffer.byteLength(chunk);
    if (pending.length > MAX_PENDING_SSE_CHUNKS || pendingBytes > MAX_PENDING_SSE_BYTES) {
      cleanup();
      res.end();
      return;
    }
    if (!draining) flush();
  };

  off = runtime.auth.onRevoke(sessionToken, revoke);
  expires = setTimeout(revoke, runtime.auth.remainingMs(sessionToken));
  runtime.streams.set(res, { sessionToken, revoke });
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  send(": connected\n\n");
  const writeLine = (line: LogLine): void => {
    send(`id: ${deps.capture.generation}:${line.id}\ndata: ${JSON.stringify(line)}\n\n`);
  };
  for (const line of deps.capture.snapshot(sinceId)) writeLine(line);
  if (closed) return;
  unsubscribe = deps.capture.subscribe(writeLine);
  keepalive = setInterval(() => {
    send(": keepalive\n\n");
  }, 15_000);
  req.on("close", cleanup);
  res.on("close", cleanup);
  res.on("error", cleanup);
}

async function handlePlayers(
  deps: AdminDeps,
  req: IncomingMessage,
  res: ServerResponse,
  runtime: AdminRuntime,
  ip: string,
): Promise<void> {
  void deps;
  const body = await readJsonObject(req);
  if (!body.ok) return sendBodyError(res, body);
  const obj = body.value;
  const action = obj["action"];
  if (action === "toggle") {
    const id = typeof obj["id"] === "string" ? obj["id"] : "";
    const enabled = obj["enabled"];
    if (typeof enabled !== "boolean") return sendError(res, 400, "enabled должно быть boolean");
    if (!setCandidateEnabled(id, enabled)) return sendError(res, 404, `неизвестный кандидат ${id}`);
    return sendJson(res, 200, { ok: true, candidates: playerPoolStatus() });
  }
  if (action === "order") {
    const ids = obj["ids"];
    if (!Array.isArray(ids) || ids.some((value) => typeof value !== "string")) {
      return sendError(res, 400, "ids должно быть массивом строк");
    }
    if (!setCandidateOrder(ids as string[])) return sendError(res, 400, "пустой или неизвестный порядок");
    return sendJson(res, 200, { ok: true, candidates: playerPoolStatus() });
  }
  if (action === "reset") {
    const id = typeof obj["id"] === "string" && obj["id"].length > 0 ? obj["id"] : undefined;
    if (id !== undefined && !playerPoolStatus().some((candidate) => candidate.id === id)) {
      return sendError(res, 404, `неизвестный кандидат ${id}`);
    }
    resetCandidateBreaker(id);
    return sendJson(res, 200, { ok: true, candidates: playerPoolStatus() });
  }
  if (action === "test") {
    if (!enforceLimit(runtime.limiters.playersTest, ip, res)) return;
    const id = typeof obj["id"] === "string" ? obj["id"] : "";
    if (!playerPoolStatus().some((candidate) => candidate.id === id)) {
      return sendError(res, 404, `неизвестный кандидат ${id}`);
    }
    if (runtime.activeProbes >= MAX_CONCURRENT_PROBES) {
      return sendError(res, 429, "слишком много одновременных проверок", { "Retry-After": "3" });
    }
    const queryRaw = obj["query"];
    let query = DEFAULT_PROBE_SOURCE;
    if (queryRaw !== undefined && queryRaw !== null) {
      if (typeof queryRaw !== "string") return sendError(res, 400, "query должно быть строкой");
      const trimmed = queryRaw.trim();
      if (trimmed.length > 0) {
        if (isYouTubeUrl(trimmed)) {
          query = trimmed;
        } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) || trimmed.startsWith("-")) {
          return sendError(res, 400, "разрешены только ссылки YouTube или поисковый запрос");
        } else if (
          trimmed.length > MAX_SEARCH_QUERY_LENGTH ||
          /[\u0000-\u001f\u007f]/.test(trimmed)
        ) {
          return sendError(res, 400, "некорректный поисковый запрос");
        } else {
          query = `ytsearch1:${trimmed}`;
        }
      }
    }
    const taskId = randomUUID();
    const task: ProbeTask = { status: "running" };
    probeTasks.set(taskId, task);
    trimProbeTasks();
    runtime.activeProbes++;
    void probeCandidate(id, query)
      .then((result) => {
        task.status = "done";
        task.result = result;
      })
      .catch((error: unknown) => {
        task.status = "done";
        task.result = { ok: false, ms: 0, detail: error instanceof Error ? error.message : String(error) };
      })
      .finally(() => {
        runtime.activeProbes = Math.max(0, runtime.activeProbes - 1);
      });
    return sendJson(res, 200, { ok: true, taskId });
  }
  sendError(res, 400, "неизвестное действие");
}

function createRuntime(config: Config, auth: Auth, useTls: boolean): AdminRuntime {
  return {
    auth,
    useTls,
    trustedProxies: config.adminBehindProxy ? config.adminTrustedProxies : [],
    behindProxy: config.adminBehindProxy,
    publicOrigin: config.adminPublicOrigin,
    limiters: {
      api: new RateLimiter(240, 60_000),
      login: new RateLimiter(20, 60_000),
      search: new RateLimiter(20, 60_000),
      queueAdd: new RateLimiter(30, 60_000),
      thumb: new RateLimiter(120, 60_000),
      playersTest: new RateLimiter(10, 60_000),
      avatarMode: new RateLimiter(10, 60_000),
      restart: new RateLimiter(5, 60_000),
    },
    activeProbes: 0,
    activeSseTotal: 0,
    streams: new Map(),
    activeSseBySession: new Map<string, number>(),
  };
}

function createHandler(deps: AdminDeps, runtime: AdminRuntime): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    void handleRequest(deps, runtime, req, res).catch((error: unknown) => {
      console.error("[admin] Необработанная ошибка запроса:", error);
      if (!res.headersSent) {
        sendError(res, 500, "внутренняя ошибка сервера");
      } else {
        res.end();
      }
    });
  };
}

async function handleRestart(
  deps: AdminDeps,
  req: IncomingMessage,
  res: ServerResponse,
  runtime: AdminRuntime,
  ip: string,
): Promise<void> {
  if (!deps.config.adminAllowRestart) {
    return sendError(res, 403, "перезапуск отключён (ADMIN_ALLOW_RESTART)");
  }
  if (!enforceLimit(runtime.limiters.restart, ip, res)) return;
  const body = await readJsonObject(req);
  if (!body.ok) return sendBodyError(res, body);
  const password = typeof body.value["password"] === "string" ? body.value["password"] : "";
  if (password.length === 0) return sendError(res, 400, "укажите пароль для перезапуска");
  const check = runtime.auth.verifyPassword(password, ip);
  if (!check.ok) {
    console.warn(`[admin] перезапуск отклонён ip=${ip} status=${check.status}`);
    const headers: Record<string, string> =
      check.retryAfterSec !== undefined ? { "Retry-After": String(check.retryAfterSec) } : {};
    return sendError(res, check.status, check.error, headers);
  }
  console.log(`[admin] перезапуск инициирован ip=${ip}`);
  sendJson(res, 200, { ok: true });
  setTimeout(() => deps.onRestart(), 150);
}

async function handleRequest(
  deps: AdminDeps,
  runtime: AdminRuntime,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const ip = resolveClientIp(req, runtime.trustedProxies);
  const secure = requestIsSecure(req, runtime);
  setSecurityHeaders(res, secure);
  if (runtime.behindProxy && !secure && req.url?.startsWith("/api/")) {
    return sendError(res, 403, "ожидается запрос через HTTPS-прокси");
  }
  const method = req.method ?? "GET";
  let url: URL;
  try {
    url = new URL(req.url ?? "/", "http://localhost");
  } catch {
    return sendError(res, 400, "некорректный URL");
  }
  const path = url.pathname;

  if (method === "GET") {
    if (path === "/" || path === "/index.html") return sendText(res, 200, "text/html; charset=utf-8", appHtml);
    if (path === "/app.js") return sendText(res, 200, "text/javascript; charset=utf-8", appJs);
    if (path === "/app.css") return sendText(res, 200, "text/css; charset=utf-8", appCss);
  }

  if (path === "/api" || path.startsWith("/api/")) {
    if (!enforceLimit(runtime.limiters.api, ip, res)) return;
  }

  if (method === "POST" && !checkCsrf(req, runtime.publicOrigin, secure)) {
    return sendError(res, 403, "CSRF-проверка не пройдена");
  }

  if (method === "POST" && path === "/api/login") return await handleLogin(deps, runtime, req, res);

  let sessionToken: string | null = null;
  if (path === "/api" || path.startsWith("/api/")) {
    sessionToken = runtime.auth.authenticate(req);
    if (sessionToken === null) return sendError(res, 401, "требуется вход");
  } else {
    return sendError(res, 404, "не найдено");
  }

  if (method === "GET" && path === "/api/state") return await handleState(deps, res);
  if (method === "GET" && path === "/api/search") return await handleSearch(deps, url, res, runtime, ip);

  if (method === "POST" && path === "/api/logout") {
    runtime.auth.logout(req);
    for (const stream of runtime.streams.values()) {
      if (stream.sessionToken === sessionToken) stream.revoke();
    }
    console.log(`[admin] выход ip=${ip}`);
    return sendJson(res, 200, { ok: true }, { "Set-Cookie": runtime.auth.clearCookieHeader(secure) });
  }
  if (method === "POST" && path === "/api/queue/add") return await handleQueueAdd(deps, req, res, runtime, ip);
  if (
    method === "POST" &&
    (path === "/api/queue/clear" || path === "/api/queue/remove" || path === "/api/queue/move")
  ) {
    return await handleQueueMutation(path, deps, req, res);
  }
  if (method === "POST" && path === "/api/player") return await handlePlayer(deps, req, res);
  if (method === "POST" && path === "/api/avatar/mode") return await handleAvatarMode(deps, req, res, runtime, ip);
  if (method === "GET" && path === "/api/avatar/preview") return handleAvatarPreview(deps, res);

  if (method === "GET" && path === "/api/logs") {
    const sinceRaw = Number(url.searchParams.get("since"));
    const sinceId = Number.isSafeInteger(sinceRaw) && sinceRaw > 0 ? sinceRaw : 0;
    const lines = deps.capture.snapshot(sinceId);
    return sendJson(res, 200, { lines, nextId: deps.capture.nextLineId,
      lastId: lines.at(-1)?.id ?? sinceId, generation: deps.capture.generation });
  }
  if (method === "GET" && path === "/api/logs/stream") {
    return handleLogStream(deps, url, req, res, runtime, sessionToken);
  }

  if (method === "GET" && path.startsWith("/api/thumb/")) {
    return await handleThumbnail(path.slice("/api/thumb/".length), res, runtime, ip);
  }

  if (method === "GET" && path === "/api/players") {
    return sendJson(res, 200, { candidates: playerPoolStatus() });
  }
  if (method === "POST" && path === "/api/players") return await handlePlayers(deps, req, res, runtime, ip);
  if (method === "GET" && path.startsWith("/api/players/test/")) {
    const raw = path.slice("/api/players/test/".length);
    let taskId: string;
    try {
      taskId = decodeURIComponent(raw);
    } catch {
      return sendError(res, 400, "некорректный id задачи");
    }
    const task = probeTasks.get(taskId);
    if (task === undefined) return sendError(res, 404, "задача не найдена");
    return sendJson(res, 200, task.result !== undefined ? { status: task.status, result: task.result } : { status: task.status });
  }

  if (method === "POST" && path === "/api/cache/clear") {
    const controller = requireController(deps, res);
    if (controller === null) return;
    const result = await controller.clearCache();
    return sendJson(res, 200, { ok: true, ...result });
  }
  if (method === "POST" && path === "/api/bot/restart") {
    return await handleRestart(deps, req, res, runtime, ip);
  }

  sendError(res, 404, "не найдено");
}

export async function startAdminServer(deps: AdminDeps): Promise<AdminServer> {
  const { config } = deps;
  if (!config.adminEnabled || config.adminUser === undefined || config.adminPassword === undefined) {
    throw new Error("админ-панель не настроена: задайте ADMIN_USER и ADMIN_PASSWORD");
  }
  const { adminTlsCert, adminTlsKey } = config;
  if ((adminTlsCert === undefined) !== (adminTlsKey === undefined)) {
    throw new Error("[admin] Для HTTPS нужно задать и ADMIN_TLS_CERT, и ADMIN_TLS_KEY");
  }
  const useTls = adminTlsCert !== undefined && adminTlsKey !== undefined;
  if (!useTls && !isLoopback(config.adminBind) && !config.adminAllowInsecure && !config.adminBehindProxy) {
    throw new Error(
      `[admin] Отказ запуска: панель слушает ${config.adminBind} без HTTPS. ` +
        "Настройте reverse-proxy с TLS и ADMIN_BEHIND_PROXY=1 либо задайте ADMIN_TLS_CERT/ADMIN_TLS_KEY; " +
        "для осознанного небезопасного режима — ADMIN_ALLOW_INSECURE=1",
    );
  }
  if (config.adminBehindProxy && config.adminTrustedProxies.length === 0) {
    throw new Error("[admin] ADMIN_BEHIND_PROXY=1 требует ADMIN_TRUSTED_PROXIES (IP/CIDR прокси)");
  }
  if (config.adminBehindProxy && !config.adminPublicOrigin?.startsWith("https://")) {
    throw new Error("Для прокси требуется ADMIN_PUBLIC_ORIGIN с HTTPS");
  }
  const auth = new Auth(config.adminUser, config.adminPassword, useTls);
  const runtime = createRuntime(config, auth, useTls);
  const handler = createHandler(deps, runtime);

  let server: Server;
  if (useTls) {
    server = createHttpsServer(
      { cert: readFileSync(adminTlsCert), key: readFileSync(adminTlsKey), minVersion: "TLSv1.2" },
      handler,
    );
  } else {
    server = createHttpServer(handler);
  }
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 100;
  server.maxConnections = 256;
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once("error", onError);
    server.listen(config.adminPort, config.adminBind, () => {
      server.off("error", onError);
      resolve();
    });
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : config.adminPort;
  const scheme = useTls ? "https" : "http";
  const url = config.adminPublicOrigin ?? `${scheme}://${config.adminBind}:${port}`;
  console.log(`[admin] Панель запущена: ${url}`);
  if (!useTls && !isLoopback(config.adminBind) && config.adminAllowInsecure) {
    console.warn(
      `[admin] ВНИМАНИЕ: панель слушает ${config.adminBind} без HTTPS (ADMIN_ALLOW_INSECURE=1) — используйте только за reverse-proxy`,
    );
  }

  return {
    server,
    port,
    scheme,
    url,
    close: () =>
      new Promise<void>((resolve) => {
        for (const stream of runtime.streams.values()) stream.revoke();
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
