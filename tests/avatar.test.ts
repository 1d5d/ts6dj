import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

import { AVATAR_MAX_BYTES, applyTrackAvatar, clearBotAvatar } from "../src/ts/avatar.js";

const fakeClient = (extensions: string[] = []): Client =>
  ({ serverCapabilities: { extensions } }) as unknown as Client;

const imageResponse = (bytes: Uint8Array, status = 200) =>
  new Response(bytes, { status, headers: { "Content-Type": "image/jpeg" } });

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("аватар из превью трека", () => {
  it("использует S3, если сервер объявляет расширение s3", async () => {
    const fetchMock = vi.fn(async () => imageResponse(new Uint8Array([1, 2, 3])));
    vi.stubGlobal("fetch", fetchMock);
    mocks.uploadS3Avatar.mockResolvedValue("deadbeef");
    const client = fakeClient(["s3"]);

    const result = await applyTrackAvatar(client, "abcdefghijk");
    expect(result).toEqual({ transport: "s3", md5: "deadbeef", bytes: 3 });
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
    expect(classic).toEqual({ transport: "classic", md5: "classic-md5", bytes: 1 });

    mocks.uploadS3Avatar.mockRejectedValueOnce(new Error("s3 недоступен"));
    mocks.uploadAvatar.mockResolvedValue("fallback-md5");
    const fallback = await applyTrackAvatar(fakeClient(["s3"]), "abcdefghij2");
    expect(fallback).toEqual({ transport: "classic", md5: "fallback-md5", bytes: 1 });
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

  it("очищает аватар подходящим транспортом", async () => {
    mocks.removeS3Avatar.mockResolvedValue(undefined);
    expect(await clearBotAvatar(fakeClient(["s3"]))).toBe("s3");
    expect(mocks.removeS3Avatar).toHaveBeenCalledTimes(1);

    mocks.removeAvatar.mockResolvedValue(true);
    expect(await clearBotAvatar(fakeClient([]))).toBe("classic");
    expect(mocks.removeAvatar).toHaveBeenCalledTimes(1);
  });
});
