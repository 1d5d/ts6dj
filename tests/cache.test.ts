import { beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, utimesSync, writeFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TrackCache } from "../src/audio/ytdlp.js";

describe("TrackCache", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ts6dj-cache-"));
    return () => rmSync(dir, { recursive: true, force: true });
  });

  const makeFile = (name: string, sizeBytes: number, ageMinutesAgo: number): string => {
    const path = join(dir, name);
    writeFileSync(path, Buffer.alloc(sizeBytes));
    const past = new Date(Date.now() - ageMinutesAgo * 60_000);
    utimesSync(path, past, past);
    return path;
  };

  it("get находит файл по id и возвращает null для отсутствующего", async () => {
    const cache = new TrackCache(dir, 1024);
    makeFile("abc.webm", 10, 0);
    expect(await cache.get("abc")).toBe(join(dir, "abc.webm"));
    expect(await cache.get("zzz")).toBeNull();
  });

  it("ensure не качает, если файл уже есть", async () => {
    const cache = new TrackCache(dir, 1024);
    makeFile("abc.webm", 10, 0);
    let downloads = 0;
    const result = await cache.ensure("abc", async () => {
      downloads++;
      return join(dir, "abc.webm");
    });
    expect(result).toBe(join(dir, "abc.webm"));
    expect(downloads).toBe(0);
  });

  it("ensure качает отсутствующий и вызывает вытеснение", async () => {
    const cache = new TrackCache(dir, 1024);
    let downloads = 0;
    const result = await cache.ensure("abc", async () => {
      downloads++;
      return makeFile("abc.webm", 10, 0);
    });
    expect(result).toBe(join(dir, "abc.webm"));
    expect(downloads).toBe(1);
  });

  it("evict вытесняет самые старые файлы сверх лимита", async () => {
    const cache = new TrackCache(dir, 1500);
    const old1 = makeFile("a.webm", 1000, 60); // самый старый
    const old2 = makeFile("b.webm", 1000, 40);
    makeFile("c.webm", 1000, 0); // самый новый — остаётся
    await cache.evict();
    expect(existsSync(old1)).toBe(false);
    expect(existsSync(old2)).toBe(false);
    expect(existsSync(join(dir, "c.webm"))).toBe(true);
  });

  it("evict не трогает файлы, пока суммарный размер в лимите", async () => {
    const cache = new TrackCache(dir, 2000);
    makeFile("a.webm", 1000, 60);
    makeFile("b.webm", 500, 0);
    await cache.evict();
    expect(readdirSync(dir).sort()).toEqual(["a.webm", "b.webm"]);
  });

  it("touch при get обновляет mtime: используемый трек вытесняется последним", async () => {
    const cache = new TrackCache(dir, 1500);
    const a = makeFile("a.webm", 1000, 60); // старый
    const b = makeFile("b.webm", 1000, 10);
    await cache.get("b"); // touch: b становится свежим
    await cache.evict();
    expect(existsSync(a)).toBe(false);
    expect(existsSync(b)).toBe(true);
    void statSync;
  });

  it("stats считает готовые файлы и байты, игнорируя .part", async () => {
    const cache = new TrackCache(dir, 2048);
    makeFile("a.webm", 100, 0);
    makeFile("b.webm", 200, 0);
    makeFile("c.webm.123.part", 999, 0);
    expect(await cache.stats()).toEqual({ files: 2, bytes: 300, maxBytes: 2048 });
  });

  it("clear удаляет готовые файлы, сохраняя keepPath и активные .part", async () => {
    const cache = new TrackCache(dir, 2048);
    const keep = makeFile("keep.webm", 100, 0);
    const other = makeFile("other.webm", 200, 0);
    makeFile("active.webm.1.part", 50, 0);
    const result = await cache.clear(keep);
    expect(result).toEqual({ removed: 1, freedBytes: 200 });
    expect(existsSync(keep)).toBe(true);
    expect(existsSync(other)).toBe(false);
    expect(existsSync(join(dir, "active.webm.1.part"))).toBe(true);
  });
});
