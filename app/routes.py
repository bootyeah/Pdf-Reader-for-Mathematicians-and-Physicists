"""Unified route dispatcher for PDF Reader Pro."""
import hashlib
import json
import math
import os
import re
import sys
import tempfile
import time
import urllib.parse
from app.services import (
    cloud_sync,
    formula_service,
    tikz_compiler,
    video_service,
    online_video_service,
    bilibili_service,
    window_service,
    pdf_meta_service,
    web_chat,
)
import api_settings


def handle_video(handler):
    video_service.serve(handler)


def handle_bilibili_media(handler):
    bilibili_service.serve(handler, head=handler.command == 'HEAD')


def handle_bilibili_manifest(handler):
    bilibili_service.serve_manifest(handler, head=handler.command == 'HEAD')


def _chat_providers(handler):
    """对话窗口的全部供应商：[(feature, cfg)]，「内置对话」在前，Gemini 在后。"""
    providers = [('chat', handler._api_config('chat'))]
    try:
        providers.append(('chat_gemini', handler._api_config('chat_gemini')))
    except KeyError:
        pass  # 旧版配置模块没有该功能项
    return providers


def _chat_config_for(handler, requested):
    """按对话框选中的模型挑选供应商配置；未知模型回落到「内置对话」的默认模型。"""
    providers = _chat_providers(handler)
    for fid, cfg in providers:
        if requested and requested in [cfg['model']] + cfg.get('models', []):
            if fid != 'chat':
                cfg = dict(cfg)
                cfg['prompt'] = cfg.get('prompt') or providers[0][1]['prompt']
            return cfg, requested
    return providers[0][1], providers[0][1]['model']


def handle_ai_config(handler):
    try:
        providers = _chat_providers(handler)
        cfg = providers[0][1]
        public = {k: cfg[k] for k in ('model', 'models', 'thinking')}
        # 其他供应商（Gemini）的模型并入菜单末尾；model_thinking / model_provider 供前端按模型切换思考按钮与说明。
        public['model_thinking'] = {}
        public['model_provider'] = {}
        public['model_capabilities'] = {}
        for fid, item in providers:
            for mid in [item['model']] + item.get('models', []):
                if mid in public['model_thinking']:
                    continue
                public['model_thinking'][mid] = item['thinking']
                public['model_provider'][mid] = fid
                public['model_capabilities'][mid] = api_settings.protocol.capabilities(mid, item['base_url'])
                if fid != 'chat':
                    public['models'] = public['models'] + [mid]
        public['revision'] = hashlib.sha256(json.dumps(public, sort_keys=True).encode()).hexdigest()[:16]
        # Keep website choices separate from configured API model IDs and revisions.
        public['web_chat'] = web_chat.choices()
        # Formula labels do not affect the chat revision or reset its selected model.
        document = api_settings.load_document() or api_settings.legacy_document()
        public['formula_models'] = {
            fid: document['features'][fid]['model']
            for fid in ('formula_image', 'formula_handwriting', 'formula_whiteboard', 'formula_alt')
        }
        body = json.dumps(public).encode('utf-8')
        handler.send_response(200)
        handler.send_header('Content-Type', 'application/json; charset=utf-8')
        handler.send_header('Content-Length', str(len(body)))
        handler.send_header('Cache-Control', 'no-store')
        handler.end_headers()
        handler.wfile.write(body)
    except api_settings.ConfigError as exc:
        handler._json_response(503, {'ok': False, 'error': str(exc)})


def _is_unsafe_local_path(raw_path):
    """Reject empty, NUL, UNC network shares (\\host\\share, //host/share, /\\host), and Windows device paths."""
    if not isinstance(raw_path, str):
        return True
    s = raw_path.strip()
    if not s or '\x00' in s:
        return True
    norm_slash = s.replace('/', '\\')
    if norm_slash.startswith(('\\\\', '\\?')):
        return True
    if os.path.normpath(s).replace('/', '\\').startswith(('\\\\', '\\?')):
        return True
    return False


def _read_bounded_body(handler, max_bytes, *, allow_empty=False, plain_error=False):
    """Read HTTP POST body safely: rejects negative or oversized Content-Length."""
    raw_len = handler.headers.get('Content-Length')
    try:
        content_length = int(raw_len) if raw_len is not None and str(raw_len).strip() != '' else 0
    except ValueError:
        content_length = -1
    if content_length < 0 or (content_length == 0 and not allow_empty):
        msg = '请求体为空或长度无效'
        if plain_error:
            body = msg.encode('utf-8')
            handler.send_response(400)
            handler.send_header('Content-type', 'text/plain; charset=utf-8')
            handler.send_header('Content-Length', str(len(body)))
            handler.end_headers()
            handler.wfile.write(body)
        else:
            handler._json_response(400, {'ok': False, 'error': msg})
        return None
    if content_length > max_bytes:
        handler.close_connection = True
        msg = f'请求体过大（超过 {max_bytes // 1024} KB 限制）'
        if plain_error:
            body = msg.encode('utf-8')
            handler.send_response(413)
            handler.send_header('Content-type', 'text/plain; charset=utf-8')
            handler.send_header('Content-Length', str(len(body)))
            handler.send_header('Connection', 'close')
            handler.end_headers()
            handler.wfile.write(body)
            try:
                handler.wfile.flush()
            except OSError:
                pass
        else:
            handler._json_response(413, {'ok': False, 'error': msg})
        # Briefly discard up to 1 MiB in constant memory so clients (esp. on Windows TCP)
        # receive the 413 cleanly instead of getting a socket RST on unread recv-buffer bytes.
        conn = getattr(handler, 'connection', None)
        old_timeout = None
        try:
            if conn is not None:
                old_timeout = conn.gettimeout()
                conn.settimeout(0.25)
            remaining = min(content_length, 1024 * 1024)
            while remaining > 0:
                chunk = handler.rfile.read(min(remaining, 65536))
                if not chunk:
                    break
                remaining -= len(chunk)
        except OSError:
            pass
        finally:
            if conn is not None and old_timeout is not None:
                try:
                    conn.settimeout(old_timeout)
                except OSError:
                    pass
        return None
    return handler.rfile.read(content_length) if content_length > 0 else b''


