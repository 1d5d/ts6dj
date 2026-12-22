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
    let ended = false;
    const pipeline = new AudioPipeline({
      streamUrl: src,
      volume: 80,
      sendFrame: () => {
        frames++;
      },
      onEnd: () => {
        ended = true;
      },
      onError: () => {},
    });
    await pipeline.start();
    await new Promise((r) => setTimeout(r, 3500));
    pipeline.stop();
    expect(frames).toBeGreaterThan(10);
    expect(ended).toBe(true);
  }, 10_000);
});
