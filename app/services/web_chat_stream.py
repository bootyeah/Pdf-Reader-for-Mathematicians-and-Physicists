"""Web chat transport. A website can rewrite earlier paragraphs while streaming."""
import base64
import binascii
import re
import secrets
from dataclasses import dataclass


class WebChatError(Exception):
    """An actionable message safe to display in the reader."""


_IMAGE = re.compile(r'data:image/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/=]+)', re.I)


def compose(messages):
    """Replay only visible history on a fresh page, including pictures in reading order."""
    token = secrets.token_hex(5).upper()
    files = []
    lines = ['以下是阅读器对话。请根据上下文，只回答最后一条用户消息。']
    for msg in messages:
        content = msg['content']
        text = []
        if isinstance(content, str):
            text.append(content)
        else:
            for part in content:
                if part['type'] == 'text':
                    text.append(part['text'])
                    continue
                match = _IMAGE.fullmatch(part['image_url']['url'])
                if not match:
                    raise WebChatError('网页对话只接受粘贴的图片和 PDF 选页，不支持外部图片地址。')
                if len(files) >= 8:
                    raise WebChatError('网页对话的本轮和历史图片合计超过 8 张，请清空对话后重新选页。')
                kind, data = match.groups()
                try:
                    base64.b64decode(data, validate=True)
                except binascii.Error:
                    raise WebChatError('图片数据不完整，请重新添加图片。') from None
                name = f'reader-{len(files) + 1:02}.{kind.lower()}'
                files.append({'name': name, 'mimeType': 'image/' + kind.lower(), 'data': data})
                text.append(f'[附图 {len(files)}，{name}]')
        lines.append('\n【用户】' if msg['role'] == 'user' else '\n【助手】')
        lines.extend(text)
    lines.extend((
        '\n【阅读器传输格式】请直接输出 Markdown 正文，保留公式与 TikZ 围栏。'
        '在正文前后各加一行独立的纯文本标记，方便阅读器校验完整性。标记不加引号、空格、代码围栏或其他格式。',
        f'第一行必须是 RDRBEGIN{token}',
        f'正文和所有代码块全部结束后，最后一行必须是 RDREND{token}',
    ))
    return '\n'.join(lines), files, token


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
        text = rest.lstrip('`*_ \t').lstrip('\n')
    text, ended, _ = text.partition(end)
    if ended:
        text = text.rstrip('`*_ \t')
    else:
        tail = text.split('\n')[-1].strip('`*_ \t')
        if tail and (end.startswith(tail) or start.startswith(tail)):
            text = text.rpartition('\n')[0]
    return Answer(text.strip(), bool(began), bool(ended))


def incomplete_code(text):
    if len(re.findall(r'(?m)^\s*```', text)) % 2:
        return True
    for env in ('tikzpicture', 'tikzcd', 'axis', 'circuitikz', 'forest'):
        if text.count('\\begin{%s}' % env) > text.count('\\end{%s}' % env):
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
            return quiet >= 1.4
        # No sentinel: give long pauses, tool phases and late syntax highlighting
        # extra time. Never promote a visibly truncated frame to completed history.
        if self.saw_frame or incomplete_code(answer.text):
            if quiet >= 90 and (snapshot['done'] or self.saw_busy):
                raise WebChatError('网页回答缺少起止标记或代码未闭合，已保留预览，未写入对话历史。请重试。')
            return False
        return quiet >= 12 and (snapshot['done'] or (self.saw_busy and snapshot['ready']))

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
