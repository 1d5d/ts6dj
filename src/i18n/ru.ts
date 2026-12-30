/** Все строки, которыми бот отвечает в чате. */

export const ru = {
  help: (prefix: string, maxVolume = 150) =>
    [
      "🎵 Команды бота:",
      `${prefix}play <ссылка | запрос> — включить трек или плейлист YouTube`,
      `${prefix}play now <ссылка | запрос> — заменить текущий трек и сразу включить`,
      `${prefix}play next <ссылка | запрос> — поставить трек ближайшим в очереди`,
      `${prefix}search <запрос> — найти треки, выбор: ${prefix}play <номер>`,
      `${prefix}pause / ${prefix}resume — пауза / продолжить`,
      `${prefix}skip — следующий трек`,
      `${prefix}queue [страница] — показать очередь`,
      `${prefix}remove <номер> — убрать трек из очереди`,
      `${prefix}clear — очистить очередь`,
      `${prefix}np — что играет сейчас`,
      `${prefix}radio — радио: бот играет рекомендации после конца очереди (on/off)`,
      `${prefix}volume <0-${maxVolume}> — громкость`,
      `${prefix}stop — остановить и очистить очередь`,
    ].join("\n"),

  nowPlaying: (title: string, requestedBy: string) =>
    `▶ Сейчас играет: ${title} (запросил ${requestedBy})`,

  addedToQueue: (title: string, position: number, requestedBy: string) =>
    `➕ «${title}» в очереди (позиция ${position}, запросил ${requestedBy})`,

  playlistAdded: (count: number, skipped: number) => {
    const base = `➕ Добавлено треков из плейлиста: ${count}`;
    return skipped > 0 ? `${base} (пропущено из-за лимита: ${skipped})` : base;
  },

  queue: (
    current: { title: string; elapsed: string; total: string; requestedBy: string } | null,
    items: readonly { index: number; title: string; duration: string; requestedBy: string }[],
  ) => {
    const lines: string[] = [];
    if (current) {
      lines.push(`▶ ${current.title} [${current.elapsed} / ${current.total}] (запросил ${current.requestedBy})`);
    } else {
      lines.push("Ничего не играет.");
    }
    if (items.length === 0) {
      lines.push("Очередь пуста.");
    } else {
      lines.push("Далее:");
      for (const item of items) {
        lines.push(`  ${item.index}. ${item.title} [${item.duration}] (запросил ${item.requestedBy})`);
      }
    }
    return lines.join("\n");
  },

  removed: (title: string, index: number) => `🗑 Убран трек ${index}: ${title}`,
  cleared: (count: number) => `🗑 Очередь очищена (убрано треков: ${count})`,
  stopped: () => "⏹ Остановлено, очередь очищена.",
  paused: () => "⏸ Пауза.",
  resumed: () => "▶ Продолжаем.",
  skipped: (next: string | null) => (next ? `⏭ Следующий: ${next}` : "⏭ Дальше очередь пуста."),

  volume: (value: number) => `🔊 Громкость: ${value}%`,

  searchResults: (query: string, results: readonly { index: number; title: string; duration: string }[]) => {
    const lines = [`🔍 По запросу «${query}»:`, "Выберите номер: play <номер>"];
    for (const r of results) {
      lines.push(`  ${r.index}. ${r.title} [${r.duration}]`);
    }
    return lines.join("\n");
  },
  searchPick: (title: string) => `🎵 Ставлю: ${title}`,

  /** Промежуточные ответы: команда принята, трек готовится (скачивание до ~10 с). */
  fetching: () => "⏳ Качаю трек, это займёт несколько секунд...",
  fetchingTitle: (title: string) => `⏳ Качаю: ${title}...`,
  searchFetching: (query: string) => `🔎 Ищу и качаю: «${query}»...`,
  searching: (query: string) => `🔎 Ищу: «${query}»...`,
  searchNothing: (query: string) => `Ничего не нашлось по запросу «${query}».`,
  searchExpired: () => "Результаты поиска устарели, найдите заново.",

  /** Радио: автопополнение очереди рекомендациями YouTube. */
  radioStatus: (enabled: boolean) => (enabled ? "📻 Радио включено: после конца очереди бот играет рекомендации." : "📻 Радио выключено."),
  radioOn: () => "📻 Радио включено: после конца очереди бот будет играть рекомендации YouTube.",
  radioOff: () => "📻 Радио выключено: очередь закончится — бот замолчит.",
  radioAdded: (tracks: readonly string[]) =>
    tracks.length === 1 ? `📻 Радио добавило трек: ${tracks[0]}` : `📻 Радио добавило ${tracks.length} трека по рекомендациям:\n${tracks.map((t, i) => `  ${i + 1}. ${t}`).join("\n")}`,

  unknownCommand: (prefix: string) => `Неизвестная команда. Список: ${prefix}help`,

  errors: {
    nothingPlaying: () => "Сейчас ничего не играет.",
    noTrackAtPosition: (index: number, size: number) =>
      `В очереди нет позиции ${index} (в очереди треков: ${size}).`,
    busy: () => "Слишком много запросов, повторите чуть позже.",
    queueFull: () => "Очередь переполнена, попробуйте позже.",
    emptyQuery: (prefix: string, cmd: string) => `Укажите, что искать: ${prefix}${cmd} <запрос>`,
    usageVolume: (prefix: string, max: number) => `Укажите громкость числом от 0 до ${max}: ${prefix}volume 80`,
    volumeOutOfRange: (max: number) => `Громкость от 0 до ${max}.`,
    trackFailed: (title: string | undefined, reason: string) =>
      `⚠ Не удалось воспроизвести${title ? ` «${title}»` : " трек"}: ${reason}`,
    noResults: () => "Трек недоступен: ничего не найдено.",
    unavailable: () => "Трек недоступен: видео удалено или скрыто.",
    authRequired: () => "YouTube требует подтверждение (бот/регион). Попробуйте другой трек.",
    ageRestricted: () => "Трек с возрастным ограничением, бот не может его проиграть.",
    liveStream: () => "Прямые трансляции пока не поддерживаются.",
    network: () => "Ошибка сети при обращении к YouTube, попробуйте ещё раз.",
    unknown: () => "Не удалось получить трек, попробуйте другой.",
  },

  system: {
    greeting: (prefix: string) => `🎵 ts6dj на связи! Пиши ${prefix}help для списка команд.`,
    connected: "Подключено к серверу.",
    disconnected: "Соединение потеряно, переподключаюсь...",
  },
} as const;

export type Messages = typeof ru;
