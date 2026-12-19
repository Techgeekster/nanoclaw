#!/usr/bin/env python3
"""NanoClaw Avast helper (fork-only; see FORK-README "Avast access for Unifi Manager").

A small host-side HTTP service on the WSL side of PicklePad. It runs Avast's
command-line scanner (ashCmd.exe) through WSL interop and exposes only:

    GET  /status             running scan, last result, allowed targets
    POST /scan/path/<key>    scan one folder from a FIXED allowlist (by key)

Nothing else. No request body is read, no path or argument comes from the
caller except an allowlist key, there is no shell, and every scan is
report-only: /p=4 ("stop when a virus is detected") so ashCmd never repairs,
deletes or quarantines anything. One scan at a time, with a timeout.

The agent reaches it as https://avast.home.lan through the egress filter,
OneCLI and the nanoclaw-lan-relay Caddy, which proxies to this service's Unix
socket. Run with --port for a loopback test listener instead.

Standard library only (Python 3.10+).
"""

from __future__ import annotations

import argparse
import json
import os
import re
import signal
import socketserver
import subprocess
import sys
import threading
import time
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer

ASHCMD_DEFAULT = "/mnt/c/Program Files/Avast Software/Avast/ashCmd.exe"
# Windows working directory for the interop process (a UNC cwd only draws a warning).
WIN_CWD = "/mnt/c/Windows/Temp"
# Report-only flags. /_ = stdin/stdout mode (needed without a console),
# /p=4 = never act on a detection, stop the scan instead, /d = no "panic mode",
# /s = no sounds. Nothing here can repair, delete or quarantine.
REPORT_ONLY_FLAGS = ["/_", "/p=4", "/d", "/s"]
KEY_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,31}$")
# One folder name in a target path: no separators, wildcards, quotes or control
# characters, must not start with "-" or "/" (option-like), must not end with a
# space or a dot (Windows trims those), and is never "." or "..".
SEGMENT_RE = re.compile(r"^[^\\/:*?\"<>|\x00-\x1f\x7f\-][^\\/:*?\"<>|\x00-\x1f\x7f]{0,254}$")
MAX_OUTPUT_BYTES = 4 * 1024 * 1024
# File names in results come from whoever named the file, so they are cut down
# hard: few entries, printable characters only, bounded length.
MAX_INFECTIONS = 20
MAX_NAME_CHARS = 260
MAX_DETECTION_CHARS = 120
TASKLIST = "/mnt/c/Windows/System32/tasklist.exe"


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def win_to_wsl(path: str) -> str:
    drive, rest = path[0].lower(), path[3:]
    return f"/mnt/{drive}/" + rest.replace("\\", "/")


def load_config(path: str | None) -> dict:
    cfg = {
        "targets": {"downloads": "C:\\Users\\TiaAI\\Downloads"},
        "timeout_seconds": 1800,
        "ashcmd": ASHCMD_DEFAULT,
    }
    if path:
        with open(path, encoding="utf-8") as f:
            raw = json.load(f)
        if not isinstance(raw, dict):
            raise ValueError("config must be a JSON object")
        unknown = set(raw) - set(cfg)
        if unknown:
            raise ValueError(f"unknown config keys: {sorted(unknown)}")
        cfg.update(raw)
    targets = cfg["targets"]
    if not isinstance(targets, dict) or not targets:
        raise ValueError("targets must be a non-empty object of key -> Windows folder")
    for key, win in targets.items():
        if not KEY_RE.fullmatch(key):
            raise ValueError(f"bad target key {key!r}: lower-case letters, digits, dashes")
        if not valid_target_path(win):
            raise ValueError(f"bad target path for {key!r}: use an absolute folder like C:\\Users\\Name\\Downloads")
        if not os.path.isdir(win_to_wsl(win)):
            raise ValueError(f"target {key!r} folder does not exist: {win}")
    t = cfg["timeout_seconds"]
    if not isinstance(t, (int, float)) or not 0 < t <= 6 * 3600:
        raise ValueError("timeout_seconds must be > 0 and <= 21600")
    if not os.path.isfile(cfg["ashcmd"]):
        raise ValueError(f"ashCmd.exe not found at {cfg['ashcmd']}")
    return cfg


