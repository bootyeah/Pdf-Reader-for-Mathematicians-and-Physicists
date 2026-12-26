"""Frame web responses over the existing SSE connection. Only the reader's
extension can operate its managed tab; the server never handles a login."""
import json
from queue import Empty, Full, Queue
import secrets
import select
import socket
import threading
import time

from .web_chat_stream import (
    Settlement, WebChatError, compose, compose_continuation, conversation_digest, extract,
)
from .web_chat_window import chat_window, forget_warm, has_live_warm

SITES = {'web:gemini': 'Gemini 网页版', 'web:aistudio': 'Google AI Studio'}
_PENDING = {}
_LOCK = threading.Lock()
_WARM_LOCK = threading.Lock()
_WARM_SESSION = {}  # {'warm_id', 'session_id', 'site', 'conv_hash'}
_MAX_IMAGES_B64 = 30 * 1024 * 1024


def choices():
    return [{'id': key, 'label': label} for key, label in SITES.items()]


def clear_warm_session(warm_id=None):
    with _WARM_LOCK:
        if warm_id is None or _WARM_SESSION.get('warm_id') == str(warm_id):
            old_id = _WARM_SESSION.get('warm_id')
            _WARM_SESSION.clear()
            if old_id:
                forget_warm(old_id)
    if warm_id is not None:
        forget_warm(warm_id)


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
    """One random request ID per stream. Buffer replies in FIFO order so async
    events (such as tab closure) are never dropped by an in-flight snapshot."""
    try:
        data = _read(handler, 8 * 1024 * 1024)
        key = data.pop('id', None)
        if not isinstance(key, str):
            raise ValueError
    except ValueError:
        handler._json_response(400, {'ok': False})
        return
    accepted = False
    with _LOCK:
        pending = _PENDING.get(key)
        if pending is not None:
            try:
                pending.put_nowait(data)
                accepted = True
            except Full:
                accepted = False
    handler._json_response(200 if accepted else 410, {'ok': accepted})


def _request(handler, key, queue, seq_box, op, **payload):
    seq_box[0] += 1
    expected_seq = seq_box[0]
    handler._sse({'bridge': {'id': key, 'seq': expected_seq, 'op': op, **payload}})
    until = time.monotonic() + (180 if op == 'prepare' else 120 if op == 'start' and payload.get('list') else 60 if op == 'start' else 25)
    while time.monotonic() < until:
        try:
            reply = queue.get(timeout=0.35)
        except Empty:
            sock = handler.connection
            try:
                if sock is not None and select.select([sock], [], [], 0)[0] and not sock.recv(1, socket.MSG_PEEK):
                    raise ConnectionAbortedError
            except (OSError, ValueError):
                raise ConnectionAbortedError
            continue
        if reply.get('error'):
            raise WebChatError(str(reply['error'])[:250])
        reply_seq = reply.get('seq')
        if reply_seq is not None and reply_seq != expected_seq:
            continue
        return reply
    raise WebChatError('等待浏览器扩展响应超时，请检查扩展和网站后重试。')


def _collect(call, token, emit, *, watch_supported=False):
    state = Settlement(token)
    sent = ''
    last_text = ''
    last_version = -1
    thinking_shown = False
    start = time.monotonic()
    changed_at = start
    next_check = start + 3
    while time.monotonic() - start < 600:
        if watch_supported:
            frame = call('watch', since=last_version, waitMs=300)
            if isinstance(frame.get('version'), int):
                last_version = frame['version']
            if frame.get('unchanged'):
                frame = dict(frame, text=last_text)
            else:
                last_text = frame.get('text', '')
        else:
            frame = call('snapshot')
            last_text = frame.get('text', '')
        now = time.monotonic()
        if not frame['hasTurn'] and not frame['busy'] and now - start > 45:
            raise WebChatError('未检测到新的网页回答，请检查账号、用量和首次使用提示。')
        if frame.get('thinking') and not sent and not thinking_shown:
            thinking_shown = True
            emit({'status': '模型正在深度思考…'})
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
                and now >= next_check and now - changed_at >= 3 and not state.last.complete):
            next_check = now + 5
            raw = extract(call('copy').get('copied', ''), token)
            if raw.complete:
                time.sleep(0.3)
                if raw == extract(call('copy').get('copied', ''), token):
                    latest = call('snapshot')
                    if (latest['done'] and not latest['busy']
                            and extract(latest['text'], token) == state.last):
                        return raw.text
        if ready:
            copied = call('copy').get('copied', '')
            if state.last.complete:
                copied_answer = extract(copied, token)
                if copied_answer.complete:
                    return copied_answer.text
                time.sleep(0.25)
                latest = call('snapshot')
                if state.update(latest, time.monotonic()):
                    return state.final(copied)
            else:
                time.sleep(0.5)
                if call('copy').get('copied', '') != copied:
                    continue
                # If the website rewrites anything during Copy, keep following it.
                time.sleep(0.25)
                latest = call('snapshot')
                if state.update(latest, time.monotonic()):
                    return state.final(copied)
        if not watch_supported:
            time.sleep(0.3)
    raise WebChatError('等待网页完整回答超时，未写入对话历史。')


