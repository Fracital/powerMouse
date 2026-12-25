#!/usr/bin/env python3
"""Loopback integration tests for native stomp-cli."""
import http.server
import json
import subprocess
import threading

CLI = "./stomp-cli"


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def do_HEAD(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/plain")
        self.send_header("Content-Length", "5")
        self.end_headers()

    def do_GET(self):
        if self.path == "/ws":
            self.send_response(101, "Switching Protocols")
            self.send_header("Upgrade", "websocket")
            self.send_header("Connection", "Upgrade")
            self.send_header("Sec-WebSocket-Accept", "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=")
            self.send_header("Server", "stomp-test")
            self.end_headers()
            return
        body = b"hello"
        self.send_response(200)
        self.send_header("Content-Type", "text/plain")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def run_json(args):
    r = subprocess.run([CLI] + args, capture_output=True, text=True, timeout=15)
    assert r.returncode == 0, (args, r.returncode, r.stdout, r.stderr)
    return json.loads(r.stdout)


def main():
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = srv.server_address[1]
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    base = f"http://127.0.0.1:{port}"
    passed = 0
    try:
        v = run_json(["version", "--json"])
        assert v["runtime"] == "c11" and v["version"], v
        passed += 1

        c = run_json(["check", "--json"])
        assert c["ok"] is True, c
        passed += 1

        f = run_json(["fetch", base + "/", "--json"])
        assert f["ok"] is True and f["status"] == 200 and f["bytes"] == 5, f
        for k in ("dns_ms", "connect_ms", "tls_ms", "ttfb_ms", "total_ms"):
            assert k in f, f
        passed += 1

        fh = run_json(["fetch", base + "/", "--head", "--json"])
        assert fh["ok"] is True and fh["status"] == 200 and fh["method"] == "HEAD" and fh["bytes"] == 0, fh
        passed += 1

        p = run_json(["rw-probe", base + "/ws", "--json"])
        assert p["ok"] is True and p["status"] == 101 and p["ws_upgraded"] is True, p
        assert p["headers"]["upgrade"] == "websocket", p
        assert p["headers"]["connection"] == "Upgrade", p
        passed += 1

        b = run_json(["bench", base + "/", "-n", "20", "-c", "4", "--json"])
        assert b["requests"] == 20 and b["concurrency"] == 4 and b["ok"] == 20 and b["err"] == 0, b
        for k in ("min", "p50", "p95", "p99", "max"):
            assert k in b["latency_ms"], b
        passed += 1
    finally:
        srv.shutdown()

    print(f"stomp-cli loopback tests: {passed}/{passed} passed")


if __name__ == "__main__":
    main()
