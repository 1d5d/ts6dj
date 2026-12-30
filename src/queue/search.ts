import type { TrackInfo } from "../audio/ytdlp.js";

interface SearchSession {
  readonly results: readonly TrackInfo[];
  readonly expiresAt: number;
}

const SESSION_TTL_MS = 5 * 60_000;

/**
 * Сессии поиска «!search → !play 3»: у каждого пользователя свои результаты,
 * живут 5 минут. Тоже без побочных эффектов — покрыта юнит-тестами.
 */
export class SearchSessions {
  private readonly sessions = new Map<string, SearchSession>();

  constructor(private readonly ttlMs = SESSION_TTL_MS) {}

  clear(): void {
    this.sessions.clear();
  }

  save(uid: string, results: readonly TrackInfo[]): void {
    for (const [key, session] of this.sessions) {
      if (session.expiresAt <= Date.now()) this.sessions.delete(key);
    }
    this.sessions.delete(uid);
    if (this.sessions.size >= 512) this.sessions.delete(this.sessions.keys().next().value!);
    this.sessions.set(uid, { results, expiresAt: Date.now() + this.ttlMs });
  }

  /** Выбор результата по номеру (1-based). null — сессии нет, устарела или номер вне диапазона. */
  pick(uid: string, position: number): TrackInfo | null {
    const session = this.sessions.get(uid);
    if (session === undefined) return null;
    if (Date.now() > session.expiresAt) {
      this.sessions.delete(uid);
      return null;
    }
    const track = session.results[position - 1];
    if (track === undefined) return null;
    this.sessions.delete(uid); // выбор одноразовый
    return track;
  }

  /** Есть ли у пользователя живая сессия поиска. */
  hasActive(uid: string): boolean {
    const session = this.sessions.get(uid);
    if (session === undefined) return false;
    if (Date.now() > session.expiresAt) {
      this.sessions.delete(uid);
      return false;
    }
    return true;
  }
}
