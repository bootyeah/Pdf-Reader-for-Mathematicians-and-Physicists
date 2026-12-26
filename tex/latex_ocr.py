# -*- coding: utf-8 -*-
"""LaTeX 公式识图后端核心逻辑（供阅读器 formula_bridge 桥接调用）。"""
import base64
import io
import json
import logging
import logging.handlers
import os
import re
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request

from PIL import Image

APP_DIR = os.path.dirname(os.path.abspath(__file__))
if os.path.dirname(APP_DIR) not in sys.path:
    sys.path.insert(0, os.path.dirname(APP_DIR))
import api_settings
CONFIG_PATH = os.path.join(APP_DIR, "config.json")
LOG_PATH = os.path.join(APP_DIR, "latex_ocr.log")
NOT_FOUND_TEXT = "未检测到公式"

DEFAULT_CONFIG = {
    "api_key": "",
    # 智谱开放平台 OpenAI 兼容接口；换成其它兼容服务只需改 base_url 和 model
    "base_url": "https://open.bigmodel.cn/api/paas/v4",
    "model": "glm-4.6v-flash",
    # 降级备用模型：主模型遇到 429 拥堵（如错误码 1305 平台过载）时自动改用它。
    # 留空 = 关闭自动降级。
    "fallback_model": "glm-4v-flash",
    "prompt": (
        "你是一个精准的数学公式、交换图与文本 LaTeX/TikZ 识别专家。请准确识别图片中的内容，并转换为可直接用 KaTeX 或本地 TikZ 渲染的代码。\n"
        "要求：\n"
        "1. 简单的单行公式使用 $...$ 包围（例如 $E=mc^2$）。\n"
        "2. 独立公式、大型算式、矩阵、积分、求和、分段函数等使用 $$...$$ 包围（例如 $$\\int_0^1 x^2\\,dx$$）。\n"
        "3. 多行公式、推导链、方程组或上下对齐的映射定义，必须合并在同一个 $$\\begin{aligned} ... \\end{aligned}$$ 环境中，用 & 指定纵向对齐点、用 \\\\ 换行，严禁拆成多个连续的 $$...$$（例如映射定义写作：\n"
        "$$\\begin{aligned}\n"
        "f : X &\\to Y \\\\\n"
        "x &\\mapsto y\n"
        "\\end{aligned}$$）。\n"
        "4. 若图片包含交换图（节点与箭头组成的交换图表，含斜向/弯曲/双箭头或标签），直接输出标准的 \\begin{tikzcd} ... \\end{tikzcd} 代码（使用 \\arrow[r, \"f\"]、\\arrow[d, \"g\"'] 等标准 tikz-cd 语法，支持数学符号与中文标签）；若是其他几何/函数/框图等二维图形，直接输出 \\begin{tikzpicture} ... \\end{tikzpicture} 代码。TikZ 环境直接裸写，绝不要用 $ / $$ 包裹，绝不要写 \\documentclass、\\usepackage、\\begin{document} 等导言区。\n"
        "5. 若图片中同时包含普通文字和公式，普通文字保持正文，仅将数学部分用 $ 或 $$ 包围，不要把中文或整句放进数学环境。\n"
        "6. 严禁使用 \\[ \\]、\\( \\) 或 equation 环境包裹，不要输出 Markdown 代码块围栏，不要解释或添加任何多余文字。\n"
        "7. 如果图片中没有可识别的公式或图形，只输出：未检测到公式"
    ),
    "proxy": "",
    "temperature": None,
    "timeout": 60,
    "max_side": 2048,  # 图片最长边超过该像素值时等比缩小后再上传
}


_log_lock = threading.Lock()
_log_handler = None
_log_handler_path = None
_config_cache_lock = threading.Lock()
_config_cache = None  # (norm_path, st_mtime_ns, st_size, raw_dict)


def log(msg):
    global _log_handler, _log_handler_path
    try:
        with _log_lock:
            target = os.path.abspath(LOG_PATH)
            if _log_handler is None or _log_handler_path != target:
                if _log_handler is not None:
                    try:
                        _log_handler.close()
                    except Exception:
                        pass
                _log_handler = logging.handlers.RotatingFileHandler(
                    target, maxBytes=1_000_000, backupCount=2, encoding="utf-8", delay=True
                )
                _log_handler.setFormatter(logging.Formatter("%(asctime)s %(message)s", "%Y-%m-%d %H:%M:%S"))
                _log_handler_path = target
            record = logging.LogRecord("latex_ocr", logging.INFO, "", 0, str(msg), (), None)
            _log_handler.emit(record)
    except Exception:
        pass


