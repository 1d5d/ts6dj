# CONTEXT.MD — контекст проекта ts6dj

Краткий справочник по архитектуре, решениям и эксплуатации для разработчиков и
тех, кто готовит проект к публикации. Заменяет прежний `PLAN.md`.

## Что это

`ts6dj` — музыкальный бот для TeamSpeak 6: подключается к серверу как обычный
голосовой клиент (нативный протокол TS3/TS6 через `@honeybbq/teamspeak`, без
официального клиента и PulseAudio), ищет и скачивает аудио с YouTube через
`yt-dlp`, декодирует и нормализует звук `ffmpeg`, кодирует в Opus и отправляет
в голосовой канал. Управление — командами в чате TeamSpeak.

## Стек

| Слой | Технология |
|---|---|
| Рантайм | Node.js ≥ 22.12, TypeScript, ESM |
| TS-протокол | `@honeybbq/teamspeak` |
| Извлечение YouTube | `yt-dlp` (pin в `Dockerfile`), `yt-dlp-ejs`, `bgutil-ytdlp-pot-provider` |
| Аудио | `ffmpeg` (PCM 48 kHz stereo, `loudnorm`), `@discordjs/opus` (CBR 96 kbps) |
| Админ-панель | встроенная: `node:http/https`, vanilla JS, cookie-сессии, без внешних зависимостей |
| Тесты | `vitest` |
| Деплой | Docker / docker compose, опционально `deploy.sh` |

## Аудио-конвейер

```
yt-dlp --dump-single-json → URL аудиопотока (Opus 251 / m4a)
  → Range-скачивание в LRU-кэш (.part → rename)
  → ffmpeg (PCM s16le 48 kHz stereo, loudnorm I=-16 TP=-1.5 LRA=11)
  → громкость → libopus (музыкальный режим, CBR 96 kbps) → Opus-кадры в TS
```

Отправка кадров идёт в реальном времени (кадр каждые 20 мс), пауза реализована
через backpressure stdout `ffmpeg`.

## Структура репозитория

```
src/
├── index.ts             # вход: конфиг, prewarm yt-dlp, подключение, события
├── config.ts            # загрузка и валидация переменных окружения
├── controller.ts        # очередь + проигрыватель + предзагрузка + радио
├── avatarManager.ts     # оркестрация аватарки: цель, дедупликация, фолбэки, статус
├── ts/
│   ├── connection.ts    # identity, подключение, reconnect, anti-flood
│   ├── avatar.ts        # аватар бота: превью трека / пластинка vinyl-preview
│   ├── avatarModes.ts   # список режимов пластинки (общий для config и avatar)
│   └── chat.ts          # парсер команд, ответы в чат/личку
├── audio/
│   ├── ytdlp.ts         # пул конфигураций YouTube, воркеры, breaker, кэш
│   ├── player.ts        # состояние idle/loading/playing/paused
│   ├── pipeline.ts      # ffmpeg → PCM → Opus → TS
│   └── encoder.ts       # Opus-энкодер, громкость, форматирование времени
├── queue/
│   ├── queue.ts         # FIFO-очередь с лимитом и moveAt
│   ├── enqueue.ts       # добавление списка треков с режимами normal/next/now (чат и панель)
│   └── search.ts        # сессии !search → !play N (TTL 5 минут)
├── admin/
│   ├── server.ts        # HTTP(S)-сервер панели, JSON-API, CSRF, SSE логов
│   ├── auth.ts          # cookie-сессии, timing-safe пароль, rate-limit по IP
│   ├── logcapture.ts    # перехват console.* → кольцевой буфер (2000 строк) + файл
│   └── ui.ts            # фронтенд одним inline-HTML/CSS/JS (vanilla, RU)
└── i18n/ru.ts           # все тексты ответов
ytdlp_worker.py          # тёплый Python-воркер: yt_dlp.main() in-process (JSON-lines)
services/vinyl-preview/  # API-only sidecar: превью → PNG-пластинка (Python/Pillow)
tests/                   # vitest: unit + интеграция с ffmpeg
Dockerfile               # multi-stage сборка, non-root пользователь bot
docker-compose.yml       # ts6dj + bgutil-provider + vinyl-preview, volumes, security_opt/cap_drop
deploy.sh                # локальные проверки + rsync + docker compose на сервере
.env.example             # шаблон конфигурации
```

