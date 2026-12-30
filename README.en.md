**English** | [Русский](README.md)

# ts6dj — TeamSpeak 6 music bot

The bot connects to a TeamSpeak 6 server as a client and plays music from YouTube
in a voice channel. Control is via TeamSpeak chat; commands are available to any user.

Runs on Ubuntu/Debian in Docker. Under the hood: Node.js + [teamspeak-js](https://github.com/HoneyBBQ/teamspeak-js)
(native TS3/TS6 protocol client, no official client or PulseAudio),
[yt-dlp](https://github.com/yt-dlp/yt-dlp) (search and stream extraction) and
ffmpeg (PCM → Opus, loudness normalization via loudnorm).

Architecture, code structure and key decisions are described in [CONTEXT.MD](CONTEXT.MD)
(in Russian).

## Features

- 🎵 YouTube search, single tracks and playlists
- 📥 Tracks are downloaded into a local LRU cache and played from disk — replays
  and queue transitions have almost no delay
- 📝 Queue: add, remove, clear, skip, "now playing" with a timestamp
- 🔊 Global volume and loudness normalization between tracks (loudnorm)
- ⏭ Next-track preloading — no silence between songs
- 💤 Auto-pause when nobody is in the channel
- ♻️ Auto-reconnect with anti-flood handling, survives server restarts
- 🖼 Bot avatar — preview of the current track (optionally on a vinyl record)
- 🖥 Lightweight web admin panel: queue, logs, YouTube config pool, status, avatar
- 🐳 Single container, bot identity is preserved in a volume

## Quick start (Docker)

Docker and the docker compose plugin are required.

```bash
git clone <repository-url> ts6dj && cd ts6dj
cp .env.example .env
touch cookies.txt  # placeholder for the bind mount; cookies can be added later
nano .env          # minimum: TS_HOST, TS_CHANNEL
docker compose up -d --build
docker compose logs -f
```

If YouTube responds with "Sign in to confirm you're not a bot", fill in `cookies.txt`
(see below). An empty file is valid too — the bot will start, but YouTube more often
requires cookies on server IPs.

Join the bot's channel and type `!help`.

## Installation without Docker (Ubuntu/Debian)

```bash
sudo apt install -y ffmpeg python3-pip nodejs npm
sudo python3 -m pip install --break-system-packages -U yt-dlp
npm ci && npm run build
cp .env.example .env && nano .env
npm start
```

For permanent operation, create a systemd unit (`/etc/systemd/system/ts6dj.service`):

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

## TeamSpeak 6 server setup

1. **Channel**: create a music channel (name = `TS_CHANNEL` in `.env`).
   The channel codec must be Opus (the default). The bot sends stereo Opus in
   "music" mode; clients play it in any Opus channel.
2. **Talk power**: if the channel requires talk power, grant it to the bot
   (server/channel group or a privilege key in `TS_PRIVILEGE_KEY`).
   Without talk power, the server silently does not relay the bot's voice.
3. **Anti-flood**: the bot respects pauses between commands itself (teamspeak-js
   middleware). Under strict server limits, commands may respond more slowly — that is normal.
4. **Identity**: on first start the bot creates an identity (`data/identity.txt`).
   Keep it: with a new identity the bot becomes a "new client" and loses its rights.
   To transfer rights, it is better to assign them via a group using the bot's UID
   (shown in the logs on first join).

## Commands

| Command | Action |
|---|---|
| `!play <url>` | Play a YouTube track (or playlist) |
| `!play <query>` | Search YouTube and play the first result |
| `!play now <url \| query>` | Replace the current track and play immediately |
| `!play next <url \| query>` | Put the track next in the queue (plays after the current one) |
| `!search <query>` | Find 5 tracks, then `!play <number>` |
| `!pause` / `!resume` | Pause / resume |
| `!skip` | Next track |
| `!queue` | Queue with timestamps |
| `!remove <number>` | Remove a track from the queue |
| `!clear` | Clear the queue (the current track keeps playing) |
| `!np` | What is playing now |
| `!radio` | Radio status (auto-recommendations after the queue ends) |
| `!radio on` / `!radio off` | Enable / disable radio |
| `!volume <0-150>` | Volume |
| `!stop` | Stop and clear the queue |
| `!help` | Help |

Short aliases: `!p`, `!s`, `!pa`, `!q`, `!rm`, `!vol`.

## Radio (auto-recommendations)

When the queue ends, the bot keeps playing by itself: it takes a YouTube mix
("radio") built from the last played track and adds 3 related tracks
(configurable via `RADIO_TRACKS`). While the last track in the queue is still
playing, recommendations are already being downloaded in the background — so the
transition is seamless. Recent tracks are not repeated (history `RADIO_HISTORY`,
default 30). Additions are announced in the channel ("📻 Radio added N tracks…");
disable with `!radio off` or `RADIO_ENABLED=0`.

## Bot avatar

The bot uses the current track preview as its avatar; while idle, after `!stop`
and when `AVATAR_NOW_PLAYING=0`, it uses the default image
`assets/avatar-default.png`.

- The preview is downloaded from i.ytimg.com (`mqdefault.jpg`, fallback
  `hqdefault.jpg`).
- If `VINYL_PREVIEW_URL` is set (in docker compose — `http://vinyl-preview:8000`),
  the image is sent to the `vinyl-preview` sidecar, which renders it on a vinyl
  record (320×320 PNG). The mode is selected in the admin panel (Status tab, Avatar
  card): stretch, crop, contain, ring; the choice is stored in
  `data/avatar-state.json` and survives restarts.
- If the sidecar is unavailable or returns an error, the plain track preview is
  used; the sidecar status and the last error are shown in the admin panel.
- On any failure (no preview, TeamSpeak upload error) the bot falls back to the
  default avatar; if even that is unavailable, the avatar is cleared.
- `AVATAR_DEFAULT_FILE` is a ready-made PNG/JPEG exactly 320×320, at most 200 KB
  (no automatic resizing); an unsuitable file is ignored with a warning and the
  built-in image is used.

Variables: `VINYL_PREVIEW_URL`, `AVATAR_VINYL_ENABLED`, `AVATAR_VINYL_MODE`,
`AVATAR_NOW_PLAYING`, `AVATAR_DEFAULT_FILE` (see `.env.example`).

## If YouTube responds with "Sign in to confirm you're not a bot"

YouTube often blocks anonymous downloads from server IPs. Two components are needed:

**1. Browser cookies:**

1. In a browser where you are signed in to YouTube, export cookies using the
   "Get cookies.txt LOCALLY" extension (Netscape format) for the youtube.com domain.
2. Save the file as `cookies.txt` next to `docker-compose.yml`.
3. `docker-compose.yml` already mounts the file into the container and sets
   `YT_DLP_COOKIES=/app/cookies.txt`. yt-dlp workers read the shared file but
   write only to their own private copies, so the shared `cookies.txt` is not
   corrupted by concurrent requests.
4. Restart: `docker compose up -d --build`.

**2. JavaScript runtime for the "n challenge"** (recent yt-dlp):

yt-dlp solves YouTube's protection with a JS script; by default only deno is enabled.
The bot passes `--js-runtimes node` (node is present in the image), and the solver
package `yt-dlp-ejs` is installed in the Dockerfile. If installing dependencies
manually: `pip install "yt-dlp[default]" yt-dlp-ejs`.

**2a. PO Token — cold-start speedup (recommended)**

By default, yt-dlp downloads the YouTube JS player for every track and runs the
obfuscated n-transform in node (~3.5–4 s on a weak CPU). The compose file already
includes the [bgutil-ytdlp-pot-provider](https://github.com/Brainicism/bgutil-ytdlp-pot-provider)
service: it generates PO tokens (Proof of Origin) in a warm node process (~40 ms per
token), so yt-dlp does not run the solver for every track. Nothing needs to be
configured — the bot passes `--extractor-args youtubepot-bgutilhttp:base_url=...`
automatically (variable `YT_DLP_POT_BASE_URL`).

The solver cache (`/home/bot/.cache/yt-dlp`) is stored in the `yt-dlp-cache` volume
so JS players are not re-downloaded after a restart. The plugin needs periodic
updates together with yt-dlp (YouTube changes BotGuard):
`docker compose pull bgutil-provider && docker compose up -d --build`.

**3. YouTube player config pool and 403 fallback**

The bot does not pin a single YouTube client; it iterates configurations by priority:
first `tv_embedded` / `tv_samsung` / `web_music` with `use_ad_playback_context=true`
(no ad pause), then the same clients without it (waiting for `available_at`).
All use the GVS PO token (`fetch_pot=always`), which provides Opus 251 (~130 kbps).

For each candidate, the bot:

1. extracts metadata and the stream URL via `yt-dlp --dump-single-json` without downloading;
2. checks the URL with a short 1 MB Range request: `403` immediately rejects a broken
   configuration, `206` means the stream is ready;
3. for a regular client with ads, instead of blindly sleeping until `available_at`,
   polls the URL every 250 ms and starts downloading as soon as the stream opens;
4. downloads the file to `.part` and atomically renames it to `${id}.${ext}` in the
   LRU cache (`CACHE_MAX_MB`, default 512 MB).

If a candidate returns `403`, a circuit breaker temporarily (from 15 to 60 minutes)
excludes it from rotation so subsequent tracks do not waste time on a known-broken
option. After the cooldown the candidate is probed once again; a successful response
returns it to the pool. The logs show which candidate succeeded and how long it took.

Cached files allow instant track replays and queue transitions: up to 2 upcoming
tracks are downloaded in the background during playback.

Check from inside the container:

```bash
docker compose exec ts6dj yt-dlp --js-runtimes node \
  --cookies /app/cookies.txt --no-playlist -f bestaudio \
  --print "%(title)s" "https://www.youtube.com/watch?v=A2VpR8HahKc"
```

## Web admin panel

The built-in lightweight panel (no external dependencies, `node:http/https`) is
enabled by setting `ADMIN_USER` and `ADMIN_PASSWORD` in `.env`. Without them the
panel does not start.

Sections:

- **Queue** — view, add by URL/search (queue / next / now), move, remove, clear;
  pause, resume, skip, stop, volume, radio.
- **Logs** — the last 2000 lines in memory with a live tail (SSE) and optional
  duplication to `LOG_FILE` (Docker default `/app/data/bot.log`).
- **Configurations** — YouTube pool circuit breaker state, enable/disable
  candidates, reorder priorities, reset breaker, test run a candidate. Changes
  are saved to `data/admin-state.json` and survive restarts.
- **Status** — TS connection, uptime, track cache (size/limit), yt-dlp workers,
  cookies/PO provider; the Avatar card (vinyl mode, preview, `vinyl-preview`
  status and last error); cache cleanup and bot restart (Docker brings the
  container back thanks to `restart: unless-stopped`).
- **Video thumbnails** — previews in search, queue and header (now playing).
  Images are fetched server-side via `GET /api/thumb/<id>` (auth required) from
  i.ytimg.com and cached in memory, so the client browser does not need YouTube
  access.

Access and security:

- Authentication — login form, session cookie (`HttpOnly`, `SameSite=Strict`,
  `Secure` over HTTPS or behind a trusted proxy), 12-hour session. CSRF protection
  (custom header, `Origin`/`ADMIN_PUBLIC_ORIGIN`, `Sec-Fetch-Site`), per-IP login
  throttling (5 failures → 5-minute lockout), a global distributed-guess breaker,
  and API/endpoint rate limits.
- Bot restart (`POST /api/bot/restart`) requires re-entering the password; disable
  it with `ADMIN_ALLOW_RESTART=0`.
- Outside Docker the listen address is `ADMIN_BIND` (default `127.0.0.1`, port
  `ADMIN_PORT=8080`). A partial `ADMIN_TLS_CERT`/`ADMIN_TLS_KEY` pair or a
  non-loopback bind without TLS fails startup (use `ADMIN_ALLOW_INSECURE=1` only
  deliberately).
- In Docker the panel listens on `0.0.0.0` inside the container; host exposure is
  controlled by `ADMIN_PUBLISH` (default `127.0.0.1:8080`, host only). Do not
  publish the panel port directly to the internet.
- HTTPS: set `ADMIN_TLS_CERT` and `ADMIN_TLS_KEY` (PEM files; in Docker mount the
  certificate directory to `/app/certs:ro` and use paths like `/app/certs/...`).
- The recommended public setup is the bundled Caddy service (`caddy` profile,
  `Caddyfile`, automatic Let's Encrypt TLS). Set `ADMIN_DOMAIN=admin.example.com`,
  `ADMIN_BEHIND_PROXY=1`, `ADMIN_PUBLIC_ORIGIN=https://admin.example.com`,
  `ADMIN_TRUSTED_PROXIES=172.30.0.254` and run
  `docker compose -f docker-compose.yml -f compose.caddy.yml --profile caddy up -d`. Caddy publishes only 80/443 (override
  with `CADDY_HTTP_PORT`/`CADDY_HTTPS_PORT` if busy) and proxies to `ts6dj:8080`
  over the internal network; `ts6dj` stays bound to localhost and Docker networks.
  HSTS, CSP, Permissions-Policy and COOP/CORP headers are sent automatically.
- Never commit secrets or `.env`; restrict `.env` permissions (`chmod 600`).

## Structure and development

```bash
npm ci            # dependencies
npm run dev       # dev mode (tsx)
npm test          # unit tests (vitest)
npm run typecheck # tsc --noEmit
```

Sources are in `src/`: TS connection (`ts/`), chat commands (`ts/chat.ts`),
audio pipeline (`audio/`: yt-dlp → ffmpeg → Opus), queue (`queue/`),
admin panel (`admin/`). The vinyl avatar sidecar lives in
`services/vinyl-preview/` (Python/Pillow, HTTP API only: `GET /healthz` and
`POST /api/vinyl?mode=...`).

## License

This project is licensed under the [GNU Affero General Public License v3](LICENSE)
(AGPL-3.0-only). The source code is available in this repository; if you run a
modified version as a network service, you must offer its users access to the
corresponding source code (section 13 of the AGPL).

## Legal notice

This project is not affiliated with TeamSpeak Systems GmbH. You are responsible
for your right to play the content and for complying with YouTube's terms.

## Permissions and limits

`CHAT_ACCESS=friends` allows all commands. In `public` mode only clients in the bot's channel may issue commands. DJs in `DJ_UIDS` control playback and next/now. Moderators in `MODERATOR_UIDS` also manage the queue and stop playback. Separate UIDs with commas. Use `!queue 2` for page two. The global failure budget applies before password verification, including valid passwords, until a slot opens in the one-minute window.

For Docker HTTP on localhost set `ADMIN_ALLOW_INSECURE=1` and `ADMIN_PUBLISH=127.0.0.1:8080`. For Caddy set `ADMIN_ALLOW_INSECURE=0`, `ADMIN_BEHIND_PROXY=1`, an HTTPS `ADMIN_PUBLIC_ORIGIN` and run `docker compose -f docker-compose.yml -f compose.caddy.yml --profile caddy up -d`. For direct TLS supply both certificate and key paths and keep `ADMIN_BEHIND_PROXY=0`.
