# -*- coding: utf-8 -*-
"""airtex 核心模块：配置、笔迹栅格化、GLM 视觉识别、LaTeX 规范化、剪贴板。

本模块不依赖 tkinter 与网络服务，可被 selftest.py 单独导入测试。
识别与呈现方式沿用 tex/latex_ocr.py 的实现：
调用 OpenAI 兼容的 chat/completions 视觉接口（默认智谱 GLM-4.6V-Flash 免费模型），
主模型拥堵（HTTP 429 / 错误码 13xx）时自动降级到 fallback_model 重试。
"""
import base64
import io
import json
import logging
import logging.handlers
import math
import os
import re
import socket
import sys
import tempfile
import threading
import time

from PIL import Image, ImageDraw, ImageOps

APP_DIR = os.path.dirname(os.path.abspath(__file__))
if os.path.dirname(APP_DIR) not in sys.path:
    sys.path.insert(0, os.path.dirname(APP_DIR))
import api_settings
from tex import latex_ocr as _tex
CONFIG_PATH = os.path.join(APP_DIR, "config.json")
LOG_PATH = os.path.join(APP_DIR, "airtex.log")

APP_NAME = "airtex"
APP_TITLE = "airtex · 手写公式识别"

# 两种输入模式：各自一块画布，互不同步（详见 README「两种书写模式」）
MODE_PHONE = "phone"     # 手机手写：手机写、电脑实时显示（电脑端会自动放大笔迹）
MODE_PC = "pc"           # 鼠标手写：直接用鼠标在电脑浮窗上写（固定 1:1，不缩放）
MODES = (MODE_PHONE, MODE_PC)


def normalize_mode(value):
    """把任意输入规范成合法模式名（非法/缺失一律当手机手写）。"""
    mode = str(value or "").strip().lower()
    return mode if mode in MODES else MODE_PHONE


def mode_label(mode):
    """模式的中文名（日志/界面提示用）。"""
    return "鼠标手写" if normalize_mode(mode) == MODE_PC else "手机手写"


DEFAULT_CONFIG = {
    # ---- 识别接口（与 tex 工具一致，默认智谱免费视觉模型）----
    "api_key": "",
    "base_url": "https://open.bigmodel.cn/api/paas/v4",
    "model": "glm-4.6v-flash",
    "fallback_model": "glm-4v-flash",
    "proxy": "",
    "temperature": None,
    "timeout": 60,
    "max_side": 2048,
    # ---- 服务 ----
    "host": "0.0.0.0",
    "port": 8765,
    "token": "",              # 非空时手机端需要 ?t=<token> 才能连接
    "input_mode": MODE_PHONE,  # 输入模式：phone=手机手写；pc=电脑鼠标手写
    # ---- 识别行为 ----
    "auto_recognize": False,  # 停笔 N 毫秒后自动识别（默认关闭，手动点「识别」）
    "auto_recognize_delay": 1800,
    "crop_margin": 28,        # 裁剪四周留白（像素，栅格化坐标系）
    "min_side": 64,           # 裁剪后最小边长，太小则补白，避免模型看不清
    "debug_keep_png": False,  # 每次识别把上传的图另存到 debug/ 便于排查
}