def handle_read_file(handler, head=False):
    query = urllib.parse.parse_qs(urllib.parse.urlparse(handler.path).query)
    file_path = query.get('path', [''])[0]
    if not file_path:
        handler._json_response(400, {'ok': False, 'error': '未提供文件路径'})
        return
    if _is_unsafe_local_path(file_path):
        handler._json_response(403, {'ok': False, 'error': '不允许访问网络路径或非法路径'})
        return
    file_path = os.path.normpath(file_path)
    if os.path.splitext(file_path)[1].lower() != '.pdf':
        handler._json_response(403, {'ok': False, 'error': '此接口只允许读取 PDF 文件'})
        return
    if not os.path.isfile(file_path):
        handler._json_response(404, {'ok': False, 'error': f'未找到文件: {file_path}'})
        return
    if head:
        # Transparently self-heal any PDF previously bloated by >=2 stacked %ReaderProIncRev
        # revisions BEFORE reporting Content-Length / ETag to PDF.js Range streaming.
        try:
            compact_info = pdf_meta_service.compact_stacked_inc_revs_if_needed(file_path)
            if compact_info.get('compacted'):
                print(
                    f"[自动整理] 合并 {compact_info['collapsed']} 层冗余增量批注: {file_path} "
                    f"({compact_info['oldBytes'] / 1048576:.2f} MB → {compact_info['newBytes'] / 1048576:.2f} MB)"
                )
        except Exception as compact_err:
            print(f"[自动整理] 跳过整理 ({file_path}): {compact_err}")
    try:
        source = open(file_path, 'rb')
    except OSError as e:
        print("读取文件失败:", e)
        handler._json_response(404, {'ok': False, 'error': str(e)})
        return

    with source:
        st = os.fstat(source.fileno())
        size = st.st_size
        etag = f'"{st.st_mtime_ns:x}-{size:x}"'
        filename = os.path.basename(file_path)

        requested = handler.headers.get('Range')
        if not requested:
            validators = [
                v.strip().removeprefix('W/')
                for v in (handler.headers.get('If-None-Match') or '').split(',')
                if v.strip()
            ]
            if etag in validators or '*' in validators:
                handler.send_response(304)
                handler.send_header('ETag', etag)
                handler.send_header('Accept-Ranges', 'bytes')
                handler.send_header('Cache-Control', 'no-cache')
                handler.end_headers()
                return

        start, end, status = 0, max(0, size - 1), 200
        if requested:
            match = re.fullmatch(r'bytes=(\d*)-(\d*)', requested.strip())
            valid = bool(match and (match[1] or match[2]) and size > 0)
            if valid:
                if match[1]:
                    start = int(match[1])
                    end = min(int(match[2]), size - 1) if match[2] else size - 1
                else:
                    suffix_len = int(match[2])
                    valid = suffix_len > 0
                    start = max(0, size - suffix_len)
                    end = size - 1
                valid = valid and (0 <= start <= end < size)
            if not valid:
                handler.send_response(416)
                handler.send_header('Content-Range', f'bytes */{size}')
                handler.send_header('Content-Length', '0')
                handler.end_headers()
                return
            status = 206

        content_len = (end - start + 1) if size > 0 else 0
        handler.send_response(status)
        handler.send_header('Content-Type', 'application/pdf')
        handler.send_header('Accept-Ranges', 'bytes')
        handler.send_header('ETag', etag)
        handler.send_header('Content-Length', str(content_len))
        handler.send_header('Content-Disposition', f'inline; filename="{urllib.parse.quote(filename)}"')
        handler.send_header('Cache-Control', 'no-cache')
        if status == 206:
            handler.send_header('Content-Range', f'bytes {start}-{end}/{size}')
        handler.end_headers()
        if head or content_len <= 0:
            return
        source.seek(start)
        remaining = content_len
        try:
            while remaining > 0:
                chunk = source.read(min(64 * 1024, remaining))
                if not chunk:
                    break
                handler.wfile.write(chunk)
                remaining -= len(chunk)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            handler.close_connection = True
        except Exception as e:
            handler.close_connection = True
            print("读取文件流异常:", e)


def handle_pdf_meta_get(handler):
    query = urllib.parse.parse_qs(urllib.parse.urlparse(handler.path).query)
    file_path = query.get('path', [''])[0]
    if not file_path:
        handler._json_response(400, {'ok': False, 'error': '未提供文件路径'})
        return
    if _is_unsafe_local_path(file_path):
        handler._json_response(403, {'ok': False, 'error': '不允许访问网络路径或非法路径'})
        return
    file_path = os.path.normpath(file_path)
    if os.path.splitext(file_path)[1].lower() != '.pdf':
        handler._json_response(403, {'ok': False, 'error': '此接口只允许读取 PDF 文件'})
        return
    if not os.path.isfile(file_path):
        handler._json_response(404, {'ok': False, 'error': f'未找到文件: {file_path}'})
        return
    try:
        meta = pdf_meta_service.read_pdf_tail_meta(file_path)
        handler._json_response(200 if meta.get('ok') else 400, meta)
    except Exception as e:
        handler._json_response(500, {'ok': False, 'error': str(e)})


def handle_pdf_meta_post(handler):
    try:
        raw = _read_bounded_body(handler, 65536, allow_empty=False)
        if raw is None:
            return
        payload = json.loads(raw.decode('utf-8'))
        raw_path = str(payload.get('path') or '').strip()
        if _is_unsafe_local_path(raw_path):
            handler._json_response(403, {'ok': False, 'error': '不允许访问网络路径或非法路径'})
            return
        file_path = os.path.normpath(raw_path)
        fingerprint = str(payload.get('fingerprint') or '').strip()
        if not file_path or os.path.splitext(file_path)[1].lower() != '.pdf':
            handler._json_response(400, {'ok': False, 'error': '无效的 PDF 路径'})
            return
        saved = pdf_meta_service.remember_local_fingerprint(file_path, fingerprint, payload.get('expectedEtag'))
        handler._json_response(200, {'ok': saved})
    except Exception as e:
        handler._json_response(400, {'ok': False, 'error': str(e)})


