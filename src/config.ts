/**
 * Конфигурация бота из переменных окружения (файл .env подхватывается
 * через `node --env-file-if-exists=.env`, см. скрипты в package.json).
 */

import {
  DEFAULT_VINYL_MODE,
  VINYL_MODES,
  isVinylMode,
  type VinylMode,
} from "./ts/avatarModes.js";

function str(name: string, fallback?: string): string {
  const value = process.env[name];
  if (value !== undefined && value !== "") return value;
  if (fallback !== undefined) return fallback;
  throw new Error(`Не задана обязательная переменная окружения ${name}`);
}

function int(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = /^-?\d+$/.test(raw) ? Number(raw) : NaN;
  if (Number.isNaN(value) || value < min || value > max) {
    throw new Error(`${name}: ожидалось целое число от ${min} до ${max}, получено «${raw}»`);
  }
  return value;
}

function bool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  if (/^(1|true|yes)$/i.test(raw)) return true;
  if (/^(0|false|no)$/i.test(raw)) return false;
  throw new Error(`${name}: ожидалось 1 или 0, true или false, yes или no`);
}

function vinylMode(name: string, fallback: VinylMode): VinylMode {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  if (!isVinylMode(raw)) {
    throw new Error(`${name}: ожидалось одно из ${VINYL_MODES.join(", ")}, получено «${raw}»`);
  }
  return raw;
}

function list(name: string): string[] {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return [];
  return raw
    .split(/[,\s]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

function httpOrigin(name: string): string | undefined {
  const raw = process.env[name]?.trim();
  if (raw === undefined || raw === "") return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("unsupported protocol");
    }
    return parsed.origin;
  } catch {
    throw new Error(`${name}: ожидался URL вида https://admin.example.com, получено «${raw}»`);
  }
}

export interface Config {
  /** Адрес сервера, можно с портом: ts.example.com или ts.example.com:9987 */
  readonly host: string;
  /** Пароль виртуального сервера, если есть */
  readonly serverPassword: string | undefined;
  /** Имя канала, в который бот входит при подключении */
  readonly chatAccess?: "friends" | "public";
  readonly moderatorUIDs?: readonly string[];
  readonly djUIDs?: readonly string[];
  readonly channel: string;
  /** Пароль канала, если есть */
  readonly channelPassword: string | undefined;
  /** Привилегий-ключ, потратится при первом заходе (выдаёт права боту) */
  readonly privilegeKey: string | undefined;
  /** Ник бота */
  readonly nickname: string;
  /** Префикс команд в чате */
  readonly prefix: string;
  /** Громкость по умолчанию, % */
  readonly defaultVolume: number;
  /** Максимальная громкость, % */
  readonly volumeMax: number;
  /** Сколько результатов показывает !search */
  readonly searchResults: number;
  /** Максимум треков в очереди */
  readonly queueMax: number;
  /** Максимум треков в одном плейлисте */
  readonly playlistMax: number;
  /** Каталог для данных (identity бота) */
  readonly dataDir: string;
  /** Каталог кэша скачанных треков */
  readonly cacheDir: string;
  /** Максимальный размер кэша треков, байт */
  readonly cacheMaxBytes: number;
  /** Показывать текущий трек в нике бота */
  readonly showStatus: boolean;
  /** Ставить паузу, когда в канале никого, кроме бота */
  readonly autoPause: boolean;
  /** Радио: играть рекомендации после конца очереди */
  readonly radioEnabled: boolean;
  /** Радио: сколько рекомендованных треков добавлять за раз */
  readonly radioTracks: number;
  /** Радио: размер истории недавних треков (против повторов) */
  readonly radioHistory: number;
  /** Пользователь админ-панели (панель включена, только если заданы user и password) */
  readonly adminUser: string | undefined;
  /** Пароль админ-панели */
  readonly adminPassword: string | undefined;
  /** Панель включена */
  readonly adminEnabled: boolean;
  /** Адрес, на котором слушает админ-панель */
  readonly adminBind: string;
  /** Порт админ-панели */
  readonly adminPort: number;
  /** Путь к TLS-сертификату (PEM); вместе с ключом включает HTTPS */
  readonly adminTlsCert: string | undefined;
  /** Путь к TLS-ключу (PEM) */
  readonly adminTlsKey: string | undefined;
  /** IP/CIDR доверенных reverse-proxy для X-Forwarded-For/Proto */
  readonly adminTrustedProxies: readonly string[];
  /** Панель работает за reverse-proxy (TLS терминирует прокси) */
  readonly adminBehindProxy: boolean;
  /** Публичный origin панели (https://admin.example.com) для Origin/HSTS */
  readonly adminPublicOrigin: string | undefined;
  /** Явно разрешить небезопасный bind (нужно для Docker publish на loopback) */
  readonly adminAllowInsecure: boolean;
  /** Разрешить эндпоинт перезапуска (всё равно требует пароль) */
  readonly adminAllowRestart: boolean;
  /** Файл, в который дублируются логи (если задан) */
  readonly logFile: string | undefined;
  /** Максимальный размер файла лога до ротации, байт */
  readonly logMaxBytes: number;
  /** Сколько ротированных копий лога хранить */
  readonly logBackups: number;
  /** Адрес сервиса vinyl-preview для аватарки-пластинки (если задан) */
  readonly vinylPreviewUrl: string | undefined;
  /** Свой файл дефолтной аватарки; undefined — встроенный assets/avatar-default.png */
  readonly avatarDefaultFile: string | undefined;
  /** Ставить ли превью текущего трека (false — всегда дефолтная аватарка) */
  readonly avatarNowPlaying: boolean;
  /** Использовать ли vinyl-preview при заданном URL */
  readonly avatarVinylEnabled: boolean;
  /** Начальный режим пластинки, если в админке ещё не выбран */
  readonly avatarVinylMode: VinylMode;
}

