"""Targeted P0/P1 security, data-integrity, and performance regression tests."""
import functools
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch
import urllib.error
import urllib.parse
import urllib.request
import zlib

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import server  # noqa: E402
from app.services import cloud_sync, pdf_meta_service, tikz_compiler  # noqa: E402
from tools.api_manager import settings as api_settings  # noqa: E402
from tools.snippet_manager import storage as snippet_storage  # noqa: E402
from airtex import web as airtex_web  # noqa: E402


class QuietReader(server.PDFReaderHandler):
    def log_message(self, *_):
        pass


class P0P1SecurityAndIntegrityTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='reader-p0p1-')
        self.root = Path(self.temp.name)
        self.httpd = ThreadingHTTPServer(
            ('127.0.0.1', 0),
            functools.partial(QuietReader, directory=str(ROOT)),
        )
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        self.origin = f'http://127.0.0.1:{self.httpd.server_port}'
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join()
        self.temp.cleanup()

    def _req(self, path, data=None, headers=None, method=None):
        req = urllib.request.Request(self.origin + path, data=data, headers=headers or {}, method=method)
        try:
            resp = self.opener.open(req, timeout=10)
        except urllib.error.HTTPError as err:
            resp = err
        with resp:
            return resp.status, resp.read()

    def test_get_shutdown_rejected_and_same_site_blocked(self):
        # GET /api/shutdown must no longer trigger server shutdown (404/405/403).
        status, _ = self._req('/api/shutdown', method='GET')
        self.assertIn(status, (403, 404, 405))

        # Sec-Fetch-Site: same-site (cross-port local web app) must be rejected with 403.
        status, _ = self._req('/api/ai-config', headers={'Sec-Fetch-Site': 'same-site'}, method='GET')
        self.assertEqual(status, 403)

    def test_unc_paths_rejected_and_oversized_or_negative_body_rejected(self):
        unc = urllib.parse.quote(r'\\127.0.0.1\share\secret.pdf', safe='')
        self.assertEqual(self._req('/api/read-file?path=' + unc)[0], 403)
        self.assertEqual(self._req('/api/pdf-meta?path=' + unc)[0], 403)
        self.assertEqual(
            self._req('/api/open-folder', data=json.dumps({'path': r'\\127.0.0.1\share'}).encode(),
                      headers={'Content-Type': 'application/json'})[0],
            403,
        )
        # Oversized TikZ body (> 256 KB) must return 413 cleanly.
        big = b'A' * (300 * 1024)
        self.assertEqual(self._req('/api/render-tikz', data=big)[0], 413)

    def test_tikz_sandbox_blocks_file_io_and_bounds_anchor_recursion(self):
        for payload in (
            r'\input{/etc/passwd}',
            r'\openin1=.api-manager/settings.json \read1 to \line',
            r'\immediate\write18{calc}',
            r'\includegraphics{secret.png}',
            r'\catcode`\@=11',
        ):
            svg, err = tikz_compiler.render_latex_to_svg(payload)
            self.assertIsNone(svg, payload)
            self.assertIn('不允许', err)

        # Safe comments mentioning \input must NOT be falsely blocked by validator.
        self.assertEqual(tikz_compiler._validate_tikz_source('% comment about \\input\n\\draw (0,0)--(1,1);'), '')

        # Deeply nested braces must never raise RecursionError.
        deep = ('{\\draw ' * 150) + '(a )' + ('}' * 150)
        normalized = tikz_compiler.normalize_tikz_anchors(deep)
        self.assertIsInstance(normalized, str)

    def test_snippet_manager_blocks_function_import_and_regex_newline_breakout(self):
        with self.assertRaises(snippet_storage.StorageError):
            snippet_storage.import_snippets(
                [{'trigger': 'pwn', 'replacement': '() => alert(1)', 'is_function': True, 'options': 'mA'}],
                mode='merge',
            )
        js = snippet_storage.format_snippet_to_js({
            'trigger': 'foo\nalert(1)//',
            'is_regex': True,
            'replacement': 'bar',
            'options': 'rmA',
        })
        self.assertNotIn('\n', js)
        self.assertIn('trigger: "foo\\nalert(1)//"', js)

    def test_cloud_sync_validates_api_base_dir_key_and_redacts_token(self):
        with self.assertRaises(ValueError):
            cloud_sync._validate_cloud_api_base('http://evil.example.com/api')
        self.assertEqual(cloud_sync._validate_cloud_api_base('https://api.github.com'), 'https://api.github.com')
        self.assertEqual(cloud_sync._validate_cloud_api_base('http://127.0.0.1:9999'), 'http://127.0.0.1:9999')

        cfg = {'dir': 'annotations', 'token': 'ghp_super_secret_token_987654'}
        self.assertTrue(cloud_sync._is_valid_cloud_key(cfg, 'annotations/book.json'))
        self.assertFalse(cloud_sync._is_valid_cloud_key(cfg, 'package.json'))
        self.assertFalse(cloud_sync._is_valid_cloud_key(cfg, 'annotations/../secret.json'))
        self.assertNotIn('ghp_super_secret_token_987654', cloud_sync._cloud_redact('err: ghp_super_secret_token_987654', cfg))

        # api_settings.redact must strip whitespace keys and redact before slicing.
        redacted = api_settings.redact('prefix ' + 'k' * 20 + ' sk-secret-12345 suffix', {'api_key': ' sk-secret-12345 '})
        self.assertNotIn('sk-secret-12345', redacted)

    def test_pdf_meta_service_bounds_zlib_bomb_and_flags_indirect_reader_fields(self):
        # 70 MB of zeros compresses tiny, must be rejected by 64 MB cap rather than OOMing.
        bomb_raw = zlib.compress(b'\x00' * (70 * 1024 * 1024))
        obj_buf = b'1 0 obj\n<< /Filter /FlateDecode /Length ' + str(len(bomb_raw)).encode() + b' >>\nstream\n' + bomb_raw + b'\nendstream\nendobj'
        dict_end = obj_buf.find(b'>>') + 2
        dict_inner = obj_buf[obj_buf.find(b'<<') + 2:dict_end - 2]
        self.assertIsNone(pdf_meta_service._extract_stream_bytes(obj_buf, dict_end, dict_inner))

        # Minimal PDF whose /Info contains indirect /ReaderProAnnos 9 0 R must NOT report tailParsed=True with {}.
        target = self.root / 'indirect.pdf'
        part1 = b'%PDF-1.4\n'
        obj1_off = len(part1)
        obj1 = b'1 0 obj\n<< /Type /Catalog >>\nendobj\n'
        obj2_off = obj1_off + len(obj1)
        obj2 = b'2 0 obj\n<< /ReaderProAnnos 9 0 R >>\nendobj\n'
        xref_off = obj2_off + len(obj2)
        xref = (
            b'xref\n0 3\n'
            b'0000000000 65535 f \n'
            + f'{obj1_off:010d} 00000 n \n'.encode()
            + f'{obj2_off:010d} 00000 n \n'.encode()
            + b'trailer\n<< /Size 3 /Root 1 0 R /Info 2 0 R >>\n'
            + f'startxref\n{xref_off}\n%%EOF\n'.encode()
        )
        target.write_bytes(part1 + obj1 + obj2 + xref)
        meta = pdf_meta_service.read_pdf_tail_meta(str(target))
        self.assertTrue(meta['ok'])
        self.assertFalse(meta['tailParsed'])

    def test_airtex_security_hardening(self):
        self.assertNotIn('image/svg+xml', airtex_web._SAFE_IMG_CTYPES)
        # Empty token on 0.0.0.0 must fall back to 127.0.0.1 automatically.
        srv = airtex_web.AirtexServer({'host': '0.0.0.0', 'port': 0, 'token': ''})
        try:
            self.assertEqual(srv.httpd.server_address[0], '127.0.0.1')
        finally:
            srv.httpd.server_close()

        # Verify no wildcard CORS header and nosniff header is set.
        srv2 = airtex_web.AirtexServer({'host': '127.0.0.1', 'port': 0, 'token': 'tok-123456', 'require_page_token': True})
        srv2.start()
        try:
            with self.opener.open(f'http://127.0.0.1:{srv2.port}/?t=tok-123456', timeout=5) as resp:
                self.assertIsNone(resp.headers.get('Access-Control-Allow-Origin'))
                self.assertEqual(resp.headers.get('X-Content-Type-Options'), 'nosniff')
        finally:
            srv2.stop()


if __name__ == '__main__':
    unittest.main()