def handle_save_pdf_meta(handler):
    try:
        raw = _read_bounded_body(handler, 64 * 1024 * 1024, allow_empty=False)
        if raw is None:
            return
        payload = json.loads(raw.decode('utf-8'))
        if not isinstance(payload, dict):
            handler._json_response(400, {'ok': False, 'error': '请求格式无效'})
            return
        target_path = str(payload.get('path') or '').strip()
        if not target_path:
            handler._json_response(400, {'ok': False, 'error': '未指定保存路径'})
            return
        if _is_unsafe_local_path(target_path):
            handler._json_response(403, {'ok': False, 'error': '不允许保存到网络路径或非法路径'})
            return
        target_path = os.path.abspath(os.path.normpath(target_path))
        if os.path.splitext(target_path)[1].lower() != '.pdf':
            handler._json_response(403, {'ok': False, 'error': '此接口只允许保存 PDF 文件'})
            return
        raw_annos = payload.get('annotations')
        if isinstance(raw_annos, (dict, list)):
            annotations_str = json.dumps(raw_annos, ensure_ascii=False)
        else:
            annotations_str = str(raw_annos or '{}')
        raw_grids = payload.get('pageGrids')
        if isinstance(raw_grids, (dict, list)):
            page_grids_str = json.dumps(raw_grids, ensure_ascii=False)
        else:
            page_grids_str = str(raw_grids or '{}')
        fingerprint = str(payload.get('fingerprint') or '')
        result = pdf_meta_service.save_pdf_meta_incremental(
            target_path, annotations_str, page_grids_str, fingerprint, payload.get('expectedEtag') or handler.headers.get('If-Match')
        )
        if result.get('ok'):
            collapsed = int(result.get('collapsed') or 0)
            if collapsed > 1:
                print(
                    f"[本地保存] 增量元数据原位保存并合并 {collapsed} 层冗余修订成功: {target_path} "
                    f"({result.get('bytes', 0)} bytes)"
                )
            else:
                print(f"[本地保存] 增量元数据原位保存成功: {target_path}")
            handler._json_response(200, {
                'ok': True,
                'incremental': True,
                'path': target_path,
                'bytes': result.get('bytes', 0),
                'etag': result.get('etag', ''),
                'collapsed': collapsed,
            })
        elif result.get('fallback'):
            handler._json_response(200, {'ok': False, 'fallback': True, 'reason': result.get('reason', '')})
        else:
            handler._json_response(500, {'ok': False, 'error': result.get('error') or '增量保存失败'})
    except pdf_meta_service.PdfVersionConflict as e:
        handler._json_response(409, {'ok': False, 'error': str(e)})
    except Exception as e:
        print(f"[本地保存] 增量保存异常: {e}")
        handler._json_response(500, {'ok': False, 'error': str(e)})


def handle_shutdown(handler):
    # 标记随请求传递，后台只关闭本次明确要求退出的阅读器标签页。
    token = ''
    try:
        length = int(handler.headers.get('Content-Length', 0))
        if length < 0 or length > 1024:
            handler._json_response(400, {'ok': False, 'error': '无效的退出请求'})
            return
        data = json.loads(handler.rfile.read(length).decode('utf-8')) if length else {}
        token = data.get('token', '') if isinstance(data, dict) else ''
        if token != '' and (not isinstance(token, str) or len(token) != 32 or any(c not in '0123456789abcdef' for c in token)):
            handler._json_response(400, {'ok': False, 'error': '无效的退出标记'})
            return
    except (ValueError, UnicodeError):
        handler._json_response(400, {'ok': False, 'error': '无效的退出请求'})
        return
    try:
        handler._shutdown_server(token)
    except Exception as e:
        print("[关闭异常]", e)

    try:
        handler._json_response(200, {'ok': True, 'message': '正在退出核心引力引擎...'})
    except (ConnectionError, OSError):
        pass
    except Exception:
        pass


def handle_chrome_devtools(handler):
    body = b'{}'
    handler.send_response(200)
    handler.send_header('Content-Type', 'application/json')
    handler.send_header('Content-Length', str(len(body)))
    handler.end_headers()
    handler.wfile.write(body)


def handle_cloud_anno_get(handler):
    try:
        parsed = urllib.parse.urlparse(handler.path)
        action = parsed.path[len('/api/cloud-anno'):].strip('/')
        query = urllib.parse.parse_qs(parsed.query)

        cfg, pending = handler._cloud_cfg_or_error()
        if pending:
            handler._json_response(200, pending)
            return

        if action in ('', 'status'):
            result = cloud_sync.handle_cloud_status(cfg, query)
            handler._json_response(200, result)
            return
        if action == 'list':
            result = cloud_sync.handle_cloud_list(cfg, query)
            handler._json_response(200, result)
            return
        if action == 'meta':
            result = cloud_sync.handle_cloud_meta(cfg, query)
            status = result.pop('status', 200) if isinstance(result, dict) else 200
            handler._json_response(status, result)
            return
        if action == 'get':
            result = cloud_sync.handle_cloud_pull(cfg, query)
            status = result.pop('status', 200) if isinstance(result, dict) else 200
            handler._json_response(status, result)
            return

        handler._json_response(404, {'ok': False, 'error': f'未知的云端接口: {action}'})
    except Exception as e:
        print(f"[云端批注库] 查询失败: {e}")
        handler._json_response(200, {'ok': False, 'error': str(e)})


def handle_pick_video(handler):
    video_service.handle_picker(handler, handler._get_dialog_lock())


def handle_formula(handler):
    formula_service.handle(handler, deepseek=handler._deepseek_vision())


def handle_cloud_anno_post(handler):
    try:
        raw = _read_bounded_body(handler, 32 * 1024 * 1024, allow_empty=True)
        if raw is None:
            return
        try:
            payload = json.loads(raw.decode('utf-8')) if raw else {}
        except Exception:
            handler._json_response(400, {'ok': False, 'error': '请求体不是合法 JSON'})
            return
        if not isinstance(payload, dict):
            handler._json_response(400, {'ok': False, 'error': '请求体必须是 JSON 对象'})
            return

        action = str(payload.get('action') or 'save').strip().lower()
        cfg, pending = handler._cloud_cfg_or_error()
        if pending:
            pending['error'] = pending.get('message')
            handler._json_response(200, pending)
            return

        if action == 'test':
            info = cloud_sync.handle_cloud_test(cfg)
            handler._json_response(200, info)
            return

        if action != 'save':
            handler._json_response(400, {'ok': False, 'error': f'未知的 action: {action}'})
            return

        result = cloud_sync.handle_cloud_save(cfg, payload)
        status = result.pop('status', 200) if isinstance(result, dict) else 200
        handler._json_response(status, result)
    except Exception as e:
        print(f"[云端批注库] 上传失败: {e}")
        handler._json_response(200, {'ok': False, 'configured': True, 'error': str(e)})