_PLACEHOLDER_PROMPT = """你是一个精准的数学公式、交换图与文本 LaTeX/TikZ 识别专家。{source}请准确识别图片中的内容，并转换为可直接用 KaTeX 或本地 TikZ 渲染的代码。
要求：
1. 简单的单行公式使用 $...$ 包围（例如 $E=mc^2$）。
2. 独立公式、大型算式、矩阵、积分、求和、分段函数等使用 $$...$$ 包围（例如 $$\\int_0^1 x^2\\,dx$$）。
3. 多行公式、推导链、方程组或上下对齐的映射定义，必须合并在同一个 $$\\begin{{aligned}} ... \\end{{aligned}}$$ 环境中，用 & 指定纵向对齐点、用 \\\\ 换行，严禁拆成多个连续的 $$...$$（例如映射定义写作：
$$\\begin{{aligned}}
f : X &\\to Y \\\\
x &\\mapsto y
\\end{{aligned}}$$）。
4. 若图片包含交换图（节点与箭头组成的交换图表，含斜向/弯曲/双箭头或标签），直接输出标准的 \\begin{{tikzcd}} ... \\end{{tikzcd}} 代码（使用 \\arrow[r, "f"]、\\arrow[d, "g"'] 等标准 tikz-cd 语法，支持数学符号与中文标签）；若是其他几何/函数/框图等二维图形，直接输出 \\begin{{tikzpicture}} ... \\end{{tikzpicture}} 代码。TikZ 环境直接裸写，绝不要用 $ / $$ 包裹，绝不要写 \\documentclass、\\usepackage、\\begin{{document}} 等导言区。
5. 若图片中同时包含普通文字和公式，普通文字保持正文，仅将数学部分用 $ 或 $$ 包围，不要把中文或整句放进数学环境。
6. 严禁使用 \\[ \\]、\\( \\) 或 equation 环境包裹，不要输出 Markdown 代码块围栏，不要解释或添加任何多余文字。
7. 如果图片中没有可识别的公式或图形，只输出：未检测到公式"""

# 提示词里对「笔迹来自哪种书写方式」的交代：手机手指写和鼠标写的手感差别很大，
# 说清楚能让模型对笔画形态有正确预期（尤其是鼠标笔画更细、更规整）。
_PROMPT_SOURCE = {
    MODE_PHONE: "我在手机上手写了下面的内容，",
    MODE_PC: "我在电脑上用鼠标手写了下面的内容，",
}

NOT_FOUND_TEXT = "未检测到公式"

_log_lock = threading.Lock()
_log_handler = None
_log_handler_path = None
_config_cache_lock = threading.Lock()
_config_cache = None  # (norm_path, st_mtime_ns, st_size, raw_dict)


# --------------------------------------------------------------------------
# 日志
# --------------------------------------------------------------------------

def log(msg):
    """写一行日志（多线程安全，自动按 1 MB 轮转）。GUI 线程与 HTTP 线程都会调用。"""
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
            record = logging.LogRecord("airtex", logging.INFO, "", 0, str(msg), (), None)
            _log_handler.emit(record)
    except Exception:
        pass


def build_prompt(cfg, mode=MODE_PHONE):
    """生成提示词：用户自定义 prompt 优先，未配置时用内置模板（含小费设置）。

    mode 只影响内置模板里「用什么写的」这句交代；用户自定义 prompt 原样使用。
    """
    return api_settings.build_handwriting_prompt(cfg, normalize_mode(mode), _PLACEHOLDER_PROMPT, _PROMPT_SOURCE)


# --------------------------------------------------------------------------
# 配置
# --------------------------------------------------------------------------

def _read_raw_config():
    global _config_cache
    if not os.path.exists(CONFIG_PATH):
        with _config_cache_lock:
            _config_cache = None
        return None
    try:
        st = os.stat(CONFIG_PATH)
        key = os.path.normcase(os.path.abspath(CONFIG_PATH))
        with _config_cache_lock:
            if _config_cache and _config_cache[0] == key and _config_cache[1] == st.st_mtime_ns and _config_cache[2] == st.st_size:
                return dict(_config_cache[3])
        with open(CONFIG_PATH, "r", encoding="utf-8-sig") as f:
            user = json.load(f)
        if isinstance(user, dict):
            with _config_cache_lock:
                _config_cache = (key, st.st_mtime_ns, st.st_size, dict(user))
            return dict(user)
    except Exception as exc:
        log("config.json 解析失败，已使用默认配置：" + str(exc))
    return None


def load_config():
    cfg = dict(DEFAULT_CONFIG)
    user = _read_raw_config()
    if isinstance(user, dict):
        cfg.update({k: v for k, v in user.items() if k in cfg})
    return cfg


