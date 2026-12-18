import { describe, expect, it } from "vitest";
import { parseCommand } from "../src/ts/chat.js";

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
