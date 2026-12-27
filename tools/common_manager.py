"""Shared loopback HTTP infrastructure and atomic file helpers for standalone manager tools."""
import argparse
import contextlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import mimetypes
import os
from pathlib import Path
import secrets
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request
import webbrowser


@contextlib.contextmanager
def file_lock(lock_path, timeout=5.0):
    """Cross-process advisory file lock so separate managers never clobber static/config.js."""
    lp = Path(lock_path)
    lp.parent.mkdir(parents=True, exist_ok=True)
    fh = open(lp, 'a+b')
    locked = False
    deadline = time.monotonic() + timeout
    try:
        if os.name == 'nt':
            import msvcrt
            while True:
                try:
                    fh.seek(0)
                    msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
                    locked = True
                    break
                except OSError:
                    if time.monotonic() >= deadline:
                        break
                    time.sleep(0.03)
        else:
            import fcntl
            while True:
                try:
                    fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                    locked = True
                    break
                except OSError:
                    if time.monotonic() >= deadline:
                        break
                    time.sleep(0.03)
        if not locked:
            raise TimeoutError(f'获取文件锁超时: {lp}')
        yield
    finally:
        if locked:
            try:
                if os.name == 'nt':
                    import msvcrt
                    fh.seek(0)
                    msvcrt.locking(fh.fileno(), msvcrt.LK_UNLCK, 1)
                else:
                    import fcntl
                    fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
            except OSError:
                pass
        fh.close()


def atomic_write_text(path, text, *, prefix='.tmp-', suffix='.tmp', newline='\n'):
    """Write UTF-8 text atomically with flush + fsync + os.replace."""
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, temp_name = tempfile.mkstemp(prefix=prefix, suffix=suffix, dir=str(target.parent))
    try:
        with os.fdopen(fd, 'w', encoding='utf-8', newline=newline) as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        for delay in (0.04, 0.1, 0.2, 0.4, 0.0):
            try:
                os.replace(temp_name, target)
                temp_name = None
                break
            except OSError as exc:
                if delay > 0 and getattr(exc, 'winerror', None) in (5, 32):
                    time.sleep(delay)
                    continue
                raise
    finally:
        if temp_name and os.path.exists(temp_name):
            try:
                os.unlink(temp_name)
            except OSError:
                pass


def atomic_write_json(path, obj, *, indent=2, ensure_ascii=False, allow_nan=False,
                      trailing_newline=True, prefix='.tmp-'):
    """Serialize JSON and write it atomically with LF line endings and fsync."""
    raw = json.dumps(obj, ensure_ascii=ensure_ascii, indent=indent, allow_nan=allow_nan)
    if trailing_newline:
        raw += '\n'
    atomic_write_text(path, raw, prefix=prefix, newline='\n')


def read_json_utf8(path):
    """Read a JSON file tolerating an optional UTF-8 BOM."""
    return json.loads(Path(path).read_text(encoding='utf-8-sig'))


class LoopbackManagerServer(ThreadingHTTPServer):
    """Loopback-only threaded HTTP server with per-process bearer token."""
    daemon_threads = True
    allow_reuse_address = (os.name != 'nt')
    handler_class = None

    def __init__(self, address=('127.0.0.1', 0), handler_class=None):
        self.token = secrets.token_urlsafe(32)
        super().__init__(address, handler_class or self.handler_class)

    @property
    def origin(self):
        return f'http://127.0.0.1:{self.server_port}'

    @property
    def url(self):
        return f'{self.origin}/#token={self.token}'


