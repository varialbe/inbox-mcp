#!/usr/bin/env python3
"""Unit tests for docker/browser/control.py."""

from __future__ import annotations

import http.server
import json
import socket
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import control  # noqa: E402


class ValidateCdpRequestTests(unittest.TestCase):
    ALLOWED = control.parse_allowed_cdp_hosts(control.DEFAULT_CDP_ALLOWED_HOSTS)

    def test_allows_exact_allowed_hosts_without_origin(self) -> None:
        for host in ("browser:9222", "inbox-browser:9222", "BROWSER:9222"):
            ok, _reason, incoming, is_ws = control.validate_cdp_request(
                [f"Host: {host}", "User-Agent: Playwright"],
                self.ALLOWED,
                peer_ip="172.18.0.10",
            )
            self.assertTrue(ok)
            self.assertEqual(incoming, host)
            self.assertFalse(is_ws)

    def test_rejects_disallowed_or_missing_or_duplicate_host(self) -> None:
        bad_header_sets = [
            [],
            ["Host: "],
            ["Host: localhost:9222"],
            ["Host: 127.0.0.1:9222"],
            ["Host: browser:9223"],
            ["Host: evil.example:9222"],
            ["Host: browser:9222", "Host: evil.example:9222"],
        ]
        for headers in bad_header_sets:
            ok, _reason, _incoming, _is_ws = control.validate_cdp_request(
                headers,
                self.ALLOWED,
                peer_ip="172.18.0.10",
            )
            self.assertFalse(ok, f"Expected rejection for {headers}")

    def test_rejects_any_origin_header(self) -> None:
        for origin_line in (
            "Origin: https://evil.example",
            "Origin: http://browser:9222",
            "Origin: null",
            "Origin: ",
            "oRiGiN: https://example.com",
        ):
            ok, reason, _incoming, _is_ws = control.validate_cdp_request(
                ["Host: browser:9222", origin_line],
                self.ALLOWED,
                peer_ip="172.18.0.10",
            )
            self.assertFalse(ok)
            self.assertIn("origin", reason)

    def test_rejects_loopback_peers(self) -> None:
        for ip in ("127.0.0.1", "127.0.1.1", "127.255.255.254", "::1", "::ffff:127.0.0.1"):
            self.assertTrue(control.is_loopback_ip(ip))
            ok, reason, _incoming, _is_ws = control.validate_cdp_request(
                ["Host: browser:9222"],
                self.ALLOWED,
                peer_ip=ip,
                reject_loopback=True,
            )
            self.assertFalse(ok)
            self.assertIn("loopback", reason)

        self.assertFalse(control.is_loopback_ip("172.18.0.10"))

    def test_detects_websocket_upgrade(self) -> None:
        ok, _reason, _incoming, is_ws = control.validate_cdp_request(
            ["Host: browser:9222", "Connection: Upgrade", "Upgrade: WebSocket"],
            self.ALLOWED,
            peer_ip="172.18.0.10",
        )
        self.assertTrue(ok)
        self.assertTrue(is_ws)


class ResolveCdpBindTests(unittest.TestCase):
    def test_prefers_explicit_cdp_bind(self) -> None:
        self.assertEqual(control.resolve_cdp_bind(cdp_bind="10.0.0.5"), "10.0.0.5")

    def test_prefers_interface_without_default_route(self) -> None:
        route_table = (
            "Iface\tDestination\tGateway\n"
            "eth1\t00000000\t010013AC\n"
            "eth0\t000012AC\t00000000\n"
            "eth1\t000013AC\t00000000\n"
        )
        ips = {"eth0": "172.18.0.2", "eth1": "172.19.0.2"}
        self.assertEqual(
            control.resolve_cdp_bind(cdp_bind="", route_table=route_table, iface_ip_fn=ips.get),
            "172.18.0.2",
        )

    def test_falls_back_when_no_non_loopback_interface(self) -> None:
        self.assertEqual(
            control.resolve_cdp_bind(cdp_bind="", route_table="", iface_ip_fn=lambda _: None),
            "0.0.0.0",
        )


