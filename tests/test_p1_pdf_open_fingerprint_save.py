"""Tests for P1.1 refactored PDF open (HTTP Range), fast tail metadata/fingerprint,
persistent singleton annotation-worker, incremental /Info save, and decoupled Space save.
"""
import functools
import http.client
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.parse
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import server  # noqa: E402
from app.services import pdf_meta_service  # noqa: E402


def _locate_node_and_playwright():
    env_node = os.environ.get('READER_TEST_NODE')
    env_deps = os.environ.get('READER_TEST_NODE_MODULES')
    candidates = []
    if env_node:
        candidates.append(Path(env_node))
    which_node = shutil.which('node')
    if which_node:
        candidates.append(Path(which_node))
    codex_rt = Path.home() / '.cache' / 'codex-runtimes' / 'codex-primary-runtime' / 'dependencies' / 'node'
    candidates.append(codex_rt / 'bin' / 'node.exe')

    node_bin = next((p for p in candidates if p and p.is_file()), None)
    deps_candidates = []
    if env_deps:
        deps_candidates.append(Path(env_deps))
    deps_candidates.append(codex_rt / 'node_modules')
    deps_candidates.append(ROOT / 'node_modules')
    pw_dir = next((d / 'playwright' for d in deps_candidates if (d / 'playwright').is_dir()), None)

    edge_candidates = [
        os.environ.get('READER_TEST_BROWSER'),
        r'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe',
        r'C:\Program Files\Microsoft\Edge\Application\msedge.exe',
    ]
    edge_bin = next((Path(e) for e in edge_candidates if e and Path(e).is_file()), None)
    return node_bin, pw_dir, edge_bin


class QuietReader(server.PDFReaderHandler):
    def do_GET(self):
        if self.path.startswith('/api/cloud-'):
            return self._json_response(200, {'ok': True, 'configured': False, 'enabled': False})
        super().do_GET()

    def do_POST(self):
        if self.path.startswith('/api/cloud-'):
            self.rfile.read(int(self.headers.get('Content-Length', '0')))
            return self._json_response(200, {'ok': True, 'configured': False, 'enabled': False})
        super().do_POST()

    def log_message(self, *_):
        pass


class PdfOpenFingerprintSaveTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='reader-p1-pdf-pipeline-')
        self.temp_root = Path(self.temp.name)
        for name, val in [('_FP_CACHE_PATH', self.temp_root / 'fp.json'), ('_FP_CACHE', None)]:
            patcher = patch.object(pdf_meta_service, name, val)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.httpd = ThreadingHTTPServer(
            ('127.0.0.1', 0),
            functools.partial(QuietReader, directory=str(ROOT)),
        )
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        self.origin = f'http://127.0.0.1:{self.httpd.server_port}'
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join()
        self.temp.cleanup()

    def _request(self, path, method='GET', data=None, headers=None):
        req = urllib.request.Request(
            self.origin + path,
            data=data,
            method=method,
            headers=headers or {},
        )
        try:
            resp = self.opener.open(req, timeout=10)
        except urllib.error.HTTPError as err:
            resp = err
        with resp:
            return resp.status, resp.headers, resp.read()

    def test_read_file_supports_head_ranges_etag_and_416(self):
        pdf_file = self.temp_root / 'range-sample.pdf'
        payload = b'%PDF-1.7\n' + bytes((i % 251 for i in range(200_000))) + b'\n%%EOF\n'
        pdf_file.write_bytes(payload)
        qpath = '/api/read-file?path=' + urllib.parse.quote(str(pdf_file), safe='')

        # 1. HEAD returns 200, Accept-Ranges: bytes, exact Content-Length, ETag, and empty body
        st, hdrs, body = self._request(qpath, method='HEAD')
        self.assertEqual(st, 200)
        self.assertEqual(body, b'')
        self.assertEqual(hdrs.get('Accept-Ranges'), 'bytes')
        self.assertEqual(int(hdrs['Content-Length']), len(payload))
        etag = hdrs.get('ETag')
        self.assertTrue(etag and etag.startswith('"'))

        # 2. Conditional GET with matching ETag returns 304
        st304, _, body304 = self._request(qpath, headers={'If-None-Match': etag})
        self.assertEqual((st304, body304), (304, b''))

        # 3. Valid byte ranges return 206 Partial Content
        for rng, s, e in [
            ('bytes=0-127', 0, 127),
            ('bytes=65536-131071', 65536, 131071),
            ('bytes=199900-', 199900, len(payload) - 1),
            ('bytes=-64', len(payload) - 64, len(payload) - 1),
        ]:
            st206, h206, b206 = self._request(qpath, headers={'Range': rng})
            self.assertEqual(st206, 206, rng)
            self.assertEqual(b206, payload[s:e + 1], rng)
            self.assertEqual(h206.get('Content-Range'), f'bytes {s}-{e}/{len(payload)}')

        # 4. Invalid byte ranges return 416
        for bad_rng in ['bytes=9999999-', 'bytes=100-20', 'bytes=-0', 'bytes=-', 'bytes=0-1,4-5']:
            st416, h416, b416 = self._request(qpath, headers={'Range': bad_rng})
            self.assertEqual((st416, b416), (416, b''), bad_rng)
            self.assertEqual(h416.get('Content-Range'), f'bytes */{len(payload)}')

    def test_incremental_pdf_meta_save_and_atomic_rollback(self):
        node_bin, _, _ = _locate_node_and_playwright()
        if not node_bin:
            self.skipTest('Node runtime not available')

        pdf_stm = self.temp_root / 'stm.pdf'
        pdf_tbl = self.temp_root / 'tbl.pdf'
        gen_script = r"""
        const fs = require('node:fs');
        const { PDFDocument, StandardFonts } = require('./static/lib/pdf-lib.min.js');
        (async () => {
            for (const [target, useObjStm] of [[process.argv[1], true], [process.argv[2], false]]) {
                const doc = await PDFDocument.create();
                doc.setTitle('Linear Algebra Done Right');
                const font = await doc.embedFont(StandardFonts.Helvetica);
                for (let i = 0; i < 6; i++) {
                    doc.addPage([595, 842]).drawText('Page ' + (i + 1), { x: 50, y: 740, font, size: 18 });
                }
                fs.writeFileSync(target, Buffer.from(await doc.save({ useObjectStreams: useObjStm })));
            }
        })();
        """
        subprocess.run([str(node_bin), '-e', gen_script, str(pdf_stm), str(pdf_tbl)], cwd=str(ROOT), check=True)

        fp = 'fedcba9876543210fedcba9876543210'
        for target in (pdf_stm, pdf_tbl):
            initial = pdf_meta_service.read_pdf_tail_meta(str(target))
            self.assertFalse(initial['complete'])
            stale = initial['etag']
            self.assertTrue(pdf_meta_service.remember_local_fingerprint(str(target), fp, stale))
            self.assertTrue(pdf_meta_service.read_pdf_tail_meta(str(target))['complete'])
            original_bytes = target.read_bytes()
            sizes = []
            for idx in range(4):
                ann = json.dumps({'1': [{'id': f'hl-{idx}', 'type': 'highlight', 'text': '定理 2.1'}]})
                body = json.dumps({
                    'path': str(target),
                    'fingerprint': fp,
                    'annotations': ann,
                    'pageGrids': '{}',
                }).encode('utf-8')
                st, _, raw = self._request(
                    '/api/save-pdf-meta',
                    method='POST',
                    data=body,
                    headers={'Content-Type': 'application/json'},
                )
                self.assertEqual(st, 200)
                resp = json.loads(raw.decode('utf-8'))
                self.assertTrue(resp['ok'] and resp.get('incremental'))
                sizes.append(target.stat().st_size)

            # Repeated saves with equal-size payload must replace tail revision in-place (zero bloat)
            self.assertEqual(sizes[0], sizes[1])
            self.assertEqual(sizes[1], sizes[2])
            self.assertEqual(sizes[2], sizes[3])

            # Tail metadata GET endpoint reads back without full-file parse
            meta_url = '/api/pdf-meta?path=' + urllib.parse.quote(str(target), safe='')
            mst, _, mraw = self._request(meta_url)
            self.assertEqual(mst, 200)
            mdata = json.loads(mraw.decode('utf-8'))
            self.assertTrue(mdata['ok'] and mdata['complete'])
            self.assertEqual(mdata['fingerprint'], fp)
            self.assertEqual(mdata['annotations']['1'][0]['id'], 'hl-3')

            # A late encoder must never replace the other window's commit.
            expected = target.read_bytes()
            for endpoint, payload in [
                ('/api/save-pdf-meta', json.dumps({'path': str(target), 'expectedEtag': stale}).encode()),
                ('/api/save-file?path=' + urllib.parse.quote(str(target), safe=''), original_bytes)
            ]:
                status, _, _ = self._request(endpoint, method='POST', data=payload, headers={'If-Match': stale})
                self.assertEqual(status, 409)
                self.assertEqual(target.read_bytes(), expected)
            self.assertFalse(pdf_meta_service.remember_local_fingerprint(str(target), 'a' * 32, stale))
            with patch.object(pdf_meta_service, '_META_CACHE_MAX_BYTES', 128):
                pdf_meta_service.invalidate_meta(target)
                pdf_meta_service.read_pdf_tail_meta(str(target))
                self.assertFalse(any(k[0] == os.path.normcase(str(target)) for k in pdf_meta_service._META_MEM_CACHE))

            # Failed os.replace preserves previous file intact with zero leftover temp files
            before_bytes = target.read_bytes()
            with patch.object(server.os, 'replace', side_effect=PermissionError('locked')):
                err_st, _, _ = self._request(
                    '/api/save-pdf-meta',
                    method='POST',
                    data=json.dumps({
                        'path': str(target),
                        'fingerprint': fp,
                        'annotations': '{"1":[]}',
                        'pageGrids': '{}',
                    }).encode('utf-8'),
                    headers={'Content-Type': 'application/json'},
                )
            self.assertEqual(err_st, 500)
            self.assertEqual(target.read_bytes(), before_bytes)
            self.assertEqual(list(self.temp_root.glob('.reader-save-*')), [])

    def test_large_annotation_incremental_saves_never_bloat_and_auto_compact_legacy_chains(self):
        # 1. Verify C-accelerated _extract_balanced_dict edge cases (hex touching `>>`, escaped newline)
        inner, _, _ = pdf_meta_service._extract_balanced_dict(b'<< /A <7b7d>>>')
        self.assertEqual(inner, b' /A <7b7d>')
        inner2, _, _ = pdf_meta_service._extract_balanced_dict(b'<< /Title (a \\)\n\\\n (b)) /X 1 >>')
        self.assertEqual(inner2, b' /Title (a \\)\n\\\n (b)) /X 1 ')

        node_bin, _, _ = _locate_node_and_playwright()
        if not node_bin:
            self.skipTest('Node runtime not available')

        pdf_stm = self.temp_root / 'large-stm.pdf'
        pdf_tbl = self.temp_root / 'large-tbl.pdf'
        gen_script = r"""
        const fs = require('node:fs');
        const { PDFDocument, StandardFonts } = require('./static/lib/pdf-lib.min.js');
        (async () => {
            for (const [target, useObjStm] of [[process.argv[1], true], [process.argv[2], false]]) {
                const doc = await PDFDocument.create();
                doc.setTitle('Classical Field Theory');
                const font = await doc.embedFont(StandardFonts.Helvetica);
                for (let i = 0; i < 4; i++) {
                    doc.addPage([595, 842]).drawText('Page ' + (i + 1), { x: 50, y: 740, font, size: 16 });
                }
                fs.writeFileSync(target, Buffer.from(await doc.save({ useObjectStreams: useObjStm })));
            }
        })();
        """
        subprocess.run([str(node_bin), '-e', gen_script, str(pdf_stm), str(pdf_tbl)], cwd=str(ROOT), check=True)

        fp = '0123456789abcdef0123456789abcdef'
        # > 60 KB UTF-8 JSON -> > 120 KiB hex (well past the old 64 KiB tail window!)
        big_padding = 'Lagrangian density L(phi, d_mu phi) ' * 1800

        for target in (pdf_stm, pdf_tbl):
            sizes = []
            for idx in range(5):
                ann = json.dumps({
                    '1': [{'id': f'big-{idx}', 'type': 'note', 'text': f'rev-{idx}:' + big_padding}]
                }, ensure_ascii=False)
                body = json.dumps({
                    'path': str(target),
                    'fingerprint': fp,
                    'annotations': ann,
                    'pageGrids': '{}',
                }).encode('utf-8')
                st, _, raw = self._request(
                    '/api/save-pdf-meta',
                    method='POST',
                    data=body,
                    headers={'Content-Type': 'application/json'},
                )
                self.assertEqual(st, 200)
                resp = json.loads(raw.decode('utf-8'))
                self.assertTrue(resp['ok'] and resp.get('incremental'))
                self.assertEqual(resp['bytes'], target.stat().st_size)
                self.assertTrue(resp.get('etag'))
                sizes.append(target.stat().st_size)

            # All 5 saves with >120 KiB hex payloads MUST stay identical in size (zero bloat)
            self.assertEqual(len(set(sizes)), 1, f'File bloated across saves: {sizes}')
            raw_pdf = target.read_bytes()
            self.assertEqual(len(re.findall(rb'%ReaderProIncRev\s+\d+\s+\d+', raw_pdf)), 1)
            self.assertEqual(len(re.findall(rb'%%EOF', raw_pdf)), 2)

            # Simulate a legacy bloated PDF with 4 stacked %ReaderProIncRev revisions
            for extra in range(3):
                with open(target, 'rb') as src:
                    cur_sz = os.fstat(src.fileno()).st_size
                    cur_xref, _ = pdf_meta_service._find_last_startxref(src, cur_sz)
                    cur_sec = pdf_meta_service._parse_xref_at(src, cur_xref, cur_sz)
                    ann_extra = json.dumps({
                        '1': [{'id': f'stacked-{extra}', 'type': 'note', 'text': f'stack-{extra}:' + big_padding}]
                    }, ensure_ascii=False).encode('utf-8').hex().encode('ascii')
                    info_inner = (
                        b'/Title (Classical Field Theory)\n'
                        + b'/ReaderProAnnos <' + ann_extra + b'>\n'
                        + b'/ReaderProFp <' + fp.encode('ascii') + b'>'
                    )
                    id_clause = pdf_meta_service._extract_trailer_clause(cur_sec['dict'], b'ID')
                    tail_payload = pdf_meta_service._build_inc_rev_tail(
                        src, cur_sz, cur_xref, cur_sec, info_inner, id_clause
                    )
                with open(target, 'ab') as dst:
                    dst.write(tail_payload)

            bloated_size = target.stat().st_size
            self.assertEqual(len(re.findall(rb'%ReaderProIncRev\s+\d+\s+\d+', target.read_bytes())), 4)
            self.assertGreater(bloated_size, sizes[0] * 3)

            # HEAD /api/read-file MUST auto-compact all 4 stacked revisions down to 1 before returning Content-Length
            qpath = '/api/read-file?path=' + urllib.parse.quote(str(target), safe='')
            hst, hhdrs, hbody = self._request(qpath, method='HEAD')
            self.assertEqual((hst, hbody), (200, b''))
            compacted_size = target.stat().st_size
            self.assertEqual(int(hhdrs['Content-Length']), compacted_size)
            self.assertLess(compacted_size, bloated_size // 2)
            self.assertEqual(len(re.findall(rb'%ReaderProIncRev\s+\d+\s+\d+', target.read_bytes())), 1)

            # Latest stacked revision's annotations and metadata MUST be preserved 100% losslessly
            meta = pdf_meta_service.read_pdf_tail_meta(str(target))
            self.assertTrue(meta['ok'] and meta['complete'])
            self.assertEqual(meta['fingerprint'], fp)
            self.assertEqual(meta['annotations']['1'][0]['id'], 'stacked-2')

            # Third-party non-ReaderPro incremental revision appended after %ReaderProIncRev MUST NOT be stripped
            with open(target, 'rb') as src:
                cur_sz = os.fstat(src.fileno()).st_size
                cur_xref, _ = pdf_meta_service._find_last_startxref(src, cur_sz)
                cur_sec = pdf_meta_service._parse_xref_at(src, cur_xref, cur_sz)
                sz_m = re.search(rb'/Size\s+(\d+)\b', cur_sec['dict'])
                root_cl = pdf_meta_service._extract_trailer_clause(cur_sec['dict'], b'Root')
                info_m = re.search(rb'/Info\s+(\d+)\s+(\d+)\s+R\b', cur_sec['dict'])
                ext_obj_num = int(sz_m.group(1))
                ext_obj_off = cur_sz
                ext_obj = f'{ext_obj_num} 0 obj\n<< /ThirdPartyTag (keep-me) >>\nendobj\n'.encode('ascii')
                ext_xref_off = ext_obj_off + len(ext_obj)
                ext_rev = (
                    ext_obj
                    + f'xref\n{ext_obj_num} 1\n{ext_obj_off:010d} 00000 n \n'.encode('ascii')
                    + b'trailer\n<< '
                    + f'/Size {ext_obj_num + 1} '.encode('ascii')
                    + root_cl + b' '
                    + f'/Info {info_m.group(1).decode()} 0 R /Prev {cur_xref}'.encode('ascii')
                    + b' >>\n'
                    + f'startxref\n{ext_xref_off}\n%%EOF\n'.encode('ascii')
                )
            with open(target, 'ab') as dst:
                dst.write(ext_rev)
            size_with_third_party = target.stat().st_size

            # Compact check must leave third-party revision completely intact
            cmp_res = pdf_meta_service.compact_stacked_inc_revs_if_needed(str(target))
            self.assertFalse(cmp_res.get('compacted'))
            self.assertEqual(target.stat().st_size, size_with_third_party)

            # Subsequent ReaderPro save must preserve the third-party object byte-for-byte
            res_after_ext = pdf_meta_service.save_pdf_meta_incremental(
                str(target), json.dumps({'1': [{'id': 'after-ext', 'type': 'note', 'text': 'ok'}]}), '{}', fp
            )
            self.assertTrue(res_after_ext['ok'])
            self.assertIn(b'/ThirdPartyTag (keep-me)', target.read_bytes())

    def test_http11_keep_alive_reuses_connection_for_range_chunks(self):
        pdf_file = self.temp_root / 'keepalive.pdf'
        payload = b'%PDF-1.7\n' + bytes((i % 251 for i in range(300_000))) + b'\n%%EOF\n'
        pdf_file.write_bytes(payload)
        qpath = '/api/read-file?path=' + urllib.parse.quote(str(pdf_file), safe='')

        conn = http.client.HTTPConnection('127.0.0.1', self.httpd.server_port, timeout=10)
        try:
            conn.request('HEAD', qpath)
            r0 = conn.getresponse()
            r0.read()
            self.assertEqual(r0.status, 200)
            self.assertEqual(r0.version, 11)
            local_port = conn.sock.getsockname()[1]

            for rng, s, e in [
                ('bytes=0-65535', 0, 65535),
                ('bytes=65536-131071', 65536, 131071),
                ('bytes=131072-196607', 131072, 196607),
            ]:
                conn.request('GET', qpath, headers={'Range': rng})
                resp = conn.getresponse()
                data = resp.read()
                self.assertEqual(resp.status, 206)
                self.assertEqual(resp.version, 11)
                self.assertEqual(data, payload[s:e + 1])
                self.assertIsNotNone(conn.sock)
                self.assertEqual(conn.sock.getsockname()[1], local_port, 'Expected HTTP/1.1 keep-alive socket reuse')
        finally:
            conn.close()

    def test_e2e_range_open_singleton_worker_fast_reopen_and_space_save(self):
        node_bin, pw_dir, edge_bin = _locate_node_and_playwright()
        if not (node_bin and pw_dir and edge_bin):
            self.skipTest('Playwright / Edge runtime not available')

        script = r"""
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.PW_PATH);
const { PDFDocument, StandardFonts, PDFName } = require(path.join(process.env.ROOT_DIR, 'static/lib/pdf-lib.min.js'));

(async () => {
    const tempDir = process.env.TEMP_DIR;
    const pdfA = path.join(tempDir, 'big-lecture-A.pdf');
    const pdfB = path.join(tempDir, 'big-lecture-B.pdf');

    for (const [target, tag, pageCount] of [[pdfA, 'Course A', 95], [pdfB, 'Course B', 20]]) {
        const doc = await PDFDocument.create();
        doc.setTitle(tag);
        const font = await doc.embedFont(StandardFonts.Helvetica);
        for (let i = 1; i <= pageCount; i++) {
            const p = doc.addPage([595, 842]);
            p.drawText(`${tag} - Page ${i}`, { x: 50, y: 760, font, size: 20 });
            for (let row = 0; row < 28; row++) {
                p.drawText(`Row ${row}: integral_0^1 f(x) dx = F(1) - F(0) [${tag}:${i}:${row}]`, {
                    x: 50, y: 720 - row * 22, font, size: 11
                });
            }
        }
        fs.writeFileSync(target, Buffer.from(await doc.save({ useObjectStreams: false })));
    }

    const browser = await chromium.launch({ executablePath: process.env.EDGE_PATH, headless: true });
    try {
        const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
        let nextPickPath = pdfA;
        const apiCalls = { headRead: 0, rangeRead: 0, fullSave: 0, metaSave: 0, metaGet: 0 };

        await context.addInitScript(() => {
            window.__annoWorkerCreated = 0;
            const OrigWorker = window.Worker;
            window.Worker = function (scriptURL, options) {
                if (String(scriptURL).includes('annotation-worker')) {
                    window.__annoWorkerCreated++;
                }
                return new OrigWorker(scriptURL, options);
            };
            window.Worker.prototype = OrigWorker.prototype;
        });

        await context.route('**/api/pick-file', async route => {
            await route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({
                    ok: true,
                    path: nextPickPath,
                    name: path.basename(nextPickPath),
                }),
            });
        });

        await context.route('**/api/cloud-anno*', route => route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ ok: true, configured: false, enabled: false }),
        }));

        const page = await context.newPage();
        const pageErrors = [];
        page.on('pageerror', e => pageErrors.push(e.message));
        page.on('response', resp => {
            const u = resp.url();
            const m = resp.request().method();
            if (u.includes('/api/read-file')) {
                if (m === 'HEAD') apiCalls.headRead++;
                if (resp.status() === 206) apiCalls.rangeRead++;
            } else if (u.includes('/api/save-file')) {
                apiCalls.fullSave++;
            } else if (u.includes('/api/save-pdf-meta')) {
                apiCalls.metaSave++;
            } else if (u.includes('/api/pdf-meta') && m === 'GET') {
                apiCalls.metaGet++;
            }
        });

        await page.goto(process.env.ORIGIN + '/index.html');
        await page.waitForSelector('#open-btn');

        // 1. Open pdfA via local path -> verify Range streaming & zero full-file JS Blob retention
        nextPickPath = pdfA;
        await page.click('#open-btn');
        await page.waitForFunction(() => state.pdfDoc?.numPages === 95 && state.pagesRendered.has(1));
        await page.evaluate(async () => { await state.annotationsReady; });

        const openStateA = await page.evaluate(() => ({
            fp: state.fingerprint,
            rawIsFile: state.rawFile instanceof File,
            rawHeapBytes: state.rawFile.size,
            hasStreamUrl: Boolean(state.rawFile.__streamUrl),
            blobUrl: state.blobUrl,
            annoWorkers: window.__annoWorkerCreated,
        }));
        assert.equal(openStateA.fp.length, 32);
        assert.equal(openStateA.rawIsFile, true);
        assert.equal(openStateA.rawHeapBytes, 0, 'Stream-opened local PDF must retain 0 raw PDF bytes in JS File object');
        assert.equal(openStateA.hasStreamUrl, true);
        assert.equal(openStateA.blobUrl, null);
        assert.ok(apiCalls.headRead >= 1, 'Expected HEAD /api/read-file probe');
        assert.ok(apiCalls.rangeRead >= 1, 'Expected 206 Partial Content Range requests from PDF.js');
        assert.equal(openStateA.annoWorkers, 1, 'Expected singleton annotation-worker');

        // 2. Test Space-save decoupling:
        //    Add edit, hold Space + active drag -> IndexedDB saves immediately, disk write waits until drag ends!
        await page.evaluate(() => {
            performAction(() => {
                state.annotations[1] = [{
                    id: 'space-decoupled-1',
                    type: 'highlight',
                    color: '#fde047',
                    rects: [{ x: 0.1, y: 0.12, w: 0.35, h: 0.025 }],
                    text: 'Space save test',
                }];
            }, [1]);
        });
        assert.equal(await page.evaluate(() => state.unsavedChanges), true);

        // Press Space and simulate active drag simultaneously
        await page.evaluate(() => {
            window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }));
            state.handDrag.isDragging = true;
        });
        const immediateCheck = await page.evaluate(() => ({
            cursor: els.container.style.cursor,
            metaSavesSoFar: 0,
        }));
        assert.equal(immediateCheck.cursor, 'grab', 'Space must engage grab cursor with zero delay');
        // Even after 550ms while still dragging, physical disk save defers to avoid scroll jank
        await page.waitForTimeout(550);
        assert.equal(apiCalls.metaSave, 0, 'Physical save should defer while handDrag.isDragging is active');

        // Release drag & Space -> debounced incremental save fires automatically via /api/save-pdf-meta
        await page.evaluate(() => {
            state.handDrag.isDragging = false;
            window.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', code: 'Space', bubbles: true }));
        });
        await page.waitForFunction(() => !state.unsavedChanges && !state.isSaving, { timeout: 5000 });
        assert.equal(apiCalls.metaSave, 1, 'Expected incremental /api/save-pdf-meta call');
        assert.equal(apiCalls.fullSave, 0, 'Must NOT upload full PDF binary via /api/save-file');
        assert.equal(await page.evaluate(() => state.rawFile.size), 0, 'Saved local PDF must still retain 0 heap bytes');

        // Verify disk file has embedded ReaderProAnnos & preserved Title
        const savedDocA = await PDFDocument.load(fs.readFileSync(pdfA));
        assert.equal(savedDocA.getTitle(), 'Course A');
        const embeddedA = JSON.parse(
            new TextDecoder().decode(savedDocA.getInfoDict().get(PDFName.of('ReaderProAnnos')).asBytes())
        );
        assert.equal(embeddedA[1][0].id, 'space-decoupled-1');

        // 3. Switch to pdfB, then switch back to pdfA -> verify singleton worker count stays 1
        //    and pdfA re-opens with instant /api/pdf-meta fast path (zero worker re-parse)!
        nextPickPath = pdfB;
        await page.click('#open-btn');
        await page.waitForFunction(() => state.pdfDoc?.numPages === 20 && state.pagesRendered.has(1));
        await page.evaluate(async () => { await state.annotationsReady; });

        // Clear IndexedDB before re-opening pdfA so embedded annotations MUST come from pdfA's incremental /Info!
        await page.evaluate(async () => { await localforage.clear(); });
        nextPickPath = pdfA;
        await page.click('#open-btn');
        await page.waitForFunction(() => state.pdfDoc?.numPages === 95 && state.pagesRendered.has(1));
        await page.evaluate(async () => { await state.annotationsReady; });

        const reopenA = await page.evaluate(() => ({
            fp: state.fingerprint,
            annoIds: (state.annotations[1] || []).map(a => a.id),
            annoWorkers: window.__annoWorkerCreated,
        }));
        assert.equal(reopenA.fp, openStateA.fp, 'Re-opened incremental PDF must keep identical fingerprint');
        assert.deepEqual(reopenA.annoIds, ['space-decoupled-1'], 'Embedded annotations from incremental save must restore cleanly');
        assert.equal(reopenA.annoWorkers, 1, 'Singleton annotation-worker must be reused across all opens and saves');

        // 4. Shrink test on live Range-streamed PDF:
        //    Save a large (>150 KiB hex) annotation, then delete it and save again so file shrinks sharply,
        //    then verify the last page (page 95) still renders cleanly without 416 / Bad end offset!
        await page.evaluate(async () => {
            performAction(() => {
                state.annotations[1] = [{
                    id: 'huge-shrink-test',
                    type: 'note',
                    text: 'X'.repeat(90000),
                }];
            }, [1]);
            await performSave();
        });
        const grownBytes = fs.statSync(pdfA).size;
        assert.ok(grownBytes > 250000, 'Expected file to grow with large annotation');

        await page.evaluate(async () => {
            performAction(() => {
                state.annotations[1] = [{
                    id: 'tiny-after-shrink',
                    type: 'note',
                    text: 'ok',
                }];
            }, [1]);
            await performSave();
        });
        const shrunkBytes = fs.statSync(pdfA).size;
        assert.ok(shrunkBytes < grownBytes - 150000, 'Expected file to shrink after deleting large annotation');

        // Wait briefly for stream hot-swap then fetch & inspect page 95 via live state.pdfDoc
        await page.waitForFunction(() => state.pdfDoc?.numPages === 95, { timeout: 5000 });
        const lastPageText = await page.evaluate(async () => {
            // Ensure any async refreshActiveLocalPdfStream has settled by testing getPage(95)
            await new Promise(r => setTimeout(r, 250));
            const p95 = await state.pdfDoc.getPage(95);
            const tc = await p95.getTextContent();
            p95.cleanup?.();
            return tc.items.map(i => i.str).join(' ');
        });
        assert.ok(lastPageText.includes('Course A - Page 95'), 'Page 95 must remain readable after shrinking live streamed PDF');

        // 5. Verify annotation-worker fast Blob tail read works on a PDF 1.5+ /Type /XRef stream PDF
        //    with >150 KiB /ReaderProAnnos (outside old 128 KiB tail window)
        const pdfLargeStm = path.join(tempDir, 'large-stm-blob.pdf');
        const stmDoc = await PDFDocument.create();
        stmDoc.setTitle('XRef Stream Large Tail');
        const stmFont = await stmDoc.embedFont(StandardFonts.Helvetica);
        stmDoc.addPage([595, 842]).drawText('Stream Test', { x: 50, y: 740, font: stmFont, size: 16 });
        fs.writeFileSync(pdfLargeStm, Buffer.from(await stmDoc.save({ useObjectStreams: true })));
        const saveStmResp = await page.evaluate(async ({ p }) => {
            const r = await fetch('/api/save-pdf-meta', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    path: p,
                    fingerprint: 'abcdef0123456789abcdef0123456789',
                    annotations: JSON.stringify({ '1': [{ id: 'stm-big-1', type: 'note', text: 'Z'.repeat(90000) }] }),
                    pageGrids: '{}',
                }),
            });
            return await r.json();
        }, { p: pdfLargeStm });
        assert.equal(saveStmResp.ok, true);
        const blobBytes = Array.from(fs.readFileSync(pdfLargeStm));
        const workerTailRes = await page.evaluate(async (arr) => {
            const f = new File([new Uint8Array(arr)], 'large-stm-blob.pdf', { type: 'application/pdf' });
            return await window.runAnnotationWorkerTask({ action: 'read', file: f, includeIdentity: true }, { kind: 'read' });
        }, blobBytes);
        assert.equal(workerTailRes.fingerprint, 'abcdef0123456789abcdef0123456789');
        assert.equal(workerTailRes.annotations['1'][0].id, 'stm-big-1');

        assert.deepEqual(pageErrors, []);
        await context.close();
    } finally {
        await browser.close();
    }
})().catch(err => {
    console.error(err);
    process.exit(1);
});
"""
        env = dict(
            os.environ,
            PW_PATH=str(pw_dir),
            ROOT_DIR=str(ROOT),
            EDGE_PATH=str(edge_bin),
            ORIGIN=self.origin,
            TEMP_DIR=str(self.temp_root),
        )
        proc = subprocess.run(
            [str(node_bin), '-e', script],
            cwd=str(ROOT),
            env=env,
            capture_output=True,
            text=True,
            encoding='utf-8',
            timeout=90,
        )
        self.assertEqual(proc.returncode, 0, msg=f'STDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}')


if __name__ == '__main__':
    unittest.main()
