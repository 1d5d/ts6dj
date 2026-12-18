# ts6dj — музыкальный бот для TeamSpeak 6

Бот подключается к серверу TeamSpeak 6 (self-hosted beta) как клиент, играет музыку из YouTube
в голосовой канал. Управление через чат TeamSpeak, доступно любому пользователю.

## Технологический стек

| Слой | Выбор | Назначение |
|---|---|---|
| Язык | Node.js ≥ 22.12, TypeScript, ESM | Логика бота |
| TS-протокол | `@honeybbq/teamspeak` (teamspeak-js, MIT) | Голос (Opus), чат, ServerQuery, reconnect, anti-flood |
| Музыка | `yt-dlp` | Поиск, извлечение потоков YouTube (видео и плейлисты) |
| Аудио | `ffmpeg` + `libopus` | Декод PCM 48 kHz stereo → Opus, громкость, loudnorm |
| Деплой | Docker / docker compose | Один контейнер, `restart: unless-stopped` |

Аудио-конвейер:

```
yt-dlp → ffmpeg (PCM 48kHz stereo, loudnorm) → масштабирование громкости
       → libopus (музыкальный режим, ~64–96 kbps) → голосовое соединение TS
```

## Команды (префикс `!`, ответы на русском)

- `!play <ссылка | запрос>` — трек или плейлист YouTube
- `!search <запрос>` → список из 5 результатов → `!play <1–5>`
- `!pause` / `!resume` / `!stop`
- `!skip` — следующий трек
- `!queue` — список очереди
- `!remove <номер>` — убрать трек из очереди
- `!clear` — очистить очередь
- `!np` — что играет сейчас + таймкод
- `!volume <0–150>` — глобальная громкость
- `!help` — справка

## Структура проекта

```
ts6dj/
├── src/
│   ├── index.ts          # вход: конфиг, запуск клиента
│   ├── config.ts         # .env: TS_HOST, TS_PASSWORD, CHANNEL, PREFIX, VOLUME_DEFAULT
│   ├── ts/
│   │   ├── connection.ts # подключение, identity, reconnect, anti-flood
│   │   └── chat.ts       # приём сообщений, парсер команд, отправка ответов
│   ├── audio/
│   │   ├── player.ts     # конечный автомат: idle/playing/paused
│   │   ├── ytdlp.ts      # обёртка yt-dlp: resolve URL, плейлисты, поиск
│   │   ├── pipeline.ts   # ffmpeg-цепочка + opus-энкодер + поток в TS
│   │   └── preloader.ts  # предзагрузка следующего трека
│   ├── queue/
│   │   ├── queue.ts      # очередь, номера, remove/clear
│   │   └── search.ts     # сессии поиска «!search → !play 3»
│   └── i18n/ru.ts        # все строки ответов
├── Dockerfile
├── docker-compose.yml
├── .env.example
├── tests/
└── README.md
```

## Этапы разработки

1. **Каркас + подключение к TS**: Dockerfile, compose, .env, подключение как клиент,
   identity в volume, автопереподключение, приём чата, эхо.
2. **Аудио-движок**: yt-dlp → ffmpeg → Opus, play/pause/stop/!volume.
3. **Очередь и поиск**: очередь, skip/remove/clear/queue/np, !search, плейлисты, предзагрузка.
4. **Живучесть и UX**: переживание кика/рестарта, автопауза в пустом канале, ошибки YouTube, !help.
5. **Документация**: README (установка, настройка TS6-сервера: codec, talk power, anti-flood).

## Риски

- **TS6 сервер — бета**: протокол меняется между beta-версиями; версия teamspeak-js фиксируется.
- **yt-dlp vs YouTube**: регулярные поломки — обновление yt-dlp при сборке образа.
- **Anti-flood TS**: пейсирование команд, чтобы бот не поймал бан.
