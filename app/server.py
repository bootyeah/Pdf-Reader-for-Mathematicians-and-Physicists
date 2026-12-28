"""Lightweight HTTP server core and routing hub for PDF Reader Pro."""
import http.server
import os
import sys
import re
import json
import time
import io
import html
import hashlib
import functools
import threading
import urllib.request
import urllib.error
import urllib.parse
from http.cookies import SimpleCookie, CookieError
from pathlib import Path

# Add project root to sys.path
_PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _PROJECT_ROOT not in sys.path:
    sys.path.insert(0, _PROJECT_ROOT)

import api_settings
from app import defaults as _defaults, routes
from app.services import cloud_sync, tikz_compiler, video_service, tunnel_service, formula_service, window_service, web_chat_window
from app.utils import console, browser_close

# Windows Per-Monitor V2 High DPI awareness
try:
    import ctypes
    try:
        ctypes.windll.user32.SetProcessDpiAwarenessContext(-4)
    except Exception:
        try:
            ctypes.windll.shcore.SetProcessDpiAwareness(2)
        except Exception:
            ctypes.windll.user32.SetProcessDPIAware()
except Exception:
    pass

for stream in (sys.stdout, sys.stderr):
    try:
        stream.reconfigure(encoding='utf-8', errors='replace')
    except Exception:
        pass

PORT = 8080
_DIALOG_LOCK = threading.Lock()
_SHUTDOWN_LOCK = threading.Lock()

DEEPSEEK_API_KEY = _defaults.DEEPSEEK_API_KEY
CHAT_API_KEY = _defaults.CHAT_API_KEY
DEEPSEEK_MODEL = _defaults.DEEPSEEK_MODEL
DEEPSEEK_FALLBACK_MODEL = _defaults.DEEPSEEK_FALLBACK_MODEL
DEEPSEEK_BASE_URL = _defaults.DEEPSEEK_BASE_URL
DEEPSEEK_VISION = dict(_defaults.DEEPSEEK_VISION)
DEEPSEEK_DISABLE_THINKING = _defaults.DEEPSEEK_DISABLE_THINKING
ENABLE_WEB_SEARCH = _defaults.ENABLE_WEB_SEARCH
PROXY = _defaults.PROXY

CLOUD_SYNC = cloud_sync.CLOUD_SYNC

# Expose only cloud sync helpers actively referenced by server & tests
_cloud_config = cloud_sync._cloud_config
_cloud_is_configured = cloud_sync._cloud_is_configured
_utf8_safe = cloud_sync._utf8_safe
_repair_surrogates = cloud_sync._repair_surrogates
_cloud_base_filename = cloud_sync._cloud_base_filename
_cloud_key = cloud_sync._cloud_key
_cloud_put_file = cloud_sync._cloud_put_file
_cloud_save = cloud_sync._cloud_save
_cloud_status = cloud_sync._cloud_status
_cloud_test = cloud_sync._cloud_test

ENTRY_PROMPT = _defaults.ENTRY_PROMPT
SENTENCE_PROMPT = _defaults.SENTENCE_PROMPT
CHAT_SYSTEM_PROMPT = _defaults.CHAT_SYSTEM_PROMPT

CHAT_MAX_MESSAGES = 60
CHAT_MAX_IMAGE_CHARS = 14 * 1024 * 1024
CHAT_MAX_IMAGES = 8

_JSON_OBJ_RE = re.compile(r'\{[\s\S]*\}')

# TikZ symbols re-export
_TIKZ_CACHE = tikz_compiler._TIKZ_CACHE
_TIKZ_CACHE_LOCK = tikz_compiler._TIKZ_CACHE_LOCK
_TIKZ_INFLIGHT = tikz_compiler._TIKZ_INFLIGHT
_TIKZ_CACHE_MAX = tikz_compiler._TIKZ_CACHE_MAX
_TIKZ_COMPILE_SLOTS = tikz_compiler._TIKZ_COMPILE_SLOTS
_tikz_error_detail = tikz_compiler._tikz_error_detail
render_latex_to_svg = tikz_compiler.render_latex_to_svg
render_tikz_cached = tikz_compiler.render_tikz_cached

hide_console_window = console.hide_console_window


def _api_config(feature):
    defaults = dict(api_settings.COMMON, base_url=DEEPSEEK_BASE_URL,
                    model=DEEPSEEK_MODEL, fallback_model=DEEPSEEK_FALLBACK_MODEL,
                    api_key=DEEPSEEK_API_KEY, proxy=PROXY, timeout=120,
                    temperature=None, thinking='disabled' if DEEPSEEK_DISABLE_THINKING else 'omit',
                    web_search=ENABLE_WEB_SEARCH, prompt=ENTRY_PROMPT)
    if feature == 'chat':
        defaults.update(api_key=CHAT_API_KEY or DEEPSEEK_API_KEY, temperature=None,
                        thinking='disabled', web_search=False,
                        prompt=api_settings.corrected_prompt(CHAT_SYSTEM_PROMPT),
                        models=['deepseek-v4-pro'])
    elif feature == 'translation':
        defaults['prompt'] = SENTENCE_PROMPT
    elif feature == 'formula_alt':
        defaults = dict(DEEPSEEK_VISION, api_key=CHAT_API_KEY or DEEPSEEK_API_KEY)
    elif feature == 'chat_gemini':
        defaults = dict(api_settings.GEMINI_CHAT_DEFAULT)
    elif feature == 'formula_whiteboard':
        defaults = dict(api_settings.WHITEBOARD_DEFAULT)
    elif feature == 'page_grid':
        defaults = dict(api_settings.PAGE_GRID_DEFAULT)
    elif feature == 'typo_check':
        defaults = dict(api_settings.TYPO_CHECK_DEFAULT)
    return api_settings.resolve(feature, defaults)


def _detect_entry_kind(content):
    text = (content or '').strip()
    if not text:
        return None
    data = None
    try:
        data = json.loads(text)
    except Exception:
        m = _JSON_OBJ_RE.search(text)
        if m:
            try:
                data = json.loads(m.group(0))
            except Exception:
                data = None
    if not isinstance(data, dict):
        return None
    kind = str(data.get('type') or '').strip().lower()
    if kind in ('word', 'phrase'):
        return kind
    if data.get('usage') or data.get('phrase') or data.get('meaning_zh'):
        return 'phrase'
    if data.get('word') or data.get('definition_zh') or data.get('phonetic'):
        return 'word'
    return None


