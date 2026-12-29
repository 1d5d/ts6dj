"""Safe-ish, bounded downloading of a remote image by direct URL.

Only http(s) URLs are accepted. Unless explicitly enabled, hostnames that
resolve to loopback, private, link-local or otherwise non-global addresses are
rejected before a connection is made (and again on every redirect), which
prevents the endpoint from being used as an SSRF proxy.
"""

from __future__ import annotations

import ipaddress
import socket
import time
from dataclasses import dataclass
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urljoin, urlsplit, urlunsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

USER_AGENT = "VinylPreview/1.0 (+image-to-vinyl renderer)"
_REDIRECT_CODES = frozenset({301, 302, 303, 307, 308})
_TEXT_CONTENT_TYPES = frozenset(
    {
        "text/html",
        "application/xhtml+xml",
        "text/plain",
        "application/json",
        "application/xml",
        "text/xml",
        "application/javascript",
        "text/javascript",
    }
)


class FetchError(Exception):
    """A user-presentable error raised while downloading a remote image."""

    def __init__(self, code: str, message: str, status: int = 502) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status


@dataclass(frozen=True)
class FetchConfig:
    timeout: float = 15.0
    max_bytes: int = 25 * 1024 * 1024
    max_redirects: int = 5
    allow_private: bool = False
    max_url_length: int = 2048


