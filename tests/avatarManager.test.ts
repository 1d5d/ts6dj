import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Client } from "@honeybbq/teamspeak/client";
import type { AvatarApplyResult } from "../src/ts/avatar.js";

const mocks = vi.hoisted(() => {
  let mode = "stretch";
  return {
    applyDefaultAvatar: vi.fn(),
    applyTrackAvatar: vi.fn(),
    clearBotAvatar: vi.fn(),
    getVinylMode: vi.fn(() => mode),
    setVinylMode: vi.fn((next: string) => {
      mode = next;
      return next;
    }),
    resetMode: () => {
      mode = "stretch";
    },
  };
});

vi.mock("../src/ts/avatar.js", () => ({
  applyDefaultAvatar: mocks.applyDefaultAvatar,
  applyTrackAvatar: mocks.applyTrackAvatar,
  clearBotAvatar: mocks.clearBotAvatar,
  getVinylMode: mocks.getVinylMode,
  setVinylMode: mocks.setVinylMode,
}));

import { AvatarManager } from "../src/avatarManager.js";

const client = {} as Client;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 1]);

const defaultResult = (): AvatarApplyResult => ({
  transport: "classic",
  source: "default",
  md5: "default-md5",
  bytes: PNG.byteLength,
  contentType: "image/png",
  data: PNG,
});

const trackResult = (
  source: "vinyl" | "thumbnail",
  extra: { vinylError?: string } = {},
): AvatarApplyResult => ({
  transport: "classic",
  source,
  md5: "track-md5",
  bytes: source === "vinyl" ? PNG.byteLength : JPEG.byteLength,
  contentType: source === "vinyl" ? "image/png" : "image/jpeg",
  data: source === "vinyl" ? PNG : JPEG,
  ...extra,
});