def save_config(cfg):
    global _config_cache
    existing = _read_raw_config()
    data = dict(existing) if isinstance(existing, dict) else {}
    for k, v in cfg.items():
        if k in DEFAULT_CONFIG or k in data:
            data[k] = v
    tmp_name = None
    try:
        parent = os.path.dirname(os.path.abspath(CONFIG_PATH)) or "."
        os.makedirs(parent, exist_ok=True)
        fd, tmp_name = tempfile.mkstemp(prefix=".airtex-cfg-", suffix=".tmp", dir=parent)
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
            f.write("\n")
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_name, CONFIG_PATH)
        tmp_name = None
        with _config_cache_lock:
            _config_cache = None
        return True
    except Exception as exc:
        log("保存配置失败：" + str(exc))
        return False
    finally:
        if tmp_name and os.path.exists(tmp_name):
            try:
                os.unlink(tmp_name)
            except OSError:
                pass


def ensure_config_file(cfg):
    if not os.path.exists(CONFIG_PATH):
        save_config(cfg)
        log("已生成默认 config.json")


# --------------------------------------------------------------------------
# 网络地址
# --------------------------------------------------------------------------

def _is_private(ip):
    try:
        parts = [int(p) for p in ip.split(".")]
    except Exception:
        return False
    if len(parts) != 4:
        return False
    a, b = parts[0], parts[1]
    if a == 10:
        return True
    if a == 172 and 16 <= b <= 31:
        return True
    if a == 192 and b == 168:
        return True
    if a == 100 and 64 <= b <= 127:   # 运营商级 NAT / 手机热点常见
        return True
    return False


def _is_usable(ip):
    if ip.startswith("127.") or ip.startswith("169.254."):
        return False
    return True


def rank_ips(ips):
    """排序：私有地址优先，其次 192.168 > 10 > 172 > 100.64/10，最后其它。"""

    def score(ip):
        if ip.startswith("192.168."):
            return 0
        if ip.startswith("10."):
            return 1
        if ip.startswith("172."):
            return 2
        if ip.startswith("100."):
            return 3
        return 4 + (0 if _is_private(ip) else 1)

    out = []
    for ip in ips:
        if _is_usable(ip) and ip not in out:
            out.append(ip)
    out.sort(key=lambda ip: (score(ip), ip))
    return out


def get_lan_ips():
    """列出本机可用于手机访问的 IPv4 地址（不触发真实外网连接）。"""
    ips = []
    # 1) 路由表推导（连不上外网也能拿到默认网卡地址）
    for probe in (("8.8.8.8", 80), ("223.5.5.5", 80), ("1.1.1.1", 80)):
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            s.settimeout(0.3)
            s.connect(probe)
            ips.append(s.getsockname()[0])
        except Exception:
            pass
        finally:
            s.close()
        if ips:
            break
    # 2) 主机名解析（多网卡时补充）
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None,
                                       socket.AF_INET):
            ips.append(info[4][0])
    except Exception:
        pass
    return rank_ips(ips)


def primary_ip():
    ips = get_lan_ips()
    return ips[0] if ips else "127.0.0.1"





# --------------------------------------------------------------------------
# 笔迹 -> 图片
# --------------------------------------------------------------------------

def _to_float(v, default=0.0):
    try:
        f = float(v)
    except (TypeError, ValueError):
        return default
    if math.isnan(f) or math.isinf(f):
        return default
    return f


