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

    def test_e2e_cross_screen_smooth_wheel_scroll(self):
        """验证跨屏鼠标滚轮上下滚动走多帧临界阻尼平滑曲线、连滚无缝叠加、反向瞬切、外控即让且不触发冗余副屏重绘。"""
        (pc_ctx, pc_page, pc_err), (mob_ctx, mob_page, mob_err) = self._open_pc_and_mobile()
        try:
            # 展开无界草稿本并切到 sidecar 场景，确保覆盖最常见的边看 PDF 边用草稿副屏场景
            pc_page.evaluate("""() => {
                window.HandwritingWhiteboard.hide();
                toggleSidecar(true, true);
                window.SidecarHandwriting.activate(1);
                updateZoom(1.2);
            }""")
            mob_page.wait_for_function("() => window.__airtex.scene === 'sidecar'", timeout=8000)
            pc_page.wait_for_timeout(260)

            # 统计滚轮期间是否错误触发了重型 sidecar 实时截图编码
            pc_page.evaluate("""() => {
                window.__captureCount = 0;
                const origCap = window.SidecarHandwriting.captureSnapshot;
                window.__origSidecarCapture = origCap;
                window.SidecarHandwriting.captureSnapshot = function (...args) {
                    window.__captureCount++;
                    return origCap.apply(this, args);
                };
                const v = document.getElementById('viewer-container');
                v.scrollTop = 0;
                const r = document.getElementById('page-wrapper-1').getBoundingClientRect();
                window.ExtendedCursor._testEnter(r.left + r.width / 2, r.top + 220);
            }""")

            # 1. 单格滚轮（+100px）：必须经过多个中间帧平滑过渡，绝不能单帧硬跳到 100px，且最终精确落定在 100px
            single_trace = pc_page.evaluate("""() => new Promise(resolve => {
                const v = document.getElementById('viewer-container');
                const samples = [];
                window.ExtendedCursor._testWheel(0, 100);
                samples.push(v.scrollTop); // 同步瞬间应尚未硬跳到 100
                const t0 = performance.now();
                const tick = () => {
                    samples.push(Math.round(v.scrollTop * 10) / 10);
                    if (performance.now() - t0 < 340) requestAnimationFrame(tick);
                    else resolve({ samples, finalTop: v.scrollTop });
                };
                requestAnimationFrame(tick);
            })""")
            self.assertLess(single_trace["samples"][0], 5.0, f"单格滚轮不应同步硬跳: {single_trace}")
            intermediate = [s for s in single_trace["samples"] if 5.0 < s < 95.0]
            self.assertGreaterEqual(len(intermediate), 3, f"单格滚轮应至少经过 3 个平滑过渡帧: {single_trace}")
            for i in range(1, len(single_trace["samples"])):
                self.assertGreaterEqual(single_trace["samples"][i], single_trace["samples"][i - 1] - 0.1,
                                        f"单格向下滚动应单调递增无抖动: {single_trace}")
            self.assertAlmostEqual(single_trace["finalTop"], 100.0, delta=2.0,
                                   msg=f"单格 +100px 滚轮最终应精确落定在 100px: {single_trace}")

            # 2. 连续快速 3 格滚轮（3 × 100px，间隔 40ms）：叠加不丢行程，精确落定在 +300px
            multi_res = pc_page.evaluate("""() => new Promise(resolve => {
                const v = document.getElementById('viewer-container');
                const startTop = v.scrollTop;
                const samples = [];
                window.ExtendedCursor._testWheel(0, 100);
                setTimeout(() => window.ExtendedCursor._testWheel(0, 100), 40);
                setTimeout(() => window.ExtendedCursor._testWheel(0, 100), 80);
                const t0 = performance.now();
                const tick = () => {
                    samples.push(Math.round((v.scrollTop - startTop) * 10) / 10);
                    if (performance.now() - t0 < 480) requestAnimationFrame(tick);
                    else resolve({ startTop, finalDelta: v.scrollTop - startTop, samples });
                };
                requestAnimationFrame(tick);
            })""")
            self.assertAlmostEqual(multi_res["finalDelta"], 300.0, delta=3.0,
                                   msg=f"连续 3 格滚轮应完整累计 +300px 且不丢位移: {multi_res}")
            self.assertLessEqual(max(multi_res["samples"]), 302.0, f"连续滚轮不应产生过冲: {multi_res}")

            # 3. 中途反向滚轮（先 +240px，45ms 后反向 -120px）：立即反转方向且绝不过冲到原方向目标
            rev_res = pc_page.evaluate("""() => new Promise(resolve => {
                const v = document.getElementById('viewer-container');
                const startTop = v.scrollTop;
                let topAtReverse = 0;
                let maxAfterReverse = -Infinity;
                let reversed = false;
                window.ExtendedCursor._testWheel(0, 240);
                setTimeout(() => {
                    topAtReverse = v.scrollTop;
                    reversed = true;
                    window.ExtendedCursor._testWheel(0, -120);
                }, 45);
                const t0 = performance.now();
                const tick = () => {
                    if (reversed) maxAfterReverse = Math.max(maxAfterReverse, v.scrollTop);
                    if (performance.now() - t0 < 450) requestAnimationFrame(tick);
                    else resolve({ startTop, topAtReverse, maxAfterReverse, finalTop: v.scrollTop });
                };
                requestAnimationFrame(tick);
            })""")
            self.assertLessEqual(rev_res["maxAfterReverse"], rev_res["topAtReverse"] + 3.0,
                                 f"反向滚轮后应立即切断原方向余量，不得继续向下过冲: {rev_res}")
            self.assertAlmostEqual(rev_res["finalTop"], max(0.0, rev_res["topAtReverse"] - 120.0), delta=4.0,
                                   msg=f"反向滚轮应从反转瞬间位置精准回滚 120px: {rev_res}")

            # 4. 平滑滚动中途遭遇外部直接跳滚（如目录跳转/抓手/缩放）：立即让出控制权，绝不拉回旧目标
            ext_override = pc_page.evaluate("""() => new Promise(resolve => {
                const v = document.getElementById('viewer-container');
                v.scrollTop = 100;
                window.ExtendedCursor._testWheel(0, 300);
                setTimeout(() => {
                    v.scrollTop = 620;
                }, 35);
                setTimeout(() => {
                    resolve({ finalTop: v.scrollTop });
                }, 360);
            })""")
            self.assertAlmostEqual(ext_override["finalTop"], 620.0, delta=2.0,
                                   msg=f"外部改写 scrollTop 后平滑滚动必须立刻让权，不得拉回旧目标: {ext_override}")

            # 5. 普通 PDF 上下滚轮期间绝不能触发重型 sidecar 实时截图编码
            capture_count = pc_page.evaluate("""() => {
                if (window.__origSidecarCapture) {
                    window.SidecarHandwriting.captureSnapshot = window.__origSidecarCapture;
                }
                return window.__captureCount;
            }""")
            self.assertEqual(capture_count, 0,
                             f"跨屏模式下普通滚轮上下翻看同页 PDF 不得触发重型草稿全页截图: count={capture_count}")

            # 6. 滚轮中途按 Ctrl+滚轮缩放：立即中止滚动平滑并正常缩放（与普通模式一致）
            zoom_res = pc_page.evaluate("""() => new Promise(resolve => {
                const v = document.getElementById('viewer-container');
                v.scrollTop = 100;
                const scaleBefore = state.scale;
                window.ExtendedCursor._testWheel(0, 200);
                setTimeout(() => {
                    window.ExtendedCursor._testWheel(0, -100, { ctrlKey: true });
                }, 25);
                setTimeout(() => {
                    resolve({ scaleBefore, scaleAfter: state.scale });
                }, 260);
            })""")
            self.assertGreater(zoom_res["scaleAfter"], zoom_res["scaleBefore"],
                               f"跨屏模式下 Ctrl+滚轮应正常放大页面: {zoom_res}")

            # 7. 嵌套滚动容器 overscroll-behavior: contain 隔离验证：滚到顶后不得穿透滚动底层 PDF
            contain_res = pc_page.evaluate("""() => new Promise(resolve => {
                const v = document.getElementById('viewer-container');
                v.scrollTop = 260;
                const box = document.createElement('div');
                box.id = '__test_contain_box';
                box.style.cssText = 'position:fixed;left:420px;top:240px;width:200px;height:140px;overflow-y:auto;overscroll-behavior-y:contain;z-index:99999;background:#fff;';
                box.innerHTML = '<div style="height:600px"></div>';
                document.body.appendChild(box);
                box.scrollTop = 0;
                window.ExtendedCursor._testMoveTo(500, 300);
                window.ExtendedCursor._testWheel(0, -120);
                setTimeout(() => {
                    const viewerAfter = v.scrollTop;
                    box.remove();
                    resolve({ viewerAfter });
                }, 240);
            })""")
            self.assertAlmostEqual(contain_res["viewerAfter"], 260.0, delta=1.5,
                                   msg=f"overscroll-behavior: contain 容器到顶后不应穿透滚动底层 PDF: {contain_res}")

            # 8. 副屏处于思维导图场景时，在 PDF 正文区滚轮翻页同样不得触发冗余导图全量截帧推流
            pc_page.evaluate("""() => {
                window.MindMap.toggle(true);
                window.MindMap.setAttachedMode(true, { skipScroll: true });
                window.ExtendedScreen.setViewPref('mindmap');
            }""")
            mob_page.wait_for_function("() => window.__airtex.scene === 'mindmap' && window.__airtex.mirrorLoaded", timeout=8000)
            pc_page.wait_for_timeout(200)
            mm_rev_before = mob_page.evaluate("() => window.__airtex.mirrorRev")
            pc_page.evaluate("""() => {
                const r = document.getElementById('page-wrapper-1').getBoundingClientRect();
                window.ExtendedCursor._testMoveTo(r.left + r.width / 2, r.top + 220);
                window.ExtendedCursor._testWheel(0, 120);
                window.ExtendedCursor._testWheel(0, 120);
            }""")
            pc_page.wait_for_timeout(380)
            mm_rev_after = mob_page.evaluate("() => window.__airtex.mirrorRev")
            self.assertEqual(mm_rev_after, mm_rev_before,
                             f"副屏在思维导图时滚轮翻看 PDF 不得触发冗余导图截帧: {mm_rev_before} -> {mm_rev_after}")

            pc_page.evaluate("() => window.ExtendedCursor.exit()")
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
