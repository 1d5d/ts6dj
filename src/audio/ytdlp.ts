import { mkdir, open, readdir, rename, rm, lstat as stat, statfs, utimes } from "node:fs/promises";
import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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

export interface PlayerCandidate {
  readonly id: string;
  readonly client: string;
  readonly adPlaybackContext: boolean;
  readonly fetchPot: "always" | "never";
}

// Пул способов извлечь аудиопоток. Сначала пробуем конфигурации без рекламной
// паузы (ad playback context), затем надёжный базовый tv_samsung и его резервы.
// Если кандидат отдаёт 403, он временно исключается circuit breaker'ом.
export const PLAYER_CANDIDATES: readonly PlayerCandidate[] = [
  { id: "tv_embedded_adctx", client: "tv_embedded", adPlaybackContext: true, fetchPot: "always" },
  { id: "tv_samsung_adctx", client: "tv_samsung", adPlaybackContext: true, fetchPot: "always" },
  { id: "web_music_adctx", client: "web_music", adPlaybackContext: true, fetchPot: "always" },
  { id: "tv_samsung", client: "tv_samsung", adPlaybackContext: false, fetchPot: "always" },
  { id: "tv_embedded", client: "tv_embedded", adPlaybackContext: false, fetchPot: "always" },
  { id: "web_music", client: "web_music", adPlaybackContext: false, fetchPot: "always" },
];

const DEFAULT_CANDIDATE = PLAYER_CANDIDATES.find((candidate) => candidate.id === "tv_samsung")!;

// Прямые эфиры (например, 24/7 lofi-радио) не заканчиваются и никогда не
// докачаются — yt-dlp должен пропускать их как неподходящие.
const NO_LIVE_ARGS = ["--match-filter", "!is_live"];

/** yt-dlp пропустил все кандидаты из-за фильтра «не прямой эфир» (exit code 0). */
function skippedLive(stdout: string, stderr: string): boolean {
  const s = `${stdout}\n${stderr}`.toLowerCase();
  return s.includes("does not pass filter") || s.includes("!is_live");
}

const JSON_ARGS = [...BASE_ARGS, ...RUNTIME_ARGS, "--flat-playlist", "--dump-single-json"];

/** Путь к cookies.txt (обходит блок «Sign in to confirm» на серверных IP). */
const COOKIES_FILE = process.env.YT_DLP_COOKIES || "";

export function playerClientExtractorArg(candidate: PlayerCandidate): string {
  const parts = [`player_client=${candidate.client}`];
  if (candidate.adPlaybackContext) parts.push("use_ad_playback_context=true");
  parts.push(`fetch_pot=${candidate.fetchPot}`);
  return `youtube:${parts.join(";")}`;
}

function withYouTubeArgs(args: string[], candidate: PlayerCandidate): string[] {
  const result = [...args, "--extractor-args", playerClientExtractorArg(candidate)];
  // PO-токены: сервер генератора (bgutil), если задан.
  const potBaseUrl = process.env.YT_DLP_POT_BASE_URL;
  if (potBaseUrl !== undefined && potBaseUrl.length > 0) {
    result.push("--extractor-args", `youtubepot-bgutilhttp:base_url=${potBaseUrl}`);
  }
  if (COOKIES_FILE.length > 0) result.push("--cookies", COOKIES_FILE);
  return result;
}

function commonArgs(candidate: PlayerCandidate = DEFAULT_CANDIDATE): string[] {
  return withYouTubeArgs([...BASE_ARGS, ...RUNTIME_ARGS], candidate);
}

function jsonArgs(candidate: PlayerCandidate = DEFAULT_CANDIDATE): string[] {
  return withYouTubeArgs([...JSON_ARGS], candidate);
}

export class CandidateBreaker {
  private readonly state = new Map<string, { failures: number; openUntil: number }>();

  constructor(
    private readonly baseCooldownMs = 15 * 60_000,
    private readonly maxCooldownMs = 60 * 60_000,
  ) {}

  isOpen(id: string, now = Date.now()): boolean {
    const state = this.state.get(id);
    return state !== undefined && state.openUntil > now;
  }

  openUntil(id: string): number | null {
    return this.state.get(id)?.openUntil ?? null;
  }

  recordFailure(id: string, now = Date.now()): void {
    const previous = this.state.get(id);
    const failures = (previous?.failures ?? 0) + 1;
    const cooldown = Math.min(this.baseCooldownMs * 2 ** (failures - 1), this.maxCooldownMs);
    this.state.set(id, { failures, openUntil: now + cooldown });
  }

  recordSuccess(id: string): void {
    this.state.delete(id);
  }

  /** Сколько отказов накоплено у кандидата (0 — CircuitBreaker ничего не помнит). */
  failures(id: string): number {
    return this.state.get(id)?.failures ?? 0;
  }

  /** Сброс breaker для одного кандидата или для всех. */
  reset(id?: string): void {
    if (id === undefined) this.state.clear();
    else this.state.delete(id);
  }
}

const breaker = new CandidateBreaker();

interface PlayerPoolOverrides {
  order: string[] | null;
  disabled: Set<string>;
}

const DEFAULT_ORDER: readonly string[] = PLAYER_CANDIDATES.map((candidate) => candidate.id);
let poolOverrides: PlayerPoolOverrides = { order: null, disabled: new Set() };
let poolStateFile: string | null = null;

function effectiveOrder(): string[] {
  const known = new Set(DEFAULT_ORDER);
  const custom = (poolOverrides.order ?? []).filter((id) => known.has(id));
  const rest = DEFAULT_ORDER.filter((id) => !custom.includes(id));
  return [...custom, ...rest];
}

/** Все кандидаты в настроенном порядке (включая выключенные). */
export function orderedCandidates(): PlayerCandidate[] {
  const byId = new Map(PLAYER_CANDIDATES.map((candidate) => [candidate.id, candidate]));
  const result: PlayerCandidate[] = [];
  for (const id of effectiveOrder()) {
    const candidate = byId.get(id);
    if (candidate !== undefined) result.push(candidate);
  }
  return result;
}

