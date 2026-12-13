// 真实 Python 后端 + 真实 AirtexServer/WebSocket + 桌面端与手机触控端联合端到端测试：
// 验证跨场景统一白板免重扫连接、无界草稿本真实界面映射、双指缩放平移、实时笔迹纯显示（不污染 PDF 批注）、三种跨页切换及转 LaTeX 段落。
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { fixture, deps, resultsDir } = require('./reader-performance.cjs');
const { chromium } = require(path.join(deps, 'playwright'));

function startMockGlmServer() {
    const requests = [];
    let formulaReply = '$$\\int_0^1 x^2\\,dx = \\frac{1}{3}$$';
    let paragraphReply = '由勾股定理可得 $a^2+b^2=c^2$，进一步推导：\n\n$$c = \\sqrt{a^2+b^2}$$';
    const srv = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            const prompt = body?.messages?.[0]?.content?.[0]?.text || '';
            const imageUrl = body?.messages?.[0]?.content?.[1]?.image_url?.url || '';
            const auth = req.headers.authorization || '';
            requests.push({ model: body.model, auth, prompt, imageUrl });
            const isParagraph = prompt.includes('相应段落');
            const content = isParagraph ? paragraphReply : formulaReply;
            const payload = JSON.stringify({
                model: body.model,
                choices: [{ message: { content } }]
            });
            res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
            res.end(payload);
        });
    });
    return new Promise(resolve => {
        srv.listen(0, '127.0.0.1', () => resolve({
            server: srv,
            port: srv.address().port,
            requests,
            setReplies({ formula, paragraph }) {
                if (formula !== undefined) formulaReply = formula;
                if (paragraph !== undefined) paragraphReply = paragraph;
            }
        }));
    });
}

function startRealPythonReader(glmPort) {
    const pyCode = `
import functools, http.server, json, os, sys, tempfile
from pathlib import Path
from unittest.mock import patch

ROOT = Path(${JSON.stringify(path.resolve(__dirname, '..'))})
sys.path.insert(0, str(ROOT))
os.environ['PDF_READER_NO_BROWSER'] = '1'
tmp = tempfile.TemporaryDirectory(prefix='unified-hw-e2e-')
os.environ['PDF_READER_API_CONFIG'] = str(Path(tmp.name) / 'absent.json')

import server
import formula_bridge as bridge
from airtex import core, web
from tex import latex_ocr

def test_cfg(kind):
    cfg = dict(latex_ocr.DEFAULT_CONFIG if kind == 'image' else core.DEFAULT_CONFIG)
    cfg.update(
        api_key='glm-test-formula-key',
        base_url='http://127.0.0.1:${glmPort}',
        model='glm-4.6v-flash',
        fallback_model='glm-4v-flash',
        debug_keep_png=False,
    )
    return cfg

bridge._config = test_cfg
core.get_lan_ips = lambda: ['127.0.0.1']

class QuietHandler(server.PDFReaderHandler):
    def log_message(self, *_):
        pass

httpd = http.server.ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(QuietHandler, directory=str(ROOT)))
print(json.dumps({'origin': f'http://127.0.0.1:{httpd.server_port}'}), flush=True)
try:
    httpd.serve_forever()
finally:
    bridge.close_all()
    tmp.cleanup()
`;
    const child = spawn('python', ['-c', pyCode], { stdio: ['pipe', 'pipe', 'pipe'] });
    return new Promise((resolve, reject) => {
        let out = '', err = '';
        child.stdout.on('data', chunk => {
            out += chunk.toString('utf8');
            const line = out.split(/\r?\n/).find(l => l.trim().startsWith('{'));
            if (line) {
                resolve({
                    origin: JSON.parse(line).origin,
                    stop: () => new Promise(r => {
                        child.once('exit', () => r());
                        child.kill();
                    })
                });
            }
        });
        child.stderr.on('data', chunk => { err += chunk.toString('utf8'); });
        child.once('exit', code => reject(new Error(`Python server exited early (${code}): ${err}`)));
    });
}

