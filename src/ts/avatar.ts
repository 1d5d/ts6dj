import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ServerExtension } from "@honeybbq/teamspeak";
import type { Client } from "@honeybbq/teamspeak/client";
import { removeAvatar, uploadAvatar } from "@honeybbq/teamspeak/file/classic";
import { removeS3Avatar, uploadS3Avatar } from "@honeybbq/teamspeak/file/s3";
import {
  DEFAULT_VINYL_MODE,
  VINYL_MODES,
  isVinylMode,
  type VinylMode,
} from "./avatarModes.js";

export { DEFAULT_VINYL_MODE, VINYL_MODES, isVinylMode, type VinylMode };

/** Лимит размера аватара по умолчанию (i_client_max_avatar_filesize). */
export const AVATAR_MAX_BYTES = 200_000;
const THUMB_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const THUMB_TIMEOUT_MS = 5_000;
const VINYL_TIMEOUT_MS = 5_000;
const SHRINK_TIMEOUT_MS = 10_000;
const AVATAR_DIMENSION = 320;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

/** Встроенная дефолтная аватарка (assets/avatar-default.png в корне проекта/образа). */
const BUILTIN_DEFAULT_AVATAR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../assets/avatar-default.png",
);

export type AvatarTransport = "s3" | "classic";
export type AvatarSource = "thumbnail" | "vinyl" | "default";
type AvatarContentType = "image/png" | "image/jpeg";

export interface AvatarOptions {
  /** Адрес сервиса vinyl-preview; если задан, превью рендерится на пластинку. */
  readonly vinylPreviewUrl?: string | undefined;
  /** Режим наложения пластинки (по умолчанию stretch). */
  readonly vinylMode?: VinylMode | undefined;
  readonly isCurrent?: () => boolean;
}

export interface AvatarApplyResult {
  readonly transport: AvatarTransport;
  readonly source: AvatarSource;
  readonly md5: string;
  readonly bytes: number;
  readonly contentType: AvatarContentType;
  readonly data: Uint8Array;
  /** Причина отката с vinyl-preview на обычное превью (если он был). */
  readonly vinylError?: string;
}

/** Последний сгенерированный аватар — для превью в админ-панели. */
export interface AvatarPreview {
  readonly trackId: string | null;
  readonly source: AvatarSource;
  readonly mode: VinylMode | null;
  readonly contentType: AvatarContentType;
  readonly bytes: number;
  readonly data: Uint8Array;
  readonly version: number;
}

let avatarStateFile: string | null = null;
let vinylMode: VinylMode = DEFAULT_VINYL_MODE;
interface DefaultAvatar {
  readonly data: Uint8Array;
  readonly contentType: AvatarContentType;
}
let defaultAvatar: DefaultAvatar | null = null;

function persistAvatarState(): void {
  if (avatarStateFile === null) return;
  const tmp = `${avatarStateFile}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(avatarStateFile), { recursive: true });
    writeFileSync(tmp, `${JSON.stringify({ vinylMode }, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, avatarStateFile);
  } catch (error) {
    rmSync(tmp, { force: true });
    console.warn(
      `[avatar] Не удалось сохранить настройки в ${avatarStateFile}:`,
      (error as Error).message,
    );
  }
}

/**
 * Загружает настройки аватарки (режим пластинки) из файла; null — только в памяти.
 * defaultMode используется, если файл ещё не содержит выбранного в админке режима.
 */
export function configureAvatarState(
  stateFile: string | null,
  defaultMode: VinylMode = DEFAULT_VINYL_MODE,
): void {
  avatarStateFile = stateFile;
  vinylMode = defaultMode;
  if (stateFile === null) return;
  try {
    const raw = JSON.parse(readFileSync(stateFile, "utf8")) as { vinylMode?: unknown };
    if (isVinylMode(raw.vinylMode)) vinylMode = raw.vinylMode;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(
        `[avatar] Не удалось прочитать ${stateFile}, использую режим ${defaultMode}:`,
        (error as Error).message,
      );
    }
  }
}

export function getVinylMode(): VinylMode {
  return vinylMode;
}

