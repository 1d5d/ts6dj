import { spawn } from "node:child_process";
import { FRAME_BYTES, FRAME_MS, MusicOpusEncoder, scalePcmVolume } from "./encoder.js";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Максимальное отставание от расписания, которое догоняем обычным темпом.
 * После более длинной задержки (например, сильного CPU-столла) переякориваем
 * расписание, чтобы не отправлять пачку кадров залпом.
 */
const MAX_CATCHUP_MS = 100;

export interface PipelineOptions {
  /** Прямая ссылка на аудиопоток (из yt-dlp). */
  readonly streamUrl: string;
  /** Начальная громкость, %. */
  readonly volume: number;
  /** Куда отдавать закодированные Opus-кадры. */
  readonly sendFrame: (frame: Uint8Array) => void;
  /** Естественное завершение потока (трек кончился). */
  readonly onEnd: () => void;
  /** Ошибка ffmpeg/потока до или во время воспроизведения. */
  readonly onError: (error: Error) => void;
}

/**
 * Аудио-конвейер одного трека:
 *   ffmpeg (URL → PCM s16le 48kHz stereo, loudnorm) → громкость → Opus → sendFrame.
 *
 * Отправка кадров идёт в реальном времени: один кадр раз в 20 мс, темп держится
 * по монотонным часам. Пауза — перестаём читать stdout ffmpeg, конвейер
 * останавливается давлением на канал (backpressure), без разрыва потока.
 */
export class AudioPipeline {
  private ffmpeg: ReturnType<typeof spawn> | null = null;
  private volumePercent: number;
  private readonly encoder = new MusicOpusEncoder();
  private readonly options: PipelineOptions;
  /** true, когда остановлен руками (stop) — чтобы не путать с естественным концом. */
  private stopped = false;
  private running = false;
  private pauseGate: Promise<void> | null = null;
  private releasePause: (() => void) | null = null;
  private nextDeadline = 0;

  constructor(options: PipelineOptions) {
    this.options = options;
    this.volumePercent = options.volume;
  }

  setVolume(volumePercent: number): void {
    this.volumePercent = volumePercent;
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** Запускает ffmpeg и цикл отправки кадров. Разрешается, когда кадры реально пошли. */
  async start(): Promise<void> {
    if (this.running) throw new Error("Конвейер уже запущен");
    this.running = true;
    this.stopped = false;
    this.nextDeadline = 0;

    const firstFrameSent = new Promise<void>((resolve, reject) => {
      this.firstFrameResolve = resolve;
      this.firstFrameReject = reject;
    });

    const args = ["-hide_banner", "-loglevel", "error"];
    // Опции reconnect относятся к HTTP-протоколу; для локальных файлов ffmpeg их отвергает.
    if (/^https?:\/\//.test(this.options.streamUrl)) {
      args.push("-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "5");
    }
    args.push(
      "-i",
      this.options.streamUrl,
      "-map",
      "0:a:0",
      "-af",
      "loudnorm=I=-16:TP=-1.5:LRA=11",
      "-f",
      "s16le",
      "-c:a",
      "pcm_s16le",
      "-ar",
      "48000",
      "-ac",
      "2",
      "pipe:1",
    );
    const ffmpeg = spawn("ffmpeg", args, { stdio: ["ignore", "pipe", "pipe"] });
    this.ffmpeg = ffmpeg;

    ffmpeg.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString().trim();
      if (text.length > 0) console.error(`[ffmpeg] ${text}`);
    });

    const closed = new Promise<Error | null>((resolve) => {
      ffmpeg.once("error", resolve);
      ffmpeg.once("close", (code, signal) =>
        resolve(code === 0 ? null : new Error(`ffmpeg завершился: ${signal ?? code}`)),
      );
    });

    void this.pump(ffmpeg, closed);
    await firstFrameSent;
  }

  private firstFrameResolve: (() => void) | null = null;
  private firstFrameReject: ((error: Error) => void) | null = null;

  private async pump(ffmpeg: NonNullable<typeof this.ffmpeg>, closed: Promise<Error | null>): Promise<void> {
    try {
      if (!ffmpeg.stdout) throw new Error("ffmpeg без stdout");
      let buffer = Buffer.alloc(0);
      for await (const chunk of ffmpeg.stdout) {
        buffer = Buffer.concat([buffer, chunk as Buffer]);
        while (buffer.length >= FRAME_BYTES) {
          if (!(await this.waitForFrameSlot())) return;
          const frame = buffer.subarray(0, FRAME_BYTES);
          buffer = buffer.subarray(FRAME_BYTES);
          scalePcmVolume(frame, this.volumePercent);
          this.options.sendFrame(this.encoder.encode(frame));
          this.firstFrameResolve?.();
          this.firstFrameResolve = null;
          this.firstFrameReject = null;
          // Держим абсолютное расписание: небольшие задержки таймера
          // компенсируются следующим кадром, а не накапливаются.
          this.nextDeadline += FRAME_MS;
        }
      }
      const error = await closed;
      if (this.stopped) return;
      if (error) throw error;
      if (this.firstFrameResolve) throw new Error("Поток закончился, не начавшись");
      this.options.sendFrame(new Uint8Array(0));
      this.options.onEnd();
    } catch (error) {
      if (this.stopped) return;
      ffmpeg.kill("SIGKILL");
      const reason = error instanceof Error ? error : new Error(String(error));
      if (this.firstFrameReject) this.firstFrameReject(reason);
      else this.options.onError(reason);
    } finally {
      this.running = false;
      this.firstFrameResolve = null;
      this.firstFrameReject = null;
    }
  }

  /** Ждёт слот по абсолютному расписанию и снимает паузу; false — остановлен. */
  private async waitForFrameSlot(): Promise<boolean> {
    while (this.pauseGate) await this.pauseGate;
    if (this.stopped) return false;
    if (this.nextDeadline === 0) this.nextDeadline = performance.now();
    const delay = this.nextDeadline - performance.now();
    if (delay > 0) {
      await sleep(delay);
      while (this.pauseGate) await this.pauseGate;
      if (this.stopped) return false;
    }
    const now = performance.now();
    if (now - this.nextDeadline > MAX_CATCHUP_MS) this.nextDeadline = now;
    return true;
  }

  pause(): void {
    if (!this.pauseGate) {
      this.pauseGate = new Promise<void>((resolve) => { this.releasePause = resolve; });
    }
  }

  resume(): void {
    this.nextDeadline = performance.now();
    this.pauseGate = null;
    this.releasePause?.();
    this.releasePause = null;
  }

  /** Останавливает конвейер без уведомлений (end/onError не сработают). */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.resume();
    this.running = false;
    const ffmpeg = this.ffmpeg;
    this.ffmpeg = null;
    if (ffmpeg) {
      ffmpeg.stdout?.destroy();
      ffmpeg.kill("SIGKILL");
    }
    // Если stop пришёл до первого кадра, start() всё ещё ждёт — не оставляем его висеть.
    this.firstFrameReject?.(new Error("Конвейер остановлен до начала воспроизведения"));
    this.firstFrameResolve = null;
    this.firstFrameReject = null;
  }
}
