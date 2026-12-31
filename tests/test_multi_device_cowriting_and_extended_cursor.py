"""多设备同 Wi-Fi 无冲突协同手写（无界草稿本 / 独立白板 / 公式框）与跨屏鼠标单设备定向绑定端到端测试。"""
import base64
import json
import os
import struct
import sys
import threading
import time
import unittest
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from playwright.sync_api import sync_playwright
from airtex import core, web
from app.services import formula_service
from tests.test_extended_screen_and_attached_mindmap import find_edge, make_minimal_pdf, TestReaderServer
from tests.test_sidecar_alignment_and_live_stroke import _RawWsClient


def _recv_raw_frame(ws_client, timeout=1.0):
    ws_client.sock.settimeout(timeout)
    head = ws_client._recv_exact(2)
    opcode = head[0] & 0x0F
    masked = bool(head[1] & 0x80)
    length = head[1] & 0x7F
    if length == 126:
        length = struct.unpack("!H", ws_client._recv_exact(2))[0]
    elif length == 127:
        length = struct.unpack("!Q", ws_client._recv_exact(8))[0]
    mask = ws_client._recv_exact(4) if masked else b""
    payload = ws_client._recv_exact(length) if length else b""
    if masked and payload:
        payload = bytes(payload[i] ^ mask[i % 4] for i in range(length))
    return opcode, payload


def _drain_messages(ws_client, duration=0.25):
    msgs = []
    deadline = time.monotonic() + duration
    while True:
        rem = deadline - time.monotonic()
        if rem <= 0:
            break
        try:
            op, payload = _recv_raw_frame(ws_client, timeout=rem)
            if op == web.OP_TEXT:
                msgs.append(("text", json.loads(payload.decode("utf-8"))))
            elif op == web.OP_BINARY:
                msgs.append(("binary", payload))
        except Exception:
            break
    return msgs


