"""HTTP API рендера превью трека на виниловой пластинке.

Сервис используется ботом как внутренний sidecar: только ``GET /healthz`` и
``POST /api/vinyl?mode=...`` (PNG 320×320 в ответе). Веб-интерфейса и
загрузки по URL здесь нет.
"""

from __future__ import annotations

import argparse
import json
import os
import threading
from dataclasses import dataclass, replace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import parse_qs, urlsplit

from . import OUTPUT_SIZE, __version__
from .render import (
    ImageProcessingError,
    normalize_mode,
    render_vinyl,
)

API_PATH = "/api/vinyl"
HEALTH_PATH = "/healthz"
RENDER_WAIT_TIMEOUT = 2.0


def _env_int(name: str, default: int, minimum: int, maximum: int) -> int:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    try:
        value = int(raw)
    except ValueError:
        raise SystemExit(f"{name} должно быть целым числом.") from None
    if not minimum <= value <= maximum:
        raise SystemExit(f"{name} должно быть в диапазоне {minimum}..{maximum}.")
    return value


@dataclass(frozen=True)
class ServerConfig:
    host: str = "127.0.0.1"
    port: int = 8000
    max_upload_bytes: int = 2 * 1024 * 1024
    max_pixels: int = 16_000_000
    max_concurrency: int = 1
    max_connections: int = 6

    @classmethod
    def from_env(cls) -> "ServerConfig":
        return cls(
            host=os.environ.get("HOST", "127.0.0.1"),
            port=_env_int("PORT", 8000, 1, 65535),
            max_upload_bytes=_env_int("VINYL_MAX_UPLOAD_MB", 2, 1, 4) * 1024 * 1024,
            max_pixels=_env_int("VINYL_MAX_PIXELS", 16_000_000, 1_000_000, 100_000_000),
            max_concurrency=_env_int("VINYL_MAX_CONCURRENCY", 1, 1, 1),
            max_connections=_env_int("VINYL_MAX_CONNECTIONS", 6, 1, 16),
        )