/** Меняет режим пластинки и сохраняет его, если задан файл настроек. */
export function setVinylMode(mode: VinylMode): VinylMode {
  vinylMode = mode;
  persistAvatarState();
  return vinylMode;
}

function supportsS3(client: Client): boolean {
  return client.serverCapabilities.extensions.includes(ServerExtension.S3);
}

function isPng(data: Uint8Array): boolean {
  return (
    data.byteLength >= PNG_SIGNATURE.length &&
    PNG_SIGNATURE.every((byte, index) => data[index] === byte)
  );
}

function isJpeg(data: Uint8Array): boolean {
  return data.byteLength >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
}

function imageContentType(data: Uint8Array): AvatarContentType | null {
  if (isPng(data)) return "image/png";
  if (isJpeg(data)) return "image/jpeg";
  return null;
}

/** Размеры PNG/JPEG по заголовкам (без декодирования). */
function imageDimensions(data: Uint8Array): { width: number; height: number } | null {
  if (isPng(data)) {
    if (data.byteLength < 24) return null;
    const isIhdr =
      data[12] === 0x49 &&
      data[13] === 0x48 &&
      data[14] === 0x44 &&
      data[15] === 0x52;
    if (!isIhdr) return null;
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    return { width: view.getUint32(16), height: view.getUint32(20) };
  }
  if (isJpeg(data)) {
    let offset = 2;
    while (offset + 3 < data.byteLength) {
      if (data[offset] !== 0xff) {
        offset++;
        continue;
      }
      while (offset < data.byteLength && data[offset] === 0xff) offset++;
      if (offset >= data.byteLength) return null;
      const marker = data[offset++] ?? 0;
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        continue;
      }
      if (marker === 0xda) return null;
      if (offset + 2 > data.byteLength) return null;
      const length = ((data[offset] ?? 0) << 8) | (data[offset + 1] ?? 0);
      if (length < 2 || offset + length > data.byteLength) return null;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof) {
        if (length < 7) return null;
        const height = ((data[offset + 3] ?? 0) << 8) | (data[offset + 4] ?? 0);
        const width = ((data[offset + 5] ?? 0) << 8) | (data[offset + 6] ?? 0);
        return width > 0 && height > 0 ? { width, height } : null;
      }
      offset += length;
    }
  }
  return null;
}

/**
 * Загружает дефолтную аватарку: пользовательский файл (если задан), иначе
 * встроенный assets/avatar-default.png. Файл должен быть готовым PNG/JPEG
 * 320×320 не больше AVATAR_MAX_BYTES (без авто-ресайза); неподходящий файл
 * пропускается с предупреждением, после чего используется встроенный.
 */
export function configureDefaultAvatar(filePath: string | undefined): void {
  defaultAvatar = null;
  const candidates: string[] = [];
  if (filePath !== undefined && filePath.length > 0) candidates.push(resolve(filePath));
  candidates.push(BUILTIN_DEFAULT_AVATAR);

  for (const candidate of candidates) {
    try {
      const data = new Uint8Array(readFileSync(candidate));
      const contentType = imageContentType(data);
      if (contentType === null) {
        console.warn(
          `[avatar] ${candidate} не PNG/JPEG (нужен готовый файл), пропускаю`,
        );
        continue;
      }
      if (data.byteLength === 0 || data.byteLength > AVATAR_MAX_BYTES) {
        console.warn(
          `[avatar] ${candidate} весит ${data.byteLength} Б (лимит ${AVATAR_MAX_BYTES} Б), пропускаю`,
        );
        continue;
      }
      const size = imageDimensions(data);
      if (size === null || size.width !== AVATAR_DIMENSION || size.height !== AVATAR_DIMENSION) {
        const shown = size === null ? "неизвестно" : `${size.width}×${size.height}`;
        console.warn(
          `[avatar] ${candidate} должен быть ${AVATAR_DIMENSION}×${AVATAR_DIMENSION} (сейчас ${shown}), пропускаю`,
        );
        continue;
      }
      defaultAvatar = { data, contentType };
      return;
    } catch (error) {
      console.warn(
        `[avatar] Не удалось прочитать дефолтную аватарку ${candidate}:`,
        (error as Error).message,
      );
    }
  }
  console.warn("[avatar] Дефолтная аватарка недоступна — при простое аватар будет очищаться");
}