/** Активные (включённые) кандидаты в настроенном порядке. */
export function activePlayerCandidates(): PlayerCandidate[] {
  return orderedCandidates().filter((candidate) => !poolOverrides.disabled.has(candidate.id));
}

export interface PlayerCandidateStatus {
  readonly id: string;
  readonly client: string;
  readonly adPlaybackContext: boolean;
  readonly fetchPot: "always" | "never";
  readonly enabled: boolean;
  readonly failures: number;
  /** До какого времени (мс epoch) кандидат отключён breaker'ом, либо null. */
  readonly openUntil: number | null;
  readonly open: boolean;
}

export interface PlayerPoolState {
  readonly order: string[];
  readonly disabled: string[];
}

export function playerPoolState(): PlayerPoolState {
  return {
    order: effectiveOrder(),
    disabled: DEFAULT_ORDER.filter((id) => poolOverrides.disabled.has(id)),
  };
}

export function playerPoolStatus(now = Date.now()): PlayerCandidateStatus[] {
  return orderedCandidates().map((candidate) => {
    const openUntil = breaker.openUntil(candidate.id);
    return {
      id: candidate.id,
      client: candidate.client,
      adPlaybackContext: candidate.adPlaybackContext,
      fetchPot: candidate.fetchPot,
      enabled: !poolOverrides.disabled.has(candidate.id),
      failures: breaker.failures(candidate.id),
      openUntil,
      open: breaker.isOpen(candidate.id, now),
    };
  });
}

