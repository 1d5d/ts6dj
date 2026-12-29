import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

export const SESSION_COOKIE = "ts6dj_admin";
export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_FAILURES = 5;
const BLOCK_MS = 5 * 60 * 1000;

export type LoginResult =
  | { readonly ok: true; readonly token: string; readonly maxAgeSec: number }
  | {
      readonly ok: false;
      readonly status: 401 | 429;
      readonly error: string;
      readonly retryAfterSec?: number;
    };

/** Сравнение строк за постоянное время (хеши выравнивают длину). */
function safeEqual(provided: string, expected: string): boolean {
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

function parseCookies(header: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (header === undefined) return result;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (name.length > 0) result[name] = decodeURIComponent(value);
  }
  return result;
}

/**
 * Аутентификация админ-панели: один пользователь из env, сессии в памяти
 * (cookie HttpOnly + SameSite=Strict), ограничение попыток входа по IP.
 */
export class Auth {
  private readonly sessions = new Map<string, number>();
  private readonly failures = new Map<string, { count: number; blockedUntil: number }>();

  constructor(
    private readonly user: string,
    private readonly password: string,
    private readonly secure: boolean,
  ) {}

  login(login: string, password: string, ip: string, now = Date.now()): LoginResult {
    const state = this.failures.get(ip);
    if (state !== undefined && state.blockedUntil > now) {
      return {
        ok: false,
        status: 429,
        error: "слишком много попыток входа, попробуйте позже",
        retryAfterSec: Math.ceil((state.blockedUntil - now) / 1000),
      };
    }
    const userOk = safeEqual(login, this.user);
    const passwordOk = safeEqual(password, this.password);
    if (!userOk || !passwordOk) {
      const previous =
        state !== undefined && state.blockedUntil !== 0 && state.blockedUntil <= now ? 0 : (state?.count ?? 0);
      const count = previous + 1;
      if (count >= MAX_FAILURES) {
        const blockedUntil = now + BLOCK_MS;
        this.failures.set(ip, { count, blockedUntil });
        return {
          ok: false,
          status: 429,
          error: "слишком много попыток входа, попробуйте позже",
          retryAfterSec: Math.ceil(BLOCK_MS / 1000),
        };
      }
      this.failures.set(ip, { count, blockedUntil: 0 });
      return { ok: false, status: 401, error: "неверный логин или пароль" };
    }
    this.failures.delete(ip);
    this.prune(now);
    const token = randomBytes(32).toString("hex");
    this.sessions.set(token, now + SESSION_TTL_MS);
    return { ok: true, token, maxAgeSec: Math.floor(SESSION_TTL_MS / 1000) };
  }

  /** Возвращает валидный токен сессии из cookie или null. */
  authenticate(req: IncomingMessage, now = Date.now()): string | null {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (token === undefined || token.length === 0) return null;
    const expiresAt = this.sessions.get(token);
    if (expiresAt === undefined) return null;
    if (expiresAt <= now) {
      this.sessions.delete(token);
      return null;
    }
    return token;
  }

  logout(req: IncomingMessage): void {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (token !== undefined) this.sessions.delete(token);
  }

  cookieHeader(token: string, maxAgeSec: number): string {
    const parts = [
      `${SESSION_COOKIE}=${token}`,
      "HttpOnly",
      "SameSite=Strict",
      "Path=/",
      `Max-Age=${maxAgeSec}`,
    ];
    if (this.secure) parts.push("Secure");
    return parts.join("; ");
  }

  clearCookieHeader(): string {
    const parts = [`${SESSION_COOKIE}=`, "HttpOnly", "SameSite=Strict", "Path=/", "Max-Age=0"];
    if (this.secure) parts.push("Secure");
    return parts.join("; ");
  }

  private prune(now: number): void {
    for (const [token, expiresAt] of this.sessions) {
      if (expiresAt <= now) this.sessions.delete(token);
    }
    for (const [ip, state] of this.failures) {
      if (state.blockedUntil !== 0 && state.blockedUntil <= now) this.failures.delete(ip);
    }
  }
}
