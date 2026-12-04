#!/usr/bin/env python3
"""Control API and Chrome lifecycle manager for the remote login browser."""

from __future__ import annotations

import fcntl
import hmac
import http.client
import ipaddress
import json
import os
import select
import signal
import socket
import struct
import subprocess
import sys
import threading
import time
import urllib.parse
from collections.abc import Iterable
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

CONTROL_PORT = int(os.environ.get("CONTROL_PORT", "7000"))
CDP_PORT = int(os.environ.get("CDP_PORT", "9222"))
CDP_INTERNAL_PORT = int(os.environ.get("CDP_INTERNAL_PORT", "9223"))
DEFAULT_CDP_ALLOWED_HOSTS = "browser:9222,inbox-browser:9222"
CDP_BIND = os.environ.get("CDP_BIND", "").strip()
PROFILE_DIR = os.environ.get("PROFILE_DIR", "/profile")
CHROME_BIN = os.environ.get("CHROME_BIN", "google-chrome-stable")
CONTROL_TOKEN = os.environ.get("CONTROL_TOKEN", "")
INITIAL_MODE = os.environ.get("INITIAL_MODE", "login")
CHROME_NO_SANDBOX = os.environ.get("CHROME_NO_SANDBOX", "").lower() in ("1", "true", "yes")

ALLOWED_EXACT_HOSTS = {"accounts.google.com"}
ALLOWED_BASE_DOMAINS = ("kleinanzeigen.de", "wg-gesucht.de", "immobilienscout24.de")
MAX_BODY_BYTES = 4096
MAX_URL_LENGTH = 2048


def is_allowed_url(raw_url: str) -> tuple[bool, str]:
    if not isinstance(raw_url, str):
        return False, "url must be a string"
    url = raw_url.strip()
    if not url or len(url) > MAX_URL_LENGTH:
        return False, "url length invalid"
    try:
        parsed = urllib.parse.urlparse(url)
    except ValueError:
        return False, "url parse failed"
    if parsed.scheme != "https":
        return False, "only https URLs are allowed"
    if parsed.username or parsed.password:
        return False, "credentials in URL are not allowed"
    if parsed.port not in (None, 443):
        return False, "non-standard port is not allowed"
    host = (parsed.hostname or "").lower().rstrip(".")
    if not host:
        return False, "missing hostname"
    if host in ALLOWED_EXACT_HOSTS:
        return True, url
    for base in ALLOWED_BASE_DOMAINS:
        if host == base or host.endswith(f".{base}"):
            return True, url
    return False, f"host '{host}' is not allowlisted"


def parse_allowed_cdp_hosts(raw: str | None) -> frozenset[str]:
    if not raw:
        return frozenset()
    return frozenset(part.strip().lower() for part in raw.split(",") if part.strip())


def is_loopback_ip(ip: str | None) -> bool:
    if not ip:
        return False
    try:
        addr = ipaddress.ip_address(ip.split("%", 1)[0])
    except ValueError:
        return False
    if addr.is_loopback:
        return True
    if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped is not None:
        return addr.ipv4_mapped.is_loopback
    return False


def _iface_ipv4(ifname: str) -> str | None:
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        packed = struct.pack("256s", ifname[:15].encode("ascii"))
        res = fcntl.ioctl(sock.fileno(), 0x8915, packed)  # SIOCGIFADDR
        return socket.inet_ntoa(res[20:24])
    except OSError:
        return None
    finally:
        sock.close()


def resolve_cdp_bind(
    cdp_bind: str | None = None,
    route_table: str | None = None,
    iface_ip_fn=None,
) -> str:
    explicit = (cdp_bind if cdp_bind is not None else CDP_BIND).strip()
    if explicit:
        return explicit

    if route_table is None:
        try:
            with open("/proc/net/route", "r", encoding="utf-8") as fh:
                route_table = fh.read()
        except OSError:
            route_table = ""

    lookup_ip = iface_ip_fn or _iface_ipv4
    default_ifaces: set[str] = set()
    candidates: list[str] = []
    for line in route_table.splitlines()[1:]:
        cols = line.split()
        if len(cols) < 2:
            continue
        iface, dest = cols[0], cols[1]
        if iface == "lo":
            continue
        if iface not in candidates:
            candidates.append(iface)
        if dest == "00000000":
            default_ifaces.add(iface)

    # Prefer interfaces without a default gateway (Docker's `internal: true` network).
    ordered = [i for i in candidates if i not in default_ifaces] + [i for i in candidates if i in default_ifaces]
    for iface in ordered:
        ip = lookup_ip(iface)
        if ip and not is_loopback_ip(ip):
            return ip
    return "0.0.0.0"


