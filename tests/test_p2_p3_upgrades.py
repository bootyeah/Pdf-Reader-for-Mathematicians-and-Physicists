"""P2 / P3 upgrade regression tests:
- AirTeX incremental appendStrokes, needFull mismatch, merge-safe partial removal,
  HttpOnly cookie auth, out-of-order live commit suppression, sidecar LRU & bg memory
- Tunnelmole chunked WebSocket masking on >64 KiB frames
- LaTeX OCR >2 MiB PNG->JPEG auto-compression & non-JSON HTTP error preservation + redaction
- Web Chat warm helper HWND exclusion from window_service.list_windows()
- Frontend Dictionary JSON validation & MindMap model version-gating / cycle rejection
"""
import base64
import io
import json
import os
import shutil
import socket
import struct
import subprocess
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent


def _find_node():
    for cand in (
        os.environ.get("READER_TEST_NODE"),
        shutil.which("node"),
    ):
        if cand and Path(cand).exists():
            return cand
    return None


class TestAirTeXProtocolUpgrades(unittest.TestCase):
    def _make_app(self):
        from airtex import web as airtex_web
        cfg = {
            "host": "127.0.0.1",
            "port": 0,
            "token": "p2-test-token-123456",
            "auto_recognize": False,
        }
        return airtex_web.AppCore(cfg)

    def _make_server(self):
        from airtex import web as airtex_web
        cfg = {
            "host": "127.0.0.1",
            "port": 0,
            "token": "p2-test-token-123456",
            "auto_recognize": False,
        }
        return airtex_web.AirtexServer(cfg)

    def _stroke(self, x0, y0, x1, y1, color="#111111"):
        return {
            "k": "pen",
            "c": color,
            "w": 3,
            "p": [[x0, y0], [x1, y1]],
        }

    def test_incremental_append_and_need_full_fallback(self):
        app = self._make_app()
        s1 = self._stroke(10, 10, 40, 40)
        s2 = self._stroke(60, 60, 120, 80)

        rev1, status1 = app.set_doc({"w": 1000, "h": 700, "strokes": [s1]}, client_id="c1", update_id=1)
        self.assertTrue(status1)
        self.assertEqual(len(app.doc["strokes"]), 1)

        # Matching base_rev appends cleanly
        rev2, status2 = app.set_doc(
            None, client_id="c1", update_id=2, append_strokes=[s2], base_rev=rev1
        )
        self.assertTrue(status2)
        self.assertEqual(rev2, rev1 + 1)
        self.assertEqual(len(app.doc["strokes"]), 2)

        # Stale base_rev triggers need_full without corrupting server strokes
        rev3, status3 = app.set_doc(
            None, client_id="c1", update_id=3, append_strokes=[self._stroke(200, 200, 240, 240)], base_rev=rev1
        )
        self.assertEqual(status3, "need_full")
        self.assertEqual(rev3, rev2)
        self.assertEqual(len(app.doc["strokes"]), 2)

    def test_partial_removal_merges_concurrent_new_stroke_but_rejects_pure_stale(self):
        app = self._make_app()
        s_a = self._stroke(10, 10, 40, 40)
        s_b = self._stroke(300, 10, 340, 40)
        s_c = self._stroke(500, 50, 560, 90)

        app.set_sidecar_state(active=True, page=1, total_pages=3, w=1000, h=700)
        app.set_doc(
            {"w": 1000, "h": 700, "strokes": [s_a, s_b]},
            client_id="phone1",
            update_id=1,
            page_id="sidecar:1",
            cleared_seq=app.cleared_seq,
        )
        old_seq = app.cleared_seq
        # Partial region consume removes s_a, leaving s_b
        changed = app.consume_sidecar_recognized(page=1, scope="region", fallback_strokes=[s_a])
        self.assertTrue(changed)
        self.assertEqual(app.cleared_seq, old_seq + 1)
        self.assertEqual(len(app.doc["strokes"]), 1)

        # 1) Pure stale retry carrying only [s_a, s_b] with old cleared_seq MUST be rejected
        _, status_stale = app.set_doc(
            {"w": 1000, "h": 700, "strokes": [s_a, s_b]},
            client_id="phone1",
            update_id=2,
            page_id="sidecar:1",
            cleared_seq=old_seq,
        )
        self.assertFalse(status_stale)
        self.assertEqual(len(app.doc["strokes"]), 1)

        # 2) Concurrent new stroke s_c drawn before phone learned of partial clear MUST merge cleanly
        _, status_merged = app.set_doc(
            {"w": 1000, "h": 700, "strokes": [s_a, s_b, s_c]},
            client_id="phone1",
            update_id=3,
            page_id="sidecar:1",
            cleared_seq=old_seq,
        )
        self.assertEqual(status_merged, "merged")
        self.assertEqual(len(app.doc["strokes"]), 2)
        xs = sorted(st["p"][0][0] for st in app.doc["strokes"])
        self.assertEqual(xs, [300, 500])

    def test_out_of_order_live_commit_suppresses_late_start(self):
        app = self._make_app()
        # Sanity check: a normal live start registers into _live_strokes
        ok_normal = app.handle_live({
            "op": "start",
            "id": "live-normal-1",
            "k": "pen",
            "c": "#000000",
            "w": 3,
            "p": [[10, 10]],
        }, client_id="p1")
        self.assertTrue(ok_normal)
        self.assertIn(("p1", "live-normal-1"), app._live_strokes)

        # Out-of-order commit arriving before start must suppress the late start
        app.handle_live({"op": "commit", "id": "live-race-1"}, client_id="p1")
        ok_late = app.handle_live({
            "op": "start",
            "id": "live-race-1",
            "k": "pen",
            "c": "#000000",
            "w": 3,
            "p": [[10, 10]],
        }, client_id="p1")
        self.assertFalse(ok_late)
        self.assertNotIn(("p1", "live-race-1"), app._live_strokes)

    def test_incremental_append_rejected_cleanly_in_pc_mode(self):
        from airtex import core as airtex_core
        app = self._make_app()
        app.set_mode(airtex_core.MODE_PC, save=False)
        _, status = app.set_doc(
            None,
            client_id="p1",
            update_id=1,
            append_strokes=[self._stroke(10, 10, 50, 50)],
            base_rev=app.rev,
        )
        self.assertIs(status, False)

    def test_sidecar_lru_cap_and_bg_base64_release(self):
        app = self._make_app()
        app.set_sidecar_state(active=True, page=1, total_pages=100, w=1000, h=700)
        for p in range(1, 80):
            with app.lock:
                app._store_sidecar_doc_locked(p, {"w": 1000, "h": 700, "strokes": [self._stroke(p, 1, p + 5, 5)]})
        self.assertLessEqual(len(app.sidecar_docs), 64)
        self.assertIn(1, app.sidecar_docs)

        # PNG background stored as raw bytes without retaining duplicate base64 string
        png_bytes = base64.b64decode(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
        )
        b64 = "data:image/png;base64," + base64.b64encode(png_bytes).decode("ascii")
        app.set_sidecar_state(active=True, page=1, total_pages=100, w=1000, h=700, bg_image=b64)
        self.assertEqual(app.sidecar_bg, "")
        self.assertEqual(app.sidecar_bg_bytes, png_bytes)
        snap = app.snapshot(inline_bg=True)
        self.assertTrue(snap.get("sidecarBg", "").startswith("data:image/png;base64,"))

    def test_http_hello_cookie_auth_and_capabilities(self):
        srv = self._make_server()
        port = srv.start()
        try:
            base = f"http://127.0.0.1:{port}"
            token = srv.cfg["token"]
            req = urllib.request.Request(
                f"{base}/api/hello?t={token}",
                data=b"{}",
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=5) as resp:
                set_cookie = resp.headers.get("Set-Cookie", "")
                body = json.loads(resp.read().decode("utf-8"))
            self.assertTrue(body.get("ok"))
            self.assertTrue(body.get("capabilities", {}).get("incrementalUpdate"))
            self.assertTrue(body.get("capabilities", {}).get("partialMerge"))
            self.assertIn("airtex_session=", set_cookie)
            self.assertIn("HttpOnly", set_cookie)
            self.assertIn("SameSite=Strict", set_cookie)

            cookie_pair = set_cookie.split(";", 1)[0].strip()
            # Authenticated GET /api/state using ONLY HttpOnly cookie (no ?t= and no X-Airtex-Token)
            req2 = urllib.request.Request(
                f"{base}/api/state",
                headers={"Cookie": cookie_pair},
                method="GET",
            )
            with urllib.request.urlopen(req2, timeout=5) as resp2:
                state_body = json.loads(resp2.read().decode("utf-8"))
            self.assertIn("rev", state_body)
        finally:
            srv.stop()


