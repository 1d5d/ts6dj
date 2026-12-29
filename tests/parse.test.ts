import { describe, expect, it } from "vitest";
import { parseCommand, parsePlayMode } from "../src/ts/chat.js";

describe("parseCommand", () => {
  it("разбирает команду и аргумент", () => {
    expect(parseCommand("!", "!play figth song")).toEqual({ command: "play", argument: "figth song" });
  });

  it("работает без аргумента", () => {
    expect(parseCommand("!", "!np")).toEqual({ command: "np", argument: "" });
  });

  it("приводит команду к нижнему регистру", () => {
    expect(parseCommand("!", "!PLAY xyz")).toEqual({ command: "play", argument: "xyz" });
  });

  it("игнорирует сообщения без префикса", () => {
    expect(parseCommand("!", "привет")).toBeNull();
  });

  it("игнорирует голый префикс", () => {
    expect(parseCommand("!", "!")).toBeNull();
    expect(parseCommand("!", "!   ")).toBeNull();
  });

  it("берёт первый префикс и обрезает пробелы", () => {
    expect(parseCommand("!", "  !search  кайт  ")).toEqual({ command: "search", argument: "кайт" });
  });

  it("поддерживает другой префикс", () => {
    expect(parseCommand(".", ".volume 80")).toEqual({ command: "volume", argument: "80" });
  });
});

describe("parsePlayMode", () => {
  it("без режима возвращает normal и весь запрос", () => {
    expect(parsePlayMode("ляпис трубецкой")).toEqual({ mode: "normal", query: "ляпис трубецкой" });
  });

  it("распознаёт now и next в начале (без учёта регистра)", () => {
    expect(parsePlayMode("now https://youtu.be/x")).toEqual({ mode: "now", query: "https://youtu.be/x" });
    expect(parsePlayMode("NEXT какой-то запрос")).toEqual({ mode: "next", query: "какой-то запрос" });
  });

  it("режим без запроса даёт пустой query", () => {
    expect(parsePlayMode("now")).toEqual({ mode: "now", query: "" });
    expect(parsePlayMode("next   ")).toEqual({ mode: "next", query: "" });
  });

  it("не считает режимом слово, только начинающееся с now/next", () => {
    expect(parsePlayMode("nowhere")).toEqual({ mode: "normal", query: "nowhere" });
  });
});