def handle_render_tikz(handler):
    post_data = _read_bounded_body(handler, 256 * 1024, allow_empty=True, plain_error=True)
    if post_data is None:
        return
    tex_code = post_data.decode('utf-8', errors='replace')

    if not tex_code.strip():
        body = '空的渲染请求'.encode('utf-8')
        handler.send_response(400)
        handler.send_header('Content-type', 'text/plain; charset=utf-8')
        handler.send_header('Content-Length', str(len(body)))
        handler.end_headers()
        handler.wfile.write(body)
        return

    parsed_query = urllib.parse.parse_qs(urllib.parse.urlsplit(handler.path).query)
    force_refresh = (
        str(handler.headers.get('X-Tikz-Refresh') or '').strip().lower() in ('1', 'true', 'yes')
        or parsed_query.get('refresh', [''])[0].strip().lower() in ('1', 'true', 'yes')
    )
    try:
        svg_base64, error = handler.render_tikz_cached(tex_code, force_refresh=force_refresh)
    except TypeError:
        svg_base64, error = handler.render_tikz_cached(tex_code)
    if svg_base64:
        body = svg_base64.encode('utf-8')
        handler.send_response(200)
        handler.send_header('Content-type', 'text/plain')
        handler.send_header('Content-Length', str(len(body)))
        handler.end_headers()
        handler.wfile.write(body)
    else:
        body = (error or 'LaTeX 编译失败').encode('utf-8')
        retryable = tikz_compiler.is_retryable_error(error)
        handler.send_response(500)
        handler.send_header('Content-type', 'text/plain; charset=utf-8')
        handler.send_header('X-Tikz-Retryable', '1' if retryable else '0')
        handler.send_header('Content-Length', str(len(body)))
        handler.end_headers()
        handler.wfile.write(body)


def handle_translate(handler):
    post_data = _read_bounded_body(handler, 256 * 1024, allow_empty=False)
    if post_data is None:
        return
    try:
        req_data = json.loads(post_data.decode('utf-8'))
        if not isinstance(req_data, dict):
            raise ValueError('not object')
    except Exception:
        handler._json_response(400, {'ok': False, 'error': '请求体解析失败'})
        return

    text = (req_data.get('text') or '').strip()
    mode = req_data.get('mode') or 'word'
    if not text:
        handler._json_response(400, {'ok': False, 'error': '文本为空'})
        return
    if mode not in ('word', 'sentence'):
        mode = 'word'

    result = handler.translate(text, mode)
    if result.get('ok'):
        handler._json_response(200, {
            'ok': True,
            'content': result['content'],
            'kind': result.get('kind') or ('word' if mode == 'word' else 'sentence'),
        })
    else:
        print("[词典] 失败: %s" % result['error'])
        handler._json_response(502, {'ok': False, 'error': result['error']})


_TYPO_LATEX_ENV_RE = re.compile(r'\\begin\{([a-zA-Z*]+)\}[\s\S]*?\\end\{\1\}')
_TYPO_MATH_RE = re.compile(r'(?<!\\)\$\$[\s\S]*?(?<!\\)\$\$|(?<!\\)\$[^$\n]+?(?<!\\)\$|\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]')
_TYPO_CMD_RE = re.compile(r'\\[A-Za-z]+')
_TYPO_TEXT_CMD_RE = re.compile(r'\\text\s*\{')
_TYPO_ASCII_WORD_RE = re.compile(r'^[A-Za-z]+$')


def _utf16_index(text, py_idx):
    return len(text[:py_idx].encode('utf-16-le')) // 2


def _extract_typo_json(raw_text):
    text = (raw_text or '').strip()
    if text.startswith('```'):
        text = re.sub(r'^```[a-zA-Z0-9_-]*\s*', '', text)
        text = re.sub(r'\s*```$', '', text).strip()
    for candidate in (text,):
        try:
            return json.loads(candidate)
        except Exception:
            pass
    for pattern in (r'\{[\s\S]*\}', r'\[[\s\S]*\]'):
        m = re.search(pattern, text)
        if m:
            try:
                return json.loads(m.group(0))
            except Exception:
                continue
    return None


def _scan_typo_latex_regions(source_text):
    """Return (math_only_ranges, cmd_ranges, text_body_ranges) in Python char offsets."""
    cmd_ranges = [(m.start(), m.end()) for m in _TYPO_CMD_RE.finditer(source_text)]
    text_body_ranges = []
    for m in _TYPO_TEXT_CMD_RE.finditer(source_text):
        depth = 1
        i = m.end()
        while i < len(source_text) and depth > 0:
            ch = source_text[i]
            if ch == '\\':
                i += 2
                continue
            if ch == '{':
                depth += 1
            elif ch == '}':
                depth -= 1
            i += 1
        body_end = max(m.end(), i - (1 if depth == 0 else 0))
        text_body_ranges.append((m.end(), body_end))

    math_ranges = []
    for regex in (_TYPO_LATEX_ENV_RE, _TYPO_MATH_RE):
        for m in regex.finditer(source_text):
            math_ranges.append((m.start(), m.end()))
    return math_ranges, cmd_ranges, text_body_ranges


