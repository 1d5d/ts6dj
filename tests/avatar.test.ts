import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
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

const jpeg = (tag: number): Uint8Array =>
  new Uint8Array([0xff, 0xd8, 0xff, 0xe0, tag, tag + 1]);

const imageResponse = (
  bytes: Uint8Array,
  status = 200,
  contentType = "image/jpeg",
) => new Response(bytes, { status, headers: { "Content-Type": contentType } });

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

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const tag = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([tag, data])) >>> 0);
  return Buffer.concat([length, tag, data, crc]);
}

/** Валидный заголовок PNG с заданными размерами (для проверки дефолтной аватарки). */
function pngHeader(width: number, height: number): Uint8Array {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk("IHDR", ihdr),
      pngChunk("IEND", Buffer.alloc(0)),
    ]),
  );
}

/** Минимальный JPEG-заголовок с SOF0 (без сжатых данных) для проверки размеров. */
function jpegHeader(width: number, height: number): Uint8Array {
  const app0 = Buffer.alloc(16);
  app0.writeUInt16BE(16, 0);
  const sof = Buffer.alloc(17);
  sof.writeUInt16BE(17, 0);
  sof[2] = 8;
  sof.writeUInt16BE(height, 3);
  sof.writeUInt16BE(width, 5);
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
      app0,
      Buffer.from([0xff, 0xc0]),
      sof,
      Buffer.from([0xff, 0xd9]),
    ]),
  );
}

/** Настоящий PNG 320×320 с шумом: весит больше лимита, после сжатия ffmpeg — меньше. */
function noisyPng(size: number, amp: number, seed: number): Uint8Array {
  let state = seed >>> 0;
  const rnd = (): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
  const stride = size * 4 + 1;
  const raw = Buffer.alloc(stride * size);
  for (let y = 0; y < size; y++) {
    const row = y * stride;
    for (let x = 0; x < size; x++) {
      const offset = row + 1 + x * 4;
      for (let channel = 0; channel < 3; channel++) {
        raw[offset + channel] = 128 + (rnd() % (2 * amp + 1)) - amp;
      }
      raw[offset + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk("IHDR", ihdr),
      pngChunk("IDAT", deflateSync(raw, { level: 6 })),
      pngChunk("IEND", Buffer.alloc(0)),
    ]),
  );
}