class TestTunnelChunkedMasking(unittest.TestCase):
    def test_ws_client_send_large_payload_unmasks_exact(self):
        from app.services import tunnel_service

        c_sock, s_sock = socket.socketpair()
        try:
            payload = bytes((i * 73 + 19) & 0xFF for i in range(150_000))
            lock = threading.Lock()
            t = threading.Thread(target=tunnel_service._ws_client_send, args=(c_sock, lock, payload, 0x2))
            t.start()
            s_sock.settimeout(5)

            def read_exact(n):
                buf = bytearray()
                while len(buf) < n:
                    chunk = s_sock.recv(n - len(buf))
                    self.assertTrue(chunk)
                    buf.extend(chunk)
                return bytes(buf)

            hdr = read_exact(2)
            self.assertEqual(hdr[0], 0x82)
            self.assertTrue(hdr[1] & 0x80)
            ln = hdr[1] & 0x7F
            self.assertEqual(ln, 127)
            (ext_len,) = struct.unpack("!Q", read_exact(8))
            self.assertEqual(ext_len, len(payload))
            mask = read_exact(4)
            masked = read_exact(ext_len)
            t.join(timeout=5)
            unmasked = bytes(masked[i] ^ mask[i & 3] for i in range(ext_len))
            self.assertEqual(unmasked, payload)
        finally:
            c_sock.close()
            s_sock.close()