def _parse_typo_check_output(raw_text, source_text):
    parsed = _extract_typo_json(raw_text)
    if parsed is None:
        return None
    if isinstance(parsed, dict):
        raw_items = None
        for key in ('issues', 'typos', 'errors'):
            if key in parsed:
                val = parsed[key]
                raw_items = [] if val is None else val
                break
        if not isinstance(raw_items, list):
            return None
    elif isinstance(parsed, list):
        raw_items = parsed
    else:
        return None

    math_ranges, cmd_ranges, text_body_ranges = _scan_typo_latex_regions(source_text)

    def overlaps(s, e, ranges):
        return any(s < re_ and e > rs for rs, re_ in ranges)

    def inside_any(s, e, ranges):
        return any(rs <= s and e <= re_ for rs, re_ in ranges)

    def in_non_prose_math(s, e):
        if not overlaps(s, e, math_ranges):
            return False
        return not inside_any(s, e, text_body_ranges)

    def slices_latex_cmd(s, e, wrong):
        if wrong.startswith('\\'):
            return False
        return overlaps(s, e, cmd_ranges)

    def iter_occurrences(haystack, needle):
        start = 0
        while True:
            idx = haystack.find(needle, start)
            if idx == -1:
                break
            yield idx
            start = idx + 1

    claimed = []
    matched = []
    for item in raw_items[:60]:
        if not isinstance(item, dict):
            continue
        wrong = str(
            item.get('wrong') or item.get('text') or item.get('original') or item.get('typo') or ''
        )
        if not wrong.strip():
            continue
        if wrong not in source_text and wrong.strip() in source_text:
            wrong = wrong.strip()
        if wrong not in source_text:
            continue
        suggestion = str(
            item.get('suggestion') or item.get('correct') or item.get('fix') or item.get('replacement') or ''
        ).strip()
        if suggestion and suggestion == wrong.strip():
            continue
        context = str(item.get('context') or '')
        if context and context not in source_text and context.strip() in source_text:
            context = context.strip()

        is_ascii_word = bool(_TYPO_ASCII_WORD_RE.fullmatch(wrong))

        def has_word_boundary(s, e):
            if not is_ascii_word:
                return True
            left_ok = (s == 0) or (not source_text[s - 1].isascii() or not source_text[s - 1].isalpha())
            right_ok = (e == len(source_text)) or (not source_text[e].isascii() or not source_text[e].isalpha())
            return left_ok and right_ok

        chosen = None

        # Tier 1: locate via provided surrounding context.
        if context and wrong in context and context in source_text:
            tier1 = []
            for ctx_idx in iter_occurrences(source_text, context):
                for rel in iter_occurrences(context, wrong):
                    s = ctx_idx + rel
                    e = s + len(wrong)
                    if not overlaps(s, e, claimed):
                        tier1.append((
                            1 if slices_latex_cmd(s, e, wrong) else 0,
                            1 if in_non_prose_math(s, e) else 0,
                            0 if has_word_boundary(s, e) else 1,
                            s,
                            e,
                        ))
            if tier1:
                tier1.sort()
                chosen = (tier1[0][3], tier1[0][4])

        # Tier 2: direct match in natural-language text (outside LaTeX math/commands).
        if chosen is None:
            tier2 = []
            for s in iter_occurrences(source_text, wrong):
                e = s + len(wrong)
                if overlaps(s, e, claimed) or slices_latex_cmd(s, e, wrong) or in_non_prose_math(s, e):
                    continue
                tier2.append((0 if has_word_boundary(s, e) else 1, s, e))
            if tier2:
                tier2.sort()
                chosen = (tier2[0][1], tier2[0][2])

        # Tier 3: fallback anywhere not slicing a LaTeX command name.
        if chosen is None:
            for s in iter_occurrences(source_text, wrong):
                e = s + len(wrong)
                if overlaps(s, e, claimed) or slices_latex_cmd(s, e, wrong):
                    continue
                if has_word_boundary(s, e):
                    chosen = (s, e)
                    break

        if chosen is None:
            continue
        s, e = chosen
        claimed.append((s, e))
        matched.append({
            'py_start': s,
            'py_end': e,
            'wrong': source_text[s:e],
            'suggestion': suggestion[:40],
        })

    matched.sort(key=lambda x: x['py_start'])
    return [
        {
            'id': f'typo-{idx + 1}',
            'start': _utf16_index(source_text, item['py_start']),
            'end': _utf16_index(source_text, item['py_end']),
            'wrong': item['wrong'],
            'suggestion': item['suggestion'],
        }
        for idx, item in enumerate(matched)
    ]


def handle_typo_check(handler):
    post_data = _read_bounded_body(handler, 256 * 1024, allow_empty=False)
    if post_data is None:
        return
    try:
        req_data = json.loads(post_data.decode('utf-8'))
        if not isinstance(req_data, dict):
            raise ValueError('not object')
    except Exception:
        handler._json_response(400, {'ok': False, 'error': '请求体解析失败'})
        return

    text = str(req_data.get('text') or '').replace('\r\n', '\n').replace('\r', '\n')
    if not text.strip():
        handler._json_response(400, {'ok': False, 'error': '文本块内容为空'})
        return
    if len(text) > 30000:
        handler._json_response(400, {'ok': False, 'error': '文本内容过长（上限 30000 字符）'})
        return

    started = time.monotonic()
    result = handler.check_typos(text)
    if not result.get('ok'):
        status = int(result.get('status') or 502)
        if status not in (400, 401, 402, 429):
            status = 502
        print("[错别字检查] 失败 (%.1fs): %s" % (time.monotonic() - started, result.get('error')))
        handler._json_response(status, {'ok': False, 'error': result.get('error') or '错别字检查失败'})
        return

    issues = _parse_typo_check_output(result.get('content', ''), text)
    if issues is None:
        print("[错别字检查] 解析失败 (%.1fs)" % (time.monotonic() - started))
        handler._json_response(502, {'ok': False, 'error': '模型返回格式无法解析，请重试'})
        return

    model_used = result.get('model') or ''
    print("[错别字检查] %s · %d 字 → %d 处疑似错字 (%.1fs)" % (
        model_used, len(text), len(issues), time.monotonic() - started
    ))
    handler._json_response(200, {
        'ok': True,
        'model': model_used,
        'issues': issues,
    })


