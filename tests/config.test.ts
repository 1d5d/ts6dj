import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

const KEYS = [
  "TS_HOST",
  "VINYL_PREVIEW_URL",
  "AVATAR_VINYL_ENABLED",
  "AVATAR_VINYL_MODE",
  "AVATAR_NOW_PLAYING",
  "AVATAR_DEFAULT_FILE",
] as const;

const saved = new Map<string, string | undefined>();

beforeEach(() => {
  for (const key of KEYS) {
    if (!saved.has(key)) saved.set(key, process.env[key]);
    delete process.env[key];
  }
  process.env["TS_HOST"] = "ts.example.com";
});

afterEach(() => {
  for (const key of KEYS) {
    const value = saved.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("конфигурация аватарки", () => {
  it("использует значения по умолчанию", () => {
    const config = loadConfig();
    expect(config.vinylPreviewUrl).toBeUndefined();
    expect(config.avatarDefaultFile).toBeUndefined();
    expect(config.avatarNowPlaying).toBe(true);
    expect(config.avatarVinylEnabled).toBe(true);
    expect(config.avatarVinylMode).toBe("stretch");
  });

  it("читает AVATAR_* и VINYL_PREVIEW_URL из окружения", () => {
    process.env["VINYL_PREVIEW_URL"] = "http://vinyl-preview:8000";
    process.env["AVATAR_VINYL_ENABLED"] = "false";
    process.env["AVATAR_NOW_PLAYING"] = "0";
    process.env["AVATAR_VINYL_MODE"] = "ring";
    process.env["AVATAR_DEFAULT_FILE"] = "/app/data/my-avatar.png";
    const config = loadConfig();
    expect(config.vinylPreviewUrl).toBe("http://vinyl-preview:8000");
    expect(config.avatarVinylEnabled).toBe(false);
    expect(config.avatarNowPlaying).toBe(false);
    expect(config.avatarVinylMode).toBe("ring");
    expect(config.avatarDefaultFile).toBe("/app/data/my-avatar.png");
  });

  it("пустые значения дают значения по умолчанию", () => {
    process.env["VINYL_PREVIEW_URL"] = "";
    process.env["AVATAR_VINYL_ENABLED"] = "";
    process.env["AVATAR_NOW_PLAYING"] = "";
    process.env["AVATAR_VINYL_MODE"] = "";
    process.env["AVATAR_DEFAULT_FILE"] = "";
    const config = loadConfig();
    expect(config.vinylPreviewUrl).toBeUndefined();
    expect(config.avatarVinylEnabled).toBe(true);
    expect(config.avatarNowPlaying).toBe(true);
    expect(config.avatarVinylMode).toBe("stretch");
    expect(config.avatarDefaultFile).toBeUndefined();
  });

  it("отклоняет неизвестный режим пластинки", () => {
    process.env["AVATAR_VINYL_MODE"] = "bogus";
    expect(() => loadConfig()).toThrow(/AVATAR_VINYL_MODE.*crop, contain, ring, stretch/);
  });
});