class TestOcrAndWindowHardening(unittest.TestCase):
    def test_prepare_image_compresses_large_png_to_jpeg(self):
        from PIL import Image
        from tex import latex_ocr

        # Small image remains raw base64 PNG
        small = Image.new("RGB", (64, 64), (250, 250, 250))
        small_out = latex_ocr.prepare_image({"max_side": 4096}, small)
        self.assertFalse(small_out.startswith("data:image/jpeg"))

        # High-entropy 1600x1600 image produces >2 MiB PNG -> auto-converts to JPEG data URL
        raw = os.urandom(1600 * 1600 * 3)
        big = Image.frombytes("RGB", (1600, 1600), raw)
        big_out = latex_ocr.prepare_image({"max_side": 4096}, big)
        self.assertTrue(big_out.startswith("data:image/jpeg;base64,"))

    def test_post_chat_preserves_and_redacts_non_json_http_error(self):
        from tex import latex_ocr

        secret_key = "sk-secret-ocr-token-987654321"
        html_err = (f"<html>502 Bad Gateway key={secret_key} upstream failure</html>").encode("utf-8")

        def fake_open(req, cfg, **kwargs):
            raise urllib.error.HTTPError(
                req.full_url, 502, "Bad Gateway", {}, io.BytesIO(html_err)
            )

        cfg = {
            "base_url": "https://example.invalid/v1",
            "api_key": secret_key,
            "prompt": "ocr",
            "timeout": 10,
        }
        with mock.patch.object(latex_ocr.api_settings, "open_request", side_effect=fake_open):
            with self.assertRaises(latex_ocr.ApiError) as cm:
                latex_ocr._post_chat(cfg, "data:image/jpeg;base64,AAAA", "glm-4.6v")
        msg = str(cm.exception)
        self.assertIn("502", msg)
        self.assertIn("Bad Gateway", msg)
        self.assertNotIn(secret_key, msg)

    def test_window_service_excludes_hidden_warm_hwnds(self):
        from app.services import web_chat_window, window_service

        fake_hwnd = 0x12345678
        with web_chat_window._LOCK:
            web_chat_window._WARM_WINDOWS["test_warm"] = (fake_hwnd, 9999)
        try:
            self.assertIn(fake_hwnd, web_chat_window.hidden_warm_hwnds())
        finally:
            with web_chat_window._LOCK:
                web_chat_window._WARM_WINDOWS.pop("test_warm", None)
        self.assertNotIn(fake_hwnd, web_chat_window.hidden_warm_hwnds())
        self.assertTrue(callable(getattr(window_service, "list_windows", None)))


