import type { MusicController, PlayMode } from "../controller.js";
import type { TrackInfo } from "../audio/ytdlp.js";

export interface EnqueueResult {
  readonly added: TrackInfo[];
  readonly skipped: number;
  readonly started: boolean;
  readonly cancelled: boolean;
}

/**
 * Добавляет список треков (плейлист/результаты) в контроллер с учётом режима:
 * next — ближайшими к текущему в исходном порядке, now — первый вместо текущего.
 * Используется чатом и админ-панелью.
 */
export async function enqueueTracks(
  controller: MusicController,
  tracks: readonly TrackInfo[],
  nick: string,
  uid: string | undefined,
  mode: PlayMode,
): Promise<EnqueueResult> {
  return controller.addBatch(tracks, nick, uid, mode);
}
