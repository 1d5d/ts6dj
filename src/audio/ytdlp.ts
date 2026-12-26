import { mkdir, readdir, rm, stat, utimes } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

/** Трек, найденный через yt-dlp (ещё без прямой ссылки на поток). */
export interface TrackInfo {
  readonly id: string;
  readonly title: string;
  /** Длительность в секундах, если известна. */
  readonly durationSec: number | null;
  /** Ссылка на страницу видео (для последующего resolve). */
  readonly webpageUrl: string;
  readonly uploader?: string | undefined;
}

/** Прямая ссылка на аудиопоток, готовая для ffmpeg. */
export interface ResolvedStream {
  readonly id?: string | undefined;
  readonly url: string;
  readonly title: string;
  readonly durationSec: number | null;
  readonly isLive: boolean;
}

export type YtdlpErrorKind = "unavailable" | "auth" | "age" | "live" | "network" | "unknown";

export class YtdlpError extends Error {
  readonly kind: YtdlpErrorKind;
  constructor(kind: YtdlpErrorKind, message: string) {
    super(message);
    this.name = "YtdlpError";
    this.kind = kind;
  }
}

/** Классификация stderr yt-dlp по причинам отказа. */
export function classifyYtdlpError(stderr: string): YtdlpErrorKind {
  const s = stderr.toLowerCase();
  if (s.includes("sign in to confirm") || s.includes("cookies") || s.includes("login required")) {
    return "auth";
  }
  if (s.includes("confirm your age") || s.includes("age-restricted") || s.includes("inappropriate")) {
    return "age";
  }
  if (s.includes("is live") || s.includes("live event will begin") || s.includes("does not pass filter")) {
    return "live";
  }
  if (
    s.includes("video unavailable") ||
    s.includes("private video") ||
    s.includes("removed by the uploader") ||
    s.includes("does not exist") ||
    s.includes("not available in your country") ||
    s.includes("premieres in")
  ) {
    return "unavailable";
  }
  if (s.includes("timed out") || s.includes("connection") || s.includes("temporary failure") || s.includes("unable to download")) {
    return "network";
  }
  return "unknown";
}

const BASE_ARGS = [
  "--no-warnings",
  "--no-progress",
  "--no-color",
];

// Новый yt-dlp по умолчанию включает только deno как JS-рантайм; включаем node —
// он гарантированно есть в Docker-образе, без него не решается «n challenge» YouTube.
const RUNTIME_ARGS = ["--js-runtimes", "node"];

// tv_samsung + adPlaybackContext (пропатчен в ytdlp_worker.py) + GVS PO-токен
// (fetch_pot=always): YouTube не отдаёт рекламные вставки, поэтому yt-dlp не
// ждёт available_at (4–6 с), а googlevideo сразу отдаёт полный аудиопоток
// формата 251 (opus ~130 kbps). Без fetch_pot=always такие ссылки дают 403.
const PLAYER_CLIENT_ARGS = [
  "--extractor-args",
  "youtube:player_client=tv_samsung;use_ad_playback_context=true;fetch_pot=always",
];

// Прямые эфиры (например, 24/7 lofi-радио) не заканчиваются и никогда не
// докачаются до after_move — yt-dlp должен пропускать их как неподходящие.
const NO_LIVE_ARGS = ["--match-filter", "!is_live"];

/** yt-dlp пропустил все кандидаты из-за фильтра «не прямой эфир» (exit code 0). */
function skippedLive(stdout: string, stderr: string): boolean {
  const s = `${stdout}\n${stderr}`.toLowerCase();
  return s.includes("does not pass filter") || s.includes("!is_live");
}

const JSON_ARGS = [...BASE_ARGS, ...RUNTIME_ARGS, "--flat-playlist", "--dump-single-json"];

/** Путь к cookies.txt (обходит блок «Sign in to confirm» на серверных IP). */
const COOKIES_FILE = process.env.YT_DLP_COOKIES || "";

function commonArgs(): string[] {
  const args = [...BASE_ARGS, ...RUNTIME_ARGS, ...PLAYER_CLIENT_ARGS];
  // PO-токены: сервер генератора (bgutil), если задан.
  const potBaseUrl = process.env.YT_DLP_POT_BASE_URL;
  if (potBaseUrl !== undefined && potBaseUrl.length > 0) {
    args.push("--extractor-args", `youtubepot-bgutilhttp:base_url=${potBaseUrl}`);
  }
  if (COOKIES_FILE.length > 0) args.push("--cookies", COOKIES_FILE);
  return args;
}

