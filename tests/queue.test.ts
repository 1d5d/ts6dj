import { describe, expect, it } from "vitest";
import { Queue } from "../src/queue/queue.js";

const track = (id: string) => ({ id, title: `Трек ${id}`, durationSec: 100, webpageUrl: `https://youtu.be/${id}` });

describe("Queue", () => {
  it("добавляет треки и возвращает позиции с 1", () => {
    const queue = new Queue(10);
    expect(queue.add({ track: track("a"), requestedBy: "Дима" })).toBe(1);
    expect(queue.add({ track: track("b"), requestedBy: "Лена" })).toBe(2);
    expect(queue.length).toBe(2);
  });

  it("takeNext отдаёт в порядке поступления", () => {
    const queue = new Queue(10);
    queue.add({ track: track("a"), requestedBy: "Дима" });
    queue.add({ track: track("b"), requestedBy: "Лена" });
    expect(queue.takeNext()?.track.id).toBe("a");
    expect(queue.takeNext()?.track.id).toBe("b");
    expect(queue.takeNext()).toBeNull();
  });

  it("не добавляет сверх лимита", () => {
    const queue = new Queue(2);
    queue.add({ track: track("a"), requestedBy: "x" });
    queue.add({ track: track("b"), requestedBy: "x" });
    expect(queue.add({ track: track("c"), requestedBy: "x" })).toBeNull();
    expect(queue.length).toBe(2);
  });

  it("removeAt убирает по позиции и сдвигает остальные", () => {
    const queue = new Queue(10);
    queue.add({ track: track("a"), requestedBy: "x" });
    queue.add({ track: track("b"), requestedBy: "x" });
    queue.add({ track: track("c"), requestedBy: "x" });
    expect(queue.removeAt(2)?.track.id).toBe("b");
    expect(queue.snapshot().map((q) => q.track.id)).toEqual(["a", "c"]);
    expect(queue.removeAt(3)).toBeNull();
    expect(queue.removeAt(0)).toBeNull();
  });

  it("addFront ставит трек в начало очереди", () => {
    const queue = new Queue(3);
    queue.add({ track: track("a"), requestedBy: "x" });
    queue.add({ track: track("b"), requestedBy: "x" });
    expect(queue.addFront({ track: track("c"), requestedBy: "x" })).toBe(1);
    expect(queue.snapshot().map((q) => q.track.id)).toEqual(["c", "a", "b"]);
    expect(queue.takeNext()?.track.id).toBe("c");
  });

  it("addFront не добавляет сверх лимита", () => {
    const queue = new Queue(1);
    queue.add({ track: track("a"), requestedBy: "x" });
    expect(queue.addFront({ track: track("b"), requestedBy: "x" })).toBeNull();
    expect(queue.snapshot().map((q) => q.track.id)).toEqual(["a"]);
  });

  it("clear очищает и возвращает число треков", () => {
    const queue = new Queue(10);
    queue.add({ track: track("a"), requestedBy: "x" });
    queue.add({ track: track("b"), requestedBy: "x" });
    expect(queue.clear()).toBe(2);
    expect(queue.length).toBe(0);
    expect(queue.clear()).toBe(0);
  });

  it("moveAt переставляет трек и проверяет границы", () => {
    const queue = new Queue(10);
    queue.add({ track: track("a"), requestedBy: "x" });
    queue.add({ track: track("b"), requestedBy: "x" });
    queue.add({ track: track("c"), requestedBy: "x" });
    expect(queue.moveAt(3, 1)).toBe(true);
    expect(queue.snapshot().map((q) => q.track.id)).toEqual(["c", "a", "b"]);
    expect(queue.moveAt(1, 3)).toBe(true);
    expect(queue.snapshot().map((q) => q.track.id)).toEqual(["a", "b", "c"]);
    expect(queue.moveAt(2, 2)).toBe(true);
    expect(queue.moveAt(0, 1)).toBe(false);
    expect(queue.moveAt(1, 4)).toBe(false);
    expect(queue.moveAt(4, 1)).toBe(false);
  });
});
