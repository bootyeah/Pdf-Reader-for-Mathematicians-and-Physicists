# -*- coding: utf-8 -*-
"""airtex HTTP + WebSocket 服务：手机端网页、实时笔迹同步、识别接口。

设计要点：
* 只用标准库（http.server + socket 手写 WebSocket 帧），零第三方依赖；
* 所有可变状态集中在 AppCore，用锁保护，HTTP 线程与 GUI 线程共享；
* 识别在独立工作线程里跑，结果通过 WebSocket 实时推给手机，也可用
  /api/state 轮询（WebSocket 不可用时的兜底）；
* 静态文件从 web/ 目录读取，不把 HTML 塞进 Python 源码。
"""
import base64
import gzip
import hashlib
import json
import os
import secrets
import select
import socket
import struct
import sys
import threading
import time
import urllib.parse
from collections import Counter, deque
from copy import deepcopy
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

_OCR_SLOTS = threading.Semaphore(2)
_MAX_SIDECAR_DOCS = 64


def _clone_doc_shallow(doc):
    """Shallow-clone a sanitized doc (finalized stroke dicts are treated as immutable)."""
    if not isinstance(doc, dict):
        return {"w": 1000, "h": 700, "strokes": []}
    out = dict(doc)
    strokes = doc.get("strokes")
    out["strokes"] = list(strokes) if isinstance(strokes, list) else []
    return out

try:  # 阅读器以包导入，独立启动仍沿用原来的导入方式。
    from . import core
    from .core import APP_DIR, log
except ImportError:
    import core
    from core import APP_DIR, log

WEB_DIR = os.path.join(APP_DIR, "web")
PAGE_PATH = os.path.join(WEB_DIR, "index.html")

# WebSocket
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
WS_MAGIC = WS_GUID
OP_CONT = 0x0
OP_TEXT = 0x1
OP_BINARY = 0x2
OP_CLOSE = 0x8
OP_PING = 0x9
OP_PONG = 0xA

MAX_BODY = 24 * 1024 * 1024       # 长篇草稿；容量超限明确报错，不能静默截断
PROTOCOL_VERSION = 7              # 无限画布；旧版有限画板仍兼容


# --------------------------------------------------------------------------
# --------------------------------------------------------------------------
# 笔迹指纹与包围盒辅助（用于选区识别定位与精准清除已识别笔迹）
# --------------------------------------------------------------------------

def _stroke_key(st):
    if not isinstance(st, dict):
        return None
    pts = st.get("p")
    if not isinstance(pts, list) or not pts:
        return None
    kind = str(st.get("k", "pen") or "pen")
    color = str(st.get("c") or "").lower()
    try:
        width = round(float(st.get("w", 3)), 2)
    except (TypeError, ValueError):
        width = 3.0
    norm_pts = tuple(
        (round(core._to_float(p[0]), 2), round(core._to_float(p[1]), 2))
        for p in pts if isinstance(p, (list, tuple)) and len(p) >= 2
    )
    if not norm_pts:
        return None
    return (kind, color, width, norm_pts)


def _strokes_bounds(strokes):
    left = top = float("inf")
    right = bottom = float("-inf")
    found = False
    for st in strokes or []:
        if not isinstance(st, dict) or st.get("k") == "eraser":
            continue
        pts = st.get("p") or []
        if not pts:
            continue
        try:
            radius = max(0.0, float(st.get("w", 3))) / 2.0
        except (TypeError, ValueError):
            radius = 1.5
        for p in pts:
            if isinstance(p, (list, tuple)) and len(p) >= 2:
                x = core._to_float(p[0])
                y = core._to_float(p[1])
                left = min(left, x - radius)
                top = min(top, y - radius)
                right = max(right, x + radius)
                bottom = max(bottom, y + radius)
                found = True
    if not found:
        return None
    return {
        "left": round(left, 2),
        "top": round(top, 2),
        "right": round(right, 2),
        "bottom": round(bottom, 2),
        "width": round(right - left, 2),
        "height": round(bottom - top, 2),
    }


def _sanitize_live_points(raw_pts, max_pts=2000):
    if not isinstance(raw_pts, list) or not raw_pts:
        return []
    out = []
    for pt in raw_pts[:max_pts]:
        if isinstance(pt, (list, tuple)) and len(pt) >= 2:
            out.append([round(core._to_float(pt[0]), 2), round(core._to_float(pt[1]), 2)])
    return out


def _sanitize_hex_color(value, default="#111111"):
    if isinstance(value, str) and len(value) == 7 and value[0] == "#":
        if all(ch in "0123456789abcdefABCDEF" for ch in value[1:]):
            return value.lower()
    return default


_SAFE_IMG_CTYPES = {
    "image/webp", "image/png", "image/jpeg", "image/jpg", "image/gif",
}


def _decode_data_url(value):
    if not isinstance(value, str) or not value.startswith("data:"):
        return b"", ""
    semi = value.find(";base64,")
    if semi <= 5:
        return b"", ""
    ctype = value[5:semi].strip().lower()
    if ctype not in _SAFE_IMG_CTYPES:
        return b"", ""
    try:
        raw = base64.b64decode(value[semi + 8:].strip(), validate=True)
    except Exception:
        return b"", ""
    if not raw:
        return b"", ""
    return raw, ("image/jpeg" if ctype == "image/jpg" else ctype)


# --------------------------------------------------------------------------
# 应用状态
# --------------------------------------------------------------------------

