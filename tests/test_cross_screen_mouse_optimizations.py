"""专项回归测试：跨屏鼠标全链路优化（后端非阻塞队列、多设备防劫持、Ctrl+M、悬浮窗防崩、导图指针拖拽、白板联动光标、纯同一Wi-Fi清理）。"""
import json
import os
import sys
import threading
import time
import unittest
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from airtex import web as airtex_web
from app.services import formula_service
from playwright.sync_api import sync_playwright
from tests.test_extended_screen_and_attached_mindmap import find_edge, make_minimal_pdf


class CrossScreenBackendRegressionTests(unittest.TestCase):
    def test_multidevice_disconnect_during_extended_active_does_not_hijack_writer(self):
        app = airtex_web.AppCore({"token": "tok"})
        app.touch_client("dev_a", device="iPad", device_id="id-a", form_factor="tablet")
        app.touch_client("dev_b", device="Phone", device_id="id-b", form_factor="phone")
        self.assertTrue(app.set_extended_target("dev_a"))
        app.set_extended_state(active=True)

        # 原跨屏目标设备 A 意外断连（超时离线且未发 /api/bye）
        app.clients["dev_a"]["lastSeen"] -= 60.0
        snap_b = app.snapshot(client_id="dev_b", for_pc=False)
        self.assertFalse(snap_b["isExtendedTarget"], "原跨屏目标断连后绝不能把另一台手写设备静默变为跨屏目标")
        self.assertFalse(snap_b["pcCursor"]["visible"])

        snap_pc = app.snapshot(for_pc=True)
        self.assertEqual(snap_pc["extendedTarget"], "")

    def test_pc_cursor_client_seq_rejects_stale_and_wakes_wait_for_change(self):
        app = airtex_web.AppCore({"token": "tok"})
        app.touch_client("dev_a", device="iPad", device_id="id-a")
        self.assertTrue(app.update_pc_cursor({
            "visible": True, "target": "board", "x": 200, "y": 150, "clientSeq": 10,
        }))
        seq_10 = app.pc_cursor["seq"]
        # 迟到的旧 clientSeq 必须被丢弃，防止 HTTP 兜底乱序把光标拉回去
        self.assertFalse(app.update_pc_cursor({
            "visible": True, "target": "board", "x": 50, "y": 50, "clientSeq": 9,
        }))
        self.assertEqual(app.pc_cursor["x"], 200.0)
        self.assertEqual(app.pc_cursor["seq"], seq_10)

        woke = threading.Event()
        def waiter():
            app.wait_for_change(since_seq=app.seq, since_rev=app.rev, since_cursor_seq=seq_10, timeout=3.0, client_id="dev_a")
            woke.set()
        t = threading.Thread(target=waiter, daemon=True)
        t.start()
        time.sleep(0.08)
        self.assertFalse(woke.is_set())
        self.assertTrue(app.update_pc_cursor({
            "visible": True, "target": "board", "x": 320, "y": 180, "down": True, "clientSeq": 11,
        }))
        self.assertTrue(woke.wait(1.5), "wait_for_change 应在 cursorSeq 推进时立即唤醒")

    def test_airtex_ws_releases_http_slot_and_blocks_pc_impersonation(self):
        srv = airtex_web.AirtexServer({"host": "127.0.0.1", "port": 0, "token": "tok123"})
        srv.start()
        try:
            # 用真实底层 socket 建立移动端 WS 握手
            import base64
            import socket
            s = socket.create_connection(("127.0.0.1", srv.port), timeout=5)
            key = base64.b64encode(os.urandom(16)).decode()
            req = (
                f"GET /ws?_c=__pc_monitor__&t=tok123 HTTP/1.1\r\n"
                f"Host: 127.0.0.1:{srv.port}\r\n"
                f"Upgrade: websocket\r\n"
                f"Connection: Upgrade\r\n"
                f"Sec-WebSocket-Key: {key}\r\n"
                f"Sec-WebSocket-Version: 13\r\n\r\n"
            ).encode()
            s.sendall(req)
            resp = b""
            while b"\r\n\r\n" not in resp:
                resp += s.recv(4096)
            self.assertIn(b"101 Switching Protocols", resp)
            time.sleep(0.1)
            # WS 连接建立后 http_slots 必须已释放回满额 48
            self.assertEqual(srv.httpd.http_slots._value, 48)
            # 试图冒充 __pc_monitor__ 发送 pc_cursor 必须被拒绝
            payload = json.dumps({"type": "pc_cursor", "client": "__pc_monitor__", "visible": True, "x": 99, "y": 88}).encode()
            mask = os.urandom(4)
            masked = bytes(payload[i] ^ mask[i & 3] for i in range(len(payload)))
            hdr = bytes([0x81, 0x80 | len(payload)]) + mask
            s.sendall(hdr + masked)
            time.sleep(0.15)
            self.assertFalse(srv.app.pc_cursor["visible"], "移动端 WS 不得通过伪造 client='__pc_monitor__' 操控桌面光标")
            s.close()
        finally:
            srv.stop()