class RequestError(Exception):
    def __init__(
        self,
        status: int,
        code: str,
        message: str,
        headers: dict[str, str] | None = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.headers = headers or {}


class VinylHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    request_queue_size = 16

    def __init__(self, config: ServerConfig) -> None:
        self.config = config
        self.render_slots = threading.BoundedSemaphore(config.max_concurrency)
        self._connections = threading.BoundedSemaphore(config.max_connections)
        super().__init__((config.host, config.port), VinylRequestHandler)

    def process_request(self, request: Any, client_address: Any) -> None:
        if not self._connections.acquire(blocking=False):
            # Перегрузка: не создаём поток и сразу закрываем соединение.
            super().shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except Exception:
            self._connections.release()
            raise

    def process_request_thread(self, request: Any, client_address: Any) -> None:
        try:
            super().process_request_thread(request, client_address)
        finally:
            self._connections.release()


def _requested_mode(raw: Any) -> str:
    """Validate a render mode coming from the request; errors become HTTP 400."""
    try:
        return normalize_mode(raw)
    except ImageProcessingError as exc:
        raise RequestError(400, exc.code, exc.message) from None


class VinylRequestHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "VinylPreview"
    sys_version = ""
    timeout = 15.0
    server: VinylHTTPServer

    # ------------------------------------------------------------------ utils
    def version_string(self) -> str:  # noqa: D102
        return self.server_version

    def log_request(self, code: int | str = "-", size: int | str = "-") -> None:  # noqa: D102
        path = urlsplit(getattr(self, "path", "")).path or "/"
        print(
            f"[vinyl] {self.log_date_time_string()} {self.address_string()} "
            f"{self.command} {path} → {code}"
        )

    def log_message(self, fmt: str, *args: Any) -> None:  # noqa: D102
        print(f"[vinyl] {self.log_date_time_string()} {fmt % args}")

    def _send_bytes(
        self,
        status: int,
        body: bytes,
        content_type: str | None,
        *,
        headers: dict[str, str] | None = None,
        send_body: bool = True,
        cache_control: str | None = None,
    ) -> None:
        try:
            self.send_response(status)
            bodyless_status = status in (204, 304)
            if content_type and not bodyless_status:
                self.send_header("Content-Type", content_type)
            if not bodyless_status:
                self.send_header("Content-Length", str(len(body)))
            if cache_control:
                self.send_header("Cache-Control", cache_control)
            self.send_header("X-Content-Type-Options", "nosniff")
            for key, value in (headers or {}).items():
                self.send_header(key, value)
            self.end_headers()
            if send_body and body and not bodyless_status:
                self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True

    def _send_json(
        self,
        status: int,
        payload: dict[str, Any],
        *,
        headers: dict[str, str] | None = None,
        send_body: bool = True,
    ) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self._send_bytes(
            status,
            body,
            "application/json; charset=utf-8",
            headers=headers,
            send_body=send_body,
            cache_control="no-store",
        )

    def _send_error(
        self,
        status: int,
        code: str,
        message: str,
        *,
        headers: dict[str, str] | None = None,
        send_body: bool = True,
    ) -> None:
        # Errors are terminal for this connection: request bodies may not have
        # been consumed, so closing avoids desynchronising keep-alive.
        if self.command == "POST":
            self.close_connection = True
        extra = {"Connection": "close"} if self.command == "POST" else {}
        extra.update(headers or {})
        self._send_json(
            status,
            {"error": {"code": code, "message": message}},
            headers=extra,
            send_body=send_body,
        )

    def _read_body(self, limit: int) -> bytes:
        if self.headers.get("Transfer-Encoding", "").lower().strip():
            raise RequestError(
                411,
                "length_required",
                "Передача по частям не поддерживается: укажите Content-Length.",
            )
        raw_length = self.headers.get("Content-Length")
        if raw_length is None:
            raise RequestError(411, "length_required", "В запросе не указан размер данных.")
        try:
            length = int(raw_length)
        except (TypeError, ValueError):
            raise RequestError(400, "invalid_request", "Некорректный Content-Length.") from None
        if length <= 0:
            raise RequestError(400, "empty_body", "Тело запроса пустое.")
        if length > limit:
            megabytes = max(1, limit // (1024 * 1024))
            raise RequestError(
                413,
                "too_large",
                f"Изображение слишком большое. Максимум — {megabytes} МБ.",
            )
        data = self.rfile.read(length)
        if len(data) != length:
            raise RequestError(400, "invalid_request", "Запрос оборвался до конца передачи.")
        return data

    # ----------------------------------------------------------------- routes
    def do_HEAD(self) -> None:  # noqa: N802
        self._handle_get(send_body=False)

    def do_GET(self) -> None:  # noqa: N802
        self._handle_get(send_body=True)

    def _handle_get(self, *, send_body: bool) -> None:
        try:
            path = urlsplit(self.path).path
            if path == HEALTH_PATH:
                self._send_json(
                    200,
                    {"status": "ok", "service": "vinyl-preview", "version": __version__},
                    send_body=send_body,
                )
            elif path == API_PATH:
                self._send_error(
                    405,
                    "method_not_allowed",
                    "Используйте POST с байтами изображения в теле запроса.",
                    headers={"Allow": "POST"},
                    send_body=send_body,
                )
            else:
                self._send_error(404, "not_found", "Метод API не найден.", send_body=send_body)
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True
        except Exception:  # pragma: no cover - last-resort guard
            self._send_error(500, "internal_error", "Внутренняя ошибка сервера.", send_body=send_body)

    def do_POST(self) -> None:  # noqa: N802
        try:
            parsed = urlsplit(self.path)
            if parsed.path != API_PATH:
                self._send_error(404, "not_found", "Метод API не найден.")
                return
            self._handle_api_post(parsed.query)
        except RequestError as exc:
            self._send_error(exc.status, exc.code, exc.message, headers=exc.headers)
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True
        except Exception:  # pragma: no cover - last-resort guard
            self._send_error(500, "internal_error", "Внутренняя ошибка сервера.")

    # ------------------------------------------------------------------- API
    def _query_mode(self, query: str) -> str | None:
        values = parse_qs(query, keep_blank_values=True).get("mode", [])
        if not values:
            return None
        return values[-1].strip() or None

    def _handle_api_post(self, query: str) -> None:
        content_type = self.headers.get("Content-Type", "")
        media_type = content_type.split(";", 1)[0].strip().lower()
        if not (
            media_type.startswith("image/")
            or media_type in ("application/octet-stream", "binary/octet-stream", "")
        ):
            raise RequestError(
                415,
                "unsupported_media_type",
                "Отправьте изображение как image/* или application/octet-stream.",
            )

        config = self.server.config
        image = self._read_body(config.max_upload_bytes)
        self._process_image(image, mode=self._query_mode(query))

    def _process_image(
        self,
        image: bytes,
        *,
        mode: str | None = None,
    ) -> None:
        selected_mode = _requested_mode(mode)
        config = self.server.config
        acquired = self.server.render_slots.acquire(timeout=RENDER_WAIT_TIMEOUT)
        if not acquired:
            raise RequestError(
                503,
                "busy",
                "Сервис сейчас загружен. Попробуйте повторить запрос через несколько секунд.",
                headers={"Retry-After": "3"},
            )
        try:
            try:
                result = render_vinyl(
                    image, max_pixels=config.max_pixels, mode=selected_mode
                )
            except ImageProcessingError as exc:
                if exc.code == "too_many_pixels":
                    status = 413
                elif exc.code == "invalid_mode":
                    status = 400
                else:
                    status = 422
                raise RequestError(status, exc.code, exc.message) from None
        finally:
            self.server.render_slots.release()

        headers = {
            "Content-Disposition": f'inline; filename="vinyl-{OUTPUT_SIZE}x{OUTPUT_SIZE}.png"',
            "Cache-Control": "no-store",
            "X-Output-Width": str(result.width),
            "X-Output-Height": str(result.height),
            "X-Render-Mode": result.mode,
        }
        if result.source_width and result.source_height:
            headers["X-Source-Width"] = str(result.source_width)
            headers["X-Source-Height"] = str(result.source_height)
        self._send_bytes(200, result.data, "image/png", headers=headers)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="vinyl-preview",
        description="Сервис: печатает изображение на виниловой пластинке (PNG 320×320).",
    )
    parser.add_argument("--host", help="Интерфейс прослушивания (по умолчанию HOST или 127.0.0.1).")
    parser.add_argument("--port", type=int, help="Порт (по умолчанию PORT или 8000).")
    parser.add_argument("--max-upload-mb", type=int, help="Максимальный размер загружаемого изображения, МБ.")
    parser.add_argument("--max-pixels", type=int, help="Максимум пикселей во входном изображении.")
    parser.add_argument("--max-concurrency", type=int, help="Число одновременных рендеров.")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    config = ServerConfig.from_env()

    overrides: dict[str, Any] = {}
    if args.host is not None:
        overrides["host"] = args.host
    if args.port is not None:
        if not 1 <= args.port <= 65535:
            parser.error("--port должен быть в диапазоне 1..65535")
        overrides["port"] = args.port
    if args.max_upload_mb is not None:
        if not 1 <= args.max_upload_mb <= 512:
            parser.error("--max-upload-mb должен быть в диапазоне 1..512")
        overrides["max_upload_bytes"] = args.max_upload_mb * 1024 * 1024
    if args.max_pixels is not None:
        if not 1_000_000 <= args.max_pixels <= 500_000_000:
            parser.error("--max-pixels должен быть в диапазоне 1 000 000..500 000 000")
        overrides["max_pixels"] = args.max_pixels
    if args.max_concurrency is not None:
        if args.max_concurrency != 1:
            parser.error("--max-concurrency должен быть равен 1")
        overrides["max_concurrency"] = args.max_concurrency
    config = replace(config, **overrides)

    try:
        httpd = VinylHTTPServer(config)
    except OSError as exc:
        print(f"Не удалось запустить сервер на {config.host}:{config.port}: {exc}")
        return 1

    shown_host = config.host if config.host not in ("0.0.0.0", "::") else "localhost"
    print(f"Vinyl Preview {__version__} запущен: http://{shown_host}:{httpd.server_address[1]}")
    print(f"Лимит файла: {config.max_upload_bytes // (1024 * 1024)} МБ · пикселей: {config.max_pixels:,}")
    try:
        httpd.serve_forever(poll_interval=0.25)
    except KeyboardInterrupt:
        print("\nОстанавливаю сервер…")
    finally:
        httpd.server_close()
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
