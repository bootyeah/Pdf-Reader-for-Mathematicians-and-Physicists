"""Frame web responses over the existing SSE connection. Only the reader's
extension can operate its newly created tab; the server never handles a login."""
import json
from queue import Empty, Queue
import secrets
import select
import socket
import threading
import time

from .web_chat_stream import Settlement, WebChatError, compose, extract
from .web_chat_window import chat_window

SITES = {'web:gemini': 'Gemini 网页版', 'web:aistudio': 'Google AI Studio'}
_PENDING = {}
_LOCK = threading.Lock()


def choices():
    return [{'id': key, 'label': label} for key, label in SITES.items()]


def _validate(data):
    site = data.get('model')
    options = data.get('web_chat', {})
    if not isinstance(site, str) or site not in SITES or not isinstance(options, dict):
        raise WebChatError('未知的网页对话来源。')
    model = options.get('model', '')
    level = options.get('thinking', '')
    if (not isinstance(model, str) or len(model) > 100 or not isinstance(level, str)
            or level not in ('', 'minimal', 'low', 'medium', 'high', 'xhigh')):
        raise WebChatError('网页模型或思考等级无效。')
    return site, model, level


def _read(handler, limit):
    size = int(handler.headers.get('Content-Length', 0))
    if not 0 < size <= limit or handler.headers.get_content_type() != 'application/json':
        raise ValueError
    body = json.loads(handler.rfile.read(size))
    if not isinstance(body, dict):
        raise ValueError
    return body


def handle_result(handler):
    """One random request ID per conversation. Never reuse a cancelled queue."""
    try:
        data = _read(handler, 8 * 1024 * 1024)
        key = data.pop('id', None)
        if not isinstance(key, str):
            raise ValueError
    except ValueError:
        handler._json_response(400, {'ok': False})
        return
    with _LOCK:
        pending = _PENDING.get(key)
        if pending is not None and pending.empty():
            pending.put_nowait(data)
        else:
            pending = None
    handler._json_response(200 if pending else 410, {'ok': bool(pending)})


def _request(handler, key, queue, op, **payload):
    handler._sse({'bridge': {'id': key, 'op': op, **payload}})
    until = time.monotonic() + (180 if op == 'prepare' else 60 if op == 'start' else 25)
    while time.monotonic() < until:
        try:
            reply = queue.get(timeout=0.4)
        except Empty:
            sock = handler.connection
            if select.select([sock], [], [], 0)[0] and not sock.recv(1, socket.MSG_PEEK):
                raise ConnectionAbortedError
            continue
        if reply.get('error'):
            raise WebChatError(str(reply['error'])[:250])
        return reply
    raise WebChatError('等待浏览器扩展响应超时，请检查扩展和网站后重试。')


def _collect(call, token, emit):
    state = Settlement(token)
    sent = ''
    start = time.monotonic()
    changed_at = start
    next_check = start + 5
    while time.monotonic() - start < 600:
        frame = call('snapshot')
        now = time.monotonic()
        if not frame['hasTurn'] and not frame['busy'] and now - start > 45:
            raise WebChatError('未检测到新的网页回答，请检查账号、用量和首次使用提示。')
        ready = state.update(frame, now)
        preview = state.last.text
        if preview and preview != sent:
            changed_at = now
            emit({'delta': preview[len(sent):]} if preview.startswith(sent) else {'snapshot': preview})
            sent = preview
        # Rendering can pause while the site's own copy already holds the full
        # response. In that case require two identical, independently framed reads.
        if (not ready and not frame['busy'] and frame['done']
                and (state.saw_frame or frame.get('visible') is False)
                and now >= next_check and now - changed_at >= 5 and not state.last.complete):
            next_check = now + 10
            raw = extract(call('copy').get('copied', ''), token)
            if raw.complete:
                time.sleep(0.6)
                if raw == extract(call('copy').get('copied', ''), token):
                    latest = call('snapshot')
                    if (latest['done'] and not latest['busy']
                            and extract(latest['text'], token) == state.last):
                        return raw.text
        if ready:
            copied = call('copy').get('copied', '')
            if not state.last.complete:
                time.sleep(1)
                if call('copy').get('copied', '') != copied:
                    continue
            # If the website rewrites anything during Copy, keep following it.
            time.sleep(0.35)
            latest = call('snapshot')
            if state.update(latest, time.monotonic()):
                return state.final(copied)
        time.sleep(0.3)
    raise WebChatError('等待网页完整回答超时，未写入对话历史。')


def _ask(site, model, level, messages, prompt, emit, call):
    text, files, token = compose(messages)
    # Chromium extension messages must fit with their base64 and JSON overhead.
    if sum(len(f['data']) for f in files) > 58 * 1024 * 1024:
        raise WebChatError('网页对话附图总量过大，请减少选页或清空含图片的历史。')
    emit({'status': '正在打开 ' + SITES[site] + '，确认模型和思考等级…'})
    with chat_window(call, site):
        result = call('prepare', model=model, level=level, text=text, files=files, prompt=prompt)
        if not result.get('sent'):
            raise WebChatError('网页未确认已发送，请检查登录状态。')
        emit({'status': '等待网页回答…', 'model': site + ('/' + model if model else '')})
        return _collect(call, token, emit)


def _stream(handler, data, messages=None, prompt=''):
    try:
        site, model, level = _validate(data)
        if not data.get('stream'):
            raise WebChatError('网页对话需要在装有阅读器扩展的浏览器中流式使用。')
    except WebChatError as exc:
        handler._json_response(400, {'ok': False, 'error': str(exc)})
        return
    handler.send_response(200)
    handler.send_header('Content-Type', 'text/event-stream; charset=utf-8')
    handler.send_header('Cache-Control', 'no-store')
    handler.end_headers()
    key = secrets.token_hex(16)
    queue = Queue(maxsize=1)
    with _LOCK:
        _PENDING[key] = queue

    def call(op, **payload):
        return _request(handler, key, queue, op, **payload)

    try:
        if messages is None:
            models = call('start', site=site, list=True).get('models')
            if not isinstance(models, list) or not models:
                raise WebChatError('网页未返回可用的模型。')
            handler._sse({'web_models': models, 'done': True})
        else:
            answer = _ask(site, model, level, messages, prompt, handler._sse, call)
            handler._sse({'snapshot': answer, 'done': True})
    except ConnectionError:
        handler.close_connection = True
    except Exception as exc:
        error = str(exc) if isinstance(exc, WebChatError) else '网页回答格式异常，未记录为完整回答。'
        handler._sse({'error': error})
    finally:
        with _LOCK:
            _PENDING.pop(key, None)


def handle_action(handler):
    try:
        data = _read(handler, 4096)
        if data.get('action') != 'models':
            raise ValueError
    except ValueError:
        handler._json_response(400, {'ok': False, 'error': '无效的网页对话操作。'})
        return
    _stream(handler, data)


def handle_chat(handler, data, messages, prompt):
    _stream(handler, data, messages, prompt)
