"""Unit tests for TikZ disk cache activation, transient retries, error classification, and refresh bypass."""
import base64
import functools
from http.server import ThreadingHTTPServer
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import server
from app.services import tikz_compiler


SAMPLE_SVG = b'<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"><rect width="80" height="40" fill="blue"/></svg>'
SAMPLE_SVG_B64 = base64.b64encode(SAMPLE_SVG).decode('ascii')
SAMPLE_SVG_2 = b'<svg xmlns="http://www.w3.org/2000/svg" width="90" height="50"><circle cx="45" cy="25" r="20" fill="green"/></svg>'
SAMPLE_SVG_2_B64 = base64.b64encode(SAMPLE_SVG_2).decode('ascii')


class QuietReader(server.PDFReaderHandler):
    def log_message(self, *_):
        pass


class TikzReliabilityTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='reader-tikz-test-')
        self.cache_dir = Path(self.temp.name) / 'tikz_cache'
        self.orig_cache_dir = tikz_compiler._TIKZ_DISK_CACHE_DIR
        self.orig_retry_delay = tikz_compiler._TIKZ_TRANSIENT_RETRY_DELAY
        tikz_compiler._TIKZ_DISK_CACHE_DIR = self.cache_dir
        tikz_compiler._TIKZ_TRANSIENT_RETRY_DELAY = 0.01
        with tikz_compiler._TIKZ_CACHE_LOCK:
            tikz_compiler._TIKZ_CACHE.clear()
            tikz_compiler._TIKZ_INFLIGHT.clear()

    def tearDown(self):
        tikz_compiler._TIKZ_DISK_CACHE_DIR = self.orig_cache_dir
        tikz_compiler._TIKZ_TRANSIENT_RETRY_DELAY = self.orig_retry_delay
        with tikz_compiler._TIKZ_CACHE_LOCK:
            tikz_compiler._TIKZ_CACHE.clear()
            tikz_compiler._TIKZ_INFLIGHT.clear()
        self.temp.cleanup()

    def test_handler_activates_disk_cache_across_restarts_and_supports_force_refresh(self):
        calls = []

        def fake_compile(tex):
            calls.append(tex)
            return (SAMPLE_SVG_B64 if len(calls) == 1 else SAMPLE_SVG_2_B64), ''

        handler = object.__new__(QuietReader)
        tex = r'\begin{tikzpicture}\draw (a ) -- (b .north);\end{tikzpicture}'

        with patch.object(tikz_compiler, 'render_latex_to_svg', side_effect=fake_compile):
            # 1. Cold compile writes disk cache
            svg1, err1 = handler.render_tikz_cached(tex)
            self.assertEqual((svg1, err1), (SAMPLE_SVG_B64, ''))
            self.assertEqual(len(calls), 1)
            self.assertEqual(len(list(self.cache_dir.glob('*.b64'))), 1)

            # 2. Simulate server restart by clearing RAM cache: disk cache must hit with 0 compiles
            with tikz_compiler._TIKZ_CACHE_LOCK:
                tikz_compiler._TIKZ_CACHE.clear()
            svg2, err2 = handler.render_tikz_cached(tex)
            self.assertEqual((svg2, err2), (SAMPLE_SVG_B64, ''))
            self.assertEqual(len(calls), 1, 'Expected disk cache hit without recompiling')

            # 3. Corrupt disk cache file is auto-purged and cleanly recompiled
            with tikz_compiler._TIKZ_CACHE_LOCK:
                tikz_compiler._TIKZ_CACHE.clear()
            for f in self.cache_dir.glob('*.b64'):
                f.write_text('not-valid-base64!!!', encoding='ascii')
            svg3, err3 = handler.render_tikz_cached(tex)
            self.assertEqual((svg3, err3), (SAMPLE_SVG_2_B64, ''))
            self.assertEqual(len(calls), 2)

            # 4. Explicit force_refresh bypasses both RAM and disk cache
            svg4, err4 = handler.render_tikz_cached(tex, force_refresh=True)
            self.assertEqual((svg4, err4), (SAMPLE_SVG_2_B64, ''))
            self.assertEqual(len(calls), 3)

    def test_render_latex_to_svg_retries_transient_dvisvgm_and_xelatex_glitches(self):
        # 1. dvisvgm fails once (e.g., transient file lock), succeeds on retry without re-running xelatex
        tool_calls = []

        def fake_run_dvisvgm_flaky(cmd, cwd, timeout):
            tool_calls.append(cmd[0])
            if cmd[0] == 'xelatex':
                Path(cwd, 'temp.pdf').write_bytes(b'%PDF-1.5\n')
                Path(cwd, 'temp.log').write_text('Output written on temp.pdf (1 page).\n', encoding='utf-8')
                return 0, ''
            # dvisvgm fails first time, succeeds second time
            if tool_calls.count('dvisvgm') == 1:
                return 1, 'Ghostscript busy'
            Path(cwd, 'temp.svg').write_bytes(SAMPLE_SVG)
            return 0, ''

        with patch.object(tikz_compiler, '_run_tool', side_effect=fake_run_dvisvgm_flaky):
            svg, err = tikz_compiler.render_latex_to_svg(r'\begin{tikzpicture}\draw (0,0)--(1,1);\end{tikzpicture}')
        self.assertEqual(err, '')
        self.assertEqual(svg, SAMPLE_SVG_B64)
        self.assertEqual(tool_calls, ['xelatex', 'dvisvgm', 'dvisvgm'])

        # 2. xelatex non-zero with NO TeX syntax error retries once and succeeds
        tool_calls.clear()

        def fake_run_xelatex_flaky(cmd, cwd, timeout):
            tool_calls.append(cmd[0])
            if cmd[0] == 'xelatex':
                if tool_calls.count('xelatex') == 1:
                    Path(cwd, 'temp.log').write_text('', encoding='utf-8')
                    return 1, 'transient font cache error'
                Path(cwd, 'temp.pdf').write_bytes(b'%PDF-1.5\n')
                return 0, ''
            Path(cwd, 'temp.svg').write_bytes(SAMPLE_SVG)
            return 0, ''

        with patch.object(tikz_compiler, '_run_tool', side_effect=fake_run_xelatex_flaky):
            svg, err = tikz_compiler.render_latex_to_svg(r'\begin{tikzpicture}\draw (0,0)--(1,1);\end{tikzpicture}')
        self.assertEqual(err, '')
        self.assertEqual(svg, SAMPLE_SVG_B64)
        self.assertEqual(tool_calls, ['xelatex', 'xelatex', 'dvisvgm'])

    def test_syntax_error_is_not_retried_and_http_headers_classify_retryability(self):
        tool_calls = []

        def fake_syntax_error(cmd, cwd, timeout):
            tool_calls.append(cmd[0])
            Path(cwd, 'temp.log').write_text('! Undefined control sequence.\nl.5 \\badcmd\n', encoding='utf-8')
            return 1, ''

        with patch.object(tikz_compiler, '_run_tool', side_effect=fake_syntax_error):
            svg, err = tikz_compiler.render_latex_to_svg(r'\badcmd')
        self.assertIsNone(svg)
        self.assertIn('Undefined control sequence', err)
        self.assertEqual(len(tool_calls), 1, 'Syntax error must not waste retries')
        self.assertFalse(tikz_compiler.is_retryable_error(err))

        def fake_timeout(cmd, cwd, timeout):
            raise subprocess.TimeoutExpired(cmd=cmd, timeout=timeout)

        with patch.object(tikz_compiler, '_run_tool', side_effect=fake_timeout):
            svg_t, err_t = tikz_compiler.render_latex_to_svg(r'\begin{tikzpicture}\end{tikzpicture}')
        self.assertIsNone(svg_t)
        self.assertTrue(tikz_compiler.is_retryable_error(err_t))

        # Verify HTTP /api/render-tikz headers for retryable vs syntax errors & X-Tikz-Refresh
        httpd = ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(QuietReader, directory=str(ROOT)))
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        url = f'http://127.0.0.1:{httpd.server_port}/api/render-tikz'
        try:
            with patch.object(tikz_compiler, 'render_latex_to_svg', return_value=(None, '编译超时（图形过于复杂，或引擎被占用）')):
                req = urllib.request.Request(url, data=b'tex-timeout', method='POST')
                with self.assertRaises(urllib.error.HTTPError) as ctx:
                    opener.open(req, timeout=10)
                self.assertEqual(ctx.exception.code, 500)
                self.assertEqual(ctx.exception.headers.get('X-Tikz-Retryable'), '1')

            with patch.object(tikz_compiler, 'render_latex_to_svg', return_value=(None, '! Package tikz Error: syntax')):
                req = urllib.request.Request(url, data=b'tex-syntax', method='POST')
                with self.assertRaises(urllib.error.HTTPError) as ctx:
                    opener.open(req, timeout=10)
                self.assertEqual(ctx.exception.code, 500)
                self.assertEqual(ctx.exception.headers.get('X-Tikz-Retryable'), '0')

            seen_count = []

            def counting_compile(tex):
                seen_count.append(tex)
                return (SAMPLE_SVG_B64 if len(seen_count) == 1 else SAMPLE_SVG_2_B64), ''

            with patch.object(tikz_compiler, 'render_latex_to_svg', side_effect=counting_compile):
                with opener.open(urllib.request.Request(url, data=b'tex-refresh', method='POST'), timeout=10) as r1:
                    self.assertEqual(r1.read().decode('ascii'), SAMPLE_SVG_B64)
                with opener.open(urllib.request.Request(url, data=b'tex-refresh', method='POST'), timeout=10) as r2:
                    self.assertEqual(r2.read().decode('ascii'), SAMPLE_SVG_B64)
                self.assertEqual(len(seen_count), 1)
                req_refresh = urllib.request.Request(
                    url, data=b'tex-refresh', headers={'X-Tikz-Refresh': '1'}, method='POST'
                )
                with opener.open(req_refresh, timeout=10) as r3:
                    self.assertEqual(r3.read().decode('ascii'), SAMPLE_SVG_2_B64)
                self.assertEqual(len(seen_count), 2)
        finally:
            httpd.shutdown()
            httpd.server_close()
            thread.join()


if __name__ == '__main__':
    unittest.main()
