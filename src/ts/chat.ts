import { RateLimiter } from "../admin/ratelimit.js";
import { sendChannelMessage, sendPrivateMessage } from "@honeybbq/teamspeak";
import type { Client } from "@honeybbq/teamspeak/client";
import type { TextMessageEvent } from "@honeybbq/teamspeak";
import type { Config } from "../config.js";
import type { MusicController, PlayMode } from "../controller.js";
import { SearchSessions } from "../queue/search.js";
import { enqueueTracks } from "../queue/enqueue.js";
import {
  isPlaylistUrl,
  isYouTubeUrl,
  resolvePlaylist,
  searchTracks,
  type TrackInfo,
  type YtdlpError,
} from "../audio/ytdlp.js";
import { formatDuration } from "../audio/encoder.js";
import { ru } from "../i18n/ru.js";

export class ChatLimits {
  readonly commands = new RateLimiter(12, 10_000);
  readonly requests = new RateLimiter(4, 30_000);
  readonly shared = new RateLimiter(16, 30_000);
  readonly outgoing = new RateLimiter(10, 5_000);
}

export interface ChatRouterDeps {
  readonly client: Client;
  readonly config: Config;
  readonly controller: MusicController;
  readonly searches: SearchSessions;
  readonly limits?: ChatLimits;
}

/** Ответ отправляется туда же, откуда пришла команда: в личку или в канал. */
async function reply(deps: ChatRouterDeps, event: TextMessageEvent, text: string): Promise<void> {
  if (deps.limits && !deps.limits.outgoing.take("chat").allowed) return;
  try {
    if (event.targetMode === 1) {
      await sendPrivateMessage(deps.client, event.invokerID, text);
    } else {
      await sendChannelMessage(deps.client, text);
    }
  } catch (error) {
    console.error("[chat] Не удалось отправить ответ:", (error as Error).message);
  }
}

/** Разбор команды: префикс, имя, аргумент. Чистая функция — покрыта тестами. */
export function parseCommand(prefix: string, raw: string): { command: string; argument: string } | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith(prefix)) return null;
  const rest = trimmed.slice(prefix.length).trim();
  if (rest.length === 0) return null;
  const spaceIndex = rest.indexOf(" ");
  if (spaceIndex === -1) return { command: rest.toLowerCase(), argument: "" };
  return { command: rest.slice(0, spaceIndex).toLowerCase(), argument: rest.slice(spaceIndex + 1).trim() };
}

/** Разбирает опциональный режим в начале !play: «now» или «next». Чистая функция. */
export function parsePlayMode(argument: string): { mode: PlayMode; query: string } {
  const match = /^(now|next)(?:\s+|$)/i.exec(argument);
  if (match === null) return { mode: "normal", query: argument };
  const mode = match[1]!.toLowerCase() as "now" | "next";
  return { mode, query: argument.slice(match[0].length).trim() };
}

/** Человекочитаемое описание ошибки yt-dlp. */
function describeError(error: unknown): string {
  const e = error as YtdlpError;
  if (e instanceof Error && typeof (e as YtdlpError).kind === "string") {
    switch (e.kind) {
      case "unavailable":
        return ru.errors.unavailable();
      case "auth":
        return ru.errors.authRequired();
      case "age":
        return ru.errors.ageRestricted();
      case "live":
        return ru.errors.liveStream();
      case "network":
        return ru.errors.network();
      default:
        return ru.errors.unknown();
    }
  }
  console.error("[chat] Ошибка:", error);
  return ru.errors.unknown();
}

/**
 * Добавляет трек (метаданные известны, файл может быть уже скачан) и отправляет
 * финальный ответ: «Сейчас играет» / «В очереди» / причина ошибки.
 */
async function addAndReport(
  deps: ChatRouterDeps,
  event: TextMessageEvent,
  track: TrackInfo,
  nick: string,
  uid: string,
  cachedPath?: string,
  mode: PlayMode = "normal",
): Promise<void> {
  try {
    const result = await deps.controller.add(track, nick, uid, cachedPath, mode);
    if (result.cancelled) return;
    if (result.started) {
      // add() разрешается, когда кадры уже пошли — «играет» честно.
      await reply(deps, event, ru.nowPlaying(track.title, nick));
    } else if (result.position !== null) {
      await reply(deps, event, ru.addedToQueue(track.title, result.position, nick));
    } else {
      await reply(deps, event, ru.errors.queueFull());
    }
  } catch (error) {
    await reply(deps, event, describeError(error));
  }
}