## Ключевые решения

### Пул конфигураций YouTube и circuit breaker

YouTube периодически ломает отдельные клиентские конфигурации (`403` на
скачивании) и меняет поведение рекламных пауз. Вместо фиксации одного клиента
`src/audio/ytdlp.ts` перебирает `PLAYER_CANDIDATES` по приоритету:

1. `tv_embedded_adctx`, `tv_samsung_adctx`, `web_music_adctx` — с
   `use_ad_playback_context=true` (без рекламной паузы);
2. `tv_samsung`, `tv_embedded`, `web_music` — без ad context.

У всех кандидатов `fetch_pot=always` (GVS PO-токен, Opus 251 ~130 kbps).
`ytdlp_worker.py` патчит `SUPPORTS_AD_PLAYBACK_CONTEXT = True` для этих
клиентов, иначе yt-dlp не принимает флаг.

Для каждого кандидата:

1. `extractFromSource` вызывает `yt-dlp --dump-single-json` (без скачивания) и
   разбирает ответ через `parseExtraction`. Для `ytsearchN:` перебирает позиции
   `--playlist-items 1..N`, пропуская live-трансляции (`--match-filter !is_live`).
2. `waitForStream` проверяет URL Range-запросом на 1 МБ. Если поток ещё не готов
   (реклама, `available_at` в будущем), опрашивает каждые 250 мс до
   `available_at + 2 с`, но не дольше 15 с. `403/401/400` после `available_at`
   считается отказом кандидата.
3. `downloadStream` качает файл Range-частями по 8 МБ в `.part` и атомарно
   переименовывает в `<id>.<ext>`. **Важно:** googlevideo отдаёт полное тело
   только при `Range`; обычный GET без Range может оборваться после ~128 КБ.
4. `CandidateBreaker` при `403/401/400` открывает кандидату circuit на 15 мин с
   экспоненциальным ростом до 60 мин. После cooldown кандидат снова доступен
   как canary; успех сбрасывает состояние.

### Тёплый пул воркеров yt-dlp

Каждый запуск CLI `yt-dlp` тратит ~0.9–1 с на импорт Python и загрузку
экстракторов. `ytdlp_worker.py` держит `yt_dlp.main()` в долгоживущем процессе
(JSON-lines через stdin/stdout, протокол вынесен на dup'нутый fd, чтобы вывод
плагинов/ffmpeg не ломал его). Пул по умолчанию 3 воркера
(`YTDLP_WORKERS`): до 2 фоновых предзагрузок + свободный слот для
интерактивного запроса. Плагины загружаются один раз (повторная регистрация
PoToken-провайдеров в одном процессе падает с `AssertionError`).

Каждый воркер работает с приватной копией `cookies.txt` в `/tmp` (0600) и
перечитывает общий файл, если он изменился; общий файл не изменяется.

### PO-токены и кэш player JS

В `docker-compose.yml` поднят `bgutil-provider` (HTTP на 4416). Бот передаёт
`--extractor-args youtubepot-bgutilhttp:base_url=...` и `--js-runtimes node`.
В `Dockerfile` включён `_ENABLE_PREPROCESSED_PLAYER_CACHE = True` в `yt-dlp-ejs`
(в апстриме выключен): кэш предобработанных player JS ускоряет решение
n-challenge с ~3–4 с до ~0.5 с на слабом CPU. Кэш лежит в volume
`yt-dlp-cache` (`/home/bot/.cache/yt-dlp`).

### Кэш треков, очередь, предзагрузка, радио

- `TrackCache` — LRU по mtime в `CACHE_DIR` с лимитом `CACHE_MAX_MB` (512 МБ).
- `MusicController` качает вперёд до 2 треков очереди; `inFlight` дедуплицирует
  параллельные загрузки одного id; эпохи защищают от гонок skip/stop.