def sanitize_strokes(strokes, max_strokes=50000, max_points=1000000, bounds=None):
    """清洗手机端传来的笔迹：规范坐标、颜色和数量，防止异常数据拖垮服务。

    旧版有限画板传 bounds=(w, h) 以夹住坐标；无限画布不传 bounds，
    保留负坐标和初始视野以外的笔迹，电脑预览与识别使用同一份数据。
    """
    out = []
    if not isinstance(strokes, list):
        return out
    if len(strokes) > max_strokes or sum(len(s.get('p', [])) for s in strokes
                                       if isinstance(s, dict) and isinstance(s.get('p'), list)) > max_points:
        raise ValueError('笔迹已达到单页容量，请先保存或识别，再清空继续书写')
    bw, bh = (bounds if bounds else (None, None))
    for st in strokes:
        if not isinstance(st, dict):
            continue
        pts_in = st.get("p")
        if not isinstance(pts_in, list):
            continue
        pts = []
        for pt in pts_in:
            if isinstance(pt, (list, tuple)) and len(pt) >= 2:
                x = round(_to_float(pt[0]), 2)
                y = round(_to_float(pt[1]), 2)
                if bw is not None:
                    x = max(0.0, min(float(bw), x))
                    y = max(0.0, min(float(bh), y))
                pts.append([x, y])
        if not pts:
            continue
        kind = str(st.get("k", "pen") or "pen")
        if kind not in ("pen", "eraser"):
            kind = "pen"
        width = st.get("w", 3)
        try:
            width = max(0.5, min(80.0, float(width)))
        except (TypeError, ValueError):
            width = 3.0
        stroke = {"k": kind, "w": round(width, 2), "p": pts}
        color = st.get("c")
        if isinstance(color, str) and re.fullmatch(r"#[0-9a-fA-F]{6}", color):
            stroke["c"] = color.lower()
        raw_id = st.get("id")
        if isinstance(raw_id, str):
            clean_id = raw_id.strip()[:64]
            if clean_id:
                stroke["id"] = clean_id
        raw_author = st.get("author")
        if isinstance(raw_author, str):
            clean_author = raw_author.strip()[:48]
            if clean_author:
                stroke["author"] = clean_author
        out.append(stroke)
    return out


def sanitize_doc(doc):
    """规范化手机端上传的文档结构。"""
    if not isinstance(doc, dict):
        return {}
    try:
        w = int(doc.get("w") or 1000)
        h = int(doc.get("h") or 700)
    except (TypeError, ValueError):
        w, h = 1000, 700
    w = max(80, min(6000, w))
    h = max(80, min(6000, h))
    infinite = doc.get("infinite") is True
    result = {
        "w": w,
        "h": h,
        "strokes": sanitize_strokes(doc.get("strokes"), bounds=None if infinite else (w, h)),
    }
    if infinite:
        result["infinite"] = True
    return result


def ink_pixels(doc):
    """统计有笔迹的采样点数量，用于判断画布是否为空。"""
    total = 0
    for st in doc.get("strokes", []):
        total += len(st.get("p", []))
    return total


def _draw_strokes(draw, strokes, sx, sy, sw, origin=(0, 0), min_width=1):
    for st in strokes:
        raw_pts = st.get("p", [])
        if not raw_pts:
            continue
        pts = [((p[0] - origin[0]) * sx, (p[1] - origin[1]) * sy) for p in raw_pts]
        width = max(min_width, int(round(st.get("w", 3) * sw)))
        color = "#ffffff" if st.get("k") == "eraser" else st.get("c", "#111111")
        r = width / 2.0
        if len(pts) == 1:
            x, y = pts[0]
            draw.ellipse([x - r, y - r, x + r, y + r], fill=color)
            continue
        # 过滤过密抖动点，避免 Pillow joint="curve" 在密集采样拐点处产生白色缺口。
        min_step_sq = max(0.25, (width * 0.14) ** 2)
        clean = [pts[0]]
        for pt in pts[1:-1]:
            dx = pt[0] - clean[-1][0]
            dy = pt[1] - clean[-1][1]
            if dx * dx + dy * dy >= min_step_sq:
                clean.append(pt)
        if pts[-1] != clean[-1]:
            clean.append(pts[-1])
        if len(clean) == 1:
            x, y = clean[0]
            draw.ellipse([x - r, y - r, x + r, y + r], fill=color)
            continue
        # 分段直线 + 顶点圆盘：彻底消除 joint="curve" 的缺口伪影，并保证圆头圆角一致。
        for i in range(len(clean) - 1):
            draw.line([clean[i], clean[i + 1]], fill=color, width=width)
        if width >= 2:
            for x, y in clean:
                draw.ellipse([x - r, y - r, x + r, y + r], fill=color)