class CdpForwarderSocketTests(unittest.TestCase):
    def _start_fake_cdp_server(self):
        captured: list[dict[str, str]] = []

        class FakeCdpHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args: object) -> None:
                return

            def do_GET(self) -> None:
                captured.append({"path": self.path, "host": self.headers.get("Host", "")})
                port = self.server.server_port
                body = json.dumps({
                    "Browser": "Chrome/Test",
                    "webSocketDebuggerUrl": f"ws://127.0.0.1:{port}/devtools/browser/abc",
                }).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), FakeCdpHandler)
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        return srv, captured

    @staticmethod
    def _free_port() -> int:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.bind(("127.0.0.1", 0))
            return s.getsockname()[1]

    @staticmethod
    def _raw_http(port: int, request_text: str) -> str:
        with socket.create_connection(("127.0.0.1", port), timeout=3.0) as sock:
            sock.sendall(request_text.encode("latin-1"))
            chunks = []
            while True:
                data = sock.recv(4096)
                if not data:
                    break
                chunks.append(data)
        return b"".join(chunks).decode("latin-1")

    def test_loopback_peer_rejected_with_403(self) -> None:
        upstream, captured = self._start_fake_cdp_server()
        fwd_port = self._free_port()
        fwd = control.CdpForwarder(
            fwd_port,
            upstream.server_port,
            bind_host="127.0.0.1",
            allowed_hosts=["browser:9222"],
            reject_loopback=True,
        )
        fwd.start()
        try:
            resp = self._raw_http(fwd_port, "GET /json/version HTTP/1.1\r\nHost: browser:9222\r\n\r\n")
            self.assertTrue(resp.startswith("HTTP/1.1 403 Forbidden"))
            self.assertEqual(captured, [])
        finally:
            fwd.stop()
            upstream.shutdown()
            upstream.server_close()

    def test_forwarder_enforces_host_and_origin_and_rewrites_ws_url(self) -> None:
        upstream, captured = self._start_fake_cdp_server()
        fwd_port = self._free_port()
        fwd = control.CdpForwarder(
            fwd_port,
            upstream.server_port,
            bind_host="127.0.0.1",
            allowed_hosts=["browser:9222", "inbox-browser:9222"],
            reject_loopback=False,
        )
        fwd.start()
        try:
            bad_host = self._raw_http(fwd_port, "GET /json/version HTTP/1.1\r\nHost: localhost:9222\r\n\r\n")
            self.assertTrue(bad_host.startswith("HTTP/1.1 403 Forbidden"))

            bad_origin = self._raw_http(
                fwd_port,
                "GET /json/version HTTP/1.1\r\nHost: browser:9222\r\nOrigin: https://evil.example\r\n\r\n",
            )
            self.assertTrue(bad_origin.startswith("HTTP/1.1 403 Forbidden"))
            self.assertEqual(captured, [])

            ok_resp = self._raw_http(fwd_port, "GET /json/version HTTP/1.1\r\nHost: browser:9222\r\n\r\n")
            self.assertTrue(ok_resp.startswith("HTTP/1.1 200 OK"))
            body = json.loads(ok_resp.split("\r\n\r\n", 1)[1])
            self.assertEqual(body["webSocketDebuggerUrl"], "ws://browser:9222/devtools/browser/abc")
            self.assertEqual(captured, [{"path": "/json/version", "host": f"127.0.0.1:{upstream.server_port}"}])
        finally:
            fwd.stop()
            upstream.shutdown()
            upstream.server_close()


class BrowserManagerFlagsTests(unittest.TestCase):
    def test_service_mode_omits_remote_allow_origins_and_respects_sandbox_default(self) -> None:
        mgr = control.BrowserManager()
        fake_proc = mock.MagicMock()
        fake_proc.pid = 4242
        fake_proc.poll.return_value = None

        with (
            tempfile.TemporaryDirectory() as tmpdir,
            mock.patch.object(control, "PROFILE_DIR", tmpdir),
            mock.patch.object(control, "CHROME_NO_SANDBOX", False),
            mock.patch.object(control.subprocess, "Popen", return_value=fake_proc) as popen_mock,
            mock.patch.object(mgr, "_wait_cdp_ready", return_value=True),
            mock.patch.object(mgr._forwarder, "start") as fwd_start,
            mock.patch.object(mgr._forwarder, "stop"),
        ):
            status = mgr.start("service")
            cmd = popen_mock.call_args[0][0]
            self.assertNotIn("--remote-allow-origins=*", cmd)
            self.assertNotIn("--no-sandbox", cmd)
            self.assertIn("--remote-debugging-address=127.0.0.1", cmd)
            self.assertTrue(status["sandbox"])
            fwd_start.assert_called_once()


if __name__ == "__main__":
    unittest.main()