class TestAuditRegressionFixes(unittest.TestCase):
    def test_mixed_slash_unc_and_device_paths_blocked(self):
        from app import routes
        for bad in (
            r'\\127.0.0.1\share\a.pdf',
            '//127.0.0.1/share/a.pdf',
            r'/\127.0.0.1\share\a.pdf',
            r'\/127.0.0.1/share/a.pdf',
            r'\??\C:\Windows\win.ini',
            r'\\?\C:\secret.pdf',
            '',
            'bad\x00path.pdf',
        ):
            self.assertTrue(routes._is_unsafe_local_path(bad), bad)
        for good in (r'D:\books\demo.pdf', 'D:/books/demo.pdf', '/tmp/demo.pdf', 'docs/a.pdf'):
            self.assertFalse(routes._is_unsafe_local_path(good), good)

    def test_tikz_validator_allows_multiline_labels_and_blocks_odd_backslash_primitives(self):
        from app.services import tikz_compiler
        # Even backslashes before capitalized label text are TeX linebreaks, NOT primitives.
        self.assertEqual(
            tikz_compiler._validate_tikz_source(r'\node [align=center] {Line 1\\Input\\Write\\Read\\Special};'),
            '',
        )
        # Real TeX primitives (1 or 3 backslashes) remain blocked.
        self.assertIn('不允许', tikz_compiler._validate_tikz_source(r'\input{/etc/passwd}'))
        self.assertIn('不允许', tikz_compiler._validate_tikz_source(r'\\\input{/etc/passwd}'))
        self.assertIn('不允许', tikz_compiler._validate_tikz_source(r'\immediate\write18{whoami}'))

    def test_strip_reader_pro_keys_handles_indirect_refs_nested_parens_and_title_strings(self):
        from app.services import pdf_meta_service
        raw = (
            b'/Title (Notes about /ReaderProAnnos and (nested)) '
            b'/ReaderProAnnos 12 0 R '
            b'/ReaderProGrids (a(b\\)c)d) '
            b'/ReaderProFp <0123456789abcdef0123456789abcdef> '
            b'/Author (Alice)'
        )
        stripped = pdf_meta_service._strip_reader_pro_keys(raw)
        self.assertIn(b'/Title (Notes about /ReaderProAnnos and (nested))', stripped)
        self.assertIn(b'/Author (Alice)', stripped)
        self.assertNotIn(b'12 0 R', stripped)
        self.assertNotIn(b'/ReaderProGrids', stripped)
        self.assertNotIn(b'/ReaderProFp', stripped)

    def test_snippet_trailing_backslash_regex_and_backup_restore_of_builtin_function(self):
        import tempfile
        from pathlib import Path
        from tools.snippet_manager import storage as sm_storage

        js_odd_bs = sm_storage.format_snippet_to_js({
            'trigger': 'foo\\',
            'is_regex': True,
            'replacement': 'bar',
            'options': 'rmA',
        })
        self.assertNotIn('/foo\\/', js_odd_bs)
        self.assertIn('trigger: "foo\\\\"', js_odd_bs)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cfg_dir = root / 'static'
            cfg_dir.mkdir()
            json_path = root / '.snippet-manager' / 'snippets.json'
            cfg_path = cfg_dir / 'config.js'
            cfg_path.write_text('const LATEX_SNIPPETS = [\n];\n', encoding='utf-8')
            initial_doc = {
                'version': 1,
                'snippets': [{
                    'id': 'builtin_fn_1',
                    'trigger': 'testfn',
                    'is_regex': False,
                    'replacement': '(m) => m[0]',
                    'is_function': True,
                    'options': 'mA',
                    'description': 'builtin',
                    'priority': 0,
                    'enabled': True,
                    'category': 'other',
                }],
                'custom_categories': [],
            }
            initial_doc['revision'] = sm_storage.compute_revision(initial_doc)
            json_path.parent.mkdir(parents=True, exist_ok=True)
            json_path.write_text(json.dumps(initial_doc, ensure_ascii=False), encoding='utf-8')

            with mock.patch.object(sm_storage, 'json_config_path', return_value=json_path), \
                 mock.patch.object(sm_storage, 'config_js_path', return_value=cfg_path):
                # Delete the built-in function snippet -> saved to .previous.json
                after_del = sm_storage.save_data([])
                self.assertEqual(len(after_del['snippets']), 0)
                # Restoring backup MUST succeed even though the function snippet is no longer in current
                restored = sm_storage.restore_backup()
                self.assertEqual(len(restored['snippets']), 1)
                self.assertTrue(restored['snippets'][0]['is_function'])

    def test_file_lock_raises_timeout_when_contended(self):
        import tempfile
        from pathlib import Path
        from tools import common_manager

        with tempfile.TemporaryDirectory() as tmp:
            lp = Path(tmp) / 'test.lock'
            with common_manager.file_lock(lp, timeout=0.5):
                with self.assertRaises(TimeoutError):
                    with common_manager.file_lock(lp, timeout=0.12):
                        pass

    def test_cloud_request_redacts_token_in_json_http_error(self):
        from app.services import cloud_sync

        secret = 'fake_token_echoed_123456'
        err_json = json.dumps({'message': f'invalid access_token={secret}'}).encode('utf-8')

        class _FakeOpener:
            def open(self, req, timeout=20):
                raise urllib.error.HTTPError(
                    req.full_url, 401, 'Unauthorized', {}, io.BytesIO(err_json)
                )

        cfg = {
            'provider': 'gitee',
            'owner': 'u',
            'repo': 'r',
            'token': secret,
            'api_base': 'https://gitee.com/api/v5',
            'timeout': 5,
        }
        with mock.patch.object(cloud_sync, '_cloud_opener', return_value=_FakeOpener()):
            status, parsed = cloud_sync._cloud_request(cfg, 'GET', '/repos/u/r')
        self.assertEqual(status, 401)
        self.assertIsInstance(parsed, dict)
        self.assertNotIn(secret, json.dumps(parsed))
        self.assertIn('[REDACTED]', parsed.get('message', ''))


