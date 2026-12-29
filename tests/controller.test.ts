import { beforeEach, describe, expect, it, vi } from "vitest";

// Моки до импорта controller: воспроизводим гонку «skip во время загрузки» детерминированно.
const DOWNLOAD_DELAY_MS = 40;
const { RADIO_DELAY_MS } = vi.hoisted(() => ({ RADIO_DELAY_MS: 50 }));

vi.mock("../src/audio/ytdlp.js", () => ({
  TrackCache: class {
    constructor(
      private readonly dir: string,
      private readonly maxBytes: number,
    ) {
      void maxBytes;
    }
    async get(id: string): Promise<string | null> {
      return null;
    }
    async ensure(id: string, download: () => Promise<string>): Promise<string> {
      return download();
    }
    async evict(): Promise<void> {}
  },
  downloadTrack: (track: { id: string }) =>
    new Promise<string>((resolve) => setTimeout(() => resolve(`/cache/${track.id}.webm`), DOWNLOAD_DELAY_MS)),
  // Рекомендации с задержкой RADIO_DELAY_MS — тесты управляют гонкой «prefetch vs off».
  fetchRecommendations: (anchorId: string) =>
    new Promise((resolve) =>
      setTimeout(
        () => resolve([track("r1"), track("r2"), track("r3")].filter((t) => t.id !== anchorId)),
        RADIO_DELAY_MS,
      ),
    ),
}));
vi.mock("node:fs/promises", () => ({ unlink: vi.fn(async () => undefined) }));

vi.mock("../src/audio/player.js", () => {
  const players: FakePlayer[] = [];
  class FakePlayer {
    private state: string = "idle";
    private track: { url: string; title: string; durationSec: number | null; isLive: boolean } | null = null;
    constructor(
      private readonly deps: { onFinished: () => void; onFailed: (t: unknown, r: string) => void },
      volume: number,
    ) {
      void volume;
      players.push(this);
    }
    /** Эмуляция естественного конца трека из теста. */
    simulateEnd(): void {
      this.deps.onFinished();
    }
    get currentState(): string {
      return this.state;
    }
    get nowPlaying(): { url: string; title: string; durationSec: number | null; isLive: boolean } | null {
      return this.track;
    }
    get positionLabel(): string {
      return "0:00 / ?:??";
    }
    get volume(): number {
      return 80;
    }
    setVolume(_v: number): void {}
    async play(stream: { url: string; title: string; durationSec: number | null; isLive: boolean }): Promise<void> {
      this.state = "loading";
      await new Promise((resolve) => setTimeout(resolve, 5));
      this.track = stream;
      this.state = "playing";
    }
    pause(): boolean {
      if (this.state !== "playing") return false;
      this.state = "paused";
      return true;
    }
    resume(): boolean {
      if (this.state !== "paused") return false;
      this.state = "playing";
      return true;
    }
    stop(): void {
      this.state = "idle";
      this.track = null;
    }
  }
  return { Player: FakePlayer, __players: players };
});

import { MusicController } from "../src/controller.js";

const track = (id: string) => ({
  id,
  title: `Трек ${id}`,
  durationSec: 100,
  webpageUrl: `https://youtu.be/${id}`,
});

function makeController(options: { radio?: boolean } = {}) {
  const events = {
    nowPlaying: [] as string[],
    queueEmpty: 0,
    failed: [] as string[],
    radioAdded: [] as string[],
  };
  const controller = new MusicController(
    {
      onNowPlaying: (t) => events.nowPlaying.push(t.title),
      onQueueEmpty: () => {
        events.queueEmpty++;
      },
      onTrackFailed: (reason) => events.failed.push(reason),
      onRadioAdded: (tracks) => events.radioAdded.push(...tracks.map((t) => t.id)),
    },
    () => {},
    50,
    80,
    "/cache",
    512 * 1024 * 1024,
    { radioEnabled: options.radio ?? false, radioTracks: 3 },
  );
  return { controller, events };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
  vi.clearAllMocks();
});

