import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

const KEYS = [
  "TS_HOST",
  "VINYL_PREVIEW_URL",
  "AVATAR_VINYL_ENABLED",
  "AVATAR_VINYL_MODE",
  "AVATAR_NOW_PLAYING",
  "AVATAR_DEFAULT_FILE",
  "ADMIN_BEHIND_PROXY",
  "ADMIN_TRUSTED_PROXIES",
  "ADMIN_PUBLIC_ORIGIN",
  "ADMIN_ALLOW_INSECURE",
  "ADMIN_ALLOW_RESTART",
  "ADMIN_TLS_CERT",
  "ADMIN_TLS_KEY",
  "LOG_MAX_MB",
  "LOG_BACKUPS",
  "YTDLP_MAX_QUEUE",
  "YTDLP_MAX_DOWNLOADS",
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

describe("конфигурация безопасности админ-панели", () => {
  it("использует безопасные значения по умолчанию", () => {
    const config = loadConfig();
    expect(config.adminBehindProxy).toBe(false);
    expect(config.adminTrustedProxies).toEqual([]);
    expect(config.adminPublicOrigin).toBeUndefined();
    expect(config.adminAllowInsecure).toBe(false);
    expect(config.adminAllowRestart).toBe(true);
    expect(config.logMaxBytes).toBe(10 * 1024 * 1024);
    expect(config.logBackups).toBe(5);
  });

  it("читает ADMIN_* и нормализует origin/список прокси", () => {
    process.env["ADMIN_BEHIND_PROXY"] = "1";
    process.env["ADMIN_TRUSTED_PROXIES"] = "172.30.0.0/24, 127.0.0.1";
    process.env["ADMIN_PUBLIC_ORIGIN"] = "https://admin.example.com/some/path";
    process.env["ADMIN_ALLOW_INSECURE"] = "true";
    process.env["ADMIN_ALLOW_RESTART"] = "0";
    process.env["LOG_MAX_MB"] = "20";
    process.env["LOG_BACKUPS"] = "0";
    const config = loadConfig();
    expect(config.adminBehindProxy).toBe(true);
    expect(config.adminTrustedProxies).toEqual(["172.30.0.0/24", "127.0.0.1"]);
    expect(config.adminPublicOrigin).toBe("https://admin.example.com");
    expect(config.adminAllowInsecure).toBe(true);
    expect(config.adminAllowRestart).toBe(false);
    expect(config.logMaxBytes).toBe(20 * 1024 * 1024);
    expect(config.logBackups).toBe(0);
  });

  it("отклоняет некорректный ADMIN_PUBLIC_ORIGIN", () => {
    process.env["ADMIN_PUBLIC_ORIGIN"] = "ftp://admin.example.com";
    expect(() => loadConfig()).toThrow(/ADMIN_PUBLIC_ORIGIN/);
  });
});
