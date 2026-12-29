import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ServerExtension } from "@honeybbq/teamspeak";
import type { Client } from "@honeybbq/teamspeak/client";
import { removeAvatar, uploadAvatar } from "@honeybbq/teamspeak/file/classic";
import { removeS3Avatar, uploadS3Avatar } from "@honeybbq/teamspeak/file/s3";

/** Лимит размера аватара по умолчанию (i_client_max_avatar_filesize). */
export const AVATAR_MAX_BYTES = 200_000;
const THUMB_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const THUMB_TIMEOUT_MS = 5_000;
const VINYL_TIMEOUT_MS = 5_000;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

/** Режимы наложения vinyl-preview. */
export const VINYL_MODES = ["crop", "contain", "ring", "stretch"] as const;
export type VinylMode = (typeof VINYL_MODES)[number];
export const DEFAULT_VINYL_MODE: VinylMode = "stretch";

export function isVinylMode(value: unknown): value is VinylMode {
  return typeof value === "string" && (VINYL_MODES as readonly string[]).includes(value);
}

export type AvatarTransport = "s3" | "classic";
export type AvatarSource = "thumbnail" | "vinyl";

export interface AvatarOptions {
  /** Адрес сервиса vinyl-preview; если задан, превью рендерится на пластинку. */
  readonly vinylPreviewUrl?: string | undefined;
  /** Режим наложения пластинки (по умолчанию stretch). */
  readonly vinylMode?: VinylMode | undefined;
}

export interface AvatarApplyResult {
  readonly transport: AvatarTransport;
  readonly source: AvatarSource;
  readonly md5: string;
  readonly bytes: number;
  readonly contentType: "image/png" | "image/jpeg";
  readonly data: Uint8Array;
}

/** Последний сгенерированный аватар — для превью в админ-панели. */
export interface AvatarPreview {
  readonly trackId: string;
  readonly source: AvatarSource;
  readonly mode: VinylMode | null;
  readonly contentType: "image/png" | "image/jpeg";
  readonly bytes: number;
  readonly data: Uint8Array;
  readonly version: number;
}

let avatarStateFile: string | null = null;
let vinylMode: VinylMode = DEFAULT_VINYL_MODE;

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

/** Загружает настройки аватарки (режим пластинки) из файла; null — только в памяти. */
export function configureAvatarState(stateFile: string | null): void {
  avatarStateFile = stateFile;
  vinylMode = DEFAULT_VINYL_MODE;
  if (stateFile === null) return;
  try {
    const raw = JSON.parse(readFileSync(stateFile, "utf8")) as { vinylMode?: unknown };
    if (isVinylMode(raw.vinylMode)) vinylMode = raw.vinylMode;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(
        `[avatar] Не удалось прочитать ${stateFile}, использую режим ${DEFAULT_VINYL_MODE}:`,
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
    }, VINYL_TIMEOUT_MS);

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

async function fetchThumbnail(id: string): Promise<Uint8Array | null> {
  if (!THUMB_ID_RE.test(id)) return null;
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
      const data = new Uint8Array(await response.arrayBuffer());
      if (data.byteLength === 0 || data.byteLength > AVATAR_MAX_BYTES) continue;
      return data;
    } catch {
      // Пробуем следующий размер; при неудаче всех — null.
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

/** Отправляет превью в vinyl-preview и возвращает PNG с пластинкой в выбранном режиме. */
async function renderVinyl(
  baseUrl: string,
  thumbnail: Uint8Array,
  mode: VinylMode,
): Promise<Uint8Array | null> {
  const url = `${baseUrl.replace(/\/+$/, "")}/api/vinyl?mode=${encodeURIComponent(mode)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), VINYL_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "image/jpeg" },
      body: thumbnail,
      signal: controller.signal,
    });
    if (!response.ok) {
      console.warn(`[avatar] vinyl-preview ответил ${response.status}, использую обычное превью`);
      return null;
    }
    const contentType = (response.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
    if (contentType !== "image/png") {
      console.warn(`[avatar] vinyl-preview вернул не PNG (${contentType || "без типа"}), использую обычное превью`);
      return null;
    }
    const data = new Uint8Array(await response.arrayBuffer());
    if (!isPng(data)) {
      console.warn("[avatar] vinyl-preview вернул повреждённый PNG, использую обычное превью");
      return null;
    }
    if (data.byteLength <= AVATAR_MAX_BYTES) return data;
    const shrunk = await shrinkPng(data);
    if (shrunk === null) {
      console.warn(
        `[avatar] PNG с пластинкой ${data.byteLength} Б не влез в лимит ${AVATAR_MAX_BYTES} Б, использую обычное превью`,
      );
    }
    return shrunk;
  } catch (error) {
    console.warn(
      "[avatar] vinyl-preview недоступен, использую обычное превью:",
      error instanceof Error ? error.message : String(error),
    );
    return null;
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
  let contentType: "image/png" | "image/jpeg" = "image/jpeg";
  const vinylUrl = options.vinylPreviewUrl;
  if (vinylUrl !== undefined && vinylUrl.length > 0) {
    const mode = options.vinylMode ?? DEFAULT_VINYL_MODE;
    const rendered = await renderVinyl(vinylUrl, thumbnail, mode);
    if (rendered !== null) {
      data = rendered;
      source = "vinyl";
      contentType = "image/png";
    }
  }

  const { transport, md5 } = await uploadAvatarBytes(client, data);
  return { transport, source, md5, bytes: data.byteLength, contentType, data };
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