function jsonArgs(): string[] {
  const args = [...JSON_ARGS, ...PLAYER_CLIENT_ARGS];
  const potBaseUrl = process.env.YT_DLP_POT_BASE_URL;
  if (potBaseUrl !== undefined && potBaseUrl.length > 0) {
    args.push("--extractor-args", `youtubepot-bgutilhttp:base_url=${potBaseUrl}`);
  }
  if (COOKIES_FILE.length > 0) args.push("--cookies", COOKIES_FILE);
  return args;
}

interface SpawnResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

interface WorkerReply {
  readonly rc: number;
  readonly out: string;
  readonly err: string;
}

interface PendingJob {
  readonly args: readonly string[];
  readonly timeoutMs: number;
  readonly resolve: (result: SpawnResult) => void;
  readonly reject: (error: Error) => void;
  timer: NodeJS.Timeout | null;
}

interface WorkerSlot {
  child: ChildProcessWithoutNullStreams | null;
  current: PendingJob | null;
  buffer: string;
  stderrTail: string;
}

// yt-dlp — Python-программа: каждый запуск CLI стоит ~1 с на импорт и загрузку
// 1748 экстракторов. Держим пул тёплых Python-воркеров (ytdlp_worker.py),
// которые вызывают yt_dlp.main() in-process. 3 воркера: до 2 фоновых
// предзагрузок из контроллера + свободный слот для интерактивного запроса.
const WORKER_SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), "../../ytdlp_worker.py");
const WORKER_POOL_SIZE = Math.max(1, Number.parseInt(process.env.YTDLP_WORKERS ?? "3", 10) || 3);
const WORKER_STDERR_TAIL = 4096;

const workerSlots: WorkerSlot[] = [];
const workerQueue: PendingJob[] = [];
let workersShuttingDown = false;

function clearJob(job: PendingJob): void {
  if (job.timer !== null) {
    clearTimeout(job.timer);
    job.timer = null;
  }
}

function killWorker(slot: WorkerSlot): void {
  const child = slot.child;
  slot.child = null;
  slot.buffer = "";
  slot.stderrTail = "";
  if (child === null) return;
  child.stdout.removeAllListeners();
  child.stderr.removeAllListeners();
  child.stdin.removeAllListeners();
  child.removeAllListeners();
  try {
    child.stdin.destroy();
  } catch {
    // поток уже закрыт
  }
  try {
    if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
    else child.kill("SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // процесс уже завершился
    }
  }
}

function ensureWorker(slot: WorkerSlot): void {
  if (slot.child !== null) return;
  slot.buffer = "";
  slot.stderrTail = "";
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn("python3", [WORKER_SCRIPT], {
      stdio: ["pipe", "pipe", "pipe"],
      // Своя группа процессов: при таймауте/остановке убиваем и дочерний
      // ffmpeg yt-dlp, чтобы он не осиротел и не продолжал качать .part.
      detached: true,
      env: { ...process.env },
    });
  } catch (error) {
    throw new YtdlpError("network", `Не удалось запустить yt-dlp: ${String(error)}`);
  }
  slot.child = child;
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  // EPIPE при записи в уже упавший воркер не должен ронять процесс Node.
  child.stdin.on("error", (error) => {
    if (slot.child !== child) return;
    const job = slot.current;
    slot.current = null;
    if (job !== null) {
      clearJob(job);
      job.reject(new YtdlpError("network", `Не удалось отправить запрос yt-dlp: ${String(error)}`));
    }
    killWorker(slot);
    dispatchQueue();
  });
  child.stderr.on("data", (chunk: string) => {
    if (slot.child !== child) return;
    slot.stderrTail = (slot.stderrTail + chunk).slice(-WORKER_STDERR_TAIL);
  });
  child.stdout.on("data", (chunk: string) => {
    if (slot.child !== child) return;
    slot.buffer += chunk;
    let settled = false;
    let failed = false;
    let newline = slot.buffer.indexOf("\n");
    while (newline !== -1) {
      const line = slot.buffer.slice(0, newline);
      slot.buffer = slot.buffer.slice(newline + 1);
      newline = slot.buffer.indexOf("\n");
      if (line.trim().length === 0) continue;
      let reply: WorkerReply;
      try {
        reply = JSON.parse(line) as WorkerReply;
      } catch (error) {
        const job = slot.current;
        slot.current = null;
        if (job !== null) {
          clearJob(job);
          job.reject(new YtdlpError("network", `Некорректный ответ yt-dlp: ${String(error)}`));
        }
        killWorker(slot);
        failed = true;
        break;
      }
      const job = slot.current;
      if (job === null) continue;
      slot.current = null;
      clearJob(job);
      job.resolve({ code: reply.rc, stdout: reply.out, stderr: reply.err });
      settled = true;
    }
    if (failed || settled) dispatchQueue();
  });
  child.on("error", (error) => {
    if (slot.child !== child) return;
    slot.child = null;
    const job = slot.current;
    slot.current = null;
    if (job !== null) {
      clearJob(job);
      job.reject(new YtdlpError("network", `Не удалось запустить yt-dlp: ${String(error)}`));
    }
    dispatchQueue();
  });
  child.on("close", (code, signal) => {
    if (slot.child !== child) return;
    slot.child = null;
    const job = slot.current;
    slot.current = null;
    if (job !== null) {
      clearJob(job);
      const detail = slot.stderrTail.trim().slice(-500);
      const reason = signal ?? code ?? "?";
      job.reject(
        new YtdlpError("network", `yt-dlp завершился неожиданно (${reason})${detail.length > 0 ? `: ${detail}` : ""}`),
      );
    }
    dispatchQueue();
  });
}