/** Сжимает слишком большой PNG до 256×256 через ffmpeg (альфа-канал сохраняется). */
function shrinkPng(data: Uint8Array): Promise<Uint8Array | null> {
  return new Promise((resolve) => {
    const child = spawn(
      "ffmpeg",
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "image2pipe",
        "-c:v",
        "png",
        "-i",
        "pipe:0",
        "-vf",
        "scale=256:256:flags=lanczos",
        "-frames:v",
        "1",
        "-f",
        "image2pipe",
        "-c:v",
        "png",
        "-compression_level",
        "9",
        "pipe:1",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );

    const chunks: Buffer[] = [];
    let stderr = "";
    let total = 0;
    let finished = false;

    const finish = (result: Uint8Array | null): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(null);
    }, SHRINK_TIMEOUT_MS);

    child.stdout.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > AVATAR_MAX_BYTES * 4) {
        child.kill("SIGKILL");
        finish(null);
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 500) stderr += chunk.toString();
    });
    child.on("error", (error) => {
      console.warn("[avatar] ffmpeg для сжатия PNG недоступен:", error.message);
      finish(null);
    });
    child.on("close", (code) => {
      if (code !== 0) {
        if (!finished && stderr.trim().length > 0) {
          console.warn("[avatar] ffmpeg не смог сжать PNG:", stderr.trim());
        }
        finish(null);
        return;
      }
      const result = new Uint8Array(Buffer.concat(chunks));
      finish(isPng(result) && result.byteLength > 0 && result.byteLength <= AVATAR_MAX_BYTES ? result : null);
    });
    child.stdin.on("error", () => {
      // EPIPE, если ffmpeg завершился раньше; результат придёт через close.
    });
    child.stdin.end(Buffer.from(data));
  });
}

const AVATAR_THUMB_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

