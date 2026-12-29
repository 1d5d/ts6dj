import { describe, expect, it } from "vitest";
import type { IncomingMessage } from "node:http";
import { isHttpsRequest, isTrustedProxy, normalizeIp, resolveClientIp } from "../src/admin/net.js";
import { RateLimiter } from "../src/admin/ratelimit.js";

function fakeReq(remote: string, headers: Record<string, string> = {}): IncomingMessage {
  return {
    socket: { remoteAddress: remote },
    headers,
  } as unknown as IncomingMessage;
}

describe("admin/net: IP и доверенные прокси", () => {
  it("нормализует IPv4-mapped IPv6, скобки и zone-id", () => {
    expect(normalizeIp("::ffff:127.0.0.1")).toBe("127.0.0.1");
    expect(normalizeIp("[::1]")).toBe("::1");
    expect(normalizeIp("fe80::1%eth0")).toBe("fe80::1");
    expect(normalizeIp(undefined)).toBe("unknown");
  });

  it("проверяет вхождение в IPv4/IPv6 CIDR и одиночный IP", () => {
    expect(isTrustedProxy("172.30.0.5", ["172.30.0.0/24"])).toBe(true);
    expect(isTrustedProxy("172.30.1.5", ["172.30.0.0/24"])).toBe(false);
    expect(isTrustedProxy("127.0.0.1", ["127.0.0.1"])).toBe(true);
    expect(isTrustedProxy("::1", ["::1/128"])).toBe(true);
    expect(isTrustedProxy("127.0.0.1", [])).toBe(false);
  });

  it("принимает X-Forwarded-For только от доверенного прокси и идёт справа налево", () => {
    const spoofed = fakeReq("203.0.113.9", { "x-forwarded-for": "1.2.3.4" });
    expect(resolveClientIp(spoofed, ["172.30.0.0/24"])).toBe("203.0.113.9");

    const viaProxy = fakeReq("172.30.0.2", { "x-forwarded-for": "1.2.3.4, 10.0.0.7" });
    expect(resolveClientIp(viaProxy, ["172.30.0.0/24"])).toBe("10.0.0.7");

    const chained = fakeReq("172.30.0.2", { "x-forwarded-for": "198.51.100.1, 172.30.0.3" });
    expect(resolveClientIp(chained, ["172.30.0.0/24"])).toBe("198.51.100.1");
  });

  it("доверяет X-Forwarded-Proto только от доверенного прокси", () => {
    const direct = fakeReq("203.0.113.9", { "x-forwarded-proto": "https" });
    expect(isHttpsRequest(direct, false, ["172.30.0.0/24"])).toBe(false);
    const proxied = fakeReq("172.30.0.2", { "x-forwarded-proto": "https" });
    expect(isHttpsRequest(proxied, false, ["172.30.0.0/24"])).toBe(true);
    expect(isHttpsRequest(proxied, true, [])).toBe(true);
  });
});

describe("admin/ratelimit: token bucket", () => {
  it("ограничивает частоту и восстанавливает токены", () => {
    const limiter = new RateLimiter(2, 1000);
    expect(limiter.take("a", 0).allowed).toBe(true);
    expect(limiter.take("a", 0).allowed).toBe(true);
    const blocked = limiter.take("a", 0);
    expect(blocked.allowed).toBe(false);
    if (!blocked.allowed) expect(blocked.retryAfterSec).toBeGreaterThanOrEqual(1);
    expect(limiter.take("a", 1000).allowed).toBe(true);
    expect(limiter.take("b", 0).allowed).toBe(true);
  });

  it("ограничивает число ключей", () => {
    const limiter = new RateLimiter(1, 1000, 3);
    for (let i = 0; i < 10; i++) limiter.take(`k${i}`, 0);
    const fresh = limiter.take("fresh", 0);
    expect(fresh.allowed).toBe(true);
  });
});
