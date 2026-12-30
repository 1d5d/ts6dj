import type { Client } from "@honeybbq/teamspeak/client";
import {
  applyDefaultAvatar,
  applyTrackAvatar,
  clearBotAvatar,
  getVinylMode,
  setVinylMode,
  type AvatarPreview,
  type AvatarSource,
  type VinylMode,
} from "./ts/avatar.js";

export type VinylStatus = "disabled" | "unknown" | "ok" | "unavailable";

export interface AvatarRuntimeStatus {
  readonly vinylStatus: VinylStatus;
  readonly lastError: string | null;
}

export interface AvatarModeChangeResult {
  readonly mode: VinylMode;
  readonly regenerated: boolean;
  readonly source: AvatarSource | null;
  readonly warning: string | null;
}

export interface AvatarManagerOptions {
  /** Адрес sidecar; undefined — vinyl-preview отключён. */
  readonly vinylPreviewUrl: string | undefined;
  /** Ставить ли превью текущего трека (false — всегда стандартная аватарка). */
  readonly nowPlaying: boolean;
  readonly getClient: () => Client | null;
  readonly getCurrentTrackId: () => string | null;
}

interface ApplyOutcome {
  /** Ключ фактически применённой аватарки: id трека, null — стандартная, undefined — неизвестно/очищено. */
  readonly appliedKey: string | null | undefined;
  readonly warning: string | null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Управляет аватаркой бота: дедуплицирует запросы, откатывается на стандартную
 * при любом сбое, хранит последнее превью и статус vinyl-preview.
 */
export class AvatarManager {
  private readonly options: AvatarManagerOptions;
  private running = false;
  private wanted: string | null = null;
  private hasWanted = false;
  private lastKnown = false;
  private lastKey: string | null = null;
  private lastWarning: string | null = null;
  private revision = 0;
  private preview: AvatarPreview | null = null;
  private previewVersion = 0;
  private vinylStatus: VinylStatus;
  private lastError: string | null = null;
  private readonly waiters: Array<() => void> = [];

  constructor(options: AvatarManagerOptions) {
    this.options = options;
    this.vinylStatus = options.vinylPreviewUrl === undefined ? "disabled" : "unknown";
  }

  getPreview(): AvatarPreview | null {
    return this.preview;
  }

  getStatus(): AvatarRuntimeStatus {
    return { vinylStatus: this.vinylStatus, lastError: this.lastError };
  }

  /** Сбрасывает запомненное состояние (например, после реконнекта к TS). */
  invalidate(): void {
    this.revision++;
    this.lastKnown = false;
  }

  private setPreview(next: Omit<AvatarPreview, "version"> | null): void {
    this.preview =
      next === null ? null : { ...next, version: ++this.previewVersion };
  }

  private effectiveTarget(id: string | null): string | null {
    if (id === null || id.length === 0 || !this.options.nowPlaying) return null;
    return id;
  }

  request(trackId: string | null): Promise<void> {
    return new Promise((resolve) => {
      if (this.wanted !== trackId) this.revision++;
      this.wanted = trackId;
      this.hasWanted = true;
      this.waiters.push(resolve);
      if (this.running) return;
      this.running = true;
      void (async () => {
        try {
          while (this.hasWanted) {
            const raw = this.wanted;
            this.hasWanted = false;
            const target = this.effectiveTarget(raw);
            if (this.lastKnown && this.lastKey === target) continue;
            const client = this.options.getClient();
            if (client === null) continue;
            const revision = this.revision;
            try {
              const outcome = await this.applyAvatar(client, target);
              if (revision === this.revision) {
                this.lastWarning = outcome.warning;
                if (outcome.appliedKey !== undefined) {
                  this.lastKey = outcome.appliedKey;
                  this.lastKnown = true;
                } else {
                  this.lastKnown = false;
                }
              }
            } catch (error) {
              const message = errorMessage(error);
              this.lastError = message;
              if (revision === this.revision) this.lastKnown = false;
              console.warn("[avatar] Не удалось обновить аватар:", message);
            }
          }
        } finally {
          this.running = false;
          const waiters = this.waiters.splice(0);
          for (const wake of waiters) wake();
        }
      })();
    });
  }

