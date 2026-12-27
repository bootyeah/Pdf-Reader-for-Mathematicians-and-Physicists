"""Fast PDF tail metadata (/Info) reader and atomic incremental updater.

Eliminates full-document PDF parsing and multi-hundred-megabyte memory copies
when opening or saving ReaderProAnnos / ReaderProGrids on local PDF files.
Falls back cleanly whenever a PDF uses encryption or non-standard xref layouts.
"""
import hashlib
import json
import os
import re
import shutil
import sys
import tempfile
import threading
import time
import zlib
from collections import OrderedDict
from pathlib import Path

_META_CACHE_LOCK = threading.Lock()
_META_MEM_CACHE = OrderedDict()  # (norm_path, st_size, st_mtime_ns) -> dict
_META_MEM_CACHE_MAX = 128

_META_CACHE_MAX_BYTES = 64 * 1024 * 1024
_META_WEIGHTS = {}
# A waiter can hold a reference to an unlocked mutex. Never recycle it by
# inspecting locked(), or two writers for one file may enter concurrently.
_FILE_OP_LOCKS = tuple(threading.RLock() for _ in range(128))

_FP_CACHE_LOCK = threading.Lock()
_FP_CACHE = None  # key -> fingerprint (32-char hex)
_FP_CACHE_MAX = 512
_FP_CACHE_PATH = Path(__file__).resolve().parents[2] / '.latex-manager' / 'pdf_fp_cache.json'

_INC_MARKER_RE = re.compile(rb'%ReaderProIncRev\s+(\d+)\s+(\d+)\r?\n')
_INC_MARKER_END_RE = re.compile(rb'%ReaderProIncRev\s+(\d+)\s+(\d+)\r?\n\Z')
_STARTXREF_RE = re.compile(rb'startxref\s+(\d+)\s+%%EOF')
_OBJ_HEADER_RE = re.compile(rb'(\d+)\s+(\d+)\s+obj\b')
_REF_RE_TEMPLATE = rb'/%s\s+(\d+)\s+(\d+)\s+R\b'
_INT_ENTRY_RE_TEMPLATE = rb'/%s\s+(\d+)\b'
_DICT_SCAN_RE = re.compile(rb'<<|>>|[<(%]')
_LIT_SCAN_RE = re.compile(rb'\\.|[()]', re.DOTALL)
_MAX_INC_COLLAPSE_DEPTH = 2048


def _get_file_op_lock(norm_path):
    return _FILE_OP_LOCKS[hash(os.path.normcase(os.path.realpath(norm_path))) % len(_FILE_OP_LOCKS)]


class PdfVersionConflict(Exception):
    pass


def file_etag(st):
    return f'"{st.st_mtime_ns:x}-{st.st_size:x}"'


def check_version(path, expected):
    if expected:
        try:
            if file_etag(os.stat(path)) == expected:
                return
        except FileNotFoundError:
            pass
        raise PdfVersionConflict('文件已被其他窗口或程序修改，请重新打开并核对本地草稿。')


def invalidate_meta(path):
    norm = os.path.normcase(os.path.realpath(path))
    with _META_CACHE_LOCK:
        for key in list(_META_WEIGHTS):
            if key[0] == norm or key not in _META_MEM_CACHE:
                _META_MEM_CACHE.pop(key, None)
                _META_WEIGHTS.pop(key, None)


def _meta_bytes(value):
    size = sys.getsizeof(value)
    if isinstance(value, dict):
        return size + sum(sys.getsizeof(k) + _meta_bytes(v) for k, v in value.items())
    if isinstance(value, list):
        return size + sum(map(_meta_bytes, value))
    return size


def _fp_stat_key(norm_path, st_size, st_mtime_ns):
    return f'{norm_path}|{st_size}|{st_mtime_ns}'


def _load_fp_cache_unlocked():
    global _FP_CACHE
    if _FP_CACHE is not None:
        return _FP_CACHE
    _FP_CACHE = OrderedDict()
    try:
        if _FP_CACHE_PATH.is_file():
            raw = json.loads(_FP_CACHE_PATH.read_text(encoding='utf-8'))
            if isinstance(raw, dict):
                for k, v in raw.items():
                    if isinstance(k, str) and isinstance(v, str) and len(v) == 32:
                        _FP_CACHE[k] = v
    except Exception:
        pass
    return _FP_CACHE


def _save_fp_cache_unlocked():
    if _FP_CACHE is None:
        return
    tmp = None
    try:
        _FP_CACHE_PATH.parent.mkdir(parents=True, exist_ok=True)
        tmp = _FP_CACHE_PATH.with_suffix(f'.{os.getpid()}.{threading.get_ident()}.tmp')
        with open(tmp, 'w', encoding='utf-8') as f:
            f.write(json.dumps(_FP_CACHE, ensure_ascii=False))
            f.flush()
            os.fsync(f.fileno())
        for delay in (0.04, 0.1, 0.2, 0.0):
            try:
                os.replace(tmp, _FP_CACHE_PATH)
                tmp = None
                break
            except OSError as exc:
                if delay > 0 and getattr(exc, 'winerror', None) in (5, 32):
                    time.sleep(delay)
                    continue
                raise
    except Exception:
        pass
    finally:
        if tmp is not None:
            try:
                tmp.unlink(missing_ok=True)
            except OSError:
                pass


