import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  activePlayerCandidates,
  CandidateBreaker,
  classifyYtdlpError,
  configurePlayerPool,
  extractVideoId,
  isPlaylistUrl,
  isYouTubeUrl,
  orderPlayerCandidates,
  orderedCandidates,
  parseAfterMoveMeta,
  parseEntryList,
  parseExtraction,
  parseSingleVideo,
  playerClientExtractorArg,
  playerPoolState,
  playerPoolStatus,
  resetCandidateBreaker,
  setCandidateEnabled,
  setCandidateOrder,
  PLAYER_CANDIDATES,
} from "../src/audio/ytdlp.js";
import { formatDuration, scalePcmVolume } from "../src/audio/encoder.js";

describe("parseAfterMoveMeta", () => {
  it("разбирает строку id|title|duration", () => {
    expect(parseAfterMoveMeta("A2VpR8HahKc|Daft Punk - One More Time|320.5")).toEqual({
      id: "A2VpR8HahKc",
      title: "Daft Punk - One More Time",
      durationSec: 320.5,
    });
  });

  it("разбирает NA-длительность и пустую", () => {
    expect(parseAfterMoveMeta("abc|Title|NA")?.durationSec).toBeNull();
    expect(parseAfterMoveMeta("abc|Title|")?.durationSec).toBeNull();
  });

  it("title с разделителями внутри не ломает разбор", () => {
    expect(parseAfterMoveMeta("abc|Art | ist - T|tle|123")).toEqual({
      id: "abc",
      title: "Art | ist - T|tle",
      durationSec: 123,
    });
  });

  it("возвращает null для мусора", () => {
    expect(parseAfterMoveMeta("")).toBeNull();
    expect(parseAfterMoveMeta("no pipes here")).toBeNull();
    expect(parseAfterMoveMeta("|title|10")).toBeNull();
  });
});

describe("extractVideoId", () => {
  it("извлекает ID из типовых ссылок", () => {
    expect(extractVideoId("https://www.youtube.com/watch?v=A2VpR8HahKc")).toBe("A2VpR8HahKc");
    expect(extractVideoId("https://www.youtube.com/watch?v=A2VpR8HahKc&t=30s")).toBe("A2VpR8HahKc");
    expect(extractVideoId("https://youtu.be/A2VpR8HahKc")).toBe("A2VpR8HahKc");
    expect(extractVideoId("https://www.youtube.com/shorts/A2VpR8HahKc")).toBe("A2VpR8HahKc");
  });

  it("возвращает undefined для мусора", () => {
    expect(extractVideoId("https://example.com/watch")).toBeUndefined();
    expect(extractVideoId("не ссылка")).toBeUndefined();
  });
});

describe("classifyYtdlpError", () => {
  it("опознаёт типовые ошибки YouTube", () => {
    expect(classifyYtdlpError("ERROR: [youtube] Video unavailable")).toBe("unavailable");
    expect(classifyYtdlpError("Sign in to confirm you're not a bot")).toBe("auth");
    expect(classifyYtdlpError("confirm your age")).toBe("age");
    expect(classifyYtdlpError("[download] lofi radio does not pass filter (!is_live), skipping")).toBe("live");
    expect(classifyYtdlpError("unable to download webpage: timed out")).toBe("network");
    expect(classifyYtdlpError("что-то непонятное")).toBe("unknown");
  });
});

describe("parseEntryList", () => {
  it("разбирает ответ ytsearch", () => {
    const tracks = parseEntryList({
      entries: [
        { id: "abc", title: "Песня", duration: 187, url: "https://www.youtube.com/watch?v=abc" },
        { id: "def", title: "Другая песня", duration: null },
        null,
        { title: "без id" },
      ],
    });
    expect(tracks).toHaveLength(2);
    expect(tracks[0]).toMatchObject({
      id: "abc",
      title: "Песня",
      durationSec: 187,
      webpageUrl: "https://www.youtube.com/watch?v=abc",
    });
    expect(tracks[1]!.webpageUrl).toBe("https://www.youtube.com/watch?v=def");
  });

  it("возвращает пустой массив без entries", () => {
    expect(parseEntryList({})).toEqual([]);
  });
});