def valid_target_path(win) -> bool:
    """Absolute folder below a drive root, like C:\\Users\\Name\\Downloads. No bare root, no trailing backslash."""
    if not isinstance(win, str) or not re.fullmatch(r"[A-Za-z]:\\.+", win):
        return False
    segments = win[3:].split("\\")
    return all(
        SEGMENT_RE.fullmatch(seg) and seg not in (".", "..") and not seg.endswith((" ", "."))
        for seg in segments
    )


def printable(text: str, limit: int) -> str:
    """Printable characters only (no control, format or line-break characters), at most `limit`."""
    import unicodedata

    kept = "".join(ch for ch in text if ch == " " or (ch.isprintable() and unicodedata.category(ch)[0] != "C"))
    kept = " ".join(kept.split())
    return kept if len(kept) <= limit else kept[: limit - 1] + "\u2026"


_SUMMARY = {
    "Number of scanned files": "files",
    "Number of scanned folders": "folders",
    "Number of infected files": "infected",
    "Total size of scanned files": "size_bytes",
    "Virus database": "virus_database",
    "Total scan time": "duration",
}


def parse_output(text: str) -> dict:
    """Parse ashCmd /_ output: '<path>\\t<status>' per item, then '# key: value' totals.

    Only infections carry names (capped and sanitized); items that could not be
    scanned are counted, never named.
    """
    summary: dict = {}
    infections: list = []
    infections_total = 0
    not_scanned = 0
    ok = 0
    for line in text.replace("\r", "").split("\n"):
        if not line.strip():
            continue
        if line.startswith("#"):
            m = re.match(r"^#\s*([^:]+):\s*(.*)$", line)
            if m and m.group(1).strip() in _SUMMARY:
                key, val = _SUMMARY[m.group(1).strip()], m.group(2).strip()
                summary[key] = int(val) if val.isdigit() else printable(val, 40)
            continue
        if "\t" not in line:
            continue
        item, status = line.rsplit("\t", 1)
        status = status.strip()
        if status == "OK":
            ok += 1
            continue
        low = status.lower()
        if low.startswith("error") or "skipped" in low or "password" in low or "cannot" in low:
            not_scanned += 1
            continue
        infections_total += 1
        if len(infections) < MAX_INFECTIONS:
            infections.append(
                {"path": printable(item, MAX_NAME_CHARS), "detection": printable(status, MAX_DETECTION_CHARS)}
            )
    summary["ok_items"] = ok
    return {
        "summary": summary,
        "infections": infections,
        "infections_listed": len(infections),
        "infections_total": infections_total,
        "not_scanned_count": not_scanned,
    }


def classify(exit_code: int | None, parsed: dict, timed_out: bool) -> str:
    if timed_out:
        return "timeout"
    infected = parsed["summary"].get("infected")
    if parsed["infections"] or (isinstance(infected, int) and infected > 0) or exit_code == 1:
        return "infected"
    if exit_code == 0:
        return "clean"
    return "error"