/** Обрабатывает команду !play: номер поиска / ссылка / плейлист / текстовый запрос. */
async function handlePlay(deps: ChatRouterDeps, event: TextMessageEvent, rawArgument: string): Promise<void> {
  const { config, controller, searches } = deps;
  const nick = event.invokerName;
  const uid = String(event.invokerUID || `client-${event.invokerID}`);
  const { mode, query: argument } = parsePlayMode(rawArgument);
  const signal = controller.beginRequest(mode);

  if (mode !== "now" && controller.availableSlots === 0) {
    await reply(deps, event, ru.errors.queueFull());
    return;
  }

  // 1. Выбор из результатов поиска: «!play 3».
  if (/^\d+$/.test(argument)) {
    const position = /^\d+$/.test(argument) ? Number(argument) : NaN;
    const picked = searches.pick(uid, position);
    if (picked !== null) {
      await reply(deps, event, ru.fetchingTitle(picked.title));
      if (signal.aborted) return;
      await addAndReport(deps, event, picked, nick, uid, undefined, mode);
      return;
    }
    await reply(deps, event, searches.hasActive(uid) ? ru.errors.noTrackAtPosition(position, 0) : ru.searchExpired());
    return;
  }

  // 2. Пустой аргумент.
  if (argument.length === 0) {
    const command = mode === "normal" ? "play" : `play ${mode}`;
    await reply(deps, event, ru.errors.emptyQuery(config.prefix, command));
    return;
  }

  // 3. Ссылка YouTube.
  if (isYouTubeUrl(argument)) {
    if (isPlaylistUrl(argument)) {
      await reply(deps, event, "🔎 Разбираю плейлист...");
      try {
        const tracks = await resolvePlaylist(argument, config.playlistMax);
        if (tracks.length === 0) {
          await reply(deps, event, ru.errors.noResults());
          return;
        }
        if (signal.aborted) return;
        const { added, skipped, cancelled } = await enqueueTracks(controller, tracks, nick, uid, mode);
        if (cancelled) return;
        await reply(deps, event, ru.playlistAdded(added.length, skipped));
      } catch (error) {
        await reply(deps, event, describeError(error));
      }
      return;
    }
    // Одиночное видео: качаем через пул конфигураций YouTube (файл + метаданные).
    // Сначала мгновенный ответ «качаю», финальный — по результату add.
    try {
      await reply(deps, event, ru.fetching());
      const withMeta = await controller.prepareSource(argument, signal);
      if (signal.aborted) return;
      await addAndReport(deps, event, {
        id: withMeta.id,
        title: withMeta.title,
        durationSec: withMeta.durationSec,
        webpageUrl: `https://www.youtube.com/watch?v=${withMeta.id}`,
      }, nick, uid, withMeta.path, mode);
    } catch (error) {
      await reply(deps, event, describeError(error));
    }
    return;
  }

  // 4. Текстовый запрос: ytsearch5, yt-dlp пропускает прямые эфиры (--match-filter !is_live)
  // и качает первый обычный трек (--max-downloads 1).
  try {
    await reply(deps, event, ru.searchFetching(argument));
    const withMeta = await controller.prepareSource(`ytsearch5:${argument}`, signal);
    if (signal.aborted) return;
    await addAndReport(deps, event, {
      id: withMeta.id,
      title: withMeta.title,
      durationSec: withMeta.durationSec,
      webpageUrl: `https://www.youtube.com/watch?v=${withMeta.id}`,
    }, nick, uid, withMeta.path, mode);
  } catch (error) {
    await reply(deps, event, describeError(error));
  }
}

