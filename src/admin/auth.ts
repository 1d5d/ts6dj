import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { normalizeIp } from "./net.js";

export const SESSION_COOKIE = "ts6dj_admin";
export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_FAILURES = 5;
const BLOCK_MS = 5 * 60 * 1000;
const FAILURE_WINDOW_MS = 10 * 60 * 1000;
const MAX_FAILURE_ENTRIES = 5000;
const MAX_SESSIONS = 200;
const GLOBAL_FAILURE_WINDOW_MS = 60 * 1000;
const GLOBAL_MAX_FAILURES = 100;

export type LoginResult =
  | { readonly ok: true; readonly token: string; readonly maxAgeSec: number }
  | {
      readonly ok: false;
      readonly status: 401 | 429;
      readonly error: string;
      readonly retryAfterSec?: number;
    };

export type PasswordCheckResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly status: 401 | 429;
      readonly error: string;
      readonly retryAfterSec?: number;
    };

interface FailureState {
  readonly count: number;
  readonly blockedUntil: number;
  readonly updatedAt: number;
}

/** Сравнение строк за постоянное время (хеши выравнивают длину). */
function safeEqual(provided: string, expected: string): boolean {
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (header === undefined) return result;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (name.length === 0) continue;
    try {
      result[name] = decodeURIComponent(value);
    } catch {
      // Битый процент в cookie не должен ронять запрос.
      result[name] = value;
    }
  }
  return result;
}

/**
 * Аутентификация админ-панели: один пользователь из env, сессии в памяти
 * (cookie HttpOnly + SameSite=Strict), ограничение попыток входа по IP.
 */
export class Auth {
  private readonly sessions = new Map<string, number>();
  private readonly failures = new Map<string, FailureState>();
  private readonly globalFailures: number[] = [];
  private readonly listeners = new Map<string, Set<() => void>>();

  onRevoke(token: string, callback: () => void): () => void {
    const group = this.listeners.get(token) ?? new Set();
    group.add(callback);
    this.listeners.set(token, group);
    return () => {
      group.delete(callback);
      if (!group.size) this.listeners.delete(token);
    };
  }

  private revoke(token: string): void {
    this.sessions.delete(token);
    for (const close of this.listeners.get(token) ?? []) close();
  }
  private lastPrune = 0;

  constructor(
    private readonly user: string,
    private readonly password: string,
    private readonly secure: boolean,
  ) {}

  login(login: string, password: string, ipRaw: string, now = Date.now()): LoginResult {
    const ip = normalizeIp(ipRaw);
    const locked = this.globalLimit(now) ?? this.locked(ip, now);
    if (locked !== null) return locked;
    const userOk = safeEqual(login, this.user);
    const passwordOk = safeEqual(password, this.password);
    if (!userOk || !passwordOk) {
      const failure = this.recordFailure(ip, now);
      if (failure !== null) return failure;
      return { ok: false, status: 401, error: "неверный логин или пароль" };
    }
    this.failures.delete(ip);
    this.prune(now);
    const token = randomBytes(32).toString("hex");
    while (this.sessions.size >= MAX_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      if (oldest === undefined) break;
      this.revoke(oldest);
    }
    this.sessions.set(token, now + SESSION_TTL_MS);
    return { ok: true, token, maxAgeSec: Math.floor(SESSION_TTL_MS / 1000) };
  }

  /** Проверка пароля для чувствительных действий (например, перезапуска). */
  verifyPassword(password: string, ipRaw: string, now = Date.now()): PasswordCheckResult {
    const ip = normalizeIp(ipRaw);
    const locked = this.globalLimit(now) ?? this.locked(ip, now);
    if (locked !== null) return locked;
    if (!safeEqual(password, this.password)) {
      const failure = this.recordFailure(ip, now);
      if (failure !== null) return failure;
      return { ok: false, status: 401, error: "неверный пароль" };
    }
    this.failures.delete(ip);
    this.prune(now);
    return { ok: true };
  }

  /** Возвращает валидный токен сессии из cookie или null. */
  authenticate(req: IncomingMessage, now = Date.now()): string | null {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (token === undefined || token.length === 0) return null;
    const expiresAt = this.sessions.get(token);
    if (expiresAt === undefined) return null;
    if (expiresAt <= now) {
      this.revoke(token);
      return null;
    }
    this.prune(now);
    return token;
  }

