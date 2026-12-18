import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { spawn } from "node:child_process";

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
  if (s.includes("is live") || s.includes("live event will begin")) {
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

const JSON_ARGS = [...BASE_ARGS, ...RUNTIME_ARGS, "--flat-playlist", "--dump-single-json"];

/** Путь к cookies.txt (обходит блок «Sign in to confirm» на серверных IP). */
const COOKIES_FILE = process.env.YT_DLP_COOKIES || "";

function commonArgs(): string[] {
  return COOKIES_FILE.length > 0 ? [...BASE_ARGS, ...RUNTIME_ARGS, "--cookies", COOKIES_FILE] : [...BASE_ARGS, ...RUNTIME_ARGS];
}

function jsonArgs(): string[] {
  return COOKIES_FILE.length > 0 ? [...JSON_ARGS, "--cookies", COOKIES_FILE] : JSON_ARGS;
}

interface SpawnResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runYtdlp(args: readonly string[], timeoutMs: number, mode: "json" | "raw" = "json", signal?: AbortSignal): Promise<SpawnResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("yt-dlp", [...(mode === "json" ? jsonArgs() : commonArgs()), ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      signal,
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(new YtdlpError("network", `Не удалось запустить yt-dlp: ${String(err)}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new YtdlpError("network", `yt-dlp не ответил за ${timeoutMs} мс`));
        return;
      }
      resolve({ code, stdout, stderr });
    });
  });
}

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
  const { code, stderr } = await runYtdlp(["--no-playlist", "-f", "bestaudio/best", "-o", pattern, track.webpageUrl], timeoutMs, "raw");
  if (code !== 0) throw new YtdlpError(classifyYtdlpError(stderr), stderr.trim());
  const files = await readdir(cacheDir);
  const downloaded = files.find((name) => name.startsWith(`${track.id}.`) && !name.endsWith(".part"));
  if (downloaded === undefined) throw new YtdlpError("unknown", "файл трека не найден после загрузки");
  return join(cacheDir, downloaded);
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
