"""TikZ / XeLaTeX vector compilation and caching service."""
import base64
import hashlib
import os
from pathlib import Path
import re
import subprocess
import tempfile
import threading
import time

_TIKZ_CACHE = {}
_TIKZ_CACHE_LOCK = threading.Lock()
_TIKZ_INFLIGHT = {}
_TIKZ_CACHE_MAX = 400
_TIKZ_COMPILE_SLOTS = threading.Semaphore(2)
_TIKZ_DISK_CACHE_VERSION = 'v1'
_TIKZ_DISK_CACHE_MAX = 2000
_TIKZ_DISK_CACHE_LOCK = threading.Lock()
_TIKZ_DISK_CACHE_DIR = Path(__file__).resolve().parents[2] / '.latex-manager' / 'tikz_cache'
_TIKZ_XELATEX_TIMEOUT = 45
_TIKZ_DVISVGM_TIMEOUT = 30
_TIKZ_TRANSIENT_RETRY_DELAY = 0.25
_TIKZ_MAX_SVG_BYTES = 5 * 1024 * 1024
_TIKZ_MAX_ANCHOR_DEPTH = 64
_ACTIVE_PROCS_LOCK = threading.Lock()
_ACTIVE_PROCS = set()

# Block TeX file I/O, shell/Lua escape, and external graphic/file inclusion primitives.
# TeX control sequences are case-sensitive; requiring an odd number of preceding backslashes
# avoids false positives on line breaks like `\\Input` or `\\Write` inside multiline TikZ nodes.
_DANGEROUS_TEX_RE = re.compile(
    r'(?:^|[^\\])(?:\\\\)*(\\(?:write18|immediate|openin|openout|read|write|input|include|'
    r'includegraphics|verbatiminput|lstinputlisting|CatchFileDef|catcode|directlua|luaexec|'
    r'luadirect|XeTeXpicfile|XeTeXpdffile|special|pdffilesize|pdffilemoddate|pdffiledump|'
    r'ior_open|iow_open|file_get|file_input|ShellEscape))(?![A-Za-z@])'
)


def _strip_tex_comments(src):
    lines = []
    for line in str(src or '').splitlines():
        out = []
        i = 0
        n = len(line)
        while i < n:
            if line[i] == '\\' and i + 1 < n:
                out.append(line[i:i + 2])
                i += 2
                continue
            if line[i] == '%':
                break
            out.append(line[i])
            i += 1
        lines.append(''.join(out))
    return '\n'.join(lines)


def _validate_tikz_source(tex_code):
    """Reject TeX file I/O or escape primitives before passing source to xelatex."""
    active = _strip_tex_comments(tex_code)
    match = _DANGEROUS_TEX_RE.search(active)
    if match:
        return f'包含不允许的 LaTeX 命令（{match.group(1)}），已阻止编译'
    return ''


def terminate_all():
    """Terminate any in-flight xelatex/dvisvgm child processes (used on server shutdown)."""
    with _ACTIVE_PROCS_LOCK:
        procs = list(_ACTIVE_PROCS)
    for proc in procs:
        _kill_process_tree(proc)

_RETRYABLE_ERROR_PREFIXES = (
    '编译超时',
    '渲染异常',
    'SVG 转换失败',
    'LaTeX 引擎临时异常',
    'LaTeX 编译未完成',
)

_ANCHOR_RE = re.compile(
    r'(?<![A-Za-z0-9_\\])\(\s*([A-Za-z][A-Za-z0-9_@-]*)(?:'
    r'\s+\.\s*([A-Za-z0-9_@ -]+?)'
    r'|\.\s*((?:north|south)(?:\s+(?:east|west))?|(?:mid|base)(?:\s+(?:east|west))?|east|west|center|text)'
    r')?\s*\)'
)
_PATH_CMD_RE = re.compile(r'\\(?:draw|path|fill|filldraw|clip|shade|shadedraw|node|coordinate|pic)\b')
_BEGIN_END_RE = re.compile(r'\\(?:begin|end)\s*$')


def is_retryable_error(error_text):
    """区分可重试的瞬时/引擎异常与确定性的 LaTeX 语法错误。"""
    msg = str(error_text or '').strip()
    return any(msg.startswith(prefix) for prefix in _RETRYABLE_ERROR_PREFIXES)


def _is_valid_svg_b64(svg_b64):
    if not svg_b64 or not isinstance(svg_b64, str):
        return False
    try:
        raw = base64.b64decode(svg_b64.encode('ascii'), validate=True)
    except Exception:
        return False
    return b'<svg' in raw[:1024].lower() or b'<svg' in raw.lower()