/** Обрабатывает команду чата. Все пользователи равноправны (MVP). */
export function handleChatMessage(deps: ChatRouterDeps, event: TextMessageEvent): void {
  const { config, controller, searches } = deps;
  const prefix = config.prefix;
  const parsed = parseCommand(prefix, event.message);
  if (parsed === null) return;
  const { command, argument } = parsed;
  const limits = deps.limits;
  const key = String(event.invokerUID || event.invokerID);
  if (limits && !limits.commands.take(key).allowed) return;
  if (limits && ["play", "p", "search", "s"].includes(command) &&
      (!limits.requests.take(key).allowed || !limits.shared.take("all").allowed)) {
    void reply(deps, event, ru.errors.busy());
    return;
  }
  if (config.chatAccess === "public") {
    const ownChannel = deps.client.view.clientsIn(deps.client.channelID).some((entry) => entry.id === event.invokerID);
    if (!ownChannel) return;
    const moderator = config.moderatorUIDs?.includes(key) === true;
    const dj = moderator || config.djUIDs?.includes(key) === true;
    if (!moderator && ["remove", "rm", "move", "clear", "stop"].includes(command)) return;
    if (!dj && (["pause", "resume", "skip", "next", "volume", "vol", "v", "radio"].includes(command) ||
        (["play", "p"].includes(command) && parsePlayMode(argument).mode !== "normal"))) return;
  }
  const uid = String(event.invokerUID || `client-${event.invokerID}`);
  const nick = event.invokerName;

  void (async () => {
    switch (command) {
      case "help":
      case "start": {
        await reply(deps, event, ru.help(prefix, config.volumeMax));
        return;
      }

      case "play":
      case "p": {
        await handlePlay(deps, event, argument);
        return;
      }

      case "search":
      case "s": {
        if (argument.length === 0) {
          await reply(deps, event, ru.errors.emptyQuery(prefix, "search"));
          return;
        }
        try {
          await reply(deps, event, ru.searching(argument));
          const results = await searchTracks(argument, config.searchResults);
          if (results.length === 0) {
            await reply(deps, event, ru.searchNothing(argument));
            return;
          }
          searches.save(uid, results);
          await reply(
            deps,
            event,
            ru.searchResults(
              argument,
              results.map((t, i) => ({
                index: i + 1,
                title: t.title,
                duration: formatDuration(t.durationSec),
              })),
            ),
          );
        } catch (error) {
          await reply(deps, event, describeError(error));
        }
        return;
      }

      case "pause":
      case "pa": {
        if (controller.pause()) await reply(deps, event, ru.paused());
        else await reply(deps, event, ru.errors.nothingPlaying());
        return;
      }

      case "resume":
      case "unpause": {
        if (controller.resume()) await reply(deps, event, ru.resumed());
        else await reply(deps, event, ru.errors.nothingPlaying());
        return;
      }

      case "skip":
      case "next": {
        const result = controller.skip();
        if (result.action === "nothing") {
          await reply(deps, event, ru.errors.nothingPlaying());
        } else if (result.action === "next" && result.nextTitle !== null) {
          await reply(deps, event, ru.skipped(result.nextTitle));
        } else {
          await reply(deps, event, ru.stopped());
        }
        return;
      }

      case "queue":
      case "q": {
        const current = controller.nowPlayingInfo;
        const page = argument === "" ? 1 : Number(argument);
        const items = controller.queueSnapshot();
        if (!/^\d*$/.test(argument) || !Number.isSafeInteger(page) || page < 1 || page > Math.max(1, Math.ceil(items.length / 5))) {
          await reply(deps, event, `Укажите страницу от 1 до ${Math.max(1, Math.ceil(items.length / 5))}`);
          return;
        }
        const offset = (page - 1) * 5;
        await reply(
          deps,
          event,
          ru.queue(
            current === null
              ? null
              : {
                  title: current.track.title,
                  elapsed: current.positionLabel.split(" / ")[0] ?? "?:??",
                  total: current.positionLabel.split(" / ")[1] ?? "?:??",
                  requestedBy: current.requestedBy,
                },
            items.slice(offset, offset + 5).map((q, i) => ({
              index: offset + i + 1,
              title: q.track.title.slice(0, 100),
              duration: formatDuration(q.track.durationSec),
              requestedBy: q.requestedBy.slice(0, 30),
            })),
          ) + (items.length > 5 ? `\nСтраница ${page}/${Math.ceil(items.length / 5)} · ${prefix}queue <номер>` : ""),
        );
        return;
      }

      case "remove":
      case "rm": {
        const position = /^\d+$/.test(argument) ? Number(argument) : NaN;
        if (Number.isNaN(position)) {
          await reply(deps, event, `Укажите номер трека: ${prefix}remove 2`);
          return;
        }
        const removed = controller.removeAt(position);
        if (removed === null) {
          const size = controller.queueSnapshot().length;
          await reply(deps, event, ru.errors.noTrackAtPosition(position, size));
          return;
        }
        await reply(deps, event, ru.removed(removed.track.title, position));
        return;
      }

      case "clear": {
        const count = controller.clearQueue();
        await reply(deps, event, ru.cleared(count));
        return;
      }

      case "np": {
        const info = controller.nowPlayingInfo;
        if (info === null) {
          await reply(deps, event, ru.errors.nothingPlaying());
          return;
        }
        await reply(deps, event, ru.nowPlaying(`${info.track.title} [${info.positionLabel}]`, info.requestedBy));
        return;
      }

      case "radio": {
        const arg = argument.trim().toLowerCase();
        if (arg === "on" || arg === "вкл") {
          await reply(deps, event, ru.radioOn());
          controller.setRadioEnabled(true);
          return;
        }
        if (arg === "off" || arg === "выкл") {
          controller.setRadioEnabled(false);
          await reply(deps, event, ru.radioOff());
          return;
        }
        await reply(deps, event, ru.radioStatus(controller.isRadioEnabled));
        return;
      }

      case "volume":
      case "vol":
      case "v": {
        const value = /^\d+$/.test(argument) ? Number(argument) : NaN;
        if (Number.isNaN(value)) {
          await reply(deps, event, ru.errors.usageVolume(prefix, config.volumeMax));
          return;
        }
        if (value < 0 || value > config.volumeMax) {
          await reply(deps, event, ru.errors.volumeOutOfRange(config.volumeMax));
          return;
        }
        controller.setVolume(value);
        await reply(deps, event, ru.volume(value));
        return;
      }

      case "stop": {
        controller.stopAll();
        await reply(deps, event, ru.stopped());
        return;
      }

      default:
        await reply(deps, event, ru.unknownCommand(prefix));
    }
  })().catch((error) => {
    console.error("[chat] Ошибка обработки команды:", error);
  });
}
