import { Player } from "./audio/player.js";
import { formatDuration } from "./audio/encoder.js";
import type { TrackInfo } from "./audio/ytdlp.js";
import { TrackCache, downloadTrack } from "./audio/ytdlp.js";
import { unlink } from "node:fs/promises";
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
  private loading = false;
  /** Источник запроса (ник) для currently playing. */
  private currentRequestedBy: string | null = null;
  /** Файл текущего трека (в кэше; удаляется вытеснением, не сразу). */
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
  /** LRU-кэш скачанных треков. */
  private readonly cache: TrackCache;
  /** Каталог кэша (для downloadTrack). */
  private readonly cacheDir: string;
  /** Сколько треков очереди качать заранее (кроме текущего). */
  private static readonly PRELOAD_DEPTH = 2;

  constructor(
    private readonly events: ControllerEvents,
    private readonly sendFrame: (frame: Uint8Array) => void,
    queueMax: number,
    initialVolume: number,
    cacheDir: string,
    cacheMaxBytes = 512 * 1024 * 1024,
  ) {
    this.queue = new Queue(queueMax);
    this.cacheDir = cacheDir;
    this.cache = new TrackCache(cacheDir, cacheMaxBytes);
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
   *
   * @param cachedPath путь к уже скачанному файлу (downloadTrackWithMeta),
   *        чтобы контроллер не запускал yt-dlp второй раз.
   */
  async add(track: TrackInfo, requestedBy: string, requestedByUID?: string, cachedPath?: string): Promise<AddResult> {
    if (this.player.currentState === "idle" && !this.loading) {
      this.loading = true;
      this.currentRequestedBy = requestedBy;
      const epoch = this.epoch;
      try {
        await this.startTrack(track, requestedBy, epoch, cachedPath);
      } finally {
        this.loading = false;
      }
      if (epoch === this.epoch) this.preloadNext(epoch);
      return { started: true, position: null };
    }
    const position = this.queue.add({ track, requestedBy, requestedByUID });
    if (position !== null) this.preloadNext(this.epoch); // новый трек в очереди — качаем вперёд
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
    this.currentFile = null;
    // Стартуем следующий трек параллельно: skip() не ждёт скачивание.
    void this.startQueued(next, epoch)
      .catch((error) => {
        console.error("[controller] Ошибка старта после skip:", error);
      })
      .finally(() => this.preloadNext(this.epoch));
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
    this.currentFile = null;
    this.currentRequestedBy = null;
    return cleared;
  }

  queueSnapshot(): readonly QueuedTrack[] {
    return this.queue.snapshot();
  }

  removeAt(position: number): QueuedTrack | null {
    const removed = this.queue.removeAt(position);
    if (removed !== null) this.preloadNext(this.epoch);
    return removed;
  }

  /** Очищает очередь, не трогая текущий трек. Возвращает число убранных треков. */
  clearQueue(): number {
    const count = this.queue.clear();
    this.preloadNext(this.epoch);
    return count;
  }

  /** Автопауза, когда в канале никого, кроме бота. */
  setChannelEmpty(empty: boolean): void {
    if (empty && this.player.currentState === "playing") this.player.pause();
    else if (!empty && this.player.currentState === "paused") this.player.resume();
  }

  /**
   * Качает вперёд до PRELOAD_DEPTH треков очереди (не считая подготовленного),
   * чтобы переход был мгновенным. Файлы остаются в LRU-кэше.
   */
  private preloadNext(epoch: number): void {
    if (epoch !== this.epoch) return;
    const candidates = this.queue
      .snapshot()
      .slice(0, MusicController.PRELOAD_DEPTH);
    for (const queued of candidates) {
      void this.download(queued.track).catch(() => {
        // Ошибка обнаружится при реальном запуске — там и сообщим пользователю.
      });
    }
  }

  private async startTrack(track: TrackInfo, requestedBy: string, epoch: number, file?: string): Promise<void> {
    // file приходит из предзагрузки (кэш); иначе — берём из кэша или качаем.
    const filePath = file ?? (await this.download(track));
    // Пока качали, кто-то мог скипнуть/остановить — этот старт устарел.
    if (epoch !== this.epoch) {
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
      return;
    }
    this.events.onNowPlaying(track, requestedBy);
  }

  /**
   * Скачивает трек в LRU-кэш (или берёт готовый); параллельные вызовы
   * для одного трека дедуплицируются. Файлы не удаляются сразу после
   * воспроизведения — повторный трек стартует мгновенно.
   */
  private download(track: TrackInfo): Promise<string> {
    const existing = this.inFlight.get(track.id);
    if (existing !== undefined) return existing;
    const promise = this.cache
      .ensure(track.id, () => downloadTrack(track, this.cacheDir))
      .finally(() => {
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
      await this.startTrack(queued.track, queued.requestedBy, epoch);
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