class Scanner:
    def __init__(self, cfg: dict, state_file: str | None):
        self.cfg = cfg
        self.state_file = state_file
        self.lock = threading.Lock()
        self.running: dict | None = None
        self.last: dict | None = None
        self._seq = 0
        if state_file and os.path.isfile(state_file):
            try:
                with open(state_file, encoding="utf-8") as f:
                    self.last = json.load(f)
            except (OSError, ValueError):
                self.last = None

    def start(self, key: str) -> tuple[int, dict]:
        if key not in self.cfg["targets"]:
            return 404, {"error": "unknown target", "allowed": sorted(self.cfg["targets"])}
        target = self.cfg["targets"][key]
        argv = [self.cfg["ashcmd"], target, *REPORT_ONLY_FLAGS]
        with self.lock:
            if self.running:
                return 409, {"error": "a scan is already running", "running": self.running}
            self._seq += 1
            scan = {
                "id": f"{datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')}-{self._seq}",
                "kind": "path",
                "target_key": key,
                "target": target,
                "started_at": now_iso(),
            }
            self.running = scan
        threading.Thread(target=self._run, args=(scan, argv), daemon=True).start()
        return 202, {"accepted": scan, "poll": "GET /status"}

    def _run(self, scan: dict, argv: list) -> None:
        timed_out = False
        exit_code = None
        out = b""
        err = ""
        t0 = time.monotonic()
        try:
            proc = subprocess.Popen(
                argv, cwd=WIN_CWD, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL, shell=False, start_new_session=True,
            )
            chunks: list = []
            size = 0

            def reader():
                nonlocal size
                for chunk in iter(lambda: proc.stdout.read(65536), b""):
                    if size < MAX_OUTPUT_BYTES:
                        chunks.append(chunk[: MAX_OUTPUT_BYTES - size])
                        size += len(chunk)

            rt = threading.Thread(target=reader, daemon=True)
            rt.start()
            try:
                exit_code = proc.wait(timeout=self.cfg["timeout_seconds"])
            except subprocess.TimeoutExpired:
                timed_out = True
                if not _kill(proc):
                    # Could not prove the scan is gone: keep "running" set so no
                    # second scan can stack on it. Only a helper restart clears it.
                    with self.lock:
                        self.running = {**scan, "state": "kill_failed",
                                        "note": "Timed out and could not be stopped; restart the helper after checking ashCmd.exe in Task Manager."}
                    print(f"scan {scan['id']} timed out and could not be stopped", file=sys.stderr)
                    return
                exit_code = proc.returncode
            rt.join(timeout=10)
            out = b"".join(chunks)
        except Exception as e:  # noqa: BLE001 - reported to the caller as an error result
            err = f"{type(e).__name__}: {e}"
        parsed = parse_output(out.decode("utf-8", errors="replace"))
        result = {
            **scan,
            "ended_at": now_iso(),
            "seconds": round(time.monotonic() - t0, 1),
            "exit_code": exit_code,
            "status": "error" if err else classify(exit_code, parsed, timed_out),
            **parsed,
            "output_truncated": len(out) >= MAX_OUTPUT_BYTES,
            "report_only": True,
        }
        if err:
            result["error"] = err
        if result["status"] == "infected":
            result["note"] = "Report-only scan: it stops at the first detection and changes nothing. Later files were not scanned."
        with self.lock:
            self.last = result
            self.running = None
        self._save(result)

    def _save(self, result: dict) -> None:
        if not self.state_file:
            return
        try:
            os.makedirs(os.path.dirname(self.state_file), mode=0o700, exist_ok=True)
            tmp = self.state_file + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(result, f, indent=1)
            os.replace(tmp, self.state_file)
        except OSError as e:
            print(f"could not save state: {e}", file=sys.stderr)

    def status(self) -> dict:
        with self.lock:
            return {
                "running": self.running,
                "last": self.last,
                "targets": sorted(self.cfg["targets"]),
                "timeout_seconds": self.cfg["timeout_seconds"],
            }


def windows_scanner_running() -> bool:
    """True if an ashCmd.exe is still running on Windows. False if tasklist is unavailable."""
    if not os.path.isfile(TASKLIST):
        return False
    try:
        out = subprocess.run(
            [TASKLIST, "/FI", "IMAGENAME eq ashCmd.exe", "/NH"], cwd=WIN_CWD, capture_output=True, timeout=30
        ).stdout.decode("utf-8", errors="replace")
    except Exception:  # noqa: BLE001 - unknown means "maybe still running"
        return True
    return "ashcmd.exe" in out.lower()


def _kill(proc: subprocess.Popen) -> bool:
    """Stop the scan. True only when the stub has exited and no ashCmd.exe is left on Windows."""
    # Killing the interop stub ends the Windows process too; the process group covers any child.
    for sig, wait in ((signal.SIGTERM, 10), (signal.SIGKILL, 20)):
        try:
            os.killpg(proc.pid, sig)
        except ProcessLookupError:
            pass
        except Exception:  # noqa: BLE001
            continue
        try:
            proc.wait(timeout=wait)
            break
        except subprocess.TimeoutExpired:
            continue
    if proc.poll() is None:
        return False
    for _ in range(10):
        if not windows_scanner_running():
            return True
        time.sleep(1)
    return False


