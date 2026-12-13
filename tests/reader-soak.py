"""Run a multi-window soak test with isolated PDFs and a loopback Range server."""
import collections
import functools
import io
import json
import os
import subprocess
import sys
import tempfile
import threading
from http.server import ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import server
from app.services import pdf_meta_service as meta


class Handler(server.PDFReaderHandler):
    def log_message(self, *args):
        pass

    def log_request(self, *args):
        pass

    def do_POST(self):
        raw = self.rfile.read(int(self.headers.get('Content-Length', 0)))
        if urlsplit(self.path).path not in ('/api/pdf-meta', '/api/save-pdf-meta'):
            return self._json_response(200, {})
        if Path(json.loads(raw)['path']).resolve().parent != self.server.folder:
            return self.send_error(400)
        original = self.rfile
        self.rfile = io.BytesIO(raw)
        try:
            super().do_POST()
        finally:
            self.rfile = original

    def allowed(self):
        target = urlsplit(self.path)
        if target.path in ('/api/pdf-meta', '/api/read-file'):
            path = parse_qs(target.query).get('path', [''])[0]
            if Path(path).resolve().parent != self.server.folder:
                self.send_error(400)
                return False
            if target.path == '/api/read-file':
                self.server.stats['ranges' if self.headers.get('Range') else self.command] += 1
        elif target.path.startswith('/api/'):
            self._json_response(200, {})
            return False
        return True

    def do_HEAD(self):
        if self.allowed():
            super().do_HEAD()

    def do_GET(self):
        if self.allowed():
            super().do_GET()


def main():
    rounds = max(1, int(os.environ.get('READER_SOAK_ROUNDS', 32)))
    with tempfile.TemporaryDirectory(prefix='reader-soak-') as folder, ThreadingHTTPServer(
        ('127.0.0.1', 0), functools.partial(Handler, directory=str(ROOT))
    ) as httpd:
        httpd.folder = Path(folder).resolve()
        httpd.stats = collections.Counter()
        meta._FP_CACHE_PATH = httpd.folder / 'fp.json'
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        try:
            origin = f'http://127.0.0.1:{httpd.server_port}'
            subprocess.run([os.environ.get('READER_TEST_NODE', 'node'), 'tests/reader-soak.cjs',
                            folder, origin, str(rounds)], cwd=ROOT, timeout=120 + rounds * 10, check=True)
        finally:
            httpd.shutdown()
            thread.join()
            print('stats', httpd.stats, 'backend cache size', len(meta._META_MEM_CACHE))
        assert sum(meta._META_WEIGHTS.values()) <= meta._META_CACHE_MAX_BYTES
        assert httpd.stats['ranges'] > 0


if __name__ == '__main__':
    main()
