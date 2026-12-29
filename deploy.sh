#!/usr/bin/env bash
# Деплой и управление ts6dj на удалённом сервере.
#
# Адрес сервера НЕ хранится в репозитории: задайте его
#   - переменной окружения TS6DJ_REMOTE_HOST (например, root@1.2.3.4), или
#   - файлом .remote-host в корне проекта (в .gitignore).
#
# Использование:
#   ./deploy.sh deploy    — проверить код локально, синхронизировать, пересобрать образ, перезапустить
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

if [ -z "${HOST}" ]; then
  echo "Не задан адрес сервера. TS6DJ_REMOTE_HOST=user@host ./deploy.sh ... или запишите его в .remote-host" >&2
  exit 1
fi

RSYNC_EXCLUDES=(
  --exclude .git
  --exclude node_modules
  --exclude dist
  --exclude data
  --exclude cookies.txt
  --exclude .env
  --exclude .remote-host
  --exclude plans
)

remote() { ssh -o BatchMode=yes "$HOST" "$@"; }

sync_code() {
  rsync -az --delete "${RSYNC_EXCLUDES[@]}" ./ "$HOST:$REMOTE_DIR/"
}

case "${1:-deploy}" in
  deploy)
    echo "==> Локальная проверка (typecheck + тесты)"
    npm run --silent typecheck
    npm test --silent
    echo "==> Синхронизация кода → $HOST:$REMOTE_DIR"
    sync_code
    echo "==> Сборка образа и запуск"
    remote "cd $REMOTE_DIR && docker compose up -d --build 2>&1 | tail -5"
    echo "==> Статус через 8 секунд"
    sleep 8
    remote "docker ps --filter name=$CONTAINER --format '{{.Status}}' && docker logs $CONTAINER --since 1m 2>&1 | tail -8"
    ;;
  logs)
    remote "docker logs -f $CONTAINER"
    ;;
  restart)
    remote "cd $REMOTE_DIR && docker compose restart && docker logs $CONTAINER --since 1m 2>&1 | tail -5"
    ;;
  status)
    remote "docker ps --filter name=$CONTAINER --format 'table {{.Names}}\t{{.Status}}\t{{.Image}}'; echo '--- лог (последние 15 строк) ---'; docker logs $CONTAINER --tail 15 2>&1"
    ;;
  sh)
    ssh -t "$HOST" "cd $REMOTE_DIR && docker exec -it $CONTAINER sh"
    ;;
  check)
    URL="${2:-https://www.youtube.com/watch?v=A2VpR8HahKc}"
    remote "docker exec -w /app $CONTAINER node --input-type=module -e \"
      const { resolveStream, searchTracks } = await import('/app/dist/audio/ytdlp.js');
      const s = await resolveStream('${URL}');
      console.log('resolveStream OK:', s.title, '| live:', s.isLive);
      const found = await searchTracks('test music', 1);
      console.log('searchTracks OK:', found[0]?.title);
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
