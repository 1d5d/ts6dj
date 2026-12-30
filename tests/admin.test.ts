import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/config.js";
import type { MusicController, PlayMode, SkipResult } from "../src/controller.js";
import type { QueuedTrack } from "../src/queue/queue.js";
import type { TrackInfo } from "../src/audio/ytdlp.js";
import type { AvatarPreview, VinylMode } from "../src/ts/avatar.js";
import type { AvatarModeChangeResult, AvatarRuntimeStatus } from "../src/avatarManager.js";
import { Auth } from "../src/admin/auth.js";
import { LogCapture } from "../src/admin/logcapture.js";
import { startAdminServer, type AdminServer } from "../src/admin/server.js";

const track = (id: string): TrackInfo => ({
  id,
  title: `Трек ${id}`,
  durationSec: 100,
  webpageUrl: `https://youtu.be/${id}`,
});

class FakeController {
  readonly availableSlots = 100;
  beginRequest(): AbortSignal { return new AbortController().signal; }
  state = "playing";
  volume = 80;
  isRadioEnabled = true;
  positionSec: number | null = 42;
  items: QueuedTrack[] = [];
  nowPlayingInfo: { track: TrackInfo; requestedBy: string; positionLabel: string } | null = {
    track: track("cur"),
    requestedBy: "Дима",
    positionLabel: "0:42 / 1:40",
  };

  async add(
    added: TrackInfo,
    requestedBy: string,
    _uid?: string,
    _cachedPath?: string,
    mode: PlayMode = "normal",
  ): Promise<{ started: boolean; position: number | null }> {
    if (mode === "now") {
      this.items = [];
      return { started: true, position: null };
    }
    const entry: QueuedTrack = { track: added, requestedBy };
    if (mode === "next") {
      this.items.unshift(entry);
      return { started: false, position: 1 };
    }
    this.items.push(entry);
    return { started: false, position: this.items.length };
  }

  skip(): SkipResult {
    return { action: "next", nextTitle: "Следующий" };
  }

  pause(): boolean {
    return true;
  }

  resume(): boolean {
    return true;
  }

  stopAll(): number {
    const count = this.items.length;
    this.items = [];
    return count;
  }

  queueSnapshot(): readonly QueuedTrack[] {
    return [...this.items];
  }

  removeAt(position: number): QueuedTrack | null {
    const index = position - 1;
    if (index < 0 || index >= this.items.length) return null;
    return this.items.splice(index, 1)[0] ?? null;
  }

  clearQueue(): number {
    const count = this.items.length;
    this.items = [];
    return count;
  }

  moveInQueue(from: number, to: number): boolean {
    const fromIndex = from - 1;
    const toIndex = to - 1;
    if (fromIndex < 0 || fromIndex >= this.items.length) return false;
    if (toIndex < 0 || toIndex >= this.items.length) return false;
    const [item] = this.items.splice(fromIndex, 1);
    if (item === undefined) return false;
    this.items.splice(toIndex, 0, item);
    return true;
  }

  setVolume(percent: number): void {
    this.volume = percent;
  }

  setRadioEnabled(enabled: boolean): boolean {
    this.isRadioEnabled = enabled;
    return enabled;
  }

  async cacheStats(): Promise<{ files: number; bytes: number; maxBytes: number }> {
    return { files: 2, bytes: 1024, maxBytes: 4096 };
  }

  async clearCache(): Promise<{ removed: number; freedBytes: number }> {
    return { removed: 2, freedBytes: 1024 };
  }
}

function baseConfig(overrides: Partial<Config> = {}): Config {
  return {
    host: "ts.example.com",
    serverPassword: undefined,
    channel: "Музыка",
    channelPassword: undefined,
    privilegeKey: undefined,
    nickname: "ts6dj",
    prefix: "!",
    defaultVolume: 80,
    volumeMax: 150,
    searchResults: 5,
    queueMax: 200,
    playlistMax: 100,
    dataDir: "./data",
    cacheDir: "./data/cache",
    cacheMaxBytes: 512 * 1024 * 1024,
    showStatus: true,
    autoPause: true,
    radioEnabled: true,
    radioTracks: 3,
    radioHistory: 30,
    adminUser: "admin",
    adminPassword: "secret",
    adminEnabled: true,
    adminBind: "127.0.0.1",
    adminPort: 0,
    adminTlsCert: undefined,
    adminTlsKey: undefined,
    adminTrustedProxies: [],
    adminBehindProxy: false,
    adminPublicOrigin: undefined,
    adminAllowInsecure: false,
    adminAllowRestart: true,
    logFile: undefined,
    logMaxBytes: 10 * 1024 * 1024,
    logBackups: 5,
    vinylPreviewUrl: undefined,
    avatarDefaultFile: undefined,
    avatarNowPlaying: true,
    avatarVinylEnabled: true,
    avatarVinylMode: "stretch",
    ...overrides,
  };
}