def validate_cdp_request(
    header_lines: Iterable[str],
    allowed_hosts: Iterable[str],
    peer_ip: str | None = None,
    reject_loopback: bool = True,
) -> tuple[bool, str, str, bool]:
    """Validate CDP HTTP/WebSocket request headers against Host, Origin, and peer IP."""
    if reject_loopback and is_loopback_ip(peer_ip):
        return False, "loopback peer rejected", "", False

    allowed_set = {h.strip().lower() for h in allowed_hosts if h and h.strip()}
    if not allowed_set:
        return False, "no CDP_ALLOWED_HOSTS configured", "", False

    host_values: list[str] = []
    is_upgrade = False
    for line in header_lines:
        if ":" not in line:
            continue
        name, val = line.split(":", 1)
        lname = name.strip().lower()
        if lname == "origin":
            return False, "origin header is forbidden", "", False
        if lname == "host":
            host_values.append(val.strip())
        elif lname == "upgrade" and val.strip().lower() == "websocket":
            is_upgrade = True

    if len(host_values) != 1 or not host_values[0]:
        return False, "missing or duplicate Host header", "", False

    incoming_host = host_values[0]
    if incoming_host.lower() not in allowed_set:
        return False, f"Host '{incoming_host}' is not allowed", incoming_host, False

    return True, "ok", incoming_host, is_upgrade