def remember_local_fingerprint(file_path, fingerprint, expected_etag=''):
    """Cache verified 32-hex content fingerprint for a local file's current stat."""
    if not file_path or not isinstance(fingerprint, str) or not re.fullmatch(r'[0-9a-fA-F]{32}', fingerprint):
        return False
    fingerprint = fingerprint.lower()
    try:
        norm_path = os.path.normcase(os.path.realpath(os.path.normpath(file_path)))
        st = os.stat(file_path)
    except OSError:
        return False
    if expected_etag and expected_etag != file_etag(st):
        return False
    key = _fp_stat_key(norm_path, st.st_size, st.st_mtime_ns)
    with _FP_CACHE_LOCK:
        cache = _load_fp_cache_unlocked()
        cache.pop(key, None)
        cache[key] = fingerprint
        while len(cache) > _FP_CACHE_MAX:
            cache.popitem(last=False)
        _save_fp_cache_unlocked()
    with _META_CACHE_LOCK:
        mem_key = (norm_path, st.st_size, st.st_mtime_ns)
        cached = _META_MEM_CACHE.get(mem_key)
        if cached:
            cached['fingerprint'] = fingerprint
            cached['complete'] = bool(cached['tailParsed'] and fingerprint)
    return True


def _lookup_cached_fingerprint(norm_path, st_size, st_mtime_ns):
    key = _fp_stat_key(norm_path, st_size, st_mtime_ns)
    with _FP_CACHE_LOCK:
        cache = _load_fp_cache_unlocked()
        val = cache.get(key)
        if val:
            cache.move_to_end(key)
            return val
    return ''


def _extract_balanced_dict(buf, start_pos=0):
    """Extract top-level << ... >> bytes starting at or after start_pos.

    Uses C-accelerated regex / memchr scans so multi-megabyte hex strings
    (e.g. large /ReaderProAnnos or /ReaderProGrids) parse in sub-millisecond time
    and hex strings immediately before `>>` (e.g. `<7b7d>>>`) are handled accurately.
    """
    idx = buf.find(b'<<', start_pos)
    if idx < 0:
        return None, -1, -1
    pos = idx + 2
    depth = 1
    while depth > 0:
        m = _DICT_SCAN_RE.search(buf, pos)
        if m is None:
            return None, -1, -1
        tok = m.group(0)
        if tok == b'<<':
            depth += 1
            pos = m.end()
        elif tok == b'>>':
            depth -= 1
            pos = m.end()
            if depth == 0:
                return buf[idx + 2:pos - 2], idx, pos
        elif tok == b'<':
            # Hex string `<...>` — jump directly to its closing `>`
            gt = buf.find(b'>', m.end())
            if gt < 0:
                return None, -1, -1
            pos = gt + 1
        elif tok == b'%':
            nl = buf.find(b'\n', m.end())
            rl = buf.find(b'\r', m.end())
            if nl < 0 and rl < 0:
                return None, -1, -1
            pos = (rl if nl < 0 else (nl if rl < 0 else min(nl, rl))) + 1
        else:  # b'(' literal string with balanced parentheses and escapes
            lit_depth = 1
            pos = m.end()
            while lit_depth > 0:
                lm = _LIT_SCAN_RE.search(buf, pos)
                if lm is None:
                    return None, -1, -1
                lt = lm.group(0)
                if lt == b'(':
                    lit_depth += 1
                elif lt == b')':
                    lit_depth -= 1
                pos = lm.end()
    return None, -1, -1


def _decode_png_predictor(raw, columns, predictor):
    if predictor < 10 or columns <= 0:
        return raw
    row_len = columns + 1
    if len(raw) % row_len != 0:
        return raw
    out = bytearray()
    prev = bytearray(columns)
    for r_off in range(0, len(raw), row_len):
        filt = raw[r_off]
        row = bytearray(raw[r_off + 1:r_off + row_len])
        if filt == 0:
            pass
        elif filt == 1:  # Sub
            for i in range(1, columns):
                row[i] = (row[i] + row[i - 1]) & 0xFF
        elif filt == 2:  # Up
            for i in range(columns):
                row[i] = (row[i] + prev[i]) & 0xFF
        elif filt == 3:  # Average
            for i in range(columns):
                left = row[i - 1] if i > 0 else 0
                row[i] = (row[i] + ((left + prev[i]) >> 1)) & 0xFF
        elif filt == 4:  # Paeth
            for i in range(columns):
                a = row[i - 1] if i > 0 else 0
                b = prev[i]
                c = prev[i - 1] if i > 0 else 0
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                row[i] = (row[i] + pr) & 0xFF
        out.extend(row)
        prev = row
    return bytes(out)


def _extract_stream_bytes(obj_buf, dict_end_pos, dict_inner):
    m = re.match(rb'\s*stream(?:\r\n|\n)', obj_buf[dict_end_pos:])
    if not m:
        return None
    stream_start = dict_end_pos + m.end()
    len_m = re.search(rb'/Length\s+(\d+)(?!\s+\d+\s+R)\b', dict_inner)
    if len_m:
        length = int(len_m.group(1))
        raw = obj_buf[stream_start:stream_start + length]
    else:
        end_idx = obj_buf.find(b'endstream', stream_start)
        if end_idx < 0:
            return None
        raw = obj_buf[stream_start:end_idx]
        if raw.endswith(b'\r\n'):
            raw = raw[:-2]
        elif raw.endswith((b'\n', b'\r')):
            raw = raw[:-1]

    filt_m = re.search(rb'/Filter\s*(?:\[\s*)?/([A-Za-z0-9_]+)', dict_inner)
    if filt_m:
        filt = filt_m.group(1)
        if filt != b'FlateDecode':
            return None
        max_out = 64 * 1024 * 1024
        decompressed = None
        for wbits in (zlib.MAX_WBITS, -15):
            try:
                decomp = zlib.decompressobj(wbits)
                chunk = decomp.decompress(raw, max_out + 1)
                if len(chunk) > max_out or decomp.unconsumed_tail:
                    return None
                tail = decomp.flush(max_out + 1 - len(chunk))
                if len(chunk) + len(tail) > max_out:
                    return None
                decompressed = chunk + tail
                break
            except zlib.error:
                continue
        if decompressed is None:
            return None
        raw = decompressed
        pred_m = re.search(rb'/Predictor\s+(\d+)', dict_inner)
        if pred_m:
            pred = int(pred_m.group(1))
            cols_m = re.search(rb'/Columns\s+(\d+)', dict_inner)
            cols = int(cols_m.group(1)) if cols_m else 1
            raw = _decode_png_predictor(raw, cols, pred)
    return raw


