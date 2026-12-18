import { Player } from "./audio/player.js";
import { formatDuration } from "./audio/encoder.js";
import type { ResolvedStream, TrackInfo } from "./audio/ytdlp.js";
import { downloadTrack } from "./audio/ytdlp.js";
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { Queue } from "./queue/queue.js";
import type { QueuedTrack } from "./queue/queue.js";

export interface ControllerEvents {
  /** Трек реально начал играть (после буферизации). */
  readonly onNowPlaying: (track: TrackInfo, requestedBy: string) => void;
  /** Очередь опустела, последний трек доиграл. */
  readonly onQueueEmpty: () => void;
  /** Трек не удалось проиграть — ошибка уже отформатирована наверху. */
  readonly onTrackFailed: (reason: string) => void;
}

export interface AddResult {
  readonly started: boolean;
  readonly position: number | null;
}

/**
 * Оркестратор: очередь + проигрыватель + предзагрузка.
 *
 * Предзагрузка: пока играет текущий трек, заранее резолвим прямой URL
 * следующего (yt-dlp тратит 1–3 с), чтобы между песнями не было тишины.
 */
export class MusicController {
  private readonly queue: Queue;
  private readonly player: Player;
  /** ResolvedStream следующего трека, если успели подготовить. */
  private prepared: { readonly queued: QueuedTrack; readonly file: string } | null = null;
  private loading = false;
  /** Источник запроса (ник) для currently playing. */
  private currentRequestedBy: string | null = null;
  /** Файл текущего трека (удаляется после воспроизведения). */
  private currentFile: string | null = null;
  /** Защита от параллельной загрузки одного трека. */
  private readonly inFlight = new Map<string, Promise<string>>();

  constructor(
    private readonly events: ControllerEvents,
    private readonly sendFrame: (frame: Uint8Array) => void,
    queueMax: number,
    initialVolume: number,
    private readonly cacheDir: string,
  ) {
    this.queue = new Queue(queueMax);
    this.player = new Player(
      {
        sendFrame: (frame) => this.sendFrame(frame),
        onFinished: () => {
          void this.deleteFile(this.currentFile);
          this.currentFile = null;
          void this.playNext();
        },
        onFailed: (_stream, reason) => {
          void this.deleteFile(this.currentFile);
          this.currentFile = null;
          this.events.onTrackFailed(reason);
          void this.playNext();
        },
      },
      initialVolume,
    );
  }

  get volume(): number {
    return this.player.volume;
  }

  setVolume(percent: number): void {
    this.player.setVolume(percent);
  }

  get nowPlayingInfo(): { track: TrackInfo; requestedBy: string; positionLabel: string } | null {
    const stream = this.player.nowPlaying;
    if (stream === null || this.currentRequestedBy === null) return null;
    return {
      track: {
        id: "",
        title: stream.title,
        durationSec: stream.durationSec,
        webpageUrl: "",
      },
      requestedBy: this.currentRequestedBy,
      positionLabel: this.player.positionLabel,
    };
  }

  get state(): string {
    return this.player.currentState;
  }

  /**
   * Добавляет трек: если ничего не играет — запускает сразу, иначе в очередь.
   * Скачивание происходит при старте воспроизведения (или заранее — предзагрузкой).
   */
  async add(track: TrackInfo, requestedBy: string, requestedByUID?: string): Promise<AddResult> {
    if (this.player.currentState === "idle" && !this.loading) {
      this.loading = true;
      this.currentRequestedBy = requestedBy;
      try {
        await this.startTrack(track, requestedBy);
      } finally {
        this.loading = false;
      }
      this.preloadNext();
      return { started: true, position: null };
    }
    const position = this.queue.add({ track, requestedBy, requestedByUID });
    return { started: false, position };
  }

  skip(): { hasNext: boolean } {
    if (this.player.currentState === "idle" && !this.loading) return { hasNext: false };
    const next = this.queue.takeNext();
    if (next === null) {
      // Очередь пуста: просто останавливаем.
      this.player.stop();
      this.currentRequestedBy = null;
      this.events.onQueueEmpty();
      return { hasNext: false };
    }
    void this.startQueued(next);
    return { hasNext: true };
  }

  pause(): boolean {
    return this.player.pause();
  }