function persistPoolState(): void {
  if (poolStateFile === null) return;
  const tmp = `${poolStateFile}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(poolStateFile), { recursive: true });
    const data = { playerPool: playerPoolState() };
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, poolStateFile);
  } catch (error) {
    rmSync(tmp, { force: true });
    console.warn(`[ytdlp] Не удалось сохранить состояние пула в ${poolStateFile}:`, (error as Error).message);
  }
}

/**
 * Загружает рантайм-состояние пула (порядок, выключенные кандидаты) из файла
 * и запоминает его для сохранения при изменениях. null — только в памяти.
 */
export function configurePlayerPool(stateFile: string | null): void {
  poolStateFile = stateFile;
  poolOverrides = { order: null, disabled: new Set() };
  if (stateFile === null) return;
  try {
    const raw = JSON.parse(readFileSync(stateFile, "utf8")) as {
      playerPool?: { order?: unknown; disabled?: unknown };
    };
    const known = new Set(DEFAULT_ORDER);
    const isKnownId = (value: unknown): value is string => typeof value === "string" && known.has(value);
    const rawOrder = raw.playerPool?.order;
    const order = Array.isArray(rawOrder) ? [...new Set(rawOrder.filter(isKnownId))] : [];
    const rawDisabled = raw.playerPool?.disabled;
    const disabled = Array.isArray(rawDisabled) ? rawDisabled.filter(isKnownId) : [];
    poolOverrides = {
      order: order.length > 0 ? order : null,
      disabled: new Set(disabled),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(
        `[ytdlp] Не удалось прочитать ${stateFile}, использую настройки пула по умолчанию:`,
        (error as Error).message,
      );
    }
  }
}

/** Включает/выключает кандидата (сохраняет состояние, если задан файл). */
export function setCandidateEnabled(id: string, enabled: boolean): boolean {
  if (!DEFAULT_ORDER.includes(id)) return false;
  if (enabled) poolOverrides.disabled.delete(id);
  else poolOverrides.disabled.add(id);
  persistPoolState();
  return true;
}

/** Задаёт порядок приоритета кандидатов (неизвестные id игнорируются). */
export function setCandidateOrder(ids: readonly string[]): boolean {
  const known = new Set(DEFAULT_ORDER);
  const unique = [...new Set(ids.filter((id) => known.has(id)))];
  if (unique.length === 0) return false;
  poolOverrides.order = [...unique, ...DEFAULT_ORDER.filter((id) => !unique.includes(id))];
  persistPoolState();
  return true;
}

/** Сбрасывает circuit breaker одному кандидату или всем. */
export function resetCandidateBreaker(id?: string): void {
  if (id === undefined) breaker.reset();
  else breaker.reset(id);
}

/** Доступные кандидаты в порядке приоритета; если открыты все — один самый ранний canary. */
export function orderPlayerCandidates(
  now = Date.now(),
  candidates: readonly PlayerCandidate[] = activePlayerCandidates(),
  state: CandidateBreaker = breaker,
): PlayerCandidate[] {
  const available = candidates.filter((candidate) => !state.isOpen(candidate.id, now));
  if (available.length > 0) return available;
  if (candidates.length === 0) return [];
  return [...candidates]
    .sort((a, b) => (state.openUntil(a.id) ?? 0) - (state.openUntil(b.id) ?? 0))
    .slice(0, 1);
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
  readonly deadline: number;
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
const WORKER_POOL_SIZE = Math.min(8, Math.max(1, Number(process.env.YTDLP_WORKERS ?? 3) || 3));
const WORKER_QUEUE_MAX = Math.max(
  1,
  Math.min(256, Number.parseInt(process.env.YTDLP_MAX_QUEUE ?? "32", 10) || 32),
);
const WORKER_STDERR_TAIL = 4096;
const YTDLP_SOURCE_QUERY_MAX = 200;
const YTDLP_SOURCE_MAX_LENGTH = 2048;
const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

const DOWNLOAD_MAX_CONCURRENT = Math.max(
  1,
  Math.min(16, Number.parseInt(process.env.YTDLP_MAX_DOWNLOADS ?? "4", 10) || 4),
);
const DOWNLOAD_MAX_WAITERS = 16;
let activeDownloads = 0;
const downloadWaiters: Array<(release: () => void) => void> = [];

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
  child.stdout.removeAllListeners("data");
  child.stderr.removeAllListeners("data");
  child.stdin.removeAllListeners("error");
  child.removeAllListeners("error");
  child.on("error", () => undefined);
  child.stdin.on("error", () => undefined);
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
  const cookieDir = mkdtempSync("/tmp/ts6dj-worker-");
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn("python3", [WORKER_SCRIPT], {
      stdio: ["pipe", "pipe", "pipe"],
      // Своя группа процессов: при таймауте/остановке убиваем и дочерний
      // ffmpeg yt-dlp, чтобы он не осиротел и не продолжал качать .part.
      detached: true,
      env: {
        PATH: process.env.PATH, HOME: process.env.HOME, LANG: "C.UTF-8",
        PYTHONDONTWRITEBYTECODE: "1", TS6DJ_COOKIE_DIR: cookieDir,
      },
    });
  } catch (error) {
    rmSync(cookieDir, { recursive: true, force: true });
    throw new YtdlpError("network", `Не удалось запустить yt-dlp: ${String(error)}`);
  }
  child.once("close", () => rmSync(cookieDir, { recursive: true, force: true }));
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
    if (slot.buffer.length > 8 * 1024 * 1024) {
      const job = slot.current;
      slot.current = null;
      if (job) {
        clearJob(job);
        job.reject(new YtdlpError("unknown", "слишком большой ответ yt-dlp"));
      }
      killWorker(slot);
      dispatchQueue();
      return;
    }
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
  clearJob(job);
  slot.current = job;
  slot.buffer = "";
  job.timer = setTimeout(() => {
    if (slot.current !== job) return;
    slot.current = null;
    clearJob(job);
    job.reject(new YtdlpError("network", `yt-dlp не ответил за ${job.timeoutMs} мс`));
    killWorker(slot);
    dispatchQueue();
  }, Math.max(1, job.deadline - Date.now()));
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

export interface WorkerPoolStatus {
  /** Размер пула воркеров (YTDLP_WORKERS). */
  readonly size: number;
  /** Сколько процессов реально запущено. */
  readonly alive: number;
  /** Сколько воркеров сейчас заняты задачей. */
  readonly busy: number;
  /** Сколько задач ждут свободного воркера. */
  readonly queued: number;
}

export function workerPoolStatus(): WorkerPoolStatus {
  return {
    size: WORKER_POOL_SIZE,
    alive: workerSlots.filter((slot) => slot.child !== null).length,
    busy: workerSlots.filter((slot) => slot.current !== null).length,
    queued: workerQueue.length,
  };
}

/** Сводка настроек yt-dlp для админ-панели (без секретов). */
export function ytdlpRuntimeInfo(): { cookies: boolean; potBaseUrl: string | null; workers: WorkerPoolStatus } {
  const potBaseUrl = process.env.YT_DLP_POT_BASE_URL;
  return {
    cookies: COOKIES_FILE.length > 0,
    potBaseUrl: potBaseUrl !== undefined && potBaseUrl.length > 0 ? potBaseUrl : null,
    workers: workerPoolStatus(),
  };
}

function runYtdlp(
  args: readonly string[],
  timeoutMs: number,
  mode: "json" | "raw" = "json",
  candidate: PlayerCandidate = DEFAULT_CANDIDATE,
): Promise<SpawnResult> {
  const fullArgs = [...(mode === "json" ? jsonArgs(candidate) : commonArgs(candidate)), ...args];
  return new Promise((resolve, reject) => {
    if (workerQueue.length >= WORKER_QUEUE_MAX) {
      reject(new YtdlpError("network", "сервер занят: очередь запросов yt-dlp переполнена"));
      return;
    }
    const job: PendingJob = { args: fullArgs, timeoutMs, deadline: Date.now() + timeoutMs, resolve, reject, timer: null };
    job.timer = setTimeout(() => {
      const index = workerQueue.indexOf(job);
      if (index >= 0) {
        workerQueue.splice(index, 1);
        reject(new YtdlpError("network", "таймаут очереди yt-dlp"));
      }
    }, timeoutMs);
    workerQueue.push(job);
    dispatchQueue();
  });
}

export async function shutdownWorkers(): Promise<void> {
  workersShuttingDown = true;
  await Promise.all(workerSlots.map(async (slot) => {
    const child = slot.child;
    if (!child) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => killWorker(slot), 700);
      child.once("close", () => { clearTimeout(timer); resolve(); });
      child.stdin.end('{"cmd":"quit"}\n');
    });
  }));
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

export interface ExtractedStream {
  readonly id: string;
  readonly title: string;
  readonly durationSec: number | null;
  readonly webpageUrl: string;
  readonly formatId: string | null;
  readonly ext: string;
  readonly url: string;
  readonly httpHeaders: Readonly<Record<string, string>>;
  readonly availableAtMs: number | null;
  readonly filesize: number | null;
}

export type ExtractionResult =
  | { readonly kind: "ok"; readonly stream: ExtractedStream }
  | { readonly kind: "live" }
  | { readonly kind: "empty" };

/** Разбор `--dump-single-json`: ссылка на поток, метаданные, заголовки, available_at. */
export function parseExtraction(json: Record<string, unknown>): ExtractionResult {
  const rawEntries = json["entries"];
  const entries: Record<string, unknown>[] = [];
  if (Array.isArray(rawEntries)) {
    for (const entry of rawEntries) {
      if (entry !== null && typeof entry === "object") entries.push(entry as Record<string, unknown>);
    }
  } else {
    entries.push(json);
  }

  let sawLive = false;
  for (const entry of entries) {
    if (entry["is_live"] === true || entry["live_status"] === "is_live") {
      sawLive = true;
      continue;
    }
    const url = typeof entry["url"] === "string" ? entry["url"] : undefined;
    if (url === undefined || !/^https?:\/\//i.test(url)) continue;
    const protocol = typeof entry["protocol"] === "string" ? entry["protocol"] : "";
    // HLS/DASH-плейлисты нельзя качать как обычный файл через fetch.
    if (protocol.length > 0 && !/^https?$/i.test(protocol)) continue;

    const id = typeof entry["id"] === "string" && entry["id"].length > 0 ? entry["id"] : undefined;
    if (id === undefined || !YOUTUBE_ID_RE.test(id)) continue;
    const rawTitle = typeof entry["title"] === "string" && entry["title"].length > 0 ? entry["title"] : id;
    const title = rawTitle.trim().slice(0, 300) || id;
    const durationSec =
      typeof entry["duration"] === "number" &&
      Number.isFinite(entry["duration"]) &&
      entry["duration"] >= 0
        ? entry["duration"]
        : null;
    const availableAtMs =
      typeof entry["available_at"] === "number" && Number.isFinite(entry["available_at"])
        ? entry["available_at"] * 1000
        : null;
    const filesize = typeof entry["filesize"] === "number" ? entry["filesize"] : null;
    const formatId = typeof entry["format_id"] === "string" ? entry["format_id"] : null;
    const ext = typeof entry["ext"] === "string" && entry["ext"].length > 0 ? entry["ext"] : "bin";
    const rawWebpage = typeof entry["webpage_url"] === "string" ? entry["webpage_url"] : undefined;
    const webpageUrl =
      rawWebpage !== undefined && isYouTubeUrl(rawWebpage)
        ? rawWebpage
        : `https://www.youtube.com/watch?v=${id}`;

    const httpHeaders: Record<string, string> = {};
    const rawHeaders = entry["http_headers"];
    if (rawHeaders !== null && typeof rawHeaders === "object") {
      for (const [key, value] of Object.entries(rawHeaders as Record<string, unknown>)) {
        if (typeof value === "string") httpHeaders[key] = value;
      }
    }

    return {
      kind: "ok",
      stream: {
        id,
        title,
        durationSec,
        webpageUrl,
        formatId,
        ext,
        url,
        httpHeaders,
        availableAtMs,
        filesize,
      },
    };
  }

  return sawLive ? { kind: "live" } : { kind: "empty" };
}