- Радио: после старта трека при почти пустой очереди тянет микс `RD<id>`
  (`fetchRecommendations`), добавляет до `RADIO_TRACKS` треков, помнит
  `RADIO_HISTORY` недавних id. Если очередь опустела без предзагрузки — fallback
  с синхронным запросом рекомендаций.
- Live-трансляции не поддерживаются и отфильтровываются (`!is_live`); yt-dlp
  может завершаться с кодом `101` после `--max-downloads` — это штатный успех
  при непустом JSON.

### Админ-панель, логи и рантайм-пул конфигураций

- Панель включается только при заданных `ADMIN_USER` и `ADMIN_PASSWORD`; стартует
  до подключения к TeamSpeak, поэтому доступна и при недоступном TS.
- Стек без новых зависимостей: `node:http` (или `node:https` с `minVersion:
  TLSv1.2` при `ADMIN_TLS_CERT`+`ADMIN_TLS_KEY`), статика инлайном в
  `src/admin/ui.ts` (в Docker копируется только `dist/`). API: состояние, очередь
  (add/search/remove/move/clear), плеер (pause/resume/skip/stop/volume/radio), логи
  (буфер + SSE), пул конфигураций (toggle/order/reset/test), аватарка (режим,
  превью, статус sidecar), очистка кэша, перезапуск.
- Авторизация: форма входа → сессия в памяти (cookie `HttpOnly; SameSite=Strict`,
  `Secure` при прямом TLS или доверенном `X-Forwarded-Proto: https`, TTL 12 ч,
  не более 200 сессий), сравнение пароля timing-safe, bounded TTL-хранилище
  неудач: 5 попыток с IP → блок 5 минут + глобальный предохранитель (100 неудач
  в минуту). `Auth.verifyPassword()` дополнительно проверяет пароль для restart.
- Сеть/CSRF: `src/admin/net.ts` нормализует IPv4-mapped IPv6 и проверяет IP/CIDR;
  `X-Forwarded-For/Proto` принимаются только от `ADMIN_TRUSTED_PROXIES` при
  `ADMIN_BEHIND_PROXY=1`. CSRF: заголовок `X-Requested-With`, `Sec-Fetch-Site` и
  сверка `Origin` с `ADMIN_PUBLIC_ORIGIN`/`Host`; при proxy режиме публичный
  origin задаётся явно. Заголовки CSP без inline-стилей/nosniff/X-Frame-Options/
  Referrer-Policy/Permissions-Policy/COOP/CORP/HSTS.
- Fail-closed: неполная пара TLS-сертификата — ошибка запуска; bind не на
  loopback без TLS требует `ADMIN_ALLOW_INSECURE=1`; `ADMIN_BEHIND_PROXY=1`
  требует непустой `ADMIN_TRUSTED_PROXIES`. `ADMIN_ALLOW_RESTART=0` отключает
  перезапуск; при включённом — обязателен пароль и rate limit.
- Лимиты: rate limiter (token bucket) на API и чувствительные эндпоинты, лимит
  одновременных probe (2) и SSE (2/сессию, 20 всего) с backpressure, лимит тела
  запроса и `Content-Type: application/json`, таймауты HTTP-сервера (headers 10 с,
  request 15 с, keep-alive 5 с), лимит соединений 256. `ytdlp.ts` ограничивает
  очередь воркеров (`YTDLP_MAX_QUEUE`) и параллельные загрузки (`YTDLP_MAX_DOWNLOADS`).
- Docker и bind: внутри контейнера `ADMIN_BIND=0.0.0.0`, наружный доступ — только
  через localhost-проброс `ADMIN_PUBLISH` или Caddy (профиль `caddy`: TLS,
  `Caddyfile`, публикация только 80/443, внутренняя сеть `proxy` с подсетью
  172.30.0.0/24). Вне Docker действует `ADMIN_BIND` (по умолчанию `127.0.0.1`).
  При proxy-режиме задаются `ADMIN_BEHIND_PROXY=1`, `ADMIN_TRUSTED_PROXIES`,
  `ADMIN_PUBLIC_ORIGIN=https://...`.