def _friendly_api_error(status, detail):
    text = (detail or '').strip()
    try:
        parsed = json.loads(text)
        if isinstance(parsed, list) and parsed and isinstance(parsed[0], dict):
            parsed = parsed[0]  # Gemini 的 OpenAI 兼容端点把错误包在数组里
        if isinstance(parsed, dict):
            text = str((parsed.get('error') or {}).get('message') or parsed.get('message') or text)
    except Exception:
        pass
    if status == 401:
        hint = 'API 密钥无效或已过期，请打开 API-Manager.bat 检查此功能的 Key'
    elif status == 402:
        hint = '账户余额不足'
    elif status == 429:
        hint = '请求过于频繁，请稍后重试'
    elif status in (400, 422):
        hint = '请求被拒绝（多为图片格式不支持：仅接受 PNG / JPEG / WebP / GIF）'
    elif status >= 500:
        hint = '模型服务端错误或繁忙，请稍后重试'
    else:
        hint = '请求失败'
    return '%s（HTTP %s）%s' % (hint, status, ('：' + text[:300]) if text else '')


if sys.platform == 'win32':
    # On Windows, SO_REUSEADDR allows multiple sockets to bind to the same port simultaneously,
    # causing socket hijacking where one process swallows all requests and the other is silent.
    http.server.ThreadingHTTPServer.allow_reuse_address = False


_ASSET_HASH_CACHE_LOCK = threading.Lock()
_ASSET_HASH_CACHE = {}
_ASSET_HASH_CACHE_MIN_BYTES = 4096


_FINISH_LOCK = threading.Lock()
_FINISH_STARTED = False


def _extract_upstream_error_code(detail):
    """Parse error.code from either OpenAI dict or Gemini list-wrapped error bodies."""
    try:
        parsed = json.loads(detail)
    except (ValueError, TypeError):
        return ''
    if isinstance(parsed, list) and parsed:
        parsed = parsed[0]
    if not isinstance(parsed, dict):
        return ''
    err = parsed.get('error')
    if isinstance(err, dict):
        return str(err.get('code') or '')
    return ''


def _start_disconnect_watcher(sock):
    """Return (cancel_token, stop_fn) that cancels upstream requests when client drops."""
    cancel_token = api_settings.CancelToken()
    stop_event = threading.Event()
    if sock is None:
        return cancel_token, stop_event.set
    try:
        fd = sock.fileno()
        if fd is None or fd < 0:
            return cancel_token, stop_event.set
    except Exception:
        return cancel_token, stop_event.set

    def _watch():
        import select as _select
        import socket as _socket
        while not stop_event.is_set() and not cancel_token.is_cancelled:
            try:
                readable, _, errored = _select.select([sock], [], [sock], 0.25)
                if errored:
                    cancel_token.cancel()
                    break
                if readable:
                    peek = sock.recv(1, _socket.MSG_PEEK)
                    if not peek:
                        cancel_token.cancel()
                        break
                    # Unread bytes already queued on socket: avoid 100% CPU busy-spin.
                    stop_event.wait(0.25)
            except (OSError, ValueError):
                cancel_token.cancel()
                break

    threading.Thread(target=_watch, daemon=True).start()
    return cancel_token, stop_event.set


