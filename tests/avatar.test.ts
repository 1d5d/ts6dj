import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "@honeybbq/teamspeak/client";

const mocks = vi.hoisted(() => ({
  uploadS3Avatar: vi.fn(),
  removeS3Avatar: vi.fn(),
  uploadAvatar: vi.fn(),
  removeAvatar: vi.fn(),
}));

vi.mock("@honeybbq/teamspeak/file/s3", () => ({
  uploadS3Avatar: mocks.uploadS3Avatar,
  removeS3Avatar: mocks.removeS3Avatar,
}));
vi.mock("@honeybbq/teamspeak/file/classic", () => ({
  uploadAvatar: mocks.uploadAvatar,
  removeAvatar: mocks.removeAvatar,
}));

import {
  AVATAR_MAX_BYTES,
  applyDefaultAvatar,
  applyTrackAvatar,
  clearBotAvatar,
  configureAvatarState,
  configureDefaultAvatar,
  getVinylMode,
  isVinylMode,
  setVinylMode,
} from "../src/ts/avatar.js";

const fakeClient = (extensions: string[] = []): Client =>
  ({ serverCapabilities: { extensions } }) as unknown as Client;

const imageResponse = (bytes: Uint8Array, status = 200) =>
  new Response(bytes, { status, headers: { "Content-Type": "image/jpeg" } });

