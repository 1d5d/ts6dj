import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { Config } from "../config.js";
import type { MusicController, PlayMode } from "../controller.js";
import type { TrackInfo } from "../audio/ytdlp.js";
import {
  downloadTrackWithMeta,
  isPlaylistUrl,
  isYouTubeUrl,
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
import { appCss, appHtml, appJs } from "./ui.js";

const ADMIN_REQUESTER = "админ-панель";
const DEFAULT_PROBE_SOURCE = "https://www.youtube.com/watch?v=A2VpR8HahKc";
const MAX_BODY_BYTES = 64 * 1024;
const THUMB_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const THUMB_CACHE_MAX = 200;
const THUMB_MAX_BYTES = 512 * 1024;
const THUMB_TIMEOUT_MS = 5000;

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

  const promise = (async (): Promise<CachedThumb | null> => {
    for (const file of ["mqdefault.jpg", "hqdefault.jpg"]) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), THUMB_TIMEOUT_MS);
      try {
        const response = await fetch(`https://i.ytimg.com/vi/${id}/${file}`, {
          signal: controller.signal,
        });
        if (!response.ok) continue;
        const contentType = (response.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
        if (!contentType.startsWith("image/")) continue;
        const data = Buffer.from(await response.arrayBuffer());
        if (data.length === 0 || data.length > THUMB_MAX_BYTES) continue;
        const entry: CachedThumb = { contentType, data };
        thumbCache.set(id, entry);
        while (thumbCache.size > THUMB_CACHE_MAX) {
          const oldest = thumbCache.keys().next().value;
          if (oldest === undefined) break;
          thumbCache.delete(oldest);
        }
        return entry;
      } catch {
        // Пробуем следующий размер; при неудаче всех — 404.
      } finally {
        clearTimeout(timer);
      }
    }
    return null;
  })();

  thumbInFlight.set(id, promise);
  try {
    return await promise;
  } finally {
    thumbInFlight.delete(id);
  }
}

async function handleThumbnail(idRaw: string, res: ServerResponse): Promise<void> {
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

function setSecurityHeaders(res: ServerResponse): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  );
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
  | { readonly ok: false; readonly status: number; readonly error: string };

async function readJsonObject(req: IncomingMessage): Promise<JsonBodyResult> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buffer.length;
    if (size > MAX_BODY_BYTES) return { ok: false, status: 413, error: "тело запроса слишком большое" };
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

