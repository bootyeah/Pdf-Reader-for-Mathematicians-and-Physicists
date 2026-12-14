"""Web chat transport. A website can rewrite earlier paragraphs while streaming."""
import base64
import binascii
import hashlib
import json
import re
import secrets
from dataclasses import dataclass


class WebChatError(Exception):
    """An actionable message safe to display in the reader."""


_IMAGE = re.compile(r'data:image/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/=]+)', re.I)
_INLINE_CODE = re.compile(r'`[^`\n]+`')
_MARKER_WRAP_ONLY = re.compile(r'^[`*_ \t]*$')


def image_ref(data):
    """Stable short reference used when the browser keeps image bytes locally."""
    return f'{len(data)}:{data[:24]}:{data[-24:]}'


def conversation_digest(site, model, level, prompt, messages):
    """Deterministic fingerprint for verifying exact multi-turn continuation."""
    canonical = []
    for msg in messages:
        content = msg['content']
        if isinstance(content, str):
            canonical.append((msg['role'], content))
        else:
            parts = []
            for part in content:
                if part['type'] == 'text':
                    parts.append(('t', part['text']))
                else:
                    url = part['image_url']['url']
                    parts.append(('i', hashlib.sha256(url.encode('ascii', 'ignore')).hexdigest()[:24]))
            canonical.append((msg['role'], parts))
    blob = json.dumps([site, model, level, prompt, canonical], ensure_ascii=False, separators=(',', ':'))
    return hashlib.sha256(blob.encode('utf-8')).hexdigest()


def _extract_images(content, files, *, max_images=8, limit_error='', local_files=False):
    text = []
    raw_bytes = 0
    if isinstance(content, str):
        text.append(content)
        return text, raw_bytes
    for part in content:
        if part['type'] == 'text':
            text.append(part['text'])
            continue
        match = _IMAGE.fullmatch(part['image_url']['url'])
        if not match:
            raise WebChatError('网页对话只接受粘贴的图片和 PDF 选页，不支持外部图片地址。')
        if len(files) >= max_images:
            raise WebChatError(limit_error or '网页对话的本轮和历史图片合计超过 8 张，请清空对话后重新选页。')
        kind, data = match.groups()
        try:
            base64.b64decode(data, validate=True)
        except binascii.Error:
            raise WebChatError('图片数据不完整，请重新添加图片。') from None
        raw_bytes += len(data)
        name = f'reader-{len(files) + 1:02}.{kind.lower()}'
        entry = {'name': name, 'mimeType': 'image/' + kind.lower()}
        if local_files:
            entry['ref'] = image_ref(data)
        else:
            entry['data'] = data
        files.append(entry)
        text.append(f'[附图 {len(files)}，{name}]')
    return text, raw_bytes


def _framing_lines(token, *, continuation=False):
    lead = ('请继续结合以上上下文直接输出 Markdown 正文，保留公式与 TikZ 围栏。'
            if continuation else '请直接输出 Markdown 正文，保留公式与 TikZ 围栏。')
    return (
        f'\n【阅读器传输格式】{lead}'
        '在正文前后各加一行独立的纯文本标记，方便阅读器校验完整性。'
        '标记必须单独成行，不要与代码块围栏写在同一行，也不加引号、空格或其他格式。',
        f'第一行必须是 RDRBEGIN{token}',
        f'正文和所有代码块全部结束后，另起最后一行必须是 RDREND{token}',
    )


def compose(messages, *, local_files=False, return_bytes=False):
    """Replay only visible history on a fresh page, including pictures in reading order."""
    token = secrets.token_hex(5).upper()
    files = []
    total_b64 = 0
    lines = ['以下是阅读器对话。请根据上下文，只回答最后一条用户消息。']
    for msg in messages:
        text, size = _extract_images(msg['content'], files, local_files=local_files)
        total_b64 += size
        lines.append('\n【用户】' if msg['role'] == 'user' else '\n【助手】')
        lines.extend(text)
    lines.extend(_framing_lines(token, continuation=False))
    joined = '\n'.join(lines)
    if return_bytes:
        return joined, files, token, total_b64
    return joined, files, token


def compose_continuation(message, *, local_files=False, return_bytes=False):
    """Send only the new user turn into an already-warm, verified web conversation."""
    token = secrets.token_hex(5).upper()
    files = []
    text, total_b64 = _extract_images(
        message['content'], files,
        limit_error='单条消息最多携带 8 张图片，请减少选页后重试。',
        local_files=local_files,
    )
    lines = list(text)
    lines.extend(_framing_lines(token, continuation=True))
    joined = '\n'.join(lines)
    if return_bytes:
        return joined, files, token, total_b64
    return joined, files, token