(async () => {
    const glm = await startMockGlmServer();
    const py = await startRealPythonReader(glm.port);
    const pdfBuffer = await fixture('text', 3);
    const browser = await chromium.launch({
        executablePath: process.env.READER_TEST_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
        headless: true
    });

    const desktop = await browser.newPage({ viewport: { width: 1520, height: 960 } });
    const mobileCtx = await browser.newContext({
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 2,
        isMobile: true,
        hasTouch: true
    });
    const phone = await mobileCtx.newPage();
    const cdp = await mobileCtx.newCDPSession(phone);
    await phone.addInitScript(() => {
        Element.prototype.requestFullscreen = () => Promise.reject(new Error('headless'));
    });

    const errors = [];
    const startCalls = [];
    for (const p of [desktop, phone]) p.on('pageerror', e => errors.push(String(e)));
    desktop.on('response', async res => {
        if (res.url().includes('/api/') && res.status() >= 400) {
            console.error('API ERROR:', res.status(), res.url(), await res.text().catch(() => ''));
        }
    });
    desktop.on('request', req => {
        if (req.url().endsWith('/api/formula/phone') && req.method() === 'POST') {
            try {
                const body = req.postDataJSON();
                if (body?.action === 'start') startCalls.push(body);
            } catch (_) {}
        }
    });

    async function touchStroke(normPoints, colorHex = null) {
        if (colorHex) {
            const colorBtn = phone.locator(`[data-color="${colorHex}"]`);
            if (await colorBtn.isVisible()) await colorBtn.tap();
        }
        const box = await phone.locator('#board').boundingBox();
        for (let i = 0; i < normPoints.length; i++) {
            await cdp.send('Input.dispatchTouchEvent', {
                type: i === 0 ? 'touchStart' : 'touchMove',
                touchPoints: [{
                    id: 1,
                    x: box.x + normPoints[i][0] * box.width,
                    y: box.y + normPoints[i][1] * box.height,
                    radiusX: 6,
                    radiusY: 6
                }]
            });
        }
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await phone.waitForTimeout(160);
        await phone.waitForFunction(() => !window.__airtex.dirty);
    }

    async function pinchAndPan(before, after) {
        const box = await phone.locator('#board').boundingBox();
        const toPts = pts => pts.map(([id, rx, ry]) => ({
            id, x: box.x + rx * box.width, y: box.y + ry * box.height, radiusX: 8, radiusY: 8
        }));
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: toPts(before) });
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: toPts(after) });
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await phone.waitForTimeout(120);
    }

    try {
        await desktop.route('**/api/cloud-anno**', route => route.fulfill({ json: { configured: false } }));
        await desktop.goto(`${py.origin}/index.html`);
        await desktop.locator('#file-input').setInputFiles({
            name: 'book.pdf',
            mimeType: 'application/pdf',
            buffer: pdfBuffer
        });
        await desktop.waitForFunction(() => typeof state !== 'undefined' && state.pdfDoc?.numPages === 3 && state.pagesRendered.has(1));
        await desktop.waitForFunction(() => state.annotationsLoading === false);

        // =====================================================================
        // 1. 统一白板测试：手写白板扫码一次 -> 写草稿 -> 打开批注公式编辑框无需重扫即可见同一画板并识别公式
        // =====================================================================
        await desktop.evaluate(() => HandwritingWhiteboard.show());
        await desktop.locator('#handwriting-whiteboard').waitFor({ state: 'visible' });
        await desktop.waitForFunction(() => {
            const href = document.getElementById('whiteboard-url')?.getAttribute('href');
            return !!href && href.startsWith('http://');
        });
        const pairUrl = await desktop.locator('#whiteboard-url').getAttribute('href');
        assert.equal(startCalls.length, 1, '首次打开手写白板仅创建 1 个统一会话');

        await phone.goto(pairUrl);
        await phone.waitForFunction(() => window.__airtex?.connected === true);
        await desktop.locator('#whiteboard-pairing').waitFor({ state: 'hidden' });

        // 在手机白板上写一段草稿
        await touchStroke([[0.25, 0.40], [0.55, 0.42], [0.70, 0.48]], '#dc2626');
        await desktop.waitForFunction(() => {
            const c = document.getElementById('whiteboard-pad');
            if (!c || !c.width) return false;
            const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
            for (let i = 0; i < d.length; i += 4) {
                if (d[i] > d[i + 1] + 40 && d[i] > d[i + 2] + 40) return true;
            }
            return false;
        });
        console.log('PASS 1a: 手机扫码连接手写白板后实时同步彩色草稿');

        // 添加一条批注并打开编辑框 -> 切到「手机」模式：免重新扫码，直接共享同一白板内容并识别公式
        await desktop.evaluate(() => {
            addAnnotation(1, { id: 'note-1', type: 'text', color: '#000000', x: 0.15, y: 0.2, text: '推导：' });
            renderAnnotations(1, true);
            initHistory();
            updateSaveStatus(false);
            const anno = state.annotations[1].find(a => a.id === 'note-1');
            openNoteModal({ ...anno, note: anno.text }, 1, 520, 200, true);
        });
        await desktop.locator('#formula-input-bar [data-mode="phone"]').click();
        assert.equal(startCalls.length, 1, '切换到批注公式编辑框绝不新建会话、无需重新扫码');
        assert.equal(await desktop.locator('#formula-phone-pairing').isVisible(), false, '二维码面板保持收起');
        assert.equal(await desktop.locator('#formula-phone-status').getAttribute('data-online'), 'true');
        await desktop.waitForFunction(() => {
            const c = document.getElementById('formula-phone-pad');
            if (!c || !c.width) return false;
            const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
            for (let i = 0; i < d.length; i += 4) {
                if (d[i] > d[i + 1] + 40 && d[i] > d[i + 2] + 40) return true;
            }
            return false;
        });

        await desktop.locator('#formula-phone-recognize').click();
        await desktop.locator('#formula-result').waitFor({ state: 'visible' });
        assert.match(await desktop.locator('#formula-code').inputValue(), /\\int_0\^1 x\^2/);
        assert.equal(glm.requests.at(-1).auth, 'Bearer glm-test-formula-key');
        assert.ok(!glm.requests.at(-1).prompt.includes('相应段落'), '批注公式编辑框使用公式识别提示词');
        assert.equal(await desktop.locator('#whiteboard-result').isVisible(), false, '公式识别结果不会污染独立白板结果面板');

        await desktop.locator('#formula-insert').click();
        await desktop.locator('#save-note-btn').click();
        assert.match(await desktop.evaluate(() => state.annotations[1].find(a => a.id === 'note-1').text), /\\int_0\^1/);
        await desktop.evaluate(() => HandwritingWhiteboard.hide());
        console.log('PASS 1b: 批注编辑框直接共享白板笔迹并完成公式识别插入，无需重扫且结果隔离');

        // =====================================================================
        // 2. 右侧无界草稿本连接手写：真实界面映射、缩放挪动、实时笔迹回传（不入批注文件）、跨页切换与转 LaTeX
        // =====================================================================
        // 先在第 1 页右侧无界草稿纸上放一个真实的已有文本块批注，再保存基线状态
        const annoCountBefore = await desktop.evaluate(() => {
            toggleSidecar(true, true);
            addAnnotation(1, { id: 'sc-existing', type: 'text', color: '#1d4ed8', x: 1.15, y: 0.12, text: '已知条件：$a^2+b^2=c^2$' });
            renderAnnotations(1, true);
            initHistory();
            updateSaveStatus(false);
            return state.annotations[1].length;
        });

        const triggerP1 = desktop.locator('#page-wrapper-1 .sidecar-hw-trigger');
        await triggerP1.waitFor({ state: 'visible' });
        assert.equal(await triggerP1.locator('.sidecar-hw-trigger-label').textContent(), '手机手写');
        const draft = await desktop.locator('#sidecar-bg-1').boundingBox();
        const compact = await triggerP1.boundingBox();
        assert.ok(compact.x >= draft.x && compact.x - draft.x < 20 && compact.width <= 28, '入口收成左上角小图标');
        if (process.env.READER_TEST_ARTIFACTS === '1') await desktop.screenshot({ path: path.join(resultsDir, 'sidecar-compact.png') });
        await triggerP1.hover();
        await desktop.waitForFunction(() => document.querySelector('#page-wrapper-1 .sidecar-hw-trigger').offsetWidth > 60);
        await desktop.mouse.move(0, 0);
        await desktop.waitForFunction(() => document.querySelector('#page-wrapper-1 .sidecar-hw-trigger').offsetWidth <= 28);
        await triggerP1.click();

        assert.equal(startCalls.length, 1, '开启无界草稿本手写仍复用同一手机连接');
        await phone.waitForFunction(() => window.__airtex.scene === 'sidecar' && window.__airtex.sidecarPage === 1 && window.__airtex.sidecarBgLoaded === true);
        assert.equal(await phone.locator('#pageNumber').textContent(), 'P1 / 3');
        assert.equal(await desktop.locator('#sidecar-hw-pairing').isVisible(), false, '已连手机在草稿本中无需弹出二维码');

        // 验证手机端真实绘制了映射过来的草稿纸界面（包含蓝色已有批注像素）
        const bluePixels = () => phone.locator('#board').evaluate(canvas => {
            const d = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
            const counts = [0, 0];
            for (let i = 0; i < d.length; i += 4) {
                if (d[i + 2] > d[i] + 45 && d[i + 2] > d[i + 1] + 25) {
                    const x = (i / 4) % canvas.width;
                    counts[x < canvas.width / 2 ? 0 : 1]++;
                }
            }
            return counts;
        });
        assert.ok((await bluePixels())[0] > 0, '第 1 页草稿纸上的已有公式批注真实界面已映射到手机画布');

        // 手机端双指捏合放大并平移后，在草稿纸下半区书写绿色笔迹
        const viewBefore = await phone.evaluate(() => window.__airtex.view);
        await pinchAndPan([[1, 0.35, 0.5], [2, 0.65, 0.5]], [[1, 0.20, 0.42], [2, 0.80, 0.42]]);
        const viewAfter = await phone.evaluate(() => window.__airtex.view);
        assert.ok(viewAfter.scale > viewBefore.scale * 1.25, '手机端映射界面支持双指缩放挪动');

        await touchStroke([[0.30, 0.60], [0.70, 0.62]], '#16a34a');

        // 验证笔迹实时回显到第 1 页无界草稿本画布上，且绝不污染 PDF 批注与未保存状态
        await desktop.waitForFunction(() => {
            const c = document.querySelector('#page-wrapper-1 .sidecar-ink-canvas');
            if (!c || !c.width) return false;
            const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
            for (let i = 0; i < d.length; i += 4) {
                if (d[i + 3] > 100 && d[i + 1] > d[i] + 35 && d[i + 1] > d[i + 2] + 35) return true;
            }
            return false;
        });
        assert.equal(await desktop.evaluate(() => state.unsavedChanges), false, '草稿本实时手写仅作显示，不触发未保存状态');
        assert.equal(await desktop.evaluate(() => state.annotations[1].length), annoCountBefore, '草稿本实时手写绝不写入 state.annotations');
        console.log('PASS 2a: 无界草稿纸真实界面映射至手机、缩放挪动书写实时回显且不写入 PDF 批注');

        // 并排模式沿用同一页及草稿坐标。左边为测试 PDF 的蓝色矩形，右边为蓝色批注。
        const pdfToggle = desktop.locator('#sidecar-hw-pdf');
        const pairButton = desktop.locator('#sidecar-hw-pair');
        const bar = desktop.locator('.sidecar-hw-bar');
        const showTools = async () => {
            await pairButton.hover();
            await bar.evaluate(el => Promise.allSettled(el.getAnimations().map(a => a.finished)));
        };
        await desktop.mouse.move(0, 0);
        await pdfToggle.waitFor({ state: 'hidden' });
        assert.ok((await bar.boundingBox()).width <= 28, '已连接时移开鼠标只留手机图标');
        assert.ok(await pairButton.locator('.ph-device-mobile').isVisible());
        await bar.evaluate(el => {
            el.addEventListener('transitionrun', e => {
                if (e.target === el && e.propertyName === 'max-width') el.dataset.animating = 'true';
            });
        });
        await showTools();
        await pdfToggle.waitFor({ state: 'visible' });
        assert.equal(await bar.getAttribute('data-animating'), 'true', '连接后的工具栏应通过宽度动画展开');
        assert.equal(await bar.evaluate(el => getComputedStyle(el).transitionDuration.split(',')[0]),
            await triggerP1.evaluate(el => getComputedStyle(el).transitionDuration.split(',')[0]));
        assert.ok(await pdfToggle.evaluate(el => Number(getComputedStyle(el).fontWeight) >= 700));
        await pairButton.click();
        await desktop.mouse.move(0, 0);
        assert.ok(await desktop.locator('#sidecar-hw-pairing').isVisible() && await pdfToggle.isVisible(), '配对面板打开时保持展开');
        await pairButton.click();
        assert.equal(await pdfToggle.getAttribute('aria-pressed'), 'false');
        const draftView = await phone.evaluate(() => __airtex.view);
        const originalInk = await desktop.evaluate(() => SidecarHandwriting.getPageDoc(1).strokes[0].p);
        const waitForMode = (page, enabled) => phone.waitForFunction(([page, enabled]) =>
            __airtex.sidecarPage === page && __airtex.sidecarWithPdf === enabled && __airtex.sidecarBgLoaded, [page, enabled]);
        await pdfToggle.click();
        await waitForMode(1, true);
        const pdfBox = await pdfToggle.boundingBox();
        await desktop.mouse.move(0, 0);
        await pdfToggle.waitFor({ state: 'hidden' });
        assert.ok(await desktop.evaluate(({x, y, width, height}) =>
            !!document.elementFromPoint(x + width / 2, y + height / 2)?.closest('.sidecar-bg'), pdfBox),
            '点过 PDF 后移开鼠标，原按钮位置应交还草稿纸');
        if (process.env.READER_TEST_ARTIFACTS === '1') await desktop.screenshot({ path: path.join(resultsDir, 'sidecar-connected-compact.png') });
        await showTools();
        const blues = await bluePixels();
        assert.ok(blues[0] > 500 && blues[1] > 5, `手机同时显示左页 PDF 和右页批注 ${blues}`);
        if (process.env.READER_TEST_ARTIFACTS === '1') {
            await desktop.screenshot({ path: path.join(resultsDir, 'sidecar-pdf-desktop.png') });
            await phone.screenshot({ path: path.join(resultsDir, 'sidecar-pdf-phone.png') });
        }
        await desktop.locator('#toggle-visibility-btn').click();
        await phone.waitForFunction(() => {
            const c = document.getElementById('board');
            const d = c.getContext('2d').getImageData(c.width / 2, 0, c.width / 2, c.height).data;
            for (let i = 0; i < d.length; i += 4) {
                if (d[i + 2] > d[i] + 45 && d[i + 2] > d[i + 1] + 25) return false;
            }
            return true;
        });
        assert.ok((await bluePixels())[0] > 500, '隐藏批注保留 PDF 正文');
        await desktop.locator('#toggle-visibility-btn').click();
        await touchStroke([[.16, .5], [.36, .5]], '#dc2626');
        await touchStroke([[.64, .5], [.84, .5]], '#ea580c');
        await desktop.waitForFunction(() => SidecarHandwriting.getPageDoc(1)?.strokes.length === 3);
        const ink = await desktop.evaluate(() => SidecarHandwriting.getPageDoc(1).strokes.map(s => s.p));
        assert.deepEqual(ink[0], originalInk);
        assert.ok(ink[1][0][0] < 0 && ink[2][0][0] > 0, '两侧手写均以草稿左边缘为原点');
        await desktop.waitForFunction(() => {
            const c = document.querySelector('#page-wrapper-1 .sidecar-ink-canvas');
            const ctx = c.getContext('2d');
            const red = x => ctx.getImageData(c.width * x, c.height / 2, 1, 1).data[0] > 180;
            return red(.25) && red(.75);
        });
        assert.equal(await desktop.evaluate(() => state.unsavedChanges), false);
        const portraitScale = await phone.evaluate(() => __airtex.view.scale);
        await phone.setViewportSize({ width: 844, height: 390 });
        await phone.waitForFunction(s => __airtex.view.scale > s, portraitScale);
        if (process.env.READER_TEST_ARTIFACTS === '1') await phone.screenshot({ path: path.join(resultsDir, 'sidecar-pdf-fullscreen.png') });
        await phone.locator('#fullscreenUndoBtn').tap();
        await phone.locator('#fullscreenUndoBtn').tap();
        await desktop.waitForFunction(() => SidecarHandwriting.getPageDoc(1)?.strokes.length === 1);
        await phone.setViewportSize({ width: 390, height: 844 });
        await phone.waitForFunction(s => __airtex.view.scale === s, portraitScale);
        await showTools();
        await pdfToggle.click();
        await waitForMode(1, false);
        assert.deepEqual(await phone.evaluate(() => __airtex.view), draftView, '返回原有草稿缩放和平移位置');
        assert.deepEqual(await desktop.evaluate(() => SidecarHandwriting.getPageDoc(1).strokes[0].p), originalInk);
        await pdfToggle.click();
        await waitForMode(1, true);
        console.log('PASS: 左上角入口悬停展开，PDF 和草稿并排同步，双侧笔迹回显、撤销和坐标不变');

        // =====================================================================
        // 3. 跨页切换测试：桌面点击切页 / 滚动自动跟随与锁定 / 手机端翻页按钮
        // =====================================================================
        await desktop.evaluate(() => ensurePdfPage(2));
        const triggerP2 = desktop.locator('#page-wrapper-2 .sidecar-hw-trigger');
        assert.equal(await triggerP2.locator('.sidecar-hw-trigger-label').textContent(), '切到本页');
        await triggerP2.click();

        await waitForMode(2, true);
        assert.ok((await bluePixels())[0] > 500, '翻页时带上 PDF 正文');
        await showTools();
        await pdfToggle.click();
        await waitForMode(2, false);
        assert.deepEqual(await bluePixels(), [0, 0], '关闭同步后仅剩本页空白草稿');
        assert.equal(await phone.locator('#pageNumber').textContent(), 'P2 / 3');
        assert.equal(await phone.evaluate(() => window.__airtex.strokes), 0, '切换到第 2 页后手机显示第 2 页空白草稿纸');

        // 在第 2 页用紫色画笔书写推导
        await touchStroke([[0.25, 0.35], [0.65, 0.35], [0.45, 0.50]], '#9333ea');
        await desktop.waitForFunction(() => SidecarHandwriting.getPageDoc(2)?.strokes?.length === 1);
        assert.equal(await desktop.evaluate(() => SidecarHandwriting.getPageDoc(1)?.strokes?.length), 1, '第 1 页草稿笔迹完好保留');

        // 滚动桌面端到第 3 页：默认自动跟随切到 P3
        await desktop.evaluate(() => scrollPdfPageIntoView(3, 'start'));
        await phone.waitForFunction(() => window.__airtex.sidecarPage === 3);
        assert.equal(await phone.locator('#pageNumber').textContent(), 'P3 / 3');

        // 点击锁定按钮（固定在 P3），再滚回第 1 页时手机保持在 P3 不跳页
        await showTools();
        await desktop.locator('#sidecar-hw-follow').click();
        assert.equal(await desktop.locator('#sidecar-hw-follow').getAttribute('aria-pressed'), 'false');
        await desktop.evaluate(() => scrollPdfPageIntoView(1, 'start'));
        await desktop.waitForTimeout(380);
        assert.equal(await phone.evaluate(() => window.__airtex.sidecarPage), 3, '锁定本页后滚动查阅前文不会打断当前草稿页');
        await showTools();
        await desktop.locator('#sidecar-hw-follow').click(); // 恢复跟随

        // 从手机端点击「上一页 ‹」切回第 2 页：桌面与手机同步切回 P2 且恢复第 2 页笔迹
        await phone.locator('#prevPageBtn').tap();
        await phone.waitForFunction(() => window.__airtex.sidecarPage === 2 && window.__airtex.strokes === 1);
        await desktop.waitForFunction(() => SidecarHandwriting.getActivePage() === 2);
        console.log('PASS 2b: 无界草稿本支持按钮切换、滚动自动跟随、页码锁定及手机端翻页，各页笔迹独立保留');

        // =====================================================================
        // 4. 手写转 LaTeX 段落（复用 GLM 公式密钥）与置入本页草稿纸
        // =====================================================================
        const glmCountBefore = glm.requests.length;
        await showTools();
        await desktop.locator('#sidecar-hw-recognize').click();
        await desktop.locator('#sidecar-hw-result').waitFor({ state: 'visible' });
        await desktop.mouse.move(0, 0);
        assert.ok(await pdfToggle.isVisible(), '识别结果打开时保持展开');
        assert.equal(glm.requests.length, glmCountBefore + 1);
        assert.equal(glm.requests.at(-1).auth, 'Bearer glm-test-formula-key', '沿用 GLM 公式识别 API Key');
        assert.equal(glm.requests.at(-1).model, 'glm-4.6v-flash');
        assert.ok(glm.requests.at(-1).prompt.includes('相应段落'), '使用 LaTeX 段落识别提示词');
        assert.ok(await desktop.locator('#sidecar-hw-preview .katex').count() >= 2, '预览区正确渲染行内与行间 LaTeX 公式');

        // 点击「置入草稿」：在第 2 页草稿纸对应位置生成文本批注，清空临时手写，并支持 Ctrl+Z 撤销
        await desktop.locator('#sidecar-hw-stamp').click();
        await desktop.waitForFunction(() => (state.annotations[2] || []).length === 1);
        const stampedAnno = await desktop.evaluate(() => state.annotations[2][0]);
        assert.equal(stampedAnno.type, 'text');
        assert.ok(stampedAnno.x > 1.0 && stampedAnno.x < 1.9, `置入坐标落在右侧草稿纸区域: x=${stampedAnno.x}`);
        assert.match(stampedAnno.text, /勾股定理/);
        await phone.waitForFunction(() => window.__airtex.strokes === 0, null, { timeout: 5000 });
        console.log('PASS 2c: 无界草稿本手写转 LaTeX 段落（复用 GLM 密钥）并精准置入对应页草稿纸');

        // =====================================================================
        // 5. 切回独立手写白板：恢复原先的自由白板草稿，第 1 页草稿纸上的显示笔迹依然保留
        // =====================================================================
        await desktop.evaluate(() => HandwritingWhiteboard.show());
        await phone.waitForFunction(() => window.__airtex.scene === 'board' && window.__airtex.strokes === 1);
        assert.equal(await desktop.evaluate(() => SidecarHandwriting.getPageDoc(1)?.strokes?.length), 1, '切回自由白板后无界草稿本已写笔迹仍保留显示');
        await desktop.evaluate(() => HandwritingWhiteboard.hide());

        // =====================================================================
        // 6. 大量连续笔画后切页与叉掉连接：所有笔迹在非当前页状态下必须完整保留显示（不可回退到早先快照或丢失尾帧）
        // =====================================================================
        await desktop.evaluate(() => SidecarHandwriting.activate(1, { scrollIntoView: true }));
        await phone.waitForFunction(() => window.__airtex.scene === 'sidecar' && window.__airtex.sidecarPage === 1);
        await phone.locator('#resetViewBtn').tap();
        await phone.waitForTimeout(80);

        // 先写 8 笔并主动触发一次含 sidecarDocs 的轮询重叠，再继续写到总计 32 笔（原 1 笔 + 31 笔）
        const quickStroke = async (rx1, ry1, rx2, ry2, colorHex = null) => {
            if (colorHex) {
                const colorBtn = phone.locator(`[data-color="${colorHex}"]`);
                if (await colorBtn.isVisible()) await colorBtn.tap();
            }
            const box = await phone.locator('#board').boundingBox();
            await cdp.send('Input.dispatchTouchEvent', {
                type: 'touchStart',
                touchPoints: [{ id: 1, x: box.x + rx1 * box.width, y: box.y + ry1 * box.height, radiusX: 5, radiusY: 5 }]
            });
            await cdp.send('Input.dispatchTouchEvent', {
                type: 'touchMove',
                touchPoints: [{ id: 1, x: box.x + rx2 * box.width, y: box.y + ry2 * box.height, radiusX: 5, radiusY: 5 }]
            });
            await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        };

        // 连续快速写 10 笔，并在第 5 笔后让 Session.poll 真实拿到一次含早先 sidecarDocs 快照的响应，
        // 精确复现「写很多后切页/叉掉连接时被旧 sidecarDocs 快照回滚」的真实时序。
        let injectEarlySidecarDelta = false;
        let injectedEarlyDeltaCount = 0;
        await desktop.route('**/api/formula/phone', async route => {
            const req = route.request();
            if (injectEarlySidecarDelta && req.method() === 'POST') {
                try {
                    const body = req.postDataJSON();
                    if (body?.action === 'state' && Number.isFinite(body.sidecarDocSeq)) {
                        injectEarlySidecarDelta = false;
                        injectedEarlyDeltaCount++;
                        body.sidecarDocSeq = 0;
                        await route.continue({ postData: JSON.stringify(body) });
                        return;
                    }
                } catch (_) {}
            }
            await route.continue();
        });

        for (let i = 0; i < 10; i++) {
            const y = 0.16 + (i % 5) * 0.05;
            await quickStroke(0.22 + (i % 2) * 0.2, y, 0.36 + (i % 2) * 0.2, y + 0.015, i === 0 ? '#2563eb' : null);
            if (i === 4) {
                await phone.waitForFunction(() => !window.__airtex.dirty);
                injectEarlySidecarDelta = true;
                await desktop.waitForFunction(() => true);
                // 等待下一次真实 poll 触发并拿到包含当时 6 笔的 sidecarDocs
                const deadline = Date.now() + 3000;
                while (injectedEarlyDeltaCount === 0 && Date.now() < deadline) {
                    await desktop.waitForTimeout(100);
                }
                assert.equal(injectedEarlyDeltaCount, 1, '已触发一次包含早先笔迹的真实 sidecarDocs 轮询快照');
            }
            await phone.waitForTimeout(45);
        }
        await desktop.unroute('**/api/formula/phone');
        await phone.waitForFunction(() => !window.__airtex.dirty);
        // 再写 21 笔（包含最后几笔用橙色画在页面下方区域，便于像素级核验最后几笔确实保留渲染）
        for (let i = 0; i < 21; i++) {
            const row = Math.floor(i / 3);
            const col = i % 3;
            const x1 = 0.18 + col * 0.22;
            const y1 = 0.46 + row * 0.055;
            await quickStroke(x1, y1, x1 + 0.14, y1 + 0.015, i === 16 ? '#ea580c' : null);
            await phone.waitForTimeout(35);
        }
        await phone.waitForFunction(() => !window.__airtex.dirty);
        await desktop.waitForFunction(() => SidecarHandwriting.getPageDoc(1)?.strokes?.length === 32);

        // 切到第 2 页：第 1 页必须完整保留全部 32 笔（且画布下半区橙色笔迹依然可见）
        await desktop.evaluate(() => ensurePdfPage(2));
        await desktop.locator('#page-wrapper-2 .sidecar-hw-trigger').click();
        await phone.waitForFunction(() => window.__airtex.scene === 'sidecar' && window.__airtex.sidecarPage === 2);
        await desktop.waitForTimeout(900); // 等待至少一轮常规轮询，确认不会把第 1 页回滚成旧快照
        assert.equal(await desktop.evaluate(() => SidecarHandwriting.getPageDoc(1)?.strokes?.length), 32, '切换到第 2 页并经过轮询后，第 1 页全部 32 笔必须完整保留');
        const p1HasLateOrange = await desktop.evaluate(() => {
            const c = document.querySelector('#page-wrapper-1 .sidecar-ink-canvas');
            if (!c || !c.width) return false;
            const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
            for (let i = 0; i < d.length; i += 4) {
                if (d[i + 3] > 100 && d[i] > 200 && d[i + 1] > 60 && d[i + 1] < 140 && d[i + 2] < 60) return true;
            }
            return false;
        });
        assert.equal(p1HasLateOrange, true, '第 1 页后半程书写的橙色笔迹在切页后依然保留渲染');

        // 在第 2 页快速写 24 笔（末尾几笔不等防抖结束就直接点「叉掉」退出连接，测试尾帧补发 + sidecarDocs 回收）
        await phone.locator('#resetViewBtn').tap();
        await phone.waitForTimeout(80);
        for (let i = 0; i < 20; i++) {
            const x1 = 0.2 + (i % 4) * 0.16;
            const y1 = 0.18 + Math.floor(i / 4) * 0.08;
            await quickStroke(x1, y1, x1 + 0.10, y1 + 0.02, i === 0 ? '#111111' : null);
            await phone.waitForTimeout(30);
        }
        // 最后 4 笔用红色极速连写，不等 80ms 防抖完就立刻点 PC 端的 × 关闭草稿纸连接
        await showTools();
        for (let i = 0; i < 4; i++) {
            const y1 = 0.65 + i * 0.04;
            await quickStroke(0.25, y1, 0.72, y1 + 0.01, i === 0 ? '#dc2626' : null);
        }
        await desktop.locator('#sidecar-hw-exit').click();

        // 等待手机尾帧全部冲刷落盘并被桌面端回收
        await phone.waitForFunction(() => window.__airtex.scene === 'board' && !window.__airtex.dirty, null, { timeout: 6000 });
        await desktop.waitForFunction(() => SidecarHandwriting.getPageDoc(2)?.strokes?.length === 24, null, { timeout: 6000 });
        await desktop.waitForTimeout(900); // 再等一轮状态刷新，确认不会回滚
        assert.equal(await desktop.evaluate(() => SidecarHandwriting.getPageDoc(1)?.strokes?.length), 32, '叉掉连接后第 1 页全部 32 笔依然完好');
        assert.equal(await desktop.evaluate(() => SidecarHandwriting.getPageDoc(2)?.strokes?.length), 24, '叉掉连接后第 2 页全部 24 笔（含关闭前瞬间末 4 笔）依然完好');
        const p2HasTailRed = await desktop.evaluate(() => {
            const c = document.querySelector('#page-wrapper-2 .sidecar-ink-canvas');
            if (!c || !c.width) return false;
            const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
            for (let i = 0; i < d.length; i += 4) {
                if (d[i + 3] > 100 && d[i] > 180 && d[i + 1] < 80 && d[i + 2] < 80) return true;
            }
            return false;
        });
        assert.equal(p2HasTailRed, true, '叉掉连接前瞬间书写的红色尾笔在桌面端第 2 页草稿纸上完整保留显示');
        console.log('PASS 4: 大量连续笔画后切页与叉掉连接均完整保留全部笔迹（无上限截断、无旧快照回滚、无尾帧丢失）');

        assert.equal(startCalls.length, 1, '全流程仅 1 次配对会话');
        assert.deepEqual(errors, []);
        console.log('PASS 3: 全场景切换无缝衔接，零重扫、零前端报错');
    } finally {
        await browser.close();
        await py.stop();
        await new Promise(r => glm.server.close(r));
    }
})().catch(err => {
    console.error(err);
    process.exitCode = 1;
});
