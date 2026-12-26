import importlib.util
import pathlib
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer

HELPER_PATH = pathlib.Path(__file__).resolve().parent.parent / "helper" / "ibaixador_helper.py"
SPEC = importlib.util.spec_from_file_location("ibaixador_helper", HELPER_PATH)
helper = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
SPEC.loader.exec_module(helper)


class FirefoxHelperTests(unittest.TestCase):
    def test_normalize_cookie_browser(self):
        self.assertEqual(helper.normalize_cookie_browser("firefox"), "firefox")
        self.assertEqual(helper.normalize_cookie_browser("CHROME"), "chrome")
        self.assertEqual(
            helper.normalize_cookie_browser(None, "moz-extension://12345678-1234-1234-1234-123456789abc"),
            "firefox",
        )
        self.assertEqual(helper.normalize_cookie_browser("invalid-browser"), "chrome")
        self.assertEqual(helper.normalize_cookie_browser("firefox;rm -rf /"), "chrome")

    def test_build_base_ytdlp_flags_cookie_browser(self):
        fx_flags = helper.build_base_ytdlp_flags(use_cookies=True, cookie_browser="firefox")
        ch_flags = helper.build_base_ytdlp_flags(use_cookies=True, cookie_browser="chrome")
        self.assertIn("--cookies-from-browser", fx_flags)
        self.assertEqual(fx_flags[fx_flags.index("--cookies-from-browser") + 1], "firefox")
        self.assertIn("--cookies-from-browser", ch_flags)
        self.assertEqual(ch_flags[ch_flags.index("--cookies-from-browser") + 1], "chrome")

    def test_cors_and_origin_enforcement(self):
        orig_host = helper.HOST
        orig_port = helper.PORT
        server = ThreadingHTTPServer(("127.0.0.1", 0), helper.HelperHandler)
        port = server.server_address[1]
        helper.HOST = "127.0.0.1"
        helper.PORT = port
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            fx_origin = "moz-extension://12345678-1234-1234-1234-123456789abc"
            ch_origin = "chrome-extension://omnhhjpikolmkjkineepggcepfkcboba"

            req_fx = urllib.request.Request(
                f"http://127.0.0.1:{port}/health",
                headers={"Origin": fx_origin},
            )
            with urllib.request.urlopen(req_fx, timeout=5) as resp:
                self.assertEqual(resp.status, 200)
                self.assertEqual(resp.headers.get("Access-Control-Allow-Origin"), fx_origin)

            req_opts = urllib.request.Request(
                f"http://127.0.0.1:{port}/probe",
                method="OPTIONS",
                headers={"Origin": fx_origin},
            )
            with urllib.request.urlopen(req_opts, timeout=5) as resp:
                self.assertEqual(resp.status, 204)
                self.assertEqual(resp.headers.get("Access-Control-Allow-Origin"), fx_origin)

            req_ch = urllib.request.Request(
                f"http://127.0.0.1:{port}/health",
                headers={"Origin": ch_origin},
            )
            with urllib.request.urlopen(req_ch, timeout=5) as resp:
                self.assertEqual(resp.status, 200)
                self.assertEqual(resp.headers.get("Access-Control-Allow-Origin"), ch_origin)

            req_evil = urllib.request.Request(
                f"http://127.0.0.1:{port}/health",
                headers={"Origin": "https://evil.example"},
            )
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                urllib.request.urlopen(req_evil, timeout=5)
            self.assertEqual(ctx.exception.code, 403)
        finally:
            helper.HOST = orig_host
            helper.PORT = orig_port
            server.shutdown()
            server.server_close()
            thread.join(timeout=2)


if __name__ == "__main__":
    unittest.main()