interface TestContext {
  admin: AdminServer;
  port: number;
  capture: LogCapture;
  controller: MusicController | null;
  restarts: number;
  avatarMode: VinylMode;
  avatarPreview: AvatarPreview | null;
  avatarModeChanges: VinylMode[];
  avatarStatus: AvatarRuntimeStatus;
  avatarModeWarning: string | null;
}

async function startTestServer(overrides: Partial<Config> = {}): Promise<TestContext> {
  const capture = new LogCapture({ maxLines: 100 });
  const config = baseConfig(overrides);
  const vinylEnabled = config.vinylPreviewUrl !== undefined && config.avatarVinylEnabled;
  const ctx = {
    capture,
    controller: new FakeController() as unknown as MusicController | null,
    restarts: 0,
    avatarMode: "stretch" as VinylMode,
    avatarPreview: null as AvatarPreview | null,
    avatarModeChanges: [] as VinylMode[],
    avatarStatus: {
      vinylStatus: vinylEnabled ? "unknown" : "disabled",
      lastError: null,
    } as AvatarRuntimeStatus,
    avatarModeWarning: null as string | null,
  } as TestContext;
  ctx.admin = await startAdminServer({
    config,
    capture,
    getController: () => ctx.controller,
    isTsConnected: () => true,
    onRestart: () => {
      ctx.restarts++;
    },
    getAvatarMode: () => ctx.avatarMode,
    setAvatarMode: async (mode): Promise<AvatarModeChangeResult> => {
      ctx.avatarMode = mode;
      ctx.avatarModeChanges.push(mode);
      if (ctx.avatarPreview !== null) {
        ctx.avatarPreview = {
          ...ctx.avatarPreview,
          mode: ctx.avatarPreview.source === "vinyl" ? mode : ctx.avatarPreview.mode,
          version: ctx.avatarPreview.version + 1,
        };
      }
      return {
        mode,
        regenerated: ctx.avatarPreview !== null,
        source: ctx.avatarPreview?.source ?? null,
        warning: ctx.avatarModeWarning,
      };
    },
    getAvatarPreview: () => ctx.avatarPreview,
    getAvatarStatus: () => ctx.avatarStatus,
  });
  ctx.port = ctx.admin.port;
  return ctx;
}

interface ResponseLike {
  status: number;
  json: any;
  headers: Headers;
}

async function request(
  port: number,
  method: string,
  path: string,
  opts: { body?: unknown; cookie?: string; headers?: Record<string, string> } = {},
): Promise<ResponseLike> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.cookie !== undefined) headers["Cookie"] = opts.cookie;
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, ...(body === undefined ? {} : { body }) });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json, headers: res.headers };
}

function post(
  port: number,
  path: string,
  body: unknown,
  cookie?: string,
  headers: Record<string, string> = {},
): Promise<ResponseLike> {
  return request(port, "POST", path, {
    body,
    ...(cookie !== undefined ? { cookie } : {}),
    headers: { "X-Requested-With": "ts6dj-admin", ...headers },
  });
}

async function login(port: number): Promise<string> {
  const res = await post(port, "/api/login", { user: "admin", password: "secret" });
  expect(res.status).toBe(200);
  const setCookie = res.headers.get("set-cookie") ?? "";
  const cookie = setCookie.split(";")[0] ?? "";
  expect(cookie).toMatch(/^ts6dj_admin=/);
  return cookie;
}

