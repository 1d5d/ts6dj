# ---------- Сборка ----------
FROM node:22.24.0-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS build
WORKDIR /app
COPY package.json package-lock.json ./
# Локальный патч @discordjs/node-pre-gyp под tar@8 (см. vendor/README.md)
COPY vendor ./vendor
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# ---------- Рантайм ----------
FROM node:22.24.0-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e
WORKDIR /app

# ffmpeg — аудио-конвейер; python3/pip — свежий yt-dlp
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg python3 python3-pip ca-certificates tini \
    && rm -rf /var/lib/apt/lists/* \
    && pip install --break-system-packages --no-cache-dir \
         "yt-dlp[default]==2026.12.12" "yt-dlp-ejs==0.9.0" "bgutil-ytdlp-pot-provider==2.0.2"

# Включаем встроенный кэш предобработанного player JS (в апстриме выключен):
# без него yt-dlp-ejs прогоняет ~3-МБ плеер через node на каждом треке
# (~3–4 с на 1 vCPU), с кэшем — ~0.5 с.
RUN python3 - <<'PY'
from pathlib import Path
import yt_dlp
path = Path(yt_dlp.__file__).parent / "extractor/youtube/jsc/_builtin/ejs.py"
source = path.read_text(encoding="utf-8")
old = "_ENABLE_PREPROCESSED_PLAYER_CACHE = False"
new = "_ENABLE_PREPROCESSED_PLAYER_CACHE = True"
if old in source:
    path.write_text(source.replace(old, new, 1), encoding="utf-8")
elif new not in source:
    raise SystemExit("ejs.py layout changed: cache flag not found")
PY

# Непривилегированный пользователь
RUN useradd --create-home --shell /usr/sbin/nologin bot \
    # Каталог кэша yt-dlp (sigfuncs/плееры) должен существовать до монтирования
    # volume, иначе docker создаст его под root и бот не сможет писать кэш.
    && mkdir -p /home/bot/.cache/yt-dlp \
    && chown -R bot:bot /home/bot/.cache

COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY ytdlp_worker.py ./
COPY assets ./assets
COPY package.json ./

RUN mkdir -p /app/data && chown -R bot:bot /app
USER bot

ENV DATA_DIR=/app/data
ENV NODE_ENV=production
ENV PYTHONDONTWRITEBYTECODE=1

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/index.js"]