def rasterize(doc, target_w=1500, margin=28, min_side=64, crop=True):
    """把笔迹文档渲染成 PNG（黑字白底，2x 超采样抗锯齿）。

    crop=True （默认，识别用）：裁掉四周留白，保证四边完整留白，
        内容小的时候补白到 min_side，模型看得更清楚。
    crop=False（电脑端「整块画板」显示用）：有限画板保留原始尺寸/比例；
        无限画布取初始视野与全部笔迹的并集，不裁掉远处或负坐标的内容。

    返回 PIL.Image（RGB）；空画布返回 None。
    """
    doc = sanitize_doc(doc)
    if not doc or not doc.get("strokes"):
        return None
    cw, ch = doc["w"], doc["h"]
    origin = (0, 0)
    has_eraser = any(st.get("k") == "eraser" for st in doc["strokes"])
    if doc.get("infinite"):
        # 只分配输出图片，绝不创建与无限画布坐标范围同样大的位图。
        pens = [st for st in doc["strokes"] if st.get("k") != "eraser"]
        if not pens:
            return None
        left = min(p[0] - st["w"] / 2 for st in pens for p in st["p"])
        top = min(p[1] - st["w"] / 2 for st in pens for p in st["p"])
        right = max(p[0] + st["w"] / 2 for st in pens for p in st["p"])
        bottom = max(p[1] + st["w"] / 2 for st in pens for p in st["p"])
        if not crop:
            left, top = min(0, left), min(0, top)
            right, bottom = max(cw, right), max(ch, bottom)
        # 圆头和边缘抗锯齿留出余量，负坐标与远处笔迹都纳入取景。
        pad = max(8, max(right - left, bottom - top) * .02)
        origin = (left - pad, top - pad)
        cw, ch = max(1, right - left + pad * 2), max(1, bottom - top + pad * 2)
    elif crop and not has_eraser:
        # 有限画板（如编辑框鼠标手写）若只在一角写了小公式，直接按笔迹包围盒高分渲染。
        pens = [st for st in doc["strokes"] if st.get("k") != "eraser" and st.get("p")]
        if not pens:
            return None
        left = max(0.0, min(p[0] - st["w"] / 2 for st in pens for p in st["p"]))
        top = max(0.0, min(p[1] - st["w"] / 2 for st in pens for p in st["p"]))
        right = min(float(cw), max(p[0] + st["w"] / 2 for st in pens for p in st["p"]))
        bottom = min(float(ch), max(p[1] + st["w"] / 2 for st in pens for p in st["p"]))
        pad = max(6.0, max(right - left, bottom - top) * .04)
        origin = (left - pad, top - pad)
        cw = max(1.0, right - left + pad * 2)
        ch = max(1.0, bottom - top + pad * 2)

    max_dim = 1800.0 if crop else 2400.0
    scale = max(1.0, float(target_w) / float(cw))
    scale = min(scale, max_dim / max(cw, ch))
    iw, ih = max(1, int(round(cw * scale))), max(1, int(round(ch * scale)))

    # 2x BOX 超采样：线条边缘抗锯齿平滑，同时无振铃伪影且完全保留实心笔迹中心颜色。
    ss = 2 if max(iw, ih) <= 1800 else 1
    rw, rh = iw * ss, ih * ss
    img = Image.new("RGB", (rw, rh), (255, 255, 255))
    draw = ImageDraw.Draw(img)
    _draw_strokes(draw, doc["strokes"], scale * ss, scale * ss, scale * ss, origin, min_width=ss)
    if ss > 1:
        resample = getattr(Image, "Resampling", Image).BOX
        img = img.resize((iw, ih), resample)

    bbox = ImageOps.invert(img.convert("L")).getbbox()
    if not bbox:
        return None
    if not crop:
        return img
    ink_w = bbox[2] - bbox[0]
    ink_h = bbox[3] - bbox[1]
    eff_margin = max(margin, min(88, int(round(max(ink_w, ink_h) * 0.04))))
    cropped = img.crop(bbox)
    out_w = max(ink_w + eff_margin * 2, min_side)
    out_h = max(ink_h + eff_margin * 2, min_side)
    canvas = Image.new("RGB", (out_w, out_h), (255, 255, 255))
    canvas.paste(cropped, ((out_w - ink_w) // 2, (out_h - ink_h) // 2))
    return canvas


prepare_image = _tex.prepare_image
ApiError = _tex.ApiError
CancelledError = _tex.CancelledError
CancelToken = _tex.CancelToken
_is_overload = _tex._is_overload
clean_code = _tex.clean_code
normalize_delimiters = _tex.normalize_delimiters
latex_inner = _tex.latex_inner
normalize_paragraph = _tex.normalize_paragraph
is_empty_paragraph = _tex.is_empty_paragraph


def _post_chat(cfg, img_b64, model, prompt, is_fallback=False, cancel_token=None):
    return _tex._post_chat(cfg, img_b64, model, is_fallback=is_fallback, prompt=prompt, cancel_token=cancel_token)


def call_api(cfg, img_b64, mode=MODE_PHONE, cancel_token=None):
    """调用 OpenAI 兼容的 chat/completions 视觉接口，返回 (文本, 实际模型名)。"""
    prompt = build_prompt(cfg, mode)
    return _tex.call_api(cfg, img_b64, prompt=prompt, logger=log, cancel_token=cancel_token)


_LAYOUT_ONLY_COMMANDS = frozenset({
    "quad", "qquad", "hspace", "vspace", "left", "right", "middle",
    "big", "Big", "bigg", "Bigg", "bigl", "bigr", "Bigl", "Bigr", "biggl", "biggr", "Biggl", "Biggr",
    "text", "textrm", "textbf", "textit", "mathrm", "mathbf", "mathit", "mathcal", "mathbb", "mathfrak",
    "mathscr", "mathsf", "mathtt", "boldsymbol", "bm", "operatorname", "displaystyle", "textstyle",
    "scriptstyle", "scriptscriptstyle", "limits", "nolimits", "color", "textcolor", "colorbox",
    "phantom", "hphantom", "vphantom", "hline", "cline", "newline", "linebreak", "noindent",
    "par", "centering", "label", "tag", "notag", "nonumber", "strut", "mathstrut", "kern", "mkern",
})


def is_empty_result(code):
    """模型表示「没看到公式」时视为空结果。

    除了显式的「未检测到公式」，也要识别空壳输出（例如
    $$\\begin{array}{c}\\end{array}$$、$ $），但保留合法的单变量或纯符号公式
    （例如 $x$、$\\alpha$、$\\alpha = \\beta$、$\\frac{\\alpha}{\\beta}$）。
    """
    c = (code or "").strip()
    if not c:
        return True
    if NOT_FOUND_TEXT in c:
        return True
    if _tex.has_tikz_block(c):
        return False
    inner = latex_inner(c)
    compact = re.sub(r"\s+", "", inner)
    if not compact:
        return True
    # 去掉空环境壳，再检查是否包含真实字符或有效数学命令（希腊字母、算子、箭头等）
    body = re.sub(r"\\begin\{[^}]*\}(?:\{[^}]*\})?", "", compact)
    body = re.sub(r"\\end\{[^}]*\}", "", body)
    cmds = [m.group(1) for m in re.finditer(r"\\([a-zA-Z]+)", body)]
    has_math_symbol = any(cmd not in _LAYOUT_ONLY_COMMANDS for cmd in cmds)
    plain = re.sub(r"\\[a-zA-Z]+", "", body)
    plain = re.sub(r"[\\{}&_^~$]", "", plain)
    has_alnum = bool(re.search(r"[0-9A-Za-z\u4e00-\u9fff]", plain))
    if not has_alnum and not has_math_symbol:
        return True
    return False


# --------------------------------------------------------------------------
# 一次完整的识别流程
# --------------------------------------------------------------------------

def recognize_doc(cfg, doc, mode=MODE_PHONE, cancel_token=None):
    """把笔迹文档送去识别，返回 dict：
    {ok, latex, model, error, image, image_b64, empty}

    mode 只用来挑选提示词（手机手写 / 鼠标手写）；两种模式的笔迹走的
    是同一套栅格化与识别流程，裁剪、最小边长等行为完全一致。
    """
    if cancel_token is not None and cancel_token.is_cancelled:
        return {"ok": False, "cancelled": True, "error": "已取消识别", "empty": False,
                "latex": "", "model": "", "image": None, "image_b64": ""}
    img = rasterize(doc, target_w=int(cfg.get("raster_width", 1500) or 1500),
                    margin=int(cfg.get("crop_margin", 28) or 28),
                    min_side=int(cfg.get("min_side", 64) or 64))
    if img is None:
        return {"ok": False, "error": "画布是空的，先写点内容吧", "empty": True,
                "latex": "", "model": "", "image": None, "image_b64": ""}
    if cfg.get("debug_keep_png"):
        try:
            out_dir = os.path.join(APP_DIR, "debug")
            os.makedirs(out_dir, exist_ok=True)
            img.save(os.path.join(out_dir,
                                  time.strftime("shot_%Y%m%d_%H%M%S.png")))
        except Exception:
            pass
    b64 = prepare_image(cfg, img)
    try:
        if cancel_token is not None:
            try:
                text, model = call_api(cfg, b64, mode, cancel_token=cancel_token)
            except TypeError:
                text, model = call_api(cfg, b64, mode)
        else:
            text, model = call_api(cfg, b64, mode)
    except CancelledError:
        return {"ok": False, "cancelled": True, "error": "已取消识别", "latex": "", "model": "",
                "image": img, "image_b64": b64, "empty": False}
    except Exception as exc:
        if cancel_token is not None and cancel_token.is_cancelled:
            return {"ok": False, "cancelled": True, "error": "已取消识别", "latex": "", "model": "",
                    "image": img, "image_b64": b64, "empty": False}
        return {"ok": False, "error": str(exc), "latex": "", "model": "",
                "image": img, "image_b64": b64, "empty": False}
    raw = clean_code(text)
    paragraph = cfg.get('output_kind') == 'paragraph'
    if paragraph:
        final = normalize_paragraph(raw)
        empty = is_empty_paragraph(raw)
    else:
        final = normalize_delimiters(raw)
        empty = is_empty_result(raw)
    if final != raw:
        log("分隔符已自动修正：" + raw[:80])
    if empty:
        return {"ok": True, "empty": True, "latex": "", "model": model,
                "error": ("未检测到可识别内容，请重试或切换识别模型" if paragraph
                          else "没看出公式，试试写清楚一点或只框住公式本身"),
                "image": img, "image_b64": b64}
    return {"ok": True, "empty": False, "latex": final, "model": model,
            "error": "", "image": img, "image_b64": b64}





# --------------------------------------------------------------------------
# 手机型号显示
# --------------------------------------------------------------------------

def guess_device_name(user_agent):
    """从 UA 里猜一个好看点的设备名，用于电脑浮窗标题。"""
    ua = str(user_agent or "")
    patterns = [
        (r"(iPhone)", "iPhone"),
        (r"(iPad)", "iPad"),
        (r"(Macintosh)", "Mac"),
        (r"Android[^;]*;\s*([^;)]+?)(?:\s+Build|\))", "Android"),
        (r"(Windows NT 10\.0)", "Windows"),
    ]
    for pat, fallback in patterns:
        m = re.search(pat, ua)
        if m:
            name = m.group(1).strip()
            name = re.sub(r"\s*(Build/.*|wv|Mobile)$", "", name).strip()
            if name:
                return name
            return fallback
    return "手机"