def load_config():
    global _config_cache
    cfg = dict(DEFAULT_CONFIG)
    if os.path.exists(CONFIG_PATH):
        try:
            st = os.stat(CONFIG_PATH)
            key = os.path.normcase(os.path.abspath(CONFIG_PATH))
            user = None
            with _config_cache_lock:
                if _config_cache and _config_cache[0] == key and _config_cache[1] == st.st_mtime_ns and _config_cache[2] == st.st_size:
                    user = dict(_config_cache[3])
            if user is None:
                with open(CONFIG_PATH, "r", encoding="utf-8-sig") as f:
                    parsed = json.load(f)
                if isinstance(parsed, dict):
                    with _config_cache_lock:
                        _config_cache = (key, st.st_mtime_ns, st.st_size, dict(parsed))
                    user = parsed
            if isinstance(user, dict):
                cfg.update({k: v for k, v in user.items() if k in cfg})
        except Exception as exc:
            log("config.json 解析失败，已使用默认配置：" + str(exc))
    else:
        with _config_cache_lock:
            _config_cache = None
    return cfg


def save_config(cfg):
    global _config_cache
    tmp_name = None
    try:
        parent = os.path.dirname(os.path.abspath(CONFIG_PATH)) or "."
        os.makedirs(parent, exist_ok=True)
        fd, tmp_name = tempfile.mkstemp(prefix=".tex-cfg-", suffix=".tmp", dir=parent)
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
            json.dump(cfg, f, ensure_ascii=False, indent=2)
            f.write("\n")
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_name, CONFIG_PATH)
        tmp_name = None
        with _config_cache_lock:
            _config_cache = None
    except Exception as exc:
        log("保存配置失败：" + str(exc))
    finally:
        if tmp_name and os.path.exists(tmp_name):
            try:
                os.unlink(tmp_name)
            except OSError:
                pass


def prepare_image(cfg, img):
    """把 PIL 图片转成接口需要的 base64 字符串（超长边等比缩小；PNG 超过 2 MiB 时自动转高质量 JPEG 提速降带宽）。"""
    max_side = int(cfg.get("max_side", 4096) or 4096)
    w, h = img.size
    if max(w, h) > max_side:
        scale = max_side / float(max(w, h))
        img = img.resize((max(1, int(w * scale)), max(1, int(h * scale))),
                         Image.LANCZOS)
    rgb = img.convert("RGB")
    buf = io.BytesIO()
    rgb.save(buf, format="PNG")
    raw = buf.getvalue()
    if len(raw) > 2 * 1024 * 1024:
        jbuf = io.BytesIO()
        rgb.save(jbuf, format="JPEG", quality=92, optimize=True)
        jraw = jbuf.getvalue()
        if len(jraw) < len(raw):
            return "data:image/jpeg;base64," + base64.b64encode(jraw).decode("ascii")
    return base64.b64encode(raw).decode("ascii")


class ApiError(RuntimeError):
    """带 HTTP 状态码与业务错误码的接口异常，便于判断是否该降级。"""

    def __init__(self, message, http_status=0, code=""):
        super().__init__(message)
        self.http_status = http_status
        self.code = code


CancelledError = api_settings.CancelledError
CancelToken = api_settings.CancelToken


