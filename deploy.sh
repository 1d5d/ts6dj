#!/usr/bin/env bash
# Деплой и управление ts6dj на удалённом сервере.
#
# Адрес сервера НЕ хранится в репозитории: задайте его
#   - переменной окружения TS6DJ_REMOTE_HOST (например, root@1.2.3.4), или
#   - файлом .remote-host в корне проекта (в .gitignore).
#
# Использование:
#   ./deploy.sh deploy    — проверить код локально, синхронизировать, пересобрать образ, перезапустить
#   ./deploy.sh deploy --env — то же + обновить .env на сервере (локальный .env → remote, с бэкапом)
#   ./deploy.sh env       — только обновить .env на сервере (с бэкапом) и применить конфигурацию
#   ./deploy.sh logs      — логи бота (docker logs -f)
#   ./deploy.sh restart   — перезапустить контейнер
#   ./deploy.sh status    — статус контейнера и последние строки лога
#   ./deploy.sh sh        — shell внутрь контейнера
#   ./deploy.sh check [url] — проверить резолв YouTube кодом бота внутри контейнера
#   ./deploy.sh cmd '...' — выполнить команду на хосте через ssh
set -euo pipefail
cd "$(dirname "$0")"

HOST="${TS6DJ_REMOTE_HOST:-$(cat .remote-host 2>/dev/null || true)}"
REMOTE_DIR="${TS6DJ_REMOTE_DIR:-/root/ts6dj}"
CONTAINER="${TS6DJ_CONTAINER:-ts6dj}"
ENV_FILE="${TS6DJ_ENV_FILE:-.env}"

if [ -z "${HOST}" ]; then
  echo "Не задан адрес сервера. TS6DJ_REMOTE_HOST=user@host ./deploy.sh ... или запишите его в .remote-host" >&2
  exit 1
fi

[[ "$REMOTE_DIR" =~ ^/[a-zA-Z0-9_./-]+$ && "$REMOTE_DIR" != *..* && "$REMOTE_DIR" != / ]] || exit 2
[[ "$CONTAINER" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]] || exit 2
[[ "$HOST" != -* ]] || exit 2

remote() { ssh -o BatchMode=yes "$HOST" "$@"; }

sync_code() {
  git ls-files --cached --others --exclude-standard -z -- src services vendor assets Dockerfile Caddyfile package.json package-lock.json tsconfig.json tsconfig.tests.json docker-compose.yml compose.caddy.yml ytdlp_worker.py .dockerignore .env.example |
    rsync -az --from0 --files-from=- --exclude='.env' --include='.env.example' --exclude='.env.*' --exclude='cookies.txt' --exclude='*.log*' --exclude='*.pem' --exclude='certs/' --exclude='data/' ./ "$HOST:$REMOTE_DIR/"

}

# Копирует локальный .env на сервер. Старый удалённый .env сохраняется рядом
# как .env.bak.<timestamp> (хранятся 5 последних копий). Локальный .env
# становится источником истины для сервера.
sync_env() {
  if [ ! -f "${ENV_FILE}" ]; then
    echo "Локальный ${ENV_FILE} не найден — обновлять нечего" >&2
    exit 1
  fi
  echo "==> Обновление .env на сервере (с резервной копией)"
  remote "cd $REMOTE_DIR && if [ -f .env ]; then umask 077 && chmod 600 .env && cp .env .env.bak.\$(date +%Y%m%d-%H%M%S); fi && ls -1t .env.bak.* 2>/dev/null | tail -n +6 | xargs -r rm -f --"
  chmod 600 -- "$ENV_FILE"
  rsync -az --no-owner --no-group --chmod=F600 "${ENV_FILE}" "$HOST:$REMOTE_DIR/.env"
}

verify_stack() {
  remote "cd $REMOTE_DIR && docker compose up -d --no-build --wait --wait-timeout 120 && test \"\$(docker compose ps -q ts6dj)\" = \"\$(docker inspect --format '{{.Id}}' $CONTAINER)\" && test \"\$(docker inspect --format '{{.State.Health.Status}}' $CONTAINER)\" = healthy" || {
    remote "cd $REMOTE_DIR && docker compose ps -a && docker logs $CONTAINER --tail 20" >&2
    return 1
  }
}

case "${1:-deploy}" in
  deploy)
    SYNC_ENV=0
    for arg in "${@:2}"; do
      case "${arg}" in
        --env|-e) SYNC_ENV=1 ;;
        *) echo "Неизвестный аргумент deploy: ${arg}" >&2; exit 1 ;;
      esac
    done
    echo "==> Локальная проверка (typecheck + тесты)"
    npm run --silent typecheck
    npm test --silent
    echo "==> Проверка production-зависимостей"
    npm audit --omit=dev --audit-level=high
    echo "==> Синхронизация кода → $HOST:$REMOTE_DIR"
    sync_code
    if [ "${SYNC_ENV}" = 1 ]; then
      sync_env
    fi
    echo "==> Сборка образа и запуск"
    remote "cd $REMOTE_DIR && bash -o pipefail -c 'docker compose up -d --build 2>&1 | tail -20'"
    verify_stack
    ;;
  env)
    sync_env
    echo "==> Применение конфигурации"
    remote "cd $REMOTE_DIR && docker compose up -d"
    verify_stack
    ;;
  logs)
    remote "docker logs -f $CONTAINER"
    ;;
  restart)
    remote "cd $REMOTE_DIR && docker compose restart"
    verify_stack
    ;;
  status)
    remote "docker inspect --format '{{.Name}} {{.State.Status}} {{.State.Health.Status}}' $CONTAINER && docker logs $CONTAINER --tail 15 2>&1"
    ;;
  sh)
    ssh -t "$HOST" "cd $REMOTE_DIR && docker exec -it $CONTAINER sh"
    ;;
  check)
    URL="${2:-https://www.youtube.com/watch?v=A2VpR8HahKc}"
    printf '%s' "$URL" | remote "docker exec -i -w /app $CONTAINER node --input-type=module -e \"
      import {readFileSync} from 'node:fs';
      const { resolveStream, shutdownWorkers } = await import('/app/dist/audio/ytdlp.js');
      try {
        const stream = await resolveStream(readFileSync(0,'utf8'));
        console.log('resolveStream OK:', stream.title);
      } finally { await shutdownWorkers(); }
    \""
    ;;
  cmd)
    shift
    remote "$*"
    ;;
  *)
    grep '^#   \./deploy' "$0" | sed 's/^# *//'
    exit 1
    ;;
esac