describe("MusicController.skip", () => {
  it("скип во время загрузки первого трека: играет только следующий, без гонки", async () => {
    const { controller, events } = makeController();

    void controller.add(track("a"), "юзер"); // загрузка ~DOWNLOAD_DELAY_MS
    await wait(10); // a ещё качается
    const added = await controller.add(track("b"), "юзер");
    expect(added).toEqual({ started: false, position: 1 });

    const result = controller.skip(); // скип во время загрузки «a»
    expect(result).toEqual({ action: "next", nextTitle: "Трек b" });

    await wait(DOWNLOAD_DELAY_MS + 100);
    expect(events.nowPlaying).toEqual(["Трек b"]); // единственный старт
    expect(events.failed).toEqual([]);
  });

  it("двойной скип во время загрузки: остаётся только последний выбранный", async () => {
    const { controller, events } = makeController();
    void controller.add(track("a"), "юзер");
    await wait(10);
    await controller.add(track("b"), "юзер");
    await controller.add(track("c"), "юзер");

    const first = controller.skip();
    expect(first.action).toBe("next");
    const second = controller.skip();
    expect(second).toEqual({ action: "next", nextTitle: "Трек c" });

    await wait(DOWNLOAD_DELAY_MS + 100);
    expect(events.nowPlaying).toEqual(["Трек c"]);
    expect(events.failed).toEqual([]);
  });

  it("скип с пустой очередью останавливает трек", async () => {
    const { controller, events } = makeController();
    await controller.add(track("a"), "юзер");
    const result = controller.skip();
    expect(result).toEqual({ action: "stopped", nextTitle: null });
    expect(events.queueEmpty).toBe(1);
    expect(controller.nowPlayingInfo).toBeNull();
  });

  it("скип, когда ничего не играет — nothing", () => {
    const { controller } = makeController();
    expect(controller.skip()).toEqual({ action: "nothing", nextTitle: null });
  });

  it("трек с cachedPath стартует без скачивания", async () => {
    const { controller, events } = makeController();
    await controller.add(track("a"), "юзер", undefined, "/cache/already.webm");
    expect(events.nowPlaying).toEqual(["Трек a"]);
    expect(events.failed).toEqual([]);
  });

  it("добавление в очередь во время игры запускает предзагрузку нового трека", async () => {
    const { controller, events } = makeController();
    await controller.add(track("a"), "юзер");
    const result = await controller.add(track("b"), "юзер");
    expect(result.started).toBe(false);
    // Ждём завершения предзагрузки: ошибка предзагрузки не всплывает,
    // но если бы download не вызывался, в events.failed тоже было бы пусто —
    // проверяем, что предзагрузка не ломает очередь.
    await wait(DOWNLOAD_DELAY_MS + 100);
    expect(events.failed).toEqual([]);
    const skipResult = controller.skip();
    expect(skipResult).toEqual({ action: "next", nextTitle: "Трек b" });
    await wait(DOWNLOAD_DELAY_MS + 100);
    expect(events.nowPlaying).toEqual(["Трек a", "Трек b"]);
  });

  it("последовательные скипы проигрывают очередь по порядку", async () => {
    const { controller, events } = makeController();
    await controller.add(track("a"), "юзер");
    await controller.add(track("b"), "юзер");
    await controller.add(track("c"), "юзер");

    expect(controller.skip().action).toBe("next");
    await wait(DOWNLOAD_DELAY_MS + 100);
    expect(controller.skip().action).toBe("next");
    await wait(DOWNLOAD_DELAY_MS + 100);
    expect(controller.skip().action).toBe("stopped");

    expect(events.nowPlaying).toEqual(["Трек a", "Трек b", "Трек c"]);
    expect(events.failed).toEqual([]);
  });
});

