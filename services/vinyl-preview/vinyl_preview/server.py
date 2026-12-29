"""Dependency-free HTTP layer for the vinyl preview service."""

from __future__ import annotations

import argparse
import json
import os
import re
import threading
from dataclasses import dataclass, replace
from email.message import Message
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlsplit

from . import OUTPUT_SIZE, __version__
from .fetch import FetchConfig, FetchError, fetch_image
from .render import (
    DEFAULT_MODE,
    RENDER_MODES,
    ImageProcessingError,
    normalize_mode,
    render_vinyl,
)

BASE_DIR = Path(__file__).resolve().parent.parent
STATIC_DIR = BASE_DIR / "static"
API_PATH = "/api/vinyl"
MULTIPART_OVERHEAD = 256 * 1024
SMALL_BODY_LIMIT = 64 * 1024

_STATIC_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".json": "application/json; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".webmanifest": "application/manifest+json; charset=utf-8",
    ".woff2": "font/woff2",
}
_UNSAFE_PATH = re.compile(r"[/\\]|\.\.")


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


def _env_float(name: str, default: float, minimum: float, maximum: float) -> float:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    try:
        value = float(raw)
    except ValueError:
        raise SystemExit(f"{name} должно быть числом.") from None
    if not minimum <= value <= maximum:
        raise SystemExit(f"{name} должно быть в диапазоне {minimum}..{maximum}.")
    return value


def _env_bool(name: str, default: bool) -> bool:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    return raw.strip().lower() in ("1", "true", "yes", "on", "да")


@dataclass(frozen=True)
class ServerConfig:
    host: str = "127.0.0.1"
    port: int = 8000
    max_upload_bytes: int = 25 * 1024 * 1024
    max_pixels: int = 80_000_000
    fetch_timeout: float = 15.0
    allow_private_urls: bool = False
    max_concurrency: int = 4
    static_dir: Path = STATIC_DIR

    @classmethod
    def from_env(cls) -> "ServerConfig":
        return cls(
            host=os.environ.get("HOST", "127.0.0.1"),
            port=_env_int("PORT", 8000, 1, 65535),
            max_upload_bytes=_env_int("VINYL_MAX_UPLOAD_MB", 25, 1, 512) * 1024 * 1024,
            max_pixels=_env_int("VINYL_MAX_PIXELS", 80_000_000, 1_000_000, 500_000_000),
            fetch_timeout=_env_float("VINYL_FETCH_TIMEOUT", 15.0, 0.5, 120.0),
            allow_private_urls=_env_bool("VINYL_ALLOW_PRIVATE_URLS", False),
            max_concurrency=_env_int("VINYL_MAX_CONCURRENCY", 4, 1, 64),
        )


class RequestError(Exception):
    def __init__(
        self, status: int, code: str, message: str, headers: dict[str, str] | None = None
    ) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.headers = headers or {}


class VinylHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    request_queue_size = 64

    def __init__(self, config: ServerConfig) -> None:
        self.config = config
        self.static_dir = config.static_dir.resolve()
        self.render_slots = threading.BoundedSemaphore(config.max_concurrency)
        super().__init__((config.host, config.port), VinylRequestHandler)


def _header_params(header_value: str) -> dict[str, str]:
    """Parse parameters such as ``form-data; name="image"`` into a dict."""
    message = Message()
    message["content-disposition"] = header_value
    params: dict[str, str] = {}
    for key, value in message.get_params(header="content-disposition", unquote=True) or []:
        params.setdefault(key.lower(), value)
    return params