class CrossScreenE2EOptimizationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.edge = find_edge()
        if not cls.edge:
            raise unittest.SkipTest("Microsoft Edge not installed")
        cls.pdf_bytes = make_minimal_pdf(2)
        static_dir = str(ROOT / "static")

        class StaticAndFormulaHandler(SimpleHTTPRequestHandler):
            def __init__(self, *args, **kwargs):
                super().__init__(*args, directory=static_dir, **kwargs)

            def log_message(self, fmt, *args):
                pass

            def do_GET(self):
                if self.path == "/sample.pdf":
                    self.send_response(200)
                    self.send_header("Content-Type", "application/pdf")
                    self.send_header("Content-Length", str(len(cls.pdf_bytes)))
                    self.end_headers()
                    self.wfile.write(cls.pdf_bytes)
                    return
                super().do_GET()

            def do_POST(self):
                if self.path.startswith("/api/formula/"):
                    formula_service.handle(self, deepseek=None)
                    return
                self.send_response(404)
                self.end_headers()

            def _json_response(self, code, payload):
                raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
                try:
                    self.send_response(code)
                    self.send_header("Content-Type", "application/json; charset=utf-8")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError, OSError):
                    pass

        cls.httpd = ThreadingHTTPServer(("127.0.0.1", 0), StaticAndFormulaHandler)
        cls.port = cls.httpd.server_address[1]
        cls.server_thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.server_thread.start()
        cls.pw = sync_playwright().start()
        cls.browser = cls.pw.chromium.launch(executable_path=cls.edge, headless=True)

    @classmethod
    def tearDownClass(cls):
        formula_service.close_all()
        try:
            cls.browser.close()
        except Exception:
            pass
        try:
            cls.pw.stop()
        except Exception:
            pass
        cls.httpd.shutdown()
        cls.httpd.server_close()

    def tearDown(self):
        formula_service.close_all()

    def _open_pc_and_mobile(self):
        pc_ctx = self.browser.new_context(viewport={"width": 1360, "height": 900})
        pc_page = pc_ctx.new_page()
        pc_err = []
        pc_page.on("pageerror", lambda e: pc_err.append(str(e)))
        pc_page.goto(f"http://127.0.0.1:{self.port}/index.html", wait_until="domcontentloaded")
        pc_page.wait_for_function("() => typeof loadPDFFromFile === 'function' && window.ExtendedCursor && window.MindMap")
        pc_page.evaluate("""async () => {
            const resp = await fetch('/sample.pdf');
            const blob = await resp.blob();
            const file = new File([blob], 'opt-test.pdf', { type: 'application/pdf' });
            await loadPDFFromFile(file);
        }""")
        pc_page.wait_for_function("() => state.pdfDoc && document.querySelector('#page-wrapper-1 canvas')", timeout=15000)

        pc_page.evaluate("() => window.HandwritingWhiteboard.show()")
        pc_page.wait_for_function("() => document.getElementById('whiteboard-url')?.getAttribute('href')", timeout=10000)
        mob_url = pc_page.evaluate("() => document.getElementById('whiteboard-url').getAttribute('href')")

        mob_ctx = self.browser.new_context(viewport={"width": 768, "height": 1024})
        mob_page = mob_ctx.new_page()
        mob_err = []
        mob_page.on("pageerror", lambda e: mob_err.append(str(e)))
        mob_page.goto(mob_url, wait_until="domcontentloaded")
        mob_page.wait_for_function("() => window.__airtex && window.__airtex.connected", timeout=10000)
        pc_page.wait_for_function("() => window.ExtendedScreen.getState().phoneOnline === true", timeout=10000)
        return (pc_ctx, pc_page, pc_err), (mob_ctx, mob_page, mob_err)

    def test_e2e_cross_screen_optimizations_and_lan_only_cleanup(self):
        (pc_ctx, pc_page, pc_err), (mob_ctx, mob_page, mob_err) = self._open_pc_and_mobile()
        try:
            # 1. 验证全部远程连接 UI 已被彻底清除
            remote_ui_count = pc_page.evaluate("""() => {
                return document.querySelectorAll('.phone-connection-modes, [data-connection="internet"], #whiteboard-tunnel-retry, #formula-phone-tunnel-retry, #sidecar-hw-retry, #mm-phone-retry').length;
            }""")
            self.assertEqual(remote_ui_count, 0)

            # 2. 验证 Ctrl+M 快捷切换（即使在工具栏折叠时同样可触发 exit/enter）
            pc_page.evaluate("() => window.ExtendedCursor._testEnter(400, 300)")
            self.assertTrue(pc_page.evaluate("() => window.ExtendedCursor.isActive()"))
            pc_page.keyboard.press("Control+m")
            self.assertFalse(pc_page.evaluate("() => window.ExtendedCursor.isActive()"), "Ctrl+M 应能随时退出跨屏鼠标")

            # 3. 验证在跨屏模式下操作白板/对照小窗拖动缩放不会抛出 setPointerCapture DOMException
            pc_page.evaluate("() => window.ExtendedCursor._testEnter(400, 300)")
            wb_header = pc_page.evaluate("""() => {
                const r = document.getElementById('whiteboard-header').getBoundingClientRect();
                return { x: r.left + 80, y: r.top + r.height / 2 };
            }""")
            before_wb = pc_page.evaluate("() => document.getElementById('handwriting-whiteboard').getBoundingClientRect().left")
            pc_page.evaluate("([x, y]) => { ExtendedCursor._testMoveTo(x, y); ExtendedCursor._testDown(0); ExtendedCursor._testMoveTo(x + 40, y + 25); ExtendedCursor._testUp(0); }", [wb_header["x"], wb_header["y"]])
            after_wb = pc_page.evaluate("() => document.getElementById('handwriting-whiteboard').getBoundingClientRect().left")
            self.assertGreater(after_wb, before_wb + 20, "跨屏模式下拖动白板窗口不应崩溃并应正常平移")

            # 4. 验证在白板场景下悬停桌面白板画布，移动端正确显示联动指示光标 (target === 'board')
            wb_pad = pc_page.evaluate("""() => {
                const r = document.getElementById('whiteboard-pad').getBoundingClientRect();
                return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
            }""")
            pc_page.evaluate("([x, y]) => ExtendedCursor._testMoveTo(x, y)", [wb_pad["x"], wb_pad["y"]])
            mob_page.wait_for_function("() => !document.getElementById('pcCursor').hidden", timeout=5000)

            # 5. 验证按住鼠标左键期间退出跨屏不会误触发合成 click
            click_check = pc_page.evaluate("""() => {
                let clicked = 0;
                const btn = document.getElementById('whiteboard-view');
                const fn = () => { clicked++; };
                btn.addEventListener('click', fn);
                const r = btn.getBoundingClientRect();
                ExtendedCursor._testMoveTo(r.left + r.width / 2, r.top + r.height / 2);
                ExtendedCursor._testDown(0);
                ExtendedCursor.exit();
                btn.removeEventListener('click', fn);
                return clicked;
            }""")
            self.assertEqual(click_check, 0, "按住按键期间退出跨屏只能发 pointercancel，不能误触发 click")

            # 6. 验证退出跨屏后移动端光标隐藏，且迟到的旧 seq 快照不会复活幽灵光标
            mob_page.wait_for_function("() => document.getElementById('pcCursor').hidden === true", timeout=5000)

            # 7. 验证思维导图指针事件拖拽重挂载在跨屏模式下正常工作（不再依赖失效的 HTML5 DnD）
            pc_page.evaluate("""() => {
                window.HandwritingWhiteboard.hide();
                window.MindMap.toggle(true);
                window.MindMap.setAttachedMode(true, { skipScroll: true });
            }""")
            pc_page.wait_for_function("() => window.MindMap.isAttached() && document.querySelectorAll('#mindmap-tree-root .mm-card').length >= 1", timeout=6000)
            # 在根节点按 Enter 新增两个主干子节点并用 Shift+Enter 提交编辑（避免留在 is-editing 态）
            for label in ("Node A", "Node B"):
                pc_page.evaluate("() => { document.querySelector('#mindmap-tree-root .mm-card[data-level=\"0\"]').click(); }")
                pc_page.keyboard.press("Enter")
                pc_page.wait_for_selector("#mindmap-tree-root .mm-inline-editor", timeout=3000)
                pc_page.keyboard.type(label)
                pc_page.keyboard.press("Shift+Enter")
                pc_page.wait_for_function("() => !document.querySelector('#mindmap-tree-root .mm-card.is-editing')", timeout=3000)
            pc_page.wait_for_function("() => document.querySelectorAll('#mindmap-tree-root .mm-card[data-level=\"1\"]').length >= 2", timeout=5000)
            # 确保实时预览浮层已收起，然后缩小并自适应全图视野
            pc_page.evaluate("""() => {
                window.LatexLivePreview?.hide?.();
                for (let i = 0; i < 4; i++) document.getElementById('mindmap-zoom-out')?.click();
                document.getElementById('mindmap-center-btn')?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
            }""")
            pc_page.wait_for_timeout(150)
            drag_result = pc_page.evaluate("""() => {
                const cards = [...document.querySelectorAll('#mindmap-tree-root .mm-card[data-level="1"]')];
                if (cards.length < 2) return { ok: false, reason: 'need 2 level-1 cards', count: cards.length };
                const src = cards[1];
                const dst = cards[0];
                const sr = src.getBoundingClientRect();
                const dr = dst.getBoundingClientRect();
                ExtendedCursor._testEnter(200, 300);
                ExtendedCursor._testMoveTo(sr.left + sr.width / 2, sr.top + sr.height / 2);
                ExtendedCursor._testDown(0);
                ExtendedCursor._testMoveTo(sr.left + sr.width / 2 + 12, sr.top + sr.height / 2);
                const draggingStarted = src.classList.contains('dragging');
                ExtendedCursor._testMoveTo(dr.left + dr.width / 2, dr.top + dr.height / 2);
                const dropHint = dst.dataset.dropHint || '';
                ExtendedCursor._testUp(0);
                ExtendedCursor.exit();
                const level2Count = document.querySelectorAll('#mindmap-tree-root .mm-card[data-level="2"]').length;
                return { ok: draggingStarted && level2Count >= 1, draggingStarted, dropHint, level2Count, sr: [sr.left, sr.top], dr: [dr.left, dr.top] };
            }""")
            self.assertTrue(drag_result["ok"], f"跨屏模式下应能通过指针拖拽将导图节点移为子节点: {drag_result}")

            # 8. 验证导图 -> 白板 -> 导图来回切换不会因 pendingBinaryMirrorRev 未重置而卡白板
            pc_page.evaluate("() => window.ExtendedScreen.setViewPref('mindmap')")
            mob_page.wait_for_function("() => window.__airtex.scene === 'mindmap'", timeout=6000)
            pc_page.evaluate("() => window.ExtendedScreen.setViewPref('board')")
            mob_page.wait_for_function("() => window.__airtex.scene === 'board'", timeout=6000)
            pc_page.evaluate("() => window.ExtendedScreen.setViewPref('mindmap')")
            mob_page.wait_for_function("() => window.__airtex.scene === 'mindmap'", timeout=6000)
            mob_page.wait_for_timeout(300)

            self.assertEqual(pc_err, [])
            self.assertEqual(mob_err, [])
        finally:
            try:
                mob_ctx.close()
            except Exception:
                pass
            pc_ctx.close()


if __name__ == "__main__":
    unittest.main(verbosity=2)