class AppCore:
    """手写文档 + 识别状态。GUI 与其通过回调/队列交互。

    两种输入模式（**两套完全独立的画布**，互不同步、互不覆盖）：
    * ``phone``（默认）：手机端网页手写，``self.doc`` 是唯一真相，
      手机写一笔就推一笔，电脑端只做显示（可以自动放大笔迹填满窗口）；
    * ``pc``：直接用鼠标在电脑浮窗上写，``self.pc_doc`` 是唯一真相，
      固定 1:1 画板显示、绝不自动缩放；此时手机端被「暂停」
      （它的写入会被拒绝，页面显示遮罩），两边不会互相抢同一块画布。

    切换模式只换「谁在写」，两套画布的内容都原地保留。

    手机端同步模型（v4 起，修正「写一笔又突然被清空」的问题）：
    * 手机端是手写内容的唯一来源，服务端只做存储 + 转发；
    * 服务端绝不把自己的文档回推给「刚写入的那个客户端」——回推会造成
      手机收到自己上一帧的旧内容（或空内容）而把画布清掉；
    * 跨客户端同步（手机刷新后重新拉、PC 端清空）通过 hello/poll 完成。
    """

    def __init__(self, cfg):
        self.cfg = cfg
        self.lock = threading.RLock()
        self.mode = core.normalize_mode(cfg.get("input_mode"))
        self.doc = {"w": 1000, "h": 700, "strokes": []}      # 手机手写画布
        self.page_id = ""                  # 只保存手机白板当前页的标识和内容
        self.page_generation = 0
        self.rev = 0                       # 手机画布版本号，每写一次 +1
        self.scene = "board"               # board=自由白板/公式；sidecar=阅读器无界草稿本映射
        self.board_doc = {"w": 1000, "h": 700, "strokes": []}
        self.board_page_id = ""
        self.sidecar_page = 0
        self.sidecar_total = 0
        self.sidecar_size = [1000, 1414]
        self.sidecar_with_pdf = False
        self.sidecar_bg = ""
        self.sidecar_bg_hash = ""
        self.sidecar_bg_bytes = b""
        self.sidecar_bg_ctype = ""
        self.sidecar_bg_rev = 0
        self.sidecar_docs = {}             # page_num(int) -> sanitized doc
        self.sidecar_doc_seq = 0
        self.sidecar_doc_page = 0          # 最近一次 sidecar_doc_seq 变更所属的页码
        self.sidecar_doc_seqs = {}         # page_num(int) -> seq
        self.sidecar_page_request = 0
        self.sidecar_page_req_seq = 0
        self.sidecar_select_mode = False
        self.sidecar_select_page = 0
        self.extended_active = False
        self.extended_view = "auto"        # auto | mindmap | sidecar | pdf
        self.mirror_kind = ""              # "" | mindmap | pdf
        self.mirror_size = [600, 900]
        self.mirror_page = 0
        self.mirror_total = 0
        self.mirror_available = []         # 可切换副屏区域列表，如 ["mindmap", "pdf", "sidecar"]
        self.mirror_bytes = b""
        self.mirror_ctype = ""
        self.mirror_hash = ""
        self.mirror_rev = 0
        self.mirror_view_request = ""
        self.mirror_view_req_seq = 0
        self.pc_cursor = {
            "visible": False, "target": "", "x": 0.0, "y": 0.0,
            "cursor": "default", "down": False, "page": 0, "seq": 0,
        }
        self.recognized_batches = {}       # recog_id -> {"page_id": str, "scope": str, "strokes": list}
        self._partial_removals = {}        # (page_id, from_cleared_seq) -> (to_cleared_seq, Counter)
        self.active_purpose = "whiteboard" if cfg.get("output_kind") == "paragraph" else "formula"
        self.active_target = self.active_purpose
        self.recognizing_target = ""
        self.error_target = ""
        self.result_seq = 0
        self.pc_doc = {"w": 1000, "h": 700, "strokes": []}   # 鼠标手写画板
        self.pc_rev = 0                    # 鼠标画板版本号，每写一笔 +1
        self.seq = 0                       # 状态广播序号（每次状态变化 +1）
        self.last_writer_client = ""       # 最近写入当前画布的客户端，用于避免 HTTP 长轮询回传自己的整页 doc
        self.last_writer_rev = -1
        self._seq_log = deque(maxlen=64)   # (seq, exclude_client) 记录，避免长轮询被自身写入频繁唤醒
        self.session = "%08x" % (int(time.time() * 1000) & 0xFFFFFFFF)
        self.device = ""                   # 手机 UA 猜出的名字
        self.client_ip = ""
        self.online_ts = 0.0               # 最近一次收到手机请求的时间
        self.result = None                 # 最近一次识别结果 dict（含 mode）
        self.recognizing = False
        self.error = ""
        self.error_mode = core.MODE_PHONE  # 上面这条 error 是哪种模式产生的
        self.auto_recognize_at = 0.0       # 自动识别预定时间
        self.cleared_seq = 0               # 服务端主动清空手机画布的次数
        self.client_updates = {}           # 丢弃超时请求迟到的旧写入，仍允许撤销/擦除
        self._live_strokes = {}            # (client_id, stroke_id) -> 实时未落盘笔迹状态
        self._recent_closed_live = {}      # (client_id, stroke_id) -> expire_mono，防止乱序 HTTP start/pts 复活已收笔
        self._last_live_touch = 0.0
        self.ws_clients = {}               # wid -> (sock, client_id)
        self._ws_send_locks = {}           # wid -> threading.Lock
        self.ws_lock = threading.Lock()
        self._ws_id = 0
        self.on_change = None              # GUI 注册的回调（在 HTTP 线程里调用）
        self._recog_thread = None
        self._recog_gen = 0
        self._recog_cancel = None
        self._recog_request_id = ""
        self._early_recog_cancels = {}
        self._state_cond = threading.Condition(self.lock)
        self._stopped = False

    # ---------- 状态快照 ----------

    def snapshot(self, since_rev=None, since_seq=None, since_bg_rev=None, since_sidecar_seq=None, inline_bg=True, client_id=""):
        """状态快照。

        since_rev / since_seq 为 None 时一定带上完整文档（客户端首次询问）；
        传了版本号且没变化时省略 doc，省流量。

        注意：``doc`` 永远是**手机画布**；鼠标画板只报版本号/笔数/尺寸
        （手机端拿不到鼠标笔迹，这正是两种模式互相独立的一部分）。
        """
        with self.lock:
            data = {
                "protocol": PROTOCOL_VERSION,
                "session": self.session,
                "mode": self.mode,
                "scene": self.scene,
                "activePurpose": self.active_purpose,
                "activeTarget": self.active_target,
                "rev": self.rev,
                "seq": self.seq,
                "size": [self.doc["w"], self.doc["h"]],
                "strokes": len(self.doc["strokes"]),
                "pcRev": self.pc_rev,
                "pcStrokes": len(self.pc_doc["strokes"]),
                "pcSize": [self.pc_doc["w"], self.pc_doc["h"]],
                "device": self.device,
                "clientIp": self.client_ip,
                "online": self.is_online(),
                "recognizing": self.recognizing,
                "recognizingTarget": self.recognizing_target if self.recognizing else "",
                "result": self.result,
                "error": self.error,
                "errorMode": self.error_mode,
                "errorTarget": self.error_target if self.error else "",
                "clearedSeq": self.cleared_seq,
                "pageId": self.page_id,
                "autoRecognize": bool(self.cfg.get("auto_recognize")),
                "sidecarPage": self.sidecar_page,
                "sidecarTotal": self.sidecar_total,
                "sidecarSize": list(self.sidecar_size),
                "sidecarWithPdf": self.scene == "sidecar" and self.sidecar_with_pdf,
                "sidecarBgRev": self.sidecar_bg_rev,
                "sidecarDocSeq": self.sidecar_doc_seq,
                "sidecarDocPage": self.sidecar_doc_page,
                "sidecarPageRequest": self.sidecar_page_request,
                "sidecarPageReqSeq": self.sidecar_page_req_seq,
                "sidecarSelectMode": bool(
                    self.sidecar_select_mode and self.scene == "sidecar" and self.sidecar_select_page == self.sidecar_page
                ),
                "sidecarSelectPage": (
                    self.sidecar_select_page if (self.sidecar_select_mode and self.scene == "sidecar") else 0
                ),
                "extendedActive": bool(self.extended_active),
                "extendedView": self.extended_view,
                "mirrorKind": self.mirror_kind,
                "mirrorSize": list(self.mirror_size),
                "mirrorPage": self.mirror_page,
                "mirrorTotal": self.mirror_total,
                "mirrorAvailable": list(self.mirror_available),
                "mirrorRev": self.mirror_rev,
                "mirrorViewRequest": self.mirror_view_request,
                "mirrorViewReqSeq": self.mirror_view_req_seq,
                "pcCursor": dict(self.pc_cursor),
            }
            omit_own_doc = (
                bool(client_id)
                and since_rev is not None
                and since_rev >= 0
                and self.last_writer_client == client_id
                and self.last_writer_rev == self.rev
            )
            if (since_rev is None or since_rev != self.rev) and not omit_own_doc:
                data["doc"] = self.doc
            has_bg_url = bool(self.scene == "sidecar" and self.sidecar_bg_bytes)
            if has_bg_url:
                data["sidecarBgUrl"] = f"/api/sidecar_bg?rev={self.sidecar_bg_rev}"
            if self.scene in ("mindmap", "pdf") and self.mirror_bytes:
                data["mirrorUrl"] = f"/api/mirror_frame?rev={self.mirror_rev}"
            if (inline_bg or not has_bg_url) and self.scene == "sidecar" and (since_bg_rev is None or since_bg_rev != self.sidecar_bg_rev):
                if self.sidecar_bg:
                    data["sidecarBg"] = self.sidecar_bg
                elif self.sidecar_bg_bytes and self.sidecar_bg_ctype:
                    data["sidecarBg"] = f"data:{self.sidecar_bg_ctype};base64," + base64.b64encode(self.sidecar_bg_bytes).decode("ascii")
            if since_sidecar_seq is not None and since_sidecar_seq < self.sidecar_doc_seq:
                data["sidecarDocs"] = {
                    str(p): self.sidecar_docs[p]
                    for p, s in self.sidecar_doc_seqs.items()
                    if s > since_sidecar_seq and p in self.sidecar_docs
                }
            return data

    def is_online(self, timeout=20.0):
        return (time.time() - self.online_ts) < timeout

    def stop_waiters(self):
        with self.lock:
            self._stopped = True
            self._state_cond.notify_all()

    def _has_visible_seq_after_locked(self, since_seq, client_id=""):
        if since_seq is None or self.seq == since_seq:
            return False
        if not client_id:
            return True
        if self.seq < since_seq or (self.seq - since_seq) > len(self._seq_log):
            return True
        return any(ex != client_id for s, ex in self._seq_log if s > since_seq)

    def wait_for_change(self, since_seq=None, since_rev=None, since_bg_rev=None, since_mirror_rev=None, timeout=12.0, client_id=""):
        """HTTP 长轮询等待状态变更（无 WebSocket 通道时实现近实时 PC->手机推送）。"""
        timeout = max(0.0, min(15.0, float(timeout or 0.0)))
        if timeout <= 0.0:
            return
        deadline = time.monotonic() + timeout
        with self.lock:
            while not self._stopped:
                if self._has_visible_seq_after_locked(since_seq, client_id=client_id):
                    return
                if since_rev is not None and self.rev != since_rev:
                    own_write = (
                        bool(client_id)
                        and since_rev >= 0
                        and self.last_writer_client == client_id
                        and self.last_writer_rev == self.rev
                    )
                    if not own_write:
                        return
                if since_bg_rev is not None and self.scene == "sidecar" and self.sidecar_bg_rev != since_bg_rev:
                    return
                if since_mirror_rev is not None and self.scene in ("mindmap", "pdf") and self.mirror_rev != since_mirror_rev:
                    return
                rem = deadline - time.monotonic()
                if rem <= 0.0:
                    return
                self._state_cond.wait(rem)

    def _notify(self):
        with self.lock:
            self._state_cond.notify_all()
        if self.on_change:
            try:
                self.on_change()
            except Exception as exc:
                log("on_change 回调异常：" + repr(exc))

    # ---------- WebSocket 广播 ----------

    def register_ws(self, sock, client_id=""):
        try:
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except OSError:
            pass
        try:
            sndtimeo = struct.pack("I", 10000) if sys.platform == "win32" else struct.pack("ll", 10, 0)
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_SNDTIMEO, sndtimeo)
        except OSError:
            pass
        with self.ws_lock:
            self._ws_id += 1
            wid = self._ws_id
            self.ws_clients[wid] = (sock, client_id or "")
            self._ws_send_locks[wid] = threading.Lock()
        return wid

    def unregister_ws(self, wid):
        with self.ws_lock:
            item = self.ws_clients.pop(wid, None)
            self._ws_send_locks.pop(wid, None)
        was_pc = bool(item and item[1] == "__pc_monitor__")
        if item:
            try:
                item[0].close()
            except Exception:
                pass
        if was_pc:
            with self.lock:
                has_other_pc = False
            with self.ws_lock:
                has_other_pc = any(cid == "__pc_monitor__" for _s, cid in self.ws_clients.values())
            if not has_other_pc and self.pc_cursor.get("visible"):
                self.update_pc_cursor({"visible": False})
        dropped = []
        with self.lock:
            for key, entry in list(self._live_strokes.items()):
                if entry.get("wid") == wid and not entry.get("committed"):
                    self._live_strokes.pop(key, None)
                    dropped.append(entry)
        for entry in dropped:
            self.broadcast({
                "type": "live",
                "op": "cancel",
                "id": entry["id"],
                "client": entry["client"],
                "pageId": entry["pageId"],
                "scene": entry["scene"],
                "sidecarPage": entry["sidecarPage"],
            })

    def _clear_live_strokes_locked(self, page_id=None, scene=None, sidecar_page=None, all_strokes=False, sidecar_only=False):
        if all_strokes:
            self._live_strokes.clear()
            return
        for key, entry in list(self._live_strokes.items()):
            if sidecar_only:
                if entry.get("scene") == "sidecar":
                    self._live_strokes.pop(key, None)
                continue
            if page_id and entry.get("pageId") == page_id:
                self._live_strokes.pop(key, None)
            elif scene == "sidecar" and sidecar_page and entry.get("scene") == "sidecar" and entry.get("sidecarPage") == sidecar_page:
                self._live_strokes.pop(key, None)
            elif scene == "board" and not page_id and entry.get("scene") != "sidecar":
                self._live_strokes.pop(key, None)

    def _prune_live_strokes_locked(self, now=None):
        now = time.monotonic() if now is None else now
        for key, entry in list(self._live_strokes.items()):
            if now - entry.get("updatedAt", 0.0) > 60.0:
                self._live_strokes.pop(key, None)
        while len(self._live_strokes) > 32:
            oldest = min(self._live_strokes, key=lambda k: self._live_strokes[k].get("updatedAt", 0.0))
            self._live_strokes.pop(oldest, None)

    def live_strokes_snapshot(self):
        with self.lock:
            self._prune_live_strokes_locked()
            return [
                {
                    "id": e["id"],
                    "client": e["client"],
                    "pageId": e["pageId"],
                    "scene": e["scene"],
                    "sidecarPage": e["sidecarPage"],
                    "docSize": list(e["docSize"]),
                    "k": e["k"],
                    "c": e["c"],
                    "w": e["w"],
                    "p": [list(pt) for pt in e["p"]],
                    "updateId": e.get("updateId"),
                    "committed": bool(e.get("committed")),
                    "commitUpdateId": e.get("commitUpdateId"),
                }
                for e in self._live_strokes.values()
                if e.get("p")
            ]

    def handle_live(self, msg, wid=None, client_id="", device="", ip=""):
        """处理手机端书写过程中的实时笔迹增量帧，零落盘开销直推 PC 端预览。"""
        op = msg.get("op")
        if op not in ("start", "pts", "commit", "cancel", "clear_page"):
            return False
        now_wall = time.time()
        now_mono = time.monotonic()
        with self.lock:
            if self.mode == core.MODE_PC or self.scene == "mindmap":
                return False
            if now_wall - self._last_live_touch >= 1.0:
                self._last_live_touch = now_wall
                self.online_ts = now_wall
                if device:
                    self.device = device
                if ip:
                    self.client_ip = ip
            cid = str(client_id or msg.get("client") or (f"ws:{wid}" if wid is not None else ""))
            raw_pid = msg.get("pageId")
            page_id = raw_pid if isinstance(raw_pid, str) and len(raw_pid) <= 100 else ""
            if page_id.startswith("sidecar:"):
                scene = "sidecar"
                try:
                    sidecar_page = int(page_id.split(":", 1)[1])
                except (TypeError, ValueError):
                    sidecar_page = 0
            else:
                raw_scene = msg.get("scene")
                scene = raw_scene if raw_scene in ("board", "sidecar") else self.scene
                try:
                    sidecar_page = int(msg.get("sidecarPage") or 0)
                except (TypeError, ValueError):
                    sidecar_page = 0
                if scene == "sidecar" and sidecar_page <= 0:
                    sidecar_page = self.sidecar_page
                if scene == "sidecar" and sidecar_page > 0 and not page_id:
                    page_id = f"sidecar:{sidecar_page}"

            if op == "clear_page":
                for key, entry in list(self._live_strokes.items()):
                    if entry.get("client") != cid:
                        continue
                    if (page_id and entry.get("pageId") == page_id) or (
                        scene == "sidecar" and sidecar_page > 0 and entry.get("scene") == "sidecar" and entry.get("sidecarPage") == sidecar_page
                    ) or (not page_id and scene != "sidecar" and entry.get("scene") != "sidecar"):
                        self._live_strokes.pop(key, None)
                relay = {
                    "type": "live", "op": "clear_page", "client": cid,
                    "pageId": page_id, "scene": scene, "sidecarPage": sidecar_page,
                }
            else:
                raw_id = msg.get("id")
                sid = str(raw_id)[:40] if raw_id is not None else ""
                if not sid:
                    return False
                raw_uid = msg.get("updateId")
                if (op in ("start", "pts") and isinstance(raw_uid, int)
                        and not isinstance(raw_uid, bool) and cid
                        and raw_uid <= self.client_updates.get(cid, -1)):
                    return False
                key = (cid, sid)
                for rk, exp in list(self._recent_closed_live.items()):
                    if exp < now_mono:
                        self._recent_closed_live.pop(rk, None)
                if op == "cancel":
                    removed = self._live_strokes.pop(key, None)
                    self._recent_closed_live[key] = now_mono + 15.0
                    while len(self._recent_closed_live) > 64:
                        self._recent_closed_live.pop(next(iter(self._recent_closed_live)), None)
                    relay = {
                        "type": "live", "op": "cancel", "id": sid, "client": cid,
                        "pageId": removed["pageId"] if removed else page_id,
                        "scene": removed["scene"] if removed else scene,
                        "sidecarPage": removed["sidecarPage"] if removed else sidecar_page,
                    }
                elif op == "start":
                    if key in self._recent_closed_live:
                        return False
                    existing_live = self._live_strokes.get(key)
                    if existing_live is not None and existing_live.get("committed"):
                        return False
                    pts = _sanitize_live_points(msg.get("p"))
                    if not pts:
                        return False
                    live_uid = raw_uid if isinstance(raw_uid, int) and not isinstance(raw_uid, bool) else None
                    kind = "eraser" if msg.get("k") == "eraser" else "pen"
                    color = _sanitize_hex_color(msg.get("c"))
                    try:
                        width = round(max(0.5, min(80.0, float(msg.get("w", 3)))), 2)
                    except (TypeError, ValueError):
                        width = 3.0
                    raw_sz = msg.get("docSize")
                    if isinstance(raw_sz, (list, tuple)) and len(raw_sz) >= 2:
                        dw = max(80, min(6000, int(round(core._to_float(raw_sz[0], 1000)))))
                        dh = max(80, min(6000, int(round(core._to_float(raw_sz[1], 700)))))
                    elif scene == "sidecar":
                        dw, dh = int(self.sidecar_size[0]), int(self.sidecar_size[1])
                    else:
                        dw, dh = int(self.doc.get("w", 1000)), int(self.doc.get("h", 700))
                    self._live_strokes[key] = {
                        "id": sid, "client": cid, "wid": wid,
                        "pageId": page_id, "scene": scene, "sidecarPage": sidecar_page,
                        "docSize": [dw, dh], "k": kind, "c": color, "w": width,
                        "p": pts, "updateId": live_uid, "committed": False, "commitUpdateId": None,
                        "updatedAt": now_mono,
                    }
                    self._prune_live_strokes_locked(now_mono)
                    relay = {
                        "type": "live", "op": "start", "id": sid, "client": cid,
                        "pageId": page_id, "scene": scene, "sidecarPage": sidecar_page,
                        "docSize": [dw, dh], "k": kind, "c": color, "w": width, "p": pts,
                        "updateId": live_uid,
                    }
                elif op == "pts":
                    entry = self._live_strokes.get(key)
                    pts = _sanitize_live_points(msg.get("p"))
                    if not entry or entry.get("committed") or not pts:
                        return False
                    remain = 50000 - len(entry["p"])
                    if remain <= 0:
                        return False
                    if len(pts) > remain:
                        pts = pts[:remain]
                    entry["p"].extend(pts)
                    entry["updatedAt"] = now_mono
                    relay = {
                        "type": "live", "op": "pts", "id": sid, "client": cid,
                        "pageId": entry["pageId"], "scene": entry["scene"],
                        "sidecarPage": entry["sidecarPage"], "p": pts,
                    }
                else:  # op == "commit"
                    pts = _sanitize_live_points(msg.get("p"))
                    raw_uid = msg.get("updateId")
                    update_id = raw_uid if isinstance(raw_uid, int) and not isinstance(raw_uid, bool) else None
                    self._recent_closed_live[key] = now_mono + 15.0
                    while len(self._recent_closed_live) > 64:
                        self._recent_closed_live.pop(next(iter(self._recent_closed_live)), None)
                    # 若对应 HTTP /api/update 已先一步落盘，直接丢弃实时副本防止重复叠加
                    if update_id is not None and cid and update_id <= self.client_updates.get(cid, -1):
                        removed = self._live_strokes.pop(key, None)
                        relay = {
                            "type": "live", "op": "cancel", "id": sid, "client": cid,
                            "pageId": removed["pageId"] if removed else page_id,
                            "scene": removed["scene"] if removed else scene,
                            "sidecarPage": removed["sidecarPage"] if removed else sidecar_page,
                        }
                    else:
                        entry = self._live_strokes.get(key)
                        if entry is not None:
                            if pts:
                                remain = 50000 - len(entry["p"])
                                if remain > 0:
                                    if len(pts) > remain:
                                        pts = pts[:remain]
                                    entry["p"].extend(pts)
                            entry["committed"] = True
                            entry["commitUpdateId"] = update_id
                            entry["updatedAt"] = now_mono
                            relay = {
                                "type": "live", "op": "commit", "id": sid, "client": cid,
                                "pageId": entry["pageId"], "scene": entry["scene"],
                                "sidecarPage": entry["sidecarPage"], "updateId": update_id,
                                "p": pts,
                            }
                        elif pts:
                            kind = "eraser" if msg.get("k") == "eraser" else "pen"
                            color = _sanitize_hex_color(msg.get("c"))
                            try:
                                width = round(max(0.5, min(80.0, float(msg.get("w", 3)))), 2)
                            except (TypeError, ValueError):
                                width = 3.0
                            raw_sz = msg.get("docSize")
                            if isinstance(raw_sz, (list, tuple)) and len(raw_sz) >= 2:
                                dw = max(80, min(6000, int(round(core._to_float(raw_sz[0], 1000)))))
                                dh = max(80, min(6000, int(round(core._to_float(raw_sz[1], 700)))))
                            elif scene == "sidecar":
                                dw, dh = int(self.sidecar_size[0]), int(self.sidecar_size[1])
                            else:
                                dw, dh = int(self.doc.get("w", 1000)), int(self.doc.get("h", 700))
                            self._live_strokes[key] = {
                                "id": sid, "client": cid, "wid": wid,
                                "pageId": page_id, "scene": scene, "sidecarPage": sidecar_page,
                                "docSize": [dw, dh], "k": kind, "c": color, "w": width,
                                "p": pts, "updateId": update_id, "committed": True, "commitUpdateId": update_id,
                                "updatedAt": now_mono,
                            }
                            self._prune_live_strokes_locked(now_mono)
                            relay = {
                                "type": "live", "op": "commit", "id": sid, "client": cid,
                                "pageId": page_id, "scene": scene, "sidecarPage": sidecar_page,
                                "docSize": [dw, dh], "k": kind, "c": color, "w": width,
                                "updateId": update_id, "p": pts,
                            }
                        else:
                            return False
        self.broadcast(relay, exclude_wid=wid, exclude_client=cid)
        return True

    def set_ws_client(self, wid, client_id):
        with self.ws_lock:
            if wid in self.ws_clients:
                sock, _old = self.ws_clients[wid]
                self.ws_clients[wid] = (sock, client_id)

    def send_frame(self, wid, frame):
        """线程安全地向指定 WebSocket 发送已编码帧（带写就绪超时，避免失联客户端卡死广播）。"""
        with self.ws_lock:
            item = self.ws_clients.get(wid)
            send_lock = self._ws_send_locks.get(wid)
        if not item:
            return False
        sock = item[0]
        try:
            if send_lock:
                with send_lock:
                    _, writable, _ = select.select([], [sock], [], 10.0)
                    if not writable:
                        raise TimeoutError("WebSocket 写入超时")
                    sock.sendall(frame)
            else:
                _, writable, _ = select.select([], [sock], [], 10.0)
                if not writable:
                    raise TimeoutError("WebSocket 写入超时")
                sock.sendall(frame)
            return True
        except Exception:
            self.unregister_ws(wid)
            return False

    def send_to(self, wid, payload):
        """只发给某一条 WebSocket 连接。"""
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        return self.send_frame(wid, ws_encode(data, OP_TEXT))

    def broadcast(self, payload, exclude_wid=None, exclude_client=None):
        """给手机端 WebSocket 推消息；失败/被排除的连接跳过。

        exclude_client：不要把消息推给这个客户端（避免客户端收到自己的
        旧帧而覆盖本地内容）。exclude_wid 用于排除当前这条连接。
        """
        data = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
        frame = ws_encode(data.encode("utf-8"), OP_TEXT)
        with self.ws_lock:
            clients = [(wid, cid) for wid, (_sock, cid) in self.ws_clients.items()]
        for wid, cid in clients:
            if wid == exclude_wid:
                continue
            if exclude_client and cid and cid == exclude_client:
                continue
            self.send_frame(wid, frame)

    def broadcast_binary(self, raw_bytes, exclude_wid=None, exclude_client=None):
        """向移动客户端直发二进制帧（用于实时副屏镜像）；忙碌连接跳过该帧避免积压延迟。"""
        frame = ws_encode(raw_bytes, OP_BINARY)
        with self.ws_lock:
            clients = [
                (wid, cid, sock, self._ws_send_locks.get(wid))
                for wid, (sock, cid) in self.ws_clients.items()
            ]
        for wid, cid, sock, send_lock in clients:
            if wid == exclude_wid:
                continue
            if exclude_client and cid and cid == exclude_client:
                continue
            if send_lock is not None:
                if not send_lock.acquire(blocking=False):
                    continue
                try:
                    _, writable, _ = select.select([], [sock], [], 0.35)
                    if writable:
                        sock.sendall(frame)
                except Exception:
                    self.unregister_ws(wid)
                finally:
                    send_lock.release()
            else:
                self.send_frame(wid, frame)

    def update_pc_cursor(self, msg, exclude_wid=None):
        """同步电脑跨屏鼠标状态至移动副屏（毫秒级 WS 直推 + 状态快照兜底）。"""
        if not isinstance(msg, dict):
            return False
        visible = bool(msg.get("visible"))
        target = str(msg.get("target") or "")[:24]
        cursor_name = str(msg.get("cursor") or "default")[:32]
        down = bool(msg.get("down"))
        try:
            x = round(float(msg.get("x", 0.0)), 2)
            y = round(float(msg.get("y", 0.0)), 2)
        except (TypeError, ValueError):
            x, y = 0.0, 0.0
        try:
            page = max(0, min(100000, int(msg.get("page", 0) or 0)))
        except (TypeError, ValueError):
            page = 0
        try:
            button = int(msg.get("button", 0) or 0)
            if button not in (0, 1, 2):
                button = 0
        except (TypeError, ValueError):
            button = 0
        raw_drag = msg.get("drag")
        drag = None
        if isinstance(raw_drag, dict) and raw_drag.get("kind") in ("arrow", "box", "select", "pan", "generic"):
            try:
                drag = {
                    "kind": str(raw_drag.get("kind")),
                    "sx": round(float(raw_drag.get("sx", x)), 2),
                    "sy": round(float(raw_drag.get("sy", y)), 2),
                }
                if isinstance(raw_drag.get("color"), str) and raw_drag["color"]:
                    drag["color"] = _sanitize_hex_color(raw_drag["color"])
                raw_box = raw_drag.get("box")
                if isinstance(raw_box, (list, tuple)) and len(raw_box) == 4:
                    drag["box"] = [round(float(v), 2) for v in raw_box]
            except (TypeError, ValueError):
                drag = None
        with self.lock:
            self.pc_cursor = {
                "visible": visible,
                "target": target,
                "x": x,
                "y": y,
                "cursor": cursor_name,
                "down": down,
                "button": button,
                "drag": drag,
                "page": page,
                "seq": int(self.pc_cursor.get("seq", 0)) + 1,
            }
            payload = dict({"type": "pc_cursor"}, **self.pc_cursor)
        self.broadcast(payload, exclude_wid=exclude_wid, exclude_client="__pc_monitor__")
        return True

    def set_extended_state(self, active=None, view=None, available=None):
        changed = False
        valid_views = ("mindmap", "sidecar", "board", "formula")
        with self.lock:
            if active is not None:
                val = bool(active)
                if val != self.extended_active:
                    self.extended_active = val
                    changed = True
                if not val and self.pc_cursor.get("visible"):
                    self.pc_cursor = dict(self.pc_cursor, visible=False, down=False, drag=None,
                                          seq=int(self.pc_cursor.get("seq", 0)) + 1)
                    changed = True
            if isinstance(view, str) and view in ("auto", *valid_views):
                if view != self.extended_view:
                    self.extended_view = view
                    changed = True
            if isinstance(available, list):
                cleaned = [str(v) for v in available if v in valid_views][:4]
                if cleaned != self.mirror_available:
                    self.mirror_available = cleaned
                    changed = True
        if changed:
            self._notify()
            self.push_state({"extendedChanged": True})
            if active is False:
                self.broadcast(dict({"type": "pc_cursor"}, **self.pc_cursor), exclude_client="__pc_monitor__")
        return changed

    def set_mirror_state(self, active, kind="mindmap", w=600, h=900, frame_image=None,
                         page=0, total_pages=0, available=None, purpose=None):
        """切换或更新副屏实时镜像场景（mindmap / 切回自由白板或公式），完整保留白板与草稿笔迹。"""
        valid_views = ("mindmap", "sidecar", "board", "formula")
        if not active:
            changed = False
            with self.lock:
                prev_scene = self.scene
                if prev_scene in ("mindmap", "sidecar"):
                    if prev_scene == "sidecar" and self.sidecar_page > 0:
                        self._store_sidecar_doc_locked(self.sidecar_page, self.doc)
                    self.scene = "board"
                    self.mirror_kind = ""
                    self.sidecar_select_mode = False
                    self.sidecar_select_page = 0
                    self.doc = _clone_doc_shallow(self.board_doc)
                    self.page_id = self.board_page_id
                    self.page_generation += 1
                    self.rev += 1
                    self.last_writer_client = ""
                    self.last_writer_rev = -1
                    changed = True
                if purpose in ("formula", "whiteboard") and purpose != self.active_purpose:
                    self.active_purpose = purpose
                    changed = True
                if self.mirror_view_request in ("board", "formula"):
                    self.mirror_view_request = ""
                if isinstance(available, list):
                    cleaned = [str(v) for v in available if v in valid_views][:4]
                    if cleaned != self.mirror_available:
                        self.mirror_available = cleaned
                        changed = True
            if changed:
                self._notify()
                self.push_state({"mirrorChanged": True})
            return changed

        eff_kind = "mindmap"
        try:
            w = max(120, min(4096, int(round(float(w or 600)))))
            h = max(120, min(4096, int(round(float(h or 900)))))
        except (TypeError, ValueError):
            w, h = 600, 900
        try:
            page = max(0, min(100000, int(page or 0)))
            total_pages = max(page, min(100000, int(total_pages or page)))
        except (TypeError, ValueError):
            page, total_pages = 0, 0

        with self.lock:
            prev_scene = self.scene
            if prev_scene == "board":
                self.board_doc = _clone_doc_shallow(self.doc)
                self.board_page_id = self.page_id
            elif prev_scene == "sidecar" and self.sidecar_page > 0:
                self._store_sidecar_doc_locked(self.sidecar_page, self.doc)
            scene_changed = (prev_scene != eff_kind)
            self.scene = eff_kind
            self.mirror_kind = eff_kind
            self.mirror_size = [w, h]
            self.mirror_page = page
            self.mirror_total = total_pages
            if isinstance(available, list):
                self.mirror_available = [str(v) for v in available if v in valid_views][:4]
            if self.mirror_view_request == eff_kind:
                self.mirror_view_request = ""
            frame_changed = False
            if isinstance(frame_image, str) and frame_image:
                raw_bytes, ctype = _decode_data_url(frame_image)
                if raw_bytes:
                    fhash = hashlib.sha1(raw_bytes).hexdigest()
                    if fhash != self.mirror_hash or scene_changed:
                        self.mirror_bytes = raw_bytes
                        self.mirror_ctype = ctype
                        self.mirror_hash = fhash
                        self.mirror_rev += 1
                        frame_changed = True
            elif scene_changed:
                self.mirror_bytes = b""
                self.mirror_ctype = ""
                self.mirror_hash = ""
                self.mirror_rev += 1
                frame_changed = True
            if scene_changed:
                self.sidecar_select_mode = False
                self.sidecar_select_page = 0
                self.page_generation += 1
                self.rev += 1
                self.last_writer_client = ""
                self.last_writer_rev = -1
        if scene_changed or frame_changed:
            self._notify()
            self.push_state({"mirrorChanged": True})
        return True

    def push_binary_mirror_frame(self, raw_payload, exclude_wid=None):
        """接收 PC 本地 WS 二进制镜像帧（16 字节 AXMF 头 + WebP/PNG 字节），严格按当前场景校验后零拷贝转发给移动副屏。"""
        if not isinstance(raw_payload, (bytes, bytearray)) or len(raw_payload) <= 16:
            return False
        if len(raw_payload) > 8 * 1024 * 1024:
            return False
        if raw_payload[:4] != b"AXMF":
            return False
        kind_code = raw_payload[4]
        flags = raw_payload[5]
        _seq, w, h, page = struct.unpack("!IHHH", raw_payload[6:16])
        img_bytes = bytes(raw_payload[16:])
        if not img_bytes:
            return False
        ctype = "image/png" if (flags & 2) else "image/webp"
        with self.lock:
            if kind_code == 1:  # 1=mindmap
                if self.scene != "mindmap":
                    return False
                if w >= 80 and h >= 80:
                    self.mirror_size = [w, h]
                self.mirror_kind = "mindmap"
                self.mirror_bytes = img_bytes
                self.mirror_ctype = ctype
                self.mirror_hash = ""
                self.mirror_rev += 1
                rev_out = self.mirror_rev
            elif kind_code == 2:  # 2=sidecar live bg
                if self.scene != "sidecar":
                    return False
                if page > 0 and self.sidecar_page > 0 and page != self.sidecar_page:
                    return False
                self.sidecar_bg_bytes = img_bytes
                self.sidecar_bg_ctype = ctype
                self.sidecar_bg_hash = ""
                self.sidecar_bg = ""
                self.sidecar_bg_rev += 1
                rev_out = self.sidecar_bg_rev
            else:
                return False
            self._state_cond.notify_all()
        # 回写权威 rev 进头部的 seq 字段并零拷贝转发给移动端
        forwarded = bytes(raw_payload[:6]) + struct.pack("!IHHH", rev_out & 0xFFFFFFFF, w, h, page) + img_bytes
        self.broadcast_binary(forwarded, exclude_wid=exclude_wid, exclude_client="__pc_monitor__")
        return True

    def request_mirror_view(self, view_name):
        if view_name not in ("mindmap", "sidecar", "board", "formula"):
            return False
        with self.lock:
            self.mirror_view_request = view_name
            self.mirror_view_req_seq += 1
        self._notify()
        self.push_state({"mirrorViewRequested": view_name})
        return True

    def push_state(self, extra=None, exclude_wid=None, exclude_client=None, include_bg=False):
        with self.lock:
            self.seq += 1
            self._seq_log.append((self.seq, str(exclude_client or "")))
            bg_rev = None if include_bg else self.sidecar_bg_rev
            self._state_cond.notify_all()
        payload = {"type": "state"}
        payload.update(self.snapshot(since_bg_rev=bg_rev, inline_bg=False))
        if extra:
            payload.update(extra)
        if exclude_wid is not None or exclude_client:
            payload["excluded"] = True
        self.broadcast(payload, exclude_wid=exclude_wid,
                       exclude_client=exclude_client)

    # ---------- 输入模式：手机手写 / 电脑鼠标手写 ----------
    #
    # 两套画布是**分开**的，不是同一块画布的两个输入源：
    # 手机手写的电脑端画面会「把有笔迹的那块区域放大铺满浮窗」，
    # 鼠标书写必须 1:1（笔尖落在哪就写在哪），两者混在一起会互相打架，
    # 所以这里按模式各管一块画布，切模式谁也不搬谁的内容。

    def set_mode(self, mode, save=True):
        """切换输入模式，返回是否真的换了。"""
        mode = core.normalize_mode(mode)
        with self.lock:
            if mode == self.mode:
                return False
            self.mode = mode
            self.result = None          # 换模式后旧结果/报错都不再适用
            self.error = ""
            self.auto_recognize_at = 0.0
            if mode == core.MODE_PC:
                self.sidecar_select_mode = False
                self.sidecar_select_page = 0
                self._clear_live_strokes_locked(all_strokes=True)
        self.cfg["input_mode"] = mode
        if save:
            core.save_config(self.cfg)
        log("输入模式切换为：" + core.mode_label(mode)
            + ("（手机端暂停书写）" if mode == core.MODE_PC else "（手机端恢复书写）"))
        self._notify()
        self.push_state({"modeChanged": True})
        return True

    def active_doc(self):
        """当前模式正在写的那块画布（拷贝，供识别/渲染使用）。"""
        with self.lock:
            src = self.pc_doc if self.mode == core.MODE_PC else self.doc
            # 保留 infinite 等文档属性，同时隔离笔迹坐标，避免渲染/识别改动原稿。
            return deepcopy(src)

    # ---------- 文档更新 ----------

    def touch(self, device="", ip=""):
        with self.lock:
            self.online_ts = time.time()
            if device:
                self.device = device
            if ip:
                self.client_ip = ip

    def set_active_context(self, purpose=None, target=None):
        changed = False
        with self.lock:
            if purpose in ("formula", "whiteboard") and purpose != self.active_purpose:
                self.active_purpose = purpose
                changed = True
            if isinstance(target, str) and target and target != self.active_target:
                self.active_target = target
                changed = True
        if changed:
            self.push_state()

    def _store_sidecar_doc_locked(self, page, doc):
        self.sidecar_docs.pop(page, None)
        self.sidecar_docs[page] = _clone_doc_shallow(doc)
        while len(self.sidecar_docs) > _MAX_SIDECAR_DOCS:
            victim = next((k for k in self.sidecar_docs if k != self.sidecar_page), None)
            if victim is None:
                break
            self.sidecar_docs.pop(victim, None)
            self.sidecar_doc_seqs.pop(victim, None)

    def set_sidecar_state(self, active, page=1, total_pages=1, w=1000, h=1414, bg_image=None, initial_doc=None, with_pdf=False):
        if not active:
            should_cancel = False
            with self.lock:
                if self.scene != "sidecar":
                    return
                if self.recognizing and getattr(self, "recognizing_target", "") == "sidecar":
                    should_cancel = True
                if self.sidecar_page > 0:
                    self._store_sidecar_doc_locked(self.sidecar_page, self.doc)
                self.scene = "board"
                self.doc = deepcopy(self.board_doc)
                self.page_id = self.board_page_id
                self.page_generation += 1
                self.rev += 1
                self.last_writer_client = ""
                self.last_writer_rev = -1
                self.result = None
                self.error = ""
                self.sidecar_select_mode = False
                self.sidecar_select_page = 0
            if should_cancel:
                self.cancel_recognize()
            self._notify()
            self.push_state({"sidecarChanged": True})
            return

        try:
            page = max(1, min(100000, int(page or 1)))
        except (TypeError, ValueError):
            page = 1
        try:
            total_pages = max(page, min(100000, int(total_pages or page)))
        except (TypeError, ValueError):
            total_pages = page
        try:
            w = max(80, min(6000, int(round(float(w or 1000)))))
            h = max(80, min(6000, int(round(float(h or 1414)))))
        except (TypeError, ValueError):
            w, h = 1000, 1414

        should_cancel = False
        with self.lock:
            prev_scene = self.scene
            was_other = (prev_scene != "sidecar")
            if prev_scene == "board":
                self.board_doc = _clone_doc_shallow(self.doc)
                self.board_page_id = self.page_id
            if was_other:
                self.scene = "sidecar"
            elif self.sidecar_page > 0:
                self._store_sidecar_doc_locked(self.sidecar_page, self.doc)

            page_changed = was_other or (page != self.sidecar_page)
            if page_changed and self.recognizing and getattr(self, "recognizing_target", "") == "sidecar":
                should_cancel = True
            self.sidecar_page = page
            self.sidecar_total = total_pages
            self.sidecar_size = [w, h]
            if self.sidecar_page_request == page:
                self.sidecar_page_request = 0

            if page_changed:
                existing = self.sidecar_docs.get(page)
                if existing is None and isinstance(initial_doc, dict):
                    existing = core.sanitize_doc(dict(initial_doc, w=w, h=h, infinite=True))
                if existing is None:
                    existing = {"w": w, "h": h, "infinite": True, "strokes": []}
                else:
                    existing = dict(_clone_doc_shallow(existing), w=w, h=h, infinite=True)
                self._store_sidecar_doc_locked(page, existing)
                self.doc = _clone_doc_shallow(existing)
                self.page_id = f"sidecar:{page}"
                self.page_generation += 1
                self.rev += 1
                self.last_writer_client = ""
                self.last_writer_rev = -1
                self.result = None
                self.error = ""
                self.sidecar_select_mode = False
                self.sidecar_select_page = 0
            else:
                self.doc["w"] = w
                self.doc["h"] = h
                self.doc["infinite"] = True
                if page in self.sidecar_docs:
                    self.sidecar_docs[page]["w"] = w
                    self.sidecar_docs[page]["h"] = h

            # PDF 在草稿左侧，切换背景不改变文档尺寸、笔迹或页版本；翻页若新页未提供底图，需清空旧页底图避免串页残留。
            if isinstance(bg_image, str):
                bg_hash = hashlib.sha1(bg_image.encode("utf-8", "ignore")).hexdigest() if bg_image else ""
                bg_changed = (bg_hash != self.sidecar_bg_hash or with_pdf != self.sidecar_with_pdf)
                if bg_changed:
                    self.sidecar_with_pdf = with_pdf
                    self.sidecar_bg_hash = bg_hash
                    self.sidecar_bg_bytes, self.sidecar_bg_ctype = _decode_data_url(bg_image)
                    # 解码成功后释放冗余的 Base64 原串以减半内存占用；仅在无法解码时保留原串兜底。
                    self.sidecar_bg = "" if self.sidecar_bg_bytes else bg_image
                    self.sidecar_bg_rev += 1
            elif page_changed or with_pdf != self.sidecar_with_pdf:
                bg_changed = bool(self.sidecar_bg or self.sidecar_bg_bytes or with_pdf != self.sidecar_with_pdf)
                if bg_changed:
                    self.sidecar_with_pdf = with_pdf
                    self.sidecar_bg = ""
                    self.sidecar_bg_hash = ""
                    self.sidecar_bg_bytes = b""
                    self.sidecar_bg_ctype = ""
                    self.sidecar_bg_rev += 1
            else:
                bg_changed = False

        if should_cancel:
            self.cancel_recognize()
        if page_changed or bg_changed or was_other:
            self._notify()
            self.push_state({"sidecarChanged": True}, include_bg=bg_changed or page_changed)

    def clear_sidecar_page(self, page=None):
        with self.lock:
            try:
                p = int(page if page is not None else self.sidecar_page)
            except (TypeError, ValueError):
                p = self.sidecar_page
            is_current = (self.scene == "sidecar" and p == self.sidecar_page and p > 0)
        if is_current:
            self.clear(from_pc=True)
            return
        if p > 0:
            with self.lock:
                old = self.sidecar_docs.get(p) or {"w": self.sidecar_size[0], "h": self.sidecar_size[1], "infinite": True, "strokes": []}
                self.sidecar_docs[p] = dict(old, strokes=[])
                self.sidecar_doc_seq += 1
                self.sidecar_doc_page = p
                self.sidecar_doc_seqs[p] = self.sidecar_doc_seq
                self.seq += 1
                self._seq_log.append((self.seq, ""))
                self._clear_live_strokes_locked(page_id=f"sidecar:{p}", scene="sidecar", sidecar_page=p)

    def reset_sidecar(self):
        was_sidecar = False
        should_cancel = False
        with self.lock:
            if self.recognizing and getattr(self, "recognizing_target", "") == "sidecar":
                should_cancel = True
            self.sidecar_docs.clear()
            self.sidecar_doc_seqs.clear()
            self.sidecar_doc_page = 0
            self.sidecar_page_request = 0
            self.sidecar_bg = ""
            self.sidecar_bg_hash = ""
            self.sidecar_bg_bytes = b""
            self.sidecar_bg_ctype = ""
            self.sidecar_with_pdf = False
            self.sidecar_select_mode = False
            self.sidecar_select_page = 0
            self.recognized_batches.clear()
            self._partial_removals.clear()
            self._clear_live_strokes_locked(sidecar_only=True)
            if self.scene == "sidecar":
                was_sidecar = True
                self.scene = "board"
                self.sidecar_page = 0
                self.sidecar_total = 0
                self.doc = _clone_doc_shallow(self.board_doc)
                self.page_id = self.board_page_id
                self.page_generation += 1
                self.rev += 1
                self.last_writer_client = ""
                self.last_writer_rev = -1
                self.result = None
                self.error = ""
        if should_cancel:
            self.cancel_recognize()
        if was_sidecar:
            self._notify()
            self.push_state({"sidecarChanged": True})

    def request_sidecar_page(self, page):
        try:
            target = int(page)
        except (TypeError, ValueError):
            raise ValueError("无效的草稿纸页码")
        with self.lock:
            if self.scene != "sidecar" or self.sidecar_total <= 0:
                return False
            target = max(1, min(self.sidecar_total, target))
            if target == self.sidecar_page:
                return True
            self.sidecar_page_request = target
            self.sidecar_page_req_seq += 1
        self._notify()
        self.push_state({"sidecarPageRequested": target})
        return True

    def set_sidecar_select_mode(self, active, page=None):
        """同步开启/关闭无界草稿本的手动框选识别模式（PC 端与手机端联动）。"""
        active = bool(active)
        changed = False
        with self.lock:
            if active:
                if self.scene != "sidecar" or self.sidecar_page <= 0 or self.recognizing or self.mode == core.MODE_PC:
                    return False
                target_page = self.sidecar_page
                if page is not None:
                    try:
                        req_page = int(page)
                    except (TypeError, ValueError):
                        req_page = target_page
                    if req_page != self.sidecar_page:
                        return False
                if not self.sidecar_select_mode or self.sidecar_select_page != target_page:
                    self.sidecar_select_mode = True
                    self.sidecar_select_page = target_page
                    changed = True
            else:
                if self.sidecar_select_mode or self.sidecar_select_page != 0:
                    self.sidecar_select_mode = False
                    self.sidecar_select_page = 0
                    changed = True
        if changed:
            self._notify()
            self.push_state({"sidecarSelectChanged": True})
        return True

    def consume_sidecar_recognized(self, page=None, recog_id="", scope="full", fallback_strokes=None):
        """置入草稿后精准清除本次已识别的笔迹，保留未选中的其余笔迹及新书写的笔迹。"""
        with self.lock:
            try:
                p = int(page if page is not None else self.sidecar_page)
            except (TypeError, ValueError):
                p = self.sidecar_page
            if p <= 0:
                return False
            is_current = (self.scene == "sidecar" and p == self.sidecar_page)
            cur_doc = self.doc if is_current else self.sidecar_docs.get(p)
            if cur_doc is None:
                cur_doc = {"w": self.sidecar_size[0], "h": self.sidecar_size[1], "infinite": True, "strokes": []}
            cur_strokes = list(cur_doc.get("strokes") or [])
            batch = self.recognized_batches.pop(recog_id, None) if recog_id else None
            eff_scope = (batch.get("scope") if isinstance(batch, dict) and batch.get("scope") else scope) or "full"
            to_remove = None
            if isinstance(batch, dict) and isinstance(batch.get("strokes"), list) and batch["strokes"]:
                to_remove = batch["strokes"]
            elif isinstance(fallback_strokes, list) and fallback_strokes:
                to_remove = core.sanitize_strokes(fallback_strokes)

            if to_remove is not None:
                counts = Counter(k for k in (_stroke_key(st) for st in to_remove) if k is not None)
                remaining = []
                for st in cur_strokes:
                    key = _stroke_key(st)
                    if key is not None and counts.get(key, 0) > 0:
                        counts[key] -= 1
                        continue
                    remaining.append(st)
            elif eff_scope == "full":
                remaining = []
            else:
                # 局部选区识别缺少对应批次记录时绝不误删整页笔迹
                remaining = cur_strokes

            changed = (len(remaining) != len(cur_strokes))
            if is_current:
                if changed:
                    prev_cleared_seq = self.cleared_seq
                    self.doc = dict(self.doc, strokes=remaining)
                    self._store_sidecar_doc_locked(p, self.doc)
                    self.sidecar_doc_seq += 1
                    self.sidecar_doc_page = p
                    self.sidecar_doc_seqs[p] = self.sidecar_doc_seq
                    self.rev += 1
                    self.last_writer_client = ""
                    self.last_writer_rev = -1
                    self.cleared_seq += 1
                    if to_remove is not None and eff_scope != "full":
                        removed_counts = Counter(k for k in (_stroke_key(st) for st in to_remove) if k is not None)
                        if removed_counts:
                            self._partial_removals[(f"sidecar:{p}", prev_cleared_seq)] = (self.cleared_seq, removed_counts)
                            while len(self._partial_removals) > 32:
                                self._partial_removals.pop(next(iter(self._partial_removals)), None)
                    self._clear_live_strokes_locked(page_id=f"sidecar:{p}", scene="sidecar", sidecar_page=p)
                self.result = None
                self.error = ""
                self.auto_recognize_at = 0.0
                self.sidecar_select_mode = False
                self.sidecar_select_page = 0
            elif changed:
                self._store_sidecar_doc_locked(p, dict(cur_doc, strokes=remaining))
                self.sidecar_doc_seq += 1
                self.sidecar_doc_page = p
                self.sidecar_doc_seqs[p] = self.sidecar_doc_seq
                self.seq += 1
                self._seq_log.append((self.seq, ""))
                self._clear_live_strokes_locked(page_id=f"sidecar:{p}", scene="sidecar", sidecar_page=p)

        if is_current:
            self._notify()
            self.push_state({"cleared": len(remaining) == 0, "strokesReplaced": changed})
        return changed

    def _collect_partial_removals_locked(self, eff_page_id, from_cleared_seq):
        """If only partial region placements occurred between from_cleared_seq and self.cleared_seq,
        return the combined Counter of removed stroke keys so concurrent new phone strokes survive."""
        if not eff_page_id or from_cleared_seq is None or from_cleared_seq >= self.cleared_seq:
            return None
        combined = Counter()
        cur = from_cleared_seq
        steps = 0
        while cur < self.cleared_seq and steps < 16:
            entry = self._partial_removals.get((eff_page_id, cur))
            if not entry:
                return None
            nxt, counts = entry
            combined.update(counts)
            cur = nxt
            steps += 1
        return combined if cur == self.cleared_seq else None

    def set_doc(self, doc, rev=None, client_id="", wid=None, cleared_seq=None, update_id=None, page_id=None,
                append_strokes=None, base_rev=None):
        """客户端写入文档（支持全量 doc 或增量 append_strokes）。"""
        with self.lock:
            if self.mode == core.MODE_PC or self.scene == "mindmap":
                return self.rev, False
        is_sidecar_pid = isinstance(page_id, str) and page_id.startswith("sidecar:")
        if not is_sidecar_pid and not self.cfg.get("pages_enabled") and self.cfg.get("output_kind") != "paragraph":
            page_id = None
        if page_id is not None and (not isinstance(page_id, str) or not page_id or len(page_id) > 100):
            raise ValueError("无效的白板页标识")
        sc_page = 0
        if is_sidecar_pid:
            try:
                sc_page = int(page_id.split(":", 1)[1])
            except (TypeError, ValueError):
                raise ValueError("无效的草稿纸页标识")
            if sc_page < 1 or sc_page > 100000:
                raise ValueError("无效的草稿纸页标识")

        # 增量落笔快路径：仅校验并追加新增笔画，免去百笔重传与全量 sanitize
        if isinstance(append_strokes, list) and append_strokes:
            new_only = core.sanitize_doc({"w": 1000, "h": 700, "infinite": True, "strokes": append_strokes}).get("strokes", [])
            with self.lock:
                if self.mode == core.MODE_PC:
                    return self.rev, False
                cur_eff_pid = (f"sidecar:{self.sidecar_page}" if self.scene == "sidecar" and self.sidecar_page > 0 else self.page_id)
                same_page = (page_id is None or page_id == cur_eff_pid)
                if (not same_page
                        or (base_rev is not None and base_rev != self.rev)
                        or (cleared_seq is not None and cleared_seq != self.cleared_seq)):
                    return self.rev, "need_full"
                merged_strokes = list(self.doc.get("strokes", [])) + new_only
                doc = dict(self.doc, strokes=merged_strokes)
        else:
            doc = core.sanitize_doc(doc)

        late_other_page = False
        merged_partial = False
        with self.lock:
            if self.mode == core.MODE_PC or self.scene == "mindmap":
                return self.rev, False
            if cleared_seq is not None and cleared_seq != self.cleared_seq:
                eff_pid = page_id if page_id is not None else (
                    f"sidecar:{self.sidecar_page}" if self.scene == "sidecar" and self.sidecar_page > 0 else self.page_id
                )
                removed_counts = self._collect_partial_removals_locked(eff_pid, cleared_seq)
                if not removed_counts:
                    return self.rev, False
                # 仅发生过局部识别置入：若手机端携带了服务端尚无的并发新笔画，剔除已置入旧笔并保留新笔；
                # 若无新增笔画（纯延迟旧快照），仍拒绝并返回权威剩余笔迹。
                rem = Counter(removed_counts)
                filtered = []
                for st in doc.get("strokes", []):
                    sk = _stroke_key(st)
                    if sk is not None and rem.get(sk, 0) > 0:
                        rem[sk] -= 1
                        continue
                    filtered.append(st)
                cur_keys = Counter(k for k in (_stroke_key(st) for st in self.doc.get("strokes", [])) if k is not None)
                filt_keys = Counter(k for k in (_stroke_key(st) for st in filtered) if k is not None)
                if not any(cnt > cur_keys.get(k, 0) for k, cnt in filt_keys.items()):
                    return self.rev, False
                doc = dict(doc, strokes=filtered)
                merged_partial = True
            if client_id and isinstance(update_id, int):
                if update_id <= self.client_updates.get(client_id, -1):
                    return self.rev, True
                self.client_updates[client_id] = update_id
                if len(self.client_updates) > 32:
                    del self.client_updates[next(iter(self.client_updates))]
            if is_sidecar_pid:
                self._store_sidecar_doc_locked(sc_page, doc)
                self.sidecar_doc_seq += 1
                self.sidecar_doc_page = sc_page
                self.sidecar_doc_seqs[sc_page] = self.sidecar_doc_seq
                if self.scene != "sidecar" or sc_page != self.sidecar_page:
                    late_other_page = True
            elif self.scene == "sidecar":
                if page_id is not None:
                    # 刚切到无界草稿本时，手机端尚未收完的自由白板尾帧存回自由白板，不覆盖草稿纸
                    self.board_doc = _clone_doc_shallow(doc)
                    self.board_page_id = page_id
                    late_other_page = True
                elif self.sidecar_page > 0:
                    self._store_sidecar_doc_locked(self.sidecar_page, doc)
                    self.sidecar_doc_seq += 1
                    self.sidecar_doc_page = self.sidecar_page
                    self.sidecar_doc_seqs[self.sidecar_page] = self.sidecar_doc_seq
            if not late_other_page:
                if page_id is not None and page_id != self.page_id:
                    self.page_id = page_id
                    self.page_generation += 1
                    self.result = None
                    self.error = ""
                self.doc = doc
                if self.scene == "board":
                    self.board_doc = _clone_doc_shallow(doc)
                    self.board_page_id = self.page_id
                self.rev += 1
                self.last_writer_client = client_id or ""
                self.last_writer_rev = self.rev
                self.error = ""
                if self.cfg.get("auto_recognize") and core.ink_pixels(doc) > 0:
                    self.auto_recognize_at = (
                        time.monotonic() + float(
                            self.cfg.get("auto_recognize_delay", 1800)) / 1000.0)
                else:
                    self.auto_recognize_at = 0.0
            cur_rev = self.rev
            committed_page_id = page_id if page_id is not None else (
                f"sidecar:{self.sidecar_page}" if self.scene == "sidecar" and self.sidecar_page > 0 else self.page_id
            )
            # 清理已被本次正式文档覆盖的已抬笔/同版本实时笔迹，保留仍在书写中的新笔画（updateId > update_id）
            for lkey, lentry in list(self._live_strokes.items()):
                if client_id and lentry.get("client") != client_id:
                    continue
                c_uid = lentry.get("commitUpdateId")
                if c_uid is None:
                    c_uid = lentry.get("updateId")
                covered_by_uid = isinstance(update_id, int) and isinstance(c_uid, int) and c_uid <= update_id
                if not lentry.get("committed") and not covered_by_uid:
                    continue
                if c_uid is None or not isinstance(update_id, int) or c_uid <= update_id:
                    if not committed_page_id or not lentry.get("pageId") or lentry.get("pageId") == committed_page_id:
                        self._live_strokes.pop(lkey, None)
        self._notify()
        # 不回推给写入者本人（否则手机会被自己的旧帧覆盖），
        # 但要回一个「已收到 + 当前 rev」，让手机知道服务端版本号。
        if wid is not None:
            self.send_to(wid, {"type": "ack", "rev": cur_rev,
                               "n": len(doc.get("strokes", []))})
        live_extra = None
        if client_id and isinstance(update_id, int):
            live_extra = {
                "committedClient": client_id,
                "committedUpdateId": update_id,
                "committedPageId": committed_page_id or "",
            }
        elif committed_page_id:
            live_extra = {"committedPageId": committed_page_id}
        self.push_state(live_extra, exclude_wid=wid, exclude_client=client_id)
        return cur_rev, ("merged" if merged_partial else True)

    def clear(self, from_pc=False, client_id="", wid=None):
        """清空当前模式的画布。"""
        if self.mode == core.MODE_PC:
            return
        with self.lock:
            self.doc = dict(self.doc, strokes=[])
            if self.scene == "sidecar" and self.sidecar_page > 0:
                self._store_sidecar_doc_locked(self.sidecar_page, self.doc)
                self.sidecar_doc_seq += 1
                self.sidecar_doc_page = self.sidecar_page
                self.sidecar_doc_seqs[self.sidecar_page] = self.sidecar_doc_seq
                self._clear_live_strokes_locked(page_id=f"sidecar:{self.sidecar_page}", scene="sidecar", sidecar_page=self.sidecar_page)
            elif self.scene == "board":
                self.board_doc = _clone_doc_shallow(self.doc)
                self._clear_live_strokes_locked(page_id=self.page_id or None, scene="board")
            self.rev += 1
            self.result = None
            self.error = ""
            self.auto_recognize_at = 0.0
            self.sidecar_select_mode = False
            self.sidecar_select_page = 0
            if from_pc:
                # 电脑端主动清空要让手机也清空；手机自己清空则无需回推
                self.cleared_seq += 1
                self._partial_removals.clear()
                self.last_writer_client = ""
                self.last_writer_rev = -1
            else:
                self.last_writer_client = client_id or ""
                self.last_writer_rev = self.rev
            cur_rev = self.rev
        self._notify()
        if wid is not None and not from_pc:
            self.send_to(wid, {"type": "ack", "rev": cur_rev, "n": 0})
        self.push_state({"cleared": True},
                        exclude_wid=None if from_pc else wid,
                        exclude_client=None if from_pc else client_id)

    def undo(self, client_id="", wid=None, remote=False):
        if self.mode == core.MODE_PC:
            return
        with self.lock:
            if self.doc["strokes"]:
                self.doc["strokes"].pop()
                if self.scene == "sidecar" and self.sidecar_page > 0:
                    self._store_sidecar_doc_locked(self.sidecar_page, self.doc)
                    self.sidecar_doc_seq += 1
                    self.sidecar_doc_page = self.sidecar_page
                    self.sidecar_doc_seqs[self.sidecar_page] = self.sidecar_doc_seq
                    self._clear_live_strokes_locked(page_id=f"sidecar:{self.sidecar_page}", scene="sidecar", sidecar_page=self.sidecar_page)
                elif self.scene == "board":
                    self.board_doc = _clone_doc_shallow(self.doc)
                    self._clear_live_strokes_locked(page_id=self.page_id or None, scene="board")
                self.rev += 1
                self.last_writer_client = client_id or ""
                self.last_writer_rev = self.rev
                self.result = None
            cur_rev = self.rev
            n = len(self.doc["strokes"])
            cleared_pid = (f"sidecar:{self.sidecar_page}" if self.scene == "sidecar" and self.sidecar_page > 0 else self.page_id)
        self._notify()
        if wid is not None:
            self.send_to(wid, {"type": "ack", "rev": cur_rev, "n": n})
        self.push_state({"liveClearedPage": cleared_pid or ""}, exclude_wid=wid, exclude_client=client_id)

    # ---------- 识别 ----------

    def start_recognize(self, payload_doc=None, client_id="", wid=None,
                        remote=False, page_id=None, cfg_override=None,
                        purpose=None, target=None, region_doc=None, request_id=""):
        """发起识别：识别**当前模式**正在写的那块画布（或手动框选的子区域笔迹）。

        手机端点识别时会顺手把当前笔迹一起带上来（保证识别的是它自己
        画的那一版），这里先落盘再走识别流程；如果传入 region_doc，则仅识别
        region_doc 里的框选笔迹，不覆盖当前完整画布。
        remote=True 表示请求来自手机端（HTTP/WebSocket）：
        鼠标手写模式下手机端已暂停，它既不能送笔迹、也不能代替电脑发起识别。
        """
        with self.lock:
            mode = self.mode
        if remote and mode == core.MODE_PC:
            return False
        if remote and page_id is not None:
            # 多页手机先确认当前页上传，再识别；迟到的旧页请求不能覆盖当前页。
            payload_doc = None
        if mode == core.MODE_PC:
            payload_doc = None          # 鼠标手写：只认电脑画板上的笔迹
            region_doc = None
        elif payload_doc is not None and region_doc is None:
            self.set_doc(payload_doc, rev=payload_doc.get("rev"),
                         client_id=client_id, wid=wid)
        sanitized_region = core.sanitize_doc(region_doc) if isinstance(region_doc, dict) else None
        req_id = str(request_id or "").strip()[:80]
        with self.lock:
            if req_id and self._early_recog_cancels.pop(req_id, None) is not None:
                return False
            if remote and page_id is not None and page_id != self.page_id:
                return False
            if self.recognizing:
                return False
            eff_purpose = self.active_purpose if remote or not purpose else purpose
            eff_target = self.active_target if remote or not target else target
            if self.scene == "sidecar" and remote and eff_target != "formula":
                eff_purpose = "whiteboard"
                eff_target = "sidecar"
            src = self.pc_doc if mode == core.MODE_PC else self.doc
            if sanitized_region is not None:
                doc = sanitized_region
                scope = "selection"
            else:
                # 无限画布必须保留 infinite，否则栅格化会把远处笔迹夹回初始画板边界。
                doc = deepcopy(src)
                scope = "full"
            page_generation = self.page_generation
            recognized_page = self.page_id
        if core.ink_pixels(doc) <= 0:
            with self.lock:
                self.error = ("框选区域内没有笔迹，请重新框选"
                              if scope == "selection"
                              else ("画板是空的，先用鼠标写点内容吧"
                                    if mode == core.MODE_PC
                                    else "画布是空的，先写点内容吧"))
                self.error_mode = mode
                self.error_target = eff_target or ""
            self.push_state()
            return False
        recognized_strokes = [
            st for st in doc.get("strokes", [])
            if isinstance(st, dict) and st.get("k") != "eraser" and st.get("p")
        ]
        bounds = _strokes_bounds(recognized_strokes)
        stroke_count = len(recognized_strokes)
        doc_size = [doc.get("w", 1000), doc.get("h", 1414)]
        recog_id = secrets.token_hex(8)
        with self.lock:
            self.recognized_batches[recog_id] = {
                "page_id": recognized_page,
                "scope": scope,
                "strokes": deepcopy(recognized_strokes),
            }
            while len(self.recognized_batches) > 24:
                del self.recognized_batches[next(iter(self.recognized_batches))]
            self._recog_gen += 1
            recog_gen = self._recog_gen
            cancel_token = core.CancelToken()
            self._recog_cancel = cancel_token
            self._recog_request_id = req_id
            self.recognizing = True
            self.recognizing_target = eff_target or ""
            if self.result is not None and (not self.result.get("target") or self.result.get("target") == (eff_target or "")):
                self.result = None
            self.sidecar_select_mode = False
            self.sidecar_select_page = 0
            self.error = ""
            self.error_target = ""
            self.auto_recognize_at = 0.0
        self._notify()
        self.push_state()
        self._recog_thread = threading.Thread(
            target=self._recognize_worker,
            args=(doc, mode, page_generation, recognized_page, cfg_override, eff_purpose, eff_target,
                  scope, bounds, recog_id, stroke_count, doc_size, recog_gen, cancel_token),
            daemon=True)
        self._recog_thread.start()
        return True

    def cancel_recognize(self, client_id="", wid=None, request_id=""):
        """立即取消正在进行的识别并中断上游请求，避免接口卡死时长时间等待超时。"""
        req_id = str(request_id or "").strip()[:80]
        now = time.monotonic()
        with self.lock:
            if not self.recognizing:
                if req_id:
                    self._early_recog_cancels[req_id] = now + 30.0
                    for k, exp in list(self._early_recog_cancels.items()):
                        if exp < now or len(self._early_recog_cancels) > 32:
                            self._early_recog_cancels.pop(k, None)
                return False
            if req_id and self._recog_request_id and req_id != self._recog_request_id:
                return False
            was_recognizing = self.recognizing
            prev_target = self.recognizing_target
            cancel_token = self._recog_cancel
            self._recog_gen += 1
            self._recog_cancel = None
            self._recog_request_id = ""
            self.recognizing = False
            self.recognizing_target = ""
            self.auto_recognize_at = 0.0
            if was_recognizing:
                self.error = ""
                self.error_target = ""
                if self.result is not None and (not self.result.get("target") or self.result.get("target") == prev_target):
                    self.result = None
        if cancel_token is not None:
            cancel_token.cancel()
        if was_recognizing:
            log("已取消识别")
            self._notify()
            self.push_state({"recognizeCancelled": True})
        return was_recognizing

    def _recognize_worker(self, doc, mode=core.MODE_PHONE, page_generation=None,
                          page_id="", cfg_override=None, purpose=None, target=None,
                          scope="full", bounds=None, recog_id="", stroke_count=0, doc_size=None,
                          recog_gen=None, cancel_token=None):
        log("开始识别（%s，%s，笔迹 %d 条）"
            % (core.mode_label(mode), "框选区域" if scope == "selection" else "整页", len(doc.get("strokes", []))))
        t0 = time.monotonic()
        with _OCR_SLOTS:
            try:
                if cfg_override is not None:
                    cfg = cfg_override
                else:
                    provider = getattr(self, 'config_provider', None)
                    if provider:
                        try:
                            cfg = provider(purpose)
                        except TypeError:
                            cfg = provider()
                    else:
                        cfg = self.cfg
                if cancel_token is not None:
                    try:
                        res = core.recognize_doc(cfg, doc, mode, cancel_token=cancel_token)
                    except TypeError:
                        res = core.recognize_doc(cfg, doc, mode)
                else:
                    res = core.recognize_doc(cfg, doc, mode)
            except Exception as exc:
                res = {"ok": False, "error": "识别异常：" + str(exc), "latex": "",
                       "model": "", "image": None, "empty": False}
        cost = time.monotonic() - t0
        out = {
            "latex": res.get("latex", ""),
            "model": res.get("model", ""),
            "empty": bool(res.get("empty")),
            "cost": round(cost, 2),
            "mode": mode,               # 结果属于哪种模式，界面只显示本模式的
        }
        if purpose:
            out["purpose"] = purpose
        if target:
            out["target"] = target
        if scope:
            out["scope"] = scope
        if recog_id:
            out["recogId"] = recog_id
        if stroke_count:
            out["strokeCount"] = stroke_count
        if bounds:
            out["bounds"] = bounds
        if doc_size:
            out["docSize"] = doc_size
        with self.lock:
            if ((recog_gen is not None and recog_gen != self._recog_gen)
                    or (cancel_token is not None and cancel_token.is_cancelled)
                    or res.get("cancelled")):
                if recog_gen is None or recog_gen == self._recog_gen:
                    self._recog_cancel = None
                    self._recog_request_id = ""
                    self.recognizing = False
                    self.recognizing_target = ""
                return None
            self._recog_cancel = None
            self._recog_request_id = ""
            self.recognizing = False
            self.recognizing_target = ""
            stale_page = mode == core.MODE_PHONE and page_generation is not None and page_generation != self.page_generation
            if stale_page:
                # 翻页后旧识别任务只结束忙碌状态，不能把旧结果显示到新页。
                res = dict(res, ok=False, error="")
            self.error_mode = mode
            if stale_page:
                err = self.error
            elif res.get("ok") and not res.get("empty"):
                if page_id:
                    out["pageId"] = page_id
                self.result_seq += 1
                out["resultSeq"] = self.result_seq
                self.result = out
                self.error = ""
                self.error_target = ""
            elif res.get("ok") and res.get("empty"):
                self.result = None
                self.error = res.get("error") or "没看出公式"
                self.error_target = target or ""
            else:
                self.result = None
                self.error = res.get("error") or "识别失败"
                self.error_target = target or ""
            err = self.error
        if stale_page:
            self._notify()
            self.push_state()
            return None
        if res.get("ok") and not res.get("empty"):
            log("识别成功（%.1fs，模型 %s）：%s"
                % (cost, res.get("model", ""), out["latex"][:80]))
        else:
            log("识别失败/为空（%.1fs）：%s" % (cost, err))
        self._notify()
        self.push_state({"recognized": True, "error": err})
        return out

    def maybe_auto_recognize(self):
        """由 GUI 定时调用：到点则自动识别。"""
        with self.lock:
            due = self.auto_recognize_at
            if not due or self.recognizing or time.monotonic() < due:
                return
            self.auto_recognize_at = 0.0
        self.start_recognize()