function toTrackInfo(entry: Record<string, unknown>): TrackInfo | null {
  if (entry["is_live"] === true || entry["live_status"] === "is_live") return null;
  const rawId = typeof entry["id"] === "string" ? entry["id"].trim() : undefined;
  const rawTitle = typeof entry["title"] === "string" ? entry["title"].trim() : undefined;
  if (rawId === undefined || rawTitle === undefined || rawTitle.length === 0) return null;
  if (!YOUTUBE_ID_RE.test(rawId)) return null;
  const id = rawId;
  const title = rawTitle.slice(0, 300);
  const canonical = `https://www.youtube.com/watch?v=${id}`;
  const rawUrl = typeof entry["url"] === "string" ? entry["url"] : undefined;
  const entryWebpage = typeof entry["webpage_url"] === "string" ? entry["webpage_url"] : undefined;
  const webpageUrl =
    rawUrl !== undefined && isYouTubeUrl(rawUrl) && rawUrl.includes("watch?v=")
      ? rawUrl
      : entryWebpage !== undefined && isYouTubeUrl(entryWebpage)
        ? entryWebpage
        : canonical;
  const durationRaw = entry["duration"];
  const durationSec =
    typeof durationRaw === "number" && Number.isFinite(durationRaw) && durationRaw >= 0
      ? durationRaw
      : null;
  const uploaderRaw = entry["uploader"];
  const uploader =
    typeof uploaderRaw === "string" && uploaderRaw.trim().length > 0
      ? uploaderRaw.trim().slice(0, 100)
      : undefined;
  return { id, title, durationSec, webpageUrl, uploader };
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

/** Проверяет и нормализует источник для yt-dlp: только YouTube URL или ytsearchN:запрос. */
export function normalizeYtdlpSource(source: string): string {
  const trimmed = source.trim();
  if (trimmed.length === 0 || trimmed.length > YTDLP_SOURCE_MAX_LENGTH) {
    throw new YtdlpError("unknown", "некорректный источник: пустая или слишком длинная строка");
  }
  const searchMatch = /^ytsearch(\d{1,2}):([\s\S]+)$/.exec(trimmed);
  if (searchMatch !== null) {
    const limit = Math.min(10, Math.max(1, Number.parseInt(searchMatch[1] ?? "5", 10) || 5));
    const query = (searchMatch[2] ?? "").trim();
    if (
      query.length === 0 ||
      query.length > YTDLP_SOURCE_QUERY_MAX ||
      /[\u0000-\u001f\u007f]/.test(query)
    ) {
      throw new YtdlpError("unknown", "некорректный поисковый запрос");
    }
    return `ytsearch${limit}:${query}`;
  }
  if (!isYouTubeUrl(trimmed)) {
    throw new YtdlpError("unknown", "разрешены только ссылки YouTube и поисковые запросы");
  }
  const parsed = new URL(trimmed);
  const playlist = parsed.searchParams.get("list");
  if (playlist && /^[\w-]+$/.test(playlist) && isPlaylistUrl(trimmed)) {
    return `https://www.youtube.com/playlist?list=${playlist}`;
  }
  return `https://www.youtube.com/watch?v=${extractVideoId(trimmed)}`;
}

/** Поиск треков на YouTube: `ytsearchN:query`. */
export async function searchTracks(query: string, limit: number, timeoutMs = 30_000): Promise<TrackInfo[]> {
  const trimmed = query.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > YTDLP_SOURCE_QUERY_MAX ||
    /[\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    throw new YtdlpError("unknown", "некорректный поисковый запрос");
  }
  const safeLimit = Math.min(10, Math.max(1, Math.floor(limit)));
  const { code, stdout, stderr } = await runYtdlp([`ytsearch${safeLimit}:${trimmed}`], timeoutMs);
  if (code !== 0) throw new YtdlpError(classifyYtdlpError(stderr), stderr.trim());
  return parseEntryList(parseJson(stdout));
}

/**
 * Рекомендации YouTube: микс («радио»), построенный по опорному треку.
 * Микс-плейлист — `RD<videoId>`; первая позиция — сам опорный трек,
 * дальше идут связанные. Извлечение быстрое (~1–2 с): только метаданные.
 */
export async function fetchRecommendations(anchorId: string, limit: number, timeoutMs = 30_000): Promise<TrackInfo[]> {
  if (!YOUTUBE_ID_RE.test(anchorId)) {
    throw new YtdlpError("unknown", "некорректный id трека для рекомендаций");
  }
  const safeLimit = Math.min(20, Math.max(1, Math.floor(limit)));
  const { code, stdout, stderr } = await runYtdlp(
    ["--playlist-items", `1:${safeLimit + 1}`, `https://www.youtube.com/watch?v=${anchorId}&list=RD${anchorId}`],
    timeoutMs,
  );
  if (code !== 0) throw new YtdlpError(classifyYtdlpError(stderr), stderr.trim());
  // Якорь обычно первый в миксе — отбрасываем, чтобы не играть его снова подряд.
  const tracks = parseEntryList(parseJson(stdout)).filter((t) => t.id !== anchorId);
  return tracks.slice(0, safeLimit);
}

/** Разбор плейлиста YouTube. Возвращает треки-заготовки (резолв при воспроизведении). */
export async function resolvePlaylist(url: string, limit: number, timeoutMs = 60_000): Promise<TrackInfo[]> {
  const normalized = normalizeYtdlpSource(url);
  if (!isYouTubeUrl(normalized)) {
    throw new YtdlpError("unknown", "разрешены только ссылки YouTube");
  }
  if (!Number.isSafeInteger(limit) || limit < 1) return [];
  const { code, stdout, stderr } = await runYtdlp(["--playlist-end", String(limit), normalized], timeoutMs);
  if (code !== 0) throw new YtdlpError(classifyYtdlpError(stderr), stderr.trim());
  return parseEntryList(parseJson(stdout)).slice(0, Math.max(0, Math.floor(limit)));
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

async function extractOnce(
  source: string,
  candidate: PlayerCandidate,
  timeoutMs: number,
  playlistItem?: number,
): Promise<ExtractionResult> {
  const args = [...NO_LIVE_ARGS, "--dump-single-json", "-f", "bestaudio/best"];
  if (playlistItem === undefined) args.push("--no-playlist");
  else args.push("--playlist-items", String(playlistItem));
  args.push(source);
  const { code, stdout, stderr } = await runYtdlp(args, timeoutMs, "raw", candidate);
  if (code !== 0 && code !== 101) throw new YtdlpError(classifyYtdlpError(stderr), stderr.trim());
  if (stdout.trim().length === 0) {
    if (skippedLive(stdout, stderr)) return { kind: "live" };
    if (code === 0 && playlistItem === undefined) return { kind: "live" };
    return { kind: "empty" };
  }
  return parseExtraction(parseJson(stdout));
}

async function extractFromSource(
  rawSource: string,
  candidate: PlayerCandidate,
  timeoutMs: number,
): Promise<ExtractedStream> {
  const source = normalizeYtdlpSource(rawSource);
  const searchMatch = /^ytsearch(\d+):([\s\S]+)$/.exec(source);
  if (searchMatch === null) {
    const result = await extractOnce(source, candidate, timeoutMs);
    if (result.kind === "ok") return result.stream;
    if (result.kind === "live") throw new YtdlpError("live", "прямые трансляции не поддерживаются");
    throw new YtdlpError("unavailable", "yt-dlp не вернул ссылку на поток");
  }

  const limit = Math.min(10, Math.max(1, Number.parseInt(searchMatch[1] ?? "5", 10) || 5));
  let sawLive = false;
  for (let item = 1; item <= limit; item++) {
    const result = await extractOnce(source, candidate, timeoutMs, item);
    if (result.kind === "ok") return result.stream;
    if (result.kind === "live") sawLive = true;
  }
  if (sawLive) throw new YtdlpError("live", "прямые трансляции не поддерживаются");
  throw new YtdlpError("unavailable", "yt-dlp не нашёл подходящий трек");
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const PROBE_RANGE_BYTES = 1024 * 1024;
const PROBE_INTERVAL_MS = 250;
const PROBE_TIMEOUT_MS = 1200;
const AD_GRACE_MS = 2000;
const MAX_AD_WAIT_MS = 15_000;

interface ProbeResult {
  readonly ok: boolean;
  readonly rejected: boolean;
  readonly reason: string;
}

function isRejectedStatus(status: number): boolean {
  return status === 400 || status === 401 || status === 403;
}

async function probeStream(stream: ExtractedStream): Promise<ProbeResult> {
  validateMediaUrl(stream.url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const response = await fetch(stream.url, {
      method: "GET",
      headers: { ...stream.httpHeaders, Range: `bytes=0-${PROBE_RANGE_BYTES - 1}` },
      redirect: "error",
      signal: controller.signal,
    });
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 200 || response.status === 206) {
      return { ok: true, rejected: false, reason: "" };
    }
    return { ok: false, rejected: isRejectedStatus(response.status), reason: `HTTP ${response.status}` };
  } catch (error) {
    return { ok: false, rejected: false, reason: error instanceof Error ? error.message : String(error) };
  } finally {
    clearTimeout(timer);
  }
}

async function waitForStream(stream: ExtractedStream, deadlineMs: number): Promise<ProbeResult> {
  const now = Date.now();
  const availableAt = stream.availableAtMs;
  const waitUntil =
    availableAt !== null && availableAt > now
      ? Math.min(availableAt + AD_GRACE_MS, now + MAX_AD_WAIT_MS, deadlineMs)
      : now;
  let last: ProbeResult = { ok: false, rejected: false, reason: "поток не проверен" };
  while (true) {
    last = await probeStream(stream);
    if (last.ok) return last;
    const current = Date.now();
    if (current >= waitUntil || current >= deadlineMs) {
      const afterAvailability = availableAt === null || current >= availableAt;
      return { ...last, rejected: last.rejected && afterAvailability };
    }
    await sleep(Math.min(PROBE_INTERVAL_MS, waitUntil - current));
  }
}

export interface CandidateProbeResult {
  readonly ok: boolean;
  readonly ms: number;
  readonly detail: string;
}

/**
 * Тестовый прогон кандидата: извлечение + проверка потока Range-запросом.
 * Не меняет состояние circuit breaker — только диагностика.
 */
export async function probeCandidate(id: string, source: string, timeoutMs = 20_000): Promise<CandidateProbeResult> {
  const candidate = orderedCandidates().find((entry) => entry.id === id);
  if (candidate === undefined) return { ok: false, ms: 0, detail: `неизвестный кандидат ${id}` };
  const started = Date.now();
  try {
    const stream = await extractFromSource(source, candidate, timeoutMs);
    const remaining = Math.max(1000, timeoutMs - (Date.now() - started));
    const probe = await waitForStream(stream, Date.now() + remaining);
    const ms = Date.now() - started;
    if (!probe.ok) return { ok: false, ms, detail: `поток недоступен: ${probe.reason}` };
    return { ok: true, ms, detail: `${stream.title} (${stream.formatId ?? "?"})` };
  } catch (error) {
    const ms = Date.now() - started;
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, ms, detail: message.slice(-300) };
  }
}

class StreamHttpError extends YtdlpError {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super("network", message);
  }
}