def _parse_xref_table_section(f, xref_offset, file_size):
    """Parse classic ASCII xref + trailer starting at xref_offset."""
    f.seek(xref_offset)
    chunk = f.read(min(262144, file_size - xref_offset))
    if not chunk.lstrip().startswith(b'xref'):
        return None
    tr_pos = chunk.find(b'trailer')
    while tr_pos < 0 and f.tell() < file_size and len(chunk) < 4 * 1024 * 1024:
        more = f.read(262144)
        if not more:
            break
        chunk += more
        tr_pos = chunk.find(b'trailer')
    if tr_pos < 0:
        return None
    trailer_inner, _, _ = _extract_balanced_dict(chunk, tr_pos + 7)
    if trailer_inner is None:
        return None

    entries = {}
    xref_text = chunk[:tr_pos]
    lines = xref_text.splitlines()
    idx = 0
    while idx < len(lines):
        line = lines[idx].strip()
        idx += 1
        if not line or line == b'xref':
            continue
        sub_m = re.fullmatch(rb'(\d+)\s+(\d+)', line)
        if sub_m:
            start_obj = int(sub_m.group(1))
            count = int(sub_m.group(2))
            for k in range(count):
                if idx >= len(lines):
                    break
                row = lines[idx].strip()
                idx += 1
                rm = re.match(rb'(\d{10})\s+(\d{5})\s+([nf])', row)
                if rm and rm.group(3) == b'n':
                    entries[start_obj + k] = ('offset', int(rm.group(1)), int(rm.group(2)))
    return {
        'kind': 'table',
        'dict': trailer_inner,
        'entries': entries,
    }


def _parse_xref_stream_section(f, xref_offset, file_size):
    """Parse PDF 1.5+ /Type /XRef stream object at xref_offset."""
    f.seek(xref_offset)
    chunk = f.read(min(262144, file_size - xref_offset))
    if not _OBJ_HEADER_RE.match(chunk.lstrip()):
        return None
    dict_inner, _, dict_end = _extract_balanced_dict(chunk, 0)
    if dict_inner is None or not re.search(rb'/Type\s*/XRef\b', dict_inner):
        return None
    len_m = re.search(rb'/Length\s+(\d+)(?!\s+\d+\s+R)\b', dict_inner)
    if len_m:
        needed = dict_end + int(len_m.group(1)) + 64
        if needed > len(chunk) and needed <= 8 * 1024 * 1024:
            chunk += f.read(needed - len(chunk))
    decoded = _extract_stream_bytes(chunk, dict_end, dict_inner)
    if decoded is None:
        return None
    w_m = re.search(rb'/W\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s*\]', dict_inner)
    if not w_m:
        return None
    w0, w1, w2 = int(w_m.group(1)), int(w_m.group(2)), int(w_m.group(3))
    stride = w0 + w1 + w2
    if stride <= 0:
        return None
    size_m = re.search(rb'/Size\s+(\d+)', dict_inner)
    total_size = int(size_m.group(1)) if size_m else 0
    idx_m = re.search(rb'/Index\s*\[([^\]]+)\]', dict_inner)
    if idx_m:
        nums = [int(x) for x in idx_m.group(1).split() if x.isdigit()]
        subsections = [(nums[i], nums[i + 1]) for i in range(0, len(nums) - 1, 2)]
    else:
        subsections = [(0, total_size)]

    entries = {}
    pos = 0
    for start_obj, count in subsections:
        for k in range(count):
            if pos + stride > len(decoded):
                break
            t = int.from_bytes(decoded[pos:pos + w0], 'big') if w0 > 0 else 1
            f1 = int.from_bytes(decoded[pos + w0:pos + w0 + w1], 'big') if w1 > 0 else 0
            f2 = int.from_bytes(decoded[pos + w0 + w1:pos + stride], 'big') if w2 > 0 else 0
            pos += stride
            obj_num = start_obj + k
            if t == 1:
                entries[obj_num] = ('offset', f1, f2)
            elif t == 2:
                entries[obj_num] = ('objstm', f1, f2)
    return {
        'kind': 'stream',
        'dict': dict_inner,
        'entries': entries,
    }


def _parse_xref_at(f, xref_offset, file_size):
    if xref_offset < 0 or xref_offset >= file_size:
        return None
    f.seek(xref_offset)
    head = f.read(32).lstrip()
    if head.startswith(b'xref'):
        return _parse_xref_table_section(f, xref_offset, file_size)
    return _parse_xref_stream_section(f, xref_offset, file_size)


def _lookup_entry_in_chain(f, start_xref, file_size, target_obj_num):
    visited = set()
    cur_xref = start_xref
    top_section = None
    while cur_xref is not None and cur_xref not in visited and len(visited) < 256:
        visited.add(cur_xref)
        sec = _parse_xref_at(f, cur_xref, file_size)
        if sec is None:
            return top_section, None
        if top_section is None:
            top_section = sec
        if target_obj_num in sec['entries']:
            return top_section, sec['entries'][target_obj_num]
        prev_m = re.search(rb'/Prev\s+(\d+)\b', sec['dict'])
        cur_xref = int(prev_m.group(1)) if prev_m else None
    return top_section, None