describe("аватар из превью трека", () => {
  it("использует S3, если сервер объявляет расширение s3", async () => {
    const thumb = jpeg(1);
    const fetchMock = vi.fn(async () => imageResponse(thumb));
    vi.stubGlobal("fetch", fetchMock);
    mocks.uploadS3Avatar.mockResolvedValue("deadbeef");
    const client = fakeClient(["s3"]);

    const result = await applyTrackAvatar(client, "abcdefghijk");
    expect(result).toEqual({
      transport: "s3",
      source: "thumbnail",
      md5: "deadbeef",
      bytes: thumb.byteLength,
      contentType: "image/jpeg",
      data: thumb,
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://i.ytimg.com/vi/abcdefghijk/mqdefault.jpg",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(mocks.uploadS3Avatar).toHaveBeenCalledWith(client, thumb);
    expect(mocks.uploadAvatar).not.toHaveBeenCalled();
  });

  it("использует classic без S3 и падает на classic при ошибке S3", async () => {
    const thumb = jpeg(2);
    vi.stubGlobal("fetch", vi.fn(async () => imageResponse(thumb)));
    mocks.uploadAvatar.mockResolvedValue("classic-md5");

    const classic = await applyTrackAvatar(fakeClient([]), "abcdefghijk");
    expect(classic).toMatchObject({
      transport: "classic",
      source: "thumbnail",
      md5: "classic-md5",
      bytes: thumb.byteLength,
      contentType: "image/jpeg",
    });

    mocks.uploadS3Avatar.mockRejectedValueOnce(new Error("s3 недоступен"));
    mocks.uploadAvatar.mockResolvedValue("fallback-md5");
    const fallback = await applyTrackAvatar(fakeClient(["s3"]), "abcdefghij2");
    expect(fallback).toMatchObject({
      transport: "classic",
      source: "thumbnail",
      md5: "fallback-md5",
      bytes: thumb.byteLength,
    });
  });

  it("переходит на hqdefault, если mqdefault недоступен, и отклоняет плохой id", async () => {
    const calls: string[] = [];
    const hqThumb = jpeg(7);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, _options?: RequestInit) => {
        const url = String(input);
        calls.push(url);
        if (url.endsWith("/mqdefault.jpg")) return new Response("no", { status: 404 });
        return imageResponse(hqThumb);
      }),
    );
    mocks.uploadAvatar.mockResolvedValue("md5");

    const result = await applyTrackAvatar(fakeClient([]), "abcdefghij3");
    expect(result?.bytes).toBe(hqThumb.byteLength);
    expect(calls).toEqual([
      "https://i.ytimg.com/vi/abcdefghij3/mqdefault.jpg",
      "https://i.ytimg.com/vi/abcdefghij3/hqdefault.jpg",
    ]);

    const before = calls.length;
    expect(await applyTrackAvatar(fakeClient([]), "bad/id")).toBeNull();
    expect(calls).toHaveLength(before);
  });

  it("не принимает слишком большую картинку и битые байты превью", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => imageResponse(new Uint8Array(AVATAR_MAX_BYTES + 1))),
    );
    expect(await applyTrackAvatar(fakeClient([]), "abcdefghij4")).toBeNull();

    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => imageResponse(new Uint8Array([1, 2, 3]))),
    );
    expect(await applyTrackAvatar(fakeClient([]), "abcdefghij4")).toBeNull();
    expect(warn).toHaveBeenCalled();

    expect(mocks.uploadAvatar).not.toHaveBeenCalled();
    expect(mocks.uploadS3Avatar).not.toHaveBeenCalled();
  });

  it("рендерит пластинку через vinyl-preview в режиме stretch", async () => {
    const thumb = jpeg(10);
    const fetchMock = vi.fn(async (input: string | URL | Request, _options?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("https://i.ytimg.com/")) return imageResponse(thumb);
      return imageResponse(pngBytes, 200, "image/png");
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
    expect(result?.vinylError).toBeUndefined();

    const vinylCall = fetchMock.mock.calls.find(([url]) => String(url).includes("/api/vinyl"));
    expect(vinylCall?.[0]).toBe("http://vinyl-preview:8000/api/vinyl?mode=stretch");
    expect(vinylCall?.[1]).toMatchObject({
      method: "POST",
      headers: { "Content-Type": "image/jpeg" },
      body: thumb,
    });
    expect(mocks.uploadAvatar).toHaveBeenCalledWith(expect.anything(), pngBytes);
  });

  it("откатывается на обычное превью при ошибке vinyl-preview и сообщает причину", async () => {
    const thumb = jpeg(4);
    let vinylResponse: () => Response = () => new Response("busy", { status: 503 });
    const fetchMock = vi.fn(async (input: string | URL | Request, _options?: RequestInit) => {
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
      bytes: thumb.byteLength,
      contentType: "image/jpeg",
      vinylError: "vinyl-preview ответил 503",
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
    expect(broken?.vinylError).toContain("повреждённый PNG");
    expect(mocks.uploadAvatar).toHaveBeenLastCalledWith(expect.anything(), thumb);
  });

  it("передаёт в vinyl-preview выбранный режим", async () => {
    const thumb = jpeg(11);
    const fetchMock = vi.fn(async (input: string | URL | Request, _options?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("https://i.ytimg.com/")) return imageResponse(thumb);
      return imageResponse(pngBytes, 200, "image/png");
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
    const customJpeg = join(dir, "custom.jpg");
    const wrongSize = join(dir, "small.png");
    const invalid = join(dir, "invalid.png");
    const customPng = pngHeader(320, 320);
    const customJpegBytes = jpegHeader(320, 320);
    writeFileSync(custom, customPng);
    writeFileSync(customJpeg, customJpegBytes);
    writeFileSync(wrongSize, pngHeader(256, 256));
    writeFileSync(invalid, "not an image");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      configureDefaultAvatar(custom);
      mocks.uploadAvatar.mockResolvedValue("custom-md5");
      const customResult = await applyDefaultAvatar(fakeClient([]));
      expect(customResult).toMatchObject({
        source: "default",
        transport: "classic",
        md5: "custom-md5",
        bytes: customPng.byteLength,
        contentType: "image/png",
      });
      expect(customResult?.data).toEqual(customPng);

      configureDefaultAvatar(customJpeg);
      mocks.uploadAvatar.mockResolvedValue("custom-jpeg-md5");
      const jpegResult = await applyDefaultAvatar(fakeClient([]));
      expect(jpegResult).toMatchObject({
        source: "default",
        md5: "custom-jpeg-md5",
        bytes: customJpegBytes.byteLength,
        contentType: "image/jpeg",
      });

      configureDefaultAvatar(join(dir, "missing.png"));
      expect(warn).toHaveBeenCalled();
      mocks.uploadAvatar.mockResolvedValue("builtin-md5");
      const builtin = await applyDefaultAvatar(fakeClient([]));
      expect(builtin?.source).toBe("default");
      expect(builtin?.contentType).toBe("image/png");
      expect(builtin?.bytes).toBeGreaterThan(1000);
      expect(builtin?.bytes).toBeLessThanOrEqual(AVATAR_MAX_BYTES);

      configureDefaultAvatar(wrongSize);
      mocks.uploadAvatar.mockResolvedValue("builtin-2-md5");
      const wrongSizeFallback = await applyDefaultAvatar(fakeClient([]));
      expect(wrongSizeFallback?.data).toEqual(builtin?.data);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("320×320"));

      configureDefaultAvatar(invalid);
      mocks.uploadAvatar.mockResolvedValue("builtin-3-md5");
      const invalidFallback = await applyDefaultAvatar(fakeClient([]));
      expect(invalidFallback?.data).toEqual(builtin?.data);
    } finally {
      configureDefaultAvatar(undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("сжимает слишком большой PNG с пластинкой через ffmpeg", async () => {
    const thumb = jpeg(12);
    const large = noisyPng(320, 8, 12345);
    expect(large.byteLength).toBeGreaterThan(AVATAR_MAX_BYTES);
    const fetchMock = vi.fn(async (input: string | URL | Request, _options?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("https://i.ytimg.com/")) return imageResponse(thumb);
      return imageResponse(large, 200, "image/png");
    });
    vi.stubGlobal("fetch", fetchMock);
    mocks.uploadAvatar.mockResolvedValue("shrunk-md5");

    const result = await applyTrackAvatar(fakeClient([]), "abcdefghij9", {
      vinylPreviewUrl: "http://vinyl-preview:8000",
    });
    expect(result).toMatchObject({
      transport: "classic",
      source: "vinyl",
      md5: "shrunk-md5",
      contentType: "image/png",
    });
    expect(result?.bytes).toBeGreaterThan(0);
    expect(result?.bytes).toBeLessThanOrEqual(AVATAR_MAX_BYTES);
    expect(result?.data.byteLength).toBe(result?.bytes);
    expect(Array.from(result?.data.slice(0, 8) ?? [])).toEqual([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]);
    expect(mocks.uploadAvatar).toHaveBeenCalledWith(expect.anything(), result?.data);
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