const DOWNLOAD_CHUNK_BYTES = 8 * 1024 * 1024;
const DOWNLOAD_REQUEST_TIMEOUT_MS = 20_000;

const activeFiles = new Map<string, Promise<string>>();
const MAX_TRACK_BYTES = 128 * 1024 * 1024;

export function expectedChunk(status: number, header: string | null, offset: number, end: number, total: number | null) {
  if (status === 200 && offset === 0) return { total, length: total };
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(header ?? "");
  if (status !== 206 || !match) throw new YtdlpError("network", "некорректный Content-Range");
  const size = Number(match[3]);
  const last = Number(match[2]);
  if (!Number.isSafeInteger(size) || Number(match[1]) !== offset || last < offset ||
      last >= size || last > end || (total !== null && total !== size)) {
    throw new YtdlpError("network", "несогласованный диапазон потока");
  }
  return { total: size, length: last - offset + 1 };
}

function validateMediaUrl(value: string): void {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.port || url.username || url.password ||
      !url.hostname.endsWith(".googlevideo.com")) throw new YtdlpError("unknown", "недопустимый адрес потока");
}

async function downloadStream(stream: ExtractedStream, cacheDir: string, timeoutMs: number): Promise<string> {
  validateMediaUrl(stream.url);
  const safeId = stream.id.replace(/[^A-Za-z0-9_-]/g, "_");
  const safeExt = isTrackFile(`x.${stream.ext}`) ? stream.ext : "bin";
  const finalPath = join(cacheDir, `${safeId}.${safeExt}`);
  const partPath = `${finalPath}.${process.pid}.${crypto.randomUUID()}.part`;
  const deadline = Date.now() + timeoutMs;
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    if (stream.filesize !== null && (!Number.isSafeInteger(stream.filesize) || stream.filesize <= 0 ||
        stream.filesize > MAX_TRACK_BYTES)) throw new YtdlpError("unknown", "недопустимый размер трека");
    const disk = await statfs(cacheDir);
    if (disk.bavail * disk.bsize < (stream.filesize ?? MAX_TRACK_BYTES) + 16 * 1024 * 1024) {
      throw new YtdlpError("network", "недостаточно места для загрузки");
    }
    handle = await open(partPath, "wx", 0o600);
    let offset = 0;
    let total: number | null = stream.filesize;

    while (total === null || offset < total) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new YtdlpError("network", `скачивание не уложилось в ${timeoutMs} мс`);
      const chunkEnd = offset + DOWNLOAD_CHUNK_BYTES - 1;
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(),
        Math.min(remaining, DOWNLOAD_REQUEST_TIMEOUT_MS),
      );
      try {
        // googlevideo отдаёт полный файл только при Range-запросе; обычный GET
        // без Range может вернуть 200 и оборвать тело после первых ~128 КБ.
        const response = await fetch(stream.url, {
          method: "GET",
          headers: { ...stream.httpHeaders, Range: `bytes=${offset}-${chunkEnd}` },
          redirect: "error",
          signal: controller.signal,
        });
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          throw new StreamHttpError(response.status, `HTTP Error ${response.status}: ${response.statusText}`);
        }
        if (response.body === null) throw new YtdlpError("network", "пустой ответ потока");

        try {
          const range = expectedChunk(response.status, response.headers.get("content-range"), offset, chunkEnd, total);
          const length = response.headers.get("content-length");
          const expected = range.length ?? (length === null ? null : Number(length));
          if ((range.total ?? 0) > MAX_TRACK_BYTES || (expected ?? 0) > MAX_TRACK_BYTES ||
              (length !== null && Number(length) !== expected)) {
            throw new YtdlpError("network", "недопустимая длина ответа");
          }
          let received = 0;
          for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
            received += chunk.length;
            if (offset + received > MAX_TRACK_BYTES || (expected !== null && received > expected)) {
              throw new YtdlpError("network", "превышен размер трека");
            }
            let written = 0;
            while (written < chunk.length) {
              const { bytesWritten } = await handle.write(chunk.subarray(written));
              if (!bytesWritten) throw new Error("ошибка записи файла");
              written += bytesWritten;
            }
          }
          if (!received || (expected !== null && received !== expected)) {
            throw new YtdlpError("network", "неполный ответ потока");
          }
          offset += received;
          total = range.total ?? offset;
        } finally {
          await response.body.cancel().catch(() => undefined);
        }
      } finally {
        clearTimeout(timer);
      }
    }

    await handle.close();
    handle = null;
    await rename(partPath, finalPath);
    return finalPath;
  } catch (error) {
    if (handle !== null) await handle.close().catch(() => undefined);
    if (handle !== null || (error as NodeJS.ErrnoException).code !== "EEXIST") await rm(partPath, { force: true }).catch(() => undefined);
    if (error instanceof YtdlpError) throw error;
    if (error instanceof Error && error.name === "AbortError") {
      throw new YtdlpError("network", `скачивание не уложилось в ${timeoutMs} мс`);
    }
    throw new YtdlpError("network", error instanceof Error ? error.message : String(error));
  }
}