def _read_indirect_dict_object(f, start_xref, file_size, obj_num):
    """Read dictionary inner bytes `<< ... >>` of indirect object `obj_num`."""
    _, loc = _lookup_entry_in_chain(f, start_xref, file_size, obj_num)
    if not loc:
        return None
    if loc[0] == 'offset':
        offset = loc[1]
        if offset <= 0 or offset >= file_size:
            return None
        f.seek(offset)
        # Read with exponential growth so large ReaderProAnnos / ReaderProGrids
        # (multi-megabyte hex strings) finish in 2-3 reads instead of O(N^2) scans.
        chunk = f.read(min(262144, file_size - offset))
        dict_inner, _, _ = _extract_balanced_dict(chunk, 0)
        step = 1024 * 1024
        max_bytes = 64 * 1024 * 1024
        while dict_inner is None and f.tell() < file_size and len(chunk) < max_bytes:
            more = f.read(min(step, file_size - f.tell(), max_bytes - len(chunk)))
            if not more:
                break
            chunk += more
            dict_inner, _, _ = _extract_balanced_dict(chunk, 0)
            step = min(step * 2, 8 * 1024 * 1024)
        return dict_inner
    if loc[0] == 'objstm':
        stm_obj_num, target_idx = loc[1], loc[2]
        _, stm_loc = _lookup_entry_in_chain(f, start_xref, file_size, stm_obj_num)
        if not stm_loc or stm_loc[0] != 'offset':
            return None
        f.seek(stm_loc[1])
        chunk = f.read(min(524288, file_size - stm_loc[1]))
        stm_dict, _, dict_end = _extract_balanced_dict(chunk, 0)
        if stm_dict is None or not re.search(rb'/Type\s*/ObjStm\b', stm_dict):
            return None
        len_m = re.search(rb'/Length\s+(\d+)(?!\s+\d+\s+R)\b', stm_dict)
        if len_m:
            needed = dict_end + int(len_m.group(1)) + 64
            if needed > len(chunk) and needed <= 32 * 1024 * 1024:
                chunk += f.read(needed - len(chunk))
        decoded = _extract_stream_bytes(chunk, dict_end, stm_dict)
        if decoded is None:
            return None
        first_m = re.search(rb'/First\s+(\d+)\b', stm_dict)
        n_m = re.search(rb'/N\s+(\d+)\b', stm_dict)
        if not first_m or not n_m:
            return None
        first_off = int(first_m.group(1))
        n_count = int(n_m.group(1))
        header_tokens = decoded[:first_off].split()
        if len(header_tokens) < n_count * 2 or target_idx >= n_count:
            return None
        pairs = [(int(header_tokens[2 * i]), int(header_tokens[2 * i + 1])) for i in range(n_count)]
        if pairs[target_idx][0] != obj_num:
            # Fallback search by object number
            matched_i = next((i for i, (onum, _) in enumerate(pairs) if onum == obj_num), -1)
            if matched_i < 0:
                return None
            target_idx = matched_i
        rel_start = first_off + pairs[target_idx][1]
        rel_end = (first_off + pairs[target_idx + 1][1]) if (target_idx + 1 < n_count) else len(decoded)
        obj_slice = decoded[rel_start:rel_end]
        dict_inner, _, _ = _extract_balanced_dict(obj_slice, 0)
        return dict_inner
    return None


def _extract_hex_json(info_bytes, key_bytes):
    m = re.search(rb'/' + key_bytes + rb'\s*<([0-9a-fA-F\s]*)>', info_bytes)
    if not m:
        return None
    hex_clean = re.sub(rb'\s+', b'', m.group(1))
    if not hex_clean:
        return {}
    if len(hex_clean) % 2 != 0:
        hex_clean += b'0'
    raw = bytes.fromhex(hex_clean.decode('ascii'))
    return json.loads(raw.decode('utf-8'))


def _extract_hex_str(info_bytes, key_bytes):
    m = re.search(rb'/' + key_bytes + rb'\s*<([0-9a-fA-F\s]*)>', info_bytes)
    if not m:
        return ''
    return re.sub(rb'\s+', b'', m.group(1)).decode('ascii').lower()


def _find_last_startxref(f, file_size):
    tail_len = min(file_size, 65536)
    f.seek(file_size - tail_len)
    tail = f.read(tail_len)
    matches = list(_STARTXREF_RE.finditer(tail))
    if not matches:
        return None, tail
    return int(matches[-1].group(1)), tail


def read_pdf_tail_meta(file_path):
    """Fast O(tail) extraction of ReaderProAnnos, ReaderProGrids, and ReaderProFp."""
    with _get_file_op_lock(file_path):
        return _read_tail_locked(file_path)


