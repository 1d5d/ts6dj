# vinyl-preview

Внутренний API-only sidecar бота `ts6dj`: рисует исходное изображение на
виниловой пластинке и возвращает PNG 320×320. Является частью проекта `ts6dj`
и распространяется под той же лицензией AGPL-3.0-only (см. корневой `LICENSE`).

## API

- `GET /healthz` — `200 {"status":"ok","service":"vinyl-preview","version":"…"}`.
- `POST /api/vinyl?mode=<crop|contain|ring|stretch>` — тело запроса: байты
  изображения (`Content-Type: image/*` или `application/octet-stream`).
  Ответ: `200 image/png` 320×320, заголовки `X-Output-Width`,
  `X-Output-Height`, `X-Render-Mode`. Ошибки: `400` (неизвестный режим),
  `413` (слишком большой файл/много пикселей), `415`, `422` (битое изображение),
  `503` (перегрузка). Формат ошибки: `{"error":{"code":"…","message":"…"}}`.

Веб-интерфейса, статики и загрузки по URL нет: сервис принимает только тело
запроса от бота.

## Переменные окружения

`HOST` (127.0.0.1), `PORT` (8000), `VINYL_MAX_UPLOAD_MB` (25),
`VINYL_MAX_PIXELS` (16 000 000), `VINYL_MAX_CONCURRENCY` (2),
`VINYL_MAX_CONNECTIONS` (16). Поддерживаются только JPEG, PNG и WebP.

## Разработка и тесты

```bash
cd services/vinyl-preview
python3 -m unittest discover -s tests -v
```

Зависимости запинены в `requirements.txt` (`Pillow==13.0.0`, `numpy==2.6.0`; установка с `--require-hashes`).