function isRejectedText(text: string): boolean {
  return /http error (?:400|401|403)\b|forbidden/i.test(text);
}

function isRejectedError(error: unknown): boolean {
  if (error instanceof StreamHttpError) return isRejectedStatus(error.status);
  if (error instanceof Error) return isRejectedText(error.message);
  return false;
}

function toYtdlpError(error: unknown): YtdlpError {
  if (error instanceof YtdlpError) return error;
  return new YtdlpError("network", error instanceof Error ? error.message : String(error));
}

const TERMINAL_ERROR_KINDS: ReadonlySet<YtdlpErrorKind> = new Set(["unavailable", "auth", "age", "live"]);

/**
 * Резолв одного трека в прямую ссылку на аудиопоток (без скачивания).
 * Ссылки YouTube на поток живут долго, но кэшировать их часами не стоит —
 * резолвим при воспроизведении и при предзагрузке следующего трека.
 */
export async function resolveStream(webpageUrl: string, timeoutMs = 30_000): Promise<ResolvedStream> {
  const source = normalizeYtdlpSource(webpageUrl);
  if (!isYouTubeUrl(source)) {
    throw new YtdlpError("unknown", "разрешены только ссылки YouTube");
  }
  const result = await extractOnce(source, DEFAULT_CANDIDATE, timeoutMs);
  if (result.kind === "live") throw new YtdlpError("live", "прямые трансляции не поддерживаются");
  if (result.kind === "empty") throw new YtdlpError("unavailable", "yt-dlp не вернул ссылку на поток");
  const stream = result.stream;
  return {
    id: stream.id,
    url: stream.url,
    title: stream.title,
    durationSec: stream.durationSec,
    isLive: false,
  };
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
function isTrackFile(name: string): boolean {
  return /^[a-zA-Z0-9_-]+\.(webm|m4a|mp4|ogg|opus|aac|mp3|wav|flac|bin)$/.test(name);
}

export class TrackCache {
  constructor(
    private readonly dir: string,
    private readonly limitBytes: number,
    private readonly active: () => string | null = () => null,
  ) {}

  /** Путь к файлу трека по id, если он уже в кэше. */
  async get(id: string): Promise<string | null> {
    try {
      const files = await readdir(this.dir);
      const name = files.find((f) => f.startsWith(`${id}.`) && isTrackFile(f));
      if (name === undefined) return null;
      const path = join(this.dir, name);
      if (!(await stat(path)).isFile()) return null;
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
    if (existing !== null) {
      await this.evict(existing);
      return existing;
    }
    const path = await download();
    await this.evict(path);
    return path;
  }

  /** Вытесняет самые старые файлы сверх лимита размера (кроме только что созданного). */
  async evict(keepPath?: string): Promise<void> {
    let entries: string[] = [];
    try {
      entries = (await readdir(this.dir)).filter(isTrackFile);
    } catch {
      return;
    }
    const stats = await Promise.all(
      entries.map(async (name) => {
        const path = join(this.dir, name);
        const st = await stat(path).catch(() => null);
        return st === null || !st.isFile() ? null : { path, size: st.size, mtimeMs: st.mtimeMs };
      }),
    );
    const files = stats.filter((s): s is { path: string; size: number; mtimeMs: number } => s !== null);
    let total = files.reduce((sum, f) => sum + f.size, 0);
    if (total <= this.limitBytes) return;
    const oldest = [...files].sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const file of oldest) {
      if (total <= this.limitBytes) break;
      if (file.path === keepPath || file.path === this.active()) continue;
      try {
        await rm(file.path, { force: true });
        total -= file.size;
      } catch (error) {
        console.warn("[cache] Ошибка вытеснения:", (error as NodeJS.ErrnoException).code);
      }
    }
  }

  /** Статистика кэша: число файлов, занято байт, лимит. */
  async stats(): Promise<{ files: number; bytes: number; maxBytes: number }> {
    let names: string[] = [];
    try {
      names = (await readdir(this.dir)).filter(isTrackFile);
    } catch {
      return { files: 0, bytes: 0, maxBytes: this.limitBytes };
    }
    const sizes = await Promise.all(
      names.map((name) =>
        stat(join(this.dir, name))
          .then((st) => st.size)
          .catch(() => 0),
      ),
    );
    return { files: names.length, bytes: sizes.reduce((sum, size) => sum + size, 0), maxBytes: this.limitBytes };
  }

  /** Удаляет все готовые файлы кэша (кроме keepPath и активных .part). */
  async clear(keepPath?: string | null): Promise<{ removed: number; freedBytes: number }> {
    let names: string[] = [];
    try {
      names = await readdir(this.dir);
    } catch {
      return { removed: 0, freedBytes: 0 };
    }
    const keep = keepPath === undefined || keepPath === null ? null : resolve(keepPath);
    let removed = 0;
    let freedBytes = 0;
    for (const name of names) {
      if (!isTrackFile(name)) continue;
      const path = join(this.dir, name);
      if (keep !== null && resolve(path) === keep) continue;
      const st = await stat(path).catch(() => null);
      if (st === null || !st.isFile() || path === this.active()) continue;
      try {
        await rm(path, { force: true });
        removed++;
        freedBytes += st.size;
      } catch {
        // файл мог исчезнуть параллельно
      }
    }
    return { removed, freedBytes };
  }
}

/**
 * Скачивает трек в локальный кэш и возвращает путь к файлу.
 * Файл затем играет ffmpeg; кэш и предзагрузка очереди дают мгновенный
 * повторный старт и переходы без ожидания сети.
 */
export async function downloadTrack(
  track: TrackInfo,
  cacheDir: string,
  timeoutMs = 180_000,
): Promise<string> {
  const downloaded = await downloadFromPool(track.webpageUrl, cacheDir, timeoutMs);
  return downloaded.path;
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
 * Скачивает трек через пул конфигураций YouTube и возвращает файл + метаданные.
 *
 * Для каждого кандидата: извлечь URL без скачивания (`--dump-single-json`),
 * проверить поток Range-запросом на 1 МБ (при рекламной паузе — опрашивать до
 * available_at), затем скачать файл в кэш. Отклонённые с 403 кандидаты
 * временно отключаются circuit breaker'ом, чтобы не тормозить следующие треки.
 *
 * @param source ссылка на видео, либо «ytsearchN:запрос» (первый не-live результат).
 */
export async function downloadTrackWithMeta(
  source: string,
  cacheDir: string,
  timeoutMs = 180_000,
): Promise<TrackWithMeta> {
  return downloadFromPool(source, cacheDir, timeoutMs);
}

function makeDownloadRelease(): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeDownloads = Math.max(0, activeDownloads - 1);
    const next = downloadWaiters.shift();
    if (next !== undefined) {
      activeDownloads++;
      next(makeDownloadRelease());
    }
  };
}

