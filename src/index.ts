import { handleChatMessage, type ChatRouterDeps } from "./ts/chat.js";
import { connectBot } from "./ts/connection.js";
import { SearchSessions } from "./queue/search.js";
import { MusicController } from "./controller.js";
import { configurePlayerPool, prewarmYtdlp } from "./audio/ytdlp.js";
import { loadConfig } from "./config.js";
import { LogCapture } from "./admin/logcapture.js";
import { startAdminServer, type AdminServer } from "./admin/server.js";
import {
  configureAvatarState,
  configureDefaultAvatar,
  getVinylMode,
} from "./ts/avatar.js";
import { AvatarManager } from "./avatarManager.js";
import { ru } from "./i18n/ru.js";
import type { Client } from "@honeybbq/teamspeak/client";
import { join } from "node:path";

async function main(): Promise<void> {
  const config = loadConfig();
  const vinylPreviewUrl = config.avatarVinylEnabled ? config.vinylPreviewUrl : undefined;
  const searches = new SearchSessions();
  let controller: MusicController | null = null;
  let client: Client | null = null;
  let tsConnected = false;
  let admin: AdminServer | null = null;

  // Рантайм-настройки пула конфигураций YouTube (порядок/выключенные кандидаты).
  configurePlayerPool(join(config.dataDir, "admin-state.json"));
  // Настройки аватарки (режим пластинки vinyl-preview) и дефолтная картинка.
  configureAvatarState(join(config.dataDir, "avatar-state.json"), config.avatarVinylMode);
  configureDefaultAvatar(config.avatarDefaultFile);
  const avatar = new AvatarManager({
    vinylPreviewUrl,
    nowPlaying: config.avatarNowPlaying,
    getClient: () => client,
    getCurrentTrackId: () => {
      const id = controller?.nowPlayingInfo?.track.id;
      return id !== undefined && id.length > 0 ? id : null;
    },
  });

  const shutdown = (signal: string): void => {
    console.log(`\n[ts6dj] Получен ${signal}, останавливаюсь...`);
    controller?.stopAll();
    const closeAdmin = admin?.close() ?? Promise.resolve();
    const disconnect = client?.disconnect().catch(() => undefined) ?? Promise.resolve();
    void Promise.allSettled([closeAdmin, disconnect]).finally(() => process.exit(0));
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  // Поднимаем тёплый yt-dlp воркер заранее, чтобы импорт Python не попадал
  // в задержку первого запроса.
  prewarmYtdlp();

  // Очищаем кэш треков от прошлого запуска (файлы с .part могли остаться).
  const { mkdirSync, readdirSync, rmSync } = await import("node:fs");
  try {
    mkdirSync(config.cacheDir, { recursive: true });
    for (const name of readdirSync(config.cacheDir)) {
      if (name.endsWith(".part")) rmSync(`${config.cacheDir}/${name}`, { force: true });
    }
  } catch (error) {
    console.warn("[cache] Не удалось очистить кэш:", (error as Error).message);
  }

  /** Обновляет ник бота, отражая текущий трек. */
  const setStatus = async (title: string | null): Promise<void> => {
    if (!config.showStatus || client === null) return;
    const nickname =
      title === null ? config.nickname : `${config.nickname} ▶ ${title}`.slice(0, 30);
    try {
      const { updateClient } = await import("@honeybbq/teamspeak");
      await updateClient(client, { nickname });
    } catch (error) {
      console.warn("[status] Не удалось обновить ник:", (error as Error).message);
    }
  };

  // Админ-панель (включается, только если заданы ADMIN_USER и ADMIN_PASSWORD).
  if (config.adminEnabled) {
    const capture = new LogCapture({
      maxLines: 2000,
      file: config.logFile,
      maxBytes: config.logMaxBytes,
      backups: config.logBackups,
    });
    capture.install();
    try {
      admin = await startAdminServer({
        config,
        capture,
        getController: () => controller,
        isTsConnected: () => tsConnected,
        onRestart: () => shutdown("RESTART"),
        getAvatarMode: () => getVinylMode(),
        setAvatarMode: (mode) => avatar.changeMode(mode),
        getAvatarPreview: () => avatar.getPreview(),
        getAvatarStatus: () => avatar.getStatus(),
      });
    } catch (error) {
      console.error("[admin] Не удалось запустить панель:", (error as Error).message);
    }
  } else {
    console.log("[admin] Панель выключена (не заданы ADMIN_USER/ADMIN_PASSWORD)");
  }

  const connected = async (c: Client, reconnected: boolean): Promise<void> => {
    client = c;
    tsConnected = true;
    // После (пере)подключения применяем аватар заново: при первом коннекте
    // ставим стандартную или возвращаем трек, при реконнекте — актуальный.
    avatar.invalidate();
    const currentId = controller?.nowPlayingInfo?.track.id;
    void avatar.request(currentId !== undefined && currentId.length > 0 ? currentId : null);
    if (controller === null) {
      controller = new MusicController(
        {
          onNowPlaying: (track, requestedBy) => {
            console.log(`[player] ▶ ${track.title} (запросил ${requestedBy})`);
            void setStatus(track.title);
            void avatar.request(track.id);
          },
          onQueueEmpty: () => {
            console.log("[player] Очередь пуста, тишина.");
            void setStatus(null);
            void avatar.request(null);
          },
          onTrackFailed: (reason) => {
            console.warn(`[player] Трек не удался: ${reason}`);
            void import("@honeybbq/teamspeak")
              .then(({ sendChannelMessage }) => sendChannelMessage(c, ru.errors.trackFailed(undefined, reason)))
              .catch(() => undefined);
          },
          onRadioAdded: (tracks) => {
            console.log(`[radio] Добавил ${tracks.length} треков по рекомендациям`);
            void import("@honeybbq/teamspeak")
              .then(({ sendChannelMessage }) => sendChannelMessage(c, ru.radioAdded(tracks.map((t) => t.title))))
              .catch((error: unknown) => console.warn("[radio] Сообщение не отправлено:", (error as Error).message));
          },
        },
        (frame) => {
          try {
            c.sendVoice(frame, 5 /* Codec.OpusMusic */);
          } catch (error) {
            // NotConnectedError при разрыве соединения — кадры пропадут, это не страшно.
            console.warn("[voice] Кадр не отправлен:", (error as Error).message);
          }
        },
        config.queueMax,
        config.defaultVolume,
        config.cacheDir,
        config.cacheMaxBytes,
        { radioEnabled: config.radioEnabled, radioTracks: config.radioTracks, radioHistory: config.radioHistory },
      );
    }

    if (!reconnected) {
      try {
        const { sendChannelMessage } = await import("@honeybbq/teamspeak");
        await sendChannelMessage(c, ru.system.greeting(config.prefix));
      } catch (error) {
        console.warn("[ts] Приветствие не отправлено:", (error as Error).message);
      }
    }

    // Команды чата.
    c.on("textMessage", (message) => {
      if (controller === null) return;
      const deps: ChatRouterDeps = { client: c, config, controller, searches };
      handleChatMessage(deps, message);
    });

    // Автопауза в пустом канале.
    if (config.autoPause) {
      const updateEmpty = (): void => {
        if (controller === null) return;
        const others = c.view.clientsIn(c.channelID).filter((entry) => entry.id !== c.clientID);
        controller.setChannelEmpty(others.length === 0);
      };
      c.on("clientEnter", updateEmpty);
      c.on("clientLeave", updateEmpty);
      c.on("clientMoved", updateEmpty);
      updateEmpty();
    }
  };

  console.log(`[ts6dj] Подключаюсь к ${config.host}, канал «${config.channel}»...`);
  await connectBot({
    config,
    onConnected: (c, reconnected) => {
      void connected(c, reconnected);
    },
    onDisconnected: (willReconnect) => {
      tsConnected = false;
      if (!willReconnect) process.exitCode = 1;
    },
  });
}

main().catch((error) => {
  console.error("[ts6dj] Фатальная ошибка:", error);
  process.exit(1);
});
