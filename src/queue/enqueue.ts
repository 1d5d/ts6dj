import type { MusicController, PlayMode } from "../controller.js";
import type { TrackInfo } from "../audio/ytdlp.js";

export interface EnqueueResult {
  readonly added: TrackInfo[];
  readonly skipped: number;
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
  const added: TrackInfo[] = [];
  if (mode === "next") {
    // Вставляем в начало очереди в исходном порядке: сначала играющий трек
    // (если плеер свободен), остальные — в обратном порядке через addFront.
    if (controller.isIdle && tracks.length > 0) {
      const first = await controller.add(tracks[0]!, nick, uid, undefined, "normal");
      if (first.started || first.position !== null) added.push(tracks[0]!);
      for (let i = tracks.length - 1; i >= 1; i--) {
        const result = await controller.add(tracks[i]!, nick, uid, undefined, "next");
        if (result.started || result.position !== null) added.push(tracks[i]!);
      }
    } else {
      for (let i = tracks.length - 1; i >= 0; i--) {
        const result = await controller.add(tracks[i]!, nick, uid, undefined, "next");
        if (result.started || result.position !== null) added.push(tracks[i]!);
      }
    }
  } else {
    for (let i = 0; i < tracks.length; i++) {
      const trackMode: PlayMode = mode === "now" && i === 0 ? "now" : "normal";
      const result = await controller.add(tracks[i]!, nick, uid, undefined, trackMode);
      if (result.started || result.position !== null) added.push(tracks[i]!);
    }
  }
  return { added, skipped: tracks.length - added.length };
}