def _read_tail_locked(file_path):
    norm_path = os.path.normcase(os.path.realpath(os.path.normpath(file_path)))
    st = os.stat(file_path)
    mem_key = (norm_path, st.st_size, st.st_mtime_ns)
    with _META_CACHE_LOCK:
        cached = _META_MEM_CACHE.get(mem_key)
        if cached is not None:
            _META_MEM_CACHE.move_to_end(mem_key)
            return dict(cached)

    cached_fp = _lookup_cached_fingerprint(norm_path, st.st_size, st.st_mtime_ns)
    result = {
        'ok': True,
        'size': st.st_size,
        'etag': file_etag(st),
        'mtimeNs': st.st_mtime_ns,
        'annotations': {},
        'pageGrids': {},
        'fingerprint': cached_fp,
        'tailParsed': False,
        'complete': False,
    }

    with open(file_path, 'rb') as f:
        sig = f.read(5)
        if sig != b'%PDF-':
            result['ok'] = False
            result['error'] = '不是有效的 PDF 文件'
            return result
        start_xref, _ = _find_last_startxref(f, st.st_size)
        if start_xref is not None:
            top_sec = _parse_xref_at(f, start_xref, st.st_size)
            if top_sec is not None and not re.search(rb'/Encrypt\b', top_sec['dict']):
                info_m = re.search(rb'/Info\s+(\d+)\s+(\d+)\s+R\b', top_sec['dict'])
                if not info_m:
                    # Valid unencrypted trailer with NO /Info dict -> guaranteed zero embedded annotations
                    result['tailParsed'] = True
                else:
                    info_num = int(info_m.group(1))
                    info_bytes = _read_indirect_dict_object(f, start_xref, st.st_size, info_num)
                    if info_bytes is not None and not re.search(rb'/ReaderPro(?:Annos|Grids|Fp)\s+\d+\s+\d+\s+R\b', info_bytes):
                        result['tailParsed'] = True
                        fp = _extract_hex_str(info_bytes, b'ReaderProFp')
                        if re.fullmatch(r'[0-9a-f]{32}', fp):
                            result['fingerprint'] = fp
                        try:
                            annos = _extract_hex_json(info_bytes, b'ReaderProAnnos')
                            if isinstance(annos, dict):
                                result['annotations'] = annos
                        except Exception as exc:
                            result['annotationError'] = str(exc)
                        try:
                            grids = _extract_hex_json(info_bytes, b'ReaderProGrids')
                            if isinstance(grids, dict):
                                result['pageGrids'] = grids
                        except Exception:
                            pass

    if result['tailParsed'] and result['fingerprint']:
        result['complete'] = True
        if result['fingerprint'] != cached_fp:
            remember_local_fingerprint(file_path, result['fingerprint'], result['etag'])

    weight = _meta_bytes(result) + _meta_bytes(norm_path) + 256
    invalidate_meta(file_path)
    if weight <= _META_CACHE_MAX_BYTES:
        with _META_CACHE_LOCK:
            _META_MEM_CACHE[mem_key] = dict(result)
            _META_WEIGHTS[mem_key] = weight
            while len(_META_MEM_CACHE) > _META_MEM_CACHE_MAX or sum(_META_WEIGHTS.values()) > _META_CACHE_MAX_BYTES:
                evicted, _ = _META_MEM_CACHE.popitem(last=False)
                _META_WEIGHTS.pop(evicted, None)
    return result


_READER_PRO_INFO_KEYS = (b'/ReaderProAnnos', b'/ReaderProGrids', b'/ReaderProFp')
_PDF_TOKEN_DELIMS = frozenset(b' \t\r\n\f\x00()<>[]{}/%')


def _strip_reader_pro_keys(info_inner):
    """Remove /ReaderProAnnos, /ReaderProGrids, /ReaderProFp from raw Info dict inner bytes.

    Handles hex strings (<...>), balanced/escaped literal strings ((...)), indirect
    object references (N G R), and null values without matching inside other string values.
    """
    if not info_inner:
        return b''
    data = bytes(info_inner)
    n = len(data)
    out = bytearray()
    i = 0
    while i < n:
        ch = data[i]
        # Preserve nested dict delimiters and string values of unrelated keys verbatim.
        if ch == 0x3C:  # '<'
            if i + 1 < n and data[i + 1] == 0x3C:
                out.extend(b'<<')
                i += 2
                continue
            end = data.find(b'>', i + 1)
            if end == -1:
                out.append(ch)
                i += 1
            else:
                out.extend(data[i:end + 1])
                i = end + 1
            continue
        if ch == 0x28:  # '('
            depth = 1
            k = i + 1
            while k < n and depth > 0:
                b_ch = data[k]
                if b_ch == 0x5C:
                    k += 2
                    continue
                if b_ch == 0x28:
                    depth += 1
                elif b_ch == 0x29:
                    depth -= 1
                k += 1
            out.extend(data[i:k])
            i = k
            continue

        matched_key = None
        if ch == 0x2F:  # '/'
            for key in _READER_PRO_INFO_KEYS:
                end_k = i + len(key)
                if data[i:end_k] == key and (end_k >= n or data[end_k] in _PDF_TOKEN_DELIMS):
                    matched_key = key
                    break
        if matched_key is None:
            out.append(ch)
            i += 1
            continue

        j = i + len(matched_key)
        while j < n and data[j] in b' \t\r\n\f\x00':
            j += 1
        if j >= n:
            break
        vch = data[j]
        if vch == 0x3C:  # '<...>' hex string
            end = data.find(b'>', j + 1)
            if end == -1:
                out.extend(data[i:j])
                i = j
            else:
                i = end + 1
        elif vch == 0x28:  # '(...)' literal string with balanced parens & escapes
            depth = 1
            k = j + 1
            while k < n and depth > 0:
                b_ch = data[k]
                if b_ch == 0x5C:
                    k += 2
                    continue
                if b_ch == 0x28:
                    depth += 1
                elif b_ch == 0x29:
                    depth -= 1
                k += 1
            if depth != 0:
                out.extend(data[i:j])
                i = j
            else:
                i = k
        else:
            m_ref = re.match(rb'(?:\d+\s+\d+\s+R|null)(?=[\s()<>[\]{}/%]|$)', data[j:])
            if m_ref:
                i = j + m_ref.end()
            else:
                out.extend(data[i:j])
                i = j
    return bytes(out).strip()


def _extract_trailer_clause(dict_inner, key_bytes):
    """Extract raw `/Key ...` value from trailer/xref dict for /Root or /ID."""
    if key_bytes == b'Root':
        m = re.search(rb'/Root\s+\d+\s+\d+\s+R\b', dict_inner)
        return m.group(0) if m else None
    if key_bytes == b'ID':
        m = re.search(rb'/ID\s*\[\s*(?:<[0-9a-fA-F\s]*>|\((?:\\.|[^\\)])*\))\s*(?:<[0-9a-fA-F\s]*>|\((?:\\.|[^\\)])*\))\s*\]', dict_inner)
        return m.group(0) if m else None
    return None


