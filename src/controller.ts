import { Player } from "./audio/player.js";
import { formatDuration } from "./audio/encoder.js";
import type { TrackInfo } from "./audio/ytdlp.js";
import { TrackCache, downloadTrack, fetchRecommendations, downloadTrackWithMeta, type TrackWithMeta } from "./audio/ytdlp.js";
import { Queue } from "./queue/queue.js";
import type { QueuedTrack } from "./queue/queue.js";

export interface ControllerEvents {
  /** Трек реально начал играть (после буферизации). */
  readonly onNowPlaying: (track: TrackInfo, requestedBy: string) => void;
  /** Очередь опустела, последний трек доиграл. */
  readonly onQueueEmpty: () => void;
  /** Трек не удалось проиграть — ошибка уже отформатирована наверху. */
  readonly onTrackFailed: (reason: string) => void;
  /** Радио добавило треки в очередь по рекомендациям. */
  readonly onRadioAdded: (tracks: readonly TrackInfo[]) => void;
}

export interface AddResult {
  readonly cancelled?: boolean;
  readonly started: boolean;
  readonly position: number | null;
}

/** Как поставить трек: обычно (в конец), next — ближайшим в очереди, now — вместо текущего. */
export type PlayMode = "normal" | "next" | "now";

export type SkipAction = "next" | "stopped" | "nothing";

export interface SkipResult {
  /** next — запустили следующий; stopped — очередь пуста, текущий остановлен; nothing — играть нечего. */
  readonly action: SkipAction;
  /** Название запущенного трека (для ответа в чат). */
  readonly nextTitle: string | null;
}

/** Псевдоним запросившего для радио-треков. */
const RADIO_REQUESTER = "радио";

/**
 * Оркестратор: очередь + проигрыватель + предзагрузка.
 *
 * Предзагрузка: пока играет текущий трек, заранее скачиваем следующий
 * (yt-dlp тратит 1–3 с на извлечение), чтобы между песнями не было тишины.
 */
export class MusicController {
  private readonly queue: Queue;
  private readonly player: Player;
  private loading = false;
  private manualPause = false;
  private empty = false;
  private disconnected = false;
  private requests = new AbortController();
  private replacement = new AbortController();

  beginRequest(mode: PlayMode): AbortSignal {
    if (mode !== "now") return this.requests.signal;
    this.replacement.abort();
    this.replacement = new AbortController();
    return AbortSignal.any([this.requests.signal, this.replacement.signal]);
  }

  get availableSlots(): number {
    return this.queue.remaining + Number(this.isIdle);
  }
  /** Источник запроса (ник) для currently playing. */
  private currentRequestedBy: string | null = null;
  /** Файл текущего трека (в кэше; удаляется вытеснением, не сразу). */
  private currentFile: string | null = null;
  /** Метаданные текущего трека (для панели/статуса). */
  private currentTrack: TrackInfo | null = null;
  /** Защита от параллельной загрузки одного трека. */
  private readonly inFlight = new Map<string, Promise<string>>();
  private readonly preparing = new Map<string, Promise<TrackWithMeta>>();

  async prepareSource(source: string, signal: AbortSignal): Promise<TrackWithMeta> {
    signal.throwIfAborted();
    let pending = this.preparing.get(source);
    if (!pending) {
      pending = downloadTrackWithMeta(source, this.cacheDir)
        .then(async (meta) => {
          await this.cache.evict(meta.path);
          return meta;
        })
        .finally(() => this.preparing.delete(source));
      this.preparing.set(source, pending);
    }
    const meta = await pending;
    signal.throwIfAborted();
    return meta;
  }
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
  /** Лимит истории недавних id. */
  private readonly recentIdsLimit: number;
  /** Радио включено (автопополнение очереди рекомендациями). */
  private radioEnabled: boolean;
  /** Сколько радио-треков добавлять за раз. */
  private readonly radioTracks: number;
  /** Недавно игравшие/добавленные id — чтобы радио не зацикливалось. */
  private readonly recentIds: string[] = [];
  /** Идёт запрос рекомендаций (не дублировать параллельные). */
  private radioRequest: Promise<TrackInfo[]> | null = null;
  /** Последний трек, по которому строились рекомендации. */
  private radioAnchorId: string | null = null;
  /** Рекомендации уже добавлены для текущего якоря (не дублировать). */
  private radioGeneration = 0;
  /** Id последнего игравшего (или играющего) трека — якорь рекомендаций. */
  private lastPlayedId: string | null = null;