def _ask(site, model, level, messages, prompt, emit, call, *, local_files=False):
    warm_id = ''
    expect_session = ''
    if len(messages) > 1:
        prefix_hash = conversation_digest(site, model, level, prompt, messages[:-1])
    else:
        prefix_hash = ''

    with _WARM_LOCK:
        warm = dict(_WARM_SESSION)
    candidate_warm = warm.get('warm_id', '')
    if candidate_warm and has_live_warm(candidate_warm):
        warm_id = candidate_warm
        if prefix_hash and warm.get('site') == site and warm.get('conv_hash') == prefix_hash:
            expect_session = warm.get('session_id', '')
    elif candidate_warm:
        clear_warm_session(candidate_warm)

    emit({'status': '正在连接 ' + SITES[site] + '…' if expect_session
          else '正在打开 ' + SITES[site] + '，确认模型和思考等级…'})

    try:
        with chat_window(call, site, expect_session=expect_session, warm_id=warm_id) as win:
            win = win or {}
            continued = bool(expect_session and win.get('continued'))
            if continued:
                text, files, token, total_b64 = compose_continuation(
                    messages[-1], local_files=local_files, return_bytes=True,
                )
                if total_b64 > _MAX_IMAGES_B64:
                    raise WebChatError('网页对话附图总量过大，请减少选页后重试。')
                result = call('prepare', model=model, level=level, text=text,
                              files=files, prompt='', continueTurn=True)
                if result.get('staleSession'):
                    continued = False
                    text, files, token, total_b64 = compose(
                        messages, local_files=local_files, return_bytes=True,
                    )
                    if total_b64 > _MAX_IMAGES_B64:
                        raise WebChatError('网页对话附图总量过大，请减少选页或清空含图片的历史。')
                    emit({'status': '正在重新打开 ' + SITES[site] + '，同步上下文…'})
                    result = call('prepare', model=model, level=level, text=text,
                                  files=files, prompt=prompt, continueTurn=False, forceReset=True)
            else:
                text, files, token, total_b64 = compose(
                    messages, local_files=local_files, return_bytes=True,
                )
                if total_b64 > _MAX_IMAGES_B64:
                    raise WebChatError('网页对话附图总量过大，请减少选页或清空含图片的历史。')
                result = call('prepare', model=model, level=level, text=text,
                              files=files, prompt=prompt, continueTurn=False)

            if not result.get('sent'):
                raise WebChatError('网页未确认已发送，请检查登录状态。')
            emit({'status': '等待网页回答…', 'model': site + ('/' + model if model else '')})
            answer = _collect(call, token, emit, watch_supported=bool(win.get('watch')))

            active_warm_id = str(win.get('warmId') or '')
            if active_warm_id:
                session_id = secrets.token_hex(12)
                committed = call('commit', sessionId=session_id)
                if committed.get('kept'):
                    win['keep_warm'] = True
                    committed_hash = conversation_digest(
                        site, model, level, prompt,
                        messages + [{'role': 'assistant', 'content': answer}],
                    )
                    with _WARM_LOCK:
                        _WARM_SESSION.clear()
                        _WARM_SESSION.update({
                            'warm_id': active_warm_id,
                            'session_id': session_id,
                            'site': site,
                            'conv_hash': committed_hash,
                        })
            return answer
    except Exception:
        clear_warm_session(warm_id or None)
        raise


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
    queue = Queue(maxsize=32)
    seq_box = [0]
    with _LOCK:
        _PENDING[key] = queue

    def call(op, **payload):
        return _request(handler, key, queue, seq_box, op, **payload)

    try:
        if messages is None:
            models = call('start', site=site, list=True).get('models')
            if not isinstance(models, list) or not models:
                raise WebChatError('网页未返回可用的模型。')
            handler._sse({'web_models': models, 'done': True})
        else:
            local_files = bool((data.get('web_chat') or {}).get('local_files'))
            if local_files:
                answer = _ask(site, model, level, messages, prompt, handler._sse, call, local_files=True)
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
        action = data.get('action')
        if action == 'release':
            clear_warm_session()
            handler._json_response(200, {'ok': True})
            return
        if action != 'models':
            raise ValueError
    except ValueError:
        handler._json_response(400, {'ok': False, 'error': '无效的网页对话操作。'})
        return
    _stream(handler, data)


def handle_chat(handler, data, messages, prompt):
    _stream(handler, data, messages, prompt)