def _read_tikz_disk_cache(key):
    try:
        p = _TIKZ_DISK_CACHE_DIR / f'{key}.b64'
        if not p.is_file():
            return None
        data = p.read_text(encoding='ascii').strip()
        if not _is_valid_svg_b64(data):
            try:
                p.unlink(missing_ok=True)
            except OSError:
                pass
            return None
        try:
            os.utime(p, None)
        except OSError:
            pass
        return (data, '')
    except Exception:
        return None


def _write_tikz_disk_cache(key, svg_b64):
    if not _is_valid_svg_b64(svg_b64):
        return
    tmp = None
    try:
        _TIKZ_DISK_CACHE_DIR.mkdir(parents=True, exist_ok=True)
        target = _TIKZ_DISK_CACHE_DIR / f'{key}.b64'
        tmp = _TIKZ_DISK_CACHE_DIR / f'{key}.{os.getpid()}.{threading.get_ident()}.tmp'
        tmp.write_text(svg_b64, encoding='ascii')
        os.replace(tmp, target)
        tmp = None
        with _TIKZ_DISK_CACHE_LOCK:
            entries = list(_TIKZ_DISK_CACHE_DIR.glob('*.b64'))
            if len(entries) > _TIKZ_DISK_CACHE_MAX:
                stamped = []
                for item in entries:
                    try:
                        stamped.append((item.stat().st_mtime_ns, item))
                    except OSError:
                        pass
                stamped.sort(key=lambda pair: pair[0])
                for _, stale in stamped[:max(0, len(stamped) - _TIKZ_DISK_CACHE_MAX)]:
                    try:
                        stale.unlink(missing_ok=True)
                    except OSError:
                        pass
    except Exception:
        if tmp is not None:
            try:
                tmp.unlink(missing_ok=True)
            except OSError:
                pass


def _analyze_xelatex_log(log_path, limit=300):
    """解析 xelatex 的 .log：返回 (是否为确定的 TeX/LaTeX 语法错误, 摘要文本)。"""
    try:
        with open(log_path, 'r', encoding='utf-8', errors='replace') as f:
            text = f.read()
    except Exception:
        return False, ''
    picked = []
    for raw in text.splitlines():
        line = raw.strip()
        if (line.startswith('!')
                or 'Undefined control sequence' in line
                or ('Package' in line and 'Error' in line)
                or 'LaTeX Error' in line
                or 'Runaway argument' in line
                or ('File `' in line and 'not found' in line)):
            picked.append(line)
        if len(picked) >= 3:
            break
    if picked:
        return True, ' '.join(' '.join(picked).split())[:limit]
    tail = [l.strip() for l in text.strip().splitlines()[-3:] if l.strip()]
    return False, ' '.join(' '.join(tail).split())[:limit]


def _tikz_error_detail(log_path, limit=300):
    """从 xelatex 的 .log 里挑出真正的报错行，给前端一句能看懂的提示。"""
    _, detail = _analyze_xelatex_log(log_path, limit=limit)
    return detail