function startJob(slot: WorkerSlot, job: PendingJob): void {
  if (workersShuttingDown) {
    clearJob(job);
    job.reject(new YtdlpError("network", "yt-dlp остановлен"));
    return;
  }
  try {
    ensureWorker(slot);
  } catch (error) {
    clearJob(job);
    job.reject(error instanceof Error ? error : new Error(String(error)));
    dispatchQueue();
    return;
  }
  const child = slot.child;
  if (child === null || child.stdin === null || child.stdin.destroyed) {
    clearJob(job);
    job.reject(new YtdlpError("network", "yt-dlp недоступен"));
    killWorker(slot);
    dispatchQueue();
    return;
  }
  slot.current = job;
  slot.buffer = "";
  job.timer = setTimeout(() => {
    if (slot.current !== job) return;
    slot.current = null;
    clearJob(job);
    job.reject(new YtdlpError("network", `yt-dlp не ответил за ${job.timeoutMs} мс`));
    killWorker(slot);
    dispatchQueue();
  }, job.timeoutMs);
  try {
    child.stdin.write(`${JSON.stringify({ args: job.args })}\n`);
  } catch (error) {
    slot.current = null;
    clearJob(job);
    job.reject(new YtdlpError("network", `Не удалось отправить запрос yt-dlp: ${String(error)}`));
    killWorker(slot);
    dispatchQueue();
  }
}

function dispatchQueue(): void {
  while (workerQueue.length > 0) {
    let slot = workerSlots.find((s) => s.current === null && s.child !== null);
    if (slot === undefined) {
      if (workerSlots.length < WORKER_POOL_SIZE) {
        slot = { child: null, current: null, buffer: "", stderrTail: "" };
        workerSlots.push(slot);
      } else {
        slot = workerSlots.find((s) => s.current === null);
        if (slot === undefined) return; // все воркеры заняты — ждём освобождения
      }
    }
    const job = workerQueue.shift();
    if (job === undefined) return;
    startJob(slot, job);
  }
}

/** Заранее поднимает одного воркера, чтобы импорт yt_dlp не попадал в первый запрос. */
export function prewarmYtdlp(): void {
  if (workerSlots.length > 0) return;
  const slot: WorkerSlot = { child: null, current: null, buffer: "", stderrTail: "" };
  workerSlots.push(slot);
  try {
    ensureWorker(slot);
  } catch {
    workerSlots.pop();
  }
}

function runYtdlp(args: readonly string[], timeoutMs: number, mode: "json" | "raw" = "json"): Promise<SpawnResult> {
  const fullArgs = [...(mode === "json" ? jsonArgs() : commonArgs()), ...args];
  return new Promise((resolve, reject) => {
    const job: PendingJob = { args: fullArgs, timeoutMs, resolve, reject, timer: null };
    workerQueue.push(job);
    dispatchQueue();
  });
}

process.once("exit", () => {
  workersShuttingDown = true;
  for (const slot of workerSlots) killWorker(slot);
});

function parseJson(stdout: string): Record<string, unknown> {
  // yt-dlp может выдать мусорные строки до/после JSON — берём от первой { до последней }.
  const start = stdout.indexOf("{");
  const end = stdout.lastIndexOf("}");
  if (start === -1 || end === -1 || end < start) {
    throw new YtdlpError("unknown", "yt-dlp вернул не JSON");
  }
  return JSON.parse(stdout.slice(start, end + 1)) as Record<string, unknown>;
}

