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

_FP_CACHE_LOCK = threading.Lock()
_FP_CACHE = None  # key -> fingerprint (32-char hex)
_FP_CACHE_MAX = 512
_FP_CACHE_PATH = Path(__file__).resolve().parents[2] / '.latex-manager' / 'pdf_fp_cache.json'

_INC_MARKER_RE = re.compile(rb'%ReaderProIncRev\s+(\d+)\s+(\d+)\r?\n')
_STARTXREF_RE = re.compile(rb'startxref\s+(\d+)\s+%%EOF')
_OBJ_HEADER_RE = re.compile(rb'(\d+)\s+(\d+)\s+obj\b')
_REF_RE_TEMPLATE = rb'/%s\s+(\d+)\s+(\d+)\s+R\b'
_INT_ENTRY_RE_TEMPLATE = rb'/%s\s+(\d+)\b'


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
    try:
        _FP_CACHE_PATH.parent.mkdir(parents=True, exist_ok=True)
        tmp = _FP_CACHE_PATH.with_suffix(f'.{os.getpid()}.{threading.get_ident()}.tmp')
        tmp.write_text(json.dumps(_FP_CACHE, ensure_ascii=False), encoding='utf-8')
        os.replace(tmp, _FP_CACHE_PATH)
    except Exception:
        pass


def remember_local_fingerprint(file_path, fingerprint):
    """Cache verified 32-hex content fingerprint for a local file's current stat."""
    if not file_path or not isinstance(fingerprint, str) or not re.fullmatch(r'[0-9a-fA-F]{32}', fingerprint):
        return False
    fingerprint = fingerprint.lower()
    try:
        norm_path = os.path.normcase(os.path.abspath(os.path.normpath(file_path)))
        st = os.stat(file_path)
    except OSError:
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
    """Extract top-level << ... >> bytes starting at or after start_pos."""
    idx = buf.find(b'<<', start_pos)
    if idx < 0:
        return None, -1, -1
    n = len(buf)
    pos = idx + 2
    depth = 1
    in_literal = 0
    while pos < n and depth > 0:
        ch = buf[pos]
        if in_literal > 0:
            if ch == 0x5C:  # backslash
                pos += 2
                continue
            if ch == 0x28:  # '('
                in_literal += 1
            elif ch == 0x29:  # ')'
                in_literal -= 1
            pos += 1
            continue
        if ch == 0x25:  # '%' comment
            nl = buf.find(b'\n', pos)
            rl = buf.find(b'\r', pos)
            if nl < 0 and rl < 0:
                break
            pos = min(x for x in (nl, rl) if x >= 0) + 1
            continue
        if ch == 0x28:  # '('
            in_literal = 1
            pos += 1
            continue
        if ch == 0x3C and pos + 1 < n and buf[pos + 1] == 0x3C:  # '<<'
            depth += 1
            pos += 2
            continue
        if ch == 0x3E and pos + 1 < n and buf[pos + 1] == 0x3E:  # '>>'
            depth -= 1
            pos += 2
            if depth == 0:
                return buf[idx + 2:pos - 2], idx, pos
            continue
        pos += 1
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
        try:
            raw = zlib.decompress(raw)
        except zlib.error:
            try:
                raw = zlib.decompress(raw, -15)
            except zlib.error:
                return None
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
    while cur_xref is not None and cur_xref not in visited and len(visited) < 16:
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
        # Read incrementally in case ReaderProAnnos is several megabytes
        chunk = f.read(min(262144, file_size - offset))
        dict_inner, _, _ = _extract_balanced_dict(chunk, 0)
        while dict_inner is None and f.tell() < file_size and len(chunk) < 32 * 1024 * 1024:
            more = f.read(min(1024 * 1024, file_size - f.tell()))
            if not more:
                break
            chunk += more
            dict_inner, _, _ = _extract_balanced_dict(chunk, 0)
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
    norm_path = os.path.normcase(os.path.abspath(os.path.normpath(file_path)))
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
                    if info_bytes is not None:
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
            remember_local_fingerprint(file_path, result['fingerprint'])

    with _META_CACHE_LOCK:
        _META_MEM_CACHE[mem_key] = dict(result)
        while len(_META_MEM_CACHE) > _META_MEM_CACHE_MAX:
            _META_MEM_CACHE.popitem(last=False)
    return result


def _strip_reader_pro_keys(info_inner):
    """Remove /ReaderProAnnos, /ReaderProGrids, /ReaderProFp from raw Info dict inner bytes."""
    if not info_inner:
        return b''
    cleaned = re.sub(
        rb'/(?:ReaderProAnnos|ReaderProGrids|ReaderProFp)\s*(?:<[0-9a-fA-F\s]*>|\((?:\\.|[^\\)])*\))',
        b'',
        info_inner,
    )
    return cleaned.strip()


def _extract_trailer_clause(dict_inner, key_bytes):
    """Extract raw `/Key ...` value from trailer/xref dict for /Root or /ID."""
    if key_bytes == b'Root':
        m = re.search(rb'/Root\s+\d+\s+\d+\s+R\b', dict_inner)
        return m.group(0) if m else None
    if key_bytes == b'ID':
        m = re.search(rb'/ID\s*\[\s*(?:<[0-9a-fA-F\s]*>|\((?:\\.|[^\\)])*\))\s*(?:<[0-9a-fA-F\s]*>|\((?:\\.|[^\\)])*\))\s*\]', dict_inner)
        return m.group(0) if m else None
    return None


