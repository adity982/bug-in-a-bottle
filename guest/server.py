"""Runs a debugger on a terminal and serves that terminal to a browser.

Lives inside the sandbox. Everything the visitor sees on load (scrollback,
debugger state, the nonce below) is held in this process's memory, so it only
survives a freeze if the snapshot really kept memory.

Anyone holding the token can run code in the sandbox. That is the point of the
tool, so keep secrets out of the sandbox and give every opened copy a new token.
"""
import argparse
import hmac
import json
import os
import secrets
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

NONCE = secrets.token_hex(16)  # never written to disk
MAX_SCROLLBACK = 512 * 1024
MAX_INPUT = 64 * 1024
FILES = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/xterm.js": ("xterm.js", "text/javascript; charset=utf-8"),
    "/xterm.css": ("xterm.css", "text/css; charset=utf-8"),
}


class Terminal:
    def __init__(self, argv, cwd):
        self.data = bytearray()
        self.start = 0  # absolute offset of data[0]
        self.exited = False
        self.changed = threading.Condition()
        self.write_lock = threading.Lock()
        env = {**os.environ, "TERM": "xterm-256color", "PYTHONUNBUFFERED": "1"}
        try:
            import pty
        except ImportError:  # Windows: pipes are enough for local testing
            self.proc = subprocess.Popen(
                argv, cwd=cwd, env=env, stdin=subprocess.PIPE,
                stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
            self.reader, self.writer = self.proc.stdout.fileno(), self.proc.stdin.fileno()
            self.is_pty = False
        else:
            master, slave = pty.openpty()
            self.proc = subprocess.Popen(
                argv, cwd=cwd, env=env, stdin=slave, stdout=slave, stderr=slave,
                start_new_session=True)
            os.close(slave)
            self.reader = self.writer = master
            self.is_pty = True
            self.resize(30, 110)
        threading.Thread(target=self._pump, daemon=True).start()

    def _pump(self):
        while True:
            try:
                chunk = os.read(self.reader, 65536)
            except OSError:  # Linux raises EIO when the child closes the pty
                chunk = b""
            with self.changed:
                if chunk:
                    self.data += chunk
                    extra = len(self.data) - MAX_SCROLLBACK
                    if extra > 0:
                        del self.data[:extra]
                        self.start += extra
                else:
                    self.exited = True
                self.changed.notify_all()
            if not chunk:
                return

    def read(self, since, timeout):
        """Return (next_offset, bytes, exited), waiting for something new."""
        with self.changed:
            end = self.start + len(self.data)
            if since > end or since < 0:
                since = 0
            if since == end and not self.exited:
                self.changed.wait(timeout)
            end = self.start + len(self.data)
            begin = max(since, self.start)
            return end, bytes(self.data[begin - self.start:]), self.exited

    def tail(self, size):
        with self.changed:
            return bytes(self.data[-size:])

    def write(self, payload):
        with self.write_lock:
            while payload:
                payload = payload[os.write(self.writer, payload):]

    def resize(self, rows, cols):
        if not self.is_pty:
            return
        import fcntl
        import struct
        import termios
        rows, cols = min(max(rows, 5), 300), min(max(cols, 20), 500)
        fcntl.ioctl(self.writer, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def make_handler(terminal, web_dir, token_file, info):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *args):
            pass

        def reply(self, status, body=b"", kind="application/octet-stream", headers=()):
            self.send_response(status)
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Referrer-Policy", "no-referrer")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header(
                "Content-Security-Policy",
                "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'")
            for name, value in headers:
                self.send_header(name, value)
            self.end_headers()
            self.wfile.write(body)

        def allowed(self):
            # Read every time: opening a copy replaces the token after restore.
            try:
                expected = token_file.read_text().strip().encode()
            except OSError:
                expected = b""
            given = self.headers.get("X-Bottle-Token", "").encode()
            return bool(expected) and hmac.compare_digest(expected, given)

        def do_GET(self):
            path, _, query = self.path.partition("?")
            if path in FILES:
                name, kind = FILES[path]
                return self.reply(200, (web_dir / name).read_bytes(), kind)
            if not self.allowed():
                return self.reply(403)
            if path == "/state":
                state = {**info, "nonce": NONCE, "serverPid": os.getpid(),
                         "debuggerPid": terminal.proc.pid, "exited": terminal.exited,
                         "pipe": not terminal.is_pty}
                return self.reply(200, json.dumps(state).encode(), "application/json")
            if path == "/tail":  # never waits, unlike /output
                return self.reply(200, terminal.tail(64 * 1024))
            if path == "/output":
                try:
                    since = int(query.removeprefix("since=") or 0)
                except ValueError:
                    return self.reply(400)
                end, data, exited = terminal.read(since, 20)
                return self.reply(200, data, headers=[
                    ("X-Next", str(end)), ("X-Exited", str(int(exited)))])
            self.reply(404)

        def do_POST(self):
            try:
                length = int(self.headers.get("Content-Length", ""))
            except ValueError:
                length = -1
            if not 0 <= length <= MAX_INPUT:
                self.close_connection = True
                return self.reply(413)
            body = self.rfile.read(length)
            if not self.allowed():
                return self.reply(403)
            if self.path == "/input":
                try:
                    terminal.write(body)
                except OSError:
                    return self.reply(410)
                return self.reply(204)
            if self.path == "/resize":
                try:
                    size = json.loads(body)
                    terminal.resize(int(size["rows"]), int(size["cols"]))
                except (ValueError, KeyError, TypeError):
                    return self.reply(400)
                return self.reply(204)
            self.reply(404)

    return Handler


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=7681)
    parser.add_argument("--host", default="0.0.0.0")
    parser.add_argument("--cwd", required=True)
    parser.add_argument("--web", type=Path, required=True)
    parser.add_argument("--token-file", type=Path, required=True)
    parser.add_argument("--info", type=Path, required=True)
    parser.add_argument("argv", nargs="+")
    args = parser.parse_args()
    info = json.loads(args.info.read_text(encoding="utf-8"))
    terminal = Terminal(args.argv, args.cwd)
    handler = make_handler(terminal, args.web, args.token_file, info)
    server = ThreadingHTTPServer((args.host, args.port), handler)
    server.daemon_threads = True
    print(f"listening on {server.server_address[1]}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
