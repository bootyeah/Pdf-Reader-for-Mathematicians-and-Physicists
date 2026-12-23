// Regression test: TikZ transient auto-retry, document-open cache reset, and failure-only refresh buttons
// across text annotations, mind map nodes, and AI chat panel.
const assert = require('node:assert/strict');
const path = require('node:path');
const { fixture, startServer, instrument, loadFixture, deps } = require('./reader-performance.cjs');
const { chromium } = require(path.join(deps, 'playwright'));

const SVG_OK = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="60" viewBox="0 0 120 60"><rect x="4" y="4" width="112" height="52" rx="6" fill="#dbeafe" stroke="#2563eb" stroke-width="2"/></svg>';
const SVG_OK_B64 = Buffer.from(SVG_OK).toString('base64');

(async () => {
    const server = await startServer({
        'a.pdf': await fixture('text', 2),
        'b.pdf': await fixture('text', 2)
    });
    let browser;
    const errors = [];
    const tikzRequests = [];

    // Per-tag server behavior simulator
    const counts = new Map();
    const forceSucceed = new Set();

    try {
        browser = await chromium.launch({
            executablePath: process.env.READER_TEST_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
            headless: true
        });
        const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 });
        page.on('pageerror', err => errors.push(String(err)));

        await page.route('**/api/render-tikz', async route => {
            const req = route.request();
            const body = req.postData() || '';
            const headers = req.headers();
            const refresh = headers['x-tikz-refresh'] === '1';
            const tagMatch = /% TAG:([A-Z0-9_]+)/.exec(body);
            const tag = tagMatch ? tagMatch[1] : 'UNKNOWN';
            const n = (counts.get(tag) || 0) + 1;
            counts.set(tag, n);
            tikzRequests.push({ tag, n, refresh, body });

            if (tag === 'TRANSIENT_HTTP' && n === 1) {
                return route.fulfill({
                    status: 500,
                    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Tikz-Retryable': '1' },
                    body: '编译超时（图形过于复杂，或引擎被占用）'
                });
            }
            if (tag === 'TRANSIENT_NET' && n === 1) {
                return route.abort('connectionreset');
            }
            if (tag === 'MANUAL_RETRY' && !refresh) {
                return route.fulfill({
                    status: 500,
                    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Tikz-Retryable': '0' },
                    body: '首次渲染失败（需点击刷新）'
                });
            }
            if (tag === 'SWITCH_DOC' && !forceSucceed.has('SWITCH_DOC')) {
                return route.fulfill({
                    status: 500,
                    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Tikz-Retryable': '0' },
                    body: '旧文档渲染失败'
                });
            }
            if (tag === 'MINDMAP_RETRY' && !refresh) {
                return route.fulfill({
                    status: 500,
                    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Tikz-Retryable': '0' },
                    body: '导图图形首次失败'
                });
            }
            if (tag === 'CHAT_RETRY' && !refresh) {
                return route.fulfill({
                    status: 500,
                    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Tikz-Retryable': '0' },
                    body: '对话图形首次失败'
                });
            }
            return route.fulfill({
                status: 200,
                headers: { 'Content-Type': 'text/plain' },
                body: SVG_OK_B64
            });
        });

        await page.goto(`http://127.0.0.1:${server.address().port}/LOCALPdfReader.html`);
        await instrument(page);
        await loadFixture(page, 'a.pdf');

        // 1. Auto-retry on transient HTTP & network failures; NO refresh button once succeeded
        const makeTex = tag => `\\begin{tikzpicture}\n% TAG:${tag}\n\\draw (0,0) -- (1,1);\n\\end{tikzpicture}`;
        await page.evaluate(({ t1, t2, t3 }) => {
            state.annotations[1] = [
                { id: 'anno-http', type: 'text', x: 0.08, y: 0.08, color: '#000000', text: t1 },
                { id: 'anno-net', type: 'text', x: 0.42, y: 0.08, color: '#000000', text: t2 },
                { id: 'anno-ok', type: 'text', x: 0.72, y: 0.08, color: '#000000', text: t3 }
            ];
            renderAnnotations(1, true);
        }, { t1: makeTex('TRANSIENT_HTTP'), t2: makeTex('TRANSIENT_NET'), t3: makeTex('ALWAYS_OK') });

        await page.waitForFunction(() => {
            const imgs = [...document.querySelectorAll('#annotation-layer-1 .text-annotation img')];
            return imgs.length === 3 && imgs.every(img => img.complete && img.naturalHeight > 0);
        }, null, { timeout: 15000 });

        const afterAutoRetry = await page.evaluate(() => ({
            retryBtns: document.querySelectorAll('#annotation-layer-1 .tikz-retry-btn').length,
            failedBoxes: document.querySelectorAll('#annotation-layer-1 .tikz-render-failed').length
        }));
        assert.deepEqual(afterAutoRetry, { retryBtns: 0, failedBoxes: 0 });
        assert.equal(counts.get('TRANSIENT_HTTP'), 2, 'Transient retryable HTTP error auto-retries once');
        assert.equal(counts.get('TRANSIENT_NET'), 2, 'Transient network abort auto-retries once');
        assert.equal(counts.get('ALWAYS_OK'), 1);
        console.log('PASS transient TikZ failures auto-retry silently and show no refresh button on success');

        // 2. Failure-only refresh button on text annotation: appears ONLY on failure, retries exact same code without opening note modal
        await page.evaluate(code => {
            state.annotations[1].push({ id: 'anno-manual', type: 'text', x: 0.08, y: 0.32, color: '#000000', text: code });
            renderAnnotations(1, true);
        }, makeTex('MANUAL_RETRY'));

        await page.waitForSelector('#annotation-layer-1 .text-annotation[data-id="anno-manual"] .tikz-retry-btn', {
            state: 'visible', timeout: 10000
        });
        const retryBtnBox = await page.locator('#annotation-layer-1 .text-annotation[data-id="anno-manual"] .tikz-retry-btn').boundingBox();
        assert.ok(retryBtnBox && retryBtnBox.width > 20 && retryBtnBox.height > 12, 'Refresh button has visible hit area');
        const beforeRetryModalHidden = await page.evaluate(() => document.getElementById('note-modal').classList.contains('hidden'));
        assert.equal(beforeRetryModalHidden, true);

        await page.locator('#annotation-layer-1 .text-annotation[data-id="anno-manual"] .tikz-retry-btn').click();
        await page.waitForFunction(() => {
            const box = document.querySelector('#annotation-layer-1 .text-annotation[data-id="anno-manual"]');
            const img = box && box.querySelector('img');
            return !!img && img.complete && img.naturalHeight > 0;
        }, null, { timeout: 10000 });

        const afterManualRetry = await page.evaluate(() => ({
            retryBtns: document.querySelectorAll('#annotation-layer-1 .text-annotation[data-id="anno-manual"] .tikz-retry-btn').length,
            failedBoxes: document.querySelectorAll('#annotation-layer-1 .text-annotation[data-id="anno-manual"] .tikz-render-failed').length,
            modalStillHidden: document.getElementById('note-modal').classList.contains('hidden'),
            codeUnchanged: state.annotations[1].find(a => a.id === 'anno-manual').text
        }));
        assert.equal(afterManualRetry.retryBtns, 0, 'Refresh button disappears once rendering succeeds');
        assert.equal(afterManualRetry.failedBoxes, 0);
        assert.equal(afterManualRetry.modalStillHidden, true, 'Clicking refresh must not open the text edit modal');
        assert.equal(afterManualRetry.codeUnchanged, makeTex('MANUAL_RETRY'), 'Code does not need to be altered');
        const manualReqs = tikzRequests.filter(r => r.tag === 'MANUAL_RETRY');
        assert.equal(manualReqs.length, 2);
        assert.equal(manualReqs[0].refresh, false);
        assert.equal(manualReqs[1].refresh, true);
        assert.equal(manualReqs[0].body, manualReqs[1].body, 'Refresh sends the exact same TeX without adding spaces');
        console.log('PASS text annotation failure shows refresh button, retries identical TeX without opening modal, and hides button on success');

        // 3. Reopening/switching PDF clears stale failed cache entries
        await page.evaluate(code => {
            state.annotations[1].push({ id: 'anno-switch', type: 'text', x: 0.08, y: 0.56, color: '#000000', text: code });
            renderAnnotations(1, true);
        }, makeTex('SWITCH_DOC'));
        await page.waitForSelector('#annotation-layer-1 .text-annotation[data-id="anno-switch"] .tikz-retry-btn', { timeout: 10000 });
        forceSucceed.add('SWITCH_DOC');
        await loadFixture(page, 'b.pdf');
        await page.evaluate(code => {
            state.annotations[1] = [{ id: 'anno-switch-b', type: 'text', x: 0.08, y: 0.12, color: '#000000', text: code }];
            renderAnnotations(1, true);
        }, makeTex('SWITCH_DOC'));
        await page.waitForFunction(() => {
            const img = document.querySelector('#annotation-layer-1 .text-annotation[data-id="anno-switch-b"] img');
            return !!img && img.complete && img.naturalHeight > 0;
        }, null, { timeout: 10000 });
        assert.equal(await page.locator('#annotation-layer-1 .tikz-retry-btn').count(), 0);
        console.log('PASS opening a document clears stale failed TikZ cache entries');

        // 4. Mind map failure-only refresh button
        await page.evaluate(code => {
            window.MindMap.toggle(true);
            const root = { id: 'mm-tikz-1', text: code, children: [], page: null, branches: [], mergeTo: [], collapsed: false };
            state.annotations.mindmap = { version: 3, root, nodes: [root], zoom: 1 };
            window.MindMap.render();
        }, makeTex('MINDMAP_RETRY'));
        await page.waitForSelector('.mm-card[data-id="mm-tikz-1"] .mm-tikz-error .mm-tikz-retry-btn', { state: 'visible', timeout: 10000 });
        await page.locator('.mm-card[data-id="mm-tikz-1"] .mm-tikz-retry-btn').click();
        await page.waitForFunction(() => {
            const img = document.querySelector('.mm-card[data-id="mm-tikz-1"] .mm-tikz img');
            return !!img && img.complete && img.naturalHeight > 0;
        }, null, { timeout: 10000 });
        const mmState = await page.evaluate(() => ({
            retryBtns: document.querySelectorAll('.mm-card[data-id="mm-tikz-1"] .mm-tikz-retry-btn').length,
            inlineEditor: document.querySelectorAll('.mm-inline-editor').length
        }));
        assert.deepEqual(mmState, { retryBtns: 0, inlineEditor: 0 });
        await page.evaluate(() => window.MindMap.toggle(false));
        console.log('PASS mind map TikZ failure refresh button works and hides after success');

        // 5. AI chat panel failure-only refresh button
        await page.route('**/api/chat', async route => {
            const payload = '测试对话图形：\n\n' + makeTex('CHAT_RETRY') + '\n\n正文完。';
            const body = 'data: ' + JSON.stringify({ delta: payload }) + '\n\ndata: ' + JSON.stringify({ done: true }) + '\n\n';
            await route.fulfill({
                status: 200,
                headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
                body
            });
        });
        await page.click('#deepseek-chat-btn');
        await page.waitForSelector('#ds-chat-panel', { state: 'visible' });
        await page.fill('#ds-chat-input', '画一张测试图');
        await page.click('#ds-chat-send-btn');
        await page.waitForSelector('#ds-chat-body .ds-tikz-error .ds-tikz-retry-btn', { state: 'visible', timeout: 10000 });
        await page.locator('#ds-chat-body .ds-tikz-error .ds-tikz-retry-btn').click();
        await page.waitForFunction(() => {
            const img = document.querySelector('#ds-chat-body .ds-tikz img');
            return !!img && img.complete && img.naturalHeight > 0;
        }, null, { timeout: 10000 });
        assert.equal(await page.locator('#ds-chat-body .ds-tikz-retry-btn').count(), 0);
        console.log('PASS AI chat TikZ failure refresh button works and hides after success');

        assert.deepEqual(errors, []);
    } finally {
        if (browser) await browser.close();
        await new Promise(resolve => server.close(resolve));
    }
})().catch(err => {
    console.error(err);
    process.exitCode = 1;
});