class _NoRedirect(HTTPRedirectHandler):
    """Return redirects as HTTPError so each hop can be validated manually."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: D102
        return None


def _validate_and_normalize(url: str, *, allow_private: bool, max_url_length: int) -> str:
    """Validate scheme, credentials and target address; return an ASCII URL."""
    if not isinstance(url, str) or not url.strip():
        raise FetchError("invalid_url", "Укажите ссылку на изображение.", 400)
    url = url.strip()
    if len(url) > max_url_length:
        raise FetchError("invalid_url", "Ссылка слишком длинная.", 400)
    if any(ord(ch) < 0x21 or ch in "\\" for ch in url):
        raise FetchError("invalid_url", "Ссылка содержит недопустимые символы.", 400)

    try:
        parts = urlsplit(url)
    except ValueError:
        raise FetchError("invalid_url", "Некорректная ссылка.", 400) from None

    scheme = parts.scheme.lower()
    if scheme not in ("http", "https"):
        raise FetchError(
            "invalid_url", "Поддерживаются только ссылки http:// и https://.", 400
        )
    if parts.username is not None or parts.password is not None:
        raise FetchError("invalid_url", "Ссылки с логином и паролем не поддерживаются.", 400)

    try:
        hostname = parts.hostname
        port = parts.port
    except ValueError:
        raise FetchError("invalid_url", "Некорректный адрес или порт в ссылке.", 400) from None
    if not hostname:
        raise FetchError("invalid_url", "В ссылке не указан адрес сайта.", 400)
    if port is None:
        port = 443 if scheme == "https" else 80
    if not 0 < port < 65536:
        raise FetchError("invalid_url", "Некорректный порт в ссылке.", 400)

    # IDNA-encode internationalised hostnames and rebuild a clean ASCII URL.
    try:
        ascii_host = hostname.encode("idna").decode("ascii").lower()
    except UnicodeError:
        raise FetchError("invalid_url", "Некорректное имя сайта в ссылке.", 400) from None
    if not ascii_host or len(ascii_host) > 253:
        raise FetchError("invalid_url", "Некорректное имя сайта в ссылке.", 400)

    netloc = f"[{ascii_host}]" if ":" in ascii_host else ascii_host
    default_port = 443 if scheme == "https" else 80
    explicit_port = parts.port
    if explicit_port is not None and explicit_port != default_port:
        netloc = f"{netloc}:{explicit_port}"

    path = quote(parts.path or "/", safe="/%:@!$&'()*+,;=-._~")
    query = quote(parts.query, safe="=&?/:;+,%@-._~!$'()*")
    normalized = urlunsplit((scheme, netloc, path, query, ""))

    if not allow_private:
        try:
            port_for_dns = explicit_port if explicit_port is not None else default_port
            infos = socket.getaddrinfo(
                ascii_host, port_for_dns, type=socket.SOCK_STREAM, proto=socket.IPPROTO_TCP
            )
        except (socket.gaierror, UnicodeError, OSError):
            raise FetchError(
                "upstream_unreachable", "Не удалось найти сайт по этой ссылке.", 502
            ) from None
        if not infos:
            raise FetchError("upstream_unreachable", "Не удалось найти сайт по этой ссылке.", 502)

        for info in infos:
            try:
                address = _parse_ip(info[4][0])
            except ValueError:
                raise FetchError(
                    "url_not_allowed", "Ссылка ведёт на недопустимый сетевой адрес.", 400
                ) from None
            if not address.is_global:
                raise FetchError(
                    "url_not_allowed",
                    "Ссылки на локальные и служебные адреса запрещены.",
                    400,
                )

    return normalized


def _parse_ip(raw_address: str) -> ipaddress.IPv4Address | ipaddress.IPv6Address:
    """Parse a socket address, folding IPv4-mapped IPv6 into plain IPv4."""
    address = ipaddress.ip_address(str(raw_address).split("%", 1)[0])
    # Treat IPv4-mapped IPv6 addresses (::ffff:127.0.0.1) as their IPv4
    # counterpart so private ranges cannot slip through on older Python.
    mapped = getattr(address, "ipv4_mapped", None)
    return mapped if mapped is not None else address


def _connected_peer(response: object) -> str | None:
    """Return the IP address of the socket that actually served ``response``."""
    fp = getattr(response, "fp", None)
    sock = getattr(getattr(fp, "raw", None), "_sock", None)
    if sock is None:
        return None
    try:
        return str(sock.getpeername()[0])
    except OSError:
        return None


def _is_obviously_not_image(content_type: str) -> bool:
    content_type = (content_type or "").split(";", 1)[0].strip().lower()
    if not content_type:
        return False
    if content_type in _TEXT_CONTENT_TYPES:
        return True
    return content_type.startswith("text/")


def fetch_image(url: str, config: FetchConfig | None = None) -> bytes:
    """Download an image from a direct http(s) URL with size and time limits."""
    config = config or FetchConfig()
    opener = build_opener(ProxyHandler({}), _NoRedirect())
    deadline = time.monotonic() + max(0.1, config.timeout)
    current_url = url

    for redirect_index in range(config.max_redirects + 1):
        current_url = _validate_and_normalize(
            current_url,
            allow_private=config.allow_private,
            max_url_length=config.max_url_length,
        )
        request = Request(
            current_url,
            headers={
                "User-Agent": USER_AGENT,
                "Accept": "image/avif,image/webp,image/apng,image/*,*/*;q=0.5",
                "Accept-Encoding": "identity",
            },
            method="GET",
        )
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise FetchError("upstream_timeout", "Сайт слишком долго не отвечает.", 504)

        try:
            response = opener.open(request, timeout=min(config.timeout, remaining))
        except HTTPError as exc:
            if exc.code in _REDIRECT_CODES:
                location = exc.headers.get("Location") if exc.headers else None
                exc.close()
                if not location:
                    raise FetchError(
                        "upstream_error", "Сайт вернул некорректное перенаправление.", 502
                    ) from None
                if redirect_index >= config.max_redirects:
                    raise FetchError(
                        "upstream_error", "Слишком много перенаправлений по ссылке.", 502
                    ) from None
                current_url = urljoin(current_url, location.strip())
                continue
            status = exc.code
            exc.close()
            if status == 404:
                message = "Изображение по ссылке не найдено (HTTP 404)."
            elif status in (401, 403):
                message = f"Сайт запретил доступ к изображению (HTTP {status})."
            else:
                message = f"Сайт не смог отдать изображение (HTTP {status})."
            raise FetchError("upstream_error", message, 502) from None
        except (TimeoutError, socket.timeout):
            raise FetchError("upstream_timeout", "Сайт слишком долго не отвечает.", 504) from None
        except URLError as exc:
            if isinstance(exc.reason, (TimeoutError, socket.timeout)):
                raise FetchError(
                    "upstream_timeout", "Сайт слишком долго не отвечает.", 504
                ) from None
            raise FetchError(
                "upstream_unreachable", "Не удалось подключиться к сайту по ссылке.", 502
            ) from None
        except (OSError, ValueError):
            raise FetchError(
                "upstream_unreachable", "Не удалось подключиться к сайту по ссылке.", 502
            ) from None

        with response:
            status = getattr(response, "status", 200)
            if status not in (200, 203):
                raise FetchError(
                    "upstream_error", f"Сайт ответил неожиданным кодом HTTP {status}.", 502
                )

            if not config.allow_private:
                # The hostname was resolved once before the request; resolve-time
                # validation alone is vulnerable to DNS rebinding. Check the address
                # we actually connected to before trusting any response bytes.
                peer = _connected_peer(response)
                if peer is None:
                    raise FetchError(
                        "upstream_error", "Не удалось проверить сетевой адрес сайта.", 502
                    )
                try:
                    peer_address = _parse_ip(peer)
                except ValueError:
                    raise FetchError(
                        "url_not_allowed", "Ссылка ведёт на недопустимый сетевой адрес.", 400
                    ) from None
                if not peer_address.is_global:
                    raise FetchError(
                        "url_not_allowed",
                        "Ссылки на локальные и служебные адреса запрещены.",
                        400,
                    )

            content_type = response.headers.get("Content-Type", "")
            if _is_obviously_not_image(content_type):
                raise FetchError(
                    "not_an_image",
                    "По ссылке находится веб-страница, а не изображение. Нужна прямая ссылка на файл.",
                    422,
                )

            declared_length = response.headers.get("Content-Length")
            if declared_length:
                try:
                    if int(declared_length) > config.max_bytes:
                        raise FetchError(
                            "too_large",
                            f"Файл по ссылке больше допустимых {config.max_bytes // (1024 * 1024)} МБ.",
                            413,
                        )
                except ValueError:
                    pass

            chunks: list[bytes] = []
            total = 0
            try:
                while True:
                    if time.monotonic() > deadline:
                        raise FetchError(
                            "upstream_timeout", "Сайт слишком долго передаёт изображение.", 504
                        )
                    chunk = response.read(64 * 1024)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > config.max_bytes:
                        raise FetchError(
                            "too_large",
                            f"Файл по ссылке больше допустимых {config.max_bytes // (1024 * 1024)} МБ.",
                            413,
                        )
                    chunks.append(chunk)
            except FetchError:
                raise
            except (TimeoutError, socket.timeout):
                raise FetchError(
                    "upstream_timeout", "Сайт слишком долго передаёт изображение.", 504
                ) from None
            except OSError:
                raise FetchError(
                    "upstream_error", "Соединение оборвалось во время загрузки.", 502
                ) from None

            if not chunks:
                raise FetchError("empty_image", "По ссылке получен пустой файл.", 422)
            return b"".join(chunks)

    raise FetchError("upstream_error", "Слишком много перенаправлений по ссылке.", 502)