describe("parseSingleVideo", () => {
  it("разбирает одиночное видео", () => {
    const stream = parseSingleVideo({
      url: "https://media.example/audio.webm",
      title: "Песня",
      duration: 200,
      is_live: false,
    });
    expect(stream).toEqual({
      url: "https://media.example/audio.webm",
      title: "Песня",
      durationSec: 200,
      isLive: false,
    });
  });

  it("возвращает null без ссылки", () => {
    expect(parseSingleVideo({ title: "x" })).toBeNull();
  });
});

describe("parseExtraction", () => {
  it("разбирает поток, заголовки и available_at", () => {
    const result = parseExtraction({
      id: "abc",
      title: "Песня",
      duration: 200,
      format_id: "251",
      ext: "webm",
      protocol: "https",
      url: "https://media.example/audio.webm?pot=x",
      http_headers: { "User-Agent": "UA", "X-Empty": 1 },
      available_at: 1_700_000_000,
      filesize: 12345,
    });
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.stream).toMatchObject({
      id: "abc",
      title: "Песня",
      durationSec: 200,
      formatId: "251",
      ext: "webm",
      url: "https://media.example/audio.webm?pot=x",
      httpHeaders: { "User-Agent": "UA" },
      availableAtMs: 1_700_000_000_000,
      filesize: 12345,
    });
  });

  it("берёт первый entry из ответа поиска", () => {
    const result = parseExtraction({
      entries: [
        { is_live: true, title: "Эфир" },
        { id: "abc", title: "Трек", protocol: "https", url: "https://media.example/a.webm" },
      ],
    });
    expect(result.kind).toBe("ok");
    if (result.kind === "ok") expect(result.stream.id).toBe("abc");
  });

  it("опознаёт live, HLS и пустой ответ", () => {
    expect(parseExtraction({ is_live: true, id: "abc" })).toEqual({ kind: "live" });
    expect(
      parseExtraction({ id: "abc", protocol: "m3u8_native", url: "https://media.example/master.m3u8" }),
    ).toEqual({ kind: "empty" });
    expect(parseExtraction({}).kind).toBe("empty");
  });
});

describe("пул кандидатов и circuit breaker", () => {
  it("ставит adctx-кандидата первым с нужными extractor-args", () => {
    const first = PLAYER_CANDIDATES[0]!;
    expect(first.id).toBe("tv_embedded_adctx");
    expect(playerClientExtractorArg(first)).toBe(
      "youtube:player_client=tv_embedded;use_ad_playback_context=true;fetch_pot=always",
    );
    expect(playerClientExtractorArg(PLAYER_CANDIDATES[3]!)).toBe(
      "youtube:player_client=tv_samsung;fetch_pot=always",
    );
  });

  it("исключает упавшего кандидата до истечения cooldown", () => {
    const now = 1_000_000;
    const state = new CandidateBreaker(15 * 60_000, 60 * 60_000);
    const first = PLAYER_CANDIDATES[0]!;
    state.recordFailure(first.id, now);
    expect(state.isOpen(first.id, now + 14 * 60_000)).toBe(true);
    expect(orderPlayerCandidates(now + 14 * 60_000, PLAYER_CANDIDATES, state)[0]!.id).not.toBe(first.id);
    // После cooldown кандидат снова доступен как canary.
    expect(state.isOpen(first.id, now + 15 * 60_000)).toBe(false);
    expect(orderPlayerCandidates(now + 15 * 60_000, PLAYER_CANDIDATES, state)[0]!.id).toBe(first.id);
  });

  it("успех возвращает кандидата в начало пула, повторные 403 увеличивают cooldown", () => {
    const state = new CandidateBreaker(15 * 60_000, 60 * 60_000);
    const id = "tv_samsung_adctx";
    state.recordFailure(id, 0);
    expect(state.openUntil(id)).toBe(15 * 60_000);
    state.recordFailure(id, 15 * 60_000);
    expect(state.openUntil(id)).toBe(15 * 60_000 + 30 * 60_000);
    state.recordFailure(id, 45 * 60_000);
    expect(state.openUntil(id)).toBe(45 * 60_000 + 60 * 60_000);
    expect(state.failures(id)).toBe(3);
    state.reset(id);
    expect(state.failures(id)).toBe(0);
    state.recordFailure(id, 0);
    state.recordSuccess(id);
    expect(state.isOpen(id, 1_000_000)).toBe(false);
  });
});