- Логи: `LogCapture` перехватывает `console.log/info/debug/warn/error` при старте
  панели, держит последние 2000 строк и опционально дублирует в `LOG_FILE`
  (в compose: `/app/data/bot.log`) с ротацией (`LOG_MAX_MB`, `LOG_BACKUPS`,
  права 0600). Живой хвост — SSE `/api/logs/stream`. Docker logging драйвер
  ограничен 10 МБ × 3 файла.
- SSRF/валидация: `/api/queue/add` принимает только YouTube `webpageUrl` и id
  `[A-Za-z0-9_-]{1,64}`, метаданные обрезаются; `players/test` принимает только
  YouTube URL или поисковый запрос (оборачивается в `ytsearch1:`); `ytdlp.ts`
  централизованно нормализует источники (`normalizeYtdlpSource`) — только
  YouTube URL/`ytsearchN:`. Превью: whitelist Content-Type, потоковый лимит
  512 КБ, LRU 100 записей/32 МБ, до 8 одновременных загрузок.
- Sidecar `vinyl-preview`: только форматы JPEG/PNG/WebP, лимит пикселей
  (`VINYL_MAX_PIXELS`, по умолчанию 16 млн), лимит соединений/потоков и таймауты,
  сеть `vinyl` без выхода наружу (`internal: true`); `bgutil-provider` закреплён
  на `2.0.2` и живёт в сети `egress`. Проверено на сервере: из `vinyl-preview`
  внешний HTTP недоступен (ошибка сети), из `bgutil-provider` YouTube отвечает 200;
  политику egress для `bgutil-provider` (домены/прокси) оценивать отдельной задачей.
- Пул конфигураций: поверх `PLAYER_CANDIDATES` работает рантайм-реестр
  (порядок + выключенные) в `ytdlp.ts`; `configurePlayerPool(path)` загружает/сохраняет
  `data/admin-state.json` (повреждённый файл → дефолты с warning). `breakerSnapshot`
  через `playerPoolStatus()`, `resetCandidateBreaker()`, `probeCandidate()` (тест
  кандидата без влияния на breaker; на панели — асинхронная задача с опросом).
- Превью видео: `GET /api/thumb/:id` (авторизованный) проксирует
  `https://i.ytimg.com/vi/<id>/mqdefault.jpg` (fallback `hqdefault.jpg`), id
  валидируется `[A-Za-z0-9_-]{1,64}`, таймаут 5 c, LRU-кэш в памяти на 200
  записей, `Cache-Control: private, max-age=86400, immutable`. UI показывает
  превью в поиске, очереди и шапке; при ошибке `img` скрывается. Клиенту доступ
  к YouTube не нужен, CSP не расширяется (same-origin).
- Аватарка: карточка на вкладке «Статус» — select режима vinyl-preview
  (`stretch`/`crop`/`contain`/`ring`, по умолчанию `stretch`), превью последнего
  сгенерированного изображения, статус доступности sidecar и последняя ошибка.
  `POST /api/avatar/mode` сохраняет режим в `data/avatar-state.json`, перегенерирует
  аватар текущего трека и возвращает `{regenerated, source, warning}` (при
  отключённом sidecar — 409); `GET /api/avatar/preview` отдаёт PNG/JPEG (auth,
  `no-store`).
- Правки контроллера для панели: `Queue.moveAt`/`moveInQueue`, `cacheStats`,
  `clearCache` (файл текущего трека сохраняется), полный `nowPlayingInfo` с `id`/
  `webpageUrl`, `positionSec`. `stopAll()` и `skip()` сбрасывают `loading` и
  инкрементируют `epoch`, чтобы отменить подвисшие старты.
- Мок-тесты `chat`/`controller` мокают `../src/audio/ytdlp.js`: при добавлении
  экспортов в `ytdlp.ts` обновляйте моки, если они импортируются в тестируемых модулях.

### Аватарка бота

- `AvatarManager` (`src/avatarManager.ts`) ведёт жизненный цикл аватарки: цель —
  `trackId` текущего трека либо стандартная аватарка (простой, пустая очередь,
  `stop`, `AVATAR_NOW_PLAYING=false`); повторные запросы к той же цели не
  перезагружают картинку. `revision` инвалидирует устаревшие результаты при
  реконнекте (`invalidate()`), смене режима и новых запросах.