def _detect_inc_rev_marker(src, sec, cur_eof, cur_xref):
    """Verify whether the revision at `(cur_xref, cur_eof)` is a replaceable ReaderPro revision.

    Locates `%ReaderProIncRev <base_eof> <base_xref>` directly via the parsed `/Info`
    object offset in `sec['entries']`, so detection is O(1) and completely independent
    of annotation payload size (works for 100 B or 50 MB /ReaderProAnnos).
    Also confirms the revision contains only ReaderPro's own objects (info + optional xref),
    so third-party incremental edits appended after a ReaderPro revision are never stripped.
    """
    if not sec or re.search(rb'/Encrypt\b', sec['dict']):
        return None
    info_m = re.search(rb'/Info\s+(\d+)\s+(\d+)\s+R\b', sec['dict'])
    prev_m = re.search(rb'/Prev\s+(\d+)\b', sec['dict'])
    if not info_m or not prev_m:
        return None
    info_num = int(info_m.group(1))
    prev_xref = int(prev_m.group(1))

    entries = sec['entries']
    loc = entries.get(info_num)
    if not loc or loc[0] != 'offset':
        return None
    info_off = loc[1]
    if not (0 < info_off < cur_eof):
        return None

    # Only strip revisions that exclusively hold ReaderPro's /Info (and XRef stream if PDF 1.5+).
    if sec['kind'] == 'table':
        if set(entries.keys()) != {info_num}:
            return None
    else:
        allowed = {info_num, info_num + 1}
        if not entries or not set(entries.keys()).issubset(allowed):
            return None
        xref_loc = entries.get(info_num + 1)
        if xref_loc is not None and (xref_loc[0] != 'offset' or xref_loc[1] != cur_xref):
            return None

    probe_start = max(0, info_off - 128)
    src.seek(probe_start)
    probe = src.read(info_off - probe_start)
    m = _INC_MARKER_END_RE.search(probe)
    if not m:
        return None
    cand_eof = int(m.group(1))
    cand_xref = int(m.group(2))
    marker_abs_pos = probe_start + m.start()
    if cand_eof != marker_abs_pos or cand_xref != prev_xref:
        return None
    if not (0 < cand_xref < cand_eof < cur_eof):
        return None
    return cand_eof, cand_xref


def _resolve_base_before_inc_revs(src, last_xref, file_size):
    """Walk backwards across any contiguous trailing `%ReaderProIncRev` chain.

    Returns `(base_eof, base_xref, base_sec, top_sec, collapsed_count)` or `None`
    if the xref structure cannot be parsed.
    """
    cur_eof = file_size
    cur_xref = last_xref
    top_sec = None
    collapsed = 0
    visited = set()
    while cur_xref not in visited and collapsed < _MAX_INC_COLLAPSE_DEPTH:
        visited.add(cur_xref)
        sec = _parse_xref_at(src, cur_xref, cur_eof)
        if sec is None:
            return None
        if top_sec is None:
            top_sec = sec
        inc = _detect_inc_rev_marker(src, sec, cur_eof, cur_xref)
        if inc is None:
            return cur_eof, cur_xref, sec, top_sec, collapsed
        cur_eof, cur_xref = inc
        collapsed += 1
    # Safety cap exceeded without reaching a non-ReaderPro base
    sec = _parse_xref_at(src, cur_xref, cur_eof)
    if sec is None:
        return None
    return cur_eof, cur_xref, sec, top_sec, collapsed


def _build_inc_rev_tail(src, base_eof, base_xref, base_sec, info_inner_bytes, id_clause):
    """Construct a single `%ReaderProIncRev` incremental revision payload."""
    size_m = re.search(rb'/Size\s+(\d+)\b', base_sec['dict'])
    root_clause = _extract_trailer_clause(base_sec['dict'], b'Root')
    if not size_m or not root_clause:
        return None
    base_obj_size = int(size_m.group(1))
    if base_obj_size <= 0:
        return None

    src.seek(max(0, base_eof - 1))
    last_byte = src.read(1)
    leading_nl = b'' if last_byte in (b'\n', b'\r') else b'\n'
    marker_pos = base_eof + len(leading_nl)
    marker_line = f'%ReaderProIncRev {marker_pos} {base_xref}\n'.encode('ascii')
    info_obj_num = base_obj_size
    info_obj_offset = marker_pos + len(marker_line)
    info_obj_bytes = (
        f'{info_obj_num} 0 obj\n<<\n'.encode('ascii')
        + info_inner_bytes
        + b'\n>>\nendobj\n'
    )

    if base_sec['kind'] == 'table':
        xref_offset = info_obj_offset + len(info_obj_bytes)
        trailer_parts = [
            f'/Size {info_obj_num + 1}'.encode('ascii'),
            root_clause,
            f'/Info {info_obj_num} 0 R'.encode('ascii'),
            f'/Prev {base_xref}'.encode('ascii'),
        ]
        if id_clause:
            trailer_parts.append(id_clause)
        xref_and_trailer = (
            f'xref\n{info_obj_num} 1\n{info_obj_offset:010d} 00000 n \n'.encode('ascii')
            + b'trailer\n<< ' + b' '.join(trailer_parts) + b' >>\n'
            + f'startxref\n{xref_offset}\n%%EOF\n'.encode('ascii')
        )
        return leading_nl + marker_line + info_obj_bytes + xref_and_trailer

    xref_obj_num = info_obj_num + 1
    xref_obj_offset = info_obj_offset + len(info_obj_bytes)
    raw_xref_entries = (
        b'\x01' + info_obj_offset.to_bytes(8, 'big') + (0).to_bytes(2, 'big')
        + b'\x01' + xref_obj_offset.to_bytes(8, 'big') + (0).to_bytes(2, 'big')
    )
    comp_xref = zlib.compress(raw_xref_entries)
    xref_dict_parts = [
        b'/Type /XRef',
        f'/Size {xref_obj_num + 1}'.encode('ascii'),
        root_clause,
        f'/Info {info_obj_num} 0 R'.encode('ascii'),
        f'/Prev {base_xref}'.encode('ascii'),
        f'/Index [ {info_obj_num} 2 ]'.encode('ascii'),
        b'/W [ 1 8 2 ]',
        b'/Filter /FlateDecode',
        f'/Length {len(comp_xref)}'.encode('ascii'),
    ]
    if id_clause:
        xref_dict_parts.append(id_clause)
    xref_stream_obj = (
        f'{xref_obj_num} 0 obj\n<< '.encode('ascii')
        + b' '.join(xref_dict_parts)
        + b' >>\nstream\n'
        + comp_xref
        + b'\nendstream\nendobj\n'
        + f'startxref\n{xref_obj_offset}\n%%EOF\n'.encode('ascii')
    )
    return leading_nl + marker_line + info_obj_bytes + xref_stream_obj