describe("MusicController: режимы play now/next", () => {
  it("next ставит трек ближайшим в очереди", async () => {
    const { controller, events } = makeController();
    await controller.add(track("a"), "юзер");
    const normal = await controller.add(track("b"), "юзер");
    expect(normal).toEqual({ started: false, position: 1 });
    const next = await controller.add(track("c"), "юзер", undefined, undefined, "next");
    expect(next).toEqual({ started: false, position: 1 });
    expect(controller.queueSnapshot().map((q) => q.track.id)).toEqual(["c", "b"]);

    expect(controller.skip()).toEqual({ action: "next", nextTitle: "Трек c" });
    await wait(DOWNLOAD_DELAY_MS + 100);
    expect(controller.skip()).toEqual({ action: "next", nextTitle: "Трек b" });
    await wait(DOWNLOAD_DELAY_MS + 100);
    expect(events.nowPlaying).toEqual(["Трек a", "Трек c", "Трек b"]);
  });

  it("now останавливает текущий трек и сразу запускает запрошенный", async () => {
    const { controller, events } = makeController();
    await controller.add(track("a"), "юзер");
    await controller.add(track("b"), "юзер");
    const result = await controller.add(track("c"), "юзер", undefined, undefined, "now");
    expect(result).toEqual({ started: true, position: null });
    expect(events.nowPlaying).toEqual(["Трек a", "Трек c"]);
    expect(controller.nowPlayingInfo?.track.title).toBe("Трек c");
    // Очередь не теряется: b остаётся следующей.
    expect(controller.queueSnapshot().map((q) => q.track.id)).toEqual(["b"]);
  });

  it("now во время загрузки первого трека запускает только запрошенный", async () => {
    const { controller, events } = makeController();
    void controller.add(track("a"), "юзер");
    await wait(10);
    const result = await controller.add(track("c"), "юзер", undefined, undefined, "now");
    expect(result).toEqual({ started: true, position: null });
    await wait(DOWNLOAD_DELAY_MS + 100);
    expect(events.nowPlaying).toEqual(["Трек c"]);
  });
});

describe("MusicController.radio", () => {
  it("радио fallback: очередь опустела — рекомендации добавлены и играют", async () => {
    const { controller, events } = makeController({ radio: true });
    await controller.add(track("a"), "юзер");
    // Естественный конец трека «a».
    const { __players } = (await import("../src/audio/player.js")) as unknown as {
      __players: Array<{ simulateEnd: () => void }>;
    };
    __players.at(-1)?.simulateEnd();

    await wait(DOWNLOAD_DELAY_MS + 150);
    // Радио добавило рекомендации и первая уже играет.
    expect(events.radioAdded.length).toBeGreaterThan(0);
    expect(events.nowPlaying).toContain("Трек r1");
    expect(controller.queueSnapshot().length).toBeGreaterThan(0);
    expect(events.queueEmpty).toBe(0);
  });

  it("радио выключено: очередь опустела — просто тишина", async () => {
    const { controller, events } = makeController({ radio: false });
    await controller.add(track("a"), "юзер");
    const { __players } = (await import("../src/audio/player.js")) as unknown as {
      __players: Array<{ simulateEnd: () => void }>;
    };
    __players.at(-1)?.simulateEnd();

    await wait(DOWNLOAD_DELAY_MS + 150);
    expect(events.radioAdded).toEqual([]);
    expect(events.queueEmpty).toBe(1);
    expect(controller.queueSnapshot().length).toBe(0);
  });

  it("!radio off во время радио: после текущего трека бот замолкает", async () => {
    const { controller, events } = makeController({ radio: true });
    await controller.add(track("a"), "юзер");
    // Prefetch стартовал вместе с треком; выключаем радио до его завершения.
    controller.setRadioEnabled(false);
    const { __players } = (await import("../src/audio/player.js")) as unknown as {
      __players: Array<{ simulateEnd: () => void }>;
    };
    __players.at(-1)?.simulateEnd();

    await wait(RADIO_DELAY_MS + DOWNLOAD_DELAY_MS + 150);
    expect(events.radioAdded).toEqual([]);
    expect(events.queueEmpty).toBe(1);
  });

  it("ручной skip с пустой очередью НЕ включает радио", async () => {
    const { controller, events } = makeController({ radio: true });
    await controller.add(track("a"), "юзер");
    expect(controller.skip()).toEqual({ action: "stopped", nextTitle: null });

    await wait(DOWNLOAD_DELAY_MS + 150);
    expect(events.radioAdded).toEqual([]);
    expect(events.queueEmpty).toBe(1);
  });
});