class CdpForwarder:
    """Forwards validated CDP connections on internal network IP:9222 to Chrome's localhost CDP port."""

    def __init__(
        self,
        listen_port: int,
        target_port: int,
        bind_host: str | None = None,
        allowed_hosts: Iterable[str] | None = None,
        reject_loopback: bool = True,
    ) -> None:
        self.listen_port = listen_port
        self.target_port = target_port
        self.bind_host = bind_host
        self.allowed_hosts = (
            frozenset(h.strip().lower() for h in allowed_hosts if h and h.strip())
            if allowed_hosts is not None
            else parse_allowed_cdp_hosts(os.environ.get("CDP_ALLOWED_HOSTS", DEFAULT_CDP_ALLOWED_HOSTS))
        )
        self.reject_loopback = reject_loopback
        self._server: socket.socket | None = None
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        self.stop()
        self._stop.clear()
        bind_addr = self.bind_host if self.bind_host is not None else resolve_cdp_bind()
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        srv.bind((bind_addr, self.listen_port))
        srv.listen(32)
        srv.settimeout(0.5)
        self._server = srv
        self._thread = threading.Thread(target=self._accept_loop, daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        if self._server is not None:
            try:
                self._server.close()
            except OSError:
                pass
            self._server = None
        if self._thread is not None:
            self._thread.join(timeout=2.0)
            self._thread = None

    def _accept_loop(self) -> None:
        srv = self._server
        if srv is None:
            return
        while not self._stop.is_set():
            try:
                client, _ = srv.accept()
            except TimeoutError:
                continue
            except OSError:
                break
            t = threading.Thread(target=self._handle_client, args=(client,), daemon=True)
            t.start()

    def _send_403(self, client: socket.socket, reason: str) -> None:
        body = json.dumps({"error": reason}).encode("utf-8")
        payload = (
            "HTTP/1.1 403 Forbidden\r\n"
            "Content-Type: application/json; charset=utf-8\r\n"
            f"Content-Length: {len(body)}\r\n"
            "Connection: close\r\n\r\n"
        ).encode("latin-1") + body
        client.sendall(payload)

    def _handle_client(self, client: socket.socket) -> None:
        upstream: socket.socket | None = None
        try:
            client.settimeout(5.0)
            peer_ip: str | None = None
            try:
                peer_addr = client.getpeername()
                if isinstance(peer_addr, tuple) and peer_addr:
                    peer_ip = str(peer_addr[0])
            except OSError:
                peer_ip = None

            buf = b""
            while b"\r\n\r\n" not in buf and len(buf) < 65536:
                chunk = client.recv(4096)
                if not chunk:
                    return
                buf += chunk
            sep = buf.find(b"\r\n\r\n")
            if sep < 0:
                return
            head_raw = buf[:sep].decode("latin-1")
            rest = buf[sep + 4 :]
            lines = head_raw.split("\r\n")
            if not lines:
                return
            request_line = lines[0]
            parts = request_line.split(" ")
            if len(parts) < 2:
                return
            method, path = parts[0], parts[1]

            allowed, reason, incoming_host, is_upgrade = validate_cdp_request(
                lines[1:],
                self.allowed_hosts,
                peer_ip=peer_ip,
                reject_loopback=self.reject_loopback,
            )
            if not allowed:
                self._send_403(client, reason)
                return

            rewritten_headers: list[str] = []
            for line in lines[1:]:
                if ":" not in line:
                    continue
                name, _val = line.split(":", 1)
                if name.strip().lower() == "host":
                    rewritten_headers.append(f"Host: 127.0.0.1:{self.target_port}")
                else:
                    rewritten_headers.append(line)

            if is_upgrade:
                upstream = socket.create_connection(("127.0.0.1", self.target_port), timeout=5.0)
                upstream.settimeout(None)
                client.settimeout(None)
                out = "\r\n".join([request_line, *rewritten_headers, "", ""]).encode("latin-1") + rest
                upstream.sendall(out)
                self._pipe(client, upstream)
                return

            conn = http.client.HTTPConnection("127.0.0.1", self.target_port, timeout=5.0)
            hdrs = {}
            for line in lines[1:]:
                if ":" in line:
                    k, v = line.split(":", 1)
                    if k.strip().lower() != "host":
                        hdrs[k.strip()] = v.strip()
            hdrs["Host"] = f"127.0.0.1:{self.target_port}"
            conn.request(method, path, body=rest or None, headers=hdrs)
            resp = conn.getresponse()
            body = resp.read()
            ctype = resp.getheader("Content-Type", "")
            if path.startswith("/json") and "json" in ctype.lower():
                text = body.decode("utf-8", errors="replace")
                text = text.replace(f"127.0.0.1:{self.target_port}", incoming_host)
                body = text.encode("utf-8")
            status_line = f"HTTP/1.1 {resp.status} {resp.reason}\r\n"
            resp_headers = []
            for k, v in resp.getheaders():
                lk = k.lower()
                if lk in ("content-length", "transfer-encoding", "connection"):
                    continue
                resp_headers.append(f"{k}: {v}")
            resp_headers.append(f"Content-Length: {len(body)}")
            resp_headers.append("Connection: close")
            payload = (status_line + "\r\n".join(resp_headers) + "\r\n\r\n").encode("latin-1") + body
            client.sendall(payload)
            conn.close()
        except OSError:
            pass
        finally:
            for sock in (client, upstream):
                if sock is not None:
                    try:
                        sock.close()
                    except OSError:
                        pass

    def _pipe(self, a: socket.socket, b: socket.socket) -> None:
        sockets = [a, b]
        while not self._stop.is_set():
            readable, _, exceptional = select.select(sockets, [], sockets, 1.0)
            if exceptional:
                break
            for sock in readable:
                other = b if sock is a else a
                data = sock.recv(65536)
                if not data:
                    return
                other.sendall(data)


class BrowserManager:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._proc: subprocess.Popen[bytes] | None = None
        self._mode: str = "stopped"
        self._started_at: float | None = None
        self._forwarder = CdpForwarder(CDP_PORT, CDP_INTERNAL_PORT)

    def _is_alive(self) -> bool:
        return self._proc is not None and self._proc.poll() is None

    def _clear_locks(self) -> None:
        for name in ("SingletonLock", "SingletonSocket", "SingletonCookie"):
            target = os.path.join(PROFILE_DIR, name)
            try:
                if os.path.lexists(target):
                    os.unlink(target)
            except OSError:
                pass

    def _mark_clean_exit(self) -> None:
        """Marks a clean exit and keeps "continue where you left off" enabled.

        restore_on_startup=1 makes Chrome persist *session* cookies (e.g. WG-Gesucht's PHPSESSID) across the
        restart between login mode (no CDP) and service mode (CDP). Without it every mode switch logs the
        owner out of sites whose login lives in a session cookie.
        """
        default_dir = os.path.join(PROFILE_DIR, "Default")
        prefs = os.path.join(default_dir, "Preferences")
        try:
            data = {}
            if os.path.isfile(prefs):
                with open(prefs, "r", encoding="utf-8") as fh:
                    data = json.load(fh)
            else:
                os.makedirs(default_dir, exist_ok=True)
            profile = data.setdefault("profile", {})
            profile["exit_type"] = "Normal"
            profile["exited_cleanly"] = True
            session = data.setdefault("session", {})
            session["restore_on_startup"] = 1
            with open(prefs, "w", encoding="utf-8") as fh:
                json.dump(data, fh)
        except (OSError, ValueError):
            pass

    def _stop_chrome_locked(self) -> None:
        self._forwarder.stop()
        if self._proc is not None:
            if self._proc.poll() is None:
                self._proc.terminate()
                try:
                    self._proc.wait(timeout=15.0)
                except subprocess.TimeoutExpired:
                    self._proc.kill()
                    self._proc.wait(timeout=3.0)
            self._proc = None
        self._clear_locks()
        self._mark_clean_exit()
        self._mode = "stopped"
        self._started_at = None

    def _wait_cdp_ready(self, timeout: float = 12.0) -> bool:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if not self._is_alive():
                return False
            try:
                conn = http.client.HTTPConnection("127.0.0.1", CDP_INTERNAL_PORT, timeout=1.0)
                conn.request("GET", "/json/version")
                resp = conn.getresponse()
                resp.read()
                conn.close()
                if resp.status == 200:
                    return True
            except OSError:
                pass
            time.sleep(0.2)
        return False

    def _wait_singleton(self, timeout: float = 6.0) -> None:
        sock_path = os.path.join(PROFILE_DIR, "SingletonSocket")
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if os.path.lexists(sock_path):
                return
            time.sleep(0.15)

    def start(self, mode: str) -> dict[str, object]:
        if mode not in ("login", "service"):
            raise ValueError("mode must be 'login' or 'service'")
        with self._lock:
            self._stop_chrome_locked()
            os.makedirs(PROFILE_DIR, exist_ok=True)
            self._mark_clean_exit()
            cmd = [
                CHROME_BIN,
                f"--user-data-dir={PROFILE_DIR}",
                "--password-store=basic",
                "--no-first-run",
                "--no-default-browser-check",
                "--hide-crash-restore-bubble",
                "--window-size=1280,900",
                "--window-position=0,0",
                "--lang=de",
            ]
            if CHROME_NO_SANDBOX:
                cmd.append("--no-sandbox")
            if mode == "service":
                cmd.extend([
                    f"--remote-debugging-port={CDP_INTERNAL_PORT}",
                    "--remote-debugging-address=127.0.0.1",
                ])
            cmd.append("about:blank")

            self._proc = subprocess.Popen(
                cmd,
                stdout=subprocess.DEVNULL,
                stderr=sys.stderr,
                start_new_session=True,
            )
            self._mode = mode
            self._started_at = time.monotonic()

            if mode == "service":
                if not self._wait_cdp_ready():
                    self._stop_chrome_locked()
                    raise RuntimeError("Chrome CDP failed to start")
                self._forwarder.start()
            else:
                self._wait_singleton()
            return self.status_unlocked()

    def open_url(self, url: str) -> None:
        with self._lock:
            if not self._is_alive():
                target_mode = self._mode if self._mode in ("login", "service") else "login"
                # Release/reacquire cleanly via start
                pass
        if not self._is_alive():
            self.start("login")
        self._wait_singleton(timeout=5.0)
        cmd = [
            CHROME_BIN,
            f"--user-data-dir={PROFILE_DIR}",
            "--password-store=basic",
        ]
        if CHROME_NO_SANDBOX:
            cmd.append("--no-sandbox")
        cmd.append(url)
        subprocess.run(cmd, check=True, timeout=15, stdout=subprocess.DEVNULL, stderr=sys.stderr)

    def status_unlocked(self) -> dict[str, object]:
        alive = self._is_alive()
        pid = self._proc.pid if alive and self._proc is not None else None
        uptime = int(time.monotonic() - self._started_at) if alive and self._started_at is not None else 0
        return {
            "mode": self._mode if alive else "stopped",
            "chrome_pid": pid,
            "running": alive,
            "uptime_seconds": uptime,
            "sandbox": not CHROME_NO_SANDBOX,
        }

    def status(self) -> dict[str, object]:
        with self._lock:
            return self.status_unlocked()

    def shutdown(self) -> None:
        with self._lock:
            self._stop_chrome_locked()


MANAGER = BrowserManager()


class ControlHandler(BaseHTTPRequestHandler):
    server_version = "InboxBrowserControl/1.0"

    def log_message(self, fmt: str, *args: object) -> None:
        sys.stderr.write(f"[control] {self.address_string()} - {fmt % args}\n")

    def _send_json(self, status: int, data: dict[str, object]) -> None:
        body = json.dumps(data).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _authorized(self) -> bool:
        if not CONTROL_TOKEN:
            self._send_json(503, {"error": "CONTROL_TOKEN is not configured"})
            return False
        provided = self.headers.get("X-Control-Token", "")
        if not hmac.compare_digest(provided, CONTROL_TOKEN):
            self._send_json(401, {"error": "unauthorized"})
            return False
        return True

    def _read_json(self) -> dict[str, object] | None:
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self._send_json(400, {"error": "invalid Content-Length"})
            return None
        if length <= 0 or length > MAX_BODY_BYTES:
            self._send_json(400, {"error": "invalid request body size"})
            return None
        raw = self.rfile.read(length)
        try:
            data = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            self._send_json(400, {"error": "invalid JSON"})
            return None
        if not isinstance(data, dict):
            self._send_json(400, {"error": "JSON body must be an object"})
            return None
        return data

    def do_GET(self) -> None:
        if not self._authorized():
            return
        if self.path == "/status":
            self._send_json(200, MANAGER.status())
            return
        self._send_json(404, {"error": "not found"})

    def do_POST(self) -> None:
        if not self._authorized():
            return
        if self.path == "/mode":
            data = self._read_json()
            if data is None:
                return
            mode = data.get("mode")
            if mode not in ("login", "service"):
                self._send_json(400, {"error": "mode must be 'login' or 'service'"})
                return
            try:
                status = MANAGER.start(mode)
                self._send_json(200, status)
            except Exception as exc:
                self._send_json(500, {"error": f"mode switch failed: {exc}"})
            return

        if self.path == "/open":
            data = self._read_json()
            if data is None:
                return
            allowed, result = is_allowed_url(data.get("url", ""))
            if not allowed:
                self._send_json(403, {"error": result})
                return
            try:
                MANAGER.open_url(result)
                self._send_json(200, {"ok": True, "url": result})
            except Exception as exc:
                self._send_json(500, {"error": f"open failed: {exc}"})
            return

        self._send_json(404, {"error": "not found"})


def main() -> None:
    if not CONTROL_TOKEN:
        sys.stderr.write("WARNING: CONTROL_TOKEN is empty; Control API will reject all requests.\n")
    mode = INITIAL_MODE if INITIAL_MODE in ("login", "service") else "login"
    MANAGER.start(mode)
    server = ThreadingHTTPServer(("0.0.0.0", CONTROL_PORT), ControlHandler)

    def handle_signal(_signum: int, _frame: object) -> None:
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, handle_signal)
    signal.signal(signal.SIGINT, handle_signal)
    try:
        server.serve_forever()
    finally:
        MANAGER.shutdown()
        server.server_close()


if __name__ == "__main__":
    main()
