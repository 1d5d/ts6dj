import { describe, expect, it } from "vitest";
import {
  classifyYtdlpError,
  extractVideoId,
  isPlaylistUrl,
  isYouTubeUrl,
  parseAfterMoveMeta,
  parseEntryList,
  parseSingleVideo,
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
