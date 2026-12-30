import { beforeEach, describe, expect, it, vi } from "vitest";

// Моки до импорта chat.ts. controller.js тоже импортирует ytdlp.js,
// поэтому в моке должны быть и TrackCache/downloadTrack.
const messages: string[] = [];
const META_DELAY_MS = 30;

vi.mock("../src/audio/ytdlp.js", () => ({
  isYouTubeUrl: (u: string) => /youtube\.com|youtu\.be/.test(u),
  isPlaylistUrl: (u: string) => /list=/.test(u),
  downloadTrackWithMeta: (source: string, cacheDir: string) =>
    new Promise((resolve, reject) => {
      void cacheDir;
      if (source === "FAIL") {
        setTimeout(() => reject(new Error("boom")), META_DELAY_MS);
        return;
      }
      setTimeout(() => {
        resolve({ path: `/cache/${source}.webm`, id: source, title: `Трек ${source}`, durationSec: 100 });
      }, META_DELAY_MS);
    }),
  resolvePlaylist: () => Promise.resolve([]),
  resolveStream: () => Promise.resolve({ url: "x", title: "x", durationSec: 1, isLive: false, id: "x" }),
  searchTracks: () =>
    Promise.resolve([{ id: "s1", title: "Найденный трек", durationSec: 60, webpageUrl: "u" }]),
  TrackCache: class {
    async get(): Promise<string | null> {
      return null;
    }
    async ensure(_id: string, download: () => Promise<string>): Promise<string> {
      return download();
    }
    async evict(): Promise<void> {}
  },
  downloadTrack: (track: { id: string }) => Promise.resolve(`/cache/${track.id}.webm`),
  // Радио-prefetch: контроллер вызывает при старте трека при почти пустой очереди.
  fetchRecommendations: () => Promise.resolve([]),
}));

vi.mock("@honeybbq/teamspeak", () => ({
  sendChannelMessage: (_client: unknown, text: string) => {
    messages.push(text);
    return Promise.resolve();
  },
  sendPrivateMessage: (_client: unknown, _id: unknown, text: string) => {
    messages.push(text);
    return Promise.resolve();
  },
  Client: class {},
}));

vi.mock("../src/audio/player.js", () => {
  class FakePlayer {
    private state: string = "idle";
    private track: { title: string } | null = null;
    constructor(
      private readonly deps: { onFinished: () => void; onFailed: (t: unknown, r: string) => void },
      volume: number,
    ) {
      void deps;
      void volume;
    }
    get currentState(): string {
      return this.state;
    }
    get nowPlaying(): { title: string } | null {
      return this.track;
    }
    get positionLabel(): string {
      return "0:00 / 1:40";
    }
    get volume(): number {
      return 80;
    }
    setVolume(_v: number): void {}
    async play(stream: { title: string }): Promise<void> {
      this.state = "loading";
      await new Promise((r) => setTimeout(r, 5));
      this.track = stream;
      this.state = "playing";
    }
    pause(): boolean {
      return false;
    }
    resume(): boolean {
      return false;
    }
    stop(): void {
      this.state = "idle";
      this.track = null;
    }
  }
  return { Player: FakePlayer };
});

import { handleChatMessage } from "../src/ts/chat.js";
import { MusicController } from "../src/controller.js";
import { SearchSessions } from "../src/queue/search.js";
import type { TextMessageEvent } from "@honeybbq/teamspeak";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function makeEvent(message: string): TextMessageEvent {
  return {
    targetMode: 2,
    targetID: 1 as TextMessageEvent["targetID"],
    invokerGroups: [],
    invokerID: 1 as TextMessageEvent["invokerID"],
    invokerUID: "uid1" as TextMessageEvent["invokerUID"],
    invokerName: "юзер",
    message,
  };
}