def handle_chat(handler):
    raw = _read_bounded_body(handler, 64 * 1024 * 1024, allow_empty=False)
    if raw is None:
        return
    try:
        req_data = json.loads(raw.decode('utf-8'))
    except Exception:
        handler._json_response(400, {'ok': False, 'error': '请求体解析失败'})
        return

    if not isinstance(req_data, dict):
        handler._json_response(400, {'ok': False, 'error': '对话请求格式错误'})
        return
    messages, err = handler._validate_chat_messages(req_data.get('messages'))
    if err:
        handler._json_response(400, {'ok': False, 'error': err})
        return

    requested = req_data.get('model')
    if 'web_chat' in req_data or (isinstance(requested, str) and requested.startswith('web:')):
        # Never dispatch a failed/stale website selection to the default paid API.
        try:
            providers = dict(_chat_providers(handler))
            prompt = providers.get('chat_gemini', {}).get('prompt') or providers['chat']['prompt']
        except api_settings.ConfigError:
            from app import defaults as _defaults
            prompt = api_settings.corrected_prompt(_defaults.CHAT_SYSTEM_PROMPT)
        web_chat.handle_chat(handler, req_data, messages, prompt)
        return
    try:
        api_settings.load_document()
    except api_settings.ConfigError as exc:
        handler._json_response(503, {'ok': False, 'error': str(exc)})
        return
    cfg, model = _chat_config_for(handler, requested)
    handler._active_chat_config = cfg
    thinking = req_data.get('thinking') if isinstance(req_data.get('thinking'), bool) else None
    try:
        temperature = float(req_data.get('temperature', cfg['temperature']))
        if not math.isfinite(temperature):
            temperature = float(cfg['temperature'])
        temperature = max(0.0, min(2.0, temperature))
    except Exception:
        temperature = cfg['temperature']
    try:
        max_tokens = int(req_data.get('max_tokens', cfg['max_tokens']) or 0)
        max_tokens = max(0, min(1000000, max_tokens))
    except Exception:
        max_tokens = cfg['max_tokens']

    full = [{'role': 'system', 'content': cfg['prompt']}] + messages
    last = messages[-1]
    image_count = 0
    if isinstance(last.get('content'), list):
        image_count = sum(1 for p in last['content']
                          if isinstance(p, dict) and p.get('type') == 'image_url')
    print("[对话] %s%s 历史 %d 条 → %s" % (
        model, ('，含 %d 张图' % image_count) if image_count else '',
        len(messages), messages[-1].get('content') if isinstance(messages[-1].get('content'), str)
        else '[多模态内容]'))

    if req_data.get('stream'):
        handler._chat_stream(full, model, thinking, temperature, max_tokens)
        return

    result = handler._chat_once(full, model, thinking, temperature, max_tokens)
    if result.get('ok'):
        handler._json_response(200, result)
    else:
        print("[对话] 失败: %s" % result['error'])
        handler._json_response(502, {'ok': False, 'error': result['error']})


_GRID_BOX_RE = re.compile(r'^\s*(?:[-*•]\s*)?(?:\*\*)?\[\s*(\d{1,4})\s*,\s*(\d{1,4})\s*,\s*(\d{1,4})\s*,\s*(\d{1,4})\s*\](?:\*\*)?\s*[:：\-]?\s*(.*)$')
_GRID_IDX_RE = re.compile(r'^\s*(?:[-*•]\s*)?(?:\*\*)?(?:\\?\[\s*#?(\d+)\s*\\?\]|【\s*#?(\d+)\s*】|#(\d+))(?:\*\*)?\s*[:：\-]?\s*(.*)$')
_GRID_PLAIN_IDX_RE = re.compile(r'^\s*(\d+)\s*[:：.、)）]\s*(.+)$')


def _parse_page_grid_output(raw_text):
    text = (raw_text or '').strip()
    if text.startswith('```'):
        text = re.sub(r'^```[a-zA-Z0-9_-]*\s*', '', text)
        text = re.sub(r'\s*```$', '', text).strip()
    lines_map = {}
    boxes_list = []
    current_idx = None
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        bm = _GRID_BOX_RE.match(line)
        if bm:
            ymin, xmin, ymax, xmax = (int(bm.group(1)), int(bm.group(2)), int(bm.group(3)), int(bm.group(4)))
            content = bm.group(5).strip()
            if content:
                boxes_list.append({'box': [ymin, xmin, ymax, xmax], 'text': content})
            current_idx = None
            continue
        im = _GRID_IDX_RE.match(line)
        if im:
            idx = str(int(im.group(1) or im.group(2) or im.group(3)))
            lines_map[idx] = im.group(4).strip()
            current_idx = idx
        elif current_idx is not None and current_idx in lines_map:
            lines_map[current_idx] = (lines_map[current_idx] + ' ' + line).strip()
    if not lines_map and not boxes_list:
        for raw_line in text.splitlines():
            pm = _GRID_PLAIN_IDX_RE.match(raw_line.strip())
            if pm:
                lines_map[str(int(pm.group(1)))] = pm.group(2).strip()
    return lines_map, boxes_list


def handle_page_grid(handler):
    try:
        content_length = int(handler.headers.get('Content-Length', 0))
        if content_length <= 0 or content_length > 14 * 1024 * 1024:
            formula_service._drain_request(handler)
            handler._json_response(400, {'ok': False, 'error': '页面图片数据大小无效'})
            return
        req_data = json.loads(handler.rfile.read(content_length).decode('utf-8'))
        if not isinstance(req_data, dict):
            raise ValueError('请求格式无效')
    except Exception:
        handler._json_response(400, {'ok': False, 'error': '请求体解析失败'})
        return

    image_url = str(req_data.get('image') or '').strip()
    if not image_url.startswith(('data:image/png;base64,', 'data:image/jpeg;base64,', 'data:image/webp;base64,')):
        handler._json_response(400, {'ok': False, 'error': '需要 PNG、JPEG 或 WebP 格式的页面图片'})
        return

    try:
        line_count = max(0, min(2000, int(req_data.get('lineCount') or 0)))
    except (ValueError, TypeError):
        line_count = 0
    try:
        page_w = max(1.0, float(req_data.get('pageWidth') or 595.0))
        page_h = max(1.0, float(req_data.get('pageHeight') or 842.0))
    except (ValueError, TypeError):
        page_w, page_h = 595.0, 842.0

    cfg = handler._api_config('page_grid')
    if not str(cfg.get('api_key') or '').strip():
        handler._json_response(400, {'ok': False, 'error': '请先在 API-Manager.bat 的「页面自动分格」中配置或关联 API Key'})
        return

    base_prompt = (cfg.get('prompt') or '').strip() or api_settings.PAGE_GRID_PROMPT
    if line_count > 0:
        user_prompt = (
            f"{base_prompt}\n\n"
            f"当前页面尺寸为 {page_w:.1f}×{page_h:.1f}，图片中已标出 {line_count} 个待识别文字行框"
            f"（编号 [1] 至 [{line_count}]）。请直接快速、严格按 [1] 到 [{line_count}] 逐行输出各框内的文字内容。"
        )
    else:
        user_prompt = (
            f"{base_prompt}\n\n"
            f"当前页面尺寸为 {page_w:.1f}×{page_h:.1f}。请逐行识别页面中的全部文字，"
            f"每行严格按 [ymin, xmin, ymax, xmax] 文字内容 的格式输出（坐标为 0 至 1000 的归一化整数）。"
        )

    messages = [{
        'role': 'user',
        'content': [
            {'type': 'text', 'text': user_prompt},
            {'type': 'image_url', 'image_url': {'url': image_url}},
        ],
    }]
    handler._active_chat_config = cfg
    started = time.monotonic()
    print("[自动分格] 模型 %s · 待识别 %d 行 (%.0f×%.0f)" % (cfg['model'], line_count, page_w, page_h))
    chat_fn = getattr(handler, '_chat_once_streamed', None) or handler._chat_once
    result = chat_fn(messages, cfg['model'], None, cfg['temperature'], cfg['max_tokens'])
    if not result.get('ok'):
        print("[自动分格] 失败 (%.1fs): %s" % (time.monotonic() - started, result.get('error')))
        handler._json_response(502, {'ok': False, 'error': result.get('error') or '自动分格识别失败'})
        return

    lines_map, boxes_list = _parse_page_grid_output(result.get('content', ''))
    if line_count > 0 and not lines_map and not boxes_list:
        print("[自动分格] 解析为空 (%.1fs)" % (time.monotonic() - started))
        handler._json_response(502, {'ok': False, 'error': '模型未返回有效的编号行文本，请重试'})
        return
    print("[自动分格] 完成 %d/%d 行 (%.1fs)" % (len(lines_map) or len(boxes_list), line_count, time.monotonic() - started))
    handler._json_response(200, {
        'ok': True,
        'model': result.get('model') or cfg['model'],
        'raw': result.get('content', ''),
        'lines': lines_map,
        'boxes': boxes_list,
    })