/** Защита от CSRF: кастомный заголовок + совпадение Origin с Host, если Origin передан. */
function checkCsrf(req: IncomingMessage): boolean {
  if (req.headers["x-requested-with"] !== "ts6dj-admin") return false;
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  const host = req.headers.host;
  if (host === undefined) return false;
  try {
    return new URL(origin).host === host;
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
  const id = obj["id"];
  const title = obj["title"];
  const webpageUrl = obj["webpageUrl"];
  if (typeof id !== "string" || id.length === 0) return null;
  if (typeof title !== "string" || title.length === 0) return null;
  if (typeof webpageUrl !== "string" || !/^https?:\/\//i.test(webpageUrl)) return null;
  const durationRaw = obj["durationSec"];
  const durationSec = typeof durationRaw === "number" && Number.isFinite(durationRaw) ? durationRaw : null;
  const uploaderRaw = obj["uploader"];
  const uploader = typeof uploaderRaw === "string" ? uploaderRaw : undefined;
  return { id, title, durationSec, webpageUrl, uploader };
}

async function handleLogin(deps: AdminDeps, auth: Auth, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readJsonObject(req);
  if (!body.ok) return sendError(res, body.status, body.error);
  const user = typeof body.value["user"] === "string" ? body.value["user"] : "";
  const password = typeof body.value["password"] === "string" ? body.value["password"] : "";
  const ip = req.socket.remoteAddress ?? "unknown";
  const result = auth.login(user, password, ip);
  if (!result.ok) {
    const headers: Record<string, string> =
      result.retryAfterSec !== undefined ? { "Retry-After": String(result.retryAfterSec) } : {};
    return sendError(res, result.status, result.error, headers);
  }
  void deps;
  sendJson(res, 200, { ok: true }, { "Set-Cookie": auth.cookieHeader(result.token, result.maxAgeSec) });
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

async function handleSearch(deps: AdminDeps, url: URL, res: ServerResponse): Promise<void> {
  const query = (url.searchParams.get("q") ?? "").trim();
  if (query.length === 0) return sendError(res, 400, "пустой запрос");
  if (isYouTubeUrl(query)) {
    return sendJson(res, 200, {
      results: [],
      hint: "Для ссылки YouTube используйте форму «Добавить трек»",
    });
  }
  const results = await searchTracks(query, deps.config.searchResults);
  sendJson(res, 200, { results });
}

async function handleQueueAdd(deps: AdminDeps, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readJsonObject(req);
  if (!body.ok) return sendError(res, body.status, body.error);
  const mode = parseMode(body.value["mode"]);
  const controller = requireController(deps, res);
  if (controller === null) return;

  if (body.value["track"] !== undefined) {
    const track = parseTrackInfo(body.value["track"]);
    if (track === null) return sendError(res, 400, "некорректные данные трека");
    const result = await controller.add(track, ADMIN_REQUESTER, undefined, undefined, mode);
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

  if (isYouTubeUrl(source) && isPlaylistUrl(source)) {
    const tracks = await resolvePlaylist(source, deps.config.playlistMax);
    if (tracks.length === 0) return sendError(res, 404, "плейлист пуст или недоступен");
    const { added, skipped } = await enqueueTracks(controller, tracks, ADMIN_REQUESTER, undefined, mode);
    return sendJson(res, 200, { ok: true, added: added.length, started: added.length > 0, position: null, skipped });
  }

  const withMeta = isYouTubeUrl(source)
    ? await downloadTrackWithMeta(source, deps.config.cacheDir)
    : await downloadTrackWithMeta(`ytsearch5:${source}`, deps.config.cacheDir);
  const webpageUrl = isYouTubeUrl(source) ? source : `https://www.youtube.com/watch?v=${withMeta.id}`;
  const result = await controller.add(
    { id: withMeta.id, title: withMeta.title, durationSec: withMeta.durationSec, webpageUrl },
    ADMIN_REQUESTER,
    undefined,
    withMeta.path,
    mode,
  );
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
  if (!body.ok) return sendError(res, body.status, body.error);
  const controller = requireController(deps, res);
  if (controller === null) return;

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
  if (!body.ok) return sendError(res, body.status, body.error);
  const controller = requireController(deps, res);
  if (controller === null) return;
  const obj = body.value;
  const action = obj["action"];
  const volume = obj["volume"];
  const radio = obj["radio"];
  if (action === undefined && volume === undefined && radio === undefined) {
    return sendError(res, 400, "пустой запрос");
  }
  const result: Record<string, unknown> = { ok: true };
  if (action !== undefined) {
    if (action === "pause") result["changed"] = controller.pause();
    else if (action === "resume") result["changed"] = controller.resume();
    else if (action === "skip") result["skip"] = controller.skip();
    else if (action === "stop") result["cleared"] = controller.stopAll();
    else return sendError(res, 400, "неизвестное действие");
  }
  if (volume !== undefined) {
    if (typeof volume !== "number" || !Number.isFinite(volume)) {
      return sendError(res, 400, "некорректная громкость");
    }
    const rounded = Math.round(volume);
    if (rounded < 0 || rounded > deps.config.volumeMax) {
      return sendError(res, 400, `громкость должна быть от 0 до ${deps.config.volumeMax}`);
    }
    controller.setVolume(rounded);
    result["volume"] = controller.volume;
  }
  if (radio !== undefined) {
    if (typeof radio !== "boolean") return sendError(res, 400, "radio должно быть boolean");
    result["radioEnabled"] = controller.setRadioEnabled(radio);
  }
  sendJson(res, 200, result);
}

async function handleAvatarMode(deps: AdminDeps, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readJsonObject(req);
  if (!body.ok) return sendError(res, body.status, body.error);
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
    return sendError(res, 502, error instanceof Error ? error.message : "не удалось применить режим");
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

function handleLogStream(deps: AdminDeps, url: URL, req: IncomingMessage, res: ServerResponse): void {
  const sinceRaw = Number.parseInt(url.searchParams.get("since") ?? "0", 10);
  const sinceId = Number.isFinite(sinceRaw) && sinceRaw > 0 ? sinceRaw : 0;
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.write(": connected\n\n");
  const writeLine = (line: LogLine): void => {
    res.write(`id: ${line.id}\ndata: ${JSON.stringify(line)}\n\n`);
  };
  for (const line of deps.capture.snapshot(sinceId)) writeLine(line);
  const unsubscribe = deps.capture.subscribe(writeLine);
  const keepalive = setInterval(() => {
    res.write(": keepalive\n\n");
  }, 15_000);
  req.on("close", () => {
    clearInterval(keepalive);
    unsubscribe();
  });
}

async function handlePlayers(deps: AdminDeps, req: IncomingMessage, res: ServerResponse): Promise<void> {
  void deps;
  const body = await readJsonObject(req);
  if (!body.ok) return sendError(res, body.status, body.error);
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
    const id = typeof obj["id"] === "string" ? obj["id"] : "";
    if (!playerPoolStatus().some((candidate) => candidate.id === id)) {
      return sendError(res, 404, `неизвестный кандидат ${id}`);
    }
    const queryRaw = obj["query"];
    const query = typeof queryRaw === "string" && queryRaw.trim().length > 0 ? queryRaw.trim() : DEFAULT_PROBE_SOURCE;
    const taskId = randomUUID();
    const task: ProbeTask = { status: "running" };
    probeTasks.set(taskId, task);
    trimProbeTasks();
    void probeCandidate(id, query)
      .then((result) => {
        task.status = "done";
        task.result = result;
      })
      .catch((error: unknown) => {
        task.status = "done";
        task.result = { ok: false, ms: 0, detail: error instanceof Error ? error.message : String(error) };
      });
    return sendJson(res, 200, { ok: true, taskId });
  }
  sendError(res, 400, "неизвестное действие");
}

function createHandler(deps: AdminDeps, auth: Auth): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    void handleRequest(deps, auth, req, res).catch((error: unknown) => {
      if (!res.headersSent) {
        sendError(res, 500, error instanceof Error ? error.message : "внутренняя ошибка");
      } else {
        res.end();
      }
    });
  };
}

async function handleRequest(
  deps: AdminDeps,
  auth: Auth,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  setSecurityHeaders(res);
  const method = req.method ?? "GET";
  const url = new URL(req.url ?? "/", "http://localhost");
  const path = url.pathname;

  if (method === "GET") {
    if (path === "/" || path === "/index.html") return sendText(res, 200, "text/html; charset=utf-8", appHtml);
    if (path === "/app.js") return sendText(res, 200, "text/javascript; charset=utf-8", appJs);
    if (path === "/app.css") return sendText(res, 200, "text/css; charset=utf-8", appCss);
  }

  if (method === "POST" && !checkCsrf(req)) {
    return sendError(res, 403, "CSRF-проверка не пройдена");
  }

  if (method === "POST" && path === "/api/login") return await handleLogin(deps, auth, req, res);

  if (path === "/api" || path.startsWith("/api/")) {
    if (auth.authenticate(req) === null) return sendError(res, 401, "требуется вход");
  } else {
    return sendError(res, 404, "не найдено");
  }

  if (method === "GET" && path === "/api/state") return await handleState(deps, res);
  if (method === "GET" && path === "/api/search") return await handleSearch(deps, url, res);

  if (method === "POST" && path === "/api/logout") {
    auth.logout(req);
    return sendJson(res, 200, { ok: true }, { "Set-Cookie": auth.clearCookieHeader() });
  }
  if (method === "POST" && path === "/api/queue/add") return await handleQueueAdd(deps, req, res);
  if (
    method === "POST" &&
    (path === "/api/queue/clear" || path === "/api/queue/remove" || path === "/api/queue/move")
  ) {
    return await handleQueueMutation(path, deps, req, res);
  }
  if (method === "POST" && path === "/api/player") return await handlePlayer(deps, req, res);
  if (method === "POST" && path === "/api/avatar/mode") return await handleAvatarMode(deps, req, res);
  if (method === "GET" && path === "/api/avatar/preview") return handleAvatarPreview(deps, res);

  if (method === "GET" && path === "/api/logs") {
    const sinceRaw = Number.parseInt(url.searchParams.get("since") ?? "0", 10);
    const sinceId = Number.isFinite(sinceRaw) && sinceRaw > 0 ? sinceRaw : 0;
    return sendJson(res, 200, { lines: deps.capture.snapshot(sinceId), nextId: deps.capture.nextLineId });
  }
  if (method === "GET" && path === "/api/logs/stream") return handleLogStream(deps, url, req, res);

  if (method === "GET" && path.startsWith("/api/thumb/")) {
    return await handleThumbnail(path.slice("/api/thumb/".length), res);
  }

  if (method === "GET" && path === "/api/players") {
    return sendJson(res, 200, { candidates: playerPoolStatus() });
  }
  if (method === "POST" && path === "/api/players") return await handlePlayers(deps, req, res);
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
    sendJson(res, 200, { ok: true });
    setTimeout(() => deps.onRestart(), 150);
    return;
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
    console.warn("[admin] Для HTTPS нужно задать и ADMIN_TLS_CERT, и ADMIN_TLS_KEY — запускаю без TLS");
  }
  const useTls = adminTlsCert !== undefined && adminTlsKey !== undefined;
  const auth = new Auth(config.adminUser, config.adminPassword, useTls);
  const handler = createHandler(deps, auth);

  let server: Server;
  if (useTls) {
    server = createHttpsServer({ cert: readFileSync(adminTlsCert), key: readFileSync(adminTlsKey) }, handler);
  } else {
    server = createHttpServer(handler);
  }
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
  const url = `${scheme}://${config.adminBind}:${port}`;
  console.log(`[admin] Панель запущена: ${url}`);
  if (!useTls && !isLoopback(config.adminBind)) {
    console.warn(
      `[admin] ВНИМАНИЕ: панель слушает ${config.adminBind} без HTTPS — используйте reverse-proxy или задайте ADMIN_TLS_CERT/ADMIN_TLS_KEY`,
    );
  }
  return {
    server,
    port,
    scheme,
    url,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
