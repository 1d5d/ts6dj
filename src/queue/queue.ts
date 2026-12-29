import type { TrackInfo } from "../audio/ytdlp.js";

/** Трек в очереди. */
export interface QueuedTrack {
  readonly track: TrackInfo;
  /** Кто попросил: ник в момент добавления. */
  readonly requestedBy: string;
  /** UID просившего (если известен). */
  readonly requestedByUID?: string | undefined;
}

/**
 * FIFO-очередь треков с ограничением размера.
 * Выделена в класс без побочных эффектов — покрыта юнит-тестами.
 */
export class Queue {
  private items: QueuedTrack[] = [];

  constructor(private readonly maxSize: number) {}

  get length(): number {
    return this.items.length;
  }

  get isFull(): boolean {
    return this.items.length >= this.maxSize;
  }

  /**
   * Добавляет трек в конец. Возвращает позицию (1-based), либо null, если очередь полна.
   */
  add(item: QueuedTrack): number | null {
    if (this.isFull) return null;
    this.items.push(item);
    return this.items.length;
  }

  /**
   * Добавляет трек в начало очереди (ближайшим к текущему).
   * Возвращает позицию (1-based), либо null, если очередь полна.
   */
  addFront(item: QueuedTrack): number | null {
    if (this.isFull) return null;
    this.items.unshift(item);
    return 1;
  }

  /** Забирает следующий трек или null. */
  takeNext(): QueuedTrack | null {
    return this.items.shift() ?? null;
  }

  /** Убирает трек по позиции (1-based). Возвращает убранный трек или null. */
  removeAt(position: number): QueuedTrack | null {
    const index = position - 1;
    if (index < 0 || index >= this.items.length) return null;
    const [removed] = this.items.splice(index, 1);
    return removed ?? null;
  }

  /** Очищает очередь, возвращает число убранных треков. */
  clear(): number {
    const count = this.items.length;
    this.items = [];
    return count;
  }

  /** Снимок очереди: 1-based позиции. */
  snapshot(): readonly QueuedTrack[] {
    return [...this.items];
  }
}
