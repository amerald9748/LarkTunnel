# -*- coding: utf-8 -*-
"""desktop._healthy must recognise a running LarkTunnel server, otherwise the
desktop app never attaches to the always-on service (2.2.0 bug)."""
import os
import sys
import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import desktop  # noqa: E402


def serve(body):
    class H(BaseHTTPRequestHandler):
        def do_GET(self):
            b = body.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Length", str(len(b)))
            self.end_headers()
            self.wfile.write(b)

        def log_message(self, *a):
            pass
    srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


class TestHealthy(unittest.TestCase):
    def check(self, body):
        srv = serve(body)
        try:
            return desktop._healthy(srv.server_address[1])
        finally:
            srv.shutdown()

    def test_real_server_reply_is_healthy(self):
        self.assertTrue(self.check(json.dumps({"ok": True, "version": "2.2.1", "env": "prod"})))
        self.assertTrue(self.check('{"ok":true}'))

    def test_not_ok_or_garbage(self):
        self.assertFalse(self.check(json.dumps({"ok": False})))
        self.assertFalse(self.check("<html>nope</html>"))

    def test_nothing_listening(self):
        srv = serve("{}")
        port = srv.server_address[1]
        srv.shutdown()
        srv.server_close()
        self.assertFalse(desktop._healthy(port, timeout=0.3))


if __name__ == "__main__":
    unittest.main()
