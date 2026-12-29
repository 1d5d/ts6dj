"""Smoke-тесты HTTP API vinyl-preview (запускаются без внешних зависимостей)."""

from __future__ import annotations

import http.client
import io
import json
import threading
import unittest
from urllib.parse import urlsplit

from PIL import Image

from vinyl_preview.server import ServerConfig, VinylHTTPServer


def make_png(width: int = 32, height: int = 32) -> bytes:
    buffer = io.BytesIO()
    Image.new("RGB", (width, height), (200, 40, 80)).save(buffer, format="PNG")
    return buffer.getvalue()


class VinylServerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.httpd = VinylHTTPServer(
            ServerConfig(host="127.0.0.1", port=0, max_upload_bytes=1024 * 1024)
        )
        cls.port = cls.httpd.server_address[1]
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.httpd.shutdown()
        cls.httpd.server_close()
        cls.thread.join(timeout=5)

    def request(
        self,
        method: str,
        path: str,
        body: bytes | None = None,
        headers: dict[str, str] | None = None,
    ) -> tuple[int, dict[str, str], bytes]:
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        try:
            connection.request(method, path, body=body, headers=headers or {})
            response = connection.getresponse()
            data = response.read()
            return response.status, {k.lower(): v for k, v in response.getheaders()}, data
        finally:
            connection.close()

    def test_healthz(self) -> None:
        status, headers, body = self.request("GET", "/healthz")
        self.assertEqual(status, 200)
        self.assertEqual(headers["content-type"], "application/json; charset=utf-8")
        payload = json.loads(body)
        self.assertEqual(payload["status"], "ok")
        self.assertEqual(payload["service"], "vinyl-preview")

    def test_vinyl_render_and_mode(self) -> None:
        png = make_png()
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=15)
        try:
            connection.request(
                "POST",
                "/api/vinyl?mode=ring",
                body=png,
                headers={"Content-Type": "image/png", "Content-Length": str(len(png))},
            )
            response = connection.getresponse()
            data = response.read()
            self.assertEqual(response.status, 200)
            self.assertEqual(response.getheader("Content-Type"), "image/png")
            self.assertEqual(response.getheader("X-Output-Width"), "320")
            self.assertEqual(response.getheader("X-Output-Height"), "320")
            self.assertEqual(response.getheader("X-Render-Mode"), "ring")
            self.assertEqual(response.getheader("Cache-Control"), "no-store")
            self.assertTrue(data.startswith(b"\x89PNG\r\n\x1a\n"))
            with Image.open(io.BytesIO(data)) as rendered:
                self.assertEqual(rendered.size, (320, 320))
        finally:
            connection.close()

    def test_bad_mode_and_broken_image(self) -> None:
        png = make_png()
        status, headers, body = self.request(
            "POST",
            "/api/vinyl?mode=bogus",
            body=png,
            headers={"Content-Type": "image/png", "Content-Length": str(len(png))},
        )
        self.assertEqual(status, 400)
        self.assertEqual(json.loads(body)["error"]["code"], "invalid_mode")
        self.assertEqual(headers["connection"], "close")

        broken = b"not an image"
        status, _, body = self.request(
            "POST",
            "/api/vinyl",
            body=broken,
            headers={"Content-Type": "image/jpeg", "Content-Length": str(len(broken))},
        )
        self.assertEqual(status, 422)
        self.assertEqual(json.loads(body)["error"]["code"], "invalid_image")

    def test_methods_and_missing_routes(self) -> None:
        status, headers, _ = self.request("GET", "/api/vinyl")
        self.assertEqual(status, 405)
        self.assertEqual(headers["allow"], "POST")
        status, _, _ = self.request("GET", "/")
        self.assertEqual(status, 404)
        status, _, body = self.request(
            "POST",
            "/api/config",
            body=b"x",
            headers={"Content-Type": "image/png", "Content-Length": "1"},
        )
        self.assertEqual(status, 404)
        self.assertEqual(json.loads(body)["error"]["code"], "not_found")

    def test_unsupported_media_type(self) -> None:
        status, _, body = self.request(
            "POST",
            "/api/vinyl",
            body=b"text",
            headers={"Content-Type": "text/plain", "Content-Length": "4"},
        )
        self.assertEqual(status, 415)
        self.assertEqual(json.loads(body)["error"]["code"], "unsupported_media_type")

    def test_rejects_unsupported_format(self) -> None:
        buffer = io.BytesIO()
        Image.new("RGB", (16, 16), (10, 20, 30)).save(buffer, format="GIF")
        gif = buffer.getvalue()
        status, _, body = self.request(
            "POST",
            "/api/vinyl",
            body=gif,
            headers={"Content-Type": "image/gif", "Content-Length": str(len(gif))},
        )
        self.assertEqual(status, 422)
        self.assertEqual(json.loads(body)["error"]["code"], "unsupported_format")

    def test_rejects_too_many_pixels_and_oversize(self) -> None:
        small = VinylHTTPServer(
            ServerConfig(
                host="127.0.0.1",
                port=0,
                max_upload_bytes=64,
                max_pixels=100,
                max_connections=4,
            )
        )
        thread = threading.Thread(target=small.serve_forever, daemon=True)
        thread.start()
        port = small.server_address[1]
        try:
            png = make_png(32, 32)
            connection = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
            try:
                connection.request(
                    "POST",
                    "/api/vinyl",
                    body=png,
                    headers={"Content-Type": "image/png", "Content-Length": str(len(png))},
                )
                response = connection.getresponse()
                body = response.read()
                # Тело больше max_upload_bytes — отклоняется до декодирования.
                self.assertEqual(response.status, 413)
                self.assertEqual(json.loads(body)["error"]["code"], "too_large")
            finally:
                connection.close()
            small.config = ServerConfig(
                host="127.0.0.1", port=0, max_upload_bytes=1024 * 1024, max_pixels=100
            )
            connection = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
            try:
                connection.request(
                    "POST",
                    "/api/vinyl",
                    body=png,
                    headers={"Content-Type": "image/png", "Content-Length": str(len(png))},
                )
                response = connection.getresponse()
                body = response.read()
                self.assertEqual(response.status, 413)
                self.assertEqual(json.loads(body)["error"]["code"], "too_many_pixels")
            finally:
                connection.close()
        finally:
            small.shutdown()
            small.server_close()
            thread.join(timeout=5)


if __name__ == "__main__":
    unittest.main()