describe("chat: двухфазные ответы !play / !search", () => {
  const searches = new SearchSessions();
  const config = {
    prefix: "!",
    searchResults: 5,
    playlistMax: 50,
    queueMax: 50,
    cacheDir: "/tmp/ts6dj-chat-test-cache",
    volumeMax: 150,
  };
  let controller: MusicController;
  const deps = { client: {}, config, searches } as unknown as {
    client: unknown;
    config: typeof config;
    controller: MusicController;
    searches: SearchSessions;
  };

  beforeEach(() => {
    messages.length = 0;
    controller = new MusicController(
      { onNowPlaying: () => {}, onQueueEmpty: () => {}, onTrackFailed: () => {}, onRadioAdded: () => {} },
      () => {},
      50,
      80,
      config.cacheDir,
      64 * 1024 * 1024,
    );
    deps.controller = controller;
  });

  const send = (message: string): void => {
    handleChatMessage(deps as never, makeEvent(message));
  };

  it("ссылка: мгновенно «Качаю», затем «Сейчас играет»", async () => {
    send("!play https://www.youtube.com/watch?v=abc123");
    await wait(10);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("Качаю");

    await wait(META_DELAY_MS + 100);
    expect(messages).toHaveLength(2);
    expect(messages[1]).toContain("Сейчас играет");
    expect(messages[1]).toContain("Трек https://www.youtube.com/watch?v=abc123");
  });

  it("текстовый запрос: «Ищу и качаю» → «Сейчас играет»", async () => {
    send("!play ляпис трубецкой");
    await wait(10);
    expect(messages[0]).toContain("Ищу и качаю");

    await wait(META_DELAY_MS + 100);
    expect(messages).toHaveLength(2);
    expect(messages[1]).toContain("Сейчас играет");
  });

  it("ошибка скачивания: «Качаю» → сообщение об ошибке (без «Играет»)", async () => {
    send("!play https://www.youtube.com/watch?v=FAIL");
    await wait(10);
    expect(messages[0]).toContain("Качаю");

    await wait(META_DELAY_MS + 100);
    expect(messages).toHaveLength(2);
    expect(messages[1]).not.toContain("Играет");
    expect(messages[1]?.length).toBeGreaterThan(0);
  });

  it("второй трек: «Качаю» → «в очереди (позиция …)»", async () => {
    send("!play https://www.youtube.com/watch?v=first1");
    await wait(META_DELAY_MS + 150);
    expect(messages).toHaveLength(2);
    expect(messages[1]).toContain("Сейчас играет");

    send("!play https://www.youtube.com/watch?v=second");
    await wait(10);
    expect(messages[2]).toContain("Качаю");
    await wait(META_DELAY_MS + 150);
    expect(messages).toHaveLength(4);
    expect(messages[3]).toContain("в очереди");
    expect(messages[3]).toContain("позиция 1");
  });

  it("!play next ставит трек ближайшим в очереди, !play now заменяет текущий", async () => {
    send("!play https://www.youtube.com/watch?v=first1");
    await wait(META_DELAY_MS + 150);
    send("!play https://www.youtube.com/watch?v=second");
    await wait(META_DELAY_MS + 150);
    send("!play next https://www.youtube.com/watch?v=priority");
    await wait(META_DELAY_MS + 150);
    expect(messages.at(-1)).toContain("в очереди");
    expect(messages.at(-1)).toContain("позиция 1");
    expect(controller.queueSnapshot().map((q) => q.track.id)).toEqual([
      "https://www.youtube.com/watch?v=priority",
      "https://www.youtube.com/watch?v=second",
    ]);

    send("!play now https://www.youtube.com/watch?v=urgent");
    await wait(META_DELAY_MS + 150);
    expect(messages.at(-1)).toContain("Сейчас играет");
    expect(messages.at(-1)).toContain("urgent");
    expect(controller.nowPlayingInfo?.track.title).toContain("urgent");
    // Очередь сохраняется: priority и second остаются.
    expect(controller.queueSnapshot()).toHaveLength(2);
  });

  it("!search: «Ищу…» → список результатов", async () => {
    send("!search что-нибудь");
    await wait(10);
    expect(messages[0]).toContain("Ищу");
    await wait(100);
    expect(messages.length).toBeGreaterThanOrEqual(2);
    expect(messages[messages.length - 1]).toContain("Найденный трек");
  });

  it("!radio: статус по умолчанию, on/off переключают", async () => {
    send("!radio");
    await wait(20);
    expect(messages[0]).toContain("Радио включено");

    send("!radio off");
    await wait(20);
    expect(messages[1]).toContain("выключено");
    send("!radio");
    await wait(20);
    expect(messages[2]).toContain("выключено");

    send("!radio on");
    await wait(20);
    expect(messages[3]).toContain("включено");
    send("!radio");
    await wait(20);
    expect(messages[4]).toContain("включено");
  });
});