describe("админ-панель: аутентификация", () => {
  let ctx: TestContext;
  beforeEach(async () => {
    ctx = await startTestServer();
  });
  afterEach(async () => {
    await ctx.admin.close();
  });

  it("требует CSRF-заголовок на POST", async () => {
    const res = await request(ctx.port, "POST", "/api/login", {
      body: { user: "admin", password: "secret" },
    });
    expect(res.status).toBe(403);
  });

  it("отклоняет неверный пароль и пускает с верным", async () => {
    const bad = await post(ctx.port, "/api/login", { user: "admin", password: "wrong" });
    expect(bad.status).toBe(401);
    const cookie = await login(ctx.port);
    const unauth = await request(ctx.port, "GET", "/api/state");
    expect(unauth.status).toBe(401);
    const state = await request(ctx.port, "GET", "/api/state", { cookie });
    expect(state.status).toBe(200);
  });

  it("logout инвалидирует сессию", async () => {
    const cookie = await login(ctx.port);
    const logout = await post(ctx.port, "/api/logout", {}, cookie);
    expect(logout.status).toBe(200);
    const state = await request(ctx.port, "GET", "/api/state", { cookie });
    expect(state.status).toBe(401);
  });

  it("отклоняет POST с чужим Origin", async () => {
    const cookie = await login(ctx.port);
    const res = await post(ctx.port, "/api/queue/clear", {}, cookie, { Origin: "http://evil.example" });
    expect(res.status).toBe(403);
    const same = await post(ctx.port, "/api/queue/clear", {}, cookie, { Origin: `http://127.0.0.1:${ctx.port}` });
    expect(same.status).toBe(200);
  });

  it("блокирует после 5 неудачных попыток входа", async () => {
    for (let i = 0; i < 4; i++) {
      const res = await post(ctx.port, "/api/login", { user: "admin", password: "wrong" });
      expect(res.status).toBe(401);
    }
    const fifth = await post(ctx.port, "/api/login", { user: "admin", password: "wrong" });
    expect(fifth.status).toBe(429);
    const correct = await post(ctx.port, "/api/login", { user: "admin", password: "secret" });
    expect(correct.status).toBe(429);
  });

  it("Auth выставляет Secure-cookie при HTTPS и блокирует по IP", () => {
    const auth = new Auth("admin", "secret", true);
    const ok = auth.login("admin", "secret", "1.2.3.4", 1_000);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(auth.cookieHeader(ok.token, ok.maxAgeSec)).toContain("Secure");
      expect(auth.cookieHeader(ok.token, ok.maxAgeSec)).toContain("HttpOnly");
      expect(auth.cookieHeader(ok.token, ok.maxAgeSec)).toContain("SameSite=Strict");
    }
    for (let i = 0; i < 4; i++) auth.login("admin", "bad", "5.6.7.8", 1_000);
    const blocked = auth.login("admin", "bad", "5.6.7.8", 1_000);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.status).toBe(429);
    const otherIp = auth.login("admin", "secret", "9.9.9.9", 1_000);
    expect(otherIp.ok).toBe(true);
  });
});