export function loadConfig(): Config {
  const chatAccess = str("CHAT_ACCESS", "friends");
  if (chatAccess !== "friends" && chatAccess !== "public") throw new Error("CHAT_ACCESS: friends или public");
  const volumeMax = int("VOLUME_MAX", 150, 50, 300);
  const adminUser = process.env.ADMIN_USER || undefined;
  const adminPassword = process.env.ADMIN_PASSWORD || undefined;
  return {
    host: str("TS_HOST"),
    serverPassword: process.env.TS_SERVER_PASSWORD || undefined,
    channel: str("TS_CHANNEL", "Музыка"),
    channelPassword: process.env.TS_CHANNEL_PASSWORD || undefined,
    privilegeKey: process.env.TS_PRIVILEGE_KEY || undefined,
    nickname: str("TS_NICKNAME", "ts6dj"),
    prefix: str("COMMAND_PREFIX", "!"),
    defaultVolume: int("DEFAULT_VOLUME", Math.min(80, volumeMax), 0, volumeMax),
    volumeMax,
    chatAccess,
    moderatorUIDs: list("MODERATOR_UIDS"),
    djUIDs: list("DJ_UIDS"),
    searchResults: int("SEARCH_RESULTS", 5, 1, 10),
    queueMax: int("QUEUE_MAX", 200, 1, 1000),
    playlistMax: int("PLAYLIST_MAX", 100, 1, 500),
    dataDir: str("DATA_DIR", "./data"),
    cacheDir: str("CACHE_DIR", `${str("DATA_DIR", "./data")}/cache`),
    cacheMaxBytes: int("CACHE_MAX_MB", 512, 16, 8192) * 1024 * 1024,
    showStatus: bool("SHOW_STATUS", true),
    autoPause: bool("AUTO_PAUSE", true),
    radioEnabled: bool("RADIO_ENABLED", true),
    radioTracks: int("RADIO_TRACKS", 3, 1, 10),
    radioHistory: int("RADIO_HISTORY", 30, 5, 200),
    adminUser,
    adminPassword,
    adminEnabled: adminUser !== undefined && adminPassword !== undefined,
    adminBind: str("ADMIN_BIND", "127.0.0.1"),
    adminPort: int("ADMIN_PORT", 8080, 1, 65535),
    adminTlsCert: process.env.ADMIN_TLS_CERT || undefined,
    adminTlsKey: process.env.ADMIN_TLS_KEY || undefined,
    adminTrustedProxies: list("ADMIN_TRUSTED_PROXIES"),
    adminBehindProxy: bool("ADMIN_BEHIND_PROXY", false),
    adminPublicOrigin: httpOrigin("ADMIN_PUBLIC_ORIGIN"),
    adminAllowInsecure: bool("ADMIN_ALLOW_INSECURE", false),
    adminAllowRestart: bool("ADMIN_ALLOW_RESTART", true),
    logFile: process.env.LOG_FILE || undefined,
    logMaxBytes: int("LOG_MAX_MB", 10, 1, 1024) * 1024 * 1024,
    logBackups: int("LOG_BACKUPS", 5, 0, 50),
    vinylPreviewUrl: process.env.VINYL_PREVIEW_URL || undefined,
    avatarDefaultFile: process.env.AVATAR_DEFAULT_FILE || undefined,
    avatarNowPlaying: bool("AVATAR_NOW_PLAYING", true),
    avatarVinylEnabled: bool("AVATAR_VINYL_ENABLED", true),
    avatarVinylMode: vinylMode("AVATAR_VINYL_MODE", DEFAULT_VINYL_MODE),
  };
}