def _post_chat(cfg, img_b64, model, is_fallback=False, prompt=None, cancel_token=None):
    """按指定模型发一次 chat/completions 请求。"""
    if cancel_token is not None:
        cancel_token.raise_if_cancelled()
    url = api_settings.completion_url(str(cfg.get("base_url", "")))
    text_prompt = cfg.get("prompt", "") if prompt is None else prompt
    img_url = img_b64 if str(img_b64).startswith("data:image/") else ("data:image/png;base64," + img_b64)
    payload = {
        "model": model,
        "stream": False,
        "messages": [
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": text_prompt},
                    {"type": "image_url",
                     "image_url": {"url": img_url}},
                ],
            }
        ],
        "temperature": cfg.get("temperature", 0.2),
        # GLM-4.6V 系列支持思考模式，识图不需要推理链：显式关闭，
        # 避免推理内容混进 LaTeX 结果，同时减少等待时间。
        "thinking": {"type": "disabled"},
    }
    api_settings.apply_parameters(payload, cfg, model=model, allow_fallback=is_fallback)
    req = urllib.request.Request(
        url,
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "Authorization": "Bearer " + str(cfg.get("api_key", "")).strip(),
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        },
        method="POST",
    )
    # Shared transport supports direct, system and explicitly configured proxies.
    try:
        if cancel_token is not None:
            try:
                cm = api_settings.open_request(req, cfg, cancel_token=cancel_token)
            except TypeError:
                cm = api_settings.open_request(req, cfg)
        else:
            cm = api_settings.open_request(req, cfg)
        with cm as resp:
            if cancel_token is not None:
                cancel_token.raise_if_cancelled()
            raw_bytes = resp.read(8 * 1024 * 1024 + 1)
            if len(raw_bytes) > 8 * 1024 * 1024:
                raise RuntimeError("模型返回内容过大")
            if cancel_token is not None:
                cancel_token.raise_if_cancelled()
            data = json.loads(raw_bytes.decode("utf-8"))
    except CancelledError:
        raise
    except urllib.error.HTTPError as exc:
        if cancel_token is not None and cancel_token.is_cancelled:
            raise CancelledError("已取消识别") from exc
        detail = ""
        code = ""
        raw_err = ""
        try:
            raw_err = exc.read(512 * 1024).decode("utf-8", errors="replace")
        except Exception:
            raw_err = ""
        if raw_err:
            try:
                body = json.loads(raw_err)
                if isinstance(body, list) and body and isinstance(body[0], dict):
                    body = body[0]
                if isinstance(body, dict):
                    err_obj = body.get("error") if isinstance(body.get("error"), dict) else {}
                    detail = err_obj.get("message", "") or body.get("message", "") or str(body)
                    code = str(err_obj.get("code", ""))
                else:
                    detail = str(body)
            except Exception:
                detail = raw_err.strip()
        detail = api_settings.redact(detail or exc.reason, cfg)[:600]
        raise ApiError(f"HTTP {exc.code}: {detail}",
                       http_status=exc.code, code=code)
    except Exception as exc:
        if cancel_token is not None and cancel_token.is_cancelled:
            raise CancelledError("已取消识别") from exc
        raise RuntimeError(f"网络请求失败：{api_settings.redact(str(exc), cfg)}")
    try:
        content = api_settings.protocol.completion_text(data, allow_empty=True)
        return content.strip(), data.get("model", "")
    except ValueError as exc:
        raise RuntimeError(str(exc)) from exc


def call_api(cfg, img_b64, prompt=None, logger=None, cancel_token=None):
    """调用 OpenAI 兼容的 chat/completions 视觉接口。

    主模型遇到拥堵（HTTP 429，例如错误码 1305「该模型当前访问量过大」、
    1302 账户速率限制）时，自动改用 cfg["fallback_model"] 重试一次，
    使识别不因平台过载而失败。fallback_model 留空则关闭自动降级。
    """
    model = cfg.get("model", "")
    emit = logger or log
    try:
        return _post_chat(cfg, img_b64, model, prompt=prompt, cancel_token=cancel_token)
    except ApiError as exc:
        if cancel_token is not None:
            cancel_token.raise_if_cancelled()
        fallback = str(cfg.get("fallback_model", "") or "").strip()
        if not fallback or fallback == model or not _is_overload(exc):
            raise
        emit(f"主模型 {model} 拥堵（{exc}），自动降级到 {fallback} 重试")
        if cancel_token is not None:
            if cancel_token.wait(0.4):
                raise CancelledError("已取消识别")
        else:
            time.sleep(0.4)  # 官方建议增加重试间隔，避免立即高频重试
        retry_cfg = dict(cfg, model=fallback)
        return _post_chat(retry_cfg, img_b64, fallback, is_fallback=True, prompt=prompt, cancel_token=cancel_token)


def _is_overload(exc):
    """暂时限流或服务故障可重试一次；参数、鉴权、额度错误不重试。"""
    return api_settings.protocol.retryable_overload(exc.http_status, exc.code, str(exc))


