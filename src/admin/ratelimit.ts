/** Простой in-memory token bucket с ограниченным числом ключей и TTL-очисткой. */
export class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; updatedAt: number }>();
  private readonly refillPerMs: number;

  constructor(
    private readonly capacity: number,
    private readonly windowMs: number,
    private readonly maxKeys = 5000,
  ) {
    this.refillPerMs = capacity / windowMs;
  }

  /** Пытается списать единицу лимита; при отказе возвращает Retry-After в секундах. */
  take(key: string, now = Date.now()): { allowed: true } | { allowed: false; retryAfterSec: number } {
    const existing = this.buckets.get(key);
    let tokens = this.capacity;
    if (existing !== undefined) {
      const elapsed = Math.max(0, now - existing.updatedAt);
      tokens = Math.min(this.capacity, existing.tokens + elapsed * this.refillPerMs);
    }
    this.buckets.delete(key);
    if (tokens < 1) {
      const retryAfterSec = Math.max(1, Math.ceil((1 - tokens) / this.refillPerMs / 1000));
      this.buckets.set(key, { tokens, updatedAt: now });
      this.enforceCap();
      return { allowed: false, retryAfterSec };
    }
    this.buckets.set(key, { tokens: tokens - 1, updatedAt: now });
    this.enforceCap();
    return { allowed: true };
  }

  private enforceCap(): void {
    if (this.buckets.size <= this.maxKeys) return;
    const now = Date.now();
    for (const [key, bucket] of this.buckets) {
      if (this.buckets.size <= this.maxKeys) break;
      if (now - bucket.updatedAt > this.windowMs) this.buckets.delete(key);
    }
    while (this.buckets.size > this.maxKeys) {
      const oldest = this.buckets.keys().next().value;
      if (oldest === undefined) break;
      this.buckets.delete(oldest);
    }
  }
}