  remainingMs(token: string): number {
    return Math.max(0, (this.sessions.get(token) ?? 0) - Date.now());
  }

  logout(req: IncomingMessage): void {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (token !== undefined) this.revoke(token);
  }

  cookieHeader(token: string, maxAgeSec: number, secureOverride?: boolean): string {
    const parts = [
      `${SESSION_COOKIE}=${token}`,
      "HttpOnly",
      "SameSite=Strict",
      "Path=/",
      `Max-Age=${maxAgeSec}`,
    ];
    if (secureOverride ?? this.secure) parts.push("Secure");
    return parts.join("; ");
  }

  clearCookieHeader(secureOverride?: boolean): string {
    const parts = [`${SESSION_COOKIE}=`, "HttpOnly", "SameSite=Strict", "Path=/", "Max-Age=0"];
    if (secureOverride ?? this.secure) parts.push("Secure");
    return parts.join("; ");
  }

  /** Число записей о неудачах (для диагностики и тестов). */
  get failureEntries(): number {
    return this.failures.size;
  }

  private locked(ip: string, now: number): Extract<LoginResult, { ok: false }> | null {
    const state = this.failures.get(ip);
    if (state === undefined) return null;
    if (state.blockedUntil > 0) {
      if (state.blockedUntil > now) {
        return {
          ok: false,
          status: 429,
          error: "слишком много попыток входа, попробуйте позже",
          retryAfterSec: Math.ceil((state.blockedUntil - now) / 1000),
        };
      }
      this.failures.delete(ip);
      return null;
    }
    if (now - state.updatedAt > FAILURE_WINDOW_MS) {
      this.failures.delete(ip);
      return null;
    }
    return null;
  }

  private recordFailure(ip: string, now: number): Extract<LoginResult, { ok: false }> | null {
    const previous = this.failures.get(ip);
    const count = (previous?.count ?? 0) + 1;
    const blockedUntil = count >= MAX_FAILURES ? now + BLOCK_MS : 0;
    this.failures.delete(ip);
    this.failures.set(ip, { count, blockedUntil, updatedAt: now });
    this.enforceFailureCap();
    this.globalFailures.push(now);
    if (blockedUntil > 0) {
      return {
        ok: false,
        status: 429,
        error: "слишком много попыток входа, попробуйте позже",
        retryAfterSec: Math.ceil(BLOCK_MS / 1000),
      };
    }
    return null;
  }

  private globalLimit(now: number): Extract<LoginResult, { ok: false }> | null {
    while (this.globalFailures.length && this.globalFailures[0]! + GLOBAL_FAILURE_WINDOW_MS <= now) {
      this.globalFailures.shift();
    }
    if (this.globalFailures.length >= GLOBAL_MAX_FAILURES) {
      const oldest = this.globalFailures[0] ?? now;
      return {
        ok: false,
        status: 429,
        error: "слишком много попыток входа, попробуйте позже",
        retryAfterSec: Math.max(1, Math.ceil((oldest + GLOBAL_FAILURE_WINDOW_MS - now) / 1000)),
      };
    }
    return null;
  }

  private enforceFailureCap(): void {
    if (this.failures.size <= MAX_FAILURE_ENTRIES) return;
    const now = Date.now();
    for (const [ip, state] of this.failures) {
      if (this.failures.size <= MAX_FAILURE_ENTRIES) break;
      const expired =
        state.blockedUntil > 0
          ? state.blockedUntil <= now
          : now - state.updatedAt > FAILURE_WINDOW_MS;
      if (expired) this.failures.delete(ip);
    }
    while (this.failures.size > MAX_FAILURE_ENTRIES) {
      const oldest = this.failures.keys().next().value;
      if (oldest === undefined) break;
      this.failures.delete(oldest);
    }
  }

  private prune(now: number): void {
    if (now - this.lastPrune < 30_000) return;
    this.lastPrune = now;
    for (const [token, expiresAt] of this.sessions) {
      if (expiresAt <= now) this.revoke(token);
    }
    for (const [ip, state] of this.failures) {
      const expired =
        state.blockedUntil > 0
          ? state.blockedUntil <= now
          : now - state.updatedAt > FAILURE_WINDOW_MS;
      if (expired) this.failures.delete(ip);
    }
  }
}
