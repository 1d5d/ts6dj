# ---------- Сборка ----------
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# ---------- Рантайм ----------
FROM node:22-bookworm-slim
WORKDIR /app

# ffmpeg — аудио-конвейер; python3/pip — свежий yt-dlp
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg python3 python3-pip ca-certificates tini \
    && rm -rf /var/lib/apt/lists/* \
    && pip install --break-system-packages --no-cache-dir yt-dlp "yt-dlp[default]" yt-dlp-ejs \
    && pip install --break-system-packages --no-cache-dir bgutil-ytdlp-pot-provider

# Непривилегированный пользователь
RUN useradd --create-home --shell /usr/sbin/nologin bot \
    # Каталог кэша yt-dlp (sigfuncs/плееры) должен существовать до монтирования
    # volume, иначе docker создаст его под root и бот не сможет писать кэш.
    && mkdir -p /home/bot/.cache/yt-dlp \
    && chown -R bot:bot /home/bot/.cache

COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./

RUN mkdir -p /app/data && chown -R bot:bot /app
USER bot

ENV DATA_DIR=/app/data
ENV NODE_ENV=production

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/index.js"]
