"""Comprehensive end-to-end verification for:
1. Page Auto-Grid speed/accuracy optimizations (SSE streaming, band splitting, auto-retry once before alerting)
2. Dictionary clickable English words with page history + top-bar standalone word lookup button
3. Handwriting OCR TikZ commutative diagrams & aligned multi-line mapping normalization + API Manager updates
"""
import functools
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import api_settings as settings  # noqa: E402
import server  # noqa: E402
from airtex import core  # noqa: E402
from tex import latex_ocr  # noqa: E402


class ScriptedUpstream(BaseHTTPRequestHandler):
    calls = []
    mode = 'sse_ok'  # 'sse_ok' | 'fail_once_then_ok' | 'always_fail' | 'dict'
    page_grid_attempts = 0

    def log_message(self, *_):
        pass

    def do_POST(self):
        length = int(self.headers.get('Content-Length', 0))
        body = json.loads(self.rfile.read(length).decode('utf-8'))
        self.calls.append({'path': self.path, 'body': body, 'auth': self.headers.get('Authorization')})

        msgs = body.get('messages') or []
        sys_text = msgs[0].get('content', '') if msgs and isinstance(msgs[0].get('content'), str) else ''

        # Dictionary / translate requests
        if '英汉双语词典' in sys_text or body.get('model') == 'dict-model':
            query = str(msgs[-1].get('content', '')).strip().lower()
            entries = {
                'manifold': {
                    'type': 'word',
                    'word': 'manifold',
                    'phonetic': '/ˈmænɪfoʊld/',
                    'pos': 'n.',
                    'definition_en': 'A topological space that locally resembles Euclidean space.',
                    'definition_zh': '流形；多方面的',
                    'examples': [
                        {'en': 'Every smooth manifold admits a Riemannian metric.', 'zh': '每个光滑流形都容许一个黎曼度量。'}
                    ],
                },
                'topological': {
                    'type': 'word',
                    'word': 'topological',
                    'phonetic': '/ˌtɒpəˈlɒdʒɪkəl/',
                    'pos': 'adj.',
                    'definition_en': 'Relating to continuity and spatial properties preserved under deformation.',
                    'definition_zh': '拓扑的',
                    'examples': [
                        {'en': 'Homeomorphisms preserve topological invariants.', 'zh': '同胚保持拓扑不变量。'}
                    ],
                },
                'smooth': {
                    'type': 'word',
                    'word': 'smooth',
                    'phonetic': '/smuːð/',
                    'pos': 'adj.',
                    'definition_en': 'Infinitely differentiable without sharp corners.',
                    'definition_zh': '光滑的；平滑的',
                    'examples': [
                        {'en': 'Consider a smooth map between manifolds.', 'zh': '考虑流形之间的光滑映射。'}
                    ],
                },
            }
            entry = entries.get(query, {
                'type': 'word',
                'word': query or 'word',
                'phonetic': '/wɜːrd/',
                'pos': 'n.',
                'definition_en': f'Test definition for {query} with continuity.',
                'definition_zh': f'{query} 的中文释义',
                'examples': [{'en': f'This example uses {query} cleanly.', 'zh': '示例中文翻译。'}],
            })
            payload = {
                'model': body.get('model', 'dict-model'),
                'choices': [{'message': {'content': json.dumps(entry, ensure_ascii=False)}, 'finish_reason': 'stop'}],
            }
            raw = json.dumps(payload).encode('utf-8')
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
            return

        # Page-grid requests
        ScriptedUpstream.page_grid_attempts += 1
        if ScriptedUpstream.mode == 'always_fail':
            raw = json.dumps({'error': {'message': 'simulated timeout'}}).encode('utf-8')
            self.send_response(504)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
            return

        if ScriptedUpstream.mode == 'fail_once_then_ok' and ScriptedUpstream.page_grid_attempts == 1:
            raw = json.dumps({'error': {'message': 'transient upstream timeout'}}).encode('utf-8')
            self.send_response(502)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
            return

        # Extract requested line count from prompt
        import re
        user_content = msgs[0].get('content', [])
        prompt_text = user_content[0].get('text', '') if isinstance(user_content, list) else str(user_content)
        m = re.search(r'已标出\s*(\d+)\s*个待识别文字行框', prompt_text)
        n_lines = int(m.group(1)) if m else 3
        lines = [f'[{i}] LineWord{i} alpha β' for i in range(1, n_lines + 1)]
        reply = '\n'.join(lines)

        if body.get('stream'):
            # Stream in multiple SSE chunks to verify backend SSE assembly
            chunks = [
                'data: ' + json.dumps({'choices': [{'delta': {'reasoning_content': 'fast ocr'}}]}) + '\n\n',
                'data: ' + json.dumps({'choices': [{'delta': {'content': reply[:len(reply) // 2]}}]}) + '\n\n',
                'data: ' + json.dumps({'choices': [{'delta': {'content': reply[len(reply) // 2:]}, 'finish_reason': 'stop'}]}) + '\n\n',
                'data: [DONE]\n\n',
            ]
            raw = ''.join(chunks).encode('utf-8')
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream; charset=utf-8')
            self.send_header('Content-Length', str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
        else:
            payload = {
                'model': body.get('model', 'grid-model'),
                'choices': [{'message': {'content': reply}, 'finish_reason': 'stop'}],
            }
            raw = json.dumps(payload).encode('utf-8')
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)


class QuietReader(server.PDFReaderHandler):
    def log_message(self, *_):
        pass


class OptimizationTests(unittest.TestCase):
    def test_handwriting_tikz_and_aligned_normalization_and_prompts(self):
        # 1. Verify prompts across all recognition modules & API Manager defaults
        pc_prompt = core.build_prompt({}, core.MODE_PC)
        phone_prompt = core.build_prompt({}, core.MODE_PHONE)
        wb_prompt = settings.WHITEBOARD_PROMPT
        img_prompt = latex_ocr.DEFAULT_CONFIG['prompt']
        for name, prompt in [
            ('pc', pc_prompt),
            ('phone', phone_prompt),
            ('whiteboard', wb_prompt),
            ('image', img_prompt),
        ]:
            with self.subTest(prompt=name):
                self.assertIn('tikzcd', prompt)
                self.assertIn('tikzpicture', prompt)
                self.assertIn('aligned', prompt)
                self.assertIn('\\mapsto', prompt)
                self.assertIn('严禁拆成多个连续', prompt)

        # 2. Verify .api-manager/settings.example.json stays in sync without personal keys
        example_settings = json.loads((ROOT / '.api-manager' / 'settings.example.json').read_text(encoding='utf-8-sig'))
        self.assertIn('tikzcd', example_settings['features']['formula_whiteboard']['prompt'])
        self.assertIn('tikzcd', example_settings['features']['formula_image']['prompt'])
        self.assertIn('aligned', example_settings['features']['formula_whiteboard']['prompt'])
        self.assertIn('水平分片', example_settings['features']['page_grid']['prompt'])
        for fid, cfg in example_settings['features'].items():
            self.assertEqual(cfg['api_key'], '', f'{fid} must keep empty api_key in example settings')

        # 3. Verify TikZ preservation & unwrapping in both formula & paragraph modes
        tikzcd = (
            '\\begin{tikzcd}\n'
            'A \\arrow[r, "f"] \\arrow[d, "g"\'] & B \\arrow[d, "h"] \\\\\n'
            'C \\arrow[r, "k"\'] & D\n'
            '\\end{tikzcd}'
        )
        self.assertFalse(core.is_empty_result(tikzcd))
        self.assertEqual(latex_ocr.normalize_delimiters(latex_ocr.clean_code(f'```tikz\n{tikzcd}\n```')), tikzcd)
        self.assertEqual(latex_ocr.normalize_delimiters(f'$${tikzcd}$$'), tikzcd)
        self.assertEqual(latex_ocr.normalize_delimiters(f'\\[{tikzcd}\\]'), tikzcd)

        # Mixed Chinese text + tikzcd + aligned mapping in whiteboard paragraph mode
        mixed = (
            '考虑交换图：\n'
            f'```tikz\n{tikzcd}\n```\n'
            '定义映射：\n'
            '\\begin{align*}\n'
            'f : X &\\to Y \\\\\n'
            'x &\\mapsto y\n'
            '\\end{align*}\n'
            '显然成立。\\\\\n'
        )
        cleaned = latex_ocr.normalize_paragraph(latex_ocr.clean_code(mixed))
        self.assertIn(tikzcd, cleaned)
        self.assertNotIn('```tikz', cleaned)
        self.assertIn('$$\\begin{aligned}\nf : X &\\to Y \\\\\nx &\\mapsto y\n\\end{aligned}$$', cleaned)
        self.assertTrue(cleaned.endswith('显然成立。'))

        # Bare align in formula mode becomes $$\begin{aligned}...\end{aligned}$$
        bare_align = '\\begin{align}\nf : X &\\to Y \\\\\nx &\\mapsto y\n\\end{align}'
        self.assertEqual(
            latex_ocr.normalize_delimiters(bare_align),
            '$$\\begin{aligned}\nf : X &\\to Y \\\\\nx &\\mapsto y\n\\end{aligned}$$',
        )

    def test_page_grid_parser_tolerates_markdown_and_fullwidth_brackets(self):
        from app import routes
        raw = (
            '```text\n'
            '- **[1]** First line\n'
            '【2】 Second line α ≤ β\n'
            '\\[3\\] Third line\n'
            '```'
        )
        lines, boxes = routes._parse_page_grid_output(raw)
        self.assertEqual(lines, {'1': 'First line', '2': 'Second line α ≤ β', '3': 'Third line'})
        self.assertEqual(boxes, [])

    def test_browser_dictionary_history_standalone_and_page_grid_retry_and_bands(self):
        node_bin = os.environ.get('READER_TEST_NODE') or shutil.which('node')
        node_modules = Path(os.environ.get('READER_TEST_NODE_MODULES') or (ROOT / 'node_modules'))
        playwright_dir = node_modules / 'playwright'
        env_browser = os.environ.get('READER_TEST_BROWSER')
        edge_candidates = [
            Path(env_browser) if env_browser else None,
            Path(r'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'),
            Path(r'C:\Program Files\Microsoft\Edge\Application\msedge.exe'),
            Path(shutil.which('msedge') or '') if shutil.which('msedge') else None,
        ]
        edge = next((c for c in edge_candidates if c and c.exists()), None)
        if not (node_bin and playwright_dir.exists() and edge):
            self.skipTest('Node / Playwright / Edge runtime not available')
        node = Path(node_bin)

        with tempfile.TemporaryDirectory(prefix='reader-opt-test-') as temp_dir:
            temp_root = Path(temp_dir)
            config_file = temp_root / 'settings.json'

            upstream = ThreadingHTTPServer(('127.0.0.1', 0), ScriptedUpstream)
            up_thread = threading.Thread(target=upstream.serve_forever, daemon=True)
            up_thread.start()
            up_url = f'http://127.0.0.1:{upstream.server_port}/v1'

            with patch.dict(os.environ, {'PDF_READER_API_CONFIG': str(config_file)}):
                doc = settings.legacy_document()
                for fid in ('dictionary', 'translation', 'formula_image', 'page_grid'):
                    doc['features'][fid].update(
                        base_url=up_url,
                        api_key='opt-test-key',
                        key_source='',
                        model='dict-model' if fid == 'dictionary' else 'grid-model',
                        fallback_model='',
                        thinking='omit',
                    )
                settings.save_document(doc, 'legacy')

                httpd = ThreadingHTTPServer(
                    ('127.0.0.1', 0),
                    functools.partial(QuietReader, directory=str(ROOT)),
                )
                thread = threading.Thread(target=httpd.serve_forever, daemon=True)
                thread.start()
                origin = f'http://127.0.0.1:{httpd.server_port}'

                script = r"""
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { chromium } = require(process.env.PW_PATH);
const { PDFDocument } = require(path.join(process.env.ROOT_DIR, 'static/lib/pdf-lib.min.js'));

function makeSyntheticScannedPagePng(numLines = 3, w = 600, h = 1100) {
    const lineStep = Math.floor((h - 140) / Math.max(1, numLines));
    const lineH = Math.max(12, Math.min(20, Math.floor(lineStep * 0.55)));
    const lines = [];
    for (let i = 0; i < numLines; i++) {
        const y0 = 60 + i * lineStep;
        lines.push({ y0, y1: y0 + lineH, clusters: [[72, 160], [180, 260], [280, 360]] });
    }
    const rows = [];
    for (let y = 0; y < h; y++) {
        const row = Buffer.alloc(1 + w * 3, 255);
        row[0] = 0;
        for (const ln of lines) {
            if (y >= ln.y0 && y < ln.y1) {
                for (const [x0, x1] of ln.clusters) {
                    for (let x = x0; x < x1; x++) {
                        if ((x - x0) % 5 !== 4 || (y - ln.y0) % 4 === 0) {
                            const off = 1 + x * 3;
                            row[off] = 20; row[off + 1] = 24; row[off + 2] = 30;
                        }
                    }
                }
            }
        }
        rows.push(row);
    }
    function chunk(tag, data) {
        const len = Buffer.alloc(4);
        len.writeUInt32BE(data.length, 0);
        const tagBuf = Buffer.from(tag, 'ascii');
        const crcVal = zlib.crc32(Buffer.concat([tagBuf, data])) >>> 0;
        const crc = Buffer.alloc(4);
        crc.writeUInt32BE(crcVal, 0);
        return Buffer.concat([len, tagBuf, data, crc]);
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
    return Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        chunk('IHDR', ihdr),
        chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))),
        chunk('IEND', Buffer.alloc(0)),
    ]);
}

(async () => {
    const pdfPath = path.join(process.env.TEMP_DIR, 'opt-dense.pdf');
    const doc = await PDFDocument.create();
    const pngImg = await doc.embedPng(makeSyntheticScannedPagePng(26, 600, 1100));
    const p1 = doc.addPage([600, 1100]);
    p1.drawImage(pngImg, { x: 0, y: 0, width: 600, height: 1100 });
    fs.writeFileSync(pdfPath, Buffer.from(await doc.save()));

    const browser = await chromium.launch({ executablePath: process.env.EDGE_PATH, headless: true });
    try {
        const context = await browser.newContext({ viewport: { width: 1400, height: 920 } });
        await context.route('**/api/pick-file', async route => {
            await route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({ ok: true, path: pdfPath, name: 'opt-dense.pdf' }),
            });
        });

        const page = await context.newPage();
        const pageErrors = [];
        const alerts = [];
        page.on('pageerror', e => pageErrors.push(e.message));
        page.on('dialog', async d => { alerts.push(d.message()); await d.accept(); });

        await page.goto(process.env.ORIGIN + '/index.html');
        await page.waitForSelector('#dict-trigger-btn');

        // ============================================================
        // Part A: Top-bar #dict-trigger-btn geometry & symmetry
        // ============================================================
        const tabGeom = await page.evaluate(() => {
            // Temporarily show outline trigger to verify exact 3-tab symmetry
            const o = document.getElementById('outline-trigger-btn');
            const d = document.getElementById('dict-trigger-btn');
            const t = document.getElementById('time-trigger-btn');
            const wasHidden = o.classList.contains('hidden');
            o.classList.remove('hidden');
            const dr = d.getBoundingClientRect();
            const or = o.getBoundingClientRect();
            const tr = t.getBoundingClientRect();
            if (wasHidden) o.classList.add('hidden');
            return { dr, or, tr };
        });
        assert.ok(tabGeom.dr.right < tabGeom.or.left, 'Dict trigger must sit to the left of outline trigger');
        assert.ok(Math.abs(tabGeom.dr.height - tabGeom.tr.height) <= 0.5, 'Dict trigger height must match time trigger');
        assert.ok(Math.abs(tabGeom.dr.width - tabGeom.tr.width) <= 1, 'Dict trigger width must match time trigger');
        assert.ok(Math.abs(tabGeom.dr.top - tabGeom.tr.top) <= 0.5, 'Dict trigger top must align with time trigger');
        const leftGap = tabGeom.or.left - tabGeom.dr.right;
        const rightGap = tabGeom.tr.left - tabGeom.or.right;
        assert.ok(Math.abs(leftGap - rightGap) <= 1.5, `Left/right gaps must be symmetric: left=${leftGap}, right=${rightGap}`);

        // ============================================================
        // Part B: Standalone word lookup, shortcut isolation, clickable English words & history
        // ============================================================
        let translateCalls = 0;
        page.on('request', req => { if (req.url().endsWith('/api/translate')) translateCalls++; });

        await page.click('#dict-trigger-btn');
        await page.waitForFunction(() => document.getElementById('dict-panel').style.display === 'flex');
        assert.equal(await page.locator('#dict-search-bar').isVisible(), true);
        assert.equal(await page.evaluate(() => document.activeElement?.id), 'dict-search-input');

        // Typing shortcuts inside #dict-search-input must not collapse toolbar or toggle tools
        await page.keyboard.type('manifold');
        assert.equal(await page.evaluate(() => document.body.classList.contains('toolbar-collapsed')), false);
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => document.getElementById('dict-panel-body').textContent.includes('Euclidean'));
        assert.equal(translateCalls, 1);
        assert.equal(await page.locator('#dict-nav-group').isHidden(), true, 'Single page hides nav controls');

        // Take a screenshot of the top bar + standalone dictionary panel for visual review
        fs.mkdirSync(path.join(process.env.ROOT_DIR, 'tests', 'results'), { recursive: true });
        await page.screenshot({ path: path.join(process.env.ROOT_DIR, 'tests', 'results', 'dict-standalone-verify.png') });

        // Clicking hidden Chinese spoiler reveals it without navigating
        const hiddenSpoiler = page.locator('#dict-panel-body .dict-def-zh .dict-spoiler');
        assert.equal(await hiddenSpoiler.evaluate(el => el.classList.contains('is-hidden')), true);
        await hiddenSpoiler.click();
        assert.equal(await hiddenSpoiler.evaluate(el => el.classList.contains('is-hidden')), false);
        assert.equal(translateCalls, 1, 'Spoiler reveal click must not trigger lookup');

        // Click an English word ("topological") inside definition -> navigates to page 2/2
        await page.locator('#dict-panel-body .dict-def-en .dict-clickable-word', { hasText: /^topological$/ }).click();
        await page.waitForFunction(() => document.getElementById('dict-panel-body').textContent.includes('Homeomorphisms'));
        assert.equal(translateCalls, 2);
        assert.equal(await page.locator('#dict-nav-group').isVisible(), true);
        assert.equal(await page.textContent('#dict-panel-page-info'), '2/2');
        assert.equal(await page.locator('#dict-panel-back').isDisabled(), false);
        assert.equal(await page.locator('#dict-panel-forward').isDisabled(), true);

        // Click Back -> returns instantly to page 1/2 from cache (no extra /api/translate call)
        await page.click('#dict-panel-back');
        await page.waitForFunction(() => document.getElementById('dict-panel-body').textContent.includes('Euclidean'));
        assert.equal(translateCalls, 2, 'Going back must use cached page without extra API call');
        assert.equal(await page.textContent('#dict-panel-page-info'), '1/2');
        assert.equal(await page.locator('#dict-panel-back').isDisabled(), true);
        assert.equal(await page.locator('#dict-panel-forward').isDisabled(), false);

        // Click Forward -> returns to page 2/2 from cache
        await page.click('#dict-panel-forward');
        await page.waitForFunction(() => document.getElementById('dict-panel-body').textContent.includes('Homeomorphisms'));
        assert.equal(translateCalls, 2);
        assert.equal(await page.textContent('#dict-panel-page-info'), '2/2');

        // Go back to page 1 and click a different word ("smooth") -> branches history to new 2/2
        await page.click('#dict-panel-back');
        await page.locator('#dict-panel-body .dict-ex-en .dict-clickable-word', { hasText: /^smooth$/ }).click();
        await page.waitForFunction(() => document.getElementById('dict-panel-body').textContent.includes('Infinitely differentiable'));
        assert.equal(translateCalls, 3);
        assert.equal(await page.textContent('#dict-panel-page-info'), '2/2');
        assert.equal(await page.locator('#dict-panel-forward').isDisabled(), true);

        // Toggle closed via #dict-trigger-btn
        await page.click('#dict-trigger-btn');
        assert.equal(await page.evaluate(() => document.getElementById('dict-panel').style.display), 'none');

        // ============================================================
        // Part C: Dense-page Auto-Grid (SSE streaming + 2-band split + auto-retry once)
        // ============================================================
        await page.click('#open-btn');
        await page.waitForFunction(() => state.pdfDoc?.numPages === 1 && state.pagesRendered.has(1));
        await page.evaluate(async () => { await state.annotationsReady; });

        // Test 1: fail_once_then_ok -> 1st band attempt fails, auto-retry succeeds with ZERO alerts!
        await page.click('#auto-grid-btn');
        await page.waitForFunction(() => window.PageAutoGrid?.hasGrid(1) && document.querySelectorAll('#text-layer-1 span').length > 20, null, { timeout: 15000 });
        assert.equal(alerts.length, 0, 'Auto-retry success on 2nd attempt must NOT alert user: ' + alerts.join('; '));

        const gridText = await page.evaluate(() => [...document.querySelectorAll('#text-layer-1 span')].map(s => s.textContent).join(''));
        assert.ok(gridText.includes('LineWord1') && gridText.includes('LineWord12'), 'All bands must merge cleanly into text layer');

        // Test 2: Double failure (stub /api/page-grid to always fail) -> retries once (2 calls per band) and alerts ONCE
        let failCalls = 0;
        await page.route('**/api/page-grid', async route => {
            failCalls++;
            await route.fulfill({
                status: 502,
                contentType: 'application/json',
                body: JSON.stringify({ ok: false, error: 'simulated persistent failure' }),
            });
        });
        await page.evaluate(async () => {
            await window.PageAutoGrid.clearPage(1);
            await window.PageAutoGrid.runPage(1);
        });
        assert.equal(alerts.length, 1, 'Double failure must alert user exactly once');
        assert.ok(alerts[0].includes('连续 2 次失败'), 'Alert must explain 2nd attempt failure: ' + alerts[0]);
        assert.ok(failCalls >= 2, 'Must have attempted at least 2 calls before alerting, got ' + failCalls);
        await page.unroute('**/api/page-grid');

        assert.deepEqual(pageErrors, []);
        console.log('ALL_BROWSER_OPTIMIZATION_CHECKS_PASSED');
    } finally {
        await browser.close();
    }
})();
"""
                ScriptedUpstream.calls.clear()
                ScriptedUpstream.mode = 'fail_once_then_ok'
                ScriptedUpstream.page_grid_attempts = 0
                with tempfile.NamedTemporaryFile('w', suffix='.cjs', dir=str(ROOT / 'tests'), delete=False, encoding='utf-8') as f:
                    f.write(script)
                    script_path = Path(f.name)
                try:
                    env = {
                        **os.environ,
                        'PW_PATH': str(playwright_dir),
                        'EDGE_PATH': str(edge),
                        'ROOT_DIR': str(ROOT),
                        'TEMP_DIR': str(temp_root),
                        'ORIGIN': origin,
                    }
                    proc = subprocess.run(
                        [str(node), str(script_path)],
                        cwd=str(ROOT),
                        env=env,
                        capture_output=True,
                        text=True,
                        encoding='utf-8',
                        timeout=60,
                    )
                    self.assertEqual(proc.returncode, 0, f'Browser test failed:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}')
                    self.assertIn('ALL_BROWSER_OPTIMIZATION_CHECKS_PASSED', proc.stdout)
                    # Dense 26-line page splits into 2 bands + 1 auto-retry on the failed band = 3 upstream page-grid calls
                    self.assertGreaterEqual(ScriptedUpstream.page_grid_attempts, 3)
                    # Verify streaming was requested for page_grid
                    grid_calls = [c for c in ScriptedUpstream.calls if c['body'].get('model') == 'grid-model']
                    self.assertTrue(all(c['body'].get('stream') is True for c in grid_calls))
                finally:
                    if script_path.exists():
                        script_path.unlink()
                    httpd.shutdown()
                    httpd.server_close()
                    thread.join()
                    upstream.shutdown()
                    upstream.server_close()
                    up_thread.join()


if __name__ == '__main__':
    unittest.main()