class MultiDeviceBackendTests(unittest.TestCase):
    def setUp(self):
        self.cfg = dict(core.DEFAULT_CONFIG, host="127.0.0.1", port=0, token="multi-tok", pages_enabled=True)
        self.srv = web.AirtexServer(self.cfg)
        self.srv.start()
        self.port = self.srv.port
        self.app = self.srv.app

    def tearDown(self):
        self.srv.stop()

    def _post(self, path, payload):
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}{path}?t=multi-tok",
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(req, timeout=5) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))

    def test_device_registry_labels_and_extended_target_unicast(self):
        pc_ws = _RawWsClient("127.0.0.1", self.port, "/ws?role=pc&t=multi-tok")
        ws_a = _RawWsClient("127.0.0.1", self.port, "/ws?_c=devA&t=multi-tok")
        ws_b = _RawWsClient("127.0.0.1", self.port, "/ws?_c=devB&t=multi-tok")
        try:
            _ = pc_ws.recv_json()
            _ = ws_a.recv_json()
            _ = ws_b.recv_json()

            ws_a.send_json({"type": "hello", "client": "devA", "deviceName": "iPad", "deviceId": "physA", "formFactor": "tablet"})
            _ = ws_a.recv_until(lambda m: m.get("type") == "state" and m.get("hello"))
            ws_b.send_json({"type": "hello", "client": "devB", "deviceName": "iPad", "deviceId": "physB", "formFactor": "tablet"})
            _ = ws_b.recv_until(lambda m: m.get("type") == "state" and m.get("hello"))

            pc_snap = self.app.snapshot(for_pc=True)
            self.assertEqual(pc_snap["onlineCount"], 2)
            labels = {d["id"]: d["label"] for d in pc_snap["devices"]}
            self.assertEqual(labels, {"devA": "iPad 1", "devB": "iPad 2"})
            self.assertEqual(pc_snap["extendedTarget"], "devA")

            # 清空缓冲区，发送 pc_cursor -> 仅 devA 收到，devB 不得收到
            _drain_messages(ws_a, 0.15)
            _drain_messages(ws_b, 0.15)
            self.app.update_pc_cursor({"visible": True, "target": "mindmap", "x": 120, "y": 80, "cursor": "pointer", "down": False})
            a_msgs = _drain_messages(ws_a, 0.25)
            b_msgs = _drain_messages(ws_b, 0.25)
            self.assertTrue(any(k == "text" and m.get("type") == "pc_cursor" and m.get("visible") for k, m in a_msgs))
            self.assertFalse(any(k == "text" and m.get("type") == "pc_cursor" for k, m in b_msgs),
                             f"非跨屏设备 devB 不应收到跨屏鼠标光标: {b_msgs}")
            self.assertFalse(self.app.snapshot(client_id="devB")["pcCursor"]["visible"])

            # 改绑跨屏目标至 devB -> devA 收到隐藏指令，新光标仅发给 devB
            self.app.set_extended_target("devB")
            a_after = _drain_messages(ws_a, 0.25)
            self.assertTrue(any(k == "text" and m.get("type") == "pc_cursor" and not m.get("visible") for k, m in a_after))
            _drain_messages(ws_b, 0.15)
            self.app.update_pc_cursor({"visible": True, "target": "sidecar", "x": 300, "y": 200, "page": 1})
            a_msgs2 = _drain_messages(ws_a, 0.2)
            b_msgs2 = _drain_messages(ws_b, 0.25)
            self.assertFalse(any(k == "text" and m.get("type") == "pc_cursor" and m.get("visible") for k, m in a_msgs2))
            self.assertTrue(any(k == "text" and m.get("type") == "pc_cursor" and m.get("visible") for k, m in b_msgs2))

            # 闪烁识别仅发给指定设备
            self.app.identify_client("devB")
            b_id = _drain_messages(ws_b, 0.2)
            a_id = _drain_messages(ws_a, 0.15)
            self.assertTrue(any(k == "text" and m.get("type") == "identify" and m.get("label") == "iPad 2" for k, m in b_id))
            self.assertFalse(any(k == "text" and m.get("type") == "identify" for k, m in a_id))
        finally:
            pc_ws.close()
            ws_a.close()
            ws_b.close()

    def test_per_device_scene_isolation_and_non_extended_board_routing(self):
        pc_ws = _RawWsClient("127.0.0.1", self.port, "/ws?role=pc&t=multi-tok")
        ws_a = _RawWsClient("127.0.0.1", self.port, "/ws?_c=devA&t=multi-tok")
        ws_b = _RawWsClient("127.0.0.1", self.port, "/ws?_c=devB&t=multi-tok")
        try:
            _ = pc_ws.recv_json()
            _ = ws_a.recv_json()
            _ = ws_b.recv_json()
            ws_a.send_json({"type": "hello", "client": "devA", "deviceName": "iPad", "deviceId": "physA"})
            _ = ws_a.recv_until(lambda m: m.get("type") == "state" and m.get("hello"))
            ws_b.send_json({"type": "hello", "client": "devB", "deviceName": "iPhone", "deviceId": "physB"})
            _ = ws_b.recv_until(lambda m: m.get("type") == "state" and m.get("hello"))

            # 先激活草稿本第 1 页，再仅把 devA（跨屏目标）切入思维导图
            self.app.set_sidecar_state(active=True, page=1, total_pages=5, w=1000, h=1414, bg_image="data:image/png;base64,AA==")
            self.app.set_mirror_state(active=True, kind="mindmap", w=600, h=900, frame_image="data:image/png;base64,AA==", target_client="devA")
            self.assertEqual(self.app.snapshot(client_id="devA")["scene"], "mindmap")
            self.assertEqual(self.app.snapshot(client_id="devB")["scene"], "sidecar")

            _drain_messages(ws_a, 0.15)
            _drain_messages(ws_b, 0.15)

            # 1. 二进制导图帧仅发给 devA，绝不发给 devB
            axmf_mm = b"AXMF" + bytes([1, 2]) + struct.pack("!IHHH", 1, 600, 900, 0) + b"\x89PNG\r\n"
            self.assertTrue(self.app.push_binary_mirror_frame(axmf_mm))
            a_bin = _drain_messages(ws_a, 0.25)
            b_bin = _drain_messages(ws_b, 0.2)
            self.assertTrue(any(k == "binary" and payload[:4] == b"AXMF" for k, payload in a_bin))
            self.assertFalse(any(k == "binary" for k, _ in b_bin), f"devB 在草稿本，不应收到导图二进制帧: {b_bin}")

            # 2. devA 在导图时试图书写会被拒绝；devB 在草稿本可正常 live + op 书写
            self.assertFalse(self.app.handle_live({"op": "start", "id": 1, "scene": "mindmap", "p": [[10, 10]]}, client_id="devA"))
            self.assertTrue(self.app.handle_live({
                "op": "start", "id": 1, "strokeId": "devB:1", "scene": "sidecar",
                "pageId": "sidecar:1", "sidecarPage": 1, "k": "pen", "c": "#2563eb", "w": 3, "p": [[50, 60]],
            }, client_id="devB"))
            a_live = _drain_messages(ws_a, 0.2)
            self.assertFalse(any(k == "text" and m.get("type") == "live" for k, m in a_live),
                             "devA 处于导图副屏，不应收到草稿本实时笔迹流")

            st, ack = self._post("/api/op", {
                "client": "devB", "opId": 10, "op": "add", "scene": "sidecar", "pageId": "sidecar:1",
                "strokes": [{"id": "devB:1", "author": "devB", "k": "pen", "c": "#2563eb", "w": 3, "p": [[50, 60], [90, 110]]}],
            })
            self.assertEqual(st, 200)
            self.assertTrue(ack["accepted"])
            self.assertEqual(len(self.app.sidecar_docs[1]["strokes"]), 1)

            # 3. 打开公式输入（non_extended 范围）-> devA 保持导图不动，devB 自动切至公式白板
            self.app.set_mirror_state(active=False, purpose="formula", target_scope="non_extended")
            self.assertEqual(self.app.snapshot(client_id="devA")["scene"], "mindmap")
            snap_b = self.app.snapshot(client_id="devB")
            self.assertEqual(snap_b["scene"], "board")
            self.assertEqual(snap_b["activePurpose"], "formula")

            # devB 在公式白板落笔 -> 存入 board_doc 且 PC 快照含 boardDoc
            st2, ack2 = self._post("/api/op", {
                "client": "devB", "opId": 11, "op": "add", "scene": "board", "pageId": "p_formula",
                "strokes": [{"id": "devB:2", "author": "devB", "k": "pen", "c": "#111111", "w": 2, "p": [[10, 20], [40, 50]]}],
            })
            self.assertEqual(st2, 200)
            self.assertTrue(ack2["accepted"])
            self.assertEqual(len(self.app.board_doc["strokes"]), 1)
            self.assertEqual(self.app.snapshot(client_id="devA")["scene"], "mindmap")
        finally:
            pc_ws.close()
            ws_a.close()
            ws_b.close()

    def test_op_protocol_concurrent_add_delete_move_and_tombstone(self):
        ws_a = _RawWsClient("127.0.0.1", self.port, "/ws?_c=devA&t=multi-tok")
        ws_b = _RawWsClient("127.0.0.1", self.port, "/ws?_c=devB&t=multi-tok")
        try:
            _ = ws_a.recv_json()
            _ = ws_b.recv_json()
            ws_a.send_json({"type": "hello", "client": "devA", "deviceName": "iPad", "deviceId": "physA"})
            _ = ws_a.recv_until(lambda m: m.get("type") == "state" and m.get("hello"))
            ws_b.send_json({"type": "hello", "client": "devB", "deviceName": "iPhone", "deviceId": "physB"})
            _ = ws_b.recv_until(lambda m: m.get("type") == "state" and m.get("hello"))

            self.app.set_sidecar_state(active=True, page=2, total_pages=5, w=1000, h=1414)
            _drain_messages(ws_a, 0.15)
            _drain_messages(ws_b, 0.15)

            # 并发新增两笔 -> 无覆盖，且各自收到对方增量 op
            self._post("/api/op", {
                "client": "devA", "opId": 1, "op": "add", "scene": "sidecar", "pageId": "sidecar:2",
                "strokes": [{"id": "devA:1", "author": "devA", "k": "pen", "c": "#111111", "w": 3, "p": [[10, 10], [30, 30]]}],
            })
            self._post("/api/op", {
                "client": "devB", "opId": 1, "op": "add", "scene": "sidecar", "pageId": "sidecar:2",
                "strokes": [{"id": "devB:1", "author": "devB", "k": "pen", "c": "#dc2626", "w": 3, "p": [[100, 100], [150, 150]]}],
            })
            ids = [s["id"] for s in self.app.sidecar_docs[2]["strokes"]]
            self.assertEqual(ids, ["devA:1", "devB:1"])
            op_on_a = ws_a.recv_until(lambda m: m.get("type") == "op" and m.get("op") == "add")
            op_on_b = ws_b.recv_until(lambda m: m.get("type") == "op" and m.get("op") == "add")
            self.assertEqual(op_on_a["strokes"][0]["id"], "devB:1")
            self.assertEqual(op_on_b["strokes"][0]["id"], "devA:1")

            # devA 撤销自己的一笔 -> devB 笔迹完好无损
            self._post("/api/op", {
                "client": "devA", "opId": 2, "op": "delete", "scene": "sidecar", "pageId": "sidecar:2",
                "ids": ["devA:1"],
            })
            self.assertEqual([s["id"] for s in self.app.sidecar_docs[2]["strokes"]], ["devB:1"])

            # 迟到旧重试 add devA:1（无 restore 标志）不得复活已删除笔迹
            self._post("/api/op", {
                "client": "devA", "opId": 3, "op": "add", "scene": "sidecar", "pageId": "sidecar:2",
                "strokes": [{"id": "devA:1", "author": "devA", "k": "pen", "c": "#111111", "w": 3, "p": [[10, 10], [30, 30]]}],
            })
            self.assertEqual([s["id"] for s in self.app.sidecar_docs[2]["strokes"]], ["devB:1"])

            # 撤销擦除（restore=True）允许精准恢复
            self._post("/api/op", {
                "client": "devA", "opId": 4, "op": "add", "restore": True, "scene": "sidecar", "pageId": "sidecar:2",
                "strokes": [{"id": "devA:1", "author": "devA", "k": "pen", "c": "#111111", "w": 3, "p": [[10, 10], [30, 30]]}],
            })
            self.assertEqual({s["id"] for s in self.app.sidecar_docs[2]["strokes"]}, {"devA:1", "devB:1"})

            # devB 平移自己的笔迹
            self._post("/api/op", {
                "client": "devB", "opId": 2, "op": "move", "scene": "sidecar", "pageId": "sidecar:2",
                "ids": ["devB:1"], "dx": 15.5, "dy": -10.25,
            })
            st_b = next(s for s in self.app.sidecar_docs[2]["strokes"] if s["id"] == "devB:1")
            self.assertEqual(st_b["p"][0], [115.5, 89.75])
        finally:
            ws_a.close()
            ws_b.close()