# --------------------------------------------------------------------------
# WebSocket 帧编解码（RFC 6455）
# --------------------------------------------------------------------------

def ws_encode(data, opcode=OP_TEXT):
    """服务器 -> 客户端（不掩码）。"""
    header = bytearray([0x80 | opcode])
    n = len(data)
    if n < 126:
        header.append(n)
    elif n < 65536:
        header.append(126)
        header += struct.pack("!H", n)
    else:
        header.append(127)
        header += struct.pack("!Q", n)
    return bytes(header) + data


def _ws_read_raw_frame(sock):
    """读单个物理帧；返回 (fin, opcode, payload) 或 None（连接结束/半包 EOF）。"""
    head = _recv_exact(sock, 2)
    if head is None:
        return None
    b1, b2 = head[0], head[1]
    fin = bool(b1 & 0x80)
    opcode = b1 & 0x0F
    masked = bool(b2 & 0x80)
    length = b2 & 0x7F
    if length == 126:
        ext = _recv_exact(sock, 2)
        if ext is None:
            return None
        length = struct.unpack("!H", ext)[0]
    elif length == 127:
        ext = _recv_exact(sock, 8)
        if ext is None:
            return None
        length = struct.unpack("!Q", ext)[0]
    if length > MAX_BODY:
        raise ValueError("WebSocket 帧过大：%d" % length)
    mask = _recv_exact(sock, 4) if masked else b""
    if mask is None:
        return None
    payload = _recv_exact(sock, length) if length else b""
    if payload is None:
        return None
    if masked and payload:
        n = len(payload)
        mask_bytes = (mask * ((n // 4) + 1))[:n]
        payload = (int.from_bytes(payload, "big") ^ int.from_bytes(mask_bytes, "big")).to_bytes(n, "big")
    return fin, opcode, payload


def ws_read_frame(sock):
    """读一帧（支持 RFC 6455 分片重组）；返回 (opcode, payload) 或 None（连接结束）。"""
    frag_opcode = None
    frag_chunks = []
    frag_bytes = 0
    while True:
        raw = _ws_read_raw_frame(sock)
        if raw is None:
            return None
        fin, opcode, payload = raw
        if opcode >= 0x8:  # 控制帧不可分片，直接透传
            return opcode, payload
        if opcode == OP_CONT:
            if frag_opcode is None:
                return None
            frag_bytes += len(payload)
            if frag_bytes > MAX_BODY:
                raise ValueError("WebSocket 分片消息过大：%d" % frag_bytes)
            frag_chunks.append(payload)
            if fin:
                return frag_opcode, b"".join(frag_chunks)
        elif not fin:
            if frag_opcode is not None:
                return None
            frag_opcode = opcode
            frag_chunks = [payload]
            frag_bytes = len(payload)
        else:
            return opcode, payload


def _recv_exact(sock, n):
    if n <= 0:
        return b""
    buf = bytearray()
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            return None
        buf.extend(chunk)
    return bytes(buf)


# --------------------------------------------------------------------------
# HTTP 处理
# --------------------------------------------------------------------------

def _quiet_connection_errors(func):
    """包住请求处理：浏览器关标签/切后台导致的断连不该打印堆栈。"""
    def wrapper(self, *args, **kwargs):
        try:
            return func(self, *args, **kwargs)
        except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError):
            self.close_connection = True
        except OSError as exc:
            if getattr(exc, "winerror", None) in (10053, 10054, 10058):
                self.close_connection = True
            else:
                raise
    return wrapper


class Handler(BaseHTTPRequestHandler):
    server_version = "airtex/" + core.APP_NAME
    protocol_version = "HTTP/1.1"
    _SOCKET_TIMEOUT = 20.0

    # 浏览器断开是常态（切后台、关标签），一律静默处理
    handle_one_request = _quiet_connection_errors(
        BaseHTTPRequestHandler.handle_one_request)

    def setup(self):
        super().setup()
        try:
            self.connection.settimeout(self._SOCKET_TIMEOUT)
        except OSError:
            pass

    def handle(self):
        slots = getattr(self.server, "http_slots", None)
        acquired = False
        if slots is not None:
            acquired = slots.acquire(blocking=False)
            if not acquired:
                try:
                    self.close_connection = True
                    self.connection.sendall(
                        b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    )
                except OSError:
                    pass
                return
        try:
            BaseHTTPRequestHandler.handle(self)
        except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError,
                TimeoutError, OSError):
            self.close_connection = True
        finally:
            if acquired:
                slots.release()

    def finish(self):
        try:
            BaseHTTPRequestHandler.finish(self)
        except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError,
                OSError):
            self.close_connection = True

    # ---------- 工具 ----------

    def log_message(self, fmt, *args):
        pass  # 默认的每条请求日志太吵，需要时看 airtex.log

    def _send(self, code, body=b"", ctype="text/plain; charset=utf-8",
              extra=None):
        if isinstance(body, str):
            body = body.encode("utf-8")
        headers = dict(extra or {})
        if (self.command != "HEAD" and len(body) >= 1024
                and not str(ctype or "").lower().startswith("image/")
                and "Content-Encoding" not in headers
                and "gzip" in (self.headers.get("Accept-Encoding") or "").lower()):
            body = gzip.compress(body, compresslevel=5)
            headers["Content-Encoding"] = "gzip"
            headers["Vary"] = "Accept-Encoding"
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        if not any(k.lower() == "cache-control" for k in headers):
            self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Content-Type-Options", "nosniff")
        for k, v in headers.items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _json(self, code, obj):
        self._send(code, json.dumps(obj, ensure_ascii=False),
                   "application/json; charset=utf-8")

    def _read_body(self):
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            n = 0
        if n <= 0:
            return b""
        if n > MAX_BODY:
            raise ValueError("请求体过大")
        return self.rfile.read(n)

    def _json_body(self):
        raw = self._read_body()
        if not raw:
            return {}
        return json.loads(raw.decode("utf-8"))

    @property
    def app(self):
        return self.server.app

    def _session_cookie_header(self):
        token = str(self.app.cfg.get("token", "") or "").strip()
        if not token:
            return None
        cookie = f"airtex_session={urllib.parse.quote(token, safe='')}; Path=/; HttpOnly; SameSite=Strict"
        proto = (self.headers.get("X-Forwarded-Proto") or "").strip().lower()
        if proto == "https":
            cookie += "; Secure"
        return cookie

    def _authed(self, query):
        if not getattr(self.app, "lan_allowed", True) and self._client_ip() not in ("127.0.0.1", "::1"):
            return False
        token = str(self.app.cfg.get("token", "") or "").strip()
        if not token:
            return True
        if self._is_rate_limited():
            return False
        given = ""
        if query:
            given = (query.get("t") or [""])[0]
        if not given:
            given = self.headers.get("X-Airtex-Token", "")
        if not given:
            raw_cookie = self.headers.get("Cookie", "")
            if raw_cookie:
                try:
                    jar = SimpleCookie()
                    jar.load(raw_cookie)
                    morsel = jar.get("airtex_session")
                    if morsel is not None:
                        given = urllib.parse.unquote(morsel.value)
                except Exception:
                    pass
        ok = bool(given) and secrets.compare_digest(str(given), token)
        if not ok:
            self._record_auth_failure()
        return ok

    def _is_rate_limited(self):
        ip = self._client_ip()
        if not ip or ip in ("127.0.0.1", "::1"):
            return False
        limiter = getattr(self.server, "auth_failures", None)
        lock = getattr(self.server, "auth_lock", None)
        if limiter is None or lock is None:
            return False
        now = time.monotonic()
        with lock:
            dq = limiter.get(ip)
            if not dq:
                return False
            while dq and now - dq[0] > 60.0:
                dq.popleft()
            return len(dq) >= 30

    def _record_auth_failure(self):
        ip = self._client_ip()
        if not ip or ip in ("127.0.0.1", "::1"):
            return
        limiter = getattr(self.server, "auth_failures", None)
        lock = getattr(self.server, "auth_lock", None)
        if limiter is None or lock is None:
            return
        now = time.monotonic()
        with lock:
            if len(limiter) > 256:
                limiter.clear()
            dq = limiter.setdefault(ip, deque())
            while dq and now - dq[0] > 60.0:
                dq.popleft()
            dq.append(now)

    def _client_ip(self):
        return self.client_address[0] if self.client_address else ""

    def _ua(self):
        return self.headers.get("User-Agent", "")

    # ---------- 路由 ----------

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        query = urllib.parse.parse_qs(parsed.query)

        if path == "/":
            if self.app.cfg.get("require_page_token") and not self._authed(query):
                return self._send(403, "请从阅读器重新扫码连接")
            return self.serve_page()
        if path == "/favicon.ico":
            return self._send(204)
        if not self._authed(query):
            return self._json(403, {"error": "token 不正确"})
        if path == "/api/sidecar_bg":
            if query.get("role", [""])[0] != "pc":
                self.app.touch(device=core.guess_device_name(self._ua()),
                               ip=self._client_ip())
            with self.app.lock:
                bg_bytes = self.app.sidecar_bg_bytes
                bg_ctype = self.app.sidecar_bg_ctype
                bg_rev = self.app.sidecar_bg_rev
            if not bg_bytes:
                return self._send(404, b"", "text/plain; charset=utf-8")
            req_rev = (query.get("rev") or [""])[0]
            extra = {"Cache-Control": "private, max-age=300"} if req_rev == str(bg_rev) else None
            return self._send(200, bg_bytes, bg_ctype or "application/octet-stream", extra=extra)
        if path == "/api/mirror_frame":
            if query.get("role", [""])[0] != "pc":
                self.app.touch(device=core.guess_device_name(self._ua()),
                               ip=self._client_ip())
            with self.app.lock:
                m_bytes = self.app.mirror_bytes
                m_ctype = self.app.mirror_ctype
                m_rev = self.app.mirror_rev
            if not m_bytes:
                return self._send(404, b"", "text/plain; charset=utf-8")
            req_rev = (query.get("rev") or [""])[0]
            extra = {"Cache-Control": "private, max-age=300"} if req_rev == str(m_rev) else None
            return self._send(200, m_bytes, m_ctype or "application/octet-stream", extra=extra)
        if path == "/api/state":
            since = query.get("rev", [None])[0]
            try:
                since = int(since) if since is not None else None
            except ValueError:
                since = None
            since_seq = query.get("seq", [None])[0]
            try:
                since_seq = int(since_seq) if since_seq is not None else None
            except ValueError:
                since_seq = None
            bg_rev = query.get("bgRev", [None])[0]
            try:
                bg_rev = int(bg_rev) if bg_rev is not None else None
            except ValueError:
                bg_rev = None
            mirror_rev = query.get("mirrorRev", [None])[0]
            try:
                mirror_rev = int(mirror_rev) if mirror_rev is not None else None
            except ValueError:
                mirror_rev = None
            wait_s = query.get("wait", [None])[0]
            try:
                wait_s = max(0.0, min(15.0, float(wait_s))) if wait_s is not None else 0.0
            except ValueError:
                wait_s = 0.0
            inline_bg = (query.get("bgMode", [""])[0] != "url")
            is_pc_monitor = query.get("role", [""])[0] == "pc"
            req_cid = "" if is_pc_monitor else ((query.get("_c") or [""])[0] or self.headers.get("X-Airtex-Client", ""))
            if not is_pc_monitor:
                self.app.touch(device=core.guess_device_name(self._ua()),
                               ip=self._client_ip())
                if wait_s > 0.0 and (since_seq is not None or since is not None):
                    self.app.wait_for_change(
                        since_seq=since_seq, since_rev=since, since_bg_rev=bg_rev,
                        since_mirror_rev=mirror_rev, timeout=wait_s, client_id=req_cid,
                    )
                    self.app.touch(device=core.guess_device_name(self._ua()),
                                   ip=self._client_ip())
            return self._json(200, self.app.snapshot(since, since_bg_rev=bg_rev, inline_bg=inline_bg, client_id=req_cid))
        if path == "/api/health":
            return self._json(200, {"ok": True, "app": core.APP_NAME,
                                    "protocol": PROTOCOL_VERSION,
                                    "session": self.app.session})
        if path == "/ws":
            return self.handle_ws(query)
        return self._json(404, {"error": "未知路径"})

    def do_HEAD(self):
        return self.do_GET()

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        query = urllib.parse.parse_qs(parsed.query)
        if not self._authed(query):
            return self._json(403, {"error": "token 不正确"})
        try:
            body = self._json_body()
        except Exception as exc:
            return self._json(400, {"error": "请求体解析失败：" + str(exc)})
        who = core.guess_device_name(self._ua())
        self.app.touch(device=who, ip=self._client_ip())
        cid = str(body.get("client") or self.headers.get("X-Airtex-Client", ""))

        if path == "/api/hello":
            self.app.touch(device=body.get("device") or who,
                           ip=self._client_ip())
            inline_bg = (body.get("bgMode") != "url")
            with self.app.lock:
                doc = self.app.doc
                rev = self.app.rev
                session = self.app.session
                mode = self.app.mode
            extra = {}
            sc = self._session_cookie_header()
            if sc:
                extra["Set-Cookie"] = sc
            return self._send(200, json.dumps({
                "ok": True, "protocol": PROTOCOL_VERSION,
                "session": session, "rev": rev, "doc": doc,
                "mode": mode,
                "capabilities": {"incrementalUpdate": True, "partialMerge": True},
                "state": self.app.snapshot(inline_bg=inline_bg),
            }, ensure_ascii=False), "application/json; charset=utf-8", extra=extra)
        if path == "/api/live":
            accepted = self.app.handle_live(
                body, client_id=cid, device=who, ip=self._client_ip(),
            )
            return self._json(200, {"ok": True, "accepted": accepted})
        if path == "/api/update":
            doc = body.get("doc") or {}
            append_strokes = body.get("appendStrokes")
            base_rev = body.get("baseRev")
            try:
                rev, status_flag = self.app.set_doc(
                    doc, rev=body.get("rev"),
                    client_id=cid, cleared_seq=body.get('clearedSeq'),
                    update_id=body.get('updateId'), page_id=body.get('pageId'),
                    append_strokes=append_strokes, base_rev=base_rev,
                )
            except ValueError as exc:
                return self._json(400, {'ok': False, 'error': str(exc)})
            need_full = (status_flag == "need_full")
            merged = (status_flag == "merged")
            accepted = bool(status_flag) and not need_full
            with self.app.lock:
                cur = self.app.rev
                mode = self.app.mode
                cur_doc = _clone_doc_shallow(self.app.doc) if ((not accepted and not need_full and mode != core.MODE_PC) or merged) else None
                cur_cleared = self.app.cleared_seq
                cur_page_id = self.app.page_id
            resp = {"ok": True, "rev": cur, "mode": mode,
                    "accepted": accepted, 'clearedSeq': cur_cleared,
                    'pageId': cur_page_id}
            if need_full:
                resp["needFull"] = True
            if merged:
                resp["merged"] = True
            if cur_doc is not None:
                resp["doc"] = cur_doc
            return self._json(200, resp)
        if path == "/api/recognize":
            doc = body.get("doc")
            region_doc = body.get("regionDoc")
            try:
                started = self.app.start_recognize(
                    doc, client_id=cid, remote=True, page_id=body.get('pageId'),
                    region_doc=region_doc if isinstance(region_doc, dict) else None,
                    request_id=body.get('requestId') or '',
                )
            except ValueError as exc:
                return self._json(400, {'ok': False, 'error': str(exc)})
            return self._json(200, {"ok": True, "started": started,
                                    "recognizing": self.app.recognizing})
        if path == "/api/cancel_recognize":
            cancelled = self.app.cancel_recognize(
                client_id=cid, request_id=body.get('requestId') or '',
            )
            return self._json(200, {"ok": True, "cancelled": cancelled,
                                    "recognizing": self.app.recognizing})
        if path == "/api/clear":
            self.app.clear(from_pc=False, client_id=cid)
            with self.app.lock:
                cur = self.app.rev
            return self._json(200, {"ok": True, "rev": cur})
        if path == "/api/undo":
            self.app.undo(client_id=cid, remote=True)
            with self.app.lock:
                cur = self.app.rev
            return self._json(200, {"ok": True, "rev": cur})
        if path == "/api/sidecar_page":
            try:
                accepted = self.app.request_sidecar_page(body.get("page"))
            except ValueError as exc:
                return self._json(400, {"ok": False, "error": str(exc)})
            return self._json(200, {"ok": True, "accepted": accepted, "sidecarPage": self.app.sidecar_page})
        if path == "/api/sidecar_select_mode":
            accepted = self.app.set_sidecar_select_mode(bool(body.get("active")), page=body.get("page"))
            return self._json(200, {"ok": True, "accepted": accepted,
                                    "sidecarSelectMode": self.app.sidecar_select_mode})
        if path == "/api/mirror_view":
            accepted = self.app.request_mirror_view(body.get("view"))
            return self._json(200, {"ok": True, "accepted": accepted})
        return self._json(404, {"error": "未知路径"})

    # ---------- 静态页面 ----------

    def serve_page(self):
        try:
            with open(PAGE_PATH, "rb") as f:
                html = f.read()
        except Exception as exc:
            log("读取手机页失败：" + repr(exc))
            return self._send(500, "无法读取 web/index.html")
        token = str(self.app.cfg.get("token", "") or "").strip()
        is_paragraph = self.app.cfg.get('output_kind') == 'paragraph'
        pages_enabled = bool(self.app.cfg.get('pages_enabled') or is_paragraph)
        inject = ("<script>window.AIRTEX_TOKEN=%s;window.AIRTEX_PROTOCOL=%d;window.AIRTEX_PARAGRAPH=%s;"
                  "window.AIRTEX_PAGES=%s;window.AIRTEX_NAME=%s;</script>"
                  % (json.dumps(token).replace("<", "\\u003c"), PROTOCOL_VERSION, json.dumps(is_paragraph),
                     json.dumps(pages_enabled), json.dumps(core.APP_NAME).replace("<", "\\u003c")))
        html = html.replace(b"<!--AIRTEX_BOOT-->", inject.encode("utf-8"))
        extra = {}
        sc = self._session_cookie_header()
        if sc:
            extra["Set-Cookie"] = sc
        self._send(200, html, "text/html; charset=utf-8", extra=extra)

    # ---------- WebSocket ----------

    def handle_ws(self, query):
        origin = (self.headers.get("Origin") or "").strip()
        is_pc_monitor = (query.get("role") or [""])[0] == "pc"
        if origin:
            o_parsed = urllib.parse.urlsplit(origin)
            req_host = (self.headers.get("Host") or "").strip().lower()
            o_host = (o_parsed.netloc or "").lower()
            o_hostname = (o_parsed.hostname or "").lower()
            allowed_origin = (o_host == req_host) or (is_pc_monitor and o_hostname in ("127.0.0.1", "localhost"))
            if not allowed_origin:
                self.close_connection = True
                return self._json(403, {"error": "不允许的 WebSocket 来源"})
        ws_slots = getattr(self.server, "ws_slots", None)
        ws_acquired = False
        if ws_slots is not None:
            ws_acquired = ws_slots.acquire(blocking=False)
            if not ws_acquired:
                self.close_connection = True
                return self._json(503, {"error": "WebSocket 连接数已达上限"})
        key = self.headers.get("Sec-WebSocket-Key", "")
        if not key or "websocket" not in self.headers.get("Upgrade", "").lower():
            if ws_acquired:
                ws_slots.release()
            return self._json(400, {"error": "不是有效的 WebSocket 请求"})
        accept = base64.b64encode(
            hashlib.sha1((key + WS_MAGIC).encode("ascii")).digest()).decode()
        self.send_response(101, "Switching Protocols")
        self.send_header("Upgrade", "websocket")
        self.send_header("Connection", "Upgrade")
        self.send_header("Sec-WebSocket-Accept", accept)
        self.end_headers()

        sock = self.connection
        sock.settimeout(None)
        app = self.app
        if not is_pc_monitor:
            app.touch(device=core.guess_device_name(self._ua()),
                      ip=self._client_ip())
        wid = app.register_ws(sock)
        log(f"WebSocket 已连接（#{wid} {self._client_ip()}{' pc' if is_pc_monitor else ''}）")
        client_id = "__pc_monitor__" if is_pc_monitor else ""
        if is_pc_monitor:
            app.set_ws_client(wid, client_id)
        try:
            # 首帧只给这个新连接自己的状态（不是群发），避免打扰其它客户端
            init_bg_rev = app.sidecar_bg_rev if is_pc_monitor else None
            init_payload = dict({"type": "state"}, **app.snapshot(since_bg_rev=init_bg_rev, inline_bg=False))
            if is_pc_monitor:
                live_init = app.live_strokes_snapshot()
                if live_init:
                    init_payload["liveStrokes"] = live_init
            if not app.send_frame(wid, ws_encode(json.dumps(
                init_payload, ensure_ascii=False).encode("utf-8"), OP_TEXT)):
                return
            frag_opcode = None
            frag_chunks = []
            frag_bytes = 0
            while True:
                frame = _ws_read_raw_frame(sock)
                if frame is None:
                    break
                fin, opcode, payload = frame
                if opcode == OP_CLOSE:
                    break
                if opcode == OP_PING:
                    if not app.send_frame(wid, ws_encode(payload, OP_PONG)):
                        break
                    continue
                if opcode == OP_PONG:
                    continue
                if opcode == OP_CONT:
                    if frag_opcode is None:
                        break
                    frag_bytes += len(payload)
                    if frag_bytes > MAX_BODY:
                        raise ValueError("WebSocket 分片消息过大：%d" % frag_bytes)
                    frag_chunks.append(payload)
                    if not fin:
                        continue
                    opcode = frag_opcode
                    payload = b"".join(frag_chunks)
                    frag_opcode = None
                    frag_chunks = []
                    frag_bytes = 0
                elif not fin:
                    if frag_opcode is not None:
                        break
                    frag_opcode = opcode
                    frag_chunks = [payload]
                    frag_bytes = len(payload)
                    continue
                if opcode == OP_BINARY:
                    if is_pc_monitor:
                        app.push_binary_mirror_frame(payload, exclude_wid=wid)
                    continue
                if opcode != OP_TEXT:
                    continue
                try:
                    msg = json.loads(payload.decode("utf-8"))
                except Exception:
                    continue
                if msg.get("client"):
                    client_id = str(msg["client"])
                    app.set_ws_client(wid, client_id)
                self.ws_dispatch(msg, wid=wid, client_id=client_id)
        except Exception as exc:
            log(f"WebSocket 异常（#{wid}）：{exc!r}")
        finally:
            if ws_acquired:
                ws_slots.release()
            app.unregister_ws(wid)
            log(f"WebSocket 断开（#{wid}）")
            try:
                sock.close()
            except Exception:
                pass
            self.close_connection = True

    def ws_dispatch(self, msg, wid=None, client_id=""):
        kind = msg.get("type")
        app = self.app
        if kind == "update":
            doc = msg.get("doc") or {}
            rev, accepted = app.set_doc(doc, rev=msg.get("rev"),
                                        client_id=client_id, wid=wid, page_id=msg.get('pageId'))
            if not accepted and wid is not None:
                # 鼠标手写模式下手机端已暂停：明确回一条「没收」，
                # 手机据此保留本地内容，切回手机手写时再补发
                app.send_to(wid, {"type": "ack", "rev": rev, "n": 0,
                                  "accepted": False})
        elif kind == "live":
            app.handle_live(
                msg, wid=wid, client_id=client_id,
                device=core.guess_device_name(self._ua()),
                ip=self._client_ip(),
            )
        elif kind == "recognize":
            region_doc = msg.get("regionDoc")
            app.start_recognize(
                msg.get("doc"), client_id=client_id, wid=wid,
                remote=True, page_id=msg.get('pageId'),
                region_doc=region_doc if isinstance(region_doc, dict) else None,
                request_id=msg.get('requestId') or '',
            )
        elif kind == "cancel_recognize":
            app.cancel_recognize(client_id=client_id, wid=wid, request_id=msg.get('requestId') or '')
        elif kind == "clear":
            app.clear(client_id=client_id, wid=wid)
        elif kind == "undo":
            app.undo(client_id=client_id, wid=wid, remote=True)
        elif kind == "sidecar_page":
            try:
                app.request_sidecar_page(msg.get("page"))
            except ValueError:
                pass
        elif kind == "sidecar_select_mode":
            app.set_sidecar_select_mode(bool(msg.get("active")), page=msg.get("page"))
        elif kind == "pc_cursor":
            if client_id == "__pc_monitor__":
                app.update_pc_cursor(msg, exclude_wid=wid)
        elif kind == "mirror_view":
            if client_id != "__pc_monitor__":
                app.touch(device=core.guess_device_name(self._ua()),
                          ip=self._client_ip())
                app.request_mirror_view(msg.get("view"))
        elif kind == "hello":
            # 手机页连上后自报身份；回一份最新状态给它
            if client_id != "__pc_monitor__":
                app.touch(device=core.guess_device_name(self._ua()),
                          ip=self._client_ip())
            bg_rev = app.sidecar_bg_rev if client_id == "__pc_monitor__" else None
            app.send_to(wid, dict({"type": "state", "hello": True},
                                  **app.snapshot(since_bg_rev=bg_rev, inline_bg=False)))
        elif kind == "ping":
            if client_id != "__pc_monitor__":
                app.touch(device=core.guess_device_name(self._ua()),
                          ip=self._client_ip())
            app.send_to(wid, {"type": "pong", "t": msg.get("t")})