beforeEach(() => {
  vi.clearAllMocks();
  configureDefaultAvatar(undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  configureAvatarState(null);
});

const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

describe("аватар из превью трека", () => {
  it("использует S3, если сервер объявляет расширение s3", async () => {
    const fetchMock = vi.fn(async () => imageResponse(new Uint8Array([1, 2, 3])));
    vi.stubGlobal("fetch", fetchMock);
    mocks.uploadS3Avatar.mockResolvedValue("deadbeef");
    const client = fakeClient(["s3"]);

    const result = await applyTrackAvatar(client, "abcdefghijk");
    expect(result).toEqual({
      transport: "s3",
      source: "thumbnail",
      md5: "deadbeef",
      bytes: 3,
      contentType: "image/jpeg",
      data: new Uint8Array([1, 2, 3]),
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://i.ytimg.com/vi/abcdefghijk/mqdefault.jpg",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(mocks.uploadS3Avatar).toHaveBeenCalledWith(client, new Uint8Array([1, 2, 3]));
    expect(mocks.uploadAvatar).not.toHaveBeenCalled();
  });

  it("использует classic без S3 и падает на classic при ошибке S3", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => imageResponse(new Uint8Array([9]))));
    mocks.uploadAvatar.mockResolvedValue("classic-md5");

    const classic = await applyTrackAvatar(fakeClient([]), "abcdefghijk");
    expect(classic).toMatchObject({
      transport: "classic",
      source: "thumbnail",
      md5: "classic-md5",
      bytes: 1,
      contentType: "image/jpeg",
    });

    mocks.uploadS3Avatar.mockRejectedValueOnce(new Error("s3 недоступен"));
    mocks.uploadAvatar.mockResolvedValue("fallback-md5");
    const fallback = await applyTrackAvatar(fakeClient(["s3"]), "abcdefghij2");
    expect(fallback).toMatchObject({
      transport: "classic",
      source: "thumbnail",
      md5: "fallback-md5",
      bytes: 1,
    });
  });

  it("переходит на hqdefault, если mqdefault недоступен, и отклоняет плохой id", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        calls.push(url);
        if (url.endsWith("/mqdefault.jpg")) return new Response("no", { status: 404 });
        return imageResponse(new Uint8Array([7, 7]));
      }),
    );
    mocks.uploadAvatar.mockResolvedValue("md5");

    const result = await applyTrackAvatar(fakeClient([]), "abcdefghij3");
    expect(result?.bytes).toBe(2);
    expect(calls).toEqual([
      "https://i.ytimg.com/vi/abcdefghij3/mqdefault.jpg",
      "https://i.ytimg.com/vi/abcdefghij3/hqdefault.jpg",
    ]);

    const before = calls.length;
    expect(await applyTrackAvatar(fakeClient([]), "bad/id")).toBeNull();
    expect(calls).toHaveLength(before);
  });

  it("не принимает слишком большую картинку", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => imageResponse(new Uint8Array(AVATAR_MAX_BYTES + 1))),
    );
    expect(await applyTrackAvatar(fakeClient([]), "abcdefghij4")).toBeNull();
    expect(mocks.uploadAvatar).not.toHaveBeenCalled();
    expect(mocks.uploadS3Avatar).not.toHaveBeenCalled();
  });

  it("рендерит пластинку через vinyl-preview в режиме stretch", async () => {
    const thumb = new Uint8Array([10, 20, 30]);
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith("https://i.ytimg.com/")) return imageResponse(thumb);
      return new Response(pngBytes, { status: 200, headers: { "Content-Type": "image/png" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    mocks.uploadAvatar.mockResolvedValue("vinyl-md5");

    const result = await applyTrackAvatar(fakeClient([]), "abcdefghij5", {
      vinylPreviewUrl: "http://vinyl-preview:8000/",
    });
    expect(result).toMatchObject({
      transport: "classic",
      source: "vinyl",
      md5: "vinyl-md5",
      bytes: pngBytes.byteLength,
      contentType: "image/png",
    });
    expect(result?.data).toEqual(pngBytes);

    const vinylCall = fetchMock.mock.calls.find(([url]) => String(url).includes("/api/vinyl"));
    expect(vinylCall?.[0]).toBe("http://vinyl-preview:8000/api/vinyl?mode=stretch");
    expect(vinylCall?.[1]).toMatchObject({
      method: "POST",
      headers: { "Content-Type": "image/jpeg" },
      body: thumb,
    });
    expect(mocks.uploadAvatar).toHaveBeenCalledWith(expect.anything(), pngBytes);
  });

  it("откатывается на обычное превью при ошибке vinyl-preview", async () => {
    const thumb = new Uint8Array([4, 5]);
    let vinylResponse: () => Response = () => new Response("busy", { status: 503 });
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith("https://i.ytimg.com/")) return imageResponse(thumb);
      return vinylResponse();
    });
    vi.stubGlobal("fetch", fetchMock);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    mocks.uploadAvatar.mockResolvedValue("plain-md5");

    const down = await applyTrackAvatar(fakeClient([]), "abcdefghij6", {
      vinylPreviewUrl: "http://vinyl-preview:8000",
    });
    expect(down).toMatchObject({
      transport: "classic",
      source: "thumbnail",
      md5: "plain-md5",
      bytes: 2,
      contentType: "image/jpeg",
    });
    expect(down?.data).toEqual(thumb);
    expect(mocks.uploadAvatar).toHaveBeenLastCalledWith(expect.anything(), thumb);
    expect(warn).toHaveBeenCalled();

    vinylResponse = () =>
      new Response("not a png", { status: 200, headers: { "Content-Type": "image/png" } });
    const broken = await applyTrackAvatar(fakeClient([]), "abcdefghij7", {
      vinylPreviewUrl: "http://vinyl-preview:8000",
    });
    expect(broken?.source).toBe("thumbnail");
    expect(mocks.uploadAvatar).toHaveBeenLastCalledWith(expect.anything(), thumb);
  });

  it("передаёт в vinyl-preview выбранный режим", async () => {
    const thumb = new Uint8Array([11, 22]);
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith("https://i.ytimg.com/")) return imageResponse(thumb);
      return new Response(pngBytes, { status: 200, headers: { "Content-Type": "image/png" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    mocks.uploadAvatar.mockResolvedValue("ring-md5");

    const result = await applyTrackAvatar(fakeClient([]), "abcdefghij8", {
      vinylPreviewUrl: "http://vinyl-preview:8000",
      vinylMode: "ring",
    });
    expect(result?.source).toBe("vinyl");
    const vinylCall = fetchMock.mock.calls.find(([url]) => String(url).includes("/api/vinyl"));
    expect(vinylCall?.[0]).toBe("http://vinyl-preview:8000/api/vinyl?mode=ring");
  });

  it("загружает пользовательскую дефолтную аватарку и откатывается на встроенную", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ts6dj-default-"));
    const custom = join(dir, "custom.png");
    writeFileSync(custom, pngBytes);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      configureDefaultAvatar(custom);
      mocks.uploadAvatar.mockResolvedValue("custom-md5");
      const customResult = await applyDefaultAvatar(fakeClient([]));
      expect(customResult).toMatchObject({
        source: "default",
        transport: "classic",
        md5: "custom-md5",
        bytes: pngBytes.byteLength,
        contentType: "image/png",
      });
      expect(customResult?.data).toEqual(pngBytes);

      configureDefaultAvatar(join(dir, "missing.png"));
      expect(warn).toHaveBeenCalled();
      mocks.uploadAvatar.mockResolvedValue("builtin-md5");
      const builtin = await applyDefaultAvatar(fakeClient([]));
      expect(builtin?.source).toBe("default");
      expect(builtin?.contentType).toBe("image/png");
      expect(builtin?.bytes).toBeGreaterThan(1000);
      expect(builtin?.bytes).toBeLessThanOrEqual(AVATAR_MAX_BYTES);
    } finally {
      configureDefaultAvatar(undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("сохраняет и загружает режим пластинки", () => {
    const dir = mkdtempSync(join(tmpdir(), "ts6dj-avatar-"));
    const file = join(dir, "avatar-state.json");
    try {
      configureAvatarState(file);
      expect(getVinylMode()).toBe("stretch");
      expect(setVinylMode("contain")).toBe("contain");
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ vinylMode: "contain" });

      configureAvatarState(file);
      expect(getVinylMode()).toBe("contain");

      configureAvatarState(null, "ring");
      expect(getVinylMode()).toBe("ring");
      expect(isVinylMode("crop")).toBe(true);
      expect(isVinylMode("bogus")).toBe(false);
    } finally {
      configureAvatarState(null);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("очищает аватар подходящим транспортом", async () => {
    mocks.removeS3Avatar.mockResolvedValue(undefined);
    expect(await clearBotAvatar(fakeClient(["s3"]))).toBe("s3");
    expect(mocks.removeS3Avatar).toHaveBeenCalledTimes(1);

    mocks.removeAvatar.mockResolvedValue(true);
    expect(await clearBotAvatar(fakeClient([]))).toBe("classic");
    expect(mocks.removeAvatar).toHaveBeenCalledTimes(1);
  });
});
