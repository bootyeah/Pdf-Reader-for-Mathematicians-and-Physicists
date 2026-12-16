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
        "你是一个顶级的 LaTeX 排版专家。请准确识别图片中的数学公式，并将其转换为 LaTeX 代码。\n"
        "要求：\n"
        "1. 如果是简单的、单行的公式，请使用 $ 包围（例如 $E=mc^2$）。\n"
        "2. 如果是大型公式、矩阵、多行公式、积分、求和等复杂结构，请使用 $$ 包围"
        "（例如 $$\\int_0^1 x^2\\,dx$$）。\n"
        "3. 严禁使用 \\[ \\] 、\\( \\) 或 equation 等环境包裹，只能使用 $ 或 $$ 两种形式。\n"
        "4. 只输出完整的 LaTeX 代码本身，不要解释，不要任何多余的废话（例如“好的，公式如下：”）。\n"
        "5. 如果图片中没有数学公式，只输出：未检测到公式"
    ),
    "proxy": "",
    "temperature": None,
    "timeout": 60,
    "max_side": 4096,  # 图片最长边超过该像素值时等比缩小后再上传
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
    """把 PIL 图片转成接口需要的 base64 PNG 字符串，超长边先等比缩小。"""
    max_side = int(cfg.get("max_side", 4096) or 4096)
    w, h = img.size
    if max(w, h) > max_side:
        scale = max_side / float(max(w, h))
        img = img.resize((max(1, int(w * scale)), max(1, int(h * scale))),
                         Image.LANCZOS)
    buf = io.BytesIO()
    img.convert("RGB").save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode("ascii")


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
    payload = {
        "model": model,
        "messages": [
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": text_prompt},
                    {"type": "image_url",
                     "image_url": {"url": "data:image/png;base64," + img_b64}},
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
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "Authorization": "Bearer " + str(cfg.get("api_key", "")).strip(),
        },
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
                cancel_token.attach(resp)
                cancel_token.raise_if_cancelled()
            raw_bytes = resp.read()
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
        try:
            body = json.loads(exc.read().decode("utf-8"))
            detail = body.get("error", {}).get("message", "") or str(body)
            code = str(body.get("error", {}).get("code", ""))
        except Exception:
            pass
        detail = api_settings.redact(detail or exc.reason, cfg)
        raise ApiError(f"HTTP {exc.code}: {detail}",
                       http_status=exc.code, code=code)
    except Exception as exc:
        if cancel_token is not None and cancel_token.is_cancelled:
            raise CancelledError("已取消识别") from exc
        raise RuntimeError(f"网络请求失败：{exc}")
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


def clean_code(text):
    """去掉模型偶尔附带的 ```latex 代码块围栏等多余内容。"""
    text = (text or "").strip()
    if text.startswith("```"):
        text = text.strip("`").strip()
        first_line = text.split("\n", 1)[0].strip().lower()
        if first_line in ("latex", "tex", "katex", "math"):
            text = text.split("\n", 1)[1].strip()
    return text


def normalize_paragraph(text):
    """保留段落正文，仅把 \\[...\\] 和 \\(...\\) 定界符规范成 $$...$$ / $...$。"""
    raw = (text or "").strip()
    if not raw:
        return raw
    final = re.sub(r'\\\[(.*?)\\\]', lambda m: '$$' + m[1].strip() + '$$', raw, flags=re.S)
    return re.sub(r'\\\((.*?)\\\)', lambda m: '$' + m[1].strip() + '$', final, flags=re.S)


def is_empty_paragraph(raw):
    """段落模式下检查是否为空或「未检测到内容/公式」提示语。"""
    stripped = (raw or "").strip()
    return not stripped or re.fullmatch(r'未检测到(?:内容|公式)[\s。.!！]*', stripped) is not None


def normalize_delimiters(code):
    """确保公式被 $...$ 或 $$...$$ 包裹：
    - 已是 $...$ / $$...$$ 则原样保留
    - \\[...\\] 转成 $$...$$，\\(...\\) 转成 $...$
    - 其它情况（无包裹、包裹不完整）统一包成 $$...$$
    """
    code = (code or "").strip()
    if not code:
        return code
    if code.startswith("$$") and code.endswith("$$") and len(code) >= 4:
        return code
    if code.startswith("$") and code.endswith("$") and len(code) >= 2:
        return code
    if code.startswith("\\[") and code.endswith("\\]"):
        return "$$" + code[2:-2].strip() + "$$"
    if code.startswith("\\(") and code.endswith("\\)"):
        return "$" + code[2:-2].strip() + "$"
    core = code.strip("$").strip()
    return "$$" + core + "$$"


def latex_inner(code):
    """取出公式本体（去掉 $ / $$ / \\[ \\] 包裹），供渲染使用。"""
    c = (code or "").strip()
    if c.startswith("\\[") and c.endswith("\\]"):
        return c[2:-2].strip()
    if c.startswith("\\(") and c.endswith("\\)"):
        return c[2:-2].strip()
    return c.strip("$").strip()