  resume(): boolean {
    return this.player.resume();
  }

  /** Полный стоп: останавливает трек и чистит очередь. Возвращает число треков в очереди до очистки. */
  stopAll(): number {
    const cleared = this.queue.clear();
    this.player.stop();
    void this.deleteFile(this.currentFile);
    this.currentFile = null;
    this.prepared = null;
    this.currentRequestedBy = null;
    return cleared;
  }

  queueSnapshot(): readonly QueuedTrack[] {
    return this.queue.snapshot();
  }

  removeAt(position: number): QueuedTrack | null {
    return this.queue.removeAt(position);
  }

  /** Очищает очередь, не трогая текущий трек. Возвращает число убранных треков. */
  clearQueue(): number {
    return this.queue.clear();
  }

  /** Автопауза, когда в канале никого, кроме бота. */
  setChannelEmpty(empty: boolean): void {
    if (empty && this.player.currentState === "playing") this.player.pause();
    else if (!empty && this.player.currentState === "paused") this.player.resume();
  }

  /** Готовит следующий трек заранее (полное скачивание — переход без паузы). */
  private preloadNext(): void {
    if (this.prepared !== null) return;
    const next = this.queue.snapshot()[0];
    if (next === undefined) return;
    void this.download(next.track)
      .then((file) => {
        if (this.prepared === null && this.queue.snapshot()[0]?.track.id === next.track.id) {
          this.prepared = { queued: next, file };
        }
      })
      .catch(() => {
        // Ошибка обнаружится при реальном запуске — там и сообщим пользователю.
      });
  }

  private async startTrack(track: TrackInfo, requestedBy: string, file?: string): Promise<void> {
    const filePath = file ?? (await this.download(track));
    this.currentFile = filePath;
    this.currentRequestedBy = requestedBy;
    await this.player.play({
      url: filePath,
      title: track.title,
      durationSec: track.durationSec,
      isLive: false,
    });
    this.events.onNowPlaying(track, requestedBy);
  }

  /** Скачивает трек в кэш; параллельные вызовы для одного трека дедуплицируются. */
  private download(track: TrackInfo): Promise<string> {
    const existing = this.inFlight.get(track.id);
    if (existing !== undefined) return existing;
    const promise = downloadTrack(track, this.cacheDir).finally(() => {
      this.inFlight.delete(track.id);
    });
    this.inFlight.set(track.id, promise);
    return promise;
  }

  private async deleteFile(filePath: string | null): Promise<void> {
    if (filePath === null) return;
    await unlink(filePath).catch(() => undefined);
  }

  private async startQueued(queued: QueuedTrack): Promise<void> {
    this.player.stop();
    void this.deleteFile(this.currentFile);
    this.currentFile = null;
    this.currentRequestedBy = queued.requestedBy;
    this.loading = true;
    try {
      const prepared =
        this.prepared !== null && this.prepared.queued.track.id === queued.track.id ? this.prepared : null;
      this.prepared = null;
      await this.startTrack(queued.track, queued.requestedBy, prepared?.file);
      this.preloadNext();
    } catch {
      // Ошибка загрузки следующего трека: сообщаем и пробуем дальнейший.
      this.events.onTrackFailed(queued.track.title);
      this.loading = false;
      const next = this.queue.takeNext();
      if (next !== null) {
        await this.startQueued(next);
      } else {
        this.currentRequestedBy = null;
        this.events.onQueueEmpty();
      }
      return;
    }
    this.loading = false;
  }

  /** Играть следующий трек из очереди (после естественного конца). */
  private async playNext(): Promise<void> {
    const next = this.queue.takeNext();
    if (next === null) {
      this.currentRequestedBy = null;
      this.events.onQueueEmpty();
      return;
    }
    await this.startQueued(next);
  }

  /** Строки для !queue. */
  queueLines(): { current: string | null; items: readonly string[] } {
    const current = this.nowPlayingInfo;
    return {
      current: current === null ? null : `${current.track.title} [${current.positionLabel}] (запросил ${current.requestedBy})`,
      items: this.queue.snapshot().map(
        (q, i) => `${i + 1}. ${q.track.title} [${formatDuration(q.track.durationSec)}] (запросил ${q.requestedBy})`,
      ),
    };
  }
}