class PDFReaderHandler(http.server.SimpleHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    _KEEP_ALIVE_IDLE_TIMEOUT = 15.0
    _REQUEST_READ_TIMEOUT = 30.0
    _READER_ASSET_EXTENSIONS = frozenset(('.html', '.htm', '.js', '.css', '.woff', '.woff2', '.ttf', '.otf', '.bcmap', '.svg'))

    def handle(self):
        self.close_connection = True
        try:
            self.connection.settimeout(self._REQUEST_READ_TIMEOUT)
        except OSError:
            pass
        self.handle_one_request()
        while not self.close_connection:
            try:
                self.connection.settimeout(self._KEEP_ALIVE_IDLE_TIMEOUT)
                if not self.rfile.peek(1):
                    break
                self.connection.settimeout(self._REQUEST_READ_TIMEOUT)
            except (TimeoutError, OSError):
                break
            self.handle_one_request()

    def send_response(self, code, message=None):
        self._response_code = code
        self._sent_content_length = False
        self._sent_connection_header = False
        super().send_response(code, message)

    def send_header(self, keyword, value):
        lower = keyword.lower()
        if lower == 'content-length':
            self._sent_content_length = True
        elif lower == 'transfer-encoding' and 'chunked' in str(value).lower():
            self._sent_content_length = True
        elif lower == 'connection':
            self._sent_connection_header = True
        super().send_header(keyword, value)

    def end_headers(self):
        if self.protocol_version >= 'HTTP/1.1':
            code = getattr(self, '_response_code', 200)
            no_body = (getattr(self, 'command', '') == 'HEAD') or (code in (204, 304)) or (100 <= code < 200)
            # Never keep-alive unframed streams (e.g. SSE) or POST errors whose request body might be unread
            if (not no_body and not getattr(self, '_sent_content_length', False)) or (
                getattr(self, 'command', '') == 'POST' and code >= 400
            ):
                self.close_connection = True
            if self.close_connection and not getattr(self, '_sent_connection_header', False):
                super().send_header('Connection', 'close')
            elif not self.close_connection:
                super().send_header('Keep-Alive', f'timeout={int(self._KEEP_ALIVE_IDLE_TIMEOUT)}')
        super().end_headers()

    def _get_dialog_lock(self):
        return getattr(sys.modules.get('server'), '_DIALOG_LOCK', _DIALOG_LOCK)

    def _api_config(self, feature):
        return _api_config(feature)

    def _reader_file_bytes(self, path):
        with open(path, 'rb') as source:
            return source.read()

    def _reader_large_cached_digest(self, path):
        if type(self)._reader_file_bytes is not PDFReaderHandler._reader_file_bytes:
            return None, None
        try:
            st = os.stat(path)
        except OSError:
            return None, None
        if st.st_size <= _ASSET_HASH_CACHE_MIN_BYTES:
            return None, st
        key = os.path.normcase(os.path.realpath(path))
        with _ASSET_HASH_CACHE_LOCK:
            cached = _ASSET_HASH_CACHE.get(key)
            if cached and cached[0] == st.st_mtime_ns and cached[1] == st.st_size:
                return cached[2], st
        return None, st

    def _reader_file_digest(self, path, data=None, st=None):
        can_cache = type(self)._reader_file_bytes is PDFReaderHandler._reader_file_bytes
        if can_cache and st is None:
            try:
                st = os.stat(path)
            except OSError:
                st = None
        key = os.path.normcase(os.path.realpath(path)) if can_cache else ''
        if can_cache and st is not None and st.st_size > _ASSET_HASH_CACHE_MIN_BYTES:
            with _ASSET_HASH_CACHE_LOCK:
                cached = _ASSET_HASH_CACHE.get(key)
                if cached and cached[0] == st.st_mtime_ns and cached[1] == st.st_size:
                    return cached[2]
        raw = data if data is not None else self._reader_file_bytes(path)
        digest = hashlib.sha256(raw).hexdigest()
        if can_cache and st is not None and st.st_size > _ASSET_HASH_CACHE_MIN_BYTES:
            with _ASSET_HASH_CACHE_LOCK:
                if len(_ASSET_HASH_CACHE) > 256:
                    _ASSET_HASH_CACHE.clear()
                _ASSET_HASH_CACHE[key] = (st.st_mtime_ns, st.st_size, digest)
        return digest

    def translate_path(self, path):
        try:
            url = urllib.parse.urlsplit(path)
            decoded = urllib.parse.unquote(url.path, errors='strict').replace('\\', '/')
        except (ValueError, UnicodeError) as exc:
            raise PermissionError('Invalid resource path') from exc
        parts = [part for part in decoded.split('/') if part not in ('', '.')]
        if (url.scheme or url.netloc or decoded.startswith('//') or '\x00' in decoded
                or any(part == '..' or ':' in part for part in parts)):
            raise PermissionError('Invalid resource path')

        explicit_static = bool(parts and parts[0].lower() == 'static')
        if explicit_static:
            parts = parts[1:]
        relative = '/'.join(parts)
        if relative.lower() in ('', 'index.html', 'localpdfreader.html'):
            relative = 'index.html'
        elif relative.lower() == 'style.css':
            relative = 'css/style.css'

        # All UI URLs, including legacy aliases, share one authoritative copy.
        # Preserve direct project-relative PDF URLs without exposing other root files.
        root = os.path.realpath(self.directory)
        base = root if not explicit_static and relative.lower().endswith('.pdf') else os.path.join(root, 'static')
        base = os.path.realpath(base)
        target = os.path.realpath(os.path.join(base, *relative.split('/')))
        try:
            contained = os.path.normcase(os.path.commonpath((base, target))) == os.path.normcase(base)
        except ValueError:
            contained = False
        if not contained:
            raise PermissionError('Resource is outside its allowed directory')
        return target

    def _reader_asset_url(self, relative):
        url = urllib.parse.urlsplit(relative)
        path = urllib.parse.urljoin(self.path, url.path)
        try:
            digest = self._reader_file_digest(self.translate_path(path))
        except OSError:
            return relative
        query = [(key, value) for key, value in urllib.parse.parse_qsl(url.query, keep_blank_values=True) if key != '_readerAsset']
        query.append(('_readerAsset', digest))
        return urllib.parse.urlunsplit(url._replace(query=urllib.parse.urlencode(query)))

    def _send_reader_asset(self, path):
        try:
            digest, st = self._reader_large_cached_digest(path)
            body = None
            if digest is None:
                body = self._reader_file_bytes(path)
                digest = self._reader_file_digest(path, data=body, st=st)
        except OSError:
            self.send_error(404, 'File not found')
            return None
        etag = '"' + digest + '"'
        version = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query).get('_readerAsset', [''])[0]
        policy = 'public, max-age=31536000, immutable' if version == digest else 'no-cache'
        validators = [value.strip().removeprefix('W/') for value in self.headers.get('If-None-Match', '').split(',')]
        unchanged = etag in validators or '*' in validators
        if unchanged:
            self.send_response(304)
            self.send_header('Cache-Control', policy)
            self.send_header('ETag', etag)
            self.end_headers()
            return None
        if body is None:
            try:
                body = self._reader_file_bytes(path)
            except OSError:
                self.send_error(404, 'File not found')
                return None
        self.send_response(200)
        self.send_header('Cache-Control', policy)
        self.send_header('ETag', etag)
        self.send_header('Content-Type', self.guess_type(path))
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        return io.BytesIO(body)

    def _send_reader_html(self, path):
        try:
            with open(path, 'rb') as source:
                body = source.read().decode('utf-8')
                modified = os.fstat(source.fileno()).st_mtime
        except OSError:
            self.send_error(404, 'File not found')
            return None

        def version_asset(match):
            url = urllib.parse.urlsplit(html.unescape(match.group('url')))
            if url.scheme or url.netloc or os.path.splitext(url.path)[1].lower() not in ('.js', '.css'):
                return match.group(0)
            fresh = self._reader_asset_url(html.unescape(match.group('url')))
            return match.group('prefix') + html.escape(fresh, quote=True) + match.group('suffix')

        body = re.sub(r'''(?P<prefix>\b(?:src|href)\s*=\s*["'])(?P<url>[^"'<>]*)(?P<suffix>["'])''', version_asset, body)
        workers = {relative: self._reader_asset_url(relative) for relative in ('./lib/pdf.worker.min.js', './js/annotation-worker.js')}
        manifest = '<script>window.__readerWorkerAssets=' + json.dumps(workers).replace('<', '\\u003c') + ';</script>'
        body = (manifest + body).encode('utf-8') if '</head>' not in body else body.replace('</head>', manifest + '</head>', 1).encode('utf-8')
        self.send_response(200)
        self.send_header('Content-Type', 'text/html; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Last-Modified', self.date_time_string(modified))
        self.send_header('Cache-Control', 'no-store, max-age=0')
        self.send_header('Pragma', 'no-cache')
        self.send_header('Expires', '0')
        self.send_header('X-Reader-Root', hashlib.sha256(os.path.normcase(os.path.realpath(self.directory)).encode('utf-8')).hexdigest())
        cookies = SimpleCookie()
        try:
            cookies.load(self.headers.get('Cookie', ''))
        except CookieError:
            pass
        if cookies.get('readerCachePolicy') is None or cookies['readerCachePolicy'].value != 'content-v1':
            self.send_header('Clear-Site-Data', '"cache"')
            self.send_header('Set-Cookie', 'readerCachePolicy=content-v1; Path=/; Max-Age=31536000; SameSite=Strict; HttpOnly')
        self.end_headers()
        return io.BytesIO(body)

    def do_HEAD(self):
        if not self._allow_local_api():
            return
        head_path = urllib.parse.urlsplit(self.path).path
        if head_path == '/api/video':
            video_service.serve(self, head=True)
            return
        if head_path == '/api/read-file':
            routes.handle_read_file(self, head=True)
            return
        if head_path == '/api/bilibili/media':
            routes.handle_bilibili_media(self)
            return
        if head_path == '/api/bilibili/manifest':
            routes.handle_bilibili_manifest(self)
            return
        super().do_HEAD()

    def send_head(self):
        try:
            path = self.translate_path(self.path)
        except PermissionError:
            self.send_error(403)
            return None
        root = os.path.realpath(self.directory)
        try:
            rel_path = os.path.relpath(path, root)
        except ValueError:
            self.send_error(403)
            return None
        parts = [p for p in rel_path.replace('\\', '/').lower().split('/') if p and p != '.']
        if (any(p in ('airtex', 'tex', '.api-manager', '.latex-manager', '.snippet-manager', '__pycache__') for p in parts)
                or any(p.startswith('.') for p in parts)
                or os.path.splitext(path)[1].lower() in ('.py', '.pyw', '.pyc', '.json', '.bak', '.log', '.tmp')):
            self.send_error(403)
            return None
        if os.path.basename(path).lower() in ('localpdfreader.html', 'index.html'):
            return self._send_reader_html(path)
        if os.path.splitext(path)[1].lower() in self._READER_ASSET_EXTENSIONS:
            return self._send_reader_asset(path)
        return super().send_head()

    def list_directory(self, path):
        self.send_error(403)
        return None

    def _shutdown_server(self, token=''):
        with _SHUTDOWN_LOCK:
            if getattr(PDFReaderHandler, '_shutting_down', False):
                return
            PDFReaderHandler._shutting_down = True
        hide_console_window()

        def finish():
            global _FINISH_STARTED
            with _FINISH_LOCK:
                if _FINISH_STARTED:
                    return
                _FINISH_STARTED = True

            # Emergency hard-exit ceiling only if cleanup itself deadlocks.
            def _emergency_exit():
                time.sleep(8.0)
                os._exit(0)
            threading.Thread(target=_emergency_exit, daemon=True).start()

            try:
                window_service.unpin_all()
            except Exception:
                pass
            try:
                web_chat_window.unpin_all()
            except Exception:
                pass
            try:
                tikz_compiler.terminate_all()
            except Exception:
                pass
            try:
                formula_service.close_all()
            except Exception:
                pass
            try:
                sys.stdout.flush()
                sys.stderr.flush()
            except Exception:
                pass
            os._exit(0)

        # Frontend retains its unique title until native tab closing has finished.
        # A watchdog still guarantees engine exit if a browser API stalls.
        def watchdog():
            time.sleep(2.8)
            finish()

        def close_tabs():
            time.sleep(0.2)
            try:
                browser_close.close_marked_reader_tabs(token)
            except Exception as error:
                print('[退出] 自动关闭标签页失败:', error)
            finally:
                finish()

        threading.Thread(target=watchdog, daemon=True).start()
        threading.Thread(target=close_tabs, daemon=True).start()


    def _allow_local_api(self):
        is_api = urllib.parse.urlsplit(self.path).path.startswith('/api/')
        host = self.headers.get('Host', '')
        try:
            authority = urllib.parse.urlsplit('http://' + host)
            valid_host = (authority.hostname in ('127.0.0.1', 'localhost')
                          and authority.port == self.server.server_port
                          and authority.username is None and not authority.path
                          and not authority.query and not authority.fragment)
            origin = self.headers.get('Origin')
            valid_origin = not origin or origin.rstrip('/').lower() == ('http://' + host).lower()
        except ValueError:
            valid_host = valid_origin = False
        if not is_api:
            if not valid_host:
                self.send_error(403)
            return valid_host
        sec_fetch_site = (self.headers.get('Sec-Fetch-Site') or '').strip().lower()
        valid_fetch_site = not sec_fetch_site or sec_fetch_site in ('same-origin', 'none')
        if valid_host and valid_origin and valid_fetch_site:
            return True
        self.close_connection = True
        if getattr(self, 'command', '') in ('POST', 'PUT', 'PATCH'):
            try:
                raw_len = self.headers.get('Content-Length')
                clen = int(raw_len) if raw_len is not None and str(raw_len).strip() != '' else 0
                if 0 < clen <= 65536:
                    old_timeout = self.connection.gettimeout()
                    try:
                        self.connection.settimeout(0.25)
                        self.rfile.read(clen)
                    finally:
                        self.connection.settimeout(old_timeout)
            except Exception:
                pass
        self._json_response(403, {'ok': False, 'error': '只允许本机阅读器页面调用此接口'})
        return False

    def _json_response(self, status, obj):
        try:
            safe_obj, _ = _utf8_safe(obj)
            body = json.dumps(safe_obj, ensure_ascii=False).encode('utf-8')
            self.send_response(status)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Content-Length', str(len(body)))
            if getattr(self, 'close_connection', False):
                self.send_header('Connection', 'close')
            self.end_headers()
            if getattr(self, 'command', '') != 'HEAD':
                self.wfile.write(body)
            self.wfile.flush()
        except (ConnectionError, OSError):
            self.close_connection = True

    def _cloud_cfg_or_error(self):
        cfg_fn = getattr(sys.modules.get('server'), '_cloud_config', _cloud_config)
        cfg = cfg_fn()
        if not _cloud_is_configured(cfg):
            return cfg, {
                'ok': True,
                'configured': False,
                'enabled': bool(cfg.get('enabled')),
                'provider': cfg.get('provider'),
                'message': '云端批注库未启用（在 app/services/cloud_sync.py 的 CLOUD_SYNC 或 cloud_config.json 中配置）',
            }
        return cfg, None

    def _deepseek_vision(self):
        return _api_config('formula_alt')

    def _validate_chat_messages(self, messages):
        if not isinstance(messages, list) or not messages:
            return None, '对话内容为空'
        cleaned = []
        for m in messages[-CHAT_MAX_MESSAGES:]:
            if not isinstance(m, dict):
                continue
            role = m.get('role')
            if role not in ('user', 'assistant'):
                continue
            content = m.get('content')
            if isinstance(content, str):
                text = content if role == 'assistant' else content.strip()
                if text.strip():
                    entry = {'role': role, 'content': text}
                    if role == 'assistant':
                        for key in ('reasoning_content', '_reader_model'):
                            if isinstance(m.get(key), str):
                                entry[key] = m[key]
                    cleaned.append(entry)
                continue
            if not isinstance(content, list):
                continue
            parts = []
            images = 0
            for part in content:
                if not isinstance(part, dict):
                    continue
                ptype = part.get('type')
                if ptype == 'text':
                    text = str(part.get('text') or '').strip()
                    if text:
                        parts.append({'type': 'text', 'text': text})
                elif ptype == 'image_url' and role == 'user':
                    url = ((part.get('image_url') or {}).get('url') or '').strip()
                    if not url:
                        continue
                    if len(url) > CHAT_MAX_IMAGE_CHARS:
                        return None, '图片过大（单张上限约 10 MB），请压缩后再发送'
                    if images >= CHAT_MAX_IMAGES:
                        return None, '单条消息最多携带 %d 张图片' % CHAT_MAX_IMAGES
                    images += 1
                    parts.append({'type': 'image_url', 'image_url': {'url': url}})
            if parts:
                cleaned.append({'role': role, 'content': parts})
        if not cleaned:
            return None, '对话内容为空'
        if cleaned[-1].get('role') != 'user':
            return None, '最后一轮必须是用户消息'
        return cleaned, None

    def _call_deepseek_stream(self, messages, model, stream,
                              enable_thinking=None, temperature=None, max_tokens=0,
                              cancel_token=None):
        cfg = getattr(self, '_active_chat_config', None) or _api_config('chat')
        cfg = dict(cfg, temperature=temperature, max_tokens=max_tokens)
        target_model = model or cfg['model']

        def request(target, is_fallback=False):
            payload = api_settings.apply_parameters({
                'model': target, 'stream': bool(stream),
                'messages': api_settings.protocol.history_for_model(messages, target, cfg['base_url']),
            }, cfg, enable_thinking=enable_thinking, model=target, allow_fallback=is_fallback)
            api_settings.protocol.apply_search(payload, cfg, target)
            req = urllib.request.Request(
                api_settings.completion_url(cfg['base_url']),
                data=json.dumps(payload, ensure_ascii=False).encode('utf-8'),
                headers={
                    'Content-Type': 'application/json',
                    'Authorization': 'Bearer ' + cfg['api_key'],
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
                },
                method='POST')
            response = api_settings.open_request(req, cfg, cancel_token=cancel_token)
            self._response_model = target
            return response
        try:
            return request(target_model)
        except urllib.error.HTTPError as exc:
            fallback = cfg.get('fallback_model', '')
            detail = exc.read(512 * 1024)
            code = _extract_upstream_error_code(detail)
            retryable = exc.code == 404 or api_settings.protocol.retryable_overload(exc.code, code, detail.decode('utf-8', errors='replace'))
            if not retryable or not fallback or fallback == target_model:
                exc.close()
                raise urllib.error.HTTPError(exc.url, exc.code, exc.msg, exc.headers, io.BytesIO(detail)) from exc
            exc.close()
            return request(fallback, is_fallback=True)

    def _chat_stream(self, messages, model, enable_thinking, temperature, max_tokens):
        cfg = getattr(self, '_active_chat_config', None) or _api_config('chat')
        total_timeout = max(30.0, float(cfg.get('timeout') or 180))
        deadline = time.monotonic() + total_timeout * 2.5
        cancel_token, stop_watch = _start_disconnect_watcher(getattr(self, 'connection', None))
        try:
            try:
                resp = self._call_deepseek_stream(
                    messages, model, True, enable_thinking, temperature, max_tokens,
                    cancel_token=cancel_token,
                )
            except api_settings.CancelledError:
                self.close_connection = True
                return
            except urllib.error.HTTPError as e:
                detail = self._safe_read(e)
                self._json_response(e.code if 400 <= e.code < 600 else 502,
                                    {'ok': False, 'error': _friendly_api_error(e.code, detail)})
                return
            except urllib.error.URLError as e:
                self._json_response(502, {'ok': False, 'error': '无法连接模型 API（Gemini 需可用的系统代理）：%s' % api_settings.redact(str(e.reason), cfg)})
                return
            except Exception as e:
                self._json_response(502, {'ok': False, 'error': '请求异常：%s' % api_settings.redact(str(e), cfg)})
                return

            try:
                if getattr(self, 'connection', None):
                    self.connection.settimeout(None)
            except OSError:
                pass

            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream; charset=utf-8')
            self.send_header('Cache-Control', 'no-cache')
            self.send_header('X-Accel-Buffering', 'no')
            self.end_headers()

            terminal = False
            has_content = False
            try:
                self._sse({'model': getattr(self, '_response_model', model)})
                ctype = (resp.headers.get('Content-Type') or '').lower() if hasattr(resp, 'headers') and resp.headers else ''
                if ctype and 'text/event-stream' not in ctype and 'json' in ctype:
                    raw_body = resp.read(4 * 1024 * 1024).decode('utf-8', errors='replace')
                    try:
                        payload_obj = json.loads(raw_body)
                    except ValueError:
                        payload_obj = None
                    if isinstance(payload_obj, dict) and payload_obj.get('error'):
                        err_val = payload_obj['error']
                        err_msg = err_val.get('message') if isinstance(err_val, dict) else str(err_val)
                        self._sse({'error': api_settings.redact(str(err_msg), cfg)[:400]})
                        return
                    if isinstance(payload_obj, dict) and payload_obj.get('choices'):
                        content = api_settings.protocol.completion_text(payload_obj)
                        msg_obj = payload_obj['choices'][0].get('message') or {}
                        r_text = msg_obj.get('reasoning_content') or msg_obj.get('reasoning') or msg_obj.get('thought')
                        if isinstance(r_text, str) and r_text:
                            self._sse({'reasoning': r_text})
                        if content:
                            self._sse({'delta': content})
                        if payload_obj.get('usage'):
                            self._sse({'usage': payload_obj['usage']})
                        self._sse({'done': True})
                        return
                    self._sse({'error': '上游接口未返回 SSE 流：%s' % api_settings.redact(raw_body, cfg)[:300]})
                    return

                for raw_line in resp:
                    if cancel_token.is_cancelled:
                        self.close_connection = True
                        return
                    if time.monotonic() > deadline:
                        raise TimeoutError('流式回答总耗时超过上限，已自动停止。')
                    line = raw_line.decode('utf-8', errors='replace').strip()
                    if not line or not line.startswith('data:'):
                        continue
                    payload = line[5:].strip()
                    if payload == '[DONE]':
                        terminal = True
                        break
                    try:
                        chunk = json.loads(payload)
                    except ValueError:
                        raise ValueError('模型返回了无法解析的数据，回答未完成。') from None

                    if chunk.get('error'):
                        self._sse({'error': api_settings.redact(str(chunk['error']), cfg)[:400]})
                        return
                    if chunk.get('usage'):
                        self._sse({'usage': chunk['usage']})
                    choices = chunk.get('choices') or []
                    if not choices:
                        continue
                    delta = choices[0].get('delta') or {}
                    frame = {}
                    content = api_settings.protocol.text_content(delta.get('content'))
                    if content:
                        has_content = has_content or bool(content.strip())
                        frame['delta'] = content
                    reasoning = delta.get('reasoning_content') or delta.get('reasoning') or delta.get('thought')
                    if isinstance(reasoning, str) and reasoning:
                        frame['reasoning'] = reasoning
                    if frame:
                        self._sse(frame)
                    reason = choices[0].get('finish_reason')
                    error = api_settings.protocol.finish_error(reason, delta.get('refusal'), delta.get('tool_calls'))
                    if error:
                        self._sse({'error': error})
                        return
                    if reason == 'stop':
                        terminal = True
                if not terminal:
                    raise ValueError('连接提前结束，回答未完成，请重试。')
                if not has_content:
                    self._sse({'error': '模型未返回正文，可能只有思考内容；请检查输出上限后重试。'})
                    return
                self._sse({'done': True})
            except api_settings.CancelledError:
                self.close_connection = True
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                self.close_connection = True
            except Exception as e:
                try:
                    self._sse({'error': '连接中断：%s' % api_settings.redact(str(e), cfg)})
                except Exception:
                    pass
            finally:
                try:
                    resp.close()
                except Exception:
                    pass
        finally:
            stop_watch()

    def _sse(self, obj):
        self.wfile.write(('data: ' + json.dumps(obj, ensure_ascii=False) + '\n\n').encode('utf-8'))
        self.wfile.flush()

    def _chat_once(self, messages, model, enable_thinking, temperature, max_tokens):
        try:
            with self._call_deepseek_stream(messages, model, False, enable_thinking, temperature, max_tokens) as resp:
                raw_bytes = resp.read(16 * 1024 * 1024 + 1)
                if len(raw_bytes) > 16 * 1024 * 1024:
                    return {'ok': False, 'error': '模型返回内容过大'}
                payload = json.loads(raw_bytes.decode('utf-8'))
        except urllib.error.HTTPError as e:
            detail = self._safe_read(e)
            return {'ok': False, 'error': _friendly_api_error(e.code, detail)}
        except urllib.error.URLError as e:
            return {'ok': False, 'error': '无法连接模型 API（Gemini 需可用的系统代理）：%s' % e.reason}
        except Exception as e:
            return {'ok': False, 'error': '请求异常：%s' % e}

        try:
            content = api_settings.protocol.completion_text(payload)
            message = payload['choices'][0]['message']
        except ValueError as exc:
            return {'ok': False, 'error': str(exc)}
        return {'ok': True, 'content': content, 'model': getattr(self, '_response_model', model),
                'reasoning': message.get('reasoning_content') or message.get('reasoning') or message.get('thought') or '',
                'usage': payload.get('usage') or {}}

    def _chat_once_streamed(self, messages, model, enable_thinking, temperature, max_tokens):
        """使用流式传输收集完整文本（规避网关首字节/空闲超时，并兼容返回非流式 JSON 的上游）。"""
        cfg = getattr(self, '_active_chat_config', None) or _api_config('chat')
        total_timeout = max(15.0, float(cfg.get('timeout') or 120))
        deadline = time.monotonic() + total_timeout
        try:
            resp = self._call_deepseek_stream(messages, model, True, enable_thinking, temperature, max_tokens)
        except urllib.error.HTTPError as e:
            detail = self._safe_read(e)
            return {'ok': False, 'error': _friendly_api_error(e.code, detail)}
        except urllib.error.URLError as e:
            return {'ok': False, 'error': '无法连接模型 API（Gemini 需可用的系统代理）：%s' % e.reason}
        except Exception as e:
            return {'ok': False, 'error': '请求异常：%s' % e}

        with resp:
            ctype = (resp.headers.get('Content-Type') or '').lower()
            if 'text/event-stream' not in ctype:
                try:
                    raw = resp.read().decode('utf-8', errors='replace')
                    payload = json.loads(raw)
                    content = api_settings.protocol.completion_text(payload)
                    message = payload['choices'][0]['message']
                    return {
                        'ok': True,
                        'content': content,
                        'model': getattr(self, '_response_model', model),
                        'reasoning': message.get('reasoning_content') or message.get('reasoning') or message.get('thought') or '',
                        'usage': payload.get('usage') or {},
                    }
                except ValueError as exc:
                    return {'ok': False, 'error': str(exc)}
                except Exception as exc:
                    return {'ok': False, 'error': '请求异常：%s' % exc}

            chunks = []
            reasoning_parts = []
            usage = {}
            terminal = False
            try:
                raw_sock = getattr(getattr(resp, 'fp', None), 'raw', None)
                sock = getattr(raw_sock, '_sock', None)
                idle_timeout = min(total_timeout, 45.0)
                if sock and hasattr(sock, 'settimeout'):
                    try:
                        sock.settimeout(idle_timeout)
                    except OSError:
                        pass
                for raw_line in resp:
                    if time.monotonic() > deadline:
                        raise TimeoutError('页面分格识别超时（超过 %d 秒）' % int(total_timeout))
                    line = raw_line.decode('utf-8', errors='replace').strip()
                    if not line or not line.startswith('data:'):
                        continue
                    data_str = line[5:].strip()
                    if data_str == '[DONE]':
                        terminal = True
                        break
                    try:
                        chunk = json.loads(data_str)
                    except ValueError:
                        continue
                    if chunk.get('error'):
                        return {'ok': False, 'error': api_settings.redact(str(chunk['error']), cfg)[:400]}
                    if chunk.get('usage'):
                        usage = chunk['usage']
                    choices = chunk.get('choices') or []
                    if not choices:
                        continue
                    delta = choices[0].get('delta') or {}
                    text_part = api_settings.protocol.text_content(delta.get('content'))
                    if text_part:
                        chunks.append(text_part)
                    r_part = delta.get('reasoning_content') or delta.get('reasoning') or delta.get('thought')
                    if isinstance(r_part, str) and r_part:
                        reasoning_parts.append(r_part)
                    reason = choices[0].get('finish_reason')
                    err_msg = api_settings.protocol.finish_error(reason, delta.get('refusal'), delta.get('tool_calls'))
                    if err_msg:
                        return {'ok': False, 'error': err_msg}
                    if reason == 'stop':
                        terminal = True
            except TimeoutError as exc:
                return {'ok': False, 'error': str(exc) or '识别请求超时'}
            except Exception as exc:
                return {'ok': False, 'error': '流式读取中断：%s' % exc}

            content = ''.join(chunks)
            if not content.strip():
                return {'ok': False, 'error': '模型未返回正文，可能只有思考内容；请降低思考档位或检查输出上限后重试。'}
            if not terminal:
                return {'ok': False, 'error': '连接提前结束，识别未完成，请重试。'}
            return {
                'ok': True,
                'content': content,
                'model': getattr(self, '_response_model', model),
                'reasoning': ''.join(reasoning_parts),
                'usage': usage,
            }

    def _safe_read(self, http_error):
        try:
            return api_settings.redact(http_error.read().decode('utf-8', errors='replace'),
                                       getattr(self, '_active_chat_config', None) or _api_config('chat'))
        except Exception:
            return ''

    def _build_translate_prompt(self, mode):
        cfg = getattr(self, '_active_translate_config', None) or _api_config('dictionary' if mode == 'word' else 'translation')
        return cfg['prompt'], None if mode == 'word' else 'sentence'

    def _call_deepseek(self, messages, use_search=False, model=None, disable_thinking=None, allow_fallback=False):
        cfg = getattr(self, '_active_translate_config', None) or _api_config('dictionary')
        target_model = model or cfg['model']
        body = {
            "model": target_model,
            "messages": messages,
            "stream": False,
        }
        enable = None if disable_thinking is None else (not bool(disable_thinking))
        try:
            body = api_settings.apply_parameters(body, cfg, enable_thinking=enable, model=target_model, allow_fallback=allow_fallback)
            api_settings.protocol.apply_search(body, dict(cfg, web_search=use_search), target_model)
        except ValueError as exc:
            return {'ok': False, 'error': str(exc), 'status': 400}

        url = api_settings.completion_url(cfg['base_url'])
        req = urllib.request.Request(
            url,
            data=json.dumps(body, ensure_ascii=False).encode('utf-8'),
            headers={
                'Content-Type': 'application/json',
                'Authorization': 'Bearer ' + cfg['api_key'],
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            },
            method='POST',
        )

        cancel_token, stop_watch = _start_disconnect_watcher(getattr(self, 'connection', None))
        try:
            with api_settings.open_request(req, cfg, cancel_token=cancel_token) as resp:
                raw_bytes = resp.read(8 * 1024 * 1024 + 1)
                if len(raw_bytes) > 8 * 1024 * 1024:
                    return {'ok': False, 'error': '模型返回内容过大', 'status': 502}
                payload = json.loads(raw_bytes.decode('utf-8'))
        except api_settings.CancelledError:
            self.close_connection = True
            return {'ok': False, 'error': '请求已取消', 'status': 0}
        except urllib.error.HTTPError as e:
            try:
                detail = e.read(512 * 1024).decode('utf-8', errors='replace')
            except Exception:
                detail = ''
            code = _extract_upstream_error_code(detail)
            return {'ok': False, 'error': '模型 API 错误 %s: %s' % (e.code, api_settings.redact(detail, cfg)[:400]),
                    'status': e.code, 'retryable': e.code == 404 or api_settings.protocol.retryable_overload(e.code, code, detail)}
        except urllib.error.URLError as e:
            return {'ok': False, 'error': '无法连接模型 API：%s' % api_settings.redact(str(e.reason), cfg), 'status': 0}
        except Exception as e:
            return {'ok': False, 'error': '请求异常：%s' % api_settings.redact(str(e), cfg), 'status': 0}
        finally:
            stop_watch()

        try:
            content = api_settings.protocol.completion_text(payload)
        except ValueError as exc:
            return {'ok': False, 'error': str(exc), 'status': 0}
        return {'ok': True, 'content': content}

    def translate(self, text, mode):
        cfg = self._active_translate_config = _api_config('dictionary' if mode == 'word' else 'translation')
        system, kind = self._build_translate_prompt(mode)
        messages = [
            {'role': 'system', 'content': system},
            {'role': 'user', 'content': text},
        ]
        attempts = [cfg['model']]
        if cfg['fallback_model'] and cfg['fallback_model'] != cfg['model']:
            attempts.append(cfg['fallback_model'])

        last = {'ok': False, 'error': '未知错误', 'status': 0}
        for model in attempts:
            result = self._call_deepseek(messages, use_search=cfg['web_search'], model=model,
                                         allow_fallback=(model != cfg['model']))
            if result.get('ok'):
                result['kind'] = kind or _detect_entry_kind(result.get('content'))
                print("[词典] %s(%s) → %s" % (mode, result.get('kind') or '未定', text[:60]))
                return result
            last = result
            if not result.get('retryable'):
                return result
        return last

    def check_typos(self, text):
        cfg = self._active_translate_config = _api_config('typo_check')
        if not str(cfg.get('api_key') or '').strip():
            return {
                'ok': False,
                'status': 400,
                'error': '请先在 API-Manager.bat 的「文本块错别字检查」或「内置对话」中配置 API Key',
            }
        system = (cfg.get('prompt') or '').strip() or api_settings.TYPO_CHECK_PROMPT
        messages = [
            {'role': 'system', 'content': system},
            {'role': 'user', 'content': text},
        ]
        attempts = [cfg['model']]
        if cfg.get('fallback_model') and cfg['fallback_model'] != cfg['model']:
            attempts.append(cfg['fallback_model'])

        last = {'ok': False, 'error': '未知错误', 'status': 0}
        for model in attempts:
            result = self._call_deepseek(
                messages,
                use_search=False,
                model=model,
                allow_fallback=(model != cfg['model']),
            )
            if result.get('ok'):
                result['model'] = model
                return result
            last = result
            if not result.get('retryable'):
                return result
        return last

    def render_tikz_cached(self, tex_code, force_refresh=False):
        custom_compiler = None
        if ('render_latex_to_svg' in self.__dict__
                or type(self).render_latex_to_svg is not _DEFAULT_HANDLER_RENDER_LATEX_TO_SVG):
            custom_compiler = self.render_latex_to_svg
        return tikz_compiler.render_tikz_cached(
            tex_code,
            compiler=custom_compiler,
            force_refresh=force_refresh,
        )

    def render_latex_to_svg(self, tex_code):
        return tikz_compiler.render_latex_to_svg(tex_code)

    def do_GET(self):
        try:
            if not routes.dispatch_get(self):
                super().do_GET()
        except (ConnectionError, OSError) as exc:
            self.close_connection = True
            if getattr(exc, 'winerror', None) == 10053 or isinstance(exc, (ConnectionAbortedError, ConnectionResetError, BrokenPipeError)):
                return
            raise

    def do_POST(self):
        try:
            routes.dispatch_post(self)
        except (ConnectionError, OSError) as exc:
            self.close_connection = True
            if getattr(exc, 'winerror', None) == 10053 or isinstance(exc, (ConnectionAbortedError, ConnectionResetError, BrokenPipeError)):
                return
            raise

    def log_message(self, format, *args):
        if self.path.startswith('/.well-known/appspecific/'):
            return
        super().log_message(format, *args)

    def log_request(self, code='-', size='-'):
        req_path = urllib.parse.urlsplit(self.path).path
        if (self.command == 'POST' and req_path == '/api/formula/phone'
                and getattr(self, '_formula_state_poll', False) and str(code) == '200'):
            return
        if self.command == 'POST' and req_path == '/api/web-chat/result' and str(code) == '200':
            return
        # Suppress routine 206 byte-range chunks for local PDF streaming to keep console clean & fast
        if self.command == 'GET' and req_path == '/api/read-file' and str(code) == '206':
            return
        super().log_request(code, size)


