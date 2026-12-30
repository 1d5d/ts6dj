#!/usr/bin/env python3
"""Persistent yt-dlp worker: runs yt_dlp.main() in-process for many requests."""
import contextlib
import io
import json
import os
import sys
import tempfile


# Each worker keeps its own writable copy of cookies.txt. yt-dlp saves the
# cookie jar back to the --cookies file on every run; letting several workers
# write the same bind-mounted file at once can truncate/corrupt it or make
# another worker load a half-written file.
_cookie_state = {"source": None, "private": None, "snapshot": None}


def _use_private_cookies(args):
    try:
        index = args.index("--cookies")
    except ValueError:
        return args
    if index + 1 >= len(args):
        return args
    source = args[index + 1]
    if source.startswith("-"):
        return args
    try:
        with open(source, "rb") as handle:
            current = handle.read()
    except OSError:
        raise RuntimeError("Не удалось прочитать файл cookies") from None

    state = _cookie_state
    if state["source"] != source or state["private"] is None or not os.path.exists(state["private"]):
        fd, private = tempfile.mkstemp(dir=os.environ.get("TS6DJ_COOKIE_DIR"), prefix="ytdlp-cookies-", suffix=".txt")
        os.close(fd)
        state.update(source=source, private=private, snapshot=None)

    if current != state["snapshot"]:
        # First use or the user refreshed the shared cookies file: reset the
        # worker's private copy from the authoritative source.
        with open(state["private"], "wb") as handle:
            handle.write(current)
        try:
            os.chmod(state["private"], 0o600)
        except OSError:
            pass
        state["snapshot"] = current

    rewritten = list(args)
    rewritten[index + 1] = state["private"]
    return rewritten


def _cleanup_cookies():
    private = _cookie_state.get("private")
    if private:
        try:
            os.unlink(private)
        except OSError:
            pass


def serve() -> None:
    # Reserve the original stdout fd for the JSON-lines protocol. Redirect fd 1
    # to stderr so child processes (ffmpeg) and stray prints cannot corrupt it.
    proto_fd = os.dup(1)
    os.dup2(2, 1)
    proto = os.fdopen(proto_fd, "w", encoding="utf-8", buffering=1)

    # Heavy import (~0.5-1 s) happens once per worker, not once per request.
    import yt_dlp

    # Пул конфигов в боте может запрашивать use_ad_playback_context для TV-
    # клиентов, чтобы YouTube не вставлял рекламу и не было паузы available_at.
    # Иногда YouTube отклоняет такие URL (403) — тогда бот откатывается на
    # обычный клиент через circuit breaker.
    from yt_dlp.extractor.youtube import _base as youtube_base

    for client in ("tv_samsung", "tv_embedded", "web_music"):
        config = youtube_base.INNERTUBE_CLIENTS.get(client)
        if isinstance(config, dict):
            config["SUPPORTS_AD_PLAYBACK_CONTEXT"] = True

    # yt_dlp._real_main() calls _load_all_plugins() on every invocation. In a
    # long-lived process re-executing plugin modules re-registers PoToken
    # providers and raises AssertionError, so load plugins only once.
    load_plugins_once = yt_dlp._load_all_plugins
    plugins_loaded = False

    def _load_all_plugins_once() -> None:
        nonlocal plugins_loaded
        if not plugins_loaded:
            load_plugins_once()
            plugins_loaded = True

    yt_dlp._load_all_plugins = _load_all_plugins_once

    try:
        for raw_line in sys.stdin.buffer:
            line = raw_line.decode("utf-8", errors="replace").strip()
            if not line:
                continue
            try:
                request = json.loads(line)
            except Exception as error:
                proto.write(json.dumps({"rc": 1, "out": "", "err": f"bad request: {error}"}) + "\n")
                proto.flush()
                continue
            if request.get("cmd") == "quit":
                break
            args = list(request.get("args") or [])
            out = io.StringIO()
            err = io.StringIO()
            rc = 0
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                try:
                    yt_dlp.main(_use_private_cookies(args))
                except SystemExit as exc:
                    code = exc.code
                    rc = code if isinstance(code, int) else (0 if code is None else 1)
                except BaseException as exc:  # noqa: BLE001 - report any failure to the bot
                    rc = 1
                    err.write(f"{type(exc).__name__}: {exc}\n")
            proto.write(json.dumps({"rc": rc, "out": out.getvalue(), "err": err.getvalue()}, ensure_ascii=False) + "\n")
            proto.flush()
    finally:
        _cleanup_cookies()


if __name__ == "__main__":
    serve()
