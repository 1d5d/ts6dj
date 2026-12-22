# ts6dj — музыкальный бот для TeamSpeak 6

Бот подключается к серверу TeamSpeak 6 как клиент и играет музыку из YouTube
в голосовом канале. Управление — через чат TeamSpeak, команды доступны любому пользователю.

Работает на Ubuntu/Debian в Docker. Внутри: Node.js + [teamspeak-js](https://github.com/HoneyBBQ/teamspeak-js)
(нативный клиент протокола TS3/TS6, без официального клиента и PulseAudio),
[yt-dlp](https://github.com/yt-dlp/yt-dlp) (поиск и извлечение потоков) и
ffmpeg (PCM → Opus, выравнивание громкости через loudnorm).

Подробнее об архитектуре — в [PLAN.md](PLAN.md).

## Возможности

- 🎵 Поиск по YouTube, одиночные треки и плейлисты
- 📥 Треки скачиваются в кэш и играют с локального файла — надёжнее прямых ссылок
  (см. [troubleshooting](#если-youtube-отвечает-sign-in-to-confirm-youre-not-a-bot))
- 📝 Очередь: добавление, удаление, очистка, пропуск, «что играет» с таймкодом
- 🔊 Глобальная громкость и выравнивание громкости между треками (loudnorm)
- ⏭ Предзагрузка следующего трека — без тишины между песнями
- 💤 Автопауза, когда в канале никого
- ♻️ Автопереподключение с учётом anti-flood, переживает рестарт сервера
- 🐳 Один контейнер, identity бота сохраняется в volume

## Быстрый старт (Docker)

Нужны Docker и docker compose plugin.

```bash
git clone <этот репозиторий> ts6dj && cd ts6dj
cp .env.example .env
nano .env          # минимум: TS_HOST, TS_CHANNEL
docker compose up -d --build
docker compose logs -f
```

Зайдите в канал бота и напишите `!help`.

## Установка без Docker (Ubuntu/Debian)

```bash
sudo apt install -y ffmpeg python3-pip nodejs npm
sudo pip install --break-system-packages -U yt-dlp   # либо pipx install yt-dlp
npm ci && npm run build
cp .env.example .env && nano .env
npm start
```

Для постоянной работы заведите systemd-юнит (`/etc/systemd/system/ts6dj.service`):

```ini
[Unit]
Description=ts6dj TeamSpeak music bot
After=network-online.target

[Service]
User=ts6dj
WorkingDirectory=/opt/ts6dj
ExecStart=/usr/bin/node --env-file=/opt/ts6dj/.env dist/index.js
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
```

## Настройка сервера TeamSpeak 6

1. **Канал**: создайте канал для музыки (имя = `TS_CHANNEL` в `.env`).
   Кодек канала — Opus (по умолчанию). Бот шлёт стерео-Opus «музыкального» режима,
   клиенты играют его в любом Opus-канале.
2. **Talk power**: если в канале стоит требуемая talk power, дайте её боту
   (серверная/канальная группа или привилегий-ключ в `TS_PRIVILEGE_KEY`).
   Без talk power сервер молча не ретранслирует голос бота.
3. **Anti-flood**: бот сам соблюдает паузы между командами (middleware teamspeak-js).
   Если сервер под жёсткими лимитами, commands могут отвечать медленнее — это нормально.
4. **Identity**: при первом запуске бот создаёт identity (`data/identity.txt`).
   Сохраните её: с новой identity бот станет «новым клиентом» и потеряет права.
   Для переноса права лучше выдать через группу по UID бота (виден в логах при первом входе).

## Команды

| Команда | Действие |
|---|---|
| `!play <ссылка>` | Включить трек YouTube (или плейлист) |
| `!play <запрос>` | Найти на YouTube и включить первый результат |
| `!search <запрос>` | Найти 5 треков, затем `!play <номер>` |
| `!pause` / `!resume` | Пауза / продолжить |
| `!skip` | Следующий трек |
| `!queue` | Очередь с таймкодами |
| `!remove <номер>` | Убрать трек из очереди |
| `!clear` | Очистить очередь (текущий трек доигрывает) |
| `!np` | Что играет сейчас |
| `!radio` | Статус радио (авторекомендации после конца очереди) |
| `!radio on` / `!radio off` | Включить / выключить радио |
| `!volume <0-150>` | Громкость |
| `!stop` | Остановить и очистить очередь |
| `!help` | Справка |

Короткие синонимы: `!p`, `!s`, `!pa`, `!q`, `!rm`, `!vol`.

## Радио (авторекомендации)

Когда очередь заканчивается, бот сам продолжает играть: берёт YouTube-микс
(«радио»), построенный по последнему игравшему треку, и добавляет 3 связанных
трека (настраивается `RADIO_TRACKS`). Пока последний трек очереди ещё играет,
рекомендации уже скачиваются в фоне — переход получается без паузы. Недавние
треки не повторяются (история `RADIO_HISTORY`, по умолчанию 30). Пополнение
объявляется в канал («📻 Радио добавило N треков…»), выключается `!radio off`
или переменной `RADIO_ENABLED=0`.

## Если YouTube отвечает «Sign in to confirm you're not a bot»

YouTube часто блокирует анонимное скачивание с серверных IP. Нужно два компонента:

**1. Cookies браузера:**

1. В браузере, где вы залогинены в YouTube, экспортируйте cookies расширением
   «Get cookies.txt LOCALLY» (формат Netscape) для домена youtube.com.
2. Положите файл как `cookies.txt` рядом с `docker-compose.yml`.
3. В `docker-compose.yml` объём уже примонтирован (без `:ro` — yt-dlp обновляет
   cookies при каждом запросе), переменная `YT_DLP_COOKIES=/app/cookies.txt` задана.
4. Перезапустите: `docker compose up -d --build`.

**2. JavaScript-рантайм для «n challenge»** (свежий yt-dlp):

yt-dlp решает защиту YouTube JS-скриптом; по умолчанию включён только deno.
Бот передаёт `--js-runtimes node` (node есть в образе), а пакет решателя
`yt-dlp-ejs` ставится в Dockerfile. Если ставите зависимости вручную:
`pip install "yt-dlp[default]" yt-dlp-ejs`.

**2a. PO Token — ускорение холодного старта (рекомендуется)**

По умолчанию yt-dlp на каждый трек скачивает JS-плеер YouTube и исполняет
обфусцированный n-преобразователь в node (~3.5–4 с на слабом CPU). В compose
уже включён сервис [bgutil-ytdlp-pot-provider](https://github.com/Brainicism/bgutil-ytdlp-pot-provider):
он генерирует PO-токены (Proof of Origin) в тёплом node-процессе (~40 мс на
токен), и yt-dlp не запускает решатель на каждый трек. Ничего настраивать не
нужно — bot передаёт `--extractor-args youtubepot-bgutilhttp:base_url=...`
автоматически (переменная `YT_DLP_POT_BASE_URL`).

Кэш решателя (`/home/bot/.cache/yt-dlp`) вынесен в volume `yt-dlp-cache`,
чтобы JS-плееры не перекачивались после рестарта. Плагин требует
периодического обновления вместе с yt-dlp (YouTube меняет BotGuard):
`docker compose pull bgutil-provider && docker compose up -d --build`.

**3. Если ссылки на поток отдают 403 (split-routing, VPN)**

YouTube привязывает ссылку на поток к IP, с которого получены метаданные.
Если трафик к youtube.com и к CDN googlevideo уходит с разных IP (VPN с выборочным
маршрутизацией, DPI-прокси провайдера), прямые ссылки отдают 403. Поэтому бот
скачивает трек целиком через yt-dlp (его загрузчик это обходит) и играет уже
локальный файл — LRU-кэш в volume `ts6dj-data` (лимит `CACHE_MAX_MB`, по
умолчанию 512 МБ): повторный трек стартует мгновенно, следующие до 2 треков
очереди скачиваются в фоне во время воспроизведения, поэтому скип/переход
занимает ~0.2 с.

Проверка из контейнера:

```bash
docker compose exec ts6dj yt-dlp --js-runtimes node \
  --cookies /app/cookies.txt --no-playlist -f bestaudio \
  --print "%(title)s" "https://www.youtube.com/watch?v=A2VpR8HahKc"
```

## Структура и разработка

```bash
npm ci            # зависимости
npm run dev       # запуск в dev-режиме (tsx)
npm test          # юнит-тесты (vitest)
npm run typecheck # tsc --noEmit
```

Исходники — в `src/`: подключение к TS (`ts/`), чат-команды (`ts/chat.ts`),
аудио-конвейер (`audio/`: yt-dlp → ffmpeg → Opus), очередь (`queue/`).

## Правовая заметка

Проект не связан с TeamSpeak Systems GmbH. Вы сами отвечаете за право воспроизводить
контент и за соблюдение условий YouTube.