  constructor(
    private readonly events: ControllerEvents,
    private readonly sendFrame: (frame: Uint8Array) => void,
    queueMax: number,
    initialVolume: number,
    cacheDir: string,
    cacheMaxBytes = 512 * 1024 * 1024,
    options: { radioEnabled?: boolean; radioTracks?: number; radioHistory?: number } = {},
  ) {
    this.queue = new Queue(queueMax);
    this.cacheDir = cacheDir;
    this.cache = new TrackCache(cacheDir, cacheMaxBytes, () => this.currentFile);
    this.radioEnabled = options.radioEnabled ?? true;
    this.radioTracks = options.radioTracks ?? 3;
    this.recentIdsLimit = options.radioHistory ?? 30;
    this.player = new Player(
      {
        sendFrame: (frame) => this.sendFrame(frame),
        onFinished: () => {
          this.loading = false;
          this.currentFile = null;
          this.currentTrack = null;
          this.manualPause = false;
          this.epoch++; // естественный конец закрывает эпоху этого трека
          void this.playNext();
        },
        onFailed: (_stream, reason) => {
          this.loading = false;
          this.currentFile = null;
          this.currentTrack = null;
          this.epoch++;
          this.manualPause = false;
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
      track: this.currentTrack ?? {
        id: "",
        title: stream.title,
        durationSec: stream.durationSec,
        webpageUrl: "",
      },
      requestedBy: this.currentRequestedBy,
      positionLabel: this.player.positionLabel,
    };
  }

  /** Позиция воспроизведения текущего трека, сек (или null). */
  get positionSec(): number | null {
    return this.player.positionSec;
  }

  get state(): string {
    return this.player.currentState;
  }

  /** Проигрыватель свободен (ничего не играет и не готовится к запуску). */
  get isIdle(): boolean {
    return this.player.currentState === "idle" && !this.loading;
  }

  /**
   * Добавляет трек: если ничего не играет — запускает сразу, иначе в очередь.
   *
   * @param cachedPath путь к уже скачанному файлу (downloadTrackWithMeta),
   *        чтобы контроллер не запускал yt-dlp второй раз.
   * @param mode normal — в конец очереди, next — ближайшим в очереди,
   *        now — остановить текущий и сразу запустить этот трек.
   */
  async add(
    track: TrackInfo,
    requestedBy: string,
    requestedByUID?: string,
    cachedPath?: string,
    mode: PlayMode = "normal",
  ): Promise<AddResult> {
    if (this.isIdle || mode === "now") {
      const epoch = ++this.epoch;
      this.player.stop();
      this.manualPause = false;
      this.radioGeneration++;
      this.radioAnchorId = null;
      this.currentFile = null;
      this.currentTrack = null;
      this.currentRequestedBy = requestedBy;
      this.loading = true;
      try {
        await this.startTrack(track, requestedBy, epoch, cachedPath);
      } catch (error) {
        if (epoch !== this.epoch) return { started: false, position: null, cancelled: true };
        this.loading = false;
        this.currentFile = null;
        this.currentTrack = null;
        this.currentRequestedBy = null;
        const next = this.queue.takeNext();
        if (next) void this.startQueued(next, ++this.epoch);
        else this.events.onQueueEmpty();
        throw error;
      }
      if (epoch !== this.epoch) return { started: false, position: null, cancelled: true };
      this.loading = false;
      this.preloadNext(epoch);
      return { started: true, position: null };
    }

    const entry = { track, requestedBy, requestedByUID };
    const position = mode === "next" ? this.queue.addFront(entry) : this.queue.add(entry);
    if (position !== null) this.preloadNext(this.epoch); // новый трек в очереди — качаем вперёд
    return { started: false, position };
  }

  async addBatch(tracks: readonly TrackInfo[], requestedBy: string, requestedByUID: string | undefined, mode: PlayMode) {
    const start = tracks.length > 0 && (this.isIdle || mode === "now");
    const first = start ? tracks[0] : undefined;
    const pending = first ? this.add(first, requestedBy, requestedByUID, undefined, mode) : null;
    const entries = tracks.slice(Number(start), Number(start) + this.queue.remaining)
      .map((track) => ({ track, requestedBy, requestedByUID }));
    const count = this.queue.insertBatch(entries, mode === "next");
    if (!pending) this.preloadNext(this.epoch);
    const result = await pending;
    const added = entries.slice(0, count).map((entry) => entry.track);
    if (first && result?.started) added.unshift(first);
    return { added, skipped: tracks.length - added.length, started: result?.started ?? false,
      cancelled: result?.cancelled ?? false };
  }

  skip(): SkipResult {
    // Не играем ничего (и не готовится) — скипать нечего.
    if (this.player.currentState === "idle" && !this.loading) {
      return { action: "nothing", nextTitle: null };
    }

    this.manualPause = false;
    const next = this.queue.takeNext();
    if (next === null) {
      // Очередь пуста: просто останавливаем (радио не включаем — это ручное действие).
      this.epoch++;
      this.loading = false;
      this.player.stop();
      this.currentFile = null;
      this.currentTrack = null;
      this.currentRequestedBy = null;
      this.radioAnchorId = null;
      this.events.onQueueEmpty();
      return { action: "stopped", nextTitle: null };
    }

    // Отменяем готовящийся старт (preload/add), он больше не актуален.
    this.epoch++;
    this.loading = false;
    const epoch = this.epoch;
    this.player.stop();
    this.currentFile = null;
    this.currentTrack = null;
    // Стартуем следующий трек параллельно: skip() не ждёт скачивание.
    void this.startQueued(next, epoch)
      .catch((error) => {
        console.error("[controller] Ошибка старта после skip:", error);
      })
      .finally(() => this.preloadNext(this.epoch));
    return { action: "next", nextTitle: next.track.title };
  }

  pause(): boolean {
    if (this.manualPause || !this.player.nowPlaying) return false;
    this.manualPause = true;
    this.syncPause();
    return true;
  }

  resume(): boolean {
    if (!this.manualPause) return false;
    this.manualPause = false;
    this.syncPause();
    return true;
  }

  /** Полный стоп: останавливает трек и чистит очередь. Возвращает число треков в очереди до очистки. */
  stopAll(): number {
    this.requests.abort();
    this.requests = new AbortController();
    this.manualPause = false;
    const cleared = this.queue.clear();
    this.epoch++;
    this.loading = false;
    this.player.stop();
    this.currentFile = null;
    this.currentTrack = null;
    this.currentRequestedBy = null;
    this.radioAnchorId = null;
    this.events.onQueueEmpty();
    return cleared;
  }

  get queueVersion(): number {
    return this.queue.revision;
  }

  queueSnapshot(): readonly QueuedTrack[] {
    return this.queue.snapshot();
  }

  removeAt(position: number): QueuedTrack | null {
    const removed = this.queue.removeAt(position);
    if (removed !== null) this.preloadNext(this.epoch);
    return removed;
  }

  /** Переставляет трек в очереди (позиции 1-based). */
  moveInQueue(from: number, to: number): boolean {
    const moved = this.queue.moveAt(from, to);
    if (moved) this.preloadNext(this.epoch);
    return moved;
  }

  /** Статистика LRU-кэша треков. */
  cacheStats(): Promise<{ files: number; bytes: number; maxBytes: number }> {
    return this.cache.stats();
  }

  /** Очищает кэш треков, сохраняя файл текущего трека. */
  clearCache(): Promise<{ removed: number; freedBytes: number }> {
    return this.cache.clear(this.currentFile);
  }

  /** Очищает очередь, не трогая текущий трек. Возвращает число убранных треков. */
  clearQueue(): number {
    const count = this.queue.clear();
    this.preloadNext(this.epoch);
    return count;
  }

  /** Автопауза, когда в канале никого, кроме бота. */
  setChannelEmpty(empty: boolean): void {
    this.empty = empty;
    this.syncPause();
  }

  setDisconnected(value: boolean): void {
    this.disconnected = value;
    this.syncPause();
  }

  private syncPause(): void {
    if (this.manualPause || this.empty || this.disconnected) this.player.pause();
    else this.player.resume();
  }

  /** Радио включено? */
  get isRadioEnabled(): boolean {
    return this.radioEnabled;
  }

  /** Включает/выключает радио. Возвращает новое состояние. */
  setRadioEnabled(enabled: boolean): boolean {
    this.radioEnabled = enabled;
    if (!enabled) {
      this.radioGeneration++;
      this.radioRequest = null;
      this.radioAnchorId = null;
    }
    return this.radioEnabled;
  }

  /**
   * Радио: когда стартует трек и очередь почти пуста — заранее тянем
   * рекомендации и добавляем в очередь. Их скачает обычная предзагрузка,
   * поэтому переход в радио получается таким же быстрым, как скип.
   * Вызывается после успешного старта трека.
   */
  private maybePrefetchRadio(epoch: number): void {
    if (!this.radioEnabled) return;
    // Очередь не пуста больше чем на 1 — рекомендации пока не нужны.
    if (this.queue.snapshot().length > 1) return;
    const anchor = this.lastPlayedId;
    if (anchor === null || anchor === this.radioAnchorId) return;
    this.radioAnchorId = anchor;
    const request = fetchRecommendations(anchor, this.radioTracks);
    this.radioRequest = request;
    void request
      .then((tracks) => {
        if (this.radioRequest !== request) return;
        if (epoch !== this.epoch || !this.radioEnabled) return;
        const fresh = tracks.filter((t) => !this.recentIds.includes(t.id));
        const added: TrackInfo[] = [];
        for (const track of fresh) {
          const position = this.queue.add({ track, requestedBy: RADIO_REQUESTER, radio: true });
          if (position === null) break; // очередь полна
          this.rememberId(track.id);
          added.push(track);
        }
        if (added.length > 0) {
          this.preloadNext(this.epoch);
          this.events.onRadioAdded(added);
        }

      })
      .catch(() => {
        if (this.radioRequest !== request) return;
        this.radioAnchorId = null; // позволить повторить на следующем треке
      });
  }

  /**
   * Радио fallback: очередь опустела, prefetch не успел/не сработал.
   * Синхронно тянем рекомендации и запускаем первый; ~8–9 с тишины.
   */
  private async radioFallback(epoch: number): Promise<void> {
    const anchor = this.lastPlayedId;
    if (!this.radioEnabled || anchor === null) {
      this.currentRequestedBy = null;
      this.events.onQueueEmpty();
      return;
    }
    try {
      const generation = this.radioGeneration;
      const request = this.radioAnchorId === anchor && this.radioRequest
        ? this.radioRequest : fetchRecommendations(anchor, this.radioTracks);
      const tracks = (await request).filter(
        (t) => !this.recentIds.includes(t.id),
      );
      if (epoch !== this.epoch || generation !== this.radioGeneration || !this.radioEnabled) return;
      if (tracks.length === 0) {
        this.currentRequestedBy = null;
        this.events.onQueueEmpty();
        return;
      }
      const added: TrackInfo[] = [];
      for (const track of tracks) {
        const position = this.queue.add({ track, requestedBy: RADIO_REQUESTER, radio: true });
        if (position === null) break;
        this.rememberId(track.id);
        added.push(track);
      }
      if (added.length === 0) {
        this.currentRequestedBy = null;
        this.events.onQueueEmpty();
        return;
      }
      this.events.onRadioAdded(added);
      // Запускаем первый добавленный, остальное — обычный конвейер.
      const next = this.queue.takeNext();
      if (next !== null) await this.startQueued(next, this.epoch);
      this.preloadNext(this.epoch);
    } catch {
      if (epoch !== this.epoch || !this.radioEnabled) return;
      // Рекомендации не получились — честно сообщаем, что очередь пуста.
      this.currentRequestedBy = null;
      this.events.onQueueEmpty();
    }
  }

  /** Запоминает id в историю недавних. */
  private rememberId(id: string): void {
    this.recentIds.push(id);
    while (this.recentIds.length > this.recentIdsLimit) this.recentIds.shift();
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
    this.currentTrack = track;
    this.currentRequestedBy = requestedBy;
    this.lastPlayedId = track.id;
    await this.player.play({
      url: filePath,
      title: track.title,
      durationSec: track.durationSec,
      isLive: false,
    }, this.empty || this.disconnected || this.manualPause);
    if (epoch !== this.epoch) return;
    this.syncPause();
    this.events.onNowPlaying(track, requestedBy);
    // Радио: стартовал трек при почти пустой очереди — заранее готовим рекомендации.
    this.maybePrefetchRadio(epoch);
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

  private async startQueued(queued: QueuedTrack, epoch: number = this.epoch): Promise<void> {
    this.loading = true;
    this.manualPause = false;
    try {
      await this.startTrack(queued.track, queued.requestedBy, epoch);
      if (epoch !== this.epoch) return;
      this.preloadNext(epoch);
    } catch (error) {
      if (epoch !== this.epoch) return; // старт отменён — не сообщаем об ошибке устаревшего трека
      this.currentFile = null;
      this.currentTrack = null;
      // Ошибка загрузки трека: сообщаем и пробуем дальнейший.
      this.events.onTrackFailed(error instanceof Error ? error.message : "не удалось скачать трек");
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
      // Очередь пуста: радио пробует спасти положение рекомендациями.
      await this.radioFallback(this.epoch);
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