class BaseManagerHandler(BaseHTTPRequestHandler):
    """Common security headers, host/origin/token checks, JSON parsing, and static file serving."""
    csp_policy = (
        "default-src 'self'; style-src 'self' 'unsafe-inline'; "
        "img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'"
    )
    token_error_message = '请通过管理工具的启动文件打开本页面。'
    request_timeout = 30.0

    def setup(self):
        try:
            self.request.settimeout(self.request_timeout)
        except OSError:
            pass
        super().setup()

    def log_message(self, *_):
        pass

    def send_data(self, status, data, mime='application/json; charset=utf-8', close_conn=False):
        raw = data if isinstance(data, bytes) else json.dumps(data, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', mime)
        self.send_header('Content-Length', str(len(raw)))
        if close_conn:
            self.send_header('Connection', 'close')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.send_header('Content-Security-Policy', self.csp_policy)
        self.end_headers()
        self.wfile.write(raw)
        try:
            self.wfile.flush()
        except OSError:
            pass

    def _drain_bounded(self, size, limit=65536):
        remaining = min(max(size, 0), limit)
        try:
            while remaining > 0:
                chunk = self.rfile.read(min(16384, remaining))
                if not chunk:
                    break
                remaining -= len(chunk)
        except OSError:
            pass
        if size > limit:
            self.close_connection = True

    def authorized(self, api=True):
        if self.headers.get('Host', '') != f'127.0.0.1:{self.server.server_port}':
            self.send_data(403, {'error': '仅允许本机同源访问。'})
            return False
        origin = self.headers.get('Origin')
        if (origin is not None and origin != self.server.origin) or self.headers.get('Sec-Fetch-Site') == 'cross-site':
            self.send_data(403, {'error': '不允许跨站请求。'})
            return False
        if api and not secrets.compare_digest(self.headers.get('X-Manager-Token', ''), self.server.token):
            self.send_data(403, {'error': self.token_error_message})
            return False
        return True

    def read_json_body(self, max_body, *, size_error=None):
        """Authorize an API POST request and parse a bounded JSON object body.

        Returns (route_path, body_dict) on success, or (None, None) if an error response was sent.
        """
        try:
            size = int(self.headers.get('Content-Length', '0'))
        except (ValueError, TypeError):
            size = 0
        if not self.authorized(api=True):
            if size > 0:
                self._drain_bounded(size)
            return None, None
        if not 0 < size <= max_body or self.headers.get_content_type() != 'application/json':
            if size > 0:
                self._drain_bounded(size)
            self.send_data(
                400,
                {'error': size_error or f'请求必须是有效的 JSON，且小于 {max_body // 1024} KB。'},
                close_conn=(size > max_body),
            )
            return None, None
        raw_body = self.rfile.read(size)
        try:
            body = json.loads(raw_body)
            if not isinstance(body, dict):
                raise ValueError('无效的请求。')
        except (ValueError, RecursionError):
            self.send_data(400, {'error': '请求格式不正确，请重新加载后重试。'})
            return None, None
        return urllib.parse.urlsplit(self.path).path, body

    def schedule_shutdown(self, delay=0.25):
        self.send_data(200, {'ok': True}, close_conn=True)

        def _shutdown_delayed(srv):
            time.sleep(delay)
            srv.shutdown()

        threading.Thread(target=_shutdown_delayed, args=(self.server,), daemon=True).start()

    def serve_static_file(self, file_path, root_dir=None, *, outside_status=403):
        target = Path(file_path).resolve()
        if root_dir is not None:
            root = Path(root_dir).resolve()
            if not target.is_relative_to(root):
                msg = '禁止访问该目录。' if outside_status == 403 else '文件不存在。'
                self.send_data(outside_status, {'error': msg})
                return
        if not target.is_file():
            self.send_data(404, {'error': '文件不存在。'})
            return
        suffix = target.suffix.lower()
        explicit_mimes = {
            '.html': 'text/html',
            '.css': 'text/css',
            '.js': 'text/javascript',
            '.mjs': 'text/javascript',
            '.woff': 'font/woff',
            '.woff2': 'font/woff2',
            '.ttf': 'font/ttf',
        }
        mime = explicit_mimes.get(suffix) or mimetypes.guess_type(str(target))[0] or 'application/octet-stream'
        if mime.startswith('text/'):
            mime += '; charset=utf-8'
        try:
            self.send_data(200, target.read_bytes(), mime=mime)
        except OSError:
            self.send_data(500, {'error': '读取静态文件失败。'})


def probe_existing_session(session_path, expected_app, expected_config_path, *, open_browser=True, timeout=1.2):
    """If an existing manager instance matches both app and config_path, reuse it."""
    path = Path(session_path)
    if not path.is_file():
        return False
    try:
        session = read_json_utf8(path)
        port = int(session['port'])
        token = str(session['token'])
        origin = f'http://127.0.0.1:{port}'
        req = urllib.request.Request(origin + '/api/health', headers={'X-Manager-Token': token})
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(req, timeout=timeout) as resp:
            health = json.loads(resp.read().decode('utf-8'))
        if health.get('app') == expected_app and health.get('config_path') == str(expected_config_path):
            if open_browser:
                webbrowser.open(f'{origin}/#token={token}')
            return True
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return False


def run_manager_cli(server_cls, *, description, session_path, expected_app, expected_config_path):
    """Standard CLI entry point for standalone loopback managers."""
    parser = argparse.ArgumentParser(description=description)
    parser.add_argument('--no-browser', action='store_true')
    args = parser.parse_args()

    session_file = Path(session_path)
    if probe_existing_session(
        session_file,
        expected_app,
        expected_config_path,
        open_browser=not args.no_browser,
    ):
        return

    with server_cls() as server:
        atomic_write_json(
            session_file,
            {'port': server.server_port, 'token': server.token},
            indent=None,
            trailing_newline=False,
            prefix='.session-',
        )
        if not args.no_browser:
            webbrowser.open(server.url)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            try:
                if read_json_utf8(session_file).get('token') == server.token:
                    session_file.unlink()
            except (OSError, ValueError, TypeError):
                pass


def show_launch_error(title, exc, hint=''):
    """Show an actionable startup failure dialog under pythonw, falling back to stderr."""
    message = (hint + '\n' + str(exc)) if hint else str(exc)
    try:
        from tkinter import Tk, messagebox
        root = Tk()
        root.withdraw()
        messagebox.showerror(title, message)
        root.destroy()
    except Exception:
        print(f'{title}: {message}', file=sys.stderr)
