"""Regression & E2E tests for:
1. Sidecar snapshot layout fidelity (KaTeX 1.0em, font/preflight parity, zoom alignment) so iPad sidecar annotations match PC layout.
2. Real-time in-stroke WebSocket tracking (live start/pts/commit/cancel/clear_page) across backend, sidecar, and whiteboard views.
"""
import base64
import functools
import hashlib
import json
import os
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import formula_bridge as bridge  # noqa: E402
import server  # noqa: E402
from airtex import core, web  # noqa: E402


class QuietHandler(server.PDFReaderHandler):
    def log_message(self, *_):
        pass


class _RawWsClient:
    """Minimal RFC 6455 test client using Python standard library only."""

    def __init__(self, host, port, path):
        self.sock = socket.create_connection((host, port), timeout=5.0)
        self.sock.settimeout(3.0)
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        req = (
            f"GET {path} HTTP/1.1\r\n"
            f"Host: {host}:{port}\r\n"
            f"Upgrade: websocket\r\n"
            f"Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            f"Sec-WebSocket-Version: 13\r\n\r\n"
        )
        self.sock.sendall(req.encode("ascii"))
        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise RuntimeError("WS handshake failed")
            buf += chunk
        header_block, self._leftover = buf.split(b"\r\n\r\n", 1)
        if b"101 " not in header_block.split(b"\r\n", 1)[0]:
            raise RuntimeError(f"Unexpected WS status: {header_block!r}")
        expected = base64.b64encode(
            hashlib.sha1((key + web.WS_GUID).encode("ascii")).digest()
        ).decode("ascii")
        if expected.encode("ascii") not in header_block:
            raise RuntimeError("Invalid Sec-WebSocket-Accept")

    def _recv_exact(self, n):
        out = bytearray()
        if self._leftover:
            take = min(n, len(self._leftover))
            out.extend(self._leftover[:take])
            self._leftover = self._leftover[take:]
        while len(out) < n:
            chunk = self.sock.recv(n - len(out))
            if not chunk:
                raise EOFError("WS closed")
            out.extend(chunk)
        return bytes(out)

    def send_json(self, obj):
        payload = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        mask = os.urandom(4)
        header = bytearray([0x81])
        n = len(payload)
        if n < 126:
            header.append(0x80 | n)
        elif n < 65536:
            header.append(0x80 | 126)
            header += struct.pack("!H", n)
        else:
            header.append(0x80 | 127)
            header += struct.pack("!Q", n)
        header += mask
        masked = bytes(payload[i] ^ mask[i % 4] for i in range(n))
        self.sock.sendall(bytes(header) + masked)

    def recv_json(self, timeout=3.0):
        self.sock.settimeout(timeout)
        while True:
            head = self._recv_exact(2)
            opcode = head[0] & 0x0F
            masked = bool(head[1] & 0x80)
            length = head[1] & 0x7F
            if length == 126:
                length = struct.unpack("!H", self._recv_exact(2))[0]
            elif length == 127:
                length = struct.unpack("!Q", self._recv_exact(8))[0]
            mask = self._recv_exact(4) if masked else b""
            payload = self._recv_exact(length) if length else b""
            if masked and payload:
                payload = bytes(payload[i] ^ mask[i % 4] for i in range(length))
            if opcode == web.OP_TEXT:
                return json.loads(payload.decode("utf-8"))
            if opcode == web.OP_CLOSE:
                raise EOFError("WS close frame")

    def recv_until(self, predicate, timeout=3.0):
        deadline = time.monotonic() + timeout
        seen = []
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise AssertionError(f"Timed out waiting for WS message; saw: {seen}")
            msg = self.recv_json(timeout=remaining)
            seen.append(msg)
            if predicate(msg):
                return msg

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass


