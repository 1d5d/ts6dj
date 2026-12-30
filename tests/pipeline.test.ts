import { describe, expect, it } from "vitest";
import { AudioPipeline } from "../src/audio/pipeline.js";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Интеграционные тесты AudioPipeline на настоящем ffmpeg с синтетическим
 * входом (sine). ffmpeg должен быть установлен (есть в CI-образе и локально).
 */

const makeWavSource = (): string => {
  // Генерируем 3-секундный wav sine через ffmpeg во временный файл.
  const dir = mkdtempSync(join(tmpdir(), "ts6dj-pipe-"));
  const path = join(dir, "sine.wav");
  execFileSync("ffmpeg", [
    "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=3",
    "-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le", path,
  ]);
  return path;
};

describe("AudioPipeline (интеграция с ffmpeg)", () => {
  it("stop() до первого кадра разрешает start() с ошибкой, не оставляя его висеть", async () => {
    const src = makeWavSource();
    const pipeline = new AudioPipeline({
      streamUrl: src,
      volume: 80,
      sendFrame: () => {},
      onEnd: () => {},
      onError: () => {},
    });
    const startPromise = pipeline.start();
    pipeline.stop(); // немедленная остановка — до первого кадра
    await expect(startPromise).rejects.toThrow(/остановлен/);
  }, 10_000);

  it("stop() во время воспроизведения не роняет процесс (unhandledRejection)", async () => {
    const src = makeWavSource();
    const rejections: string[] = [];
    const handler = (reason: unknown): void => {
      rejections.push(String(reason));
    };
    process.on("unhandledRejection", handler);
    try {
      const pipeline = new AudioPipeline({
        streamUrl: src,
        volume: 80,
        sendFrame: () => {},
        onEnd: () => {},
        onError: () => {},
      });
      await pipeline.start(); // кадры пошли
      pipeline.stop(); // рвём stdout посреди чтения
      await new Promise((r) => setTimeout(r, 300)); // даём reader'у упасть, если может
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", handler);
    }
  }, 10_000);

  it("естественный конец: onEnd срабатывает, кадры шли", async () => {
    const src = makeWavSource();
    let frames = 0;
    let framesAtEnd = 0;
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    const pipeline = new AudioPipeline({
      streamUrl: src,
      volume: 80,
      sendFrame: (frame) => { if (frame.length) frames++; },
      onEnd: () => { framesAtEnd = frames; finish(); },
      onError: () => {},
    });
    try {
      await pipeline.start();
      pipeline.pause();
      const pausedFrames = frames;
      await new Promise((resolve) => setTimeout(resolve, 3100));
      expect(frames).toBe(pausedFrames);
      pipeline.resume();
      await finished;
      expect(framesAtEnd).toBe(150);
      expect(frames).toBe(150);
    } finally {
      pipeline.stop();
    }
  }, 12_000);

  it("держит средний темп 20 мс на кадр без накопления задержки", async () => {
    const src = makeWavSource();
    const times: number[] = [];
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    const pipeline = new AudioPipeline({
      streamUrl: src,
      volume: 80,
      sendFrame: (frame) => {
        if (frame.length > 0) times.push(performance.now());
      },
      onEnd: () => finish(),
      onError: () => {},
    });
    try {
      await pipeline.start();
      await finished;
      expect(times.length).toBe(150);
      const avgInterval = (times[times.length - 1]! - times[0]!) / (times.length - 1);
      expect(avgInterval).toBeGreaterThan(19.5);
      expect(avgInterval).toBeLessThan(20.18);
    } finally {
      pipeline.stop();
    }
  }, 12_000);
});