# --------------------------------------------------------------------------
# 启动 / 停止
# --------------------------------------------------------------------------

def _quiet_server_error(server, request, client_address):
    """socketserver 的默认错误处理会打印堆栈；断连类错误直接忽略。"""
    import sys
    exc = sys.exc_info()[1]
    if isinstance(exc, (ConnectionResetError, ConnectionAbortedError,
                        BrokenPipeError)):
        return
    if isinstance(exc, OSError) and getattr(exc, "winerror", None) in (
            10053, 10054, 10058):
        return
    ThreadingHTTPServer.handle_error(server, request, client_address)


class _AirtexHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = (os.name != "nt")


class AirtexServer:
    def __init__(self, cfg):
        self.cfg = cfg
        self.app = AppCore(cfg)
        self.app.lan_allowed = True
        host = str(cfg.get("host", "0.0.0.0"))
        token = str(cfg.get("token", "") or "").strip()
        if not token and host not in ("127.0.0.1", "localhost", "::1") and not cfg.get("allow_unauth_lan"):
            log("警告：token 为空时拒绝监听非回环地址，已自动回退到 127.0.0.1")
            host = "127.0.0.1"
        port = int(cfg.get("port", 8765))
        self.httpd = _AirtexHTTPServer((host, port), Handler)
        self.httpd.http_slots = threading.BoundedSemaphore(48)
        self.httpd.ws_slots = threading.BoundedSemaphore(12)
        self.httpd.auth_failures = {}
        self.httpd.auth_lock = threading.Lock()
        # 关标签页/切后台导致的断连不打印堆栈（默认会刷一屏）
        self.httpd.handle_error = lambda req, addr: _quiet_server_error(self.httpd, req, addr)
        self.httpd.app = self.app
        self.port = self.httpd.server_address[1]
        self.thread = None

    def start(self):
        self.thread = threading.Thread(target=self.httpd.serve_forever,
                                       kwargs={"poll_interval": 0.3},
                                       daemon=True)
        self.thread.start()
        log(f"服务已启动：http://0.0.0.0:{self.port}/")
        return self.port

    def stop(self):
        try:
            self.app.stop_waiters()
        except Exception:
            pass
        try:
            self.httpd.shutdown()
        except Exception:
            pass
        try:
            self.httpd.server_close()
        except Exception:
            pass


def build_url(cfg, ip, port=None):
    """拼出手机可访问的地址（带 token）。"""
    port = port or int(cfg.get("port", 8765))
    url = f"http://{ip}:{port}/"
    token = str(cfg.get("token", "") or "").strip()
    if token:
        url += "?t=" + urllib.parse.quote(token)
    return url