  async changeMode(mode: VinylMode): Promise<AvatarModeChangeResult> {
    setVinylMode(mode);
    this.revision++;
    this.lastKnown = false;
    const trackId = this.options.getCurrentTrackId();
    if (trackId === null || trackId.length === 0 || !this.options.nowPlaying) {
      return {
        mode,
        regenerated: false,
        source: this.preview?.source ?? null,
        warning: null,
      };
    }
    this.lastWarning = null;
    await this.request(trackId);
    return {
      mode,
      regenerated: this.lastKnown && this.lastKey === trackId,
      source: this.preview?.source ?? null,
      warning: this.lastWarning,
    };
  }

  private async applyAvatar(client: Client, target: string | null): Promise<ApplyOutcome> {
    if (target === null) {
      const reason = this.options.nowPlaying
        ? "трек не играет"
        : "превью трека выключено";
      return this.applyDefault(client, reason);
    }

    const revision = this.revision;
    const mode = getVinylMode();
    let result;
    try {
      result = await applyTrackAvatar(client, target, {
        vinylPreviewUrl: this.options.vinylPreviewUrl,
        vinylMode: mode,
        isCurrent: () => this.revision === revision && this.wanted === target,
      });
    } catch (error) {
      if (revision !== this.revision) return { appliedKey: undefined, warning: null };
      const message = errorMessage(error);
      this.lastError = message;
      console.warn(
        `[avatar] Не удалось поставить превью ${target}: ${message}; ставлю стандартную`,
      );
      return this.applyDefault(client, `ошибка превью ${target}`);
    }

    if (this.revision !== revision || this.wanted !== target) return { appliedKey: undefined, warning: null };
    if (result === null) {
      this.lastError = `превью ${target} не найдено`;
      console.warn(`[avatar] Превью для ${target} не найдено — ставлю стандартную`);
      return this.applyDefault(client, `превью ${target} не найдено`);
    }

    let warning: string | null = null;
    if (this.options.vinylPreviewUrl !== undefined) {
      if (result.source === "vinyl") {
        this.vinylStatus = "ok";
        this.lastError = null;
      } else {
        this.vinylStatus = "unavailable";
        const reason = result.vinylError ?? "vinyl-preview недоступен";
        this.lastError = reason;
        warning = `${reason}; использовано обычное превью трека`;
      }
    }

    this.setPreview({
      trackId: target,
      source: result.source,
      mode: result.source === "vinyl" ? mode : null,
      contentType: result.contentType,
      bytes: result.bytes,
      data: result.data,
    });
    const modeSuffix = result.source === "vinyl" ? ` · mode ${mode}` : "";
    console.log(
      `[avatar] Аватар: ${target} · ${result.source}${modeSuffix} · ${result.transport} · ${result.bytes} Б · md5 ${result.md5.slice(0, 8)}`,
    );
    return { appliedKey: target, warning };
  }

  private async applyDefault(client: Client, reason: string): Promise<ApplyOutcome> {
    let unavailable = false;
    try {
      const result = await applyDefaultAvatar(client);
      if (result !== null) {
        this.setPreview({
          trackId: null,
          source: "default",
          mode: null,
          contentType: result.contentType,
          bytes: result.bytes,
          data: result.data,
        });
        console.log(
          `[avatar] Аватар: стандартная (${reason}) · ${result.transport} · ${result.bytes} Б · md5 ${result.md5.slice(0, 8)}`,
        );
        return {
          appliedKey: null,
          warning: this.options.nowPlaying ? `${reason}; используется стандартная аватарка` : null,
        };
      }
      unavailable = true;
    } catch (error) {
      this.lastError = errorMessage(error);
      console.warn(
        `[avatar] Не удалось поставить стандартную аватарку (${reason}):`,
        this.lastError,
      );
    }
    if (unavailable) this.lastError = "стандартная аватарка недоступна";

    try {
      const transport = await clearBotAvatar(client);
      this.setPreview(null);
      console.warn(
        `[avatar] ${reason}; стандартная аватарка недоступна — аватар очищен (${transport})`,
      );
      return { appliedKey: undefined, warning: null };
    } catch (error) {
      const message = errorMessage(error);
      this.lastError = message;
      this.setPreview(null);
      console.warn(
        `[avatar] ${reason}; не удалось поставить стандартную аватарку или очистить аватар:`,
        message,
      );
      return { appliedKey: undefined, warning: null };
    }
  }
}