class LiveStrokeBackendTests(unittest.TestCase):
    def setUp(self):
        self.cfg = dict(core.DEFAULT_CONFIG, host="127.0.0.1", port=0, token="live-tok", pages_enabled=True)
        self.srv = web.AirtexServer(self.cfg)
        self.srv.start()
        self.port = self.srv.port
        self.app = self.srv.app

    def tearDown(self):
        self.srv.stop()

    def _http_post(self, path, payload):
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}{path}?t=live-tok",
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(req, timeout=5) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))

    def test_live_stroke_relay_commit_and_prune(self):
        self.app.set_sidecar_state(active=True, page=4, total_pages=10, w=1000, h=750, bg_image="data:image/png;base64,AA==", with_pdf=True)

        pc_ws = _RawWsClient("127.0.0.1", self.port, "/ws?role=pc&t=live-tok")
        phone_ws = _RawWsClient("127.0.0.1", self.port, "/ws?t=live-tok")
        pc_ws2 = None
        try:
            init_pc = pc_ws.recv_json()
            self.assertEqual(init_pc["type"], "state")
            self.assertNotIn("liveStrokes", init_pc)

            _init_phone = phone_ws.recv_json()
            phone_ws.send_json({"type": "hello", "client": "ipad-1"})
            _hello_reply = phone_ws.recv_json()

            base_rev = self.app.rev
            base_seq = self.app.seq

            # 1. Start stroke 1 without lifting pen
            phone_ws.send_json({
                "type": "live", "op": "start", "id": 1, "client": "ipad-1",
                "pageId": "sidecar:4", "scene": "sidecar", "sidecarPage": 4,
                "docSize": [1000, 750], "k": "pen", "c": "#DC2626", "w": 4,
                "p": [[120.123, 210.456]],
            })
            msg_start = pc_ws.recv_until(lambda m: m.get("type") == "live" and m.get("op") == "start")
            self.assertEqual(msg_start["id"], "1")
            self.assertEqual(msg_start["c"], "#dc2626")
            self.assertEqual(msg_start["p"], [[120.12, 210.46]])
            self.assertEqual(msg_start["sidecarPage"], 4)
            # Live stroke must not mutate committed doc/rev/seq
            self.assertEqual(self.app.rev, base_rev)
            self.assertEqual(self.app.seq, base_seq)
            self.assertEqual(len(self.app.doc["strokes"]), 0)

            # 2. Stream incremental points while pen is still down
            phone_ws.send_json({
                "type": "live", "op": "pts", "id": 1, "client": "ipad-1",
                "pageId": "sidecar:4", "scene": "sidecar", "sidecarPage": 4,
                "p": [[140.5, 220.5], [160.5, 230.5]],
            })
            msg_pts = pc_ws.recv_until(lambda m: m.get("type") == "live" and m.get("op") == "pts")
            self.assertEqual(msg_pts["p"], [[140.5, 220.5], [160.5, 230.5]])

            # 3. A late-joining PC monitor receives accumulated liveStrokes in initial state
            pc_ws2 = _RawWsClient("127.0.0.1", self.port, "/ws?role=pc&t=live-tok")
            init_pc2 = pc_ws2.recv_json()
            self.assertEqual(len(init_pc2.get("liveStrokes", [])), 1)
            self.assertEqual(len(init_pc2["liveStrokes"][0]["p"]), 3)

            # 4. Lift pen on stroke 1 (commit) and immediately begin stroke 2 before HTTP /api/update arrives
            phone_ws.send_json({
                "type": "live", "op": "commit", "id": 1, "client": "ipad-1",
                "pageId": "sidecar:4", "scene": "sidecar", "sidecarPage": 4,
                "updateId": 101, "p": [[180.0, 240.0]],
            })
            msg_commit = pc_ws.recv_until(lambda m: m.get("type") == "live" and m.get("op") == "commit")
            self.assertEqual(msg_commit["updateId"], 101)
            self.assertEqual(msg_commit["p"], [[180.0, 240.0]])

            phone_ws.send_json({
                "type": "live", "op": "start", "id": 2, "client": "ipad-1",
                "pageId": "sidecar:4", "scene": "sidecar", "sidecarPage": 4,
                "docSize": [1000, 750], "k": "pen", "c": "#2563eb", "w": 3,
                "p": [[300, 300]],
            })
            pc_ws.recv_until(lambda m: m.get("type") == "live" and m.get("op") == "start" and m.get("id") == "2")

            # 5. HTTP /api/update lands for stroke 1 -> prunes stroke 1 while preserving active stroke 2!
            status, ack = self._http_post("/api/update", {
                "client": "ipad-1", "updateId": 101, "pageId": "sidecar:4", "clearedSeq": 0,
                "doc": {
                    "w": 1000, "h": 750, "infinite": True,
                    "strokes": [{"k": "pen", "c": "#dc2626", "w": 4, "p": [[120.12, 210.46], [140.5, 220.5], [160.5, 230.5], [180, 240]]}],
                },
            })
            self.assertEqual(status, 200)
            self.assertTrue(ack["accepted"])
            state_msg = pc_ws.recv_until(lambda m: m.get("type") == "state" and m.get("committedUpdateId") == 101)
            self.assertEqual(state_msg["committedClient"], "ipad-1")
            self.assertEqual(state_msg["committedPageId"], "sidecar:4")
            self.assertEqual(len(state_msg["doc"]["strokes"]), 1)

            remaining_live = self.app.live_strokes_snapshot()
            self.assertEqual([s["id"] for s in remaining_live], ["2"])
        finally:
            pc_ws.close()
            phone_ws.close()
            if pc_ws2:
                pc_ws2.close()

    def test_out_of_order_http_before_ws_commit_cancels_live(self):
        pc_ws = _RawWsClient("127.0.0.1", self.port, "/ws?role=pc&t=live-tok")
        phone_ws = _RawWsClient("127.0.0.1", self.port, "/ws?t=live-tok")
        try:
            pc_ws.recv_json()
            phone_ws.recv_json()
            phone_ws.send_json({"type": "hello", "client": "ipad-ooo"})
            phone_ws.recv_json()

            phone_ws.send_json({
                "type": "live", "op": "start", "id": 9, "client": "ipad-ooo",
                "scene": "board", "p": [[10, 20]], "c": "#111111", "w": 3,
            })
            pc_ws.recv_until(lambda m: m.get("type") == "live" and m.get("op") == "start")

            # HTTP update arrives BEFORE WS commit
            self._http_post("/api/update", {
                "client": "ipad-ooo", "updateId": 500, "clearedSeq": 0,
                "doc": {"w": 1000, "h": 700, "infinite": True, "strokes": [{"k": "pen", "w": 3, "p": [[10, 20], [50, 60]]}]},
            })
            pc_ws.recv_until(lambda m: m.get("type") == "state" and m.get("committedUpdateId") == 500)

            # Now late WS commit arrives -> server detects updateId <= client_updates and cancels live stroke
            phone_ws.send_json({
                "type": "live", "op": "commit", "id": 9, "client": "ipad-ooo",
                "scene": "board", "updateId": 500, "p": [[50, 60]],
            })
            cancel_msg = pc_ws.recv_until(lambda m: m.get("type") == "live" and m.get("op") == "cancel" and m.get("id") == "9")
            self.assertEqual(cancel_msg["client"], "ipad-ooo")
            self.assertEqual(self.app.live_strokes_snapshot(), [])
        finally:
            pc_ws.close()
            phone_ws.close()

    def test_cancel_disconnect_and_pc_mode_cleanup(self):
        pc_ws = _RawWsClient("127.0.0.1", self.port, "/ws?role=pc&t=live-tok")
        phone_ws = _RawWsClient("127.0.0.1", self.port, "/ws?t=live-tok")
        try:
            pc_ws.recv_json()
            phone_ws.recv_json()
            phone_ws.send_json({"type": "hello", "client": "ipad-drop"})
            phone_ws.recv_json()

            # Explicit cancel
            phone_ws.send_json({
                "type": "live", "op": "start", "id": 1, "client": "ipad-drop",
                "scene": "board", "p": [[5, 5]], "c": "#111111", "w": 3,
            })
            pc_ws.recv_until(lambda m: m.get("type") == "live" and m.get("op") == "start")
            phone_ws.send_json({"type": "live", "op": "cancel", "id": 1, "client": "ipad-drop", "scene": "board"})
            pc_ws.recv_until(lambda m: m.get("type") == "live" and m.get("op") == "cancel" and m.get("id") == "1")
            self.assertEqual(self.app.live_strokes_snapshot(), [])

            # Unexpected phone WS drop mid-stroke clears uncommitted live stroke
            phone_ws.send_json({
                "type": "live", "op": "start", "id": 2, "client": "ipad-drop",
                "scene": "board", "p": [[50, 50]], "c": "#111111", "w": 3,
            })
            pc_ws.recv_until(lambda m: m.get("type") == "live" and m.get("op") == "start" and m.get("id") == "2")
            phone_ws.close()
            pc_ws.recv_until(lambda m: m.get("type") == "live" and m.get("op") == "cancel" and m.get("id") == "2")
            self.assertEqual(self.app.live_strokes_snapshot(), [])

            # Switching to PC mouse mode rejects live frames
            self.app.set_mode(core.MODE_PC, save=False)
            self.assertFalse(self.app.handle_live({
                "op": "start", "id": 3, "client": "ipad-drop", "scene": "board", "p": [[1, 1]],
            }))
        finally:
            pc_ws.close()
            phone_ws.close()