_FENCE_RE = re.compile(r"^```[a-zA-Z0-9_-]*[ \t]*\r?\n?([\s\S]*?)\r?\n?```$")
_EQUATION_ENV_RE = re.compile(r"\\begin\{equation\*?\}([\s\S]*?)\\end\{equation\*?\}")
_MATH_SPAN_RE = re.compile(r"\$\$[\s\S]+?\$\$|(?<!\\)\$(?!\s)(?:\\.|[^$\\\n])+?(?<!\\)\$")
_TIKZ_ENV_PATTERN = r"tikzpicture|tikzcd|circuitikz|forest|smartdiagram"
_TIKZ_BLOCK_RE = re.compile(rf"\\begin\{{({_TIKZ_ENV_PATTERN})\}}[\s\S]*?\\end\{{\1\}}")
_FENCED_TIKZ_RE = re.compile(
    rf"```(?:tikz|latex|tex)?[ \t]*\r?\n?([\s\S]*?\\begin\{{({_TIKZ_ENV_PATTERN})\}}[\s\S]*?\\end\{{\2\}}[\s\S]*?)\r?\n?```"
)
_WRAPPED_TIKZ_RE = re.compile(
    rf"(?:\$\$|\$|\\\[|\\\()[ \t]*\r?\n?(\\begin\{{({_TIKZ_ENV_PATTERN})\}}[\s\S]*?\\end\{{\2\}})\r?\n?[ \t]*(?:\$\$|\$|\\\]|\\\))"
)
_DOC_WRAP_RE = re.compile(r"\\documentclass[\s\S]*?\\begin\{document\}\s*([\s\S]*?)\s*\\end\{document\}")
_ALIGN_ENV_RE = re.compile(r"\\begin\{(align\*?|aligned|gather\*?|gathered|cases)\}([\s\S]*?)\\end\{\1\}")
_ALIGN_INSIDE_MATH_RE = re.compile(r"\\begin\{(align\*?|gather\*?)\}([\s\S]*?)\\end\{\1\}")


def has_tikz_block(text):
    """判断文本中是否包含可由本地 LaTeX 引擎渲染的 TikZ 图形环境。"""
    return bool(_TIKZ_BLOCK_RE.search(text or ""))


def _unwrap_tikz_wrappers(text):
    """移除模型偶尔附在 TikZ 图形外的代码块围栏、导言区或 $$/\\[\\] 数学定界符。"""
    out = text
    out = _FENCED_TIKZ_RE.sub(lambda m: m.group(1).strip(), out)
    if _TIKZ_BLOCK_RE.search(out):
        out = _DOC_WRAP_RE.sub(
            lambda m: m.group(1).strip() if _TIKZ_BLOCK_RE.search(m.group(1)) else m.group(0),
            out,
        )
        out = _WRAPPED_TIKZ_RE.sub(lambda m: m.group(1), out)
    return out


def _protect_tikz_blocks(text):
    """将 TikZ 环境替换为占位符，避免后续数学定界符与正文清洗破坏其中的 \\\\ 和 $。"""
    blocks = []

    def _replace(match):
        token = f"\x00TIKZBLOCK{len(blocks)}\x00"
        blocks.append(match.group(0))
        return token

    return _TIKZ_BLOCK_RE.sub(_replace, text), blocks


def _restore_tikz_blocks(text, blocks):
    for i, block in enumerate(blocks):
        text = text.replace(f"\x00TIKZBLOCK{i}\x00", block)
    return text


def clean_code(text):
    """去掉模型偶尔附带的 ```latex / ```tikz 代码块围栏等多余内容。"""
    text = (text or "").strip()
    if not text:
        return ""
    m = _FENCE_RE.match(text)
    if m:
        text = m.group(1).strip()
    elif text.startswith("```"):
        text = re.sub(r"^```[a-zA-Z0-9_-]*[ \t]*\r?\n?", "", text)
        text = re.sub(r"\r?\n?```[ \t]*$", "", text).strip()
    return _unwrap_tikz_wrappers(text).strip()


def _normalize_align_env(name, body):
    target = "aligned" if name.startswith("align") else ("gathered" if name.startswith("gather") else name)
    return f"\\begin{{{target}}}{body}\\end{{{target}}}"


def _convert_brackets(text):
    out = _EQUATION_ENV_RE.sub(lambda m: "$$" + m.group(1).strip() + "$$", text)
    out = re.sub(r"\\\[(.*?)\\\]", lambda m: "$$" + m.group(1).strip() + "$$", out, flags=re.S)
    out = re.sub(r"\\\((.*?)\\\)", lambda m: "$" + m.group(1).strip() + "$", out, flags=re.S)
    # 逐段处理：数学定界符内的 align/gather 规范为无编号的 aligned/gathered；
    # 定界符外裸写的 align/aligned/gather/cases 自动补上 $$...$$，避免 KaTeX 漏渲染或被正文清洗删掉 \\。
    parts = []
    last = 0
    for m in _MATH_SPAN_RE.finditer(out):
        if m.start() > last:
            plain = out[last:m.start()]
            plain = _ALIGN_ENV_RE.sub(lambda am: "$$" + _normalize_align_env(am.group(1), am.group(2)) + "$$", plain)
            parts.append(plain)
        math_seg = _ALIGN_INSIDE_MATH_RE.sub(lambda am: _normalize_align_env(am.group(1), am.group(2)), m.group(0))
        parts.append(math_seg)
        last = m.end()
    if last < len(out):
        plain = out[last:]
        plain = _ALIGN_ENV_RE.sub(lambda am: "$$" + _normalize_align_env(am.group(1), am.group(2)) + "$$", plain)
        parts.append(plain)
    return "".join(parts)


