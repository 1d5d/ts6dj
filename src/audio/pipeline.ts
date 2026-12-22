import { spawn } from "node:child_process";
import { FRAME_BYTES, FRAME_MS, MusicOpusEncoder, scalePcmVolume } from "./encoder.js";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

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

    const closed = new Promise<"end" | "error">((resolve) => {
      ffmpeg.on("error", (err) => {
        this.fail(new Error(`ffmpeg: ${err.message}`));
        resolve("error");
      });
      ffmpeg.on("close", () => resolve("end"));
    });

    // Читаем stdout и шлём кадры; по завершении ffmpeg сообщаем о конце/ошибке.
    void this.pump(ffmpeg, closed);

    await firstFrameSent;
  }

  private firstFrameResolve: (() => void) | null = null;
  private firstFrameReject: ((error: Error) => void) | null = null;

  private fail(error: Error): void {
    this.firstFrameReject?.(error);
    this.firstFrameResolve = null;
    this.firstFrameReject = null;
    this.options.onError(error);
  }

  /** Читает PCM из ffmpeg и отправляет кадры в реальном времени. */
  private async pump(ffmpeg: NonNullable<typeof this.ffmpeg>, closed: Promise<"end" | "error">): Promise<void> {
    const stdout = ffmpeg.stdout;
    if (stdout === null) {
      this.fail(new Error("ffmpeg без stdout"));
      return;
    }
    let buffer = Buffer.alloc(0);
    let nextDeadline = performance.now();
    let sawData = false;

    const reader = (async () => {
      try {
        for await (const chunk of stdout) {
          if (this.stopped) return;
          buffer = Buffer.concat([buffer, chunk as Buffer]);
          while (buffer.length >= FRAME_BYTES) {
            const frame = buffer.subarray(0, FRAME_BYTES);
            buffer = buffer.subarray(FRAME_BYTES);

            if (!sawData) {
              sawData = true;
              this.firstFrameResolve?.();
              this.firstFrameResolve = null;
              this.firstFrameReject = null;
            }

            scalePcmVolume(frame, this.volumePercent);
            this.options.sendFrame(this.encoder.encode(frame));

            // Темп реального времени: кадр каждые FRAME_MS.
            const now = performance.now();
            nextDeadline += FRAME_MS;
            if (nextDeadline <= now + 1) {
              nextDeadline = now; // отстали — сбрасываем расписание
            } else if (this.stopped) {
              return;
            } else {
              await sleep(nextDeadline - now);
            }
          }
        }
      } catch {
        // stdout.destroy() в stop() рвёт поток (ERR_STREAM_PREMATURE_CLOSE и др.) —
        // это штатное завершение остановки, а не ошибка воспроизведения.
      }
    })();

    const result = await Promise.race([closed, reader.then(() => "end" as const)]);
    this.running = false;
    if (this.stopped) return;
    if (result === "error") return;
    if (!sawData) {
      this.fail(new Error("Поток закончился, не начавшись"));
      return;
    }
    this.options.sendFrame(new Uint8Array(0)); // конец речи
    this.options.onEnd();
  }

  pause(): void {
    this.ffmpeg?.stdout?.pause();
  }

  resume(): void {
    this.ffmpeg?.stdout?.resume();
  }

  /** Останавливает конвейер без уведомлений (end/onError не сработают). */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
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
