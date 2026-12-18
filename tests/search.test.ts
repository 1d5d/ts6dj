import { describe, expect, it, vi, afterEach } from "vitest";
import { SearchSessions } from "../src/queue/search.js";

const track = (id: string) => ({ id, title: `Трек ${id}`, durationSec: 60, webpageUrl: `https://youtu.be/${id}` });

afterEach(() => {
  vi.useRealTimers();
});

describe("SearchSessions", () => {
  it("выдаёт результат по номеру, выбор одноразовый", () => {
    const s = new SearchSessions();
    s.save("uid1", [track("a"), track("b"), track("c")]);
    expect(s.pick("uid1", 2)?.id).toBe("b");
    expect(s.pick("uid1", 2)).toBeNull();
  });

  it("сессии пользователей независимы", () => {
    const s = new SearchSessions();
    s.save("uid1", [track("a")]);
    expect(s.pick("uid2", 1)).toBeNull();
    expect(s.pick("uid1", 1)?.id).toBe("a");
  });

  it("номер вне диапазона не выбирает", () => {
    const s = new SearchSessions();
    s.save("uid1", [track("a")]);
    expect(s.pick("uid1", 5)).toBeNull();
    expect(s.pick("uid1", 0)).toBeNull();
  });

  it("сессия истекает по таймауту", () => {
    vi.useFakeTimers();
    const s = new SearchSessions(5 * 60_000);
    s.save("uid1", [track("a")]);
    vi.advanceTimersByTime(5 * 60_000 + 1);
    expect(s.hasActive("uid1")).toBe(false);
    expect(s.pick("uid1", 1)).toBeNull();
  });
});