def _clean_plain_segment(segment):
    """清理数学环境外的裸 LaTeX 文本排版命令（KaTeX 不解析正文里的 \\\\、\\newline、\\quad 等）。"""
    out = re.sub(r"\\newline\b[ \t]*", "\n", segment)
    out = re.sub(r"\\\\(?:\[[^\]]*\])?[ \t]*(?=\r?\n|$)", "", out)
    out = re.sub(r"\\(?:qquad|quad)\b[ \t]*", "  ", out)
    out = re.sub(r"\\hspace\*?\{[^}]*\}[ \t]*", "  ", out)
    return out


def _has_balanced_math(text):
    """判断文本是否已包含成对的 $...$ 或 $$...$$ 数学定界符（支持图文混排或多行块公式）。"""
    i = 0
    n = len(text)
    found = 0
    delim = ""
    while i < n:
        ch = text[i]
        if ch == "\\" and i + 1 < n:
            i += 2
            continue
        if ch == "$":
            tok = "$$" if (i + 1 < n and text[i + 1] == "$") else "$"
            if not delim:
                delim = tok
            elif delim == tok:
                delim = ""
                found += 1
            elif delim == "$" and tok == "$$":
                # 兼容紧邻的 $...$$$...$$
                delim = ""
                found += 1
                i += 1
                continue
            i += len(tok)
            continue
        i += 1
    return found > 0 and not delim


def normalize_paragraph(text):
    """保留段落正文与 TikZ 图形块，规范 \\[...\\]/\\(...\\)/align 定界符，并清理正文里的裸 LaTeX 换行/间距命令。"""
    raw = _unwrap_tikz_wrappers((text or "").strip())
    if not raw:
        return raw
    masked, tikz_blocks = _protect_tikz_blocks(raw)
    converted = _convert_brackets(masked)
    parts = []
    last = 0
    for m in _MATH_SPAN_RE.finditer(converted):
        if m.start() > last:
            parts.append(_clean_plain_segment(converted[last:m.start()]))
        parts.append(m.group(0))
        last = m.end()
    if last < len(converted):
        parts.append(_clean_plain_segment(converted[last:]))
    joined = _restore_tikz_blocks("".join(parts), tikz_blocks)
    joined = re.sub(r"\n{3,}", "\n\n", joined)
    return joined.strip()


def is_empty_paragraph(raw):
    """段落模式下检查是否为空或「未检测到内容/公式」提示语。"""
    stripped = (raw or "").strip()
    return not stripped or re.fullmatch(r'未检测到(?:内容|公式)[\s。.!！]*', stripped) is not None


def normalize_delimiters(code):
    """确保公式被 $...$ 或 $$...$$ 包裹，同时完整保留裸写的 TikZ 图形环境：
    - 先去掉 TikZ 外的误包围栏与数学定界符，并保护 TikZ 图形块不被二次包裹
    - 将 \\[...\\]、\\(...\\)、equation、裸 align 环境规范为 $$...$$ / $...$
    - 已包含完整配对的 $...$ / $$...$$ 或 TikZ 图形块时按段落规则规范并保留
    - 纯裸 LaTeX 公式源码统一包成 $$...$$
    """
    code = _unwrap_tikz_wrappers((code or "").strip())
    if not code:
        return code
    if has_tikz_block(code):
        return normalize_paragraph(code)
    converted = _convert_brackets(code)
    if converted.startswith("$$") and converted.endswith("$$") and len(converted) >= 4 and _has_balanced_math(converted):
        return converted
    if converted.startswith("$") and converted.endswith("$") and len(converted) >= 2 and _has_balanced_math(converted):
        return converted
    if _has_balanced_math(converted):
        return normalize_paragraph(converted)
    core = converted.strip("$").strip()
    return "$$" + core + "$$"


def latex_inner(code):
    """取出公式本体（去掉 $ / $$ / \\[ \\] 包裹），供渲染使用。"""
    c = (code or "").strip()
    if c.startswith("\\[") and c.endswith("\\]"):
        return c[2:-2].strip()
    if c.startswith("\\(") and c.endswith("\\)"):
        return c[2:-2].strip()
    return c.strip("$").strip()