class SidecarAlignmentAndLiveE2ETests(unittest.TestCase):
    def setUp(self):
        self.config_dir = tempfile.TemporaryDirectory(prefix="sidecar-e2e-cfg-")
        self.config_env = patch.dict(os.environ, {"PDF_READER_API_CONFIG": str(Path(self.config_dir.name) / "absent.json")})
        self.config_env.start()
        def fake_config(kind):
            cfg = dict(core.DEFAULT_CONFIG)
            cfg.update(api_key="test-key-e2e", debug_keep_png=False)
            return cfg
        self.patches = [
            patch.object(bridge, "_config", fake_config),
            patch.object(core, "get_lan_ips", return_value=["127.0.0.1"]),
            patch.object(core, "log"),
            patch.object(web, "log"),
        ]
        for p in self.patches:
            p.start()
        self.httpd = ThreadingHTTPServer(
            ("127.0.0.1", 0),
            functools.partial(QuietHandler, directory=str(ROOT)),
        )
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        self.origin = f"http://127.0.0.1:{self.httpd.server_port}"

    def tearDown(self):
        bridge.close_all()
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join()
        for p in self.patches:
            p.stop()
        self.config_env.stop()
        self.config_dir.cleanup()

    def test_sidecar_snapshot_alignment_and_realtime_tracking_e2e(self):
        home = Path.home()
        node_candidates = [
            Path(os.environ["READER_TEST_NODE"]) if os.environ.get("READER_TEST_NODE") else None,
            Path(shutil.which("node")) if shutil.which("node") else None,
            home / ".cache" / "codex-runtimes" / "codex-primary-runtime" / "dependencies" / "node" / "bin" / "node.exe",
        ]
        node = next((p for p in node_candidates if p and p.exists()), None)

        pw_candidates = [
            Path(os.environ["READER_TEST_NODE_MODULES"]) / "playwright" if os.environ.get("READER_TEST_NODE_MODULES") else None,
            ROOT / "node_modules" / "playwright",
            home / ".cache" / "codex-runtimes" / "codex-primary-runtime" / "dependencies" / "node" / "node_modules" / "playwright",
        ]
        playwright_dir = next((p for p in pw_candidates if p and p.exists()), None)

        edge_candidates = [
            Path(os.environ["READER_TEST_BROWSER"]) if os.environ.get("READER_TEST_BROWSER") else None,
            Path(r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"),
            Path(r"C:\Program Files\Microsoft\Edge\Application\msedge.exe"),
            Path(shutil.which("msedge")) if shutil.which("msedge") else None,
        ]
        edge = next((p for p in edge_candidates if p and p.exists()), None)

        if not (node and playwright_dir and edge):
            self.skipTest("Playwright / Edge runtime not available")

        script = r"""
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require(process.env.PW_PATH);
const { PDFDocument, StandardFonts, PDFHexString } = require(path.join(process.env.ROOT_DIR, 'static/lib/pdf-lib.min.js'));

async function makeBeamerPdf() {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    // 4:3 slide ratio
    const p = doc.addPage([362.835, 272.126]);
    p.drawText('Sample Lecture Page', { x: 24, y: 230, font, size: 16 });
    doc.context.trailerInfo.ID = doc.context.obj([
        PDFHexString.of('44444444444444444444444444444444'),
        PDFHexString.of('44444444444444444444444444444444')
    ]);
    return Buffer.from(await doc.save()).toString('base64');
}

(async () => {
    const pdfB64 = await makeBeamerPdf();
    const browser = await chromium.launch({ executablePath: process.env.EDGE_PATH, headless: true });
    try {
        const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        await context.route('**/api/cloud-anno*', route => route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ ok: true, configured: false, enabled: false })
        }));

        const pcPage = await context.newPage();
        const errors = [];
        pcPage.on('pageerror', e => errors.push('PC: ' + String(e)));

        await pcPage.goto(process.env.ORIGIN + '/index.html');
        await pcPage.evaluate(async (b64) => {
            const bytes = Uint8Array.from(atob(b64), ch => ch.charCodeAt(0));
            await processSelectedFile(new File([bytes], 'beamer.pdf', { type: 'application/pdf' }), null);
            await state.annotationsReady;
            toggleSidecar(true, true);
        }, pdfB64);

        // =========================================================================
        // PART 1: Verify Sidecar snapshot KaTeX + text layout matches PC DOM pixel-accurately
        //         both at 100% and after zooming 100% -> 170% (CSS transform scale)
        // =========================================================================
        const sampleText = [
            '第一部分 基本公式与推导',
            '',
            '设函数 $g(t) = \\mathbb{E} e^{tX}$ 在零点附近有限，对 $t$ 求 $k$ 次导数再置零，即可得到 $\\mathbb{E} X^k$。展开为幂级数时，$t^k$ 项的系数带有 $1/k!$。',
            '',
            '考虑复指数情形时，由于 $|e^{itX}| = 1$ 恒成立，任意实随机变量均有界可积；求 $k$ 阶导数后会多出因子 $i^k$。'
        ].join('\n');

        await pcPage.evaluate((txt) => {
            performAction(() => {
                state.annotations[1] = [{
                    id: 'sidecar-katex-align-1',
                    type: 'text',
                    text: txt,
                    color: '#1f2937',
                    x: 1.05,
                    y: 0.12
                }];
            }, [1]);
            renderAnnotations(1, true);
        }, sampleText);

        async function measureAlignment(label) {
            return await pcPage.evaluate(async (lbl) => {
                const wrapper = document.getElementById('page-wrapper-1');
                const div = wrapper.querySelector('.text-annotation');
                const wRect = wrapper.getBoundingClientRect();
                const dRect = div.getBoundingClientRect();

                // Measure live PC DOM text box normalized within sidecar paper [pageW, 2*pageW] x [0, cssH]
                const domNorm = {
                    left: (dRect.left - wRect.right) / wRect.width,
                    right: (dRect.right - wRect.right) / wRect.width,
                    top: (dRect.top - wRect.top) / wRect.height,
                    bottom: (dRect.bottom - wRect.top) / wRect.height,
                };

                // Count visual lines in live PC DOM by clustering character/katex rects
                const range = document.createRange();
                const lineTops = [];
                const walker = document.createTreeWalker(div, NodeFilter.SHOW_TEXT);
                let node;
                while ((node = walker.nextNode())) {
                    if (!node.nodeValue.trim()) continue;
                    range.selectNodeContents(node);
                    for (const rect of range.getClientRects()) {
                        if (rect.width < 1 || rect.height < 1) continue;
                        const cy = (rect.top + rect.bottom) / 2;
                        const normY = (cy - wRect.top) / wRect.height;
                        if (!lineTops.some(y => Math.abs(y - normY) < 0.025)) lineTops.push(normY);
                    }
                }
                lineTops.sort((a, b) => a - b);

                // Capture real iPad snapshot
                const dataUrl = await SidecarHandwriting.captureSnapshot(1, true);
                const img = await new Promise((resolve, reject) => {
                    const im = new Image();
                    im.onload = () => resolve(im);
                    im.onerror = reject;
                    im.src = dataUrl;
                });
                const c = document.createElement('canvas');
                c.width = img.naturalWidth;
                c.height = img.naturalHeight;
                const ctx = c.getContext('2d');
                ctx.drawImage(img, 0, 0);
                // Inspect right half (sidecar paper)
                const halfX = Math.floor(c.width / 2);
                const sideW = c.width - halfX;
                const sideH = c.height;
                const data = ctx.getImageData(halfX, 0, sideW, sideH).data;
                const rowCounts = new Array(sideH).fill(0);
                let minY = Infinity, maxY = -1;
                // Exclude bottom watermark region (y > 0.90) and dashed border (x < 8)
                const maxScanY = Math.floor(sideH * 0.88);
                for (let y = 0; y < maxScanY; y++) {
                    let cnt = 0;
                    for (let x = 8; x < sideW - 8; x++) {
                        const idx = (y * sideW + x) * 4;
                        if (data[idx] < 160 && data[idx + 1] < 160 && data[idx + 2] < 160) cnt++;
                    }
                    rowCounts[y] = cnt;
                    if (cnt > 4) {
                        if (y < minY) minY = y;
                        if (y > maxY) maxY = y;
                    }
                }
                // Extract dark text bands (lines) in snapshot
                const snapLines = [];
                let inBand = false, bandStart = 0;
                for (let y = 0; y < maxScanY; y++) {
                    if (rowCounts[y] > 4 && !inBand) { inBand = true; bandStart = y; }
                    else if (rowCounts[y] <= 4 && inBand) {
                        inBand = false;
                        if (y - bandStart >= 4) snapLines.push(((bandStart + y - 1) / 2) / sideH);
                    }
                }
                return {
                    label: lbl,
                    domNorm,
                    domLines: lineTops,
                    snapLines,
                    snapTextTop: minY / sideH,
                    snapTextBottom: maxY / sideH,
                };
            }, label);
        }

        const align100 = await measureAlignment('zoom-100');
        assert.equal(align100.snapLines.length, align100.domLines.length,
            `Line count mismatch at 100%: DOM=${align100.domLines.length} (${JSON.stringify(align100.domLines)}), Snap=${align100.snapLines.length} (${JSON.stringify(align100.snapLines)})`);
        for (let i = 0; i < align100.domLines.length; i++) {
            const diff = Math.abs(align100.snapLines[i] - align100.domLines[i]);
            assert.ok(diff < 0.015, `Line ${i} Y drift at 100% too large: ${diff.toFixed(4)} (DOM=${align100.domLines[i].toFixed(4)}, Snap=${align100.snapLines[i].toFixed(4)})`);
        }

        // Now zoom PC to 170% and verify snapshot STILL matches PC DOM!
        await pcPage.evaluate(async () => {
            updateZoom(1.7);
            await new Promise(r => setTimeout(r, 450));
            ensureAnnotationLayer(1);
        });
        const align170 = await measureAlignment('zoom-170');
        assert.equal(align170.snapLines.length, align170.domLines.length,
            `Line count mismatch at 170%: DOM=${align170.domLines.length}, Snap=${align170.snapLines.length}`);
        for (let i = 0; i < align170.domLines.length; i++) {
            const diff = Math.abs(align170.snapLines[i] - align170.domLines[i]);
            assert.ok(diff < 0.015, `Line ${i} Y drift at 170% too large: ${diff.toFixed(4)} (DOM=${align170.domLines[i].toFixed(4)}, Snap=${align170.snapLines[i].toFixed(4)})`);
        }

        // =========================================================================
        // PART 1b: Display math ($$...$$ aligned + multi-block) & tab-size parity
        //          Ensures .katex-display keeps KaTeX's native margin: 1em 0 (not 0.35em)
        //          and tab-size: 4 matches Tailwind preflight so underlines never shift onto formulas.
        // =========================================================================
        const displayAlignedText = [
            '$$\\begin{aligned}',
            '\\delta \\mathcal{L} &= \\bar{\\psi}(\\gamma^\\mu \\partial_\\mu - m)\\delta\\psi \\\\',
            '&= -m\\bar{\\psi}\\delta\\psi + \\bar{\\psi}\\gamma^\\mu \\partial_\\mu \\delta\\psi \\\\',
            '&= -m\\bar{\\psi}\\delta\\psi - (\\partial_\\mu \\bar{\\psi}\\gamma^\\mu)\\delta\\psi + \\partial_\\mu(\\bar{\\psi}\\gamma^\\mu \\delta\\psi)',
            '\\end{aligned}$$',
            '\t带制表符的结论行'
        ].join('\n');

        await pcPage.evaluate((txt) => {
            performAction(() => {
                state.annotations[1] = [{
                    id: 'sidecar-display-math-align',
                    type: 'text',
                    text: txt,
                    color: '#111827',
                    fontSizeScale: 1.35,
                    x: 1.06,
                    y: 0.12
                }];
            }, [1]);
            renderAnnotations(1, true);
        }, displayAlignedText);

        for (const includePdf of [false, true]) {
            const dmAlign = await pcPage.evaluate(async (withPdfFlag) => {
                const wrapper = document.getElementById('page-wrapper-1');
                const div = wrapper.querySelector('.text-annotation');
                const wRect = wrapper.getBoundingClientRect();

                // Measure live PC DOM visual row midpoints (excluding hidden MathML) + tab-indented trailing line
                const range = document.createRange();
                const domRows = [];
                let tabRect = null;
                const walker = document.createTreeWalker(div, NodeFilter.SHOW_TEXT);
                let node;
                while ((node = walker.nextNode())) {
                    if (!node.nodeValue.trim()) continue;
                    if (node.parentElement?.closest('.katex-mathml')) continue;
                    if (!node.parentElement?.closest('.katex')) {
                        const idx = node.nodeValue.indexOf('带制表符');
                        if (idx >= 0) {
                            range.setStart(node, idx);
                            range.setEnd(node, node.nodeValue.length);
                            tabRect = range.getBoundingClientRect();
                        }
                    }
                    range.selectNodeContents(node);
                    for (const rect of range.getClientRects()) {
                        if (rect.width < 1 || rect.height < 1) continue;
                        const cy = (rect.top + rect.bottom) / 2;
                        const normY = (cy - wRect.top) / wRect.height;
                        const existing = domRows.find(r => Math.abs(r.midY - normY) < 0.032);
                        if (!existing) {
                            domRows.push({
                                top: (rect.top - wRect.top) / wRect.height,
                                bottom: (rect.bottom - wRect.top) / wRect.height,
                                midY: normY,
                            });
                        } else {
                            existing.top = Math.min(existing.top, (rect.top - wRect.top) / wRect.height);
                            existing.bottom = Math.max(existing.bottom, (rect.bottom - wRect.top) / wRect.height);
                            existing.midY = (existing.top + existing.bottom) / 2;
                        }
                    }
                }
                domRows.sort((a, b) => a.midY - b.midY);
                const domTab = {
                    left: (tabRect.left - wRect.right) / wRect.width,
                    midY: ((tabRect.top + tabRect.bottom) / 2 - wRect.top) / wRect.height,
                };

                // Capture snapshot and find dark bands (3 formula rows + 1 trailing Chinese line)
                const dataUrl = await SidecarHandwriting.captureSnapshot(1, withPdfFlag);
                const img = await new Promise((resolve, reject) => {
                    const im = new Image(); im.onload = () => resolve(im); im.onerror = reject; im.src = dataUrl;
                });
                const c = document.createElement('canvas');
                c.width = img.naturalWidth; c.height = img.naturalHeight;
                const ctx = c.getContext('2d');
                ctx.drawImage(img, 0, 0);
                const startX = withPdfFlag ? Math.floor(c.width / 2) : 0;
                const sideW = c.width - startX;
                const sideH = c.height;
                const data = ctx.getImageData(startX, 0, sideW, sideH).data;
                const maxScanY = Math.floor(sideH * 0.88);
                const bands = [];
                let inBand = false, bStart = 0;
                for (let y = 0; y < maxScanY; y++) {
                    let cnt = 0;
                    for (let x = 8; x < sideW - 8; x++) {
                        const i = (y * sideW + x) * 4;
                        if (data[i] < 145 && data[i + 1] < 145 && data[i + 2] < 145) cnt++;
                    }
                    if (cnt > 4 && !inBand) { inBand = true; bStart = y; }
                    else if (cnt <= 4 && inBand) {
                        inBand = false;
                        if (y - bStart >= 4) {
                            let minX = sideW;
                            for (let yy = bStart; yy < y; yy++) {
                                for (let x = 8; x < sideW - 8; x++) {
                                    const i = (yy * sideW + x) * 4;
                                    if (data[i] < 145 && data[i + 1] < 145 && data[i + 2] < 145 && x < minX) minX = x;
                                }
                            }
                            bands.push({
                                top: bStart / sideH,
                                bottom: (y - 1) / sideH,
                                midY: ((bStart + y - 1) / 2) / sideH,
                                left: minX / sideW,
                            });
                        }
                    }
                }
                return { domRows, domTab, bands };
            }, includePdf);

            assert.equal(dmAlign.domRows.length, 4,
                `Expected 4 DOM visual rows (3 aligned formula rows + 1 trailing line), got ${dmAlign.domRows.length}`);
            assert.equal(dmAlign.bands.length, 4,
                `Expected 3 aligned formula rows + 1 trailing line in snapshot (withPdf=${includePdf}), got ${dmAlign.bands.length}`);
            for (let i = 0; i < 4; i++) {
                const rowDiff = Math.abs(dmAlign.bands[i].midY - dmAlign.domRows[i].midY);
                assert.ok(rowDiff < 0.015,
                    `Display math row ${i} Y drift (withPdf=${includePdf}) too large: ${rowDiff.toFixed(4)} (DOM=${dmAlign.domRows[i].midY.toFixed(4)}, Snap=${dmAlign.bands[i].midY.toFixed(4)})`);
            }
            const tabYDiff = Math.abs(dmAlign.bands[3].midY - dmAlign.domTab.midY);
            const tabXDiff = Math.abs(dmAlign.bands[3].left - dmAlign.domTab.left);
            assert.ok(tabYDiff < 0.015,
                `Trailing line below display formula Y drift (withPdf=${includePdf}) too large: ${tabYDiff.toFixed(4)} (DOM=${dmAlign.domTab.midY.toFixed(4)}, Snap=${dmAlign.bands[3].midY.toFixed(4)})`);
            assert.ok(tabXDiff < 0.012,
                `Tab-indented line X drift (withPdf=${includePdf}) too large: ${tabXDiff.toFixed(4)} (DOM=${dmAlign.domTab.left.toFixed(4)}, Snap=${dmAlign.bands[3].left.toFixed(4)})`);
        }

        // =========================================================================
        // PART 2: Real-Time In-Stroke Tracking E2E (PC <-> AirtexServer <-> iPad page)
        // =========================================================================
        await pcPage.evaluate(() => SidecarHandwriting.activate(1));
        await pcPage.waitForFunction(() => {
            const a = document.getElementById('sidecar-hw-url');
            return a && a.getAttribute('href') && a.getAttribute('href').includes('?t=');
        }, { timeout: 10000 });
        const phoneUrl = await pcPage.locator('#sidecar-hw-url').getAttribute('href');

        const phonePage = await context.newPage();
        await phonePage.setViewportSize({ width: 1024, height: 768 });
        phonePage.on('pageerror', e => errors.push('Phone: ' + String(e)));
        await phonePage.goto(phoneUrl);

        await phonePage.waitForFunction(() =>
            window.__airtex && window.__airtex.connected && window.__airtex.scene === 'sidecar' && window.__airtex.sidecarPage === 1,
            { timeout: 10000 }
        );

        // Enable side-by-side PDF on PC and wait for phone to receive it
        await pcPage.locator('#sidecar-hw-pair').hover();
        await pcPage.waitForTimeout(220);
        await pcPage.locator('#sidecar-hw-pdf').click();
        await phonePage.waitForFunction(() => window.__airtex.sidecarWithPdf === true && window.__airtex.sidecarBgLoaded === true, { timeout: 10000 });

        // Select red pen on phone
        await phonePage.locator('#colorPalette button[data-color="#dc2626"]').click();

        // Compute screen point on phone canvas corresponding to sidecar world (200, 300) -> (450, 300) -> (700, 300)
        const strokePts = await phonePage.evaluate(() => {
            const c = document.getElementById('board');
            const r = c.getBoundingClientRect();
            const v = window.__airtex.view;
            const toScreen = (wx, wy) => ({
                x: r.left + (wx - v.x) * v.scale,
                y: r.top + (wy - v.y) * v.scale
            });
            return [toScreen(200, 300), toScreen(450, 300), toScreen(700, 300)];
        });

        async function countPcSidecarRedInk() {
            return await pcPage.evaluate(() => {
                const canvas = document.querySelector('#page-wrapper-1 .sidecar-ink-canvas');
                if (!canvas || !canvas.width || !canvas.height) return { count: 0, maxNormX: -1 };
                const ctx = canvas.getContext('2d');
                const img = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
                const halfX = Math.floor(canvas.width / 2);
                const sideW = canvas.width - halfX;
                let count = 0, maxX = -1;
                for (let y = 0; y < canvas.height; y++) {
                    for (let x = halfX; x < canvas.width; x++) {
                        const i = (y * canvas.width + x) * 4;
                        if (img[i + 3] > 80 && img[i] > 170 && img[i] - img[i + 1] > 80) {
                            count++;
                            if (x - halfX > maxX) maxX = x - halfX;
                        }
                    }
                }
                return { count, maxNormX: maxX >= 0 ? maxX / sideW : -1 };
            });
        }

        // Press pen DOWN and drag halfway WITHOUT lifting pen!
        await phonePage.mouse.move(strokePts[0].x, strokePts[0].y);
        await phonePage.mouse.down();
        await phonePage.mouse.move(strokePts[1].x, strokePts[1].y, { steps: 6 });

        // Verify pen is STILL down and stroke is NOT committed yet on phone
        const phoneMidState = await phonePage.evaluate(() => ({
            strokes: window.__airtex.strokes,
            liveActive: window.__airtex.liveActive
        }));
        assert.equal(phoneMidState.strokes, 0, 'Stroke must not be committed before pen lift');
        assert.equal(phoneMidState.liveActive, true, 'Live stroke must be active while pen is down');

        // Verify PC ALREADY displays the live red stroke BEFORE pen lift!
        await pcPage.waitForFunction(() => {
            const canvas = document.querySelector('#page-wrapper-1 .sidecar-ink-canvas');
            if (!canvas || !canvas.width || !canvas.height) return false;
            const img = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
            const halfX = Math.floor(canvas.width / 2);
            const sideW = canvas.width - halfX;
            for (let y = 0; y < canvas.height; y++) {
                for (let x = halfX + Math.floor(sideW * 0.38); x < canvas.width; x++) {
                    const i = (y * canvas.width + x) * 4;
                    if (img[i + 3] > 80 && img[i] > 170 && img[i] - img[i + 1] > 80) return true;
                }
            }
            return false;
        }, { timeout: 4000 });
        const midInk = await countPcSidecarRedInk();
        assert.ok(midInk.count > 10, `Expected visible live red ink mid-stroke, got ${midInk.count}`);
        assert.ok(midInk.maxNormX > 0.35 && midInk.maxNormX < 0.55,
            `Expected mid-stroke ink near x=0.45, got ${midInk.maxNormX.toFixed(3)}`);

        // Keep dragging further right while STILL holding pen down -> PC tracks in real time!
        await phonePage.mouse.move(strokePts[2].x, strokePts[2].y, { steps: 6 });
        await pcPage.waitForFunction(() => {
            const canvas = document.querySelector('#page-wrapper-1 .sidecar-ink-canvas');
            if (!canvas || !canvas.width || !canvas.height) return false;
            const img = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
            const halfX = Math.floor(canvas.width / 2);
            const sideW = canvas.width - halfX;
            for (let y = 0; y < canvas.height; y++) {
                for (let x = halfX + Math.floor(sideW * 0.62); x < canvas.width; x++) {
                    const i = (y * canvas.width + x) * 4;
                    if (img[i + 3] > 80 && img[i] > 170 && img[i] - img[i + 1] > 80) return true;
                }
            }
            return false;
        }, { timeout: 4000 });
        const extInk = await countPcSidecarRedInk();
        assert.ok(extInk.maxNormX > 0.64 && extInk.maxNormX < 0.76,
            `Expected extended live ink near x=0.70, got ${extInk.maxNormX.toFixed(3)}`);

        // Lift pen -> committed seamlessly without disappearing
        await phonePage.mouse.up();
        await pcPage.waitForFunction(() => (SidecarHandwriting.getPageDoc(1)?.strokes?.length || 0) === 1, { timeout: 5000 });
        const afterUpInk = await countPcSidecarRedInk();
        assert.ok(afterUpInk.count >= extInk.count * 0.8, 'Committed stroke must remain rendered cleanly after pen lift');

        // Verify end-to-end display-math underline alignment: draw right underneath the 3rd equation
        // row as seen on the iPad snapshot, then verify PC renders that underline BELOW line 3 (not across it).
        const underlineTarget = await pcPage.evaluate(() => {
            const wrapper = document.getElementById('page-wrapper-1');
            const katexHtml = wrapper.querySelector('.text-annotation .katex-display .katex-html');
            const wRect = wrapper.getBoundingClientRect();
            const kr = katexHtml.getBoundingClientRect();
            return {
                normBottom: (kr.bottom - wRect.top) / wRect.height,
                normLeft: (kr.left - wRect.right) / wRect.width,
                normRight: (kr.right - wRect.right) / wRect.width,
            };
        });
        await phonePage.evaluate(() => window.__airtex.clear());
        await pcPage.waitForFunction(() => (SidecarHandwriting.getPageDoc(1)?.strokes?.length || 0) === 0, { timeout: 5000 });
        const ipadUnderlinePts = await phonePage.evaluate(({ normBottom, normLeft, normRight }) => {
            const c = document.getElementById('board');
            const r = c.getBoundingClientRect();
            const v = window.__airtex.view;
            const [dw, dh] = window.__airtex.size;
            const wy = (normBottom + 0.015) * dh;
            const wx0 = Math.max(0.05, normLeft) * dw;
            const wx1 = Math.min(0.95, normRight) * dw;
            const toScreen = (wx, wyPt) => ({
                x: r.left + (wx - v.x) * v.scale,
                y: r.top + (wyPt - v.y) * v.scale
            });
            return [toScreen(wx0, wy), toScreen(wx1, wy)];
        }, underlineTarget);
        await phonePage.mouse.move(ipadUnderlinePts[0].x, ipadUnderlinePts[0].y);
        await phonePage.mouse.down();
        await phonePage.mouse.move(ipadUnderlinePts[1].x, ipadUnderlinePts[1].y, { steps: 6 });
        await phonePage.mouse.up();
        await pcPage.waitForFunction(() => (SidecarHandwriting.getPageDoc(1)?.strokes?.length || 0) === 1, { timeout: 5000 });
        const pcUnderlineY = await pcPage.evaluate(() => {
            const canvas = document.querySelector('#page-wrapper-1 .sidecar-ink-canvas');
            const ctx = canvas.getContext('2d');
            const img = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
            const halfX = Math.floor(canvas.width / 2);
            let sumY = 0, cnt = 0;
            for (let y = 0; y < canvas.height; y++) {
                for (let x = halfX; x < canvas.width; x++) {
                    const i = (y * canvas.width + x) * 4;
                    if (img[i + 3] > 80 && img[i] > 170 && img[i] - img[i + 1] > 80) {
                        sumY += y;
                        cnt++;
                    }
                }
            }
            return cnt > 0 ? (sumY / cnt) / canvas.height : -1;
        });
        assert.ok(pcUnderlineY > underlineTarget.normBottom,
            `PC underline must render BELOW display equation bottom (${underlineTarget.normBottom.toFixed(4)}), got ${pcUnderlineY.toFixed(4)}`);
        assert.ok(Math.abs(pcUnderlineY - (underlineTarget.normBottom + 0.015)) < 0.010,
            `PC underline Y mismatch: expected ${(underlineTarget.normBottom + 0.015).toFixed(4)}, got ${pcUnderlineY.toFixed(4)}`);

        // Also test Whiteboard real-time in-stroke tracking before pen lift!
        await pcPage.evaluate(() => HandwritingWhiteboard.show());
        await phonePage.waitForFunction(() => window.__airtex.scene === 'board', { timeout: 5000 });
        const wbBox = await phonePage.locator('#board').boundingBox();
        await phonePage.mouse.move(wbBox.x + 150, wbBox.y + 180);
        await phonePage.mouse.down();
        await phonePage.mouse.move(wbBox.x + 360, wbBox.y + 240, { steps: 6 });

        await pcPage.waitForFunction(() => {
            const pad = document.getElementById('whiteboard-pad');
            const hint = document.getElementById('whiteboard-empty-hint');
            if (!pad || !pad.width || !pad.height || (hint && hint.style.display !== 'none')) return false;
            const img = pad.getContext('2d').getImageData(0, 0, pad.width, pad.height).data;
            for (let i = 0; i < img.length; i += 4) {
                if (img[i] > 170 && img[i] - img[i + 1] > 80) return true;
            }
            return false;
        }, { timeout: 4000 });
        const wbMidStrokes = await phonePage.evaluate(() => window.__airtex.strokes);
        assert.equal(wbMidStrokes, 0, 'Whiteboard live ink must appear on PC before pen lift');
        await phonePage.mouse.up();

        assert.deepEqual(errors, [], 'Zero uncaught browser errors allowed');
        console.log('ALL_SIDECAR_ALIGNMENT_AND_LIVE_E2E_PASSED', JSON.stringify({
            lines100: align100.snapLines.length,
            lines170: align170.snapLines.length,
            midNormX: Number(midInk.maxNormX.toFixed(3)),
            extNormX: Number(extInk.maxNormX.toFixed(3))
        }));
    } finally {
        await Promise.race([
            browser.close().catch(() => {}),
            new Promise(resolve => setTimeout(resolve, 4000))
        ]);
    }
    process.exit(0);
})().catch(err => {
    console.error(err);
    process.exit(1);
});
"""
        env = os.environ.copy()
        env.update({
            "PW_PATH": str(playwright_dir),
            "EDGE_PATH": str(edge),
            "ROOT_DIR": str(ROOT),
            "ORIGIN": self.origin,
            "PYTHONIOENCODING": "utf-8",
        })
        proc = subprocess.run(
            [str(node), "-e", script],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=env,
            timeout=90,
        )
        self.assertEqual(proc.returncode, 0, msg=f"STDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}")
        self.assertIn("ALL_SIDECAR_ALIGNMENT_AND_LIVE_E2E_PASSED", proc.stdout)


if __name__ == "__main__":
    unittest.main(verbosity=2)