def save_pdf_meta_incremental(target_path, annotations_str, page_grids_str='{}', fingerprint=''):
    """Atomically update ReaderProAnnos/ReaderProGrids/ReaderProFp via O(1) incremental PDF revision.

    If the PDF already ends with a previous `%ReaderProIncRev` block written by this service,
    replaces that tail block in-place so repeated saves never grow the file size.
    Returns `{'ok': True, ...}` on success, or `{'ok': False, 'fallback': True}` if unsupported.
    """
    target_path = os.path.abspath(os.path.normpath(target_path))
    if not os.path.isfile(target_path):
        return {'ok': False, 'fallback': True, 'reason': 'missing_file'}

    with open(target_path, 'rb') as src:
        file_size = os.fstat(src.fileno()).st_size
        if file_size < 32 or src.read(5) != b'%PDF-':
            return {'ok': False, 'fallback': True, 'reason': 'invalid_pdf'}

        last_xref, tail = _find_last_startxref(src, file_size)
        if last_xref is None:
            return {'ok': False, 'fallback': True, 'reason': 'no_startxref'}

        # Check if the file ends with our own replaceable incremental revision
        base_eof = file_size
        base_xref = last_xref
        tail_offset = file_size - len(tail)
        inc_matches = list(_INC_MARKER_RE.finditer(tail))
        if inc_matches:
            last_inc = inc_matches[-1]
            cand_eof = int(last_inc.group(1))
            cand_xref = int(last_inc.group(2))
            marker_abs_pos = tail_offset + last_inc.start()
            if cand_eof == marker_abs_pos and 0 < cand_xref < cand_eof:
                base_eof = cand_eof
                base_xref = cand_xref

        base_sec = _parse_xref_at(src, base_xref, base_eof)
        if base_sec is None:
            return {'ok': False, 'fallback': True, 'reason': 'unparsed_xref'}

        base_dict = base_sec['dict']
        if re.search(rb'/Encrypt\b', base_dict):
            return {'ok': False, 'fallback': True, 'reason': 'encrypted'}

        size_m = re.search(rb'/Size\s+(\d+)\b', base_dict)
        root_clause = _extract_trailer_clause(base_dict, b'Root')
        if not size_m or not root_clause:
            return {'ok': False, 'fallback': True, 'reason': 'missing_root_or_size'}
        base_obj_size = int(size_m.group(1))
        if base_obj_size <= 0:
            return {'ok': False, 'fallback': True, 'reason': 'invalid_size'}

        # Preserve existing /Info entries (Title, Author, CreationDate, etc.)
        preserved_info = b''
        info_m = re.search(rb'/Info\s+(\d+)\s+(\d+)\s+R\b', base_dict)
        if info_m:
            old_info_bytes = _read_indirect_dict_object(src, base_xref, base_eof, int(info_m.group(1)))
            if old_info_bytes is None:
                return {'ok': False, 'fallback': True, 'reason': 'unreadable_info'}
            preserved_info = _strip_reader_pro_keys(old_info_bytes)

        id_clause = _extract_trailer_clause(base_dict, b'ID')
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

        # Ensure clean newline before our incremental marker if base file didn't end with newline
        src.seek(max(0, base_eof - 1))
        last_byte = src.read(1)
        leading_nl = b'' if last_byte in (b'\n', b'\r') else b'\n'
        actual_base_eof = base_eof

        buf = bytearray()
        if leading_nl:
            # Keep marker position aligned with actual_base_eof + len(leading_nl)
            pass
        marker_pos = actual_base_eof + len(leading_nl)
        marker_line = f'%ReaderProIncRev {marker_pos} {base_xref}\n'.encode('ascii')
        info_obj_num = base_obj_size
        info_obj_offset = marker_pos + len(marker_line)
        info_obj_bytes = (
            f'{info_obj_num} 0 obj\n<<\n'.encode('ascii')
            + b'\n'.join(info_parts)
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
            tail_payload = leading_nl + marker_line + info_obj_bytes + xref_and_trailer
        else:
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
            tail_payload = leading_nl + marker_line + info_obj_bytes + xref_stream_obj

        fd, temp_target = tempfile.mkstemp(
            prefix='.reader-save-', suffix='.tmp', dir=os.path.dirname(target_path)
        )
        try:
            src.seek(0)
            with os.fdopen(fd, 'wb') as dst:
                fd = None
                remaining = actual_base_eof
                while remaining > 0:
                    chunk = src.read(min(1024 * 1024, remaining))
                    if not chunk:
                        raise IOError('读取原 PDF 基础字节意外中断')
                    dst.write(chunk)
                    remaining -= len(chunk)
                dst.write(tail_payload)
                dst.flush()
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

    # Close `src` handle BEFORE `os.replace` so Windows allows atomic replacement.
    try:
        os_replace = getattr(sys.modules.get('server'), 'os', os).replace
        for _delay in (0.04, 0.1, 0.2, 0.0):
            try:
                os_replace(temp_target, target_path)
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

    if has_valid_fp:
        remember_local_fingerprint(target_path, clean_fp)
    return {
        'ok': True,
        'path': target_path,
        'bytes': actual_base_eof + len(tail_payload),
        'incremental': True,
    }
