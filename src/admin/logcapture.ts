import { appendFileSync } from "node:fs";
import { format } from "node:util";

export interface LogLine {
  readonly id: number;
  readonly ts: string;
  readonly level: "info" | "warn" | "error";
  readonly text: string;
}

export interface LogCaptureOptions {
  /** Сколько последних строк держать в кольцевом буфере. */
  readonly maxLines?: number;
  /** Файл для дублирования логов (если задан). */
  readonly file?: string | undefined;
}

type ConsoleMethod = "log" | "info" | "debug" | "warn" | "error";
type ConsoleFn = (...args: unknown[]) => void;

const MAX_TEXT_LENGTH = 8000;

/**
 * Перехватывает console.* и складывает строки в кольцевой буфер (для панели),
 * опционально дублирует в файл. Оригинальный вывод в stdout/stderr сохраняется.
 */
export class LogCapture {
  private readonly maxLines: number;
  private readonly file: string | undefined;
  private readonly lines: LogLine[] = [];
  private readonly listeners = new Set<(line: LogLine) => void>();
  private readonly original = new Map<ConsoleMethod, ConsoleFn>();
  private nextId = 1;
  private installed = false;
  private fileBroken = false;

  constructor(options: LogCaptureOptions = {}) {
    this.maxLines = Math.max(100, options.maxLines ?? 2000);
    this.file = options.file;
  }

  install(): void {
    if (this.installed) return;
    this.installed = true;
    const methods: ReadonlyArray<readonly [ConsoleMethod, LogLine["level"]]> = [
      ["log", "info"],
      ["info", "info"],
      ["debug", "info"],
      ["warn", "warn"],
      ["error", "error"],
    ];
    const target = console as unknown as Record<ConsoleMethod, ConsoleFn>;
    for (const [method, level] of methods) {
      const original = target[method].bind(console);
      this.original.set(method, original);
      target[method] = (...args: unknown[]) => {
        original(...args);
        this.record(level, args);
      };
    }
  }

  uninstall(): void {
    if (!this.installed) return;
    this.installed = false;
    const target = console as unknown as Record<ConsoleMethod, ConsoleFn>;
    for (const [method, original] of this.original) target[method] = original;
    this.original.clear();
  }

  /** Добавляет строку в буфер (публичный — для тестов и прямых вызовов). */
  record(level: LogLine["level"], args: readonly unknown[]): void {
    let text = format(...args);
    if (text.length > MAX_TEXT_LENGTH) text = `${text.slice(0, MAX_TEXT_LENGTH)}…`;
    const line: LogLine = { id: this.nextId++, ts: new Date().toISOString(), level, text };
    this.lines.push(line);
    if (this.lines.length > this.maxLines) this.lines.splice(0, this.lines.length - this.maxLines);
    this.writeFile(line);
    for (const listener of this.listeners) {
      try {
        listener(line);
      } catch {
        // ошибка подписчика не должна ломать логирование
      }
    }
  }

  private writeFile(line: LogLine): void {
    if (this.file === undefined || this.fileBroken) return;
    try {
      appendFileSync(this.file, `${line.ts} [${line.level}] ${line.text}\n`);
    } catch (error) {
      this.fileBroken = true;
      this.original.get("error")?.(`[log] Не удалось писать в ${this.file}:`, (error as Error).message);
    }
  }

  /** Строки с id больше sinceId (последние limit). */
  snapshot(sinceId = 0, limit = this.maxLines): LogLine[] {
    return this.lines.filter((line) => line.id > sinceId).slice(-limit);
  }

  subscribe(listener: (line: LogLine) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  get size(): number {
    return this.lines.length;
  }

  /** Следующий id, который получит новая строка. */
  get nextLineId(): number {
    return this.nextId;
  }
}