def handle_open_folder(handler):
    try:
        post_data = _read_bounded_body(handler, 64 * 1024, allow_empty=False)
        if post_data is None:
            return
        req_data = json.loads(post_data.decode('utf-8'))
        folder_path = (req_data.get('path') or '').strip()
        if not folder_path:
            handler._json_response(400, {'ok': False, 'error': '未指定文件夹路径'})
            return
        if _is_unsafe_local_path(folder_path):
            handler._json_response(403, {'ok': False, 'error': '不允许打开网络路径或非法路径'})
            return
        folder_path = os.path.normpath(folder_path)
        if not os.path.isdir(folder_path):
            handler._json_response(400, {'ok': False, 'error': f'文件夹不存在: {folder_path}'})
            return
        if os.name == 'nt':
            import subprocess
            subprocess.Popen(['explorer.exe', folder_path], shell=False)
        else:
            os.startfile(folder_path)
        print(f"[快捷文件夹] 已在资源管理器中打开: {folder_path}")
        handler._json_response(200, {'ok': True, 'message': '已打开文件夹', 'path': folder_path})
    except Exception as e:
        print(f"[快捷文件夹] 打开失败: {e}")
        handler._json_response(500, {'ok': False, 'error': str(e)})


def handle_check_folder(handler):
    try:
        post_data = _read_bounded_body(handler, 64 * 1024, allow_empty=True)
        if post_data is None:
            return
        req_data = json.loads(post_data.decode('utf-8')) if post_data else {}
        target = (req_data.get('path') or '').strip()
        exists = bool(target) and not _is_unsafe_local_path(target) and os.path.isdir(os.path.normpath(target))
        handler._json_response(200, {'ok': True, 'exists': exists})
    except Exception as e:
        handler._json_response(500, {'ok': False, 'error': str(e)})


def handle_pick_folder(handler):
    dialog_lock = handler._get_dialog_lock()
    try:
        post_data = _read_bounded_body(handler, 64 * 1024, allow_empty=True)
        if post_data is None:
            return
        req_data = json.loads(post_data.decode('utf-8')) if post_data else {}
        initial_dir = (req_data.get('initial_dir') or '').strip()
        if _is_unsafe_local_path(initial_dir) or not os.path.isdir(initial_dir):
            initial_dir = None

        if not dialog_lock.acquire(blocking=False):
            handler._json_response(409, {'ok': False, 'error': '已有一个选择窗口正在打开，请先完成它'})
            return

        def _pick():
            try:
                from app.utils.native_dialog import pick_directory
                return pick_directory(title='选择教材所在文件夹', initial_dir=initial_dir)
            except Exception as err:
                print("弹出文件夹选择器异常:", err)
                return None

        try:
            chosen_dir = _pick()
        finally:
            dialog_lock.release()

        if chosen_dir:
            chosen_dir = os.path.normpath(chosen_dir)
            handler._json_response(200, {'ok': True, 'path': chosen_dir})
        else:
            handler._json_response(200, {'ok': False, 'cancelled': True})
    except Exception as e:
        handler._json_response(500, {'ok': False, 'error': str(e)})


def handle_pick_file(handler):
    dialog_lock = handler._get_dialog_lock()
    try:
        post_data = _read_bounded_body(handler, 64 * 1024, allow_empty=True)
        if post_data is None:
            return
        req_data = json.loads(post_data.decode('utf-8')) if post_data else {}
        folder = (req_data.get('folder') or '').strip()
        if _is_unsafe_local_path(folder):
            folder = ''
        if folder and os.path.isfile(folder):
            folder = os.path.dirname(folder)
        if not folder or not os.path.isdir(folder):
            folder = None

        if not dialog_lock.acquire(blocking=False):
            handler._json_response(409, {'ok': False, 'error': '已有一个选择窗口正在打开，请先完成它'})
            return

        def _pick_file():
            try:
                from app.utils.native_dialog import pick_open_file
                return pick_open_file(
                    title='选择要打开的 PDF 教材',
                    initial_dir=folder,
                    filetypes=[('PDF 文档', '*.pdf'), ('所有文件', '*.*')]
                )
            except Exception as err:
                print("弹出文件选择器异常:", err)
                return None

        try:
            chosen_file = _pick_file()
        finally:
            dialog_lock.release()

        if chosen_file:
            chosen_file = os.path.normpath(chosen_file)
            print(f"[快捷打开] 用户选中文件: {chosen_file}")
            handler._json_response(200, {
                'ok': True,
                'path': chosen_file,
                'name': os.path.basename(chosen_file)
            })
        else:
            handler._json_response(200, {'ok': False, 'cancelled': True})
    except Exception as e:
        handler._json_response(500, {'ok': False, 'error': str(e)})


