import { ServerExtension } from "@honeybbq/teamspeak";
import type { Client } from "@honeybbq/teamspeak/client";
import { removeAvatar, uploadAvatar } from "@honeybbq/teamspeak/file/classic";
import { removeS3Avatar, uploadS3Avatar } from "@honeybbq/teamspeak/file/s3";

/** Лимит размера аватара по умолчанию (i_client_max_avatar_filesize). */
export const AVATAR_MAX_BYTES = 200_000;
const THUMB_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const THUMB_TIMEOUT_MS = 5_000;

export type AvatarTransport = "s3" | "classic";

export interface AvatarApplyResult {
  readonly transport: AvatarTransport;
  readonly md5: string;
  readonly bytes: number;
}

function supportsS3(client: Client): boolean {
  return client.serverCapabilities.extensions.includes(ServerExtension.S3);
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

/** Ставит аватаром бота превью трека YouTube. Возвращает null, если превью не найдено. */
export async function applyTrackAvatar(client: Client, trackId: string): Promise<AvatarApplyResult | null> {
  const data = await fetchThumbnail(trackId);
  if (data === null) return null;
  if (supportsS3(client)) {
    try {
      const md5 = await uploadS3Avatar(client, data);
      return { transport: "s3", md5, bytes: data.byteLength };
    } catch (error) {
      console.warn(
        "[avatar] S3-загрузка не удалась, пробую classic:",
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  const md5 = await uploadAvatar(client, data);
  return { transport: "classic", md5, bytes: data.byteLength };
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