function toTrackInfo(entry: Record<string, unknown>): TrackInfo | null {
  const id = typeof entry["id"] === "string" ? entry["id"] : undefined;
  const title = typeof entry["title"] === "string" ? entry["title"] : undefined;
  if (id === undefined || title === undefined) return null;
  const rawUrl = typeof entry["url"] === "string" ? entry["url"] : undefined;
  const webpageUrl =
    typeof entry["webpage_url"] === "string" ? (entry["webpage_url"] as string) : `https://www.youtube.com/watch?v=${id}`;
  return {
    id,
    title,
    durationSec: typeof entry["duration"] === "number" ? (entry["duration"] as number) : null,
    webpageUrl: rawUrl !== undefined && rawUrl.startsWith("http") && rawUrl.includes("watch?v=") ? rawUrl : webpageUrl,
    uploader: typeof entry["uploader"] === "string" ? (entry["uploader"] as string) : undefined,
  };
}

/** Разбор ответа yt-dlp на поиск/плейлист (для тестов выделено отдельно). */
export function parseEntryList(json: Record<string, unknown>): TrackInfo[] {
  const entries = json["entries"];
  if (!Array.isArray(entries)) return [];
  const tracks: TrackInfo[] = [];
  for (const entry of entries) {
    if (entry === null || typeof entry !== "object") continue;
    const track = toTrackInfo(entry as Record<string, unknown>);
    if (track !== null) tracks.push(track);
  }
  return tracks;
}

/** Поиск треков на YouTube: `ytsearchN:query`. */
export async function searchTracks(query: string, limit: number, timeoutMs = 30_000): Promise<TrackInfo[]> {
  const { code, stdout, stderr } = await runYtdlp([`ytsearch${limit}:${query}`], timeoutMs);
  if (code !== 0) throw new YtdlpError(classifyYtdlpError(stderr), stderr.trim());
  return parseEntryList(parseJson(stdout));
}

/**
 * Рекомендации YouTube: микс («радио»), построенный по опорному треку.
 * Микс-плейлист — `RD<videoId>`; первая позиция — сам опорный трек,
 * дальше идут связанные. Извлечение быстрое (~1–2 с): только метаданные.
 */
export async function fetchRecommendations(anchorId: string, limit: number, timeoutMs = 30_000): Promise<TrackInfo[]> {
  const { code, stdout, stderr } = await runYtdlp(
    ["--playlist-items", `1:${limit + 1}`, `https://www.youtube.com/watch?v=${anchorId}&list=RD${anchorId}`],
    timeoutMs,
  );
  if (code !== 0) throw new YtdlpError(classifyYtdlpError(stderr), stderr.trim());
  // Якорь обычно первый в миксе — отбрасываем, чтобы не играть его снова подряд.
  const tracks = parseEntryList(parseJson(stdout)).filter((t) => t.id !== anchorId);
  return tracks.slice(0, limit);
}

/** Разбор плейлиста YouTube. Возвращает треки-заготовки (резолв при воспроизведении). */
export async function resolvePlaylist(url: string, limit: number, timeoutMs = 60_000): Promise<TrackInfo[]> {
  const { code, stdout, stderr } = await runYtdlp([url], timeoutMs);
  if (code !== 0) throw new YtdlpError(classifyYtdlpError(stderr), stderr.trim());
  return parseEntryList(parseJson(stdout)).slice(0, limit);
}

/** Разбор JSON одиночного видео в ResolvedStream (для тестов). */
export function parseSingleVideo(json: Record<string, unknown>): ResolvedStream | null {
  const url = typeof json["url"] === "string" ? (json["url"] as string) : undefined;
  const title = typeof json["title"] === "string" ? (json["title"] as string) : undefined;
  if (url === undefined || title === undefined) return null;
  return {
    id: typeof json["id"] === "string" ? (json["id"] as string) : undefined,
    url,
    title,
    durationSec: typeof json["duration"] === "number" ? (json["duration"] as number) : null,
    isLive: json["is_live"] === true,
  };
}

/**
 * Резолв одного трека в прямую ссылку на аудиопоток.
 * Ссылки YouTube на поток живут долго, но кэшировать их часами не стоит —
 * резолвим при воспроизведении и при предзагрузке следующего трека.
 */