def _atomic_rewrite_with_tail(target_path, base_eof, tail_payload, expected_etag=''):
    """Atomically write `target_path[:base_eof] + tail_payload` over `target_path`."""
    fd, temp_target = tempfile.mkstemp(
        prefix='.reader-save-', suffix='.tmp', dir=os.path.dirname(target_path)
    )
    try:
        with open(target_path, 'rb') as src:
            with os.fdopen(fd, 'wb') as dst:
                fd = None
                remaining = base_eof
                while remaining > 0:
                    chunk = src.read(min(1024 * 1024, remaining))
                    if not chunk:
                        raise IOError('读取原 PDF 基础字节意外中断')
                    dst.write(chunk)
                    remaining -= len(chunk)
                dst.write(tail_payload)
                dst.flush()
                os.fsync(dst.fileno())
    except Exception:
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass
        if os.path.exists(temp_target):
            try:
                os.unlink(temp_target)
            except OSError:
                pass
        raise

    # All source handles are closed BEFORE `os.replace` so Windows allows atomic replacement.
    try:
        os_replace = getattr(sys.modules.get('server'), 'os', os).replace
        for _delay in (0.04, 0.1, 0.2, 0.4, 0.0):
            try:
                check_version(target_path, expected_etag)
                os_replace(temp_target, target_path)
                invalidate_meta(target_path)
                break
            except OSError as exc:
                if _delay > 0 and getattr(exc, 'winerror', None) in (5, 32):
                    time.sleep(_delay)
                    continue
                raise
    finally:
        if os.path.exists(temp_target):
            try:
                os.unlink(temp_target)
            except OSError:
                pass


def compact_stacked_inc_revs_if_needed(target_path):
    """Losslessly collapse >= 2 redundant stacked `%ReaderProIncRev` blocks into 1.

    Fast O(1) check (< 0.2 ms) on healthy PDFs with 0 or 1 incremental revision.
    When a file was bloated by older un-replaced saves, atomically preserves the
    exact original base PDF bytes and the exact latest `/Info` dictionary bytes
    while discarding redundant intermediate snapshots.
    """
    target_path = os.path.abspath(os.path.normpath(target_path))
    if not os.path.isfile(target_path):
        return {'compacted': False, 'reason': 'missing_file'}

    norm_path = os.path.normcase(target_path)
    lock = _get_file_op_lock(norm_path)
    with lock:
        try:
            with open(target_path, 'rb') as src:
                st_before = os.fstat(src.fileno())
                file_size = st_before.st_size
                if file_size < 32 or src.read(5) != b'%PDF-':
                    return {'compacted': False, 'reason': 'invalid_pdf'}

                last_xref, _ = _find_last_startxref(src, file_size)
                if last_xref is None:
                    return {'compacted': False, 'reason': 'no_startxref'}

                # Fast 2-hop probe: exit immediately unless at least TWO stacked
                # `%ReaderProIncRev` revisions exist at the tail.
                top_sec = _parse_xref_at(src, last_xref, file_size)
                inc1 = _detect_inc_rev_marker(src, top_sec, file_size, last_xref)
                if inc1 is None:
                    return {'compacted': False, 'collapsed': 0}
                prev_eof, prev_xref = inc1
                prev_sec = _parse_xref_at(src, prev_xref, prev_eof)
                inc2 = _detect_inc_rev_marker(src, prev_sec, prev_eof, prev_xref)
                if inc2 is None:
                    return {'compacted': False, 'collapsed': 1}

                resolved = _resolve_base_before_inc_revs(src, last_xref, file_size)
                if resolved is None:
                    return {'compacted': False, 'reason': 'unparsed_chain'}
                base_eof, base_xref, base_sec, top_sec, collapsed = resolved
                if collapsed < 2:
                    return {'compacted': False, 'collapsed': collapsed}
                if re.search(rb'/Encrypt\b', base_sec['dict']):
                    return {'compacted': False, 'reason': 'encrypted'}

                top_info_m = re.search(rb'/Info\s+(\d+)\s+(\d+)\s+R\b', top_sec['dict'])
                if not top_info_m:
                    return {'compacted': False, 'reason': 'missing_top_info'}
                top_info_bytes = _read_indirect_dict_object(
                    src, last_xref, file_size, int(top_info_m.group(1))
                )
                if top_info_bytes is None:
                    return {'compacted': False, 'reason': 'unreadable_top_info'}

                id_clause = (
                    _extract_trailer_clause(base_sec['dict'], b'ID')
                    or _extract_trailer_clause(top_sec['dict'], b'ID')
                )
                tail_payload = _build_inc_rev_tail(
                    src, base_eof, base_xref, base_sec, top_info_bytes.strip(), id_clause
                )
                if tail_payload is None:
                    return {'compacted': False, 'reason': 'build_tail_failed'}

                old_fp = _lookup_cached_fingerprint(norm_path, st_before.st_size, st_before.st_mtime_ns)
                if not old_fp:
                    fp_cand = _extract_hex_str(top_info_bytes, b'ReaderProFp')
                    if re.fullmatch(r'[0-9a-f]{32}', fp_cand):
                        old_fp = fp_cand

            _atomic_rewrite_with_tail(target_path, base_eof, tail_payload, file_etag(st_before))
            st_after = os.stat(target_path)
            if old_fp:
                remember_local_fingerprint(target_path, old_fp)
            return {
                'compacted': True,
                'collapsed': collapsed,
                'oldBytes': file_size,
                'newBytes': st_after.st_size,
                'etag': f'"{st_after.st_mtime_ns:x}-{st_after.st_size:x}"',
            }
        except (OSError, PdfVersionConflict) as exc:
            return {'compacted': False, 'reason': 'io_error', 'error': str(exc)}