function makeManager(overrides: {
  nowPlaying?: boolean;
  vinylPreviewUrl?: string | undefined;
  currentTrackId?: string | null;
} = {}): AvatarManager {
  let currentTrackId = overrides.currentTrackId ?? null;
  return new AvatarManager({
    vinylPreviewUrl:
      "vinylPreviewUrl" in overrides
        ? overrides.vinylPreviewUrl
        : "http://vinyl-preview:8000",
    nowPlaying: overrides.nowPlaying ?? true,
    getClient: () => client,
    getCurrentTrackId: () => currentTrackId,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resetMode();
  mocks.applyDefaultAvatar.mockResolvedValue(defaultResult());
  mocks.clearBotAvatar.mockResolvedValue("classic");
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("AvatarManager", () => {
  it("ставит дефолт в простое и дедуплицирует одинаковые запросы", async () => {
    const manager = makeManager();
    await manager.request(null);
    await manager.request(null);
    expect(mocks.applyDefaultAvatar).toHaveBeenCalledTimes(1);
    expect(mocks.applyTrackAvatar).not.toHaveBeenCalled();
    expect(manager.getPreview()).toMatchObject({
      trackId: null,
      source: "default",
      mode: null,
      version: 1,
    });

    mocks.applyTrackAvatar.mockResolvedValue(trackResult("vinyl"));
    await manager.request("abc");
    await manager.request("abc");
    expect(mocks.applyTrackAvatar).toHaveBeenCalledTimes(1);
    expect(mocks.applyTrackAvatar).toHaveBeenCalledWith(client, "abc", {
      vinylPreviewUrl: "http://vinyl-preview:8000",
      isCurrent: expect.any(Function),
      vinylMode: "stretch",
    });
    expect(manager.getPreview()).toMatchObject({
      trackId: "abc",
      source: "vinyl",
      mode: "stretch",
      version: 2,
    });
  });

  it("при AVATAR_NOW_PLAYING=false не перезагружает дефолт на каждом треке", async () => {
    const manager = makeManager({ nowPlaying: false });
    await manager.request("a");
    await manager.request("b");
    expect(mocks.applyDefaultAvatar).toHaveBeenCalledTimes(1);
    expect(mocks.applyTrackAvatar).not.toHaveBeenCalled();
    expect(manager.getPreview()?.source).toBe("default");
  });

  it("при отсутствии превью ставит дефолт и повторяет попытку для трека", async () => {
    const manager = makeManager();
    mocks.applyTrackAvatar.mockResolvedValue(null);
    await manager.request("x");
    expect(mocks.applyDefaultAvatar).toHaveBeenCalledTimes(1);
    expect(manager.getPreview()?.source).toBe("default");
    expect(manager.getStatus().lastError).toContain("не найдено");

    await manager.request("x");
    expect(mocks.applyTrackAvatar).toHaveBeenCalledTimes(2);
  });

  it("сообщает статус vinyl-preview до первой проверки", () => {
    expect(makeManager({ vinylPreviewUrl: undefined }).getStatus()).toEqual({
      vinylStatus: "disabled",
      lastError: null,
    });
    expect(makeManager().getStatus()).toEqual({ vinylStatus: "unknown", lastError: null });
  });

  it("очищает аватар, если стандартная аватарка недоступна", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const manager = makeManager();
    mocks.applyTrackAvatar.mockResolvedValue(null);
    mocks.applyDefaultAvatar.mockResolvedValue(null);
    await manager.request("x");
    expect(mocks.clearBotAvatar).toHaveBeenCalledTimes(1);
    expect(manager.getPreview()).toBeNull();
    expect(manager.getStatus().lastError).toBe("стандартная аватарка недоступна");
    expect(warn).toHaveBeenCalled();
  });

  it("при ошибке загрузки превью откатывается на дефолт, а при её сбое очищает аватар", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const manager = makeManager();
    mocks.applyTrackAvatar.mockRejectedValueOnce(new Error("upload failed"));
    await manager.request("x");
    expect(mocks.applyDefaultAvatar).toHaveBeenCalledTimes(1);
    expect(manager.getPreview()?.source).toBe("default");
    expect(manager.getStatus().lastError).toBe("upload failed");

    mocks.applyTrackAvatar.mockRejectedValueOnce(new Error("upload failed 2"));
    mocks.applyDefaultAvatar.mockRejectedValueOnce(new Error("default failed"));
    await manager.request("y");
    expect(mocks.clearBotAvatar).toHaveBeenCalledTimes(1);
    expect(manager.getPreview()).toBeNull();
    expect(manager.getStatus().lastError).toBe("default failed");
    expect(warn).toHaveBeenCalled();
  });

  it("отслеживает доступность vinyl-preview и перегенерирует при смене режима", async () => {
    const manager = makeManager({ currentTrackId: "cur" });
    mocks.applyTrackAvatar.mockResolvedValue(trackResult("vinyl"));
    await manager.request("cur");
    expect(manager.getStatus()).toEqual({ vinylStatus: "ok", lastError: null });

    const result = await manager.changeMode("ring");
    expect(mocks.setVinylMode).toHaveBeenCalledWith("ring");
    expect(mocks.applyTrackAvatar).toHaveBeenLastCalledWith(client, "cur", {
      vinylPreviewUrl: "http://vinyl-preview:8000",
      isCurrent: expect.any(Function),
      vinylMode: "ring",
    });
    expect(result).toEqual({
      mode: "ring",
      regenerated: true,
      source: "vinyl",
      warning: null,
    });
    expect(manager.getPreview()).toMatchObject({
      trackId: "cur",
      source: "vinyl",
      mode: "ring",
      version: 2,
    });
  });

  it("возвращает предупреждение при откате vinyl-preview и статус unavailable", async () => {
    const manager = makeManager({ currentTrackId: "cur" });
    mocks.applyTrackAvatar.mockResolvedValue(
      trackResult("thumbnail", { vinylError: "vinyl-preview ответил 503" }),
    );
    await manager.request("cur");
    expect(manager.getStatus()).toEqual({
      vinylStatus: "unavailable",
      lastError: "vinyl-preview ответил 503",
    });

    const result = await manager.changeMode("crop");
    expect(result).toMatchObject({
      mode: "crop",
      regenerated: true,
      source: "thumbnail",
    });
    expect(result.warning).toContain("vinyl-preview ответил 503");
  });

  it("не перегенерирует аватар при смене режима без играющего трека", async () => {
    const manager = makeManager();
    const result = await manager.changeMode("contain");
    expect(mocks.setVinylMode).toHaveBeenCalledWith("contain");
    expect(mocks.applyTrackAvatar).not.toHaveBeenCalled();
    expect(result).toEqual({
      mode: "contain",
      regenerated: false,
      source: null,
      warning: null,
    });
  });

  it("после invalidate применяет аватар заново", async () => {
    const manager = makeManager();
    mocks.applyTrackAvatar.mockResolvedValue(trackResult("vinyl"));
    await manager.request("abc");
    await manager.request("abc");
    expect(mocks.applyTrackAvatar).toHaveBeenCalledTimes(1);
    manager.invalidate();
    await manager.request("abc");
    expect(mocks.applyTrackAvatar).toHaveBeenCalledTimes(2);
  });
});