export async function resolveStream(webpageUrl: string, timeoutMs = 30_000): Promise<ResolvedStream> {
  const { code, stdout, stderr } = await runYtdlp(
    ["--no-playlist", "-f", "bestaudio/best", webpageUrl],
    timeoutMs,
  );
  if (code !== 0) throw new YtdlpError(classifyYtdlpError(stderr), stderr.trim());
  const parsed = parseSingleVideo(parseJson(stdout));
  if (parsed === null) throw new YtdlpError("unavailable", "yt-dlp не вернул ссылку на поток");
  if (parsed.isLive) throw new YtdlpError("live", "прямые трансляции не поддерживаются");
  return parsed;
}

/** Извлекает ID видео из ссылки YouTube (watch?v=, youtu.be/, shorts/). */
export function extractVideoId(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    if (parsed.hostname.endsWith("youtu.be")) {
      return parsed.pathname.split("/").filter(Boolean)[0];
    }
    const v = parsed.searchParams.get("v");
    if (v !== null && v.length > 0) return v;
    const match = /\/(shorts|embed|live)\/([^/?#]+)/.exec(parsed.pathname);
    return match?.[2];
  } catch {
    return undefined;
  }
}

/** Каталог кэша скачанных треков с вытеснением по суммарному размеру (LRU по mtime). */
export class TrackCache {
  constructor(
    private readonly dir: string,
    private readonly maxBytes: number,
  ) {}

  /** Путь к файлу трека по id, если он уже в кэше. */
  async get(id: string): Promise<string | null> {
    try {
      const files = await readdir(this.dir);
      const name = files.find((f) => f.startsWith(`${id}.`) && !f.endsWith(".part"));
      if (name === undefined) return null;
      const path = join(this.dir, name);
      await utimes(path, new Date(), new Date()); // touch — обновить mtime для LRU
      return path;
    } catch {
      return null;
    }
  }

  /**
   * Гарантирует файл в кэше: возвращает путь сразу, если трек уже скачан,
   * иначе вызывает downloader (скачивание) и затем вытесняет лишнее.
   */
  async ensure(id: string, download: () => Promise<string>): Promise<string> {
    const existing = await this.get(id);
    if (existing !== null) return existing;
    const path = await download();
    await this.evict(path);
    return path;
  }

  /** Вытесняет самые старые файлы сверх лимита размера (кроме только что созданного). */
  async evict(keepPath?: string): Promise<void> {
    let entries: string[] = [];
    try {
      entries = (await readdir(this.dir)).filter((f) => !f.endsWith(".part"));
    } catch {
      return;
    }
    const stats = await Promise.all(
      entries.map(async (name) => {
        const path = join(this.dir, name);
        const st = await stat(path).catch(() => null);
        return st === null ? null : { path, size: st.size, mtimeMs: st.mtimeMs };
      }),
    );
    const files = stats.filter((s): s is { path: string; size: number; mtimeMs: number } => s !== null);
    let total = files.reduce((sum, f) => sum + f.size, 0);
    if (total <= this.maxBytes) return;
    const oldest = [...files].sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const file of oldest) {
      if (total <= this.maxBytes) break;
      if (file.path === keepPath) continue;
      await rm(file.path, { force: true }).catch(() => undefined);
      total -= file.size;
    }
  }
}

/**
 * Скачивает трек в кэш и возвращает путь к файлу.
 *
 * Прямые ссылки googlevideo привязаны к IP и часто отказывают ffmpeg'у (403),
 * когда трафик к youtube.com и к CDN уходит через разные каналы (VPN/split-routing),
 * а встроенный загрузчик yt-dlp работает надёжнее — поэтому играем с локального файла.
 */
export async function downloadTrack(
  track: TrackInfo,
  cacheDir: string,
  timeoutMs = 180_000,
): Promise<string> {
  await mkdir(cacheDir, { recursive: true });
  const pattern = join(cacheDir, `${track.id}.%(ext)s`);
  const { code, stdout, stderr } = await runYtdlp(
    [...NO_LIVE_ARGS, "--no-playlist", "-f", "bestaudio/best", "-o", pattern, track.webpageUrl],
    timeoutMs,
    "raw",
  );
  if (code !== 0) throw new YtdlpError(classifyYtdlpError(stderr), stderr.trim());
  const files = await readdir(cacheDir);
  const downloaded = files.find((name) => name.startsWith(`${track.id}.`) && !name.endsWith(".part"));
  if (downloaded === undefined) {
    // Единственный match-filter — !is_live, поэтому пустой успешный результат
    // означает, что трек (прямой эфир) был отфильтрован.
    if (code === 0 || skippedLive(stdout, stderr)) throw new YtdlpError("live", "прямые трансляции не поддерживаются");
    throw new YtdlpError("unknown", "файл трека не найден после загрузки");
  }
  return join(cacheDir, downloaded);
}

