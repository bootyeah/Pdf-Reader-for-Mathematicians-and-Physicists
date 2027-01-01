"""端到端自动化验证：贴附式思维导图（左侧贴附 + 抓手交接）与副屏跨屏鼠标（PC + 移动副屏实时联动）。"""
import base64
import json
import os
import socket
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
from app.services import formula_service


EDGE_CANDIDATES = [
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
]


def find_edge():
    for p in EDGE_CANDIDATES:
        if os.path.isfile(p):
            return p
    return None


def make_minimal_pdf(num_pages=3):
    """生成纯 ASCII 最小合法多页 PDF（无需外部库），每页含可选中文字。"""
    objs = []
    # 1: Catalog, 2: Pages, 3: Font
    page_ids = []
    next_id = 4
    for i in range(num_pages):
        pid = next_id
        cid = next_id + 1
        next_id += 2
        page_ids.append((pid, cid))
    kids = " ".join(f"{pid} 0 R" for pid, _ in page_ids)
    objs.append((1, b"<< /Type /Catalog /Pages 2 0 R >>"))
    objs.append((2, f"<< /Type /Pages /Kids [{kids}] /Count {num_pages} >>".encode()))
    objs.append((3, b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"))
    for idx, (pid, cid) in enumerate(page_ids, 1):
        stream = (
            f"BT /F1 20 Tf 72 740 Td (Page {idx} Extended Screen Reader Test) Tj "
            f"0 -36 Td (Theorem {idx}: Continuous cross-screen pointer sync) Tj ET"
        ).encode()
        objs.append((
            pid,
            f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] "
            f"/Resources << /Font << /F1 3 0 R >> >> /Contents {cid} 0 R >>".encode()
        ))
        objs.append((cid, f"<< /Length {len(stream)} >>\nstream\n".encode() + stream + b"\nendstream"))

    out = bytearray(b"%PDF-1.4\n")
    offsets = {}
    for oid, body in objs:
        offsets[oid] = len(out)
        out.extend(f"{oid} 0 obj\n".encode() + body + b"\nendobj\n")
    xref_pos = len(out)
    total = len(objs) + 1
    out.extend(f"xref\n0 {total}\n0000000000 65535 f \n".encode())
    for oid in range(1, total):
        out.extend(f"{offsets[oid]:010d} 00000 n \n".encode())
    out.extend(f"trailer\n<< /Size {total} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode())
    return bytes(out)


class TestReaderServer:
    """轻量真实本地阅读器 HTTP 服务：提供 static/ 与真实 /api/formula/phone 桥接。"""

    def __init__(self):
        static_dir = str(ROOT / "static")

        class Handler(SimpleHTTPRequestHandler):
            def __init__(self, *args, **kwargs):
                super().__init__(*args, directory=static_dir, **kwargs)

            def log_message(self, fmt, *args):
                pass

            def _json_response(self, code, payload):
                raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(raw)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                try:
                    self.wfile.write(raw)
                except (ConnectionAbortedError, ConnectionResetError, BrokenPipeError):
                    pass

            def do_GET(self):
                if self.path.startswith("/api/"):
                    return self._json_response(200, {"ok": True, "configured": False, "enabled": False, "models": [], "files": []})
                return super().do_GET()

            def do_POST(self):
                if self.path.startswith("/api/formula/"):
                    return formula_service.handle(self, deepseek=None)
                length = int(self.headers.get("Content-Length") or 0)
                if length > 0:
                    self.rfile.read(length)
                return self._json_response(200, {"ok": True})

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    @property
    def url(self):
        return f"http://127.0.0.1:{self.port}/index.html"

    def stop(self):
        formula_service.close_all()
        self.httpd.shutdown()
        self.httpd.server_close()


class ExtendedScreenAndAttachedMindmapTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.edge_path = find_edge()
        if not cls.edge_path:
            raise unittest.SkipTest("未找到 Microsoft Edge")
        # 隔离公式配置，确保不读取用户真实 Key 且允许 AirTeX 启动本地测试会话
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
        cls.pdf_bytes = make_minimal_pdf(3)
        cls.pdf_b64 = base64.b64encode(cls.pdf_bytes).decode("ascii")
        cls.out_dir = ROOT / "tests" / "results" / "extended-screen"
        cls.out_dir.mkdir(parents=True, exist_ok=True)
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

    def _open_reader_with_pdf(self, viewport=(1280, 820)):
        ctx = self.browser.new_context(viewport={"width": viewport[0], "height": viewport[1]})
        page = ctx.new_page()
        errors = []
        page.on("pageerror", lambda err: errors.append(str(err)))
        page.goto(self.server.url, wait_until="domcontentloaded")
        try:
            page.wait_for_function("() => typeof loadPDFFromFile === 'function' && !!window.MindMap && !!window.ExtendedCursor", timeout=10000)
        except Exception as exc:
            raise AssertionError(f"页面启动失败: errors={errors}") from exc
        page.evaluate("""async (b64) => {
            localStorage.removeItem('reader_mindmap_attached');
            localStorage.removeItem('reader_mindmap_attached_width');
            const bin = atob(b64);
            const arr = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
            const file = new File([arr], 'extended-test.pdf', { type: 'application/pdf' });
            await loadPDFFromFile(file);
        }""", self.pdf_b64)
        page.wait_for_selector("#page-wrapper-1", timeout=10000)
        page.wait_for_function("() => state.pageDimensions && state.pageDimensions.length === 3")
        return ctx, page, errors

    def test_01_attached_mindmap_layout_sticky_resizer_and_hand_drag_handoff(self):
        ctx, page, errors = self._open_reader_with_pdf((1280, 820))
        try:
            # 1. 打开导图：默认独立侧栏模式
            page.click("#mindmap-btn")
            page.wait_for_selector("#mindmap-panel:not(.hidden)")
            self.assertFalse(page.evaluate("() => document.body.classList.contains('mindmap-attached')"))
            self.assertTrue(page.is_visible("#mindmap-attach-btn"))

            # 2. 点击上方「贴附到 PDF 左侧」按钮
            page.click("#mindmap-attach-btn")
            page.wait_for_function("() => document.body.classList.contains('mindmap-attached')")
            page.wait_for_timeout(160)

            geom = page.evaluate("""() => {
                const panel = document.getElementById('mindmap-panel');
                const rail = document.getElementById('mindmap-attached-rail');
                const p1 = document.getElementById('page-wrapper-1');
                const viewer = document.getElementById('viewer-container');
                const mr = panel.getBoundingClientRect();
                const pr = p1.getBoundingClientRect();
                const vr = viewer.getBoundingClientRect();
                return {
                    inRail: panel.parentElement === rail,
                    railInViewer: rail.parentElement === viewer,
                    mmRight: mr.right,
                    pdfLeft: pr.left,
                    mmWidth: mr.width,
                    mmTop: mr.top,
                    vrTop: vr.top,
                    viewerScrollWidth: viewer.scrollWidth,
                    viewerClientWidth: viewer.clientWidth
                };
            }""")
            self.assertTrue(geom["inRail"])
            self.assertTrue(geom["railInViewer"])
            self.assertLessEqual(abs(geom["mmRight"] - geom["pdfLeft"]), 2.5,
                                 f"贴附导图右边缘应紧贴 PDF 左边缘: {geom}")
            self.assertGreater(geom["viewerScrollWidth"], geom["viewerClientWidth"])

            # 截图留档：贴附态思维导图（亮色与护眼）
            page.evaluate("() => { document.getElementById('viewer-container').scrollLeft = 0; }")
            page.wait_for_timeout(120)
            page.screenshot(path=str(self.out_dir / "attached-mindmap-light.png"))

            # 3. 纵向滚到第 2 页后，贴附导图仍随视口垂直粘滞保持可见
            page.evaluate("""() => {
                const v = document.getElementById('viewer-container');
                v.scrollTop = 950;
            }""")
            page.wait_for_timeout(120)
            sticky_geom = page.evaluate("""() => {
                const mr = document.getElementById('mindmap-panel').getBoundingClientRect();
                const vr = document.getElementById('viewer-container').getBoundingClientRect();
                return { mmTop: mr.top, mmBottom: mr.bottom, vrTop: vr.top, vrBottom: vr.bottom };
            }""")
            self.assertGreaterEqual(sticky_geom["mmTop"], sticky_geom["vrTop"] - 2)
            self.assertLessEqual(sticky_geom["mmTop"], sticky_geom["vrTop"] + 30)

            # 4. 抓手拖动兼容：在导图区开始抓手拖动，鼠标移到 PDF 页面立即交接为 PDF 页面拖动
            page.evaluate("""() => {
                const v = document.getElementById('viewer-container');
                v.scrollLeft = 220;
                v.scrollTop = 180;
            }""")
            page.wait_for_timeout(80)
            page.click("#hand-tool-btn")
            self.assertTrue(page.evaluate("() => state.isHandToolActive === true"))

            pts = page.evaluate("""() => {
                const mr = document.getElementById('mindmap-viewport').getBoundingClientRect();
                const pr = document.getElementById('page-wrapper-1').getBoundingClientRect();
                return {
                    mmX: Math.max(40, mr.right - 90),
                    mmY: mr.top + 180,
                    pdfX: pr.left + 120,
                    pdfY: pr.top + 180,
                    initScrollLeft: document.getElementById('viewer-container').scrollLeft,
                    initScrollTop: document.getElementById('viewer-container').scrollTop,
                    initTransform: document.getElementById('mindmap-canvas').style.transform
                };
            }""")
            page.mouse.move(pts["mmX"], pts["mmY"])
            page.mouse.down(button="left")
            # 先在导图内部拖动 40px -> 应平移导图本身，而非拖动 PDF
            page.mouse.move(pts["mmX"] - 40, pts["mmY"] + 25, steps=4)
            mid_state = page.evaluate("""() => ({
                mmTransform: document.getElementById('mindmap-canvas').style.transform,
                pdfDragging: Boolean(state.handDrag?.isDragging),
                scrollLeft: document.getElementById('viewer-container').scrollLeft
            })""")
            self.assertNotEqual(mid_state["mmTransform"], pts["initTransform"], "在导图内抓手拖动应先平移导图画布")
            self.assertFalse(mid_state["pdfDragging"], "未移入 PDF 前不应触发 PDF 拖动")

            # 不松开鼠标，直接滑入 PDF 页面交接给 PDF 抓手，再向左上方拖动 -> 应同步滚动 viewer.scrollLeft / scrollTop
            page.mouse.move(pts["pdfX"], pts["pdfY"], steps=5)
            at_handoff = page.evaluate("""() => ({
                pdfDragging: Boolean(state.handDrag?.isDragging),
                scrollLeft: document.getElementById('viewer-container').scrollLeft,
                scrollTop: document.getElementById('viewer-container').scrollTop
            })""")
            self.assertTrue(at_handoff["pdfDragging"], "鼠标移入 PDF 页面后应立即交接给 PDF 抓手拖动")

            page.mouse.move(pts["pdfX"] - 85, pts["pdfY"] - 65, steps=6)
            after_handoff = page.evaluate("""() => ({
                pdfDragging: Boolean(state.handDrag?.isDragging),
                scrollLeft: document.getElementById('viewer-container').scrollLeft,
                scrollTop: document.getElementById('viewer-container').scrollTop
            })""")
            page.mouse.up(button="left")

            self.assertTrue(after_handoff["pdfDragging"], "交接后应保持 PDF 抓手拖动状态")
            self.assertGreater(after_handoff["scrollLeft"], at_handoff["scrollLeft"] + 50,
                               f"交接给 PDF 后左拖应增大 viewer.scrollLeft: {after_handoff} vs {at_handoff}")
            self.assertGreater(after_handoff["scrollTop"], at_handoff["scrollTop"] + 35,
                               f"交接给 PDF 后上拖应增大 viewer.scrollTop: {after_handoff} vs {at_handoff}")
            self.assertFalse(page.evaluate("() => Boolean(state.handDrag?.isDragging)"))

            # 4b. 空格键抓手兼容（非抓手工具模式下按住 Space 从导图拖入 PDF）
            page.click("#hand-tool-btn")  # 关闭抓手工具，改为测试空格抓手
            self.assertFalse(page.evaluate("() => state.isHandToolActive === true"))
            page.evaluate("""() => {
                const v = document.getElementById('viewer-container');
                v.scrollLeft = 220;
                v.scrollTop = 180;
            }""")
            pts2 = page.evaluate("""() => {
                const mr = document.getElementById('mindmap-viewport').getBoundingClientRect();
                const pr = document.getElementById('page-wrapper-1').getBoundingClientRect();
                return {
                    mmX: Math.max(40, mr.right - 85),
                    mmY: mr.top + 200,
                    pdfX: pr.left + 110,
                    pdfY: pr.top + 200
                };
            }""")
            page.mouse.move(pts2["mmX"], pts2["mmY"])
            page.keyboard.down("Space")
            page.mouse.down(button="left")
            page.mouse.move(pts2["mmX"] - 25, pts2["mmY"] + 15, steps=3)
            page.mouse.move(pts2["pdfX"], pts2["pdfY"], steps=4)
            space_at_handoff = page.evaluate("""() => ({
                pdfDragging: Boolean(state.handDrag?.isDragging),
                scrollLeft: document.getElementById('viewer-container').scrollLeft
            })""")
            self.assertTrue(space_at_handoff["pdfDragging"], "空格键抓手从导图移入 PDF 时也应立即交接")
            page.mouse.move(pts2["pdfX"] - 70, pts2["pdfY"] - 30, steps=5)
            space_after = page.evaluate("() => document.getElementById('viewer-container').scrollLeft")
            page.mouse.up(button="left")
            page.keyboard.up("Space")
            self.assertGreater(space_after, space_at_handoff["scrollLeft"] + 40)

            # 4c. 贴附模式下拖拽右边缘 resizer 调宽，PDF 应始终无缝贴合
            res_pts = page.evaluate("""() => {
                document.getElementById('viewer-container').scrollLeft = 0;
                const r = document.getElementById('mindmap-resizer').getBoundingClientRect();
                return { x: (r.left + r.right) / 2, y: (r.top + r.bottom) / 2, w: document.getElementById('mindmap-panel').getBoundingClientRect().width };
            }""")
            page.mouse.move(res_pts["x"], res_pts["y"])
            page.mouse.down(button="left")
            page.mouse.move(res_pts["x"] + 90, res_pts["y"], steps=5)
            page.mouse.up(button="left")
            page.wait_for_timeout(100)
            after_resize = page.evaluate("""() => {
                const mr = document.getElementById('mindmap-panel').getBoundingClientRect();
                const pr = document.getElementById('page-wrapper-1').getBoundingClientRect();
                return { mmWidth: mr.width, mmRight: mr.right, pdfLeft: pr.left };
            }""")
            self.assertGreater(after_resize["mmWidth"], res_pts["w"] + 50, f"拖拽 resizer 应拓宽贴附导图: {after_resize}")
            self.assertLessEqual(abs(after_resize["mmRight"] - after_resize["pdfLeft"]), 2.5,
                                 f"调宽后贴附导图仍应紧贴 PDF 左边缘: {after_resize}")

            # 4d. 护眼模式视觉截图留档
            page.click("#eye-protection-btn")
            page.wait_for_timeout(120)
            page.screenshot(path=str(self.out_dir / "attached-mindmap-eye.png"))
            page.click("#eye-protection-btn")

            # 5. 切回独立侧栏模式
            page.click("#mindmap-attach-btn")
            page.wait_for_function("() => !document.body.classList.contains('mindmap-attached')")
            self.assertTrue(page.evaluate("() => document.getElementById('mindmap-panel').parentElement.id !== 'mindmap-attached-rail'"))
            self.assertEqual(errors, [], f"页面出现未捕获错误: {errors}")
        finally:
            ctx.close()

    def test_02_dual_screen_pc_and_mobile_cursor_and_offscreen_interactions(self):
        pc_ctx, pc_page, pc_errors = self._open_reader_with_pdf((1280, 800))
        mob_ctx = self.browser.new_context(viewport={"width": 820, "height": 1100}, has_touch=True, is_mobile=False)
        mob_page = mob_ctx.new_page()
        mob_errors = []
        mob_page.on("pageerror", lambda err: mob_errors.append(str(err)))
        try:
            # 未连接移动设备时，跨屏鼠标入口必须隐藏且左右分屏融合按钮保持紧凑宽度
            disconn_geom = pc_page.evaluate("""() => {
                const wrap = document.getElementById('extended-cursor-wrapper');
                const ctrl = document.getElementById('split-wings-control');
                return {
                    hidden: wrap.hidden,
                    inCtrl: wrap.parentElement === ctrl,
                    ctrlW: ctrl.getBoundingClientRect().width
                };
            }""")
            self.assertTrue(disconn_geom["hidden"])
            self.assertTrue(disconn_geom["inCtrl"])
            self.assertLessEqual(disconn_geom["ctrlW"], 38.0, f"未连接移动设备时分屏按钮应保持紧凑: {disconn_geom}")

            # 1. 展开右侧无界草稿本并激活真实手机会话
            pc_page.evaluate("() => toggleSidecar(true, true)")
            pc_page.wait_for_function("() => document.body.classList.contains('show-sidecars')")
            pc_page.evaluate("() => window.SidecarHandwriting.activate(1)")
            pc_page.wait_for_function("() => Boolean(document.getElementById('sidecar-hw-url')?.getAttribute('href'))", timeout=10000)
            mobile_url = pc_page.evaluate("() => document.getElementById('sidecar-hw-url').getAttribute('href')")
            self.assertTrue(mobile_url and "http://" in mobile_url)

            # 2. 在第二个真实浏览器上下文打开移动副屏页（通过真实 WebSocket 连接！）
            mob_page.goto(mobile_url, wait_until="domcontentloaded")
            mob_page.wait_for_function("() => window.__airtex && window.__airtex.connected && window.__airtex.scene === 'sidecar'", timeout=10000)
            pc_page.wait_for_function("() => window.ExtendedCursor.getState().phoneOnline === true", timeout=10000)

            # 移动设备连接后，顶栏跨屏入口融合在左右两半（思维导图 / 无界草稿本）正中间，且悬停下拉卡片横向正常展开
            self.assertTrue(pc_page.evaluate("() => document.getElementById('extended-cursor-wrapper').hidden === false"))
            # 无界草稿本折叠胶囊已精简：移除多余跨屏鼠标按钮与页码显示，竖向向下展开且收起判定外扩一圈
            self.assertIsNone(pc_page.query_selector("#sidecar-hw-extend"), "无界草稿本胶囊内不应再保留重复的跨屏鼠标按钮")
            self.assertEqual(
                pc_page.evaluate("() => document.querySelector('#sidecar-hw-pair .sidecar-hw-pair-text')?.textContent?.trim()"),
                "已连",
                "胶囊状态文案不应再显示页数（如 · P1）"
            )
            pc_page.mouse.move(10, 10)
            pc_page.wait_for_timeout(420)
            collapsed_dock = pc_page.evaluate("""() => {
                const bar = document.querySelector('#sidecar-hw-dock .sidecar-hw-bar');
                const pair = document.getElementById('sidecar-hw-pair');
                const pdf = document.getElementById('sidecar-hw-pdf');
                const br = bar.getBoundingClientRect();
                const pr = pair.getBoundingClientRect();
                return {
                    barW: br.width, barH: br.height,
                    pairLeft: pr.left, pairTop: pr.top, pairRight: pr.right, pairBottom: pr.bottom,
                    pdfVis: getComputedStyle(pdf).visibility,
                    expanded: document.getElementById('sidecar-hw-dock').classList.contains('is-expanded')
                };
            }""")
            self.assertLessEqual(collapsed_dock["barW"], 28.0, f"收起态胶囊应紧凑为手机小圆点: {collapsed_dock}")
            self.assertEqual(collapsed_dock["pdfVis"], "hidden")
            self.assertFalse(collapsed_dock["expanded"])
            pc_page.screenshot(
                path=str(self.out_dir / "sidecar-dock-vertical-collapsed.png"),
                clip={
                    "x": max(0, collapsed_dock["pairLeft"] - 20),
                    "y": max(0, collapsed_dock["pairTop"] - 16),
                    "width": 220,
                    "height": 250
                }
            )
            # 展开判定不变：仅在收起胶囊外 18px 处移动不会触发展开
            pc_page.mouse.move(collapsed_dock["pairRight"] + 18, collapsed_dock["pairTop"] + 12)
            pc_page.wait_for_timeout(160)
            self.assertFalse(pc_page.evaluate("() => document.getElementById('sidecar-hw-dock').classList.contains('is-expanded')"),
                             "未悬停在收起胶囊上时不应提前展开")

            # 正常悬停胶囊后竖向向下展开
            pc_page.hover("#sidecar-hw-pair")
            pc_page.wait_for_timeout(240)
            expanded_dock = pc_page.evaluate("""() => {
                const dock = document.getElementById('sidecar-hw-dock');
                const pair = document.getElementById('sidecar-hw-pair').getBoundingClientRect();
                const actions = document.querySelector('#sidecar-hw-dock .sidecar-hw-actions').getBoundingClientRect();
                const pdf = document.getElementById('sidecar-hw-pdf').getBoundingClientRect();
                const follow = document.getElementById('sidecar-hw-follow').getBoundingClientRect();
                const clear = document.getElementById('sidecar-hw-clear').getBoundingClientRect();
                const recog = document.getElementById('sidecar-hw-recognize').getBoundingClientRect();
                const exit = document.getElementById('sidecar-hw-exit').getBoundingClientRect();
                return {
                    expanded: dock.classList.contains('is-expanded'),
                    pdfVis: getComputedStyle(document.getElementById('sidecar-hw-pdf')).visibility,
                    pair, actions, pdf, follow, clear, recog, exit
                };
            }""")
            self.assertTrue(expanded_dock["expanded"])
            self.assertEqual(expanded_dock["pdfVis"], "visible")
            self.assertGreater(expanded_dock["actions"]["height"], expanded_dock["actions"]["width"] * 3.0,
                               f"操作按钮区应竖向展开: {expanded_dock['actions']}")
            self.assertGreaterEqual(expanded_dock["actions"]["top"], expanded_dock["pair"]["bottom"] - 1.0,
                                    f"竖向按钮区应位于顶部状态胶囊下方: {expanded_dock}")
            self.assertLessEqual(abs(expanded_dock["actions"]["left"] - expanded_dock["pair"]["left"]), 2.0,
                                 f"竖向按钮区左缘应与状态胶囊对齐: {expanded_dock}")
            self.assertTrue(
                expanded_dock["pdf"]["top"] < expanded_dock["follow"]["top"] < expanded_dock["clear"]["top"]
                < expanded_dock["recog"]["top"] < expanded_dock["exit"]["top"],
                f"各操作按钮应自上而下依次排列: {expanded_dock}"
            )
            pc_page.screenshot(
                path=str(self.out_dir / "sidecar-dock-vertical-expanded.png"),
                clip={
                    "x": max(0, expanded_dock["pair"]["left"] - 20),
                    "y": max(0, expanded_dock["pair"]["top"] - 16),
                    "width": 220,
                    "height": 260
                }
            )

            # 收起判定放宽一圈：鼠标移出竖向按钮右侧 20px（仍在 +30px 缓冲环内）保持展开不误收
            pc_page.mouse.move(expanded_dock["actions"]["right"] + 20, expanded_dock["follow"]["top"] + 12)
            pc_page.wait_for_timeout(340)
            self.assertTrue(
                pc_page.evaluate("() => document.getElementById('sidecar-hw-dock').classList.contains('is-expanded') && getComputedStyle(document.getElementById('sidecar-hw-pdf')).visibility === 'visible'"),
                "鼠标落在展开区域外扩缓冲环内时不应立即收起"
            )
            # 移出缓冲环后平稳自动收起
            pc_page.mouse.move(10, 10)
            pc_page.wait_for_timeout(420)
            self.assertTrue(
                pc_page.evaluate("() => !document.getElementById('sidecar-hw-dock').classList.contains('is-expanded') && getComputedStyle(document.getElementById('sidecar-hw-pdf')).visibility === 'hidden'"),
                "鼠标离开外扩缓冲环后应正常收起"
            )

            pc_page.hover("#extended-cursor-btn")
            pc_page.wait_for_timeout(220)
            fused_geom = pc_page.evaluate("""() => {
                const mm = document.getElementById('mindmap-btn').getBoundingClientRect();
                const ext = document.getElementById('extended-cursor-btn').getBoundingClientRect();
                const sc = document.getElementById('sidecar-btn').getBoundingClientRect();
                const card = document.querySelector('#extended-cursor-dropdown .extended-cursor-card').getBoundingClientRect();
                return {
                    mmRight: mm.right, extLeft: ext.left, extRight: ext.right, scLeft: sc.left,
                    cardW: card.width, cardH: card.height,
                    btnCount: document.querySelectorAll('#extended-cursor-dropdown .extended-view-btn').length
                };
            }""")
            self.assertLessEqual(abs(fused_geom["mmRight"] - fused_geom["extLeft"]), 2.0,
                                 f"跨屏入口应紧接在左半(导图)右侧: {fused_geom}")
            self.assertLessEqual(abs(fused_geom["extRight"] - fused_geom["scLeft"]), 2.0,
                                 f"跨屏入口应紧接在右半(草稿)左侧: {fused_geom}")
            self.assertGreaterEqual(fused_geom["cardW"], 200.0, f"悬停下拉卡片不应被挤压变形: {fused_geom}")
            self.assertLessEqual(fused_geom["cardH"], 92.0, f"悬停下拉卡片高度应紧凑横向排版: {fused_geom}")
            self.assertEqual(fused_geom["btnCount"], 4, "应精简为 自动/导图/草稿/白板 4 项（移除独立 PDF 模式）")
            self.assertIsNone(pc_page.query_selector("#extended-cursor-dropdown [data-ext-view='pdf']"))
            pc_page.screenshot(path=str(self.out_dir / "toolbar-fused-dropdown.png"),
                               clip={"x": 140, "y": 0, "width": 440, "height": 180})
            pc_page.mouse.move(10, 10)

            # 3. 调整 PC 滚动位置，让 PDF 正文占满屏幕，右侧无界草稿本主体落在 PC 屏幕右侧之外
            pc_page.evaluate("""() => {
                updateZoom(1.4);
            }""")
            pc_page.wait_for_timeout(180)
            layout = pc_page.evaluate("""() => {
                const v = document.getElementById('viewer-container');
                v.scrollLeft = 0;
                const wr = document.getElementById('page-wrapper-1').getBoundingClientRect();
                return { vw: window.innerWidth, pdfLeft: wr.left, pdfRight: wr.right, pdfW: wr.width, pdfTop: wr.top, pdfH: wr.height };
            }""")
            off_sidecar_x = layout["vw"] + 180
            off_sidecar_y = layout["pdfTop"] + 220
            self.assertLess(off_sidecar_x, layout["pdfRight"] + layout["pdfW"], "测试目标点应落在屏幕外右侧草稿纸范围内")

            # 4. 开启跨屏鼠标，把光标丝滑移出电脑右边缘进入屏幕外无界草稿本
            pc_page.evaluate("() => window.ExtendedCursor._testEnter(600, 300)")
            pc_page.evaluate("([x, y]) => window.ExtendedCursor._testMoveTo(x, y)", [off_sidecar_x, off_sidecar_y])
            pc_state = pc_page.evaluate("() => window.ExtendedCursor.getState()")
            self.assertTrue(pc_state["active"])
            self.assertTrue(pc_state["offscreen"])
            self.assertGreater(pc_state["vx"], layout["vw"])

            # 移动副屏必须通过真实 WebSocket 实时收到光标并显示在精确世界坐标！
            mob_page.wait_for_function(
                "() => window.__airtex.pcCursor.visible && !window.__airtex.pcCursor.elHidden && window.__airtex.pcCursor.target === 'sidecar'",
                timeout=5000
            )
            mob_cursor = mob_page.evaluate("() => window.__airtex.pcCursor")
            expected_wx = ((off_sidecar_x - layout["pdfLeft"]) / layout["pdfW"] - 1.0) * 1000.0
            self.assertAlmostEqual(mob_cursor["x"], expected_wx, delta=3.0,
                                   msg=f"移动端光标 X 坐标应精确对齐屏幕外草稿纸世界坐标: {mob_cursor} vs {expected_wx}")

            # 5. 在屏幕外无界草稿本上直接点击创建文本块（与拖动屏幕过去操作 100% 一致！）
            pc_page.evaluate("""([x, y]) => {
                state.currentTool = 'text';
                window.ExtendedCursor._testMoveTo(x, y);
                window.ExtendedCursor._testDown(0);
                window.ExtendedCursor._testUp(0);
            }""", [off_sidecar_x, off_sidecar_y])
            created_text = pc_page.evaluate("() => (state.annotations[1] || []).find(a => a.type === 'text')")
            self.assertIsNotNone(created_text, "在屏幕外草稿纸点击应直接创建文本块")
            self.assertGreater(created_text["x"], 1.0, f"文本块应精确落在右侧草稿区 (x>1): {created_text}")

            # 6. 跨屏绘制箭头：起点在电脑屏 PDF 内，终点拖出屏幕右边缘落在移动副屏草稿本上，并实时在副屏显示 60fps 矢量箭头预览！
            pc_page.evaluate("""([sx, sy, ex, ey]) => {
                state.currentTool = 'arrow';
                window.ExtendedCursor._testMoveTo(sx, sy);
                window.ExtendedCursor._testDown(0);
                window.ExtendedCursor._testMoveTo(ex, ey);
            }""", [layout["pdfLeft"] + 240, layout["pdfTop"] + 200, off_sidecar_x, off_sidecar_y + 40])
            mob_page.wait_for_function(
                "() => window.__airtex.pcCursor.drag && window.__airtex.pcCursor.drag.kind === 'arrow' && window.__airtex.pcCursor.dragOverlayVisible",
                timeout=5000
            )
            mob_page.screenshot(path=str(self.out_dir / "mobile-drag-arrow-preview.png"))
            pc_page.evaluate("() => window.ExtendedCursor._testUp(0)")
            arrow = pc_page.evaluate("() => (state.annotations[1] || []).find(a => a.type === 'arrow')")
            self.assertIsNotNone(arrow, "应能从电脑屏幕 PDF 跨屏幕边缘拉箭头至移动副屏草稿本")
            self.assertLess(arrow["start"]["x"], 1.0)
            self.assertGreater(arrow["end"]["x"], 1.0)
            pc_page.evaluate("() => { state.currentTool = 'cursor'; }")

            mob_page.screenshot(path=str(self.out_dir / "mobile-sidecar-cursor.png"))

            # 7. 跨屏鼠标模式下的顶部工具栏悬停反馈 + 空格抓手零卡顿快路径验证
            hl_pos = pc_page.evaluate("""() => {
                const btn = document.querySelector('#tool-group .tool-btn[data-tool="highlight"]');
                const r = btn.getBoundingClientRect();
                return { x: (r.left + r.right) / 2, y: (r.top + r.bottom) / 2 };
            }""")
            pc_page.evaluate("([x, y]) => window.ExtendedCursor._testMoveTo(x, y)", [hl_pos["x"], hl_pos["y"]])
            pc_page.wait_for_timeout(480)
            hover_check = pc_page.evaluate("""() => {
                const btn = document.querySelector('#tool-group .tool-btn[data-tool="highlight"]');
                const cs = getComputedStyle(btn);
                const tip = document.getElementById('extended-hover-tooltip');
                return {
                    hasClass: btn.classList.contains('ext-hover'),
                    bg: cs.backgroundColor,
                    color: cs.color,
                    tipVisible: Boolean(tip && !tip.hidden && tip.textContent.includes('高亮'))
                };
            }""")
            self.assertTrue(hover_check["hasClass"], f"跨屏鼠标悬停工具栏按钮应添加 .ext-hover: {hover_check}")
            self.assertEqual(hover_check["bg"], "rgb(255, 255, 255)", f"悬停高亮按钮应呈白色底反馈: {hover_check}")
            self.assertTrue(hover_check["tipVisible"], f"悬停工具栏按钮应呈现虚拟提示气泡: {hover_check}")
            pc_page.screenshot(path=str(self.out_dir / "toolbar-extended-hover.png"),
                               clip={"x": 450, "y": 0, "width": 560, "height": 120})

            # 7b. 跨屏鼠标模式下空格抓手拖屏 + 模拟真实 Pointer Lock 冻结坐标事件（isTrusted=true）缓慢拖动与松手防回跳！
            pc_page.evaluate("""() => {
                const v = document.getElementById('viewer-container');
                v.scrollLeft = 100;
                v.scrollTop = 100;
                window.ExtendedCursor._testMoveTo(500, 380);
            }""")
            pc_page.keyboard.down("Space")
            pc_page.evaluate("() => window.ExtendedCursor._testDown(0)")
            # 交替注入“缓慢虚拟位移”与“真实 Playwright 原生 mouse.move（位于远离拖点的 (120, 120) 模拟 Pointer Lock 冻结 clientX/clientY）”
            scroll_trace = []
            for step_i in range(1, 7):
                pc_page.evaluate("([x, y]) => window.ExtendedCursor._testMoveTo(x, y)", [500 - step_i * 15, 380 - step_i * 12])
                # 真实 isTrusted mousemove 必须在 window 捕获链首位就被闸门拦截，绝不能让 extras.js 把页面拽向 (120, 120)！
                pc_page.mouse.move(120, 120)
                pc_page.wait_for_timeout(40)
                st = pc_page.evaluate("""() => ({
                    dragging: Boolean(state.handDrag?.isDragging),
                    sl: document.getElementById('viewer-container').scrollLeft,
                    st: document.getElementById('viewer-container').scrollTop,
                    cursor: window.ExtendedCursor.getState().cursor
                })""")
                scroll_trace.append(st)
            # 模拟松手前夕再夹杂一次真实 mouse.move + 虚拟松手，验证松手后绝不回跳！
            pc_page.mouse.move(120, 120)
            final_before_up = pc_page.evaluate("() => ({ sl: document.getElementById('viewer-container').scrollLeft, st: document.getElementById('viewer-container').scrollTop })")
            pc_page.evaluate("() => window.ExtendedCursor._testUp(0)")
            pc_page.keyboard.up("Space")
            pc_page.wait_for_timeout(120)
            final_after_up = pc_page.evaluate("() => ({ sl: document.getElementById('viewer-container').scrollLeft, st: document.getElementById('viewer-container').scrollTop })")

            for i in range(1, len(scroll_trace)):
                self.assertGreaterEqual(scroll_trace[i]["sl"], scroll_trace[i - 1]["sl"],
                                        f"缓慢拖动期间 scrollLeft 必须单调递增，不得来回闪跳: {scroll_trace}")
                self.assertGreaterEqual(scroll_trace[i]["st"], scroll_trace[i - 1]["st"],
                                        f"缓慢拖动期间 scrollTop 必须单调递增，不得来回闪跳: {scroll_trace}")
            self.assertEqual(scroll_trace[-1]["cursor"], "grabbing")
            self.assertGreater(final_before_up["sl"], 170)
            self.assertGreater(final_before_up["st"], 155)
            self.assertAlmostEqual(final_after_up["sl"], final_before_up["sl"], delta=1.0,
                                   msg=f"松开鼠标后 scrollLeft 不得闪回其他位置: {final_before_up} -> {final_after_up}")
            self.assertAlmostEqual(final_after_up["st"], final_before_up["st"], delta=1.0,
                                   msg=f"松开鼠标后 scrollTop 不得闪回其他位置: {final_before_up} -> {final_after_up}")

            # 7c. 跨屏鼠标模式下：用虚拟鼠标点击折叠顶部工具栏，并验证折叠后的细条悬停变色适配
            pc_page.evaluate("""() => {
                const r = document.getElementById('toggle-toolbar-btn').getBoundingClientRect();
                window.ExtendedCursor._testMoveTo((r.left + r.right) / 2, (r.top + r.bottom) / 2);
                window.ExtendedCursor._testDown(0);
                window.ExtendedCursor._testUp(0);
            }""")
            pc_page.wait_for_function("() => document.body.classList.contains('toolbar-collapsed')")
            pc_page.wait_for_timeout(220)
            collapsed_hl = pc_page.evaluate("""() => {
                const btn = document.querySelector('#tool-group .tool-btn[data-tool="highlight"]');
                const r = btn.getBoundingClientRect();
                return { x: (r.left + r.right) / 2, y: (r.top + r.bottom) / 2 };
            }""")
            pc_page.evaluate("([x, y]) => window.ExtendedCursor._testMoveTo(x, y)", [collapsed_hl["x"], collapsed_hl["y"]])
            pc_page.wait_for_timeout(160)
            collapsed_hover = pc_page.evaluate("""() => {
                const btn = document.querySelector('#tool-group .tool-btn[data-tool="highlight"]');
                const after = getComputedStyle(btn, '::after');
                return {
                    hasClass: btn.classList.contains('ext-hover'),
                    afterBg: after.backgroundColor,
                    afterH: after.height
                };
            }""")
            self.assertTrue(collapsed_hover["hasClass"], f"折叠工具栏细条应添加 .ext-hover: {collapsed_hover}")
            self.assertEqual(collapsed_hover["afterBg"], "rgb(202, 138, 4)",
                             f"折叠工具栏高亮细条悬停应显出原黄色 #ca8a04: {collapsed_hover}")
            self.assertEqual(collapsed_hover["afterH"], "4px",
                             f"折叠工具栏细条悬停高度应加粗为 4px: {collapsed_hover}")
            pc_page.screenshot(path=str(self.out_dir / "toolbar-collapsed-extended-hover.png"),
                               clip={"x": 450, "y": 0, "width": 520, "height": 70})
            pc_page.evaluate("""() => {
                const r = document.getElementById('toggle-toolbar-btn').getBoundingClientRect();
                window.ExtendedCursor._testMoveTo((r.left + r.right) / 2, (r.top + r.bottom) / 2);
                window.ExtendedCursor._testDown(0);
                window.ExtendedCursor._testUp(0);
            }""")
            pc_page.wait_for_function("() => !document.body.classList.contains('toolbar-collapsed')")
            pc_page.wait_for_timeout(220)

            # 8. 连接手写状态打开思维导图时：PC 按钮必须如实反映当前在草稿本（不误显为导图），且切入导图后完全禁用移动端手写（含 Apple Pencil）
            pc_page.evaluate("() => { window.SidecarHandwriting.activate(1); }")
            mob_page.wait_for_function("() => window.__airtex.scene === 'sidecar'", timeout=8000)
            pc_page.evaluate("() => { window.MindMap.toggle(true); window.MindMap.setAttachedMode(true, { skipScroll: true }); }")
            pc_page.wait_for_function("() => window.MindMap.isAttached() === true")
            pc_page.wait_for_timeout(150)

            # 核验状态一致性：移动端仍在草稿本时，电脑端下拉菜单必须高亮「草稿」而非「导图」！
            sync_check = pc_page.evaluate("""() => ({
                mobShouldBeSidecar: window.ExtendedScreen.getState().serverScene,
                mmActive: document.querySelector('#extended-cursor-dropdown [data-ext-view="mindmap"]').classList.contains('is-active'),
                scActive: document.querySelector('#extended-cursor-dropdown [data-ext-view="sidecar"]').classList.contains('is-active')
            })""")
            self.assertEqual(mob_page.evaluate("() => window.__airtex.scene"), "sidecar")
            self.assertFalse(sync_check["mmActive"], f"移动端未在导图时，跨屏按钮不应高亮导图: {sync_check}")
            self.assertTrue(sync_check["scActive"], f"移动端正在草稿本时，跨屏按钮应高亮草稿: {sync_check}")

            # 移动端切换条不应包含独立 PDF 按钮，点击「导图」切换至思维导图
            self.assertIsNone(mob_page.query_selector("#mirrorSwitch button[data-view='pdf']"))
            mob_page.wait_for_selector("#mirrorSwitch button[data-view='mindmap']", timeout=8000)
            mob_page.click("#mirrorSwitch button[data-view='mindmap']")
            mob_page.wait_for_function("() => window.__airtex.scene === 'mindmap' && window.__airtex.mirrorLoaded", timeout=10000)

            # 核验思维导图页面完全禁用手写（模拟 iPad Apple Pencil pointerType='pen' 与鼠标拖拽均不得产生笔迹）
            pen_strokes_after = mob_page.evaluate("""() => {
                const c = document.getElementById('board');
                const r = c.getBoundingClientRect();
                const x0 = r.left + r.width * 0.4, y0 = r.top + r.height * 0.4;
                c.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 77, pointerType: 'pen', button: 0, buttons: 1, clientX: x0, clientY: y0 }));
                c.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, pointerId: 77, pointerType: 'pen', button: 0, buttons: 1, clientX: x0 + 60, clientY: y0 + 40 }));
                c.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, pointerId: 77, pointerType: 'pen', button: 0, buttons: 0, clientX: x0 + 60, clientY: y0 + 40 }));
                return { strokes: window.__airtex.strokes, live: window.__airtex.liveActive };
            }""")
            self.assertEqual(pen_strokes_after["strokes"], 0, f"思维导图页面禁用手写，Apple Pencil 不应留下任何笔迹: {pen_strokes_after}")
            self.assertFalse(pen_strokes_after["live"], f"思维导图页面不应产生实时笔迹流: {pen_strokes_after}")

            # 核验自动模式下：鼠标从思维导图移回 PC 屏幕 PDF 正文时，副屏牢牢保持在导图，绝不误切！
            pc_page.evaluate("""() => {
                window.ExtendedScreen.setViewPref('auto');
                window.ExtendedCursor._testMoveTo(620, 350);
            }""")
            pc_page.wait_for_timeout(300)
            self.assertEqual(mob_page.evaluate("() => window.__airtex.scene"), "mindmap",
                             "自动模式下鼠标从导图移回电脑 PDF 屏幕，副屏应保持在导图不误切")

            # 在 PC 端翻到第 2 页并等待超过草稿自动跟随延迟(220ms)，移动副屏必须牢牢保持在导图，绝不跳回草稿本！
            pc_page.evaluate("""() => {
                const v = document.getElementById('viewer-container');
                v.scrollTop = 1050;
                state.currentPhysicalPage = 2;
                window.SidecarHandwriting?.onCurrentPageChanged?.(2);
            }""")
            pc_page.wait_for_timeout(450)
            self.assertEqual(mob_page.evaluate("() => window.__airtex.scene"), "mindmap",
                             "移动端已选择显示思维导图后，PDF 翻到下一页不应跳回草稿本")
            # 回到第 1 页并收起草稿本，把贴附导图移到 PC 屏左边缘外侧
            pc_page.evaluate("""() => {
                const v = document.getElementById('viewer-container');
                v.scrollTop = 0;
                state.currentPhysicalPage = 1;
                toggleSidecar(false, true);
                const mr = document.getElementById('mindmap-panel').getBoundingClientRect();
                v.scrollLeft = Math.max(0, v.scrollLeft + mr.right - 100);
            }""")
            pc_page.wait_for_timeout(150)

            # 找到屏幕外侧（x < 0）的一个导图节点并点击选中 + 双击编辑
            card_pos = pc_page.evaluate("""() => {
                const mm = document.getElementById('mindmap-panel');
                const mr = mm.getBoundingClientRect();
                const card = mm.querySelector('.mm-card');
                const cr = card.getBoundingClientRect();
                return {
                    mmLeft: mr.left, mmRight: mr.right, mmTop: mr.top,
                    cardId: card.dataset.id,
                    cx: (cr.left + cr.right) / 2,
                    cy: (cr.top + cr.bottom) / 2
                };
            }""")
            self.assertLess(card_pos["cx"], 0, f"导图节点应位于 PC 屏幕左边缘以外: {card_pos}")

            prev_rev = mob_page.evaluate("() => window.__airtex.mirrorRev")
            prev_ripples = mob_page.evaluate("() => window.__airtex.pcCursor.rippleCount")
            # 鼠标移出左边缘到导图节点上，点击选中！
            pc_page.evaluate("""([x, y]) => {
                window.ExtendedCursor._testMoveTo(x, y);
                window.ExtendedCursor._testDown(0);
                window.ExtendedCursor._testUp(0);
            }""", [card_pos["cx"], card_pos["cy"]])

            mob_page.wait_for_function(
                f"() => window.__airtex.pcCursor.visible && !window.__airtex.pcCursor.elHidden && window.__airtex.pcCursor.target === 'mindmap' && window.__airtex.pcCursor.rippleCount > {prev_ripples}",
                timeout=5000
            )
            selected_ok = pc_page.evaluate("""(id) => {
                const c = document.querySelector(`.mm-card[data-id="${id}"]`);
                return Boolean(c && c.classList.contains('selected'));
            }""", card_pos["cardId"])
            self.assertTrue(selected_ok, "通过跨屏鼠标点击屏幕外思维导图节点应直接选中该节点")

            # 双击该屏幕外节点 -> 进入内联编辑并用电脑键盘直接输入新内容（Shift+Enter 提交）！
            scroll_before_edit = pc_page.evaluate("() => document.getElementById('viewer-container').scrollLeft")
            pc_page.evaluate("""([x, y]) => {
                window.ExtendedCursor._testDown(0);
                window.ExtendedCursor._testUp(0);
            }""", [card_pos["cx"], card_pos["cy"]])
            pc_page.wait_for_selector(".mm-inline-editor", timeout=3000)
            pc_page.keyboard.press("Control+A")
            pc_page.keyboard.type("副屏跨屏编辑成功 $E=mc^2$")
            pc_page.wait_for_timeout(120)
            # 验证副屏输入时的电脑端实时预览框稳固锚定在电脑主屏可视区内且不遮挡工具栏！
            preview_geom = pc_page.evaluate("""() => {
                const pv = document.querySelector('.latex-live-preview');
                const tb = document.getElementById('main-toolbar');
                if (!pv) return null;
                const r = pv.getBoundingClientRect();
                const tr = tb ? tb.getBoundingClientRect() : { bottom: 0 };
                return {
                    left: r.left, right: r.right, top: r.top, bottom: r.bottom,
                    vw: window.innerWidth, vh: window.innerHeight,
                    toolbarBottom: tr.bottom,
                    hasOffscreenClass: pv.classList.contains('is-offscreen-preview'),
                    hasKatex: Boolean(pv.querySelector('.katex'))
                };
            }""")
            self.assertIsNotNone(preview_geom, "在副屏编辑导图节点时电脑屏幕应显示 LaTeX 实时预览框")
            self.assertGreaterEqual(preview_geom["left"], 8.0)
            self.assertLessEqual(preview_geom["right"], preview_geom["vw"])
            self.assertGreaterEqual(preview_geom["top"], preview_geom["toolbarBottom"] - 1.0,
                                    f"主屏实时预览框不应被顶部工具栏遮挡: {preview_geom}")
            self.assertTrue(preview_geom["hasOffscreenClass"])
            pc_page.screenshot(path=str(self.out_dir / "pc-offscreen-preview.png"))

            # 确认输入期间未破坏 PC 屏幕滚动位置，且实时流推已触发
            scroll_during_edit = pc_page.evaluate("() => document.getElementById('viewer-container').scrollLeft")
            self.assertAlmostEqual(scroll_during_edit, scroll_before_edit, delta=2.0,
                                   msg="在副屏编辑导图节点时不应强行跳动 PC 屏幕视角")
            rev_before_commit = mob_page.evaluate("() => window.__airtex.mirrorRev")
            pc_page.keyboard.press("Shift+Enter")
            pc_page.wait_for_function(
                "() => document.querySelector('#mindmap-tree-root')?.textContent?.includes('副屏跨屏编辑成功')",
                timeout=5000
            )
            # 移动副屏应实时收到提交后更新的导图镜像帧（mirrorRev 递增）
            mob_page.wait_for_function(f"() => window.__airtex.mirrorRev > {rev_before_commit}", timeout=8000)

            # 8b. 在屏幕外思维导图上 Ctrl+滚轮缩放：只缩放导图，不影响 PC 侧 PDF 缩放比例
            zoom_before = pc_page.evaluate("""() => ({
                mmZoom: document.getElementById('mindmap-zoom-val')?.textContent || '',
                pdfScale: state.scale
            })""")
            rev_before_zoom = mob_page.evaluate("() => window.__airtex.mirrorRev")
            pc_page.evaluate("""([x, y]) => {
                window.ExtendedCursor._testMoveTo(x, y);
                window.ExtendedCursor._testWheel(0, -120, { ctrlKey: true });
            }""", [card_pos["cx"], card_pos["cy"]])
            pc_page.wait_for_timeout(120)
            zoom_after = pc_page.evaluate("""() => ({
                mmZoom: document.getElementById('mindmap-zoom-val')?.textContent || '',
                pdfScale: state.scale
            })""")
            self.assertNotEqual(zoom_after["mmZoom"], zoom_before["mmZoom"],
                                f"在副屏导图区 Ctrl+滚轮应缩放导图: {zoom_before} -> {zoom_after}")
            self.assertAlmostEqual(zoom_after["pdfScale"], zoom_before["pdfScale"], delta=1e-4,
                                   msg="在副屏导图区 Ctrl+滚轮不应改变 PDF 缩放比例")
            mob_page.wait_for_function(f"() => window.__airtex.mirrorRev > {rev_before_zoom}", timeout=8000)

            mob_page.screenshot(path=str(self.out_dir / "mobile-mindmap-cursor.png"))
            pc_page.screenshot(path=str(self.out_dir / "pc-extended-active.png"))

            # 8c. 全场景丝滑切换：导图 -> 移动端点「白板」-> 切回「导图」-> 电脑端手写白板 -> 电脑端公式手写识别 -> 收起自动恢复导图
            mob_page.wait_for_selector("#mirrorSwitch button[data-view='board']", timeout=5000)
            mob_page.click("#mirrorSwitch button[data-view='board']")
            mob_page.wait_for_function("() => window.__airtex.scene === 'board'", timeout=8000)
            mob_page.screenshot(path=str(self.out_dir / "mobile-board-with-switcher.png"))
            mob_page.wait_for_selector("#mirrorSwitch button[data-view='mindmap']", timeout=5000)
            mob_page.click("#mirrorSwitch button[data-view='mindmap']")
            mob_page.wait_for_function("() => window.__airtex.scene === 'mindmap' && window.__airtex.mirrorLoaded", timeout=10000)

            # 电脑端打开独立手写白板 -> 移动端自动切到白板；关闭白板后再点「导图」切回
            pc_page.evaluate("() => window.HandwritingWhiteboard.show()")
            mob_page.wait_for_function("() => window.__airtex.scene === 'board'", timeout=8000)
            pc_page.evaluate("() => window.HandwritingWhiteboard.hide()")
            mob_page.click("#mirrorSwitch button[data-view='mindmap']")
            mob_page.wait_for_function("() => window.__airtex.scene === 'mindmap'", timeout=10000)

            # 电脑端在具体文本框打开手机公式识别 -> 自动切到公式手写；收起公式面板后自动恢复导图！
            pc_page.evaluate("""() => {
                const a = (state.annotations[1] || []).find(item => item.type === 'text');
                if (a) openNoteModal(a, 1, 320, 260, true);
                window.FormulaInput.openPhone();
            }""")
            mob_page.wait_for_function("() => window.__airtex.scene === 'board' && window.__airtex.purpose === 'formula'", timeout=8000)
            pc_page.evaluate("() => window.FormulaInput.reset()")
            mob_page.wait_for_function("() => window.__airtex.scene === 'mindmap'", timeout=10000)

            # 9. 退出跨屏模式 -> 移动端光标立即隐藏，无残留状态
            pc_page.evaluate("() => window.ExtendedCursor.exit()")
            mob_page.wait_for_function("() => !window.__airtex.pcCursor.visible && window.__airtex.pcCursor.elHidden", timeout=5000)

            self.assertEqual(pc_errors, [], f"PC 页面错误: {pc_errors}")
            self.assertEqual(mob_errors, [], f"移动副屏页面错误: {mob_errors}")
        finally:
            mob_ctx.close()
            pc_ctx.close()

    def test_03_offscreen_stacked_editors_all_scenarios_and_cursor_feel(self):
        """验证全场景跨屏停靠（预览框在上 + 文本编辑框在下）、跨屏鼠标编辑框选字及 HiDPI 鼠标手感校准。"""
        ctx = self.browser.new_context(viewport={"width": 1280, "height": 800}, device_scale_factor=1.5)
        page = ctx.new_page()
        errors = []
        page.on("pageerror", lambda err: errors.append(str(err)))
        try:
            page.goto(self.server.url, wait_until="domcontentloaded")
            page.wait_for_function("() => typeof loadPDFFromFile === 'function' && !!window.MindMap && !!window.ExtendedCursor", timeout=10000)
            page.evaluate("""async (b64) => {
                localStorage.removeItem('reader_mindmap_attached');
                sessionStorage.removeItem('reader_ext_cursor_scale_v1');
                const bin = atob(b64);
                const arr = new Uint8Array(bin.length);
                for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
                await loadPDFFromFile(new File([arr], 'dock-test.pdf', { type: 'application/pdf' }));
            }""", self.pdf_b64)
            page.wait_for_selector("#page-wrapper-1", timeout=10000)
            page.wait_for_function("() => state.pageDimensions && state.pageDimensions.length === 3")

            # 1. 准备场景：展开右侧草稿本 + 左侧贴附导图，并在草稿区（x>1）与 PDF 正文区（x<1）各放文本块和批注
            page.evaluate("""() => {
                toggleSidecar(true, true);
                updateZoom(1.45);
                window.stampTextAnnotation(1, { text: '草稿区公式 $\\\\theta_0 = 0$ 与 MA(1) 重点笔记', x: 1.25, y: 0.28, notifySidecar: false });
                window.stampTextAnnotation(1, { text: 'PDF 正文区定理 $\\\\alpha + \\\\beta = 1$', x: 0.25, y: 0.28, notifySidecar: false });
                state.annotations[1].push({
                    id: 'sidecar-arrow-note',
                    type: 'arrow',
                    color: '#2563eb',
                    start: { x: 1.18, y: 0.45 },
                    end: { x: 1.48, y: 0.45 },
                    note: '草稿区已有附注 $x^2$',
                    text: '[箭头]'
                });
                renderAnnotations(1, true);
                window.ExtendedCursor._testSetOnline(true, 'sidecar');
            }""")
            page.wait_for_timeout(180)

            # 2. 场景 A：PC 在 PDF 页面，副屏在右侧草稿本 -> 点击草稿区文本块（offRight）
            page.evaluate("() => { document.getElementById('viewer-container').scrollLeft = 0; }")
            page.wait_for_timeout(80)
            sidecar_pt = page.evaluate("""() => {
                const divs = [...document.querySelectorAll('#page-wrapper-1 .text-annotation')];
                const target = divs.find(d => d.textContent.includes('草稿区公式'));
                const r = target.getBoundingClientRect();
                return { cx: (r.left + r.right) / 2, cy: (r.top + r.bottom) / 2, vw: window.innerWidth };
            }""")
            self.assertGreater(sidecar_pt["cx"], sidecar_pt["vw"], f"草稿区文本块应在主屏右边缘外: {sidecar_pt}")

            page.evaluate("""([x, y]) => {
                window.ExtendedCursor._testEnter(600, 320);
                window.ExtendedCursor._testMoveTo(x, y);
                window.ExtendedCursor._testDown(0);
                window.ExtendedCursor._testUp(0);
            }""", [sidecar_pt["cx"], sidecar_pt["cy"]])
            page.wait_for_selector("#note-modal:not(.hidden)", timeout=3000)
            page.wait_for_selector(".latex-live-preview .katex", timeout=3000)
            page.wait_for_timeout(120)

            dock_right = page.evaluate("""() => {
                const pv = document.querySelector('.latex-live-preview').getBoundingClientRect();
                const ed = document.getElementById('note-modal').getBoundingClientRect();
                const tb = document.getElementById('main-toolbar').getBoundingClientRect();
                return {
                    pv, ed, tbBottom: tb.bottom,
                    vw: window.innerWidth, vh: window.innerHeight,
                    dockSide: document.getElementById('note-modal').dataset.offscreenDock,
                    pvOffClass: document.querySelector('.latex-live-preview').classList.contains('is-offscreen-preview')
                };
            }""")
            self.assertEqual(dock_right["dockSide"], "right")
            self.assertTrue(dock_right["pvOffClass"])
            # 预览框与编辑框均完整位于主屏右侧可视区内，且编辑框紧接在预览框下方
            self.assertGreaterEqual(dock_right["pv"]["left"], 8.0)
            self.assertLessEqual(dock_right["pv"]["right"], dock_right["vw"] + 1.0)
            self.assertGreaterEqual(dock_right["pv"]["top"], dock_right["tbBottom"] - 1.0)
            self.assertGreaterEqual(dock_right["ed"]["left"], 8.0)
            self.assertLessEqual(dock_right["ed"]["right"], dock_right["vw"] + 1.0)
            self.assertLessEqual(dock_right["ed"]["bottom"], dock_right["vh"] + 1.0)
            self.assertGreaterEqual(dock_right["ed"]["top"], dock_right["pv"]["bottom"] + 6.0,
                                    f"文本编辑框应位于预览框正下方: {dock_right}")
            self.assertLessEqual(abs(dock_right["ed"]["left"] - dock_right["pv"]["left"]), 2.5)
            self.assertLessEqual(abs(dock_right["ed"]["width"] - dock_right["pv"]["width"]), 2.5)
            page.screenshot(path=str(self.out_dir / "pc-offscreen-sidecar-text-dock.png"))

            # 在跨屏鼠标激活状态下，直接移动虚拟鼠标到主屏 #note-input 内点击定位光标、拖选并输入保存！
            edit_res = page.evaluate("""() => {
                const ta = document.getElementById('note-input');
                const r = ta.getBoundingClientRect();
                // 点在第一行开头附近定位光标
                window.ExtendedCursor._testMoveTo(r.left + 14, r.top + 14);
                window.ExtendedCursor._testDown(0);
                window.ExtendedCursor._testUp(0);
                const caretStart = ta.selectionStart;
                // 在编辑框内拖拽划选一段文字
                window.ExtendedCursor._testMoveTo(r.left + 14, r.top + 14);
                window.ExtendedCursor._testDown(0);
                window.ExtendedCursor._testMoveTo(r.left + 88, r.top + 14);
                window.ExtendedCursor._testUp(0);
                return {
                    active: document.activeElement === ta,
                    caretStart,
                    selStart: ta.selectionStart,
                    selEnd: ta.selectionEnd
                };
            }""")
            self.assertTrue(edit_res["active"], f"虚拟鼠标点击后应聚焦到主屏文本编辑框: {edit_res}")
            self.assertLess(edit_res["caretStart"], 6, f"虚拟鼠标点开头应精准落位光标: {edit_res}")
            self.assertGreater(edit_res["selEnd"], edit_res["selStart"], f"虚拟鼠标在编辑框内拖动应能划选文本: {edit_res}")

            page.keyboard.type("已修改")
            # 点击保存按钮提交修改
            page.evaluate("""() => {
                const r = document.getElementById('save-note-btn').getBoundingClientRect();
                window.ExtendedCursor._testMoveTo((r.left + r.right) / 2, (r.top + r.bottom) / 2);
                window.ExtendedCursor._testDown(0);
                window.ExtendedCursor._testUp(0);
            }""")
            page.wait_for_timeout(80)
            saved_sidecar_text = page.evaluate("""() => {
                return (state.annotations[1] || []).find(a => a.type === 'text' && a.x > 1)?.text || '';
            }""")
            self.assertIn("已修改", saved_sidecar_text)
            page.evaluate("() => document.getElementById('close-note-btn').click()")

            # 2b. 场景 A2：点击右侧草稿区已有附注的箭头（先以预览态弹出在主屏右边缘内，再点编辑切出上方预览框）
            page.evaluate("""() => {
                const a = (state.annotations[1] || []).find(item => item.id === 'sidecar-arrow-note');
                openNoteModal(a, 1, window.innerWidth + 240, 320, false);
            }""")
            page.wait_for_selector("#note-modal:not(.hidden)", timeout=3000)
            preview_only_box = page.evaluate("() => document.getElementById('note-modal').getBoundingClientRect().toJSON()")
            self.assertLessEqual(preview_only_box["right"], 1280.0, f"已有附注在预览态也不得飞出屏幕右边缘: {preview_only_box}")
            page.evaluate("""() => {
                const r = document.getElementById('toggle-edit-btn').getBoundingClientRect();
                window.ExtendedCursor._testMoveTo((r.left + r.right) / 2, (r.top + r.bottom) / 2);
                window.ExtendedCursor._testDown(0);
                window.ExtendedCursor._testUp(0);
            }""")
            page.wait_for_selector(".latex-live-preview .katex", timeout=3000)
            page.wait_for_timeout(80)
            arrow_edit_geom = page.evaluate("""() => ({
                pv: document.querySelector('.latex-live-preview').getBoundingClientRect().toJSON(),
                ed: document.getElementById('note-modal').getBoundingClientRect().toJSON()
            })""")
            self.assertGreaterEqual(arrow_edit_geom["ed"]["top"], arrow_edit_geom["pv"]["bottom"] + 6.0,
                                    f"从预览态切到编辑态后编辑框应位于预览框正下方: {arrow_edit_geom}")
            page.evaluate("() => document.getElementById('close-note-btn').click()")

            # 3. 场景 B：PC 滚动到草稿本区域，点左侧屏幕外 PDF 正文区的文本块（offLeft）-> 统一在主屏左侧停靠（预览在上、编辑在下，且避让侧栏）
            page.evaluate("""() => {
                const v = document.getElementById('viewer-container');
                v.scrollLeft = v.scrollWidth;
            }""")
            page.wait_for_timeout(120)
            pdf_pt = page.evaluate("""() => {
                const divs = [...document.querySelectorAll('#page-wrapper-1 .text-annotation')];
                const target = divs.find(d => d.textContent.includes('PDF 正文区定理'));
                const r = target.getBoundingClientRect();
                return { cx: (r.left + r.right) / 2, cy: (r.top + r.bottom) / 2 };
            }""")
            self.assertLess(pdf_pt["cx"], 0, f"滚到草稿区后 PDF 文本块应位于主屏左侧之外: {pdf_pt}")
            page.evaluate("""([x, y]) => {
                window.ExtendedCursor._testMoveTo(x, y);
                window.ExtendedCursor._testDown(0);
                window.ExtendedCursor._testUp(0);
            }""", [pdf_pt["cx"], pdf_pt["cy"]])
            page.wait_for_selector("#note-modal:not(.hidden)", timeout=3000)
            page.wait_for_selector(".latex-live-preview .katex", timeout=3000)
            page.wait_for_timeout(120)
            dock_left = page.evaluate("""() => {
                const pv = document.querySelector('.latex-live-preview').getBoundingClientRect();
                const ed = document.getElementById('note-modal').getBoundingClientRect();
                const sb = document.getElementById('sidebar').getBoundingClientRect();
                return {
                    pv, ed, sbRight: sb.right,
                    dockSide: document.getElementById('note-modal').dataset.offscreenDock
                };
            }""")
            self.assertEqual(dock_left["dockSide"], "left")
            self.assertGreaterEqual(dock_left["pv"]["left"], dock_left["sbRight"] + 4.0,
                                    f"左侧停靠预览框应避让侧边栏: {dock_left}")
            self.assertGreaterEqual(dock_left["ed"]["top"], dock_left["pv"]["bottom"] + 6.0,
                                    f"左侧停靠编辑框应位于预览框正下方: {dock_left}")
            self.assertLessEqual(abs(dock_left["ed"]["left"] - dock_left["pv"]["left"]), 2.5)
            page.screenshot(path=str(self.out_dir / "pc-offscreen-pdf-from-sidecar-dock.png"))
            page.evaluate("() => document.getElementById('close-note-btn').click()")

            # 4. 场景 C：左侧贴附思维导图落在屏幕外（offLeft）-> 双击导图节点，主屏左侧出现「预览框 + 下方导图编辑框」且可鼠标直接点击保存
            page.evaluate("""() => {
                window.MindMap.toggle(true);
                window.MindMap.setAttachedMode(true, { skipScroll: true });
                const v = document.getElementById('viewer-container');
                const mr = document.getElementById('mindmap-panel').getBoundingClientRect();
                v.scrollLeft = Math.max(0, v.scrollLeft + mr.right - 90);
            }""")
            page.wait_for_timeout(150)
            mm_card = page.evaluate("""() => {
                const c = document.querySelector('#mindmap-panel .mm-card');
                const r = c.getBoundingClientRect();
                return { id: c.dataset.id, cx: (r.left + r.right) / 2, cy: (r.top + r.bottom) / 2 };
            }""")
            self.assertLess(mm_card["cx"], 0)
            page.evaluate("""([x, y]) => {
                window.ExtendedCursor._testMoveTo(x, y);
                window.ExtendedCursor._testDown(0); window.ExtendedCursor._testUp(0);
                window.ExtendedCursor._testDown(0); window.ExtendedCursor._testUp(0);
            }""", [mm_card["cx"], mm_card["cy"]])
            page.wait_for_selector(".mm-offscreen-editor-dock .mm-inline-editor", timeout=3000)
            page.wait_for_selector(".latex-live-preview", timeout=3000)
            page.wait_for_timeout(120)

            mm_dock = page.evaluate("""() => {
                const pv = document.querySelector('.latex-live-preview').getBoundingClientRect();
                const dock = document.querySelector('.mm-offscreen-editor-dock').getBoundingClientRect();
                const sb = document.getElementById('sidebar').getBoundingClientRect();
                return { pv, dock, sbRight: sb.right, vw: window.innerWidth, vh: window.innerHeight };
            }""")
            self.assertGreaterEqual(mm_dock["pv"]["left"], mm_dock["sbRight"] + 4.0)
            self.assertGreaterEqual(mm_dock["dock"]["top"], mm_dock["pv"]["bottom"] + 6.0,
                                    f"导图主屏编辑框应位于预览框正下方: {mm_dock}")
            self.assertLessEqual(abs(mm_dock["dock"]["left"] - mm_dock["pv"]["left"]), 2.5)
            self.assertLessEqual(mm_dock["dock"]["bottom"], mm_dock["vh"] + 1.0)
            page.locator(".mm-offscreen-editor-dock .mm-inline-editor").fill(r"主屏停靠编辑导图 $\sum_{i=1}^{n} x_i$")
            page.wait_for_selector(".latex-live-preview .katex", timeout=3000)
            page.evaluate("() => document.getElementById('eye-protection-btn').click()")
            page.wait_for_timeout(100)
            page.screenshot(path=str(self.out_dir / "pc-offscreen-mindmap-eye-dock.png"))
            page.evaluate("() => document.getElementById('eye-protection-btn').click()")
            # 用跨屏虚拟鼠标直接点击导图编辑框右上角「保存」按钮
            page.evaluate("""() => {
                const btn = document.querySelector('.mm-offscreen-editor-dock .mm-offscreen-save');
                const r = btn.getBoundingClientRect();
                window.ExtendedCursor._testMoveTo((r.left + r.right) / 2, (r.top + r.bottom) / 2);
                window.ExtendedCursor._testDown(0);
                window.ExtendedCursor._testUp(0);
            }""")
            page.wait_for_function("() => !document.querySelector('.mm-offscreen-editor-dock') && !document.querySelector('.latex-live-preview')", timeout=3000)
            self.assertTrue(page.evaluate("() => document.querySelector('#mindmap-tree-root').textContent.includes('主屏停靠编辑导图')"))

            # 5. 场景 D：正常屏幕内编辑回归验证（预览框仍在编辑框左右侧，不误入纵列停靠）
            page.evaluate("() => window.ExtendedCursor.exit()")
            page.evaluate("""() => {
                const a = (state.annotations[1] || []).find(item => item.type === 'text' && item.x < 1);
                openNoteModal(a, 1, 360, 220, true);
            }""")
            page.wait_for_selector(".latex-live-preview", timeout=3000)
            page.wait_for_timeout(80)
            normal_geom = page.evaluate("""() => ({
                dockAttr: document.getElementById('note-modal').dataset.offscreenDock || '',
                ed: document.getElementById('note-modal').getBoundingClientRect().toJSON(),
                pv: document.querySelector('.latex-live-preview').getBoundingClientRect().toJSON()
            })""")
            self.assertEqual(normal_geom["dockAttr"], "")
            self.assertGreaterEqual(normal_geom["pv"]["left"], normal_geom["ed"]["right"] - 1.0,
                                    f"普通屏内编辑预览框应保持在编辑框右侧: {normal_geom}")
            page.click("#close-note-btn")

            # 6. 跨屏鼠标手感验证：1.5x HiDPI 下纯纵向与小幅慢移累积校准 + 物理像素网格对齐
            calib_check = page.evaluate("""() => {
                // 模拟未锁定时 150% DPI 下的纯纵向慢速移动（每步 2px CSS / 3px 物理 movementY）
                const gate = window.__extendedCursorGate;
                let cy = 200;
                for (let i = 0; i < 10; i++) {
                    cy += 2;
                    gate({
                        type: 'mousemove', isTrusted: true,
                        clientX: 400, clientY: cy, movementX: 0, movementY: 3
                    });
                }
                const scaleAfterVertical = window.ExtendedCursor.getState().movementScale;
                // 验证跨屏开启后虚拟光标坐标与物理像素网格对齐（dpr=1.5）
                window.ExtendedCursor._testEnter(400, 300);
                window.ExtendedCursor._testMoveTo(410.33, 305.27);
                const transform = document.getElementById('extended-virtual-cursor').style.transform;
                window.ExtendedCursor.exit();
                return { scaleAfterVertical, transform, dpr: window.devicePixelRatio };
            }""")
            self.assertAlmostEqual(calib_check["scaleAfterVertical"], 1.0 / 1.5, delta=0.02,
                                   msg=f"1.5x HiDPI 下纯纵向小幅移动也应精确校准为 1/1.5: {calib_check}")
            self.assertIn("translate3d(", calib_check["transform"])

            self.assertEqual(errors, [], f"页面出现未捕获错误: {errors}")
        finally:
            ctx.close()


if __name__ == "__main__":
    unittest.main(verbosity=2)