class MultiDeviceE2ETests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.edge_path = find_edge()
        if not cls.edge_path:
            raise unittest.SkipTest("未找到 Microsoft Edge")
        cls._orig_purpose_base = formula_service._purpose_base_config
        formula_service._purpose_base_config = lambda kind, purpose=None: {
            "api_key": "test-only-key",
            "model": "test-model",
            "api_url": "http://127.0.0.1:9/unused",
            "timeout": 5,
            "input_mode": "phone",
            "auto_recognize": False,
        }
        cls.server = TestReaderServer()
        cls.pdf_b64 = base64.b64encode(make_minimal_pdf(3)).decode("ascii")
        cls.pw = sync_playwright().start()
        cls.browser = cls.pw.chromium.launch(executable_path=cls.edge_path, headless=True)

    @classmethod
    def tearDownClass(cls):
        try:
            cls.browser.close()
        except Exception:
            pass
        try:
            cls.pw.stop()
        except Exception:
            pass
        try:
            cls.server.stop()
        except Exception:
            pass
        formula_service._purpose_base_config = cls._orig_purpose_base

    def _open_pc_and_two_mobiles(self):
        pc_ctx = self.browser.new_context(viewport={"width": 1280, "height": 820})
        pc_page = pc_ctx.new_page()
        pc_errors = []
        pc_page.on("pageerror", lambda e: pc_errors.append(str(e)))
        pc_page.goto(self.server.url, wait_until="domcontentloaded")
        pc_page.wait_for_function("() => typeof loadPDFFromFile === 'function' && !!window.ExtendedCursor && !!window.SidecarHandwriting", timeout=10000)
        pc_page.evaluate("""async (b64) => {
            localStorage.removeItem('reader_mindmap_attached');
            const bin = atob(b64);
            const arr = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
            await loadPDFFromFile(new File([arr], 'multi.pdf', { type: 'application/pdf' }));
        }""", self.pdf_b64)
        pc_page.wait_for_selector("#page-wrapper-1", timeout=10000)
        pc_page.evaluate("() => { toggleSidecar(true, true); window.SidecarHandwriting.activate(1); }")
        pc_page.wait_for_function("() => Boolean(document.getElementById('sidecar-hw-url')?.getAttribute('href'))", timeout=10000)
        url = pc_page.evaluate("() => document.getElementById('sidecar-hw-url').getAttribute('href')")

        ctx_a = self.browser.new_context(viewport={"width": 820, "height": 1080}, user_agent="Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)")
        ctx_b = self.browser.new_context(viewport={"width": 412, "height": 860}, user_agent="Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)")
        page_a = ctx_a.new_page()
        page_b = ctx_b.new_page()
        err_a, err_b = [], []
        page_a.on("pageerror", lambda e: err_a.append(str(e)))
        page_b.on("pageerror", lambda e: err_b.append(str(e)))

        page_a.goto(url, wait_until="domcontentloaded")
        page_a.wait_for_function("() => window.__airtex && window.__airtex.connected && window.__airtex.scene === 'sidecar'", timeout=10000)
        page_b.goto(url, wait_until="domcontentloaded")
        page_b.wait_for_function("() => window.__airtex && window.__airtex.connected && window.__airtex.scene === 'sidecar'", timeout=10000)
        pc_page.wait_for_function("() => (window.ExtendedScreen.getState().devices || []).length === 2", timeout=10000)
        return (pc_ctx, pc_page, pc_errors), (ctx_a, page_a, err_a), (ctx_b, page_b, err_b)

    def _draw_stroke(self, page, x0_frac, y0_frac, x1_frac, y1_frac, lift=True):
        box = page.locator("#board").bounding_box()
        x0 = box["x"] + box["width"] * x0_frac
        y0 = box["y"] + box["height"] * y0_frac
        x1 = box["x"] + box["width"] * x1_frac
        y1 = box["y"] + box["height"] * y1_frac
        page.mouse.move(x0, y0)
        page.mouse.down(button="left")
        page.mouse.move((x0 + x1) / 2, (y0 + y1) / 2, steps=4)
        page.mouse.move(x1, y1, steps=4)
        if lift:
            page.mouse.up(button="left")

    def test_01_sidecar_simultaneous_cowriting_live_preview_and_per_device_undo(self):
        (pc_ctx, pc_page, pc_err), (ctx_a, page_a, err_a), (ctx_b, page_b, err_b) = self._open_pc_and_two_mobiles()
        try:
            # 1. PC 顶栏正确展示 2 台已连设备与角色徽章
            ui_info = pc_page.evaluate("""() => ({
                countHidden: document.getElementById('extended-device-count').hidden,
                countText: document.getElementById('extended-device-count').textContent,
                secHidden: document.getElementById('extended-devices-section').hidden,
                rows: document.querySelectorAll('#extended-devices-list .extended-device-row').length
            })""")
            self.assertFalse(ui_info["countHidden"])
            self.assertEqual(ui_info["countText"], "2")
            self.assertFalse(ui_info["secHidden"])
            self.assertEqual(ui_info["rows"], 2)

            # 2. 落笔实时互显：设备 B 落笔尚未抬起时，设备 A 必须立即收到并渲染设备 B 的实时笔迹
            self._draw_stroke(page_b, 0.25, 0.25, 0.65, 0.35, lift=False)
            page_a.wait_for_function("() => window.__airtex.remoteLiveCount >= 1", timeout=5000)
            self.assertEqual(page_a.evaluate("() => window.__airtex.strokes"), 0)

            # 设备 B 抬笔落盘 -> 设备 A 自动合并为正式笔迹且清除实时残影，PC 同步显示
            page_b.mouse.up(button="left")
            page_a.wait_for_function("() => window.__airtex.strokes === 1 && window.__airtex.remoteLiveCount === 0", timeout=5000)
            pc_page.wait_for_function("() => (window.SidecarHandwriting.getPageDoc(1)?.strokes?.length || 0) === 1", timeout=5000)

            # 3. 两台设备交替与同时书写（含并发在途笔迹）-> 零覆盖、完全收敛！
            self._draw_stroke(page_a, 0.2, 0.5, 0.5, 0.55, lift=False)
            self._draw_stroke(page_b, 0.3, 0.65, 0.7, 0.7, lift=False)
            page_a.wait_for_function("() => window.__airtex.remoteLiveCount >= 1", timeout=5000)
            page_b.wait_for_function("() => window.__airtex.remoteLiveCount >= 1", timeout=5000)
            page_a.mouse.up(button="left")
            page_b.mouse.up(button="left")

            page_a.wait_for_function("() => window.__airtex.strokes === 3 && !window.__airtex.dirty", timeout=6000)
            page_b.wait_for_function("() => window.__airtex.strokes === 3 && !window.__airtex.dirty", timeout=6000)
            pc_page.wait_for_function("() => (window.SidecarHandwriting.getPageDoc(1)?.strokes?.length || 0) === 3", timeout=6000)

            # 4. 按设备各自撤销：设备 A 点撤销，仅删掉设备 A 自己的那 1 笔，设备 B 的 2 笔完好保留！
            page_a.evaluate("() => document.getElementById('undoBtn').click()")
            page_a.wait_for_function("() => window.__airtex.strokes === 2 && !window.__airtex.dirty", timeout=5000)
            page_b.wait_for_function("() => window.__airtex.strokes === 2", timeout=5000)
            pc_page.wait_for_function("() => (window.SidecarHandwriting.getPageDoc(1)?.strokes?.length || 0) === 2", timeout=5000)

            self.assertEqual(pc_err, [])
            self.assertEqual(err_a, [])
            self.assertEqual(err_b, [])
        finally:
            ctx_a.close()
            ctx_b.close()
            pc_ctx.close()

    def test_02_cross_screen_mouse_single_target_and_independent_writing_across_all_canvases(self):
        (pc_ctx, pc_page, pc_err), (ctx_a, page_a, err_a), (ctx_b, page_b, err_b) = self._open_pc_and_two_mobiles()
        try:
            id_a = page_a.evaluate("() => window.__airtex.client")
            id_b = page_b.evaluate("() => window.__airtex.client")
            self.assertTrue(page_a.evaluate("() => window.__airtex.isExtendedTarget"))
            self.assertFalse(page_b.evaluate("() => window.__airtex.isExtendedTarget"))

            # 1. 打开左侧贴附思维导图，将跨屏目标（设备 A）切到导图；设备 B 必须留在草稿本！
            pc_page.evaluate("() => { window.MindMap.toggle(true); window.MindMap.setAttachedMode(true, { skipScroll: true }); }")
            pc_page.wait_for_function("() => window.MindMap.isAttached() === true")
            pc_page.evaluate("() => window.ExtendedScreen.setViewPref('mindmap')")
            page_a.wait_for_function("() => window.__airtex.scene === 'mindmap' && window.__airtex.mirrorLoaded", timeout=10000)
            page_b.wait_for_timeout(300)
            self.assertEqual(page_b.evaluate("() => window.__airtex.scene"), "sidecar",
                             "跨屏目标设备 A 切到导图后，非跨屏设备 B 应继续留在无界草稿本随时手写")

            # 2. 开启跨屏鼠标并移入屏幕左侧贴附导图：光标只显示在设备 A，设备 B 绝不显示光标且可随时在草稿本写字！
            pc_page.evaluate("""() => {
                const v = document.getElementById('viewer-container');
                const mr = document.getElementById('mindmap-panel').getBoundingClientRect();
                v.scrollLeft = Math.max(0, v.scrollLeft + mr.right - 90);
            }""")
            pc_page.wait_for_timeout(120)
            card_pt = pc_page.evaluate("""() => {
                const c = document.querySelector('#mindmap-panel .mm-card').getBoundingClientRect();
                return { x: (c.left + c.right) / 2, y: (c.top + c.bottom) / 2 };
            }""")
            pc_page.evaluate("([x, y]) => { window.ExtendedCursor._testEnter(500, 300); window.ExtendedCursor._testMoveTo(x, y); }", [card_pt["x"], card_pt["y"]])
            page_a.wait_for_function("() => window.__airtex.pcCursor.visible && !window.__airtex.pcCursor.elHidden && window.__airtex.pcCursor.target === 'mindmap'", timeout=5000)
            self.assertFalse(page_b.evaluate("() => window.__airtex.pcCursor.visible"), "跨屏鼠标不应出现在非目标设备 B 上")
            self.assertTrue(page_b.evaluate("() => window.__airtex.pcCursor.elHidden"))

            # 跨屏鼠标锁定期间，设备 B 仍在草稿本自由落笔 -> PC 草稿本实时收到！
            self._draw_stroke(page_b, 0.25, 0.3, 0.7, 0.4, lift=True)
            pc_page.wait_for_function("() => (window.SidecarHandwriting.getPageDoc(1)?.strokes?.length || 0) >= 1", timeout=6000)
            self.assertEqual(page_a.evaluate("() => window.__airtex.scene"), "mindmap")

            # 3. 打开独立手写白板 -> 保持设备 A（导图）画面不动，仅把设备 B 自动切到白板！
            pc_page.evaluate("() => window.ExtendedCursor.exit()")
            pc_page.evaluate("() => window.HandwritingWhiteboard.show()")
            page_b.wait_for_function("() => window.__airtex.scene === 'board'", timeout=6000)
            page_a.wait_for_timeout(300)
            self.assertEqual(page_a.evaluate("() => window.__airtex.scene"), "mindmap",
                             "打开独立白板时应保持跨屏副屏设备 A 画面不动")

            # 设备 B 在独立白板写一笔 -> 再把设备 A 也切到白板，两台设备同画布协同手写（含实时互显）！
            self._draw_stroke(page_b, 0.2, 0.25, 0.6, 0.35, lift=True)
            page_b.wait_for_function("() => window.__airtex.strokes === 1 && !window.__airtex.dirty", timeout=5000)
            pc_page.evaluate("(cid) => window.ExtendedScreen.setViewPref('board', { targetClient: cid })", id_a)
            page_a.wait_for_function("() => window.__airtex.scene === 'board' && window.__airtex.strokes === 1", timeout=6000)

            self._draw_stroke(page_a, 0.3, 0.55, 0.7, 0.65, lift=False)
            page_b.wait_for_function("() => window.__airtex.remoteLiveCount >= 1", timeout=5000)
            page_a.mouse.up(button="left")
            page_b.wait_for_function("() => window.__airtex.strokes === 2 && window.__airtex.remoteLiveCount === 0", timeout=5000)
            page_a.wait_for_function("() => window.__airtex.strokes === 2 && !window.__airtex.dirty", timeout=5000)

            # 4. 设备 A 切回导图，打开公式框 -> 保持设备 A 导图不动，仅设备 B 切到公式手写并可正常协同！
            pc_page.evaluate("() => window.HandwritingWhiteboard.hide()")
            pc_page.evaluate("(cid) => window.ExtendedScreen.setViewPref('mindmap', { targetClient: cid })", id_a)
            page_a.wait_for_function("() => window.__airtex.scene === 'mindmap'", timeout=8000)
            pc_page.evaluate("""() => {
                window.stampTextAnnotation(1, { text: 'formula host', x: 0.2, y: 0.2, notifySidecar: false });
                const a = (state.annotations[1] || []).find(item => item.type === 'text');
                openNoteModal(a, 1, 260, 220, true);
                window.FormulaInput.openPhone();
            }""")
            page_b.wait_for_function("() => window.__airtex.scene === 'board' && window.__airtex.purpose === 'formula'", timeout=6000)
            page_a.wait_for_timeout(250)
            self.assertEqual(page_a.evaluate("() => window.__airtex.scene"), "mindmap",
                             "打开公式手写输入时应保持跨屏副屏设备 A 画面不动")
            self._draw_stroke(page_b, 0.25, 0.75, 0.65, 0.8, lift=True)
            page_b.wait_for_function("() => window.__airtex.strokes === 3 && !window.__airtex.dirty", timeout=5000)
            pc_page.evaluate("() => window.FormulaInput.reset()")

            # 5. 一键切换跨屏鼠标绑定目标至设备 B
            pc_page.evaluate("(cid) => window.ExtendedCursor.setTargetDevice(cid)", id_b)
            page_b.wait_for_function("() => window.__airtex.isExtendedTarget === true", timeout=5000)
            page_a.wait_for_function("() => window.__airtex.isExtendedTarget === false", timeout=5000)

            # 6. 关闭设备 B 后自动回到紧凑单设备模式
            ctx_b.close()
            pc_page.wait_for_function("() => (window.ExtendedScreen.getState().devices || []).length === 1", timeout=8000)
            single_ui = pc_page.evaluate("""() => ({
                countHidden: document.getElementById('extended-device-count').hidden,
                secHidden: document.getElementById('extended-devices-section').hidden
            })""")
            self.assertTrue(single_ui["countHidden"])
            self.assertTrue(single_ui["secHidden"])

            self.assertEqual(pc_err, [])
            self.assertEqual(err_a, [])
            self.assertEqual(err_b, [])
        finally:
            try:
                ctx_a.close()
            except Exception:
                pass
            try:
                ctx_b.close()
            except Exception:
                pass
            pc_ctx.close()

    def test_03_eraser_undo_restore_pc_clear_isolation_and_dropdown_ui(self):
        (pc_ctx, pc_page, pc_err), (ctx_a, page_a, err_a), (ctx_b, page_b, err_b) = self._open_pc_and_two_mobiles()
        try:
            id_a = page_a.evaluate("() => window.__airtex.client")
            id_b = page_b.evaluate("() => window.__airtex.client")

            # 1. 跨设备橡皮擦 + 撤销擦除（restore 穿透墓碑精准恢复）
            self._draw_stroke(page_b, 0.30, 0.45, 0.70, 0.45, lift=True)
            page_a.wait_for_function("() => window.__airtex.strokes === 1", timeout=5000)
            pc_page.wait_for_function("() => (window.SidecarHandwriting.getPageDoc(1)?.strokes?.length || 0) === 1", timeout=5000)

            page_a.evaluate("() => document.getElementById('eraserBtn').click()")
            self._draw_stroke(page_a, 0.50, 0.35, 0.50, 0.55, lift=True)
            page_a.wait_for_function("() => window.__airtex.strokes === 0 && !window.__airtex.dirty", timeout=5000)
            page_b.wait_for_function("() => window.__airtex.strokes === 0", timeout=5000)
            pc_page.wait_for_function("() => (window.SidecarHandwriting.getPageDoc(1)?.strokes?.length || 0) === 0", timeout=5000)

            # 设备 A 点撤销 -> 精准恢复刚擦除的设备 B 笔迹（绕过墓碑）
            page_a.evaluate("() => document.getElementById('undoBtn').click()")
            page_a.wait_for_function("() => window.__airtex.strokes === 1 && !window.__airtex.dirty", timeout=5000)
            page_b.wait_for_function("() => window.__airtex.strokes === 1", timeout=5000)
            pc_page.wait_for_function("() => (window.SidecarHandwriting.getPageDoc(1)?.strokes?.length || 0) === 1", timeout=5000)
            # 退出橡皮擦切回画笔
            page_a.evaluate("() => document.getElementById('eraserBtn').click()")

            # 2. 跨场景清空隔离：设备 A 留在草稿本（1 笔），打开独立白板让设备 B 自动切白板并写 1 笔，
            #    PC 点击白板清空 -> 设备 B 白板清零，设备 A 草稿本 1 笔完好无损！
            pc_page.evaluate("() => window.HandwritingWhiteboard.show()")
            page_b.wait_for_function("() => window.__airtex.scene === 'board'", timeout=6000)
            self.assertEqual(page_a.evaluate("() => window.__airtex.scene"), "sidecar")
            self._draw_stroke(page_b, 0.25, 0.35, 0.65, 0.45, lift=True)
            page_b.wait_for_function("() => window.__airtex.strokes === 1 && !window.__airtex.dirty", timeout=5000)

            pc_page.evaluate("() => document.getElementById('whiteboard-clear').click()")
            page_b.wait_for_function("() => window.__airtex.strokes === 0", timeout=5000)
            page_a.wait_for_timeout(250)
            self.assertEqual(page_a.evaluate("() => window.__airtex.scene"), "sidecar")
            self.assertEqual(page_a.evaluate("() => window.__airtex.strokes"), 1,
                             "清空独立白板不得影响留在草稿本的设备 A 的笔迹")
            self.assertEqual(pc_page.evaluate("() => window.SidecarHandwriting.getPageDoc(1)?.strokes?.length || 0"), 1)

            # 3. 公式框双设备同时手写 + 实时预览互显
            pc_page.evaluate("() => window.HandwritingWhiteboard.hide()")
            pc_page.evaluate("""() => {
                window.stampTextAnnotation(1, { text: 'formula cowrite', x: 0.2, y: 0.2, notifySidecar: false });
                const a = (state.annotations[1] || []).find(item => item.type === 'text');
                openNoteModal(a, 1, 260, 220, true);
                window.FormulaInput.openPhone();
            }""")
            page_b.wait_for_function("() => window.__airtex.scene === 'board' && window.__airtex.purpose === 'formula'", timeout=6000)
            # 手动把设备 A 也切到白板，两台设备共同在公式画布上实时协同
            pc_page.evaluate("(cid) => window.ExtendedScreen.setViewPref('board', { targetClient: cid })", id_a)
            page_a.wait_for_function("() => window.__airtex.scene === 'board'", timeout=6000)

            self._draw_stroke(page_b, 0.2, 0.3, 0.55, 0.4, lift=False)
            page_a.wait_for_function("() => window.__airtex.remoteLiveCount >= 1", timeout=5000)
            page_b.mouse.up(button="left")
            page_a.wait_for_function("() => window.__airtex.strokes === 1 && window.__airtex.remoteLiveCount === 0", timeout=5000)

            self._draw_stroke(page_a, 0.25, 0.6, 0.7, 0.65, lift=True)
            page_b.wait_for_function("() => window.__airtex.strokes === 2", timeout=5000)
            page_a.wait_for_function("() => window.__airtex.strokes === 2 && !window.__airtex.dirty", timeout=5000)
            pc_page.evaluate("() => window.FormulaInput.reset()")

            # 4. 多设备下拉列表 UI 真实点击：识别闪烁、切换跨屏目标、单设备切场景、目标设备刷新自动续绑
            pc_page.evaluate("(cid) => document.querySelector(`#extended-devices-list .extended-device-row[data-client-id=\"${cid}\"] .extended-device-ping-btn`).click()", id_b)
            page_b.wait_for_function("() => document.getElementById('identifyFlash')?.classList.contains('show')", timeout=5000)
            self.assertFalse(page_a.evaluate("() => document.getElementById('identifyFlash')?.classList.contains('show')"),
                             "识别闪烁只应出现在被点击的设备 B 上")

            pc_page.evaluate("(cid) => document.querySelector(`#extended-devices-list .extended-device-row[data-client-id=\"${cid}\"] .extended-device-target-btn`).click()", id_b)
            page_b.wait_for_function("() => window.__airtex.isExtendedTarget === true", timeout=5000)
            page_a.wait_for_function("() => window.__airtex.isExtendedTarget === false", timeout=5000)

            # 点击设备 A 的单设备场景切换按钮 -> 仅设备 A 切场景，设备 B 保持原场景
            scene_b_before = page_b.evaluate("() => window.__airtex.scene")
            scene_a_before = page_a.evaluate("() => window.__airtex.scene")
            pc_page.evaluate("(cid) => document.querySelector(`#extended-devices-list .extended-device-row[data-client-id=\"${cid}\"] .extended-device-scene-btn`).click()", id_a)
            page_a.wait_for_function("(prev) => window.__airtex.scene !== prev", arg=scene_a_before, timeout=5000)
            page_b.wait_for_timeout(200)
            self.assertEqual(page_b.evaluate("() => window.__airtex.scene"), scene_b_before)

            # 设备 B（当前跨屏目标）刷新页面 -> 凭借持久 deviceId 自动续绑为跨屏目标，不劫持设备 A
            page_b.reload(wait_until="domcontentloaded")
            page_b.wait_for_function("() => window.__airtex && window.__airtex.connected && window.__airtex.isExtendedTarget === true", timeout=10000)
            self.assertFalse(page_a.evaluate("() => window.__airtex.isExtendedTarget"))

            self.assertEqual(pc_err, [])
            self.assertEqual(err_a, [])
            self.assertEqual(err_b, [])
        finally:
            try:
                ctx_a.close()
            except Exception:
                pass
            try:
                ctx_b.close()
            except Exception:
                pass
            pc_ctx.close()


if __name__ == "__main__":
    unittest.main(verbosity=2)