/** Разбор вывода after_move-print «id|title|duration» (для тестов). */
export function parseAfterMoveMeta(line: string): { id: string; title: string; durationSec: number | null } | null {
  const trimmed = line.trim();
  if (trimmed.length === 0) return null;
  const first = trimmed.indexOf("|");
  if (first <= 0) return null;
  const last = trimmed.lastIndexOf("|");
  if (last <= first) return null;
  const id = trimmed.slice(0, first);
  const title = trimmed.slice(first + 1, last);
  const durationRaw = trimmed.slice(last + 1);
  const duration = durationRaw === "NA" || durationRaw.length === 0 ? null : Number.parseFloat(durationRaw);
  return {
    id,
    title: title.length > 0 ? title : id,
    durationSec: duration !== null && Number.isFinite(duration) ? duration : null,
  };
}

export interface TrackWithMeta {
  readonly path: string;
  readonly id: string;
  readonly title: string;
  readonly durationSec: number | null;
}

/**
 * Скачивает трек одним вызовом yt-dlp и сразу возвращает метаданные
 * (название/длительность): `--print after_move:...` печатает их после
 * завершения загрузки. Экономит второй вызов yt-dlp (~8–9 с) по сравнению
 * с resolveStream + downloadTrack.
 *
 * @param source ссылка на видео, либо «ytsearchN:запрос» (скачает первый не-live результат).
 */
export async function downloadTrackWithMeta(
  source: string,
  cacheDir: string,
  timeoutMs = 180_000,
): Promise<TrackWithMeta> {
  await mkdir(cacheDir, { recursive: true });
  // Плейсхолдер %(id)s даёт имя ещё до распознавания видео; after_move-принт
  // отдаёт реальные id/title/duration после загрузки.
  const pattern = join(cacheDir, "%(id)s.%(ext)s");
  const args = [
    ...NO_LIVE_ARGS,
    "--max-downloads",
    "1",
    "--no-playlist",
    "-f",
    "bestaudio/best",
    "-o",
    pattern,
    "--print",
    "after_move:%(id)s|%(title)s|%(duration)s",
    source,
  ];
  const { code, stdout, stderr } = await runYtdlp(args, timeoutMs, "raw");
  // --max-downloads завершает работу кодом 101 (DownloadCancelled) сразу после
  // успешной загрузки первого трека — для нас это штатный успех.
  if (code !== 0 && code !== 101) throw new YtdlpError(classifyYtdlpError(stderr), stderr.trim());

  // after_move-строка — последняя непустая строка stdout (json-принтов нет в raw-режиме).
  const lines = stdout.split("\n").filter((l) => l.trim().length > 0);
  const meta = parseAfterMoveMeta(lines[lines.length - 1] ?? "");
  if (meta === null) {
    // --print переводит yt-dlp в quiet-режим, поэтому сообщение «does not pass
    // filter» не печатается. Код 0 и пустой stdout при нашем единственном
    // фильтре !is_live означают, что все кандидаты — прямые эфиры.
    if (code === 0 || skippedLive(stdout, stderr)) throw new YtdlpError("live", "прямые трансляции не поддерживаются");
    throw new YtdlpError("unknown", "yt-dlp не вернул метаданные после загрузки");
  }

  const files = await readdir(cacheDir);
  const downloaded = files.find((name) => name.startsWith(`${meta.id}.`) && !name.endsWith(".part"));
  if (downloaded === undefined) throw new YtdlpError("unknown", "файл трека не найден после загрузки");
  return { path: join(cacheDir, downloaded), ...meta };
}

/** Определяет, ссылка ли это на плейлист YouTube. */
export function isPlaylistUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      (parsed.hostname === "youtube.com" || parsed.hostname === "www.youtube.com" || parsed.hostname === "music.youtube.com") &&
      parsed.searchParams.has("list")
    );
  } catch {
    return false;
  }
}

export function isYouTubeUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return (
      host === "youtube.com" ||
      host === "www.youtube.com" ||
      host === "m.youtube.com" ||
      host === "music.youtube.com" ||
      host === "youtu.be" ||
      host === "www.youtu.be"
    );
  } catch {
    return false;
  }
}