@dataclass(frozen=True)
class Answer:
    text: str
    started: bool
    ended: bool

    @property
    def complete(self):
        return self.started and self.ended and bool(self.text) and not incomplete_code(self.text)


def extract(raw, token):
    """Remove only this turn's frame, including a partially streamed closing marker."""
    text = raw.replace('\r\n', '\n').replace('\u200b', '').strip()
    start, end = 'RDRBEGIN' + token, 'RDREND' + token
    # Sites sometimes wrap a standalone marker in inline Markdown.
    text, began, rest = text.partition(start)
    if began:
        first_line, sep, remainder = rest.partition('\n')
        if _MARKER_WRAP_ONLY.match(first_line) and '```' not in first_line:
            text = remainder.lstrip('\n') if sep else ''
        else:
            text = rest.lstrip(' \t').lstrip('\n')
    text, ended, _ = text.partition(end)
    if ended:
        head, sep, trailing = text.rpartition('\n')
        if sep and _MARKER_WRAP_ONLY.match(trailing) and '```' not in trailing:
            text = head
        elif not sep and _MARKER_WRAP_ONLY.match(trailing) and '```' not in trailing:
            text = ''
        else:
            text = text.rstrip(' \t')
    else:
        tail = text.split('\n')[-1].strip('`*_ \t')
        # Require at least 3 chars ('RDR') so real answers ending in 'R' or 'RD' are never clipped.
        if len(tail) >= 3 and (end.startswith(tail) or start.startswith(tail)):
            text = text.rpartition('\n')[0]
    return Answer(text.strip(), bool(began), bool(ended))


def incomplete_code(text):
    if len(re.findall(r'(?m)^\s*```', text)) % 2:
        return True
    cleaned = _INLINE_CODE.sub('', text)
    for env in ('tikzpicture', 'tikzcd', 'axis', 'circuitikz', 'forest'):
        if cleaned.count('\\begin{%s}' % env) > cleaned.count('\\end{%s}' % env):
            return True
    return False


class Settlement:
    """Wait for the *answer*, independently of a premature Stop → Send transition."""

    def __init__(self, token):
        self.token = token
        self.last = Answer('', False, False)
        self.since = None
        self.saw_frame = False
        self.saw_busy = False
        self.last_done = False

    def update(self, snapshot, now):
        answer = extract(snapshot['text'], self.token)
        self.saw_frame |= answer.started
        self.saw_busy |= snapshot['busy']
        changed = answer != self.last or snapshot['done'] != self.last_done
        self.last, self.last_done = answer, snapshot['done']
        if snapshot['busy'] or not answer.text or (not answer.ended and snapshot.get('visible') is False):
            self.since = None
            return False
        if changed or self.since is None:
            self.since = now
        quiet = now - self.since
        # A long answer can be virtualized. If the start was present but has
        # scrolled out of the DOM, only a full Markdown copy can complete it.
        if answer.complete:
            return quiet >= (0.45 if snapshot['done'] else 1.2)
        # No sentinel: give long pauses, tool phases and late syntax highlighting
        # extra time. Never promote a visibly truncated frame to completed history.
        if self.saw_frame or incomplete_code(answer.text):
            if quiet >= 90 and (snapshot['done'] or self.saw_busy):
                raise WebChatError('网页回答缺少起止标记或代码未闭合，已保留预览，未写入对话历史。请重试。')
            return False
        return quiet >= 10 and (snapshot['done'] or (self.saw_busy and snapshot['ready']))

    def final(self, copied):
        """Use the site's own Markdown only if it belongs to the complete turn."""
        answer = extract(copied, self.token)
        if answer.complete:
            return answer.text
        if self.last.complete:
            return self.last.text
        if not self.saw_frame and not answer.started and not incomplete_code(self.last.text):
            # Even without framing, never replace the preview with a short/stale copy.
            def plain(text):
                return ''.join(c for c in text if c.isalnum())
            preview, source = plain(self.last.text), plain(answer.text)
            if (preview and source and not incomplete_code(answer.text)
                    and ((len(preview) >= 12 and source.startswith(preview)) or
                         (source.endswith(preview[-30:]) and len(source) >= len(preview) * 0.9))):
                return answer.text
            return self.last.text
        raise WebChatError('网页返回的内容不完整，已保留预览，请重试。')