async function acquireDownloadSlot(timeoutMs: number): Promise<() => void> {
  if (activeDownloads < DOWNLOAD_MAX_CONCURRENT && downloadWaiters.length === 0) {
    activeDownloads++;
    return makeDownloadRelease();
  }
  if (downloadWaiters.length >= DOWNLOAD_MAX_WAITERS) {
    throw new YtdlpError("network", "сервер занят: слишком много одновременных загрузок");
  }
  return new Promise<() => void>((resolve, reject) => {
    const ready = (release: () => void): void => {
      clearTimeout(timer);
      resolve(release);
    };
    const timer = setTimeout(() => {
      const index = downloadWaiters.indexOf(ready);
      if (index >= 0) downloadWaiters.splice(index, 1);
      reject(new YtdlpError("network", "истекло время ожидания загрузки"));
    }, timeoutMs);
    downloadWaiters.push(ready);
  });
}

async function downloadFromPool(source: string, cacheDir: string, timeoutMs: number): Promise<TrackWithMeta> {
  const normalized = normalizeYtdlpSource(source);
  const deadline = Date.now() + timeoutMs;
  const release = await acquireDownloadSlot(timeoutMs);
  try {
    if (Date.now() >= deadline) throw new YtdlpError("network", "таймаут очереди загрузки");
    return await downloadFromPoolInner(normalized, cacheDir, deadline - Date.now());
  } finally {
    release();
  }
}