def _extract_multipart(content_type: str, body: bytes) -> tuple[bytes, str | None]:
    """Extract the uploaded image and the optional ``mode`` field."""
    message = Message()
    message["content-type"] = content_type
    boundary = message.get_param("boundary")
    if not boundary or not isinstance(boundary, str):
        raise RequestError(400, "invalid_request", "В запросе не указан boundary для загрузки файла.")
    delimiter = b"--" + boundary.encode("latin-1", "ignore")
    if delimiter not in body:
        raise RequestError(400, "invalid_request", "Некорректный multipart-запрос.")

    image: bytes | None = None
    mode: str | None = None
    fallback: bytes | None = None
    for raw_part in body.split(delimiter)[1:]:
        if raw_part.startswith(b"--"):
            break
        if raw_part.startswith(b"\r\n"):
            raw_part = raw_part[2:]
        elif raw_part.startswith(b"\n"):
            raw_part = raw_part[1:]
        else:
            continue
        if b"\r\n\r\n" in raw_part:
            head, data = raw_part.split(b"\r\n\r\n", 1)
        elif b"\n\n" in raw_part:
            head, data = raw_part.split(b"\n\n", 1)
        else:
            continue
        # The CRLF immediately preceding the next boundary belongs to the
        # boundary, not to the file content.
        if data.endswith(b"\r\n"):
            data = data[:-2]
        elif data.endswith(b"\n"):
            data = data[:-1]

        disposition = ""
        part_type = ""
        for line in head.replace(b"\r\n", b"\n").split(b"\n"):
            if b":" not in line:
                continue
            name, value = line.split(b":", 1)
            key = name.strip().lower()
            if key == b"content-disposition":
                disposition = value.strip().decode("latin-1", "replace")
            elif key == b"content-type":
                part_type = value.strip().decode("latin-1", "replace").lower()
        if not disposition:
            continue
        params = _header_params(disposition)
        field_name = params.get("name", "").lower()
        if field_name == "mode" and mode is None:
            try:
                mode = data.decode("utf-8").strip() or None
            except UnicodeDecodeError:
                raise RequestError(400, "invalid_mode", "Некорректная кодировка поля mode.") from None
            continue
        if field_name in ("image", "file"):
            if not data:
                raise RequestError(400, "missing_image", "Файл изображения пустой.")
            if image is None:
                image = data
            continue
        if (
            fallback is None
            and data
            and (params.get("filename") or part_type.startswith("image/"))
        ):
            fallback = data

    if image is not None:
        return image, mode
    if fallback:
        return fallback, mode
    raise RequestError(400, "missing_image", "Прикрепите изображение в поле «image».")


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
    server: VinylHTTPServer

    # ------------------------------------------------------------------ utils
    def version_string(self) -> str:  # noqa: D102
        return self.server_version

    def log_request(self, code: int | str = "-", size: int | str = "-") -> None:  # noqa: D102
        # Log the path only: query strings can contain private URL tokens.
        path = urlsplit(getattr(self, "path", "")).path or "/"
        print(f"[vinyl] {self.log_date_time_string()} {self.address_string()} {self.command} {path} → {code}")

    def log_message(self, fmt: str, *args: Any) -> None:  # noqa: D102
        print(f"[vinyl] {self.log_date_time_string()} {fmt % args}")

    def _api_request(self) -> bool:
        return urlsplit(getattr(self, "path", "")).path.startswith("/api/")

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
            self.send_header("Referrer-Policy", "no-referrer")
            self.send_header("X-Frame-Options", "DENY")
            self.send_header(
                "Content-Security-Policy",
                "default-src 'self'; img-src 'self' blob: data:; style-src 'self'; "
                "script-src 'self'; font-src 'self'; connect-src 'self'; "
                "object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
            )
            self.send_header("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
            if self._api_request():
                self.send_header("Access-Control-Allow-Origin", "*")
                self.send_header(
                    "Access-Control-Expose-Headers",
                    "Content-Disposition, X-Source-Width, X-Source-Height, "
                    "X-Output-Width, X-Output-Height, X-Render-Mode",
                )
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

    def _read_body(self, limit: int, *, too_large_message: str | None = None) -> bytes:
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
            message = too_large_message or (
                f"Изображение слишком большое. Максимум — {megabytes} МБ."
            )
            raise RequestError(413, "too_large", message)
        data = self.rfile.read(length)
        if len(data) != length:
            raise RequestError(400, "invalid_request", "Запрос оборвался до конца передачи.")
        return data

    # ----------------------------------------------------------------- routes
    def do_OPTIONS(self) -> None:  # noqa: N802
        if not self._api_request():
            self._send_bytes(204, b"", None)
            return
        self._send_bytes(
            204,
            b"",
            None,
            headers={
                "Allow": "GET, POST, OPTIONS",
                "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
                "Access-Control-Allow-Headers": "Content-Type",
                "Access-Control-Max-Age": "86400",
            },
        )

    def do_HEAD(self) -> None:  # noqa: N802
        self._handle_get(send_body=False)

    def do_GET(self) -> None:  # noqa: N802
        self._handle_get(send_body=True)

    def _handle_get(self, *, send_body: bool) -> None:
        try:
            parsed = urlsplit(self.path)
            path = parsed.path
            if path == API_PATH:
                self._handle_api_get(parsed.query, send_body=send_body)
            elif path == "/api/config":
                config = self.server.config
                self._send_json(
                    200,
                    {
                        "output_size": OUTPUT_SIZE,
                        "max_upload_bytes": config.max_upload_bytes,
                        "max_upload_mb": config.max_upload_bytes // (1024 * 1024),
                        "max_pixels": config.max_pixels,
                        "max_concurrency": config.max_concurrency,
                        "modes": list(RENDER_MODES),
                        "default_mode": DEFAULT_MODE,
                    },
                    send_body=send_body,
                )
            elif path == "/healthz":
                self._send_json(
                    200,
                    {"status": "ok", "service": "vinyl-preview", "version": __version__},
                    send_body=send_body,
                )
            elif path == "/favicon.ico":
                self._send_bytes(204, b"", None, send_body=send_body)
            elif path == "/robots.txt":
                self._send_bytes(
                    200,
                    b"User-agent: *\nDisallow: /api/\n",
                    "text/plain; charset=utf-8",
                    send_body=send_body,
                    cache_control="public, max-age=86400",
                )
            elif path in ("/", "/index.html"):
                self._serve_static("index.html", send_body=send_body)
            elif path.startswith("/static/"):
                self._serve_static(path[len("/static/") :], send_body=send_body)
            else:
                self._send_error(404, "not_found", "Страница не найдена.", send_body=send_body)
        except RequestError as exc:
            self._send_error(
                exc.status, exc.code, exc.message, headers=exc.headers, send_body=send_body
            )
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True
        except Exception:  # pragma: no cover - last-resort guard
            self._send_error(500, "internal_error", "Внутренняя ошибка сервера.", send_body=send_body)

    def do_POST(self) -> None:  # noqa: N802
        try:
            parsed = urlsplit(self.path)
            if parsed.path != API_PATH:
                if parsed.path.startswith("/api/"):
                    self._send_error(404, "not_found", "Метод API не найден.")
                else:
                    self._send_error(404, "not_found", "Страница не найдена.")
                return
            self._handle_api_post(parsed.query)
        except RequestError as exc:
            self._send_error(exc.status, exc.code, exc.message, headers=exc.headers)
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True
        except Exception:  # pragma: no cover - last-resort guard
            self._send_error(500, "internal_error", "Внутренняя ошибка сервера.")

    # ------------------------------------------------------------------- API
    def _wants_download(self, query: str) -> bool:
        values = parse_qs(query, keep_blank_values=True).get("download", [])
        return bool(values) and values[-1].strip().lower() in ("1", "true", "yes", "on", "да")

    def _query_mode(self, query: str) -> str | None:
        values = parse_qs(query, keep_blank_values=True).get("mode", [])
        if not values:
            return None
        return values[-1].strip() or None

    def _handle_api_get(self, query: str, *, send_body: bool) -> None:
        params = parse_qs(query, keep_blank_values=True)
        urls = params.get("url", [])
        if not urls or not urls[-1].strip():
            raise RequestError(
                400, "missing_url", "Укажите параметр url со ссылкой на изображение."
            )
        download = self._wants_download(query)
        mode = self._query_mode(query)
        self._process_url(urls[-1], download=download, mode=mode, send_body=send_body)

    def _handle_api_post(self, query: str) -> None:
        content_type = self.headers.get("Content-Type", "")
        media_type = content_type.split(";", 1)[0].strip().lower()
        config = self.server.config
        download = self._wants_download(query)
        query_mode = self._query_mode(query)
        upload_megabytes = config.max_upload_bytes // (1024 * 1024)
        upload_too_large = (
            f"Изображение больше допустимых {upload_megabytes} МБ."
        )

        if media_type == "multipart/form-data":
            body = self._read_body(
                config.max_upload_bytes + MULTIPART_OVERHEAD,
                too_large_message=upload_too_large,
            )
            image, part_mode = _extract_multipart(content_type, body)
            self._process_image(image, download=download, mode=part_mode or query_mode)
            return

        if media_type == "application/json":
            body = self._read_body(SMALL_BODY_LIMIT, too_large_message="Слишком большой запрос.")
            try:
                payload = json.loads(body.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                raise RequestError(400, "invalid_json", "Некорректный JSON в запросе.") from None
            if not isinstance(payload, dict):
                raise RequestError(400, "invalid_json", "Ожидался JSON-объект с полем url.")
            url = payload.get("url")
            if not isinstance(url, str) or not url.strip():
                raise RequestError(400, "missing_url", "В JSON не указана ссылка в поле «url».")
            raw_mode = payload.get("mode")
            if raw_mode is not None and not isinstance(raw_mode, str):
                raise RequestError(400, "invalid_mode", "Поле mode должно быть строкой.")
            body_mode = raw_mode.strip() if isinstance(raw_mode, str) else ""
            self._process_url(url, download=download, mode=body_mode or query_mode)
            return

        if media_type == "application/x-www-form-urlencoded":
            body = self._read_body(SMALL_BODY_LIMIT, too_large_message="Слишком большой запрос.")
            try:
                form = parse_qs(body.decode("utf-8"), keep_blank_values=True)
            except UnicodeDecodeError:
                raise RequestError(400, "invalid_request", "Некорректная кодировка формы.") from None
            urls = form.get("url", [])
            if not urls or not urls[-1].strip():
                raise RequestError(400, "missing_url", "В форме не указана ссылка в поле «url».")
            modes = form.get("mode", [])
            body_mode = modes[-1].strip() if modes else ""
            self._process_url(urls[-1], download=download, mode=body_mode or query_mode)
            return

        if media_type.startswith("image/") or media_type in (
            "application/octet-stream",
            "binary/octet-stream",
            "",
        ):
            image = self._read_body(config.max_upload_bytes, too_large_message=upload_too_large)
            self._process_image(image, download=download, mode=query_mode)
            return

        raise RequestError(
            415,
            "unsupported_media_type",
            "Отправьте файл как multipart/form-data (поле image), обычные байты изображения или JSON с полем url.",
        )

    def _process_url(
        self,
        url: str,
        *,
        download: bool,
        mode: str | None = None,
        send_body: bool = True,
    ) -> None:
        selected_mode = _requested_mode(mode)
        config = self.server.config
        fetch_config = FetchConfig(
            timeout=config.fetch_timeout,
            max_bytes=config.max_upload_bytes,
            allow_private=config.allow_private_urls,
        )
        try:
            image = fetch_image(url, fetch_config)
        except FetchError as exc:
            raise RequestError(exc.status, exc.code, exc.message) from None
        self._process_image(
            image, download=download, mode=selected_mode, send_body=send_body
        )

    def _process_image(
        self,
        image: bytes,
        *,
        download: bool,
        mode: str | None = None,
        send_body: bool = True,
    ) -> None:
        selected_mode = _requested_mode(mode)
        config = self.server.config
        acquired = self.server.render_slots.acquire(timeout=max(5.0, config.fetch_timeout + 10.0))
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

        disposition = "attachment" if download else "inline"
        headers = {
            "Content-Disposition": f'{disposition}; filename="vinyl-{OUTPUT_SIZE}x{OUTPUT_SIZE}.png"',
            "Cache-Control": "no-store",
            "X-Output-Width": str(result.width),
            "X-Output-Height": str(result.height),
            "X-Render-Mode": result.mode,
        }
        if result.source_width and result.source_height:
            headers["X-Source-Width"] = str(result.source_width)
            headers["X-Source-Height"] = str(result.source_height)
        self._send_bytes(200, result.data, "image/png", headers=headers, send_body=send_body)

    # ---------------------------------------------------------------- static
    def _serve_static(self, relative: str, *, send_body: bool) -> None:
        relative = relative.replace("%20", " ")
        if not relative or _UNSAFE_PATH.search(relative) or relative.startswith("."):
            self._send_error(404, "not_found", "Файл не найден.", send_body=send_body)
            return
        try:
            target = (self.server.static_dir / relative).resolve()
            target.relative_to(self.server.static_dir)
        except (OSError, ValueError):
            self._send_error(404, "not_found", "Файл не найден.", send_body=send_body)
            return
        if not target.is_file():
            self._send_error(404, "not_found", "Файл не найден.", send_body=send_body)
            return
        try:
            stat = target.stat()
            body = target.read_bytes()
        except OSError:
            self._send_error(404, "not_found", "Файл не найден.", send_body=send_body)
            return

        content_type = _STATIC_TYPES.get(target.suffix.lower(), "application/octet-stream")
        etag = f'W/"{stat.st_mtime_ns:x}-{stat.st_size:x}"'
        cache_control = (
            "no-cache"
            if target.suffix.lower() in (".html", ".css", ".js")
            else "public, max-age=86400"
        )
        if self.headers.get("If-None-Match") == etag:
            self._send_bytes(
                304,
                b"",
                None,
                headers={"ETag": etag},
                send_body=False,
                cache_control=cache_control,
            )
            return
        self._send_bytes(
            200,
            body,
            content_type,
            headers={"ETag": etag},
            send_body=send_body,
            cache_control=cache_control,
        )


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="vinyl-preview",
        description="Лёгкий сервис: печатает изображение на виниловой пластинке (PNG 320×320).",
    )
    parser.add_argument("--host", help="Интерфейс прослушивания (по умолчанию HOST или 127.0.0.1).")
    parser.add_argument("--port", type=int, help="Порт (по умолчанию PORT или 8000).")
    parser.add_argument(
        "--allow-private-urls",
        action="store_true",
        default=None,
        help="Разрешить ссылки на localhost и приватные сети (для локальной отладки).",
    )
    parser.add_argument("--max-upload-mb", type=int, help="Максимальный размер файла/загрузки по URL, МБ.")
    parser.add_argument("--max-pixels", type=int, help="Максимум пикселей во входном изображении.")
    parser.add_argument("--fetch-timeout", type=float, help="Таймаут загрузки по URL, секунд.")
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
    if args.allow_private_urls is not None:
        overrides["allow_private_urls"] = args.allow_private_urls
    if args.max_upload_mb is not None:
        if not 1 <= args.max_upload_mb <= 512:
            parser.error("--max-upload-mb должен быть в диапазоне 1..512")
        overrides["max_upload_bytes"] = args.max_upload_mb * 1024 * 1024
    if args.max_pixels is not None:
        if not 1_000_000 <= args.max_pixels <= 500_000_000:
            parser.error("--max-pixels должен быть в диапазоне 1 000 000..500 000 000")
        overrides["max_pixels"] = args.max_pixels
    if args.fetch_timeout is not None:
        if not 0.5 <= args.fetch_timeout <= 120:
            parser.error("--fetch-timeout должен быть в диапазоне 0.5..120")
        overrides["fetch_timeout"] = args.fetch_timeout
    if args.max_concurrency is not None:
        if not 1 <= args.max_concurrency <= 64:
            parser.error("--max-concurrency должен быть в диапазоне 1..64")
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