describe("рантайм-реестр пула конфигураций", () => {
  it("выключает, переупорядочивает и сохраняет состояние в файл", () => {
    const dir = mkdtempSync(join(tmpdir(), "ts6dj-pool-"));
    const file = join(dir, "admin-state.json");
    try {
      configurePlayerPool(file);
      expect(setCandidateEnabled("tv_samsung", false)).toBe(true);
      expect(setCandidateEnabled("nope", false)).toBe(false);
      expect(playerPoolStatus().find((c) => c.id === "tv_samsung")?.enabled).toBe(false);
      expect(activePlayerCandidates().some((c) => c.id === "tv_samsung")).toBe(false);
      expect(orderPlayerCandidates(1_000_000)[0]!.id).toBe("tv_embedded_adctx");

      expect(setCandidateOrder(["web_music", "tv_samsung"])).toBe(true);
      expect(setCandidateOrder([])).toBe(false);
      expect(orderedCandidates().slice(0, 2).map((c) => c.id)).toEqual(["web_music", "tv_samsung"]);

      // Перечитываем из файла: настройки переживают рестарт.
      configurePlayerPool(file);
      expect(playerPoolState().order.slice(0, 2)).toEqual(["web_music", "tv_samsung"]);
      expect(playerPoolState().disabled).toEqual(["tv_samsung"]);
    } finally {
      configurePlayerPool(null);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("устойчив к повреждённому файлу состояния", () => {
    const dir = mkdtempSync(join(tmpdir(), "ts6dj-pool-"));
    const file = join(dir, "admin-state.json");
    writeFileSync(file, "{not json");
    try {
      configurePlayerPool(file);
      expect(playerPoolState().disabled).toEqual([]);
      expect(orderedCandidates().map((c) => c.id)).toEqual(PLAYER_CANDIDATES.map((c) => c.id));
    } finally {
      configurePlayerPool(null);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("status показывает состояние breaker и сбрасывается", () => {
    resetCandidateBreaker();
    try {
      const status = playerPoolStatus(1_000_000);
      expect(status).toHaveLength(PLAYER_CANDIDATES.length);
      expect(status.every((c) => c.enabled && !c.open && c.failures === 0)).toBe(true);
    } finally {
      resetCandidateBreaker();
    }
  });
});

describe("isPlaylistUrl / isYouTubeUrl", () => {
  it("узнаёт плейлисты", () => {
    expect(isPlaylistUrl("https://www.youtube.com/playlist?list=PL123")).toBe(true);
    expect(isPlaylistUrl("https://www.youtube.com/watch?v=abc&list=PL123")).toBe(true);
    expect(isPlaylistUrl("https://youtu.be/abc")).toBe(false);
    expect(isPlaylistUrl("не ссылка")).toBe(false);
  });

  it("узнаёт ссылки YouTube", () => {
    expect(isYouTubeUrl("https://youtu.be/abc")).toBe(true);
    expect(isYouTubeUrl("https://music.youtube.com/watch?v=abc")).toBe(true);
    expect(isYouTubeUrl("https://example.com/watch?v=abc")).toBe(false);
    expect(isYouTubeUrl("кек лол")).toBe(false);
  });
});

describe("scalePcmVolume", () => {
  it("не меняет буфер при 100%", () => {
    const pcm = Buffer.from([100, 0, 200, 255]);
    scalePcmVolume(pcm, 100);
    expect([...pcm]).toEqual([100, 0, 200, 255]);
  });

  it("уменьшает громкость и не выходит за пределы int16", () => {
    const pcm = Buffer.alloc(4);
    pcm.writeInt16LE(20_000, 0);
    pcm.writeInt16LE(-20_000, 2);
    scalePcmVolume(pcm, 50);
    expect(pcm.readInt16LE(0)).toBe(10_000);
    expect(pcm.readInt16LE(2)).toBe(-10_000);

    const loud = Buffer.alloc(2);
    loud.writeInt16LE(32_000, 0);
    scalePcmVolume(loud, 150);
    expect(loud.readInt16LE(0)).toBe(32_767);
  });
});

describe("formatDuration", () => {
  it("форматирует длительности", () => {
    expect(formatDuration(187)).toBe("3:07");
    expect(formatDuration(3723)).toBe("1:02:03");
    expect(formatDuration(0)).toBe("0:00");
    expect(formatDuration(null)).toBe("?:??");
  });
});