def handle_save_file(handler):
    try:
        query = urllib.parse.parse_qs(urllib.parse.urlparse(handler.path).query)
        query_path = query.get('path', [''])[0]
        header_path = handler.headers.get('X-File-Path', '') or handler.headers.get('x-file-path', '')
        target_path = query_path or urllib.parse.unquote(header_path)
        if not target_path:
            handler._json_response(400, {'ok': False, 'error': '未指定保存路径'})
            return
        if _is_unsafe_local_path(target_path):
            handler.close_connection = True
            handler._json_response(403, {'ok': False, 'error': '不允许保存到网络路径或非法路径'})
            return
        target_path = os.path.abspath(os.path.normpath(target_path))
        if os.path.splitext(target_path)[1].lower() != '.pdf':
            handler.close_connection = True
            handler._json_response(403, {'ok': False, 'error': '此接口只允许保存 PDF 文件'})
            return
        content_length = int(handler.headers.get('Content-Length', 0))
        if content_length <= 0:
            handler._json_response(400, {'ok': False, 'error': '文件数据为空'})
            return
        if content_length > 1024 * 1024 * 1024:
            handler.close_connection = True
            handler._json_response(413, {'ok': False, 'error': '保存文件超过 1 GB 安全上限'})
            return

        fd, temp_target = tempfile.mkstemp(prefix='.reader-save-', suffix='.tmp',
                                           dir=os.path.dirname(target_path))
        try:
            remaining = content_length
            signature = b''
            with os.fdopen(fd, 'wb') as f:
                while remaining:
                    chunk = handler.rfile.read(min(64 * 1024, remaining))
                    if not chunk:
                        raise ValueError('文件上传不完整，原文件未修改')
                    if len(signature) < 5:
                        signature += chunk[:5 - len(signature)]
                    f.write(chunk)
                    remaining -= len(chunk)
                if signature != b'%PDF-':
                    raise ValueError('上传内容不是 PDF，原文件未修改')
                f.flush()
                os.fsync(f.fileno())
            os_replace = getattr(sys.modules.get('server'), 'os', os).replace
            with pdf_meta_service._get_file_op_lock(target_path):
                for delay in (0.04, 0.1, 0.2, 0.4, 0.0):
                    try:
                        pdf_meta_service.check_version(target_path, handler.headers.get('If-Match'))
                        os_replace(temp_target, target_path)
                        break
                    except OSError as exc:
                        if delay > 0 and getattr(exc, 'winerror', None) in (5, 32):
                            import time as _time
                            _time.sleep(delay)
                            continue
                        raise
                pdf_meta_service.invalidate_meta(target_path)
                st_saved = os.stat(target_path)
                saved_bytes = st_saved.st_size
                saved_etag = pdf_meta_service.file_etag(st_saved)
        except pdf_meta_service.PdfVersionConflict as e:
            handler._json_response(409, {'ok': False, 'error': str(e)})
            return
        finally:
            if os.path.exists(temp_target):
                try:
                    os.unlink(temp_target)
                except OSError:
                    pass

        print(f"[本地保存] 原位覆盖保存成功: {target_path} ({saved_bytes} bytes)")
        handler._json_response(200, {
            'ok': True,
            'message': '已成功原位保存',
            'path': target_path,
            'bytes': saved_bytes,
            'etag': saved_etag,
        })
    except Exception as e:
        print(f"[本地保存] 保存异常: {e}")
        handler._json_response(500, {'ok': False, 'error': str(e)})


GET_ROUTES = {
    '/api/bilibili/manifest': handle_bilibili_manifest,
    '/api/bilibili/media': handle_bilibili_media,
    '/api/video': handle_video,
    '/api/read-file': handle_read_file,
    '/api/pdf-meta': handle_pdf_meta_get,
    '/api/ai-config': handle_ai_config,
    '/api/windows': window_service.handle_get,
    '/.well-known/appspecific/com.chrome.devtools.json': handle_chrome_devtools,
}

POST_ROUTES = {
    '/api/bilibili': bilibili_service.handle_api,
    '/api/online-video': online_video_service.handle_resolve,
    '/api/pick-video': handle_pick_video,
    '/api/render-tikz': handle_render_tikz,
    '/api/translate': handle_translate,
    '/api/typo-check': handle_typo_check,
    '/api/chat': handle_chat,
    '/api/web-chat': web_chat.handle_action,
    '/api/web-chat/result': web_chat.handle_result,
    '/api/page-grid': handle_page_grid,
    '/api/open-folder': handle_open_folder,
    '/api/check-folder': handle_check_folder,
    '/api/pick-folder': handle_pick_folder,
    '/api/pick-file': handle_pick_file,
    '/api/pdf-meta': handle_pdf_meta_post,
    '/api/save-pdf-meta': handle_save_pdf_meta,
    '/api/save-file': handle_save_file,
    '/api/cloud-anno': handle_cloud_anno_post,
    '/api/windows': window_service.handle_post,
    '/api/shutdown': handle_shutdown,
}

_BLOCKED_PATH_PARTS = frozenset(('airtex', 'tex', '.api-manager', '.latex-manager', '.snippet-manager'))


def dispatch_get(handler):
    if not handler._allow_local_api():
        return True

    path = urllib.parse.urlsplit(handler.path).path
    parts = urllib.parse.unquote(path).replace('\\', '/').split('/')
    if any(p.lower() in _BLOCKED_PATH_PARTS for p in parts):
        handler.send_error(403)
        return True

    if path in GET_ROUTES:
        GET_ROUTES[path](handler)
        return True

    if path == '/api/cloud-anno' or path.startswith('/api/cloud-anno/'):
        handle_cloud_anno_get(handler)
        return True

    return False


def dispatch_post(handler):
    if not handler._allow_local_api():
        return True

    path = urllib.parse.urlsplit(handler.path).path
    if path in ('/api/translate', '/api/page-grid', '/api/typo-check') or path.startswith('/api/formula/'):
        try:
            api_settings.load_document()
        except api_settings.ConfigError as exc:
            handler._json_response(503, {'ok': False, 'error': str(exc)})
            return True

    if path in POST_ROUTES:
        POST_ROUTES[path](handler)
        return True

    if path.startswith('/api/formula/'):
        handle_formula(handler)
        return True

    handler.send_response(404)
    handler.send_header('Content-Length', '0')
    handler.end_headers()
    return True
