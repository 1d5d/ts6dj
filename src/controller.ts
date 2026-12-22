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

export type SkipAction = "next" | "stopped" | "nothing";

export interface SkipResult {
  /** next — запустили следующий; stopped — очередь пуста, текущий остановлен; nothing — играть нечего. */
  readonly action: SkipAction;
  /** Название запущенного трека (для ответа в чат). */
  readonly nextTitle: string | null;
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
  /**
   * Эпоха контроллера. Инкремент при каждом прерывании воспроизведения
   * (skip, stop, естественный конец, ошибка). Асинхронные старты треков
   * захватывают эпоху и отбрасываются, если она сменилась — так устаревший
   * старт не убивает актуальный и не появляется «призрачный» трек.
   */
  private epoch = 0;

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
          this.epoch++; // естественный конец закрывает эпоху этого трека
          void this.playNext();
        },
        onFailed: (_stream, reason) => {
          void this.deleteFile(this.currentFile);
          this.currentFile = null;
          this.epoch++;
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
      const epoch = this.epoch;
      try {
        await this.startTrack(track, requestedBy, epoch);
      } finally {
        this.loading = false;
      }
      if (epoch === this.epoch) this.preloadNext(epoch);
      return { started: true, position: null };
    }
    const position = this.queue.add({ track, requestedBy, requestedByUID });
    return { started: false, position };
  }

  skip(): SkipResult {
    // Не играем ничего (и не готовится) — скипать нечего.
    if (this.player.currentState === "idle" && !this.loading) {
      return { action: "nothing", nextTitle: null };
    }

    const next = this.queue.takeNext();
    if (next === null) {
      // Очередь пуста: просто останавливаем.
      this.epoch++;
      this.player.stop();
      void this.deleteFile(this.currentFile);
      this.currentFile = null;
      this.currentRequestedBy = null;
      this.events.onQueueEmpty();
      return { action: "stopped", nextTitle: null };
    }

    // Отменяем готовящийся старт (preload/add), он больше не актуален.
    this.epoch++;
    const epoch = this.epoch;
    this.player.stop();
    void this.deleteFile(this.currentFile);
    this.currentFile = null;
    this.prepared = null;
    // Стартуем следующий трек параллельно: skip() не ждёт скачивание.
    void this.startQueued(next, epoch).catch((error) => {
      console.error("[controller] Ошибка старта после skip:", error);
    });
    return { action: "next", nextTitle: next.track.title };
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
  private preloadNext(epoch: number): void {
    if (this.prepared !== null || epoch !== this.epoch) return;
    const next = this.queue.snapshot()[0];
    if (next === undefined) return;
    void this.download(next.track)
      .then((file) => {
        if (epoch === this.epoch && this.prepared === null && this.queue.snapshot()[0]?.track.id === next.track.id) {
          this.prepared = { queued: next, file };
        } else {
          // Трек уже не следующий — файл не нужен.
          void this.deleteFile(file);
        }
      })
      .catch(() => {
        // Ошибка обнаружится при реальном запуске — там и сообщим пользователю.
      });
  }

  private async startTrack(track: TrackInfo, requestedBy: string, epoch: number, file?: string): Promise<void> {
    const filePath = file ?? (await this.download(track));
    // Пока качали, кто-то мог скипнуть/остановить — этот старт устарел.
    if (epoch !== this.epoch) {
      await this.deleteFile(filePath);
      return;
    }
    this.currentFile = filePath;
    this.currentRequestedBy = requestedBy;
    await this.player.play({
      url: filePath,
      title: track.title,
      durationSec: track.durationSec,
      isLive: false,
    });
    if (epoch !== this.epoch) {
      // Устарел даже после play(): глушим (play() прервал чужой конвейер).
      this.player.stop();
      await this.deleteFile(filePath);
      return;
    }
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

  private async startQueued(queued: QueuedTrack, epoch: number = this.epoch): Promise<void> {
    this.loading = true;
    try {
      const prepared =
        this.prepared !== null && this.prepared.queued.track.id === queued.track.id ? this.prepared : null;
      this.prepared = null;
      await this.startTrack(queued.track, queued.requestedBy, epoch, prepared?.file);
      if (epoch !== this.epoch) return;
      this.preloadNext(epoch);
    } catch {
      if (epoch !== this.epoch) return; // старт отменён — не сообщаем об ошибке устаревшего трека
      // Ошибка загрузки трека: сообщаем и пробуем дальнейший.
      this.events.onTrackFailed(queued.track.title);
      this.loading = false;
      const next = this.queue.takeNext();
      if (next !== null) {
        await this.startQueued(next, epoch);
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
    const epoch = this.epoch;
    await this.startQueued(next, epoch);
    // Не ждём конца: onFinished сам вызовет playNext для следующего.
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