PATH_SCAN = re.compile(r"^/scan/path/([a-z0-9][a-z0-9-]{0,31})$")


def make_handler(scanner: Scanner):
    class Handler(BaseHTTPRequestHandler):
        server_version = "nanoclaw-avast-helper"
        sys_version = ""
        protocol_version = "HTTP/1.1"

        def address_string(self):  # Unix sockets have no peer address
            return "local"

        def log_message(self, fmt, *args):
            sys.stderr.write("%s %s\n" % (now_iso(), fmt % args))

        def _send(self, code: int, body: dict) -> None:
            data = (json.dumps(body, indent=1) + "\n").encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            if code >= 400:
                # An undrained body must never be read as a second request.
                self.send_header("Connection", "close")
                self.close_connection = True
            self.end_headers()
            self.wfile.write(data)

        def _clean_request(self) -> bool:
            # No query strings, no bodies: the URL path is the whole request.
            if "?" in self.path or "#" in self.path:
                self._send(400, {"error": "no query string accepted"})
                return False
            if self.headers.get("Transfer-Encoding"):
                self._send(400, {"error": "no request body accepted"})
                return False
            try:
                length = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                length = -1
            if length < 0 or length > 4096:
                self._send(400, {"error": "no request body accepted"})
                return False
            if length:
                self.rfile.read(length)  # drained and ignored
            return True

        def do_GET(self):
            if not self._clean_request():
                return
            if self.path == "/status":
                self._send(200, scanner.status())
            else:
                self._send(404, {"error": "not found"})

        def do_POST(self):
            if not self._clean_request():
                return
            m = PATH_SCAN.fullmatch(self.path)
            if not m:
                self._send(404, {"error": "not found"})
                return
            code, body = scanner.start(m.group(1))
            self._send(code, body)

        def _not_allowed(self):
            self._send(405, {"error": "method not allowed"})

        do_PUT = do_DELETE = do_PATCH = do_HEAD = do_OPTIONS = _not_allowed

    return Handler


class ThreadingUnixHTTPServer(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True

    def get_request(self):
        req, _ = super().get_request()
        return req, ("local", 0)


class ThreadingLoopbackHTTPServer(socketserver.ThreadingMixIn, HTTPServer):
    daemon_threads = True


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    where = ap.add_mutually_exclusive_group(required=True)
    where.add_argument("--socket", help="Unix socket path (production; the relay mounts its folder)")
    where.add_argument("--port", type=int, help="loopback TCP port (testing only)")
    ap.add_argument("--config", help="JSON config (targets, timeout_seconds, ashcmd)")
    ap.add_argument("--state", help="file that keeps the last result across restarts")
    args = ap.parse_args(argv)

    try:
        cfg = load_config(args.config)
    except (OSError, ValueError) as e:
        print(f"config error: {e}", file=sys.stderr)
        return 2
    scanner = Scanner(cfg, args.state)
    handler = make_handler(scanner)

    if args.socket:
        d = os.path.dirname(os.path.abspath(args.socket))
        os.makedirs(d, mode=0o700, exist_ok=True)
        if os.path.exists(args.socket):
            os.unlink(args.socket)
        old = os.umask(0o177)
        try:
            server = ThreadingUnixHTTPServer(args.socket, handler)
        finally:
            os.umask(old)
        where_s = args.socket
    else:
        server = ThreadingLoopbackHTTPServer(("127.0.0.1", args.port), handler)
        where_s = f"127.0.0.1:{args.port}"

    def stop(*_):
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    print(f"avast helper listening on {where_s}; targets: {', '.join(sorted(cfg['targets']))}", file=sys.stderr)
    try:
        server.serve_forever()
    finally:
        server.server_close()
        if args.socket and os.path.exists(args.socket):
            os.unlink(args.socket)
    return 0


if __name__ == "__main__":
    sys.exit(main())
