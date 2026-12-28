"""Backend, API Manager, and browser E2E tests for text-block typo checking."""
import copy
import functools
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import api_manager  # noqa: E402
import api_settings as settings  # noqa: E402
import server  # noqa: E402
from app import routes  # noqa: E402


class FakeTypoUpstream(BaseHTTPRequestHandler):
    calls = []
    next_reply = None
    next_status = 200
    overrides = {}

    def log_message(self, *_):
        pass

    def do_POST(self):
        length = int(self.headers.get('Content-Length', 0))
        body = json.loads(self.rfile.read(length).decode('utf-8'))
        self.calls.append({
            'path': self.path,
            'auth': self.headers.get('Authorization'),
            'body': body,
        })
        model = body.get('model', '')
        if model in self.overrides:
            ov = self.overrides[model]
            status = ov.get('status', 200)
            payload = ov['json']
        elif self.next_status != 200:
            status = self.next_status
            payload = {'error': {'message': self.headers.get('Authorization') or 'upstream err'}}
        else:
            status = 200
            content = self.next_reply if self.next_reply is not None else json.dumps({'issues': []}, ensure_ascii=False)
            payload = {
                'model': model or 'deepseek-test',
                'choices': [{'message': {'content': content}, 'finish_reason': 'stop'}],
            }
        raw = json.dumps(payload, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)


class QuietReader(server.PDFReaderHandler):
    def log_message(self, *_):
        pass


class TypoCheckTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='reader-typo-test-')
        self.temp_root = Path(self.temp.name)
        self.config_file = self.temp_root / 'settings.json'
        self.env = patch.dict(os.environ, {'PDF_READER_API_CONFIG': str(self.config_file)})
        self.env.start()

        self.upstream = ThreadingHTTPServer(('127.0.0.1', 0), FakeTypoUpstream)
        self.up_thread = threading.Thread(target=self.upstream.serve_forever, daemon=True)
        self.up_thread.start()
        self.up_url = f'http://127.0.0.1:{self.upstream.server_port}/v1'

        doc = settings.legacy_document()
        for fid, cfg in doc['features'].items():
            cfg.update(
                base_url=self.up_url,
                api_key='test-key-' + fid,
                key_source='',
                model='model-' + fid,
                fallback_model='',
                thinking='omit',
            )
        doc['features']['typo_check'].update(
            base_url=self.up_url,
            api_key='',
            key_source='chat',
            model='DeepSeek-V4.1-Flash',
            fallback_model='deepseek-fallback',
            thinking='disabled',
            prompt=settings.TYPO_CHECK_PROMPT,
        )
        settings.save_document(doc, 'legacy')

        self.reader = ThreadingHTTPServer(
            ('127.0.0.1', 0),
            functools.partial(QuietReader, directory=str(ROOT)),
        )
        self.reader_thread = threading.Thread(target=self.reader.serve_forever, daemon=True)
        self.reader_thread.start()
        self.origin = f'http://127.0.0.1:{self.reader.server_port}'

        self.manager = api_manager.ManagerServer()
        self.manager_thread = threading.Thread(target=self.manager.serve_forever, daemon=True)
        self.manager_thread.start()

        FakeTypoUpstream.calls.clear()
        FakeTypoUpstream.next_reply = None
        FakeTypoUpstream.next_status = 200
        FakeTypoUpstream.overrides.clear()

    def tearDown(self):
        for httpd in (self.reader, self.manager, self.upstream):
            httpd.shutdown()
            httpd.server_close()
        self.env.stop()
        self.temp.cleanup()

    def request(self, path, data=None, manager=False):
        base = self.manager.origin if manager else self.origin
        hdr = {'Content-Type': 'application/json'}
        if manager:
            hdr['X-Manager-Token'] = self.manager.token
        req = urllib.request.Request(
            base + path,
            headers=hdr,
            data=json.dumps(data).encode('utf-8') if data is not None else None,
        )
        try:
            resp = urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req, timeout=10)
        except urllib.error.HTTPError as exc:
            resp = exc
        with resp:
            raw = resp.read()
            return resp.status, json.loads(raw.decode('utf-8')) if raw else {}

    def _find_browser_runtime(self):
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
        return node_bin, playwright_dir, edge

    def test_upgrade_seeds_typo_check_from_chat_and_shares_key(self):
        old_doc = copy.deepcopy(settings.load_document())
        del old_doc['features']['typo_check']
        old_doc['features']['chat'].update(
            base_url='https://api.deepseek.com/v1',
            api_key='chat-secret-123',
            key_source='',
            model='DeepSeek-V4.1-Flash',
            fallback_model='DeepSeek-V4.1-Flash',
            thinking='max',
        )
        upgraded = settings.validate(settings.upgrade(old_doc))
        tc = upgraded['features']['typo_check']
        self.assertEqual(tc['base_url'], 'https://api.deepseek.com/v1')
        self.assertEqual(tc['model'], 'DeepSeek-V4.1-Flash')
        self.assertEqual(tc['fallback_model'], 'DeepSeek-V4.1-Flash')
        self.assertEqual(tc['key_source'], 'chat')
        self.assertEqual(tc['api_key'], '')
        self.assertEqual(tc['thinking'], 'disabled')
        self.assertEqual(settings.api_key_for(upgraded, 'typo_check'), 'chat-secret-123')
        self.assertIn('错别字', tc['prompt'])

        # If chat uses a model that forbids thinking='disabled', upgrade picks a valid thinking mode.
        old_doc2 = copy.deepcopy(old_doc)
        del old_doc2['features']['typo_check']
        old_doc2['features']['chat'].update(model='Kimi-K3.1-Pro', thinking='high')
        upgraded2 = settings.validate(settings.upgrade(old_doc2))
        self.assertEqual(upgraded2['features']['typo_check']['thinking'], 'high')

    def test_api_manager_exposes_and_updates_typo_check(self):
        status, cfg = self.request('/api/config', manager=True)
        self.assertEqual(status, 200)
        self.assertIn('typo_check', cfg['features'])
        self.assertIn('typo_check', cfg['default_prompts'])
        tc = cfg['document']['features']['typo_check']
        self.assertEqual(tc['key_source'], 'chat')
        self.assertEqual(tc['resolved_key'], 'test-key-chat')

        # Clearing prompt previews built-in prompt and saves cleanly.
        draft = cfg['document']
        draft['features']['typo_check']['prompt'] = ''
        status, preview = self.request('/api/prompt-preview', {
            'document': draft,
            'feature': 'typo_check',
        }, manager=True)
        self.assertEqual(status, 200)
        self.assertEqual(preview['text'], settings.TYPO_CHECK_PROMPT)
        self.assertEqual(preview['source'], '内置校对提示词')

        draft['features']['typo_check']['prompt'] = '自定义错别字提示词'
        status, saved = self.request('/api/save', {'document': draft}, manager=True)
        self.assertEqual(status, 200)
        self.assertEqual(saved['document']['features']['typo_check']['prompt'], '自定义错别字提示词')

        # Test connection button in API Manager works for typo_check using shared chat key.
        FakeTypoUpstream.next_reply = '连接成功'
        status, res = self.request('/api/test', {
            'feature': 'typo_check',
            'document': saved['document'],
        }, manager=True)
        self.assertEqual(status, 200)
        self.assertTrue(res['ok'])
        self.assertEqual(FakeTypoUpstream.calls[-1]['auth'], 'Bearer test-key-chat')

    def test_typo_check_endpoint_shared_key_parser_latex_and_utf16(self):
        source = '🔥 算符 $\\mathcal{O} \\mapsto U_g$ 满足经典变幻律，在再这里也有拼写 exampel 和 \\text{变幻}。'
        FakeTypoUpstream.next_reply = '```json\n' + json.dumps({
            'issues': [
                {'wrong': '变幻律', 'suggestion': '变换律', 'context': '满足经典变幻律'},
                {'wrong': '再', 'suggestion': '在', 'context': '在再这里'},
                {'wrong': 'exampel', 'suggestion': 'example', 'context': '拼写 exampel 和'},
                {'wrong': 'cal', 'suggestion': 'call', 'context': ''},  # Should NOT slice inside \mathcal!
                {'wrong': '不存在的词', 'suggestion': '其他', 'context': ''},
            ]
        }, ensure_ascii=False) + '\n```'

        status, res = self.request('/api/typo-check', {'text': source})
        self.assertEqual(status, 200, res)
        self.assertTrue(res['ok'])
        self.assertEqual(FakeTypoUpstream.calls[-1]['auth'], 'Bearer test-key-chat')
        self.assertEqual(FakeTypoUpstream.calls[-1]['body']['model'], 'DeepSeek-V4.1-Flash')
        self.assertEqual(FakeTypoUpstream.calls[-1]['body']['thinking'], {'type': 'disabled'})
        self.assertEqual(FakeTypoUpstream.calls[-1]['body']['reasoning_effort'], 'none')
        self.assertNotIn('tools', FakeTypoUpstream.calls[-1]['body'])

        issues = res['issues']
        self.assertEqual([i['wrong'] for i in issues], ['变幻律', '再', 'exampel'])
        # Verify UTF-16 offsets match JS string indices (🔥 takes 2 UTF-16 code units!)
        u16 = source.encode('utf-16-le')
        for item in issues:
            sliced = u16[item['start'] * 2:item['end'] * 2].decode('utf-16-le')
            self.assertEqual(sliced, item['wrong'])

        # Duplicate occurrences resolved accurately via context.
        dup_source = '这里正常在前面，后面再这里错了。'
        parsed_dup = routes._parse_typo_check_output(
            json.dumps({'issues': [{'wrong': '再', 'suggestion': '在', 'context': '后面再这里'}]}),
            dup_source,
        )
        self.assertEqual(len(parsed_dup), 1)
        self.assertEqual(parsed_dup[0]['start'], dup_source.index('再'))

        # Empty text rejected with 400.
        status, err = self.request('/api/typo-check', {'text': '   \n '})
        self.assertEqual(status, 400)
        self.assertFalse(err['ok'])

        # Malformed LLM output returns 502 instead of falsely reporting 0 typos.
        FakeTypoUpstream.next_reply = '这不是合法的JSON'
        status, err = self.request('/api/typo-check', {'text': '测试文本'})
        self.assertEqual(status, 502)
        self.assertFalse(err['ok'])

        # Fallback retries on 429 overload, does NOT retry on 401 bad key and redacts key.
        FakeTypoUpstream.next_reply = None
        FakeTypoUpstream.overrides['DeepSeek-V4.1-Flash'] = {'status': 429, 'json': {'error': {'message': 'overloaded'}}}
        FakeTypoUpstream.overrides['deepseek-fallback'] = {
            'status': 200,
            'json': {'model': 'deepseek-fallback', 'choices': [{'message': {'content': '{"issues":[]}'}}]},
        }
        status, res = self.request('/api/typo-check', {'text': '正常文本'})
        self.assertEqual(status, 200)
        self.assertEqual(res['model'], 'deepseek-fallback')
        self.assertEqual(res['issues'], [])

        FakeTypoUpstream.overrides['DeepSeek-V4.1-Flash'] = {'status': 401, 'json': {'error': {'message': 'Bearer test-key-chat denied'}}}
        before = len(FakeTypoUpstream.calls)
        status, err = self.request('/api/typo-check', {'text': '正常文本'})
        self.assertEqual(status, 401)
        self.assertEqual(len(FakeTypoUpstream.calls), before + 1)
        self.assertNotIn('test-key-chat', json.dumps(err))

    def test_browser_e2e_typo_check_underlines_dismiss_replace_and_api_manager(self):
        node, playwright_dir, edge = self._find_browser_runtime()

        script = r"""
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.PW_PATH);
const { PDFDocument } = require(path.join(process.env.ROOT_DIR, 'static/lib/pdf-lib.min.js'));

(async () => {
    const pdfPath = path.join(process.env.TEMP_DIR, 'typo-demo.pdf');
    const doc = await PDFDocument.create();
    doc.addPage([600, 840]);
    fs.writeFileSync(pdfPath, Buffer.from(await doc.save()));

    const browser = await chromium.launch({ executablePath: process.env.EDGE_PATH, headless: true });
    try {
        const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
        await context.route('**/api/pick-file', async route => {
            await route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({ ok: true, path: pdfPath, name: 'typo-demo.pdf' }),
            });
        });

        let apiMode = 'two_typos';
        const apiRequests = [];
        await context.route('**/api/typo-check', async route => {
            const reqBody = route.request().postDataJSON();
            apiRequests.push(reqBody);
            if (apiMode === 'clean') {
                await route.fulfill({
                    status: 200,
                    contentType: 'application/json',
                    body: JSON.stringify({ ok: true, model: 'DeepSeek-V4.1-Flash', issues: [] }),
                });
                return;
            }
            const t = reqBody.text || '';
            const issues = [];
            const idx1 = t.indexOf('变幻律');
            if (idx1 !== -1) issues.push({ id: 'typo-1', start: idx1, end: idx1 + 3, wrong: '变幻律', suggestion: '变换律' });
            const idx2 = t.indexOf('exampel');
            if (idx2 !== -1) issues.push({ id: 'typo-2', start: idx2, end: idx2 + 7, wrong: 'exampel', suggestion: 'example' });
            await route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({ ok: true, model: 'DeepSeek-V4.1-Flash', issues }),
            });
        });

        const page = await context.newPage();
        const pageErrors = [];
        page.on('pageerror', err => pageErrors.push(err.message));

        await page.goto(process.env.ORIGIN + '/index.html');
        await page.click('#open-btn');
        await page.waitForFunction(() => state.pdfDoc?.numPages === 1 && state.pagesRendered.has(1));
        await page.evaluate(async () => { await state.annotationsReady; });

        // Add a text block with Chinese + LaTeX + 2 typos and open its edit modal.
        const initialText = '量子化后的基本场算符 $\\hat{\\phi}^i$ 需重现经典变幻律，拼写测试 exampel。';
        await page.evaluate((text) => {
            const anno = {
                id: 'text-typo-1',
                type: 'text',
                x: 0.12,
                y: 0.15,
                color: '#000000',
                text,
            };
            addAnnotation(1, anno);
            renderAnnotations(1, true);
        }, initialText);

        await page.click('.text-annotation[data-id="text-typo-1"]');
        await page.waitForSelector('#note-modal:not(.hidden)');
        await page.waitForSelector('#typo-check-btn:visible');

        // Verify button sits horizontally between 取消 and 复制!
        const positions = await page.evaluate(() => {
            const rCancel = document.getElementById('toggle-edit-btn').getBoundingClientRect();
            const rTypo = document.getElementById('typo-check-btn').getBoundingClientRect();
            const rCopy = document.getElementById('copy-note-btn').getBoundingClientRect();
            return { cancelRight: rCancel.right, typoLeft: rTypo.left, typoRight: rTypo.right, copyLeft: rCopy.left };
        });
        assert(positions.typoLeft >= positions.cancelRight - 1, `typo btn should be right of cancel: ${JSON.stringify(positions)}`);
        assert(positions.typoRight <= positions.copyLeft + 1, `typo btn should be left of copy: ${JSON.stringify(positions)}`);

        // Click 查错 -> underlines appear in backdrop, text block on PDF, and live preview!
        await page.click('#typo-check-btn');
        await page.waitForSelector('#note-typo-backdrop:not([hidden]) .typo-backdrop-mark');
        const checkState = await page.evaluate(() => ({
            btnText: document.getElementById('typo-check-btn').textContent.trim(),
            clearVisible: !document.getElementById('typo-clear-btn').hidden,
            backdropMarks: [...document.querySelectorAll('#note-typo-backdrop .typo-backdrop-mark')].map(el => el.textContent),
            pageMarks: [...document.querySelectorAll('.text-annotation[data-id="text-typo-1"] .typo-underline')].map(el => el.textContent),
            previewMarks: [...document.querySelectorAll('.latex-live-preview .typo-underline')].map(el => el.textContent),
            backdropAlign: (() => {
                const inp = document.getElementById('note-input').getBoundingClientRect();
                const bd = document.getElementById('note-typo-backdrop').getBoundingClientRect();
                return { dx: Math.abs(bd.left - inp.left), dy: Math.abs(bd.top - inp.top) };
            })(),
        }));
        assert.equal(apiRequests.length, 1);
        assert.equal(checkState.btnText, '查错(2)');
        assert.equal(checkState.clearVisible, true);
        assert.deepEqual(checkState.backdropMarks, ['变幻律', 'exampel']);
        assert.deepEqual(checkState.pageMarks, ['变幻律', 'exampel']);
        assert.deepEqual(checkState.previewMarks, ['变幻律', 'exampel']);
        assert(checkState.backdropAlign.dx <= 2 && checkState.backdropAlign.dy <= 2, `backdrop misaligned: ${JSON.stringify(checkState.backdropAlign)}`);

        // 1) Ignore the first typo (user disagrees with AI) via clicking underlined text in preview -> popover -> 忽略!
        await page.click('.latex-live-preview .typo-underline[data-typo-id="typo-1"]');
        await page.waitForSelector('#note-typo-popover:not([hidden])');
        const popText = await page.textContent('#note-typo-popover .typo-pop-label');
        assert(popText.includes('变换律'), `expected suggestion in popover, got ${popText}`);
        await page.click('#note-typo-popover .typo-pop-btn.is-ignore');

        const afterIgnore = await page.evaluate(() => ({
            modalOpen: !document.getElementById('note-modal').classList.contains('hidden'),
            text: document.getElementById('note-input').value,
            btnText: document.getElementById('typo-check-btn').textContent.trim(),
            backdropMarks: [...document.querySelectorAll('#note-typo-backdrop .typo-backdrop-mark')].map(el => el.textContent),
            pageMarks: [...document.querySelectorAll('.text-annotation[data-id="text-typo-1"] .typo-underline')].map(el => el.textContent),
        }));
        assert.equal(afterIgnore.modalOpen, true);
        assert.equal(afterIgnore.text, initialText, 'ignore must NOT alter text');
        assert.equal(afterIgnore.btnText, '查错(1)');
        assert.deepEqual(afterIgnore.backdropMarks, ['exampel']);
        assert.deepEqual(afterIgnore.pageMarks, ['exampel']);

        // 2) Replace the second typo via clicking into textarea -> popover -> 替换!
        await page.evaluate(() => {
            const inp = document.getElementById('note-input');
            const idx = inp.value.indexOf('exampel') + 2;
            inp.focus();
            inp.setSelectionRange(idx, idx);
            inp.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        });
        await page.waitForSelector('#note-typo-popover:not([hidden])');
        await page.click('#note-typo-popover .typo-pop-btn.is-apply');

        const afterReplace = await page.evaluate(() => ({
            text: document.getElementById('note-input').value,
            btnText: document.getElementById('typo-check-btn').textContent.trim(),
            backdropHidden: document.getElementById('note-typo-backdrop').hidden,
            pageMarks: document.querySelectorAll('.text-annotation[data-id="text-typo-1"] .typo-underline').length,
        }));
        assert(afterReplace.text.includes('example') && !afterReplace.text.includes('exampel'));
        assert.equal(afterReplace.btnText, '查错');
        assert.equal(afterReplace.backdropHidden, true);
        assert.equal(afterReplace.pageMarks, 0);

        // 3) Re-run with 2 typos, manually edit the first typo -> auto-dismisses first, keeps second shifted!
        await page.evaluate(() => {
            const inp = document.getElementById('note-input');
            inp.value = '这里有变幻律和 exampel。';
            inp.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await page.click('#typo-check-btn');
        await page.waitForFunction(() => document.getElementById('typo-check-btn').textContent.trim() === '查错(2)');

        // Insert a prefix before both typos -> both stay cleanly aligned!
        await page.evaluate(() => {
            const inp = document.getElementById('note-input');
            inp.value = '前缀：' + inp.value;
            inp.dispatchEvent(new Event('input', { bubbles: true }));
        });
        const afterPrefix = await page.evaluate(() =>
            [...document.querySelectorAll('#note-typo-backdrop .typo-backdrop-mark')].map(el => el.textContent)
        );
        assert.deepEqual(afterPrefix, ['变幻律', 'exampel']);

        // Manually fix '变幻律' -> '变换律' -> first disappears, second stays!
        await page.evaluate(() => {
            const inp = document.getElementById('note-input');
            inp.value = inp.value.replace('变幻律', '变换律');
            inp.dispatchEvent(new Event('input', { bubbles: true }));
        });
        const afterManualFix = await page.evaluate(() =>
            [...document.querySelectorAll('#note-typo-backdrop .typo-backdrop-mark')].map(el => el.textContent)
        );
        assert.deepEqual(afterManualFix, ['exampel']);

        // 4) Clear all remaining underlines with × button!
        await page.click('#typo-clear-btn');
        const afterClear = await page.evaluate(() => ({
            backdropHidden: document.getElementById('note-typo-backdrop').hidden,
            clearHidden: document.getElementById('typo-clear-btn').hidden,
            pageMarks: document.querySelectorAll('.text-annotation[data-id="text-typo-1"] .typo-underline').length,
        }));
        assert.equal(afterClear.backdropHidden, true);
        assert.equal(afterClear.clearHidden, true);
        assert.equal(afterClear.pageMarks, 0);

        // 5) Clean result shows 无错字 flash.
        apiMode = 'clean';
        await page.click('#typo-check-btn');
        await page.waitForFunction(() => document.getElementById('typo-check-btn').textContent.trim() === '无错字');

        // 6) Save modal -> switches to preview mode, hides typo button, no transient fields persisted.
        await page.click('#save-note-btn');
        const afterSave = await page.evaluate(() => ({
            wrapHidden: document.getElementById('typo-check-wrap').hidden,
            savedAnno: serializeAnnotationsClean(state.annotations)[1][0],
        }));
        assert.equal(afterSave.wrapHidden, true);
        assert.equal('typos' in afterSave.savedAnno, false);
        assert.equal('issues' in afterSave.savedAnno, false);

        // 7) API Manager UI shows 文本块错别字检查 with shared chat key.
        const mgrPage = await context.newPage();
        mgrPage.on('pageerror', err => pageErrors.push(err.message));
        await mgrPage.goto(process.env.MANAGER_URL);
        await mgrPage.waitForSelector('button[data-feature="typo_check"]');
        await mgrPage.click('button[data-feature="typo_check"]');
        const mgrState = await mgrPage.evaluate(() => ({
            title: document.getElementById('feature-title').textContent.trim(),
            keySource: document.getElementById('key_source').value,
            apiKeyVal: document.getElementById('api_key').value,
            promptVal: document.getElementById('prompt').value,
        }));
        assert.equal(mgrState.title, '文本块错别字检查');
        assert.equal(mgrState.keySource, 'chat');
        assert.equal(mgrState.apiKeyVal, 'test-key-chat');
        assert(mgrState.promptVal.includes('错别字'));

        assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
    } finally {
        await browser.close();
    }
})();
"""
        env = dict(os.environ)
        env.update({
            'PW_PATH': str(playwright_dir),
            'EDGE_PATH': str(edge),
            'ROOT_DIR': str(ROOT),
            'TEMP_DIR': str(self.temp_root),
            'ORIGIN': self.origin,
            'MANAGER_URL': self.manager.url,
        })
        proc = subprocess.run([str(node), '-e', script], env=env, capture_output=True, text=True, timeout=90)
        if proc.returncode != 0:
            self.fail(f'Browser E2E failed:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}')


if __name__ == '__main__':
    unittest.main()