async function downloadFromPoolInner(source: string, cacheDir: string, timeoutMs: number): Promise<TrackWithMeta> {
  await mkdir(cacheDir, { recursive: true });
  const started = Date.now();
  const deadline = started + timeoutMs;
  let currentSource = source;
  let lastError: YtdlpError | null = null;
  const candidates = orderPlayerCandidates(started);
  if (candidates.length === 0) {
    throw new YtdlpError("unknown", "все конфигурации YouTube отключены в админ-панели");
  }

  for (const candidate of candidates) {
    if (Date.now() >= deadline) {
      lastError = new YtdlpError("network", `не удалось скачать трек за ${timeoutMs} мс`);
      break;
    }
    const candidateStarted = Date.now();
    try {
      const stream = await extractFromSource(
        currentSource,
        candidate,
        Math.min(Math.max(1, deadline - Date.now()), 45_000),
      );
      // Если это был поиск, дальше пробуем тот же найденный ролик, а не ищем заново.
      currentSource = stream.webpageUrl;

      const cached = await new TrackCache(cacheDir, Number.MAX_SAFE_INTEGER).get(stream.id);
      if (cached) return { path: cached, id: stream.id, title: stream.title, durationSec: stream.durationSec };
      const probe = await waitForStream(stream, deadline);
      if (!probe.ok) {
        if (probe.rejected) breaker.recordFailure(candidate.id, Date.now());
        lastError = new YtdlpError("network", `поток ${candidate.id} недоступен: ${probe.reason}`);
        console.warn(
          `[ytdlp] ${candidate.id}: ${probe.reason}${probe.rejected ? " — кандидат временно отключён" : ""}`,
        );
        continue;
      }

      const key = join(cacheDir, stream.id);
      let active = activeFiles.get(key);
      if (!active) {
        active = downloadStream(stream, cacheDir, Math.max(1, deadline - Date.now()))
          .finally(() => activeFiles.delete(key));
        activeFiles.set(key, active);
      }
      const path = await active;
      breaker.recordSuccess(candidate.id);
      console.log(
        `[ytdlp] ${candidate.id}: ${stream.id} (${stream.formatId ?? "?"}) за ${Date.now() - started} мс`,
      );
      return { path, id: stream.id, title: stream.title, durationSec: stream.durationSec };
    } catch (error) {
      const ytdlpError = toYtdlpError(error);
      if (isRejectedError(error)) breaker.recordFailure(candidate.id, Date.now());
      lastError = ytdlpError;
      console.warn(
        `[ytdlp] ${candidate.id}: ошибка за ${Date.now() - candidateStarted} мс — ${ytdlpError.message.slice(-300)}`,
      );
      if (TERMINAL_ERROR_KINDS.has(ytdlpError.kind)) throw ytdlpError;
    }
  }

  throw lastError ?? new YtdlpError("unknown", "не удалось скачать трек");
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
    const parsed = new URL(url);
    if (!["https:", "http:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.port) return false;
    const host = parsed.hostname;
    const id = extractVideoId(url);
    const validVideo = id !== undefined && /^[A-Za-z0-9_-]+$/.test(id) &&
      (host.endsWith("youtu.be") ? /^\/[\w-]+\/?$/.test(parsed.pathname) :
        /^\/(watch|shorts\/[\w-]+|live\/[\w-]+|embed\/[\w-]+)\/?$/.test(parsed.pathname));
    if (!validVideo && !(parsed.pathname === "/playlist" && /^[\w-]+$/.test(parsed.searchParams.get("list") ?? ""))) return false;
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