describe("админ-панель: API", () => {
  let ctx: TestContext;
  let cookie: string;
  beforeEach(async () => {
    ctx = await startTestServer();
    cookie = await login(ctx.port);
  });
  afterEach(async () => {
    await ctx.admin.close();
  });

  it("GET /api/state отдаёт состояние, очередь, кэш и yt-dlp", async () => {
    const fake = ctx.controller as unknown as FakeController;
    await fake.add(track("a"), "Дима");
    const res = await request(ctx.port, "GET", "/api/state", { cookie });
    expect(res.status).toBe(200);
    expect(res.json.connected).toBe(true);
    expect(res.json.state).toBe("playing");
    expect(res.json.volume).toBe(80);
    expect(res.json.volumeMax).toBe(150);
    expect(res.json.nowPlaying.title).toBe("Трек cur");
    expect(res.json.nowPlaying.positionSec).toBe(42);
    expect(res.json.queue).toHaveLength(1);
    expect(res.json.queue[0].position).toBe(1);
    expect(res.json.cache).toEqual({ files: 2, bytes: 1024, maxBytes: 4096 });
    expect(res.json.ytdlp.workers.size).toBeGreaterThanOrEqual(1);
    expect(res.json.ts.channel).toBe("Музыка");
  });

  it("управление плеером: pause/skip/volume/radio и валидация", async () => {
    const pause = await post(ctx.port, "/api/player", { action: "pause" }, cookie);
    expect(pause.status).toBe(200);
    expect(pause.json.changed).toBe(true);
    const skip = await post(ctx.port, "/api/player", { action: "skip" }, cookie);
    expect(skip.json.skip.nextTitle).toBe("Следующий");
    const volume = await post(ctx.port, "/api/player", { volume: 55 }, cookie);
    expect(volume.json.volume).toBe(55);
    const before = await request(ctx.port, "GET", "/api/state", { cookie });
    const invalid = await post(ctx.port, "/api/player", { action: "stop", volume: 500 }, cookie);
    expect(invalid.status).toBe(400);
    const after = await request(ctx.port, "GET", "/api/state", { cookie });
    expect(after.json.nowPlaying).toEqual(before.json.nowPlaying);
    expect(after.json.queue).toEqual(before.json.queue);
    const tooLoud = await post(ctx.port, "/api/player", { volume: 500 }, cookie);
    expect(tooLoud.status).toBe(400);
    const radio = await post(ctx.port, "/api/player", { radio: false }, cookie);
    expect(radio.json.radioEnabled).toBe(false);
    const empty = await post(ctx.port, "/api/player", {}, cookie);
    expect(empty.status).toBe(400);
  });

  it("аватарка: режим, превью и валидация", async () => {
    const initial = await request(ctx.port, "GET", "/api/state", { cookie });
    expect(initial.json.avatar).toEqual({
      mode: "stretch",
      modes: ["crop", "contain", "ring", "stretch"],
      vinylEnabled: false,
      vinylStatus: "disabled",
      lastError: null,
      nowPlayingEnabled: true,
      preview: null,
    });

    const noPreview = await request(ctx.port, "GET", "/api/avatar/preview", { cookie });
    expect(noPreview.status).toBe(404);
    const unauth = await fetch(`http://127.0.0.1:${ctx.port}/api/avatar/preview`);
    expect(unauth.status).toBe(401);

    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 5, 6]);
    ctx.avatarPreview = {
      trackId: "cur",
      source: "vinyl",
      mode: "stretch",
      contentType: "image/png",
      bytes: png.byteLength,
      data: png,
      version: 1,
    };
    const state = await request(ctx.port, "GET", "/api/state", { cookie });
    expect(state.json.avatar.preview).toEqual({
      trackId: "cur",
      source: "vinyl",
      mode: "stretch",
      contentType: "image/png",
      bytes: png.byteLength,
      version: 1,
    });
    const preview = await fetch(`http://127.0.0.1:${ctx.port}/api/avatar/preview`, {
      headers: { Cookie: cookie },
    });
    expect(preview.status).toBe(200);
    expect(preview.headers.get("content-type")).toBe("image/png");
    expect(preview.headers.get("cache-control")).toBe("no-store");
    expect(Array.from(new Uint8Array(await preview.arrayBuffer()))).toEqual(Array.from(png));

    const bad = await post(ctx.port, "/api/avatar/mode", { mode: "bogus" }, cookie);
    expect(bad.status).toBe(400);
    expect(ctx.avatarModeChanges).toEqual([]);

    const disabled = await post(ctx.port, "/api/avatar/mode", { mode: "ring" }, cookie);
    expect(disabled.status).toBe(409);
    expect(disabled.json.error).toContain("vinyl-preview");
    expect(ctx.avatarModeChanges).toEqual([]);
  });

  it("аватарка: смена режима с vinyl-preview, статус и предупреждение", async () => {
    const vinylCtx = await startTestServer({ vinylPreviewUrl: "http://vinyl-preview:8000" });
    try {
      const vinylCookie = await login(vinylCtx.port);
      const initial = await request(vinylCtx.port, "GET", "/api/state", { cookie: vinylCookie });
      expect(initial.json.avatar.vinylEnabled).toBe(true);
      expect(initial.json.avatar.vinylStatus).toBe("unknown");
      expect(initial.json.avatar.lastError).toBeNull();

      const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 5, 6]);
      vinylCtx.avatarPreview = {
        trackId: "cur",
        source: "vinyl",
        mode: "stretch",
        contentType: "image/png",
        bytes: png.byteLength,
        data: png,
        version: 1,
      };
      const changed = await post(vinylCtx.port, "/api/avatar/mode", { mode: "ring" }, vinylCookie);
      expect(changed.status).toBe(200);
      expect(changed.json).toEqual({
        ok: true,
        mode: "ring",
        regenerated: true,
        source: "vinyl",
        warning: null,
      });
      const updated = await request(vinylCtx.port, "GET", "/api/state", { cookie: vinylCookie });
      expect(updated.json.avatar.mode).toBe("ring");
      expect(updated.json.avatar.preview.mode).toBe("ring");
      expect(updated.json.avatar.preview.version).toBe(2);

      vinylCtx.avatarStatus = { vinylStatus: "unavailable", lastError: "vinyl-preview ответил 503" };
      vinylCtx.avatarModeWarning = "vinyl-preview ответил 503; использовано обычное превью трека";
      vinylCtx.avatarPreview = {
        trackId: "cur",
        source: "thumbnail",
        mode: null,
        contentType: "image/jpeg",
        bytes: 4,
        data: new Uint8Array([0xff, 0xd8, 0xff, 1]),
        version: 2,
      };
      const fallback = await post(vinylCtx.port, "/api/avatar/mode", { mode: "crop" }, vinylCookie);
      expect(fallback.status).toBe(200);
      expect(fallback.json).toEqual({
        ok: true,
        mode: "crop",
        regenerated: true,
        source: "thumbnail",
        warning: "vinyl-preview ответил 503; использовано обычное превью трека",
      });
      const after = await request(vinylCtx.port, "GET", "/api/state", { cookie: vinylCookie });
      expect(after.json.avatar.vinylStatus).toBe("unavailable");
      expect(after.json.avatar.lastError).toBe("vinyl-preview ответил 503");
      expect(after.json.avatar.preview.mode).toBeNull();
      expect(after.json.avatar.preview.version).toBe(3);
    } finally {
      await vinylCtx.admin.close();
    }
  });

  it("очередь: добавление, перемещение, удаление, очистка", async () => {
    const add = await post(ctx.port, "/api/queue/add", { track: track("a"), mode: "normal" }, cookie);
    expect(add.status).toBe(200);
    expect(add.json.added).toBe(1);
    await post(ctx.port, "/api/queue/add", { track: track("b") }, cookie);
    await post(ctx.port, "/api/queue/add", { track: track("c") }, cookie);

    const move = await post(ctx.port, "/api/queue/move", { from: 3, to: 1 }, cookie);
    expect(move.status).toBe(200);
    const state = await request(ctx.port, "GET", "/api/state", { cookie });
    expect(state.json.queue.map((q: { title: string }) => q.title)).toEqual(["Трек c", "Трек a", "Трек b"]);

    const remove = await post(ctx.port, "/api/queue/remove", { position: 2 }, cookie);
    expect(remove.status).toBe(200);
    const missing = await post(ctx.port, "/api/queue/remove", { position: 99 }, cookie);
    expect(missing.status).toBe(404);
    const badMove = await post(ctx.port, "/api/queue/move", { from: 1, to: 99 }, cookie);
    expect(badMove.status).toBe(404);

    const clear = await post(ctx.port, "/api/queue/clear", {}, cookie);
    expect(clear.json.removed).toBe(2);

    const badTrack = await post(ctx.port, "/api/queue/add", { track: { id: "x" } }, cookie);
    expect(badTrack.status).toBe(400);
  });

  it("без контроллера отвечает 409", async () => {
    ctx.controller = null;
    const res = await post(ctx.port, "/api/player", { action: "pause" }, cookie);
    expect(res.status).toBe(409);
  });

  it("очистка кэша и перезапуск", async () => {
    const clear = await post(ctx.port, "/api/cache/clear", {}, cookie);
    expect(clear.json).toEqual({ ok: true, removed: 2, freedBytes: 1024 });
    const noPassword = await post(ctx.port, "/api/bot/restart", {}, cookie);
    expect(noPassword.status).toBe(400);
    const wrongPassword = await post(ctx.port, "/api/bot/restart", { password: "wrong" }, cookie);
    expect(wrongPassword.status).toBe(401);
    expect(ctx.restarts).toBe(0);
    const restart = await post(ctx.port, "/api/bot/restart", { password: "secret" }, cookie);
    expect(restart.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(ctx.restarts).toBe(1);
  });

  it("пул конфигураций: список, вкл/выкл, порядок, сброс breaker, валидация", async () => {
    const list = await request(ctx.port, "GET", "/api/players", { cookie });
    expect(list.status).toBe(200);
    expect(list.json.candidates).toHaveLength(6);
    expect(list.json.candidates[0].id).toBe("tv_embedded_adctx");

    const toggle = await post(ctx.port, "/api/players", { action: "toggle", id: "tv_samsung", enabled: false }, cookie);
    expect(toggle.status).toBe(200);
    expect(toggle.json.candidates.find((c: { id: string }) => c.id === "tv_samsung").enabled).toBe(false);

    const order = await post(
      ctx.port,
      "/api/players",
      { action: "order", ids: ["web_music", "tv_samsung"] },
      cookie,
    );
    expect(order.status).toBe(200);
    expect(order.json.candidates.slice(0, 2).map((c: { id: string }) => c.id)).toEqual(["web_music", "tv_samsung"]);

    const reset = await post(ctx.port, "/api/players", { action: "reset" }, cookie);
    expect(reset.status).toBe(200);
    const resetBad = await post(ctx.port, "/api/players", { action: "reset", id: "nope" }, cookie);
    expect(resetBad.status).toBe(404);

    const badToggle = await post(ctx.port, "/api/players", { action: "toggle", id: "nope", enabled: true }, cookie);
    expect(badToggle.status).toBe(404);
    const badTest = await post(ctx.port, "/api/players", { action: "test", id: "nope" }, cookie);
    expect(badTest.status).toBe(404);
    const unknownTask = await request(ctx.port, "GET", "/api/players/test/unknown", { cookie });
    expect(unknownTask.status).toBe(404);
  });

  it("логи: буфер, фильтр since и SSE", async () => {
    ctx.capture.record("info", ["первая строка"]);
    ctx.capture.record("warn", ["вторая строка"]);
    const all = await request(ctx.port, "GET", "/api/logs", { cookie });
    expect(all.status).toBe(200);
    expect(all.json.lines.map((l: { text: string }) => l.text)).toEqual(["первая строка", "вторая строка"]);
    const firstId = all.json.lines[0].id as number;
    const since = await request(ctx.port, "GET", `/api/logs?since=${firstId}`, { cookie });
    expect(since.json.lines.map((l: { text: string }) => l.text)).toEqual(["вторая строка"]);
    expect(since.json.nextId).toBe(all.json.nextId);

    const controller = new AbortController();
    const res = await fetch(`http://127.0.0.1:${ctx.port}/api/logs/stream?since=0`, {
      headers: { Cookie: cookie },
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const deadline = Date.now() + 2000;
    while (!text.includes("вторая строка") && Date.now() < deadline) {
      const chunk = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), 500)),
      ]).catch(() => ({ done: true, value: undefined }) as const);
      if (chunk.done) break;
      if (chunk.value !== undefined) text += decoder.decode(chunk.value, { stream: true });
    }
    controller.abort();
    expect(text).toContain("первая строка");
    expect(text).toContain("вторая строка");
  });

  it("превью: проксирует с i.ytimg.com, проверяет доступ и кэширует", async () => {
    const id = "ThumbTest_1";
    const realFetch = globalThis.fetch;
    let calls = 0;
    vi.stubGlobal("fetch", (...args: Parameters<typeof fetch>) => {
      const input = args[0];
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith("https://i.ytimg.com/")) {
        calls++;
        if (url.endsWith("/mqdefault.jpg")) {
          return Promise.resolve(
            new Response(new Uint8Array([0xff, 0xd8, 0xff, 0x01]), {
              status: 200,
              headers: { "Content-Type": "image/jpeg; charset=binary" },
            }),
          );
        }
        return Promise.resolve(new Response("not found", { status: 404 }));
      }
      return realFetch(...args);
    });
    try {
      const unauth = await fetch(`http://127.0.0.1:${ctx.port}/api/thumb/${id}`);
      expect(unauth.status).toBe(401);

      const bad = await request(ctx.port, "GET", "/api/thumb/bad.id", { cookie });
      expect(bad.status).toBe(400);

      const res = await fetch(`http://127.0.0.1:${ctx.port}/api/thumb/${id}`, {
        headers: { Cookie: cookie },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("image/jpeg");
      expect(res.headers.get("cache-control")).toContain("max-age=86400");
      expect(Array.from(new Uint8Array(await res.arrayBuffer()))).toEqual([0xff, 0xd8, 0xff, 0x01]);

      const second = await fetch(`http://127.0.0.1:${ctx.port}/api/thumb/${id}`, {
        headers: { Cookie: cookie },
      });
      expect(second.status).toBe(200);
      expect(calls).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("статика и заголовки безопасности, 404 и лимит тела", async () => {
    const page = await fetch(`http://127.0.0.1:${ctx.port}/`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(page.headers.get("x-frame-options")).toBe("DENY");
    const pageHtml = await page.text();
    expect(pageHtml).toContain("ts6dj");
    expect(pageHtml).toContain('id="vol-step"');
    expect(pageHtml).toContain('id="vol-plus"');
    expect(pageHtml).toContain('id="vol-minus"');
    expect(pageHtml).toContain('id="np-thumb"');
    expect(pageHtml).toContain('id="avatar-mode"');
    expect(pageHtml).toContain('id="avatar-preview"');
    expect(pageHtml).not.toContain('type="range"');
    const js = await fetch(`http://127.0.0.1:${ctx.port}/app.js`);
    expect(js.status).toBe(200);
    const jsText = await js.text();
    expect(jsText).toContain("/api/thumb/");
    expect(jsText).toContain("thumbHtml");
    expect(jsText).toContain("/api/avatar/mode");
    expect(jsText).toContain("/api/avatar/preview");
    const css = await fetch(`http://127.0.0.1:${ctx.port}/app.css`);
    expect(css.status).toBe(200);
    const missing = await request(ctx.port, "GET", "/nope");
    expect(missing.status).toBe(404);
    const huge = await post(ctx.port, "/api/queue/clear", { pad: "x".repeat(70_000) }, cookie);
    expect(huge.status).toBe(413);
  });
});

describe("админ-панель: безопасность", () => {
  it("за доверенным прокси выставляет Secure-cookie и HSTS", async () => {
    const proxied = await startTestServer({
      adminBehindProxy: true,
      adminTrustedProxies: ["127.0.0.1/32"],
      adminPublicOrigin: "https://admin.example.com",
    });
    try {
      const res = await post(proxied.port, "/api/login", { user: "admin", password: "secret" }, undefined, {
        "X-Forwarded-Proto": "https",
        "X-Forwarded-For": "203.0.113.7",
        Origin: "https://admin.example.com",
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("set-cookie")).toContain("Secure");
      expect(res.headers.get("strict-transport-security")).toContain("max-age=31536000");
      const direct = await post(proxied.port, "/api/login", { user: "admin", password: "secret" });
      expect(direct.status).toBe(403);
      expect(direct.headers.get("set-cookie")).toBeNull();
    } finally {
      await proxied.admin.close();
    }
  });

  it("ADMIN_ALLOW_RESTART=0 отключает перезапуск", async () => {
    const ctx = await startTestServer({ adminAllowRestart: false });
    try {
      const cookie = await login(ctx.port);
      const res = await post(ctx.port, "/api/bot/restart", { password: "secret" }, cookie);
      expect(res.status).toBe(403);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(ctx.restarts).toBe(0);
    } finally {
      await ctx.admin.close();
    }
  });

  it("отклоняет не-YouTube webpageUrl и некорректный id в track", async () => {
    const ctx = await startTestServer();
    try {
      const cookie = await login(ctx.port);
      const ssrf = await post(
        ctx.port,
        "/api/queue/add",
        { track: { id: "abc", title: "x", webpageUrl: "http://127.0.0.1:8080/secret" } },
        cookie,
      );
      expect(ssrf.status).toBe(400);
      const badId = await post(
        ctx.port,
        "/api/queue/add",
        { track: { id: "../x", title: "x", webpageUrl: "https://youtu.be/abc" } },
        cookie,
      );
      expect(badId.status).toBe(400);
      const flood = await post(ctx.port, "/api/queue/add", { source: "-x" }, cookie);
      expect(flood.status).toBe(400);
    } finally {
      await ctx.admin.close();
    }
  });

  it("превью с недопустимым Content-Type не кэшируется и не отдаётся", async () => {
    const ctx = await startTestServer();
    try {
      const cookie = await login(ctx.port);
      const realFetch = globalThis.fetch;
      vi.stubGlobal("fetch", (...args: Parameters<typeof fetch>) => {
        const input = args[0];
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.startsWith("https://i.ytimg.com/")) {
          return Promise.resolve(
            new Response("<html>no</html>", { status: 200, headers: { "Content-Type": "text/html" } }),
          );
        }
        return realFetch(...args);
      });
      try {
        const res = await fetch(`http://127.0.0.1:${ctx.port}/api/thumb/BadContentType`, {
          headers: { Cookie: cookie },
        });
        expect(res.status).toBe(404);
      } finally {
        vi.unstubAllGlobals();
      }
    } finally {
      await ctx.admin.close();
    }
  });

  it("fail-closed: неполный TLS и небезопасный bind", async () => {
    const makeDeps = (config: Config) => ({
      config,
      capture: new LogCapture({ maxLines: 10 }),
      getController: () => null,
      isTsConnected: () => false,
      onRestart: () => undefined,
      getAvatarMode: () => "stretch" as VinylMode,
      setAvatarMode: async (mode: VinylMode): Promise<AvatarModeChangeResult> => ({
        mode,
        regenerated: false,
        source: null,
        warning: null,
      }),
      getAvatarPreview: () => null,
      getAvatarStatus: () => ({ vinylStatus: "disabled", lastError: null }) as AvatarRuntimeStatus,
    });
    await expect(
      startAdminServer(makeDeps(baseConfig({ adminTlsCert: "/tmp/cert.pem", adminTlsKey: undefined }))),
    ).rejects.toThrow(/ADMIN_TLS_CERT/);
    await expect(
      startAdminServer(makeDeps(baseConfig({ adminBind: "0.0.0.0" }))),
    ).rejects.toThrow(/ADMIN_ALLOW_INSECURE/);
    await expect(
      startAdminServer(
        makeDeps(baseConfig({ adminBehindProxy: true, adminTrustedProxies: [] })),
      ),
    ).rejects.toThrow(/ADMIN_TRUSTED_PROXIES/);
  });
});

describe("LogCapture", () => {
  it("кольцевой буфер, подписчики и файл", () => {
    const dir = mkdtempSync(join(tmpdir(), "ts6dj-log-"));
    const file = join(dir, "bot.log");
    try {
      const capture = new LogCapture({ maxLines: 100, file });
      const seen: string[] = [];
      const unsubscribe = capture.subscribe((line) => seen.push(line.text));
      for (let i = 0; i < 105; i++) capture.record("info", [`строка ${i}`]);
      expect(capture.size).toBe(100);
      expect(capture.snapshot()[0]?.text).toBe("строка 5");
      expect(seen).toHaveLength(105);
      unsubscribe();
      capture.record("warn", ["после отписки"]);
      expect(seen).toHaveLength(105);
      const content = readFileSync(file, "utf8");
      expect(content).toContain("[info] строка 0");
      expect(content).toContain("[warn] после отписки");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("подавляет флуд одинаковых подряд строк и добавляет сводку", () => {
    const capture = new LogCapture({ maxLines: 100 });
    for (let i = 0; i < 20; i++) capture.record("warn", ["одно и то же"]);
    expect(capture.size).toBe(5);
    capture.record("info", ["другая строка"]);
    expect(capture.size).toBe(7);
    expect(capture.snapshot().at(-2)?.text).toBe("… повторено ещё 15 раз(а)");
  });

  it("ротирует файл по размеру и хранит заданное число копий", () => {
    const dir = mkdtempSync(join(tmpdir(), "ts6dj-log-"));
    const file = join(dir, "bot.log");
    try {
      const capture = new LogCapture({ maxLines: 100, file, maxBytes: 1024, backups: 2 });
      for (let i = 0; i < 200; i++) capture.record("info", [`строка ${i} ${"x".repeat(40)}`]);
      const current = readFileSync(file, "utf8");
      expect(current.length).toBeLessThanOrEqual(1024);
      expect(readFileSync(`${file}.1`, "utf8")).not.toBe(current);
      expect(() => readFileSync(`${file}.3`, "utf8")).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
