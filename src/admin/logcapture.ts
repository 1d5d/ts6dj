import { appendFileSync, chmodSync, renameSync, rmSync, statSync } from "node:fs";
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
  /** Максимальный размер файла до ротации, байт. */
  readonly maxBytes?: number;
  /** Сколько ротированных копий хранить (0 — только текущий файл). */
  readonly backups?: number;
}

type ConsoleMethod = "log" | "info" | "debug" | "warn" | "error";
type ConsoleFn = (...args: unknown[]) => void;

const MAX_TEXT_LENGTH = 8000;
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_BACKUPS = 5;
/** Окно и лимит повторов одинаковых подряд строк (защита от флуда лога). */
const REPEAT_WINDOW_MS = 5_000;
const REPEAT_LIMIT = 5;

/**
 * Перехватывает console.* и складывает строки в кольцевой буфер (для панели),
 * опционально дублирует в файл с ротацией. Оригинальный вывод в stdout/stderr сохраняется.
 */
function sanitize(text: string): string {
  return text.replace(/https?:\/\/[^\s]+/gi, "[URL]")
    .replace(/((?:authorization|password|cookie|token|secret|signature)\s*[:=]\s*)[^\r\n]+/gi, "$1[скрыто]");
}

export class LogCapture {
  readonly generation = crypto.randomUUID();
  private readonly maxLines: number;
  private readonly file: string | undefined;
  private readonly maxBytes: number;
  private readonly backups: number;
  private readonly lines: LogLine[] = [];
  private readonly listeners = new Set<(line: LogLine) => void>();
  private readonly original = new Map<ConsoleMethod, ConsoleFn>();
  private nextId = 1;
  private installed = false;
  private fileBroken = false;
  private fileSize: number | null = null;
  private lastKey: string | undefined;
  private lastLevel: LogLine["level"] = "info";
  private lastWindowStart = 0;
  private repeatCount = 0;
  private suppressedRepeats = 0;

  constructor(options: LogCaptureOptions = {}) {
    this.maxLines = Math.max(100, options.maxLines ?? 2000);
    this.file = options.file;
    this.maxBytes = Math.max(1024, options.maxBytes ?? DEFAULT_MAX_BYTES);
    this.backups = Math.max(0, Math.floor(options.backups ?? DEFAULT_BACKUPS));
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
        const message = sanitize(format(...args));
        original(message);
        this.record(level, [message]);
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
    let text = sanitize(format(...args));
    if (text.length > MAX_TEXT_LENGTH) text = `${text.slice(0, MAX_TEXT_LENGTH)}…`;
    const now = Date.now();
    const key = `${level}\0${text}`;
    if (key === this.lastKey && now - this.lastWindowStart < REPEAT_WINDOW_MS) {
      this.repeatCount++;
      if (this.repeatCount > REPEAT_LIMIT) {
        this.suppressedRepeats++;
        return;
      }
    } else {
      this.flushSuppressed();
      this.lastKey = key;
      this.lastLevel = level;
      this.lastWindowStart = now;
      this.repeatCount = 1;
    }
    this.append(level, text);
  }

  private flushSuppressed(): void {
    if (this.suppressedRepeats === 0) return;
    const count = this.suppressedRepeats;
    this.suppressedRepeats = 0;
    this.append(this.lastLevel, `… повторено ещё ${count} раз(а)`);
  }

  private append(level: LogLine["level"], text: string): void {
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
    const file = this.file;
    const data = `${line.ts} [${line.level}] ${line.text}\n`;
    const bytes = Buffer.byteLength(data);
    try {
      if (this.fileSize === null) {
        try {
          this.fileSize = statSync(file).size;
          chmodSync(file, 0o600);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") this.fileSize = 0;
          else throw error;
        }
      }
      if (this.fileSize > 0 && this.fileSize + bytes > this.maxBytes) {
        this.rotate();
        this.fileSize = 0;
      }
      appendFileSync(file, data, { mode: 0o600 });
      this.fileSize += bytes;
    } catch (error) {
      this.fileBroken = true;
      this.original.get("error")?.(`[log] Не удалось писать в ${file}:`, (error as Error).message);
    }
  }

  private rotate(): void {
    const file = this.file;
    if (file === undefined) return;
    if (this.backups === 0) {
      rmSync(file, { force: true });
      return;
    }
    const oldest = `${file}.${this.backups}`;
    rmSync(oldest, { force: true });
    for (let index = this.backups - 1; index >= 1; index--) {
      try {
        renameSync(`${file}.${index}`, `${file}.${index + 1}`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    try {
      renameSync(file, `${file}.1`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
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