_DEFAULT_HANDLER_RENDER_LATEX_TO_SVG = PDFReaderHandler.render_latex_to_svg


def _launch_browser(url):
    """在服务端口就绪后唤起系统默认浏览器，避免在服务启动完成前打开网页导致短暂报错。"""
    parsed = urllib.parse.urlsplit(str(url or ''))
    if parsed.scheme not in ('http', 'https') or (parsed.hostname or '').lower() not in ('127.0.0.1', 'localhost'):
        return
    if any(ch in str(url) for ch in ('\r', '\n', '"', "'", '&', '|', '^', '<', '>', '`')):
        # Query strings on our launch URL only use safe token characters; reject shell metacharacters.
        if '&' in parsed.query:
            pass
        else:
            return
    try:
        import webbrowser
        if webbrowser.open(url):
            return
    except Exception:
        pass
    if os.name == 'nt':
        try:
            os.startfile(url)
        except Exception:
            pass


def main():
    root_dir = _PROJECT_ROOT
    no_browser = ('--no-browser' in sys.argv) or (os.environ.get('PDF_READER_NO_BROWSER') == '1')
    launch_id = os.environ.get('READER_LAUNCH_ID')
    if not launch_id:
        import uuid
        launch_id = uuid.uuid4().hex
    entry_url = os.environ.get('READER_ENTRY_URL') or f"http://127.0.0.1:{PORT}/index.html?_readerLoad={launch_id}"

    handler_class = functools.partial(PDFReaderHandler, directory=root_dir)
    httpd = None
    for attempt in range(5):
        try:
            httpd = http.server.ThreadingHTTPServer(("127.0.0.1", PORT), handler_class)
            httpd.daemon_threads = True
            break
        except OSError as exc:
            is_port_in_use = (getattr(exc, 'winerror', None) == 10048) or (getattr(exc, 'errno', None) in (48, 98, 10048))
            if not is_port_in_use:
                raise
            # 只复用本目录的阅读器，其他目录或其他应用占用端口时明确报错。
            if attempt == 0:
                try:
                    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
                    with opener.open(f"http://127.0.0.1:{PORT}/index.html", timeout=0.6) as probe:
                        expected_root = hashlib.sha256(os.path.normcase(os.path.realpath(root_dir)).encode('utf-8')).hexdigest()
                        if probe.status == 200 and probe.headers.get('X-Reader-Root') == expected_root:
                            print(f"📁 启动器所在文件夹: {root_dir}")
                            print(f"💡 PDF Reader Pro 核心引擎已在运行中: http://127.0.0.1:{PORT}/")
                            if not no_browser:
                                _launch_browser(entry_url)
                            return 0
                except Exception:
                    pass
            # 等待正在退出的实例释放端口。
            time.sleep(0.35)

    if not httpd:
        print(f"📁 启动器所在文件夹: {root_dir}")
        print(f"❌ 端口 {PORT} 被其他服务或旧版阅读器占用。请先关闭原服务，再启动此目录的阅读器。")
        return 1

    with httpd:
        print(f"📁 启动器所在文件夹: {root_dir}")
        print(f"🚀 PDF Reader Pro 核心引擎已启动: http://127.0.0.1:{PORT}/")
        print(f"🔒 已限制为本机回环访问 (仅 127.0.0.1 可连接)")
        print(f"⚡ 成功接驳本地 TeX Live 2022 矢量绘图系统")
        if not no_browser:
            threading.Thread(target=_launch_browser, args=(entry_url,), daemon=True).start()
        try:
            httpd.serve_forever()
        finally:
            try:
                window_service.unpin_all()
            except Exception:
                pass
            try:
                web_chat_window.unpin_all()
            except Exception:
                pass
            formula_service.close_all()


if __name__ == '__main__':
    sys.exit(main())