async function readResponseLimited(response: Response, maxBytes: number): Promise<Uint8Array | null> {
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
  const chunks: Uint8Array[] = [];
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
      chunks.push(value);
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
  if (total === 0) return null;
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

async function fetchThumbnail(id: string): Promise<Uint8Array | null> {
  if (!THUMB_ID_RE.test(id)) return null;
  for (const file of ["mqdefault.jpg", "hqdefault.jpg"]) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), THUMB_TIMEOUT_MS);
    try {
      const response = await fetch(`https://i.ytimg.com/vi/${id}/${file}`, {
        redirect: "error",
        signal: controller.signal,
      });
      if (!response.ok) {
        await response.body?.cancel();
        continue;
      }
      const contentType = (response.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
      if (!AVATAR_THUMB_TYPES.has(contentType)) {
        await response.body?.cancel();
        continue;
      }
      const data = await readResponseLimited(response, AVATAR_MAX_BYTES);
      if (data === null) continue;
      if (imageContentType(data) === null) {
        console.warn(`[avatar] Превью ${id}/${file} не похоже на JPEG/PNG, пропускаю`);
        continue;
      }
      return data;
    } catch {
      // Пробуем следующий размер; при неудаче всех — null.
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

interface VinylRenderResult {
  readonly data: Uint8Array | null;
  readonly error: string | null;
}

/** Отправляет превью в vinyl-preview и возвращает PNG с пластинкой в выбранном режиме. */
async function renderVinyl(
  baseUrl: string,
  thumbnail: Uint8Array,
  mode: VinylMode,
): Promise<VinylRenderResult> {
  const url = `${baseUrl.replace(/\/+$/, "")}/api/vinyl?mode=${encodeURIComponent(mode)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), VINYL_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": imageContentType(thumbnail) ?? "image/jpeg" },
      body: thumbnail,
      signal: controller.signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      const error = `vinyl-preview ответил ${response.status}`;
      console.warn(`[avatar] ${error}, использую обычное превью`);
      return { data: null, error };
    }
    const contentType = (response.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
    if (contentType !== "image/png") {
      await response.body?.cancel();
      const error = `vinyl-preview вернул не PNG (${contentType || "без типа"})`;
      console.warn(`[avatar] ${error}, использую обычное превью`);
      return { data: null, error };
    }
    const data = await readResponseLimited(response, AVATAR_MAX_BYTES * 4);
    if (data === null) {
      const error = "vinyl-preview вернул слишком большой ответ";
      console.warn(`[avatar] ${error}, использую обычное превью`);
      return { data: null, error };
    }
    if (!isPng(data)) {
      const error = "vinyl-preview вернул повреждённый PNG";
      console.warn(`[avatar] ${error}, использую обычное превью`);
      return { data: null, error };
    }
    if (data.byteLength <= AVATAR_MAX_BYTES) return { data, error: null };
    const shrunk = await shrinkPng(data);
    if (shrunk === null) {
      const error = `PNG с пластинкой ${data.byteLength} Б не влез в лимит ${AVATAR_MAX_BYTES} Б`;
      console.warn(`[avatar] ${error}, использую обычное превью`);
      return { data: null, error };
    }
    return { data: shrunk, error: null };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn("[avatar] vinyl-preview недоступен, использую обычное превью:", message);
    return { data: null, error: `vinyl-preview недоступен: ${message}` };
  } finally {
    clearTimeout(timer);
  }
}

async function uploadAvatarBytes(
  client: Client,
  data: Uint8Array,
): Promise<{ transport: AvatarTransport; md5: string }> {
  if (supportsS3(client)) {
    try {
      const md5 = await uploadS3Avatar(client, data);
      return { transport: "s3", md5 };
    } catch (error) {
      console.warn(
        "[avatar] S3-загрузка не удалась, пробую classic:",
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  const md5 = await uploadAvatar(client, data);
  return { transport: "classic", md5 };
}

/** Ставит аватаром дефолтную картинку (или null, если она не загружена). */
export async function applyDefaultAvatar(client: Client): Promise<AvatarApplyResult | null> {
  if (defaultAvatar === null) return null;
  const { transport, md5 } = await uploadAvatarBytes(client, defaultAvatar.data);
  return {
    transport,
    source: "default",
    md5,
    bytes: defaultAvatar.data.byteLength,
    contentType: defaultAvatar.contentType,
    data: defaultAvatar.data,
  };
}

/** Ставит аватаром бота превью трека YouTube (или пластинку с ним). Возвращает null, если превью не найдено. */
export async function applyTrackAvatar(
  client: Client,
  trackId: string,
  options: AvatarOptions = {},
): Promise<AvatarApplyResult | null> {
  const thumbnail = await fetchThumbnail(trackId);
  if (thumbnail === null) return null;

  let data = thumbnail;
  let source: AvatarSource = "thumbnail";
  let contentType = imageContentType(thumbnail);
  if (!contentType) return null;
  let vinylError: string | undefined;
  const vinylUrl = options.vinylPreviewUrl;
  if (vinylUrl !== undefined && vinylUrl.length > 0) {
    const mode = options.vinylMode ?? DEFAULT_VINYL_MODE;
    const rendered = await renderVinyl(vinylUrl, thumbnail, mode);
    if (rendered.data !== null && imageContentType(rendered.data) === "image/png") {
      data = rendered.data;
      source = "vinyl";
      contentType = "image/png";
    } else if (rendered.error !== null) {
      vinylError = rendered.error;
    }
  }

  if (options.isCurrent && !options.isCurrent()) return null;
  const { transport, md5 } = await uploadAvatarBytes(client, data);
  return {
    transport,
    source,
    md5,
    bytes: data.byteLength,
    contentType,
    data,
    ...(vinylError !== undefined ? { vinylError } : {}),
  };
}

/** Удаляет аватар бота. */
export async function clearBotAvatar(client: Client): Promise<AvatarTransport> {
  if (supportsS3(client)) {
    try {
      await removeS3Avatar(client);
      return "s3";
    } catch (error) {
      console.warn(
        "[avatar] S3-удаление не удалось, пробую classic:",
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  await removeAvatar(client);
  return "classic";
}