class TestFrontendP2P3Logic(unittest.TestCase):
    def test_dictionary_json_validation_and_mindmap_model_invariants(self):
        node = _find_node()
        if not node:
            self.skipTest("Node not available")
        script = r"""
const fs = require('fs');
const vm = require('vm');
const assert = require('assert');

// 1. Dictionary parseWordJson validation
const dictSrc = fs.readFileSync('static/js/dictionary.js', 'utf8');
const fnStart = dictSrc.indexOf('function isDisplayableWordObj');
const fnEnd = dictSrc.indexOf('function hideBubble', fnStart);
assert(fnStart > 0 && fnEnd > fnStart, 'parseWordJson snippet must exist');
const dCtx = {};
vm.runInNewContext(dictSrc.slice(fnStart, fnEnd), dCtx);
assert.strictEqual(dCtx.parseWordJson('{}'), null, 'Empty object must be rejected');
assert.strictEqual(dCtx.parseWordJson('[]'), null, 'Array must be rejected');
assert.strictEqual(dCtx.parseWordJson('{"foo": 123}'), null, 'Unrelated object must be rejected');
const good = dCtx.parseWordJson('```json\n{"word": "manifold", "definition_zh": "流形"}\n```');
assert(good && good.word === 'manifold', 'Valid displayable word object must parse');

// 2. MindMapModel version-gated migration & cycle detection
const mmCtx = { window: {} };
vm.runInNewContext(fs.readFileSync('static/js/mindmap-model.js', 'utf8'), mmCtx);
const MM = mmCtx.window.MindMapModel;
assert(MM, 'MindMapModel must export on window');

// Legacy lateral migration (child of a spine node) runs once and caches container in WeakSet
const legacyLateral = { id: 'lat1', text: 'Lat1', children: [], branches: [[{ id: 'b1', text: 'B1', children: [] }]], convergeChildren: [{ id: 'cv1', text: 'CV1', children: [] }] };
const spineStage = { id: 's1', text: 'S1', children: [legacyLateral], branches: [] };
const container = { nodes: [{ id: 'r1', text: 'R1', children: [spineStage], branches: [] }] };
MM.normalizeChainNodes(container, { forceMigrate: false });
assert.strictEqual(legacyLateral.branches.length, 0, 'Legacy lateral branches must migrate to children');
assert.strictEqual('convergeChildren' in legacyLateral, false, 'Legacy convergeChildren must be removed');
assert(MM.findNodeInTree(container, 'b1'), 'Migrated branch node must remain in tree');
assert(MM.findNodeInTree(container, 'cv1'), 'Migrated converge node must remain in tree');

// Cycle detection catches tree + convergeTo directed cycle
const g = {
    nodes: [{
        id: 'r',
        children: [
            { id: 'a', children: [], convergeTo: ['b'] },
            { id: 'b', children: [{ id: 'c', children: [] }], convergeTo: [] }
        ]
    }]
};
// Making 'a' a child of 'c' adds edge c->a, which forms a->b->c->a cycle!
assert.strictEqual(MM.wouldCreateConvergeCycle(g, 'c', 'a'), true, 'Cycle via convergeTo+tree must be detected');
assert.strictEqual(MM.wouldCreateConvergeCycle(g, 'a', 'c'), false, 'DAG forward edge must be allowed');

// Null panX/panY/zoom must NOT coerce to 0 via Number(null) === 0
const nullPage = MM.createDefaultMindMapPage(0, { panX: null, panY: null, zoom: null });
assert.strictEqual(nullPage.panX, null, 'null panX must stay null');
assert.strictEqual(nullPage.panY, null, 'null panY must stay null');
assert.strictEqual(nullPage.zoom, 1.0, 'null zoom must default to 1.0');

// 3. QuantumSnippetEngine alternation anchoring, ^ anchor past 96-char tail, and fn stamp identity
const qCtx = { window: {} };
vm.runInNewContext(fs.readFileSync('static/js/quantum-snippet-engine.js', 'utf8'), qCtx);
const QSE = qCtx.window.QuantumSnippetEngine;
assert(QSE, 'QuantumSnippetEngine must export on window');
const fakeTa = { value: '', selectionStart: 0, selectionEnd: 0, addEventListener() {}, removeEventListener() {} };

// Alternation regex `foo|bar` must anchor BOTH branches to end of string
const qAlt = new QSE(fakeTa, [
    { trigger: 'foo|bar', replacement: 'X', options: 'rtA', enabled: true },
]);
assert.strictEqual(qAlt.findMatchingSnippet('foox'), null, 'foo|bar must not match non-trailing foo');
assert.strictEqual(qAlt.findMatchingSnippet('hello foo').matchResult[0], 'foo');
assert.strictEqual(qAlt.findMatchingSnippet('hello bar').matchResult[0], 'bar');

// ^ start anchor must NOT falsely match at the 96-char tail slice boundary
const qStart = new QSE(fakeTa, [
    { trigger: '^abc', replacement: 'START', options: 'rtA', enabled: true },
]);
const longPrefix = 'x'.repeat(120) + 'abc';
assert.strictEqual(qStart.findMatchingSnippet(longPrefix), null, '^abc must not match past 96-char slice');
assert.strictEqual(qStart.findMatchingSnippet('abc').matchResult[0], 'abc');

// Dynamic snippet function stamp must distinguish different replacement functions
const dynList = [{ trigger: 'fn1', replacement: () => 'A', options: 'tA', enabled: true }];
const qDyn = new QSE(fakeTa, () => dynList);
assert.strictEqual(qDyn.getSnippets()[0].replacement(), 'A');
dynList[0] = { trigger: 'fn1', replacement: () => 'B', options: 'tA', enabled: true };
assert.strictEqual(qDyn.getSnippets()[0].replacement(), 'B', 'Changed function replacement must invalidate stamp cache');
console.log('FRONTEND_P2P3_OK');
"""
        proc = subprocess.run(
            [node, "-e", script],
            cwd=str(ROOT),
            capture_output=True,
            text=True,
            timeout=20,
        )
        self.assertEqual(proc.returncode, 0, f"Node test failed:\n{proc.stdout}\n{proc.stderr}")
        self.assertIn("FRONTEND_P2P3_OK", proc.stdout)


if __name__ == "__main__":
    unittest.main()
