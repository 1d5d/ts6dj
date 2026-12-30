import { AudioPipeline } from "./pipeline.js";
import { formatDuration } from "./encoder.js";
import type { ResolvedStream } from "./ytdlp.js";

export type PlayerState = "idle" | "loading" | "playing" | "paused";

export interface PlayerDeps {
  /** Отправка Opus-кадра в TS. */
  readonly sendFrame: (frame: Uint8Array) => void;
  /** Трек естественно закончился. */
  readonly onFinished: (track: ResolvedStream) => void;
  /** Не удалось воспроизвести. */
  readonly onFailed: (track: ResolvedStream, reason: string) => void;
}

/**
 * Проигрыватель одного трека: конечный автомат idle → loading → playing/paused.
 * Об управлении очередью знает только колбэки наверх (см. controller.ts).
 */
export class Player {
  private pipeline: AudioPipeline | null = null;
  private current: ResolvedStream | null = null;
  private state: PlayerState = "idle";
  /** performance.now() отправки первого кадра. */
  private startedAt = 0;
  /** Суммарное время пауз, мс. */
  private pausedForMs = 0;
  private pausedAt: number | null = null;
  private volumePercent: number;
  private generation = 0;

  constructor(
    private readonly deps: PlayerDeps,
    volumePercent: number,
  ) {
    this.volumePercent = volumePercent;
  }

  get currentState(): PlayerState {
    return this.state;
  }

  get nowPlaying(): ResolvedStream | null {
    return this.current;
  }

  setVolume(percent: number): void {
    this.volumePercent = percent;
    this.pipeline?.setVolume(percent);
  }

  get volume(): number {
    return this.volumePercent;
  }

  /** Позиция воспроизведения в секундах. */
  get positionSec(): number | null {
    if (this.state === "idle" || this.state === "loading" || this.current === null) return null;
    if (this.pausedAt !== null) {
      return (this.pausedAt - this.startedAt - this.pausedForMs) / 1000;
    }
    return (performance.now() - this.startedAt - this.pausedForMs) / 1000;
  }

  get positionLabel(): string {
    const total = this.current?.durationSec ?? null;
    return `${formatDuration(this.positionSec)} / ${formatDuration(total)}`;
  }

  /** Загружает и запускает трек. Прошлый трек (если был) останавливается. */
  async play(stream: ResolvedStream, pauseAtStart = false): Promise<void> {
    const generation = ++this.generation;
    this.stopPipeline();

    this.current = stream;
    this.state = "loading";
    this.pausedForMs = 0;
    this.pausedAt = null;
    this.startedAt = 0;

    const pipeline = new AudioPipeline({
      streamUrl: stream.url,
      volume: this.volumePercent,
      sendFrame: (frame) => {
        if (generation !== this.generation) return;
        this.deps.sendFrame(frame);
      },
      onEnd: () => {
        if (generation !== this.generation) return;
        this.state = "idle";
        const finished = this.current;
        this.current = null;
        if (finished) this.deps.onFinished(finished);
      },
      onError: (error) => {
        if (generation !== this.generation) return;
        this.state = "idle";
        const failed = this.current;
        this.current = null;
        this.deps.onFailed(failed ?? stream, error.message);
      },
    });

    this.pipeline = pipeline;
    if (pauseAtStart) pipeline.pause();
    try {
      await pipeline.start();
    } catch (error) {
      if (generation !== this.generation) return;
      this.stopPipeline();
      this.state = "idle";
      this.current = null;
      throw error;
    }
    if (generation !== this.generation) return;
    this.startedAt = performance.now();
    this.state = "playing";
  }

  pause(): boolean {
    if (this.state === "loading" && this.pipeline) { this.pipeline.pause(); return true; }
    if (this.state !== "playing" || this.pipeline === null) return false;
    this.pipeline.pause();
    this.pausedAt = performance.now();
    this.state = "paused";
    return true;
  }

  resume(): boolean {
    if (this.state === "loading" && this.pipeline) { this.pipeline.resume(); return true; }
    if (this.state !== "paused" || this.pipeline === null) return false;
    if (this.pausedAt !== null) {
      this.pausedForMs += performance.now() - this.pausedAt;
      this.pausedAt = null;
    }
    this.pipeline.resume();
    this.state = "playing";
    return true;
  }

  /** Останавливает текущий трек; onFinished/onFailed не сработают. */
  stop(): void {
    this.generation++;
    this.stopPipeline();
    this.current = null;
    this.state = "idle";
    this.pausedAt = null;
    this.pausedForMs = 0;
  }

  private stopPipeline(): void {
    this.pipeline?.stop();
    this.pipeline = null;
  }
}