- `src/ts/avatar.ts` скачивает превью `i.ytimg.com` (`mqdefault.jpg` → `hqdefault.jpg`)
  с проверкой сигнатуры JPEG/PNG, при заданном `VINYL_PREVIEW_URL` отправляет его в
  sidecar `POST /api/vinyl?mode=...`, при необходимости сжимает PNG > 200 КБ через
  ffmpeg до 256×256, загружает в TeamSpeak через S3 или classic. При ошибке
  sidecar используется обычное превью трека, причина попадает в `lastError` и
  `vinylStatus=unavailable`.
- Любой сбой обновления (нет превью, битые байты, ошибка загрузки/сети) откатывает
  аватар на стандартную картинку; если недоступна и она — аватар очищается, а
  превью в админке сбрасывается, чтобы не оставалось устаревшим.
- Стандартная аватарка: `AVATAR_DEFAULT_FILE` (готовый PNG/JPEG ровно 320×320,
  ≤ 200 КБ; неподходящий файл → предупреждение и встроенная
  `assets/avatar-default.png`; авто-ресайза нет). Лимит 200 000 Б соответствует
  `i_client_max_avatar_filesize`.
- Sidecar `services/vinyl-preview/` — минимальный API-only сервис (только
  `GET /healthz` и `POST /api/vinyl?mode=...`, без веб-UI и загрузки по URL),
  часть проекта под AGPL-3.0-only. Зависимости запинены (`Pillow`, `numpy`);
  запускается во внутренней сети compose с `read_only`, `cap_drop: ALL`,
  `no-new-privileges`. Смоук-тесты API — `services/vinyl-preview/tests/test_server.py`.

### Безопасность и публикация

- `.env`, `cookies.txt`, `data/` (identity), `dist/`, `.remote-host`, `*.log`
  в `.gitignore`; `.dockerignore` исключает их из контекста сборки.
- В контейнере non-root пользователь `bot`, `no-new-privileges:true`,
  `cap_drop: ALL`; identity бота хранится в volume `ts6dj-data`.
- В репозитории нет адресов серверов, паролей и cookies; `deploy.sh` берёт
  хост из `TS6DJ_REMOTE_HOST` или `.remote-host`.
- Не коммитьте реальные cookies и identity. Лицензия проекта — AGPL-3.0-only
  (`LICENSE`, поле `license` в `package.json`). Английский README — `README.en.md`.

## Команды

| Команда | Действие |
|---|---|
| `!play <ссылка \| запрос>` | трек/плейлист YouTube или первый результат поиска |
| `!play now <ссылка \| запрос>` | убрать текущий трек и сразу включить запрошенный |
| `!play next <ссылка \| запрос>` | поставить трек ближайшим в очереди (после текущего) |
| `!search <запрос>` | 5 результатов, затем `!play <номер>` |
| `!pause` / `!resume` / `!skip` / `!stop` | управление воспроизведением |
| `!queue` / `!remove N` / `!clear` / `!np` | очередь и текущий трек |
| `!radio [on\|off]` | авторекомендации после конца очереди |
| `!volume <0–150>` | громкость |
| `!help` | справка |

Синонимы: `!p`, `!s`, `!pa`, `!q`, `!rm`, `!vol`.

## Переменные окружения

Полный шаблон — `.env.example`. Основные:

- TeamSpeak: `TS_HOST` (обязательно), `TS_CHANNEL` (по умолчанию `Музыка`),
  `TS_NICKNAME`, `TS_SERVER_PASSWORD`, `TS_CHANNEL_PASSWORD`, `TS_PRIVILEGE_KEY`;
- команды и звук: `COMMAND_PREFIX`, `DEFAULT_VOLUME`, `VOLUME_MAX`, `SHOW_STATUS`,
  `AUTO_PAUSE`, `SEARCH_RESULTS`, `QUEUE_MAX`, `PLAYLIST_MAX`;
- данные и сеть: `DATA_DIR`, `CACHE_DIR`, `CACHE_MAX_MB`, `YTDLP_WORKERS`,
  `YT_DLP_COOKIES`, `YT_DLP_POT_BASE_URL`;