def _kill_process_tree(proc):
    if proc is None:
        return
    try:
        if os.name == 'nt':
            subprocess.run(
                ['taskkill', '/F', '/T', '/PID', str(proc.pid)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=5,
                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
            )
    except Exception:
        pass
    try:
        proc.kill()
    except Exception:
        pass
    try:
        proc.communicate(timeout=2)
    except Exception:
        pass


def _run_tool(cmd, cwd, timeout):
    """运行外部 TeX/SVG 工具，捕获 stderr 并在超时时连同子进程树一起清理。"""
    env = None
    if cmd and str(cmd[0]).lower().startswith('xelatex'):
        env = dict(os.environ)
        env['openin_any'] = 'p'
        env['openout_any'] = 'p'
        env['shell_escape'] = 'f'
        env['shell_escape_commands'] = ''
    proc = subprocess.Popen(
        cmd,
        cwd=cwd,
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
    )
    with _ACTIVE_PROCS_LOCK:
        _ACTIVE_PROCS.add(proc)
    try:
        _, stderr_bytes = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        _kill_process_tree(proc)
        raise
    finally:
        with _ACTIVE_PROCS_LOCK:
            _ACTIVE_PROCS.discard(proc)
    stderr_text = (stderr_bytes or b'').decode('utf-8', errors='replace').strip()
    return proc.returncode, stderr_text


def _clean_stderr_excerpt(stderr_text, limit=240):
    lines = [l.strip() for l in str(stderr_text or '').splitlines() if l.strip()]
    if not lines:
        return ''
    return ' '.join(' '.join(lines[-2:]).split())[:limit]


def _clean_tikz_segment(seg):
    return _ANCHOR_RE.sub(
        lambda m: f"({m.group(1)}.{(m.group(2) or m.group(3)).strip()})"
        if (m.group(2) or m.group(3)) else f"({m.group(1)})",
        seg,
    )


def normalize_tikz_anchors(src, _depth=0):
    """清理 TikZ 节点括号内的首尾误输入空格（如 (c6 ) / (c6 .north) -> (c6) / (c6.north)），跳过数学公式与普通文本大括号。"""
    if _depth >= _TIKZ_MAX_ANCHOR_DEPTH:
        return src
    out, buf, i, n = [], [], 0, len(src)
    while i < n:
        ch = src[i]
        if ch == '\\' and i + 1 < n and src[i + 1] in '{}$\\':
            buf.append(src[i:i + 2]); i += 2; continue
        if ch == '$':
            out.append(_clean_tikz_segment(''.join(buf))); buf.clear()
            delim = '$$' if src.startswith('$$', i) else '$'
            j = i + len(delim)
            while j < n:
                if src[j] == '\\' and j + 1 < n:
                    j += 2; continue
                if src.startswith(delim, j):
                    j += len(delim); break
                j += 1
            out.append(src[i:j]); i = j; continue
        if ch == '{':
            prev = ''.join(buf)
            is_env = bool(_BEGIN_END_RE.search(prev))
            depth, j = 1, i + 1
            while j < n and depth > 0:
                if src[j] == '\\' and j + 1 < n:
                    j += 2; continue
                if src[j] == '{':
                    depth += 1
                elif src[j] == '}':
                    depth -= 1
                j += 1
            inner = src[i + 1:j - 1] if depth == 0 else src[i + 1:j]
            end_ch = '}' if depth == 0 else ''
            out.append(_clean_tikz_segment(prev)); buf.clear()
            if not is_env and _PATH_CMD_RE.search(inner):
                out.append('{' + normalize_tikz_anchors(inner, _depth + 1) + end_ch)
            else:
                out.append('{' + inner + end_ch)
            i = j; continue
        buf.append(ch); i += 1
    if buf:
        out.append(_clean_tikz_segment(''.join(buf)))
    return ''.join(out)


def _render_latex_to_svg_normalized(tex_code):
    blocked = _validate_tikz_source(tex_code)
    if blocked:
        return None, blocked
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tempdir:
        tex_path = os.path.join(tempdir, 'temp.tex')
        pdf_path = os.path.join(tempdir, 'temp.pdf')
        svg_path = os.path.join(tempdir, 'temp.svg')
        log_path = os.path.join(tempdir, 'temp.log')

        with open(tex_path, 'w', encoding='utf-8') as f:
            f.write(tex_code)

        try:
            # 1. 调用 xelatex：确定的 TeX 语法错误立即返回；非语法类瞬时异常自动重试一次
            xelatex_cmd = ['xelatex', '-no-shell-escape', '-halt-on-error', '-interaction=nonstopmode', 'temp.tex']
            for attempt in range(2):
                rc, stderr_text = _run_tool(xelatex_cmd, cwd=tempdir, timeout=_TIKZ_XELATEX_TIMEOUT)
                if rc == 0 and os.path.isfile(pdf_path) and os.path.getsize(pdf_path) > 0:
                    break
                has_syntax_err, detail = _analyze_xelatex_log(log_path)
                if has_syntax_err:
                    print("❌ LaTeX 编译失败：%s" % (detail or '请检查语法'))
                    return None, detail or 'LaTeX 编译失败（请检查 TikZ 语法）'
                if attempt == 0:
                    time.sleep(_TIKZ_TRANSIENT_RETRY_DELAY)
                    continue
                err_hint = detail or _clean_stderr_excerpt(stderr_text) or '请点击刷新重试'
                print("❌ LaTeX 引擎临时异常：%s" % err_hint)
                return None, 'LaTeX 引擎临时异常：%s' % err_hint

            # 2. 调用 dvisvgm：若文件锁或转换器瞬时失败，复用已生成的 temp.pdf 自动重试一次
            dvisvgm_cmd = ['dvisvgm', '--pdf', 'temp.pdf', '--no-fonts', '-o', 'temp.svg']
            last_svg_err = ''
            for attempt in range(2):
                rc, stderr_text = _run_tool(dvisvgm_cmd, cwd=tempdir, timeout=_TIKZ_DVISVGM_TIMEOUT)
                if rc == 0 and os.path.isfile(svg_path) and os.path.getsize(svg_path) > 0:
                    if os.path.getsize(svg_path) > _TIKZ_MAX_SVG_BYTES:
                        return None, '生成的 SVG 过大（超过 5 MB 限制）'
                    with open(svg_path, 'rb') as f:
                        svg_data = f.read(_TIKZ_MAX_SVG_BYTES + 1)
                    if len(svg_data) > _TIKZ_MAX_SVG_BYTES:
                        return None, '生成的 SVG 过大（超过 5 MB 限制）'
                    if b'<svg' in svg_data[:1024].lower() or b'<svg' in svg_data.lower():
                        return base64.b64encode(svg_data).decode('ascii'), ''
                    last_svg_err = '生成的 SVG 内容为空或格式异常'
                else:
                    last_svg_err = _clean_stderr_excerpt(stderr_text) or ('dvisvgm 退出码 %s' % rc)
                if attempt == 0:
                    time.sleep(_TIKZ_TRANSIENT_RETRY_DELAY)
                    continue
                print("❌ SVG 转换失败：%s" % last_svg_err)
                return None, 'SVG 转换失败：%s' % last_svg_err

            return None, 'SVG 转换失败：未生成有效 SVG'

        except subprocess.TimeoutExpired:
            print("⏳ LaTeX 编译超时，已强行熔断")
            return None, '编译超时（图形过于复杂，或引擎被占用）'
        except Exception as e:
            print("❌ LaTeX 渲染异常：%s" % e)
            return None, '渲染异常：%s' % e


def render_latex_to_svg(tex_code):
    """编译一段完整 LaTeX 文档并转成 SVG。
    返回 (svg_base64, error_text)：成功时 error_text 为空字符串。"""
    blocked = _validate_tikz_source(tex_code)
    if blocked:
        return None, blocked
    return _render_latex_to_svg_normalized(normalize_tikz_anchors(tex_code))


_REAL_RENDER_LATEX_TO_SVG = render_latex_to_svg


def render_tikz_cached(tex_code, compiler=None, force_refresh=False):
    """带内存与磁盘二级缓存的 TikZ 编译：同一段源码跨进程重启也只编译一次。"""
    use_disk_cache = (compiler is None or compiler is render_latex_to_svg)
    if use_disk_cache:
        blocked = _validate_tikz_source(tex_code)
        if blocked:
            return None, blocked
        tex_code = normalize_tikz_anchors(tex_code)
    if compiler is None:
        compiler = render_latex_to_svg
    key_material = f'{_TIKZ_DISK_CACHE_VERSION}:{tex_code}' if use_disk_cache else tex_code
    key = hashlib.sha256(key_material.encode('utf-8')).hexdigest()
    with _TIKZ_CACHE_LOCK:
        if not force_refresh:
            hit = _TIKZ_CACHE.get(key)
            if hit is not None:
                _TIKZ_CACHE.pop(key, None)
                _TIKZ_CACHE[key] = hit
                return hit
        pending = _TIKZ_INFLIGHT.get(key)
        owner = pending is None
        if owner:
            pending = {'event': threading.Event()}
            _TIKZ_INFLIGHT[key] = pending
    if not owner:
        pending['event'].wait()
        return pending['result']
    result = (None, 'LaTeX 编译未完成')
    from_disk = False
    try:
        if use_disk_cache and not force_refresh:
            disk_hit = _read_tikz_disk_cache(key)
            if disk_hit is not None:
                result = disk_hit
                from_disk = True
                return result
        with _TIKZ_COMPILE_SLOTS:
            if compiler is _REAL_RENDER_LATEX_TO_SVG and use_disk_cache:
                result = _render_latex_to_svg_normalized(tex_code)
            else:
                result = compiler(tex_code)
        return result
    finally:
        if use_disk_cache and result[0] and not from_disk:
            _write_tikz_disk_cache(key, result[0])
        with _TIKZ_CACHE_LOCK:
            if result[0]:
                _TIKZ_CACHE.pop(key, None)
                while len(_TIKZ_CACHE) >= _TIKZ_CACHE_MAX:
                    _TIKZ_CACHE.pop(next(iter(_TIKZ_CACHE)))
                _TIKZ_CACHE[key] = result
            pending['result'] = result
            _TIKZ_INFLIGHT.pop(key, None)
            pending['event'].set()