def save_pdf_meta_incremental(target_path, annotations_str, page_grids_str='{}', fingerprint='', expected_etag=''):
    """Atomically update ReaderProAnnos/ReaderProGrids/ReaderProFp via incremental PDF revision.

    Locates previous `%ReaderProIncRev` block(s) directly via XRef `/Info` offsets
    (no 64 KiB tail window limit) and collapses any stacked chain back to the true
    base PDF, so repeated saves never bloat file size regardless of annotation size.
    Returns `{'ok': True, ...}` on success, or `{'ok': False, 'fallback': True}` if unsupported.
    """
    target_path = os.path.abspath(os.path.normpath(target_path))
    check_version(target_path, expected_etag)
    if not os.path.isfile(target_path):
        return {'ok': False, 'fallback': True, 'reason': 'missing_file'}

    norm_path = os.path.normcase(target_path)
    lock = _get_file_op_lock(norm_path)
    with lock:
        check_version(target_path, expected_etag)
        with open(target_path, 'rb') as src:
            file_size = os.fstat(src.fileno()).st_size
            if file_size < 32 or src.read(5) != b'%PDF-':
                return {'ok': False, 'fallback': True, 'reason': 'invalid_pdf'}

            last_xref, _ = _find_last_startxref(src, file_size)
            if last_xref is None:
                return {'ok': False, 'fallback': True, 'reason': 'no_startxref'}

            resolved = _resolve_base_before_inc_revs(src, last_xref, file_size)
            if resolved is None:
                return {'ok': False, 'fallback': True, 'reason': 'unparsed_xref'}
            base_eof, base_xref, base_sec, top_sec, collapsed = resolved

            base_dict = base_sec['dict']
            if re.search(rb'/Encrypt\b', base_dict):
                return {'ok': False, 'fallback': True, 'reason': 'encrypted'}

            size_m = re.search(rb'/Size\s+(\d+)\b', base_dict)
            root_clause = _extract_trailer_clause(base_dict, b'Root')
            if not size_m or not root_clause:
                return {'ok': False, 'fallback': True, 'reason': 'missing_root_or_size'}
            if int(size_m.group(1)) <= 0:
                return {'ok': False, 'fallback': True, 'reason': 'invalid_size'}

            # Preserve existing /Info entries (Title, Author, CreationDate, etc.)
            preserved_info = b''
            info_m = re.search(rb'/Info\s+(\d+)\s+(\d+)\s+R\b', base_dict)
            if info_m:
                old_info_bytes = _read_indirect_dict_object(src, base_xref, base_eof, int(info_m.group(1)))
                if old_info_bytes is None:
                    return {'ok': False, 'fallback': True, 'reason': 'unreadable_info'}
                preserved_info = _strip_reader_pro_keys(old_info_bytes)

            id_clause = (
                _extract_trailer_clause(base_dict, b'ID')
                or _extract_trailer_clause(top_sec['dict'], b'ID')
            )
            clean_fp = fingerprint.strip().lower() if isinstance(fingerprint, str) else ''
            has_valid_fp = bool(re.fullmatch(r'[0-9a-f]{32}', clean_fp))
            if not id_clause and has_valid_fp:
                fp_hex_b = clean_fp.encode('ascii')
                id_clause = b'/ID [<' + fp_hex_b + b'> <' + fp_hex_b + b'>]'

            annos_hex = (annotations_str or '{}').encode('utf-8').hex().encode('ascii')
            info_parts = []
            if preserved_info:
                info_parts.append(preserved_info)
            info_parts.append(b'/ReaderProAnnos <' + annos_hex + b'>')
            if page_grids_str and page_grids_str != '{}':
                grids_hex = page_grids_str.encode('utf-8').hex().encode('ascii')
                info_parts.append(b'/ReaderProGrids <' + grids_hex + b'>')
            if has_valid_fp:
                info_parts.append(b'/ReaderProFp <' + clean_fp.encode('ascii') + b'>')

            tail_payload = _build_inc_rev_tail(
                src, base_eof, base_xref, base_sec, b'\n'.join(info_parts), id_clause
            )
            if tail_payload is None:
                return {'ok': False, 'fallback': True, 'reason': 'build_tail_failed'}

        _atomic_rewrite_with_tail(target_path, base_eof, tail_payload, expected_etag)
        st_after = os.stat(target_path)
        if has_valid_fp:
            remember_local_fingerprint(target_path, clean_fp)
        return {
            'ok': True,
            'path': target_path,
            'bytes': st_after.st_size,
            'etag': f'"{st_after.st_mtime_ns:x}-{st_after.st_size:x}"',
            'incremental': True,
            'collapsed': collapsed,
        }