- радио: `RADIO_ENABLED`, `RADIO_TRACKS`, `RADIO_HISTORY`;
- аватарка: `VINYL_PREVIEW_URL` (в compose задаётся автоматически,
  `http://vinyl-preview:8000`; пусто — обычное превью трека),
  `AVATAR_NOW_PLAYING` (по умолчанию `true`; `false` — всегда дефолтная),
  `AVATAR_VINYL_ENABLED` (`true` — использовать vinyl-preview при заданном URL),
  `AVATAR_VINYL_MODE` (начальный режим, если в `avatar-state.json` ещё не выбран),
  `AVATAR_DEFAULT_FILE` (свой готовый файл дефолтной аватарки: PNG/JPEG ровно
  320×320 до 200 КБ, без авто-ресайза; пусто — встроенная
  `assets/avatar-default.png`);
- админ-панель: `ADMIN_USER`, `ADMIN_PASSWORD` (оба обязательны для включения),
  `ADMIN_BIND` (`127.0.0.1`), `ADMIN_PORT` (`8080`), `ADMIN_PUBLISH`
  (`127.0.0.1:8080`, только compose), `ADMIN_TLS_CERT`/`ADMIN_TLS_KEY`
  (PEM, включают HTTPS), `ADMIN_BEHIND_PROXY`, `ADMIN_TRUSTED_PROXIES`,
  `ADMIN_PUBLIC_ORIGIN`, `ADMIN_ALLOW_INSECURE`, `ADMIN_ALLOW_RESTART`,
  `LOG_FILE` (дублирование логов, в compose `/app/data/bot.log`),
  `LOG_MAX_MB`/`LOG_BACKUPS` (ротация); Caddy: `ADMIN_DOMAIN`,
  `CADDY_HTTP_PORT`/`CADDY_HTTPS_PORT`.
- yt-dlp лимиты: `YTDLP_WORKERS`, `YTDLP_MAX_QUEUE`, `YTDLP_MAX_DOWNLOADS`.

## Разработка и проверки

```bash
npm ci
npm run typecheck
npm test            # 123 теста: парсинг, очередь, кэш, чат, контроллер, ffmpeg, админ-панель, аватар
npm run build
npm run dev         # tsx + .env
```

Docker:

```bash
touch cookies.txt   # иначе Docker создаст каталог на месте bind-mount
cp .env.example .env
docker compose up -d --build
docker compose logs -f
```

`deploy.sh` (опционально, для своего сервера): `TS6DJ_REMOTE_HOST=user@host
./deploy.sh deploy` — typecheck + тесты, rsync, пересборка и рестарт контейнера.
`./deploy.sh deploy --env` (или `-e`) дополнительно копирует локальный `.env` на
сервер, сохраняя старый как `.env.bak.<timestamp>` (хранятся 5 последних копий;
права нового `.env` — 600). Без флага удалённый `.env` не трогается.
`./deploy.sh env` обновляет только `.env` на сервере и применяет конфигурацию
(`docker compose up -d`, без пересборки образа).

## Известные ограничения и диагностика

- **`Sign in to confirm you're not a bot` / `400 invalid argument`**: YouTube
  требует cookies для серверных IP; заполните `cookies.txt` (Netscape-формат) и
  перезапустите. Без cookies non-cookie клиенты часто получают bot-check.
- **`HTTP Error 403` при скачивании**: сломанная конфигурация клиента YouTube;
  breaker временно исключит её и переключится на следующую. Если сломаны все —
  обновите `yt-dlp` и `bgutil-provider` (YouTube меняет BotGuard/плеер).
- **Рекламная пауза ~5 с**: adctx-кандидат недоступен, сработал обычный клиент;
  `waitForStream` опрашивает поток каждые 250 мс вместо слепого сна.
- **Живые трансляции**: не поддерживаются, отфильтровываются в поиске и
  извлечении.
- **Кэш плеера и cookies в Docker**: volumes `yt-dlp-cache`, `bgutil-cache`,
  `ts6dj-data`; не удаляйте `ts6dj-data`, иначе бот потеряет identity и права.
- **Маршрутизации/VPN в проекте нет**: извлечение, проверка и скачивание идут
  с одного IP.
