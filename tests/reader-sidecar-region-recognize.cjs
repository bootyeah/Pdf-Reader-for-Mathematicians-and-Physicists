// 真实 Python 后端 + 真实 AirtexServer/WebSocket + 桌面端与手机触控端联合端到端测试：
// 验证右侧无界草稿本：
// 1. LaTeX 识别按钮仅保留图标（去掉“转 LaTeX”文字）；
// 2. 电脑端右键点击识别按钮 -> 桌面与手机同步进入手动框选识别模式，任意一端取消双向同步退出；
// 3. 电脑端拖动矩形框选 -> 仅把框选笔迹发给 AI（逐像素核验送检图），置入草稿精准落在选区位置且仅清除框选笔迹、保留其余笔迹；
// 4. 移动端自由套索（非矩形凹多边形）框选 -> 双指缩放不误触发、排除凹槽内笔迹、仅送检套索内笔迹、置入仅清除套索笔迹、后续继续书写不回弹；
// 5. 左键点击识别按钮仍兼容整页识别并在置入后清空已识别笔迹。
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { fixture, deps } = require('./reader-performance.cjs');
const { chromium } = require(path.join(deps, 'playwright'));

function startMockGlmServer() {
    const requests = [];
    let reply = '识别结果 $x=1$';
    let holdGate = null;
    const srv = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            const prompt = body?.messages?.[0]?.content?.[0]?.text || '';
            const imageUrl = body?.messages?.[0]?.content?.[1]?.image_url?.url || '';
            requests.push({ model: body.model, prompt, imageUrl });
            const finish = () => {
                if (res.writableEnded || res.destroyed) return;
                const payload = JSON.stringify({
                    model: body.model,
                    choices: [{ message: { content: reply } }]
                });
                res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                res.end(payload);
            };
            if (holdGate) {
                holdGate.promise.then(finish);
            } else {
                finish();
            }
        });
    });
    return new Promise(resolve => {
        srv.listen(0, '127.0.0.1', () => resolve({
            server: srv,
            port: srv.address().port,
            requests,
            setReply(next) { reply = next; },
            hold() {
                let release;
                const promise = new Promise(r => { release = r; });
                holdGate = { promise, release };
                return () => {
                    const g = holdGate;
                    holdGate = null;
                    g?.release();
                };
            }
        }));
    });
}

function startRealPythonReader(glmPort) {
    const pyCode = `
import functools, http.server, json, os, sys, tempfile
from pathlib import Path

ROOT = Path(${JSON.stringify(path.resolve(__dirname, '..'))})
sys.path.insert(0, str(ROOT))
os.environ['PDF_READER_NO_BROWSER'] = '1'
tmp = tempfile.TemporaryDirectory(prefix='sidecar-region-e2e-')
os.environ['PDF_READER_API_CONFIG'] = str(Path(tmp.name) / 'absent.json')

import server
import formula_bridge as bridge
from airtex import core
from tex import latex_ocr

def test_cfg(kind):
    cfg = dict(latex_ocr.DEFAULT_CONFIG if kind == 'image' else core.DEFAULT_CONFIG)
    cfg.update(
        api_key='glm-test-region-key',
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

async function analyzeImageColors(page, dataUrl) {
    return page.evaluate(async url => {
        const img = new Image();
        await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = url; });
        const c = document.createElement('canvas');
        c.width = img.naturalWidth;
        c.height = img.naturalHeight;
        const ctx = c.getContext('2d');
        ctx.drawImage(img, 0, 0);
        const d = ctx.getImageData(0, 0, c.width, c.height).data;
        let red = 0, green = 0, blue = 0, orange = 0;
        for (let i = 0; i < d.length; i += 4) {
            const r = d[i], g = d[i + 1], b = d[i + 2];
            if (r > 235 && g > 235 && b > 235) continue;
            if (r > 180 && g < 70 && b < 70) red++;
            else if (r > 190 && g > 65 && g < 140 && b < 60) orange++;
            else if (g > 120 && g > r + 35 && g > b + 35) green++;
            else if (b > 160 && b > r + 50 && b > g + 30) blue++;
        }
        return { width: c.width, height: c.height, red, green, blue, orange };
    }, dataUrl);
}

async function analyzeCanvasColors(page, selector) {
    return page.locator(selector).evaluate(c => {
        if (!c || !c.width || !c.height) return { red: 0, green: 0, blue: 0, orange: 0 };
        const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
        let red = 0, green = 0, blue = 0, orange = 0;
        for (let i = 0; i < d.length; i += 4) {
            if (d[i + 3] < 80) continue;
            const r = d[i], g = d[i + 1], b = d[i + 2];
            if (r > 180 && g < 70 && b < 70) red++;
            else if (r > 190 && g > 65 && g < 140 && b < 60) orange++;
            else if (g > 120 && g > r + 35 && g > b + 35) green++;
            else if (b > 160 && b > r + 50 && b > g + 30) blue++;
        }
        return { red, green, blue, orange };
    });
}

(async () => {
    const glm = await startMockGlmServer();
    const py = await startRealPythonReader(glm.port);
    const pdfBuffer = await fixture('text', 2);
    const browser = await chromium.launch({
        executablePath: process.env.READER_TEST_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
        headless: true
    });

    try {
        const errors = [];
        const desktopCtx = await browser.newContext({ viewport: { width: 1440, height: 920 }, deviceScaleFactor: 1 });
        const desktop = await desktopCtx.newPage();
        desktop.on('pageerror', e => errors.push('desktop: ' + e.message));

        await desktop.route('**/api/cloud-anno**', route => route.fulfill({ json: { configured: false } }));
        await desktop.goto(`${py.origin}/index.html`);
        await desktop.locator('#file-input').setInputFiles({
            name: 'region-test.pdf',
            mimeType: 'application/pdf',
            buffer: pdfBuffer
        });
        await desktop.waitForFunction(() => typeof state !== 'undefined' && state.pdfDoc?.numPages === 2 && state.pagesRendered.has(1));
        await desktop.waitForFunction(() => state.annotationsLoading === false);
        await desktop.evaluate(() => toggleSidecar(true, true));

        // 激活第 1 页右侧无界草稿本手机手写，获取配对 URL
        await desktop.locator('#page-wrapper-1 .sidecar-hw-trigger').click();
        await desktop.waitForFunction(() => !!document.getElementById('sidecar-hw-url')?.getAttribute('href'));
        const phoneUrl = await desktop.locator('#sidecar-hw-url').getAttribute('href');

        const phoneCtx = await browser.newContext({
            viewport: { width: 412, height: 860 },
            deviceScaleFactor: 2,
            isMobile: true,
            hasTouch: true
        });
        const phone = await phoneCtx.newPage();
        phone.on('pageerror', e => errors.push('phone: ' + e.message));
        const cdp = await phoneCtx.newCDPSession(phone);
        await phone.goto(phoneUrl, { waitUntil: 'domcontentloaded' });
        await phone.waitForFunction(() => window.__airtex?.connected && window.__airtex.scene === 'sidecar' && window.__airtex.sidecarPage === 1);
        await desktop.waitForFunction(() => document.getElementById('sidecar-hw-pair')?.dataset.online === 'true');

        // 辅助：在手机上按草稿纸相对坐标（0..1 × 0..1）精准画笔迹或轨迹
        const docToPhoneClient = async (rx, ry) => phone.evaluate(([xFrac, yFrac]) => {
            const c = document.getElementById('board');
            const r = c.getBoundingClientRect();
            const v = window.__airtex.view;
            const [w, h] = window.__airtex.size;
            return {
                x: r.left + (xFrac * w - v.x) * v.scale,
                y: r.top + (yFrac * h - v.y) * v.scale
            };
        }, [rx, ry]);

        const phoneTraceDoc = async (docPts, colorHex = null, end = true) => {
            if (colorHex) {
                const btn = phone.locator(`[data-color="${colorHex}"]`);
                if (await btn.isVisible()) await btn.tap();
            }
            const clientPts = [];
            for (const [rx, ry] of docPts) clientPts.push(await docToPhoneClient(rx, ry));
            for (let i = 0; i < clientPts.length; i++) {
                await cdp.send('Input.dispatchTouchEvent', {
                    type: i === 0 ? 'touchStart' : 'touchMove',
                    touchPoints: [{ id: 1, x: clientPts[i].x, y: clientPts[i].y, radiusX: 5, radiusY: 5 }]
                });
            }
            if (end) {
                await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
                await phone.waitForFunction(() => !window.__airtex.dirty);
            }
        };

        // ---------------------------------------------------------------------
        // 1. 核验识别按钮仅保留图标，彻底移除“转 LaTeX”文字
        // ---------------------------------------------------------------------
        const recogBtn = desktop.locator('#sidecar-hw-recognize');
        const showTools = async () => {
            await desktop.locator('#sidecar-hw-pair').hover();
            await desktop.waitForTimeout(220);
            await desktop.waitForFunction(() => {
                const bar = document.querySelector('#sidecar-hw-dock .sidecar-hw-bar');
                const btn = document.getElementById('sidecar-hw-recognize');
                if (!bar || !btn) return false;
                const br = bar.getBoundingClientRect();
                const rr = btn.getBoundingClientRect();
                return rr.width >= 20 && br.right >= rr.right - 1 && getComputedStyle(btn).visibility === 'visible';
            });
        };
        await showTools();
        assert.equal((await recogBtn.textContent()).trim(), '', '识别按钮必须仅保留图标，无“转 LaTeX”文字');
        assert.equal(await recogBtn.locator('i.ph-sparkle').count(), 1, '识别按钮保留星光图标');
        const btnBox = await recogBtn.boundingBox();
        assert.ok(btnBox.width <= 30 && btnBox.height <= 30, `图标按钮应为紧凑尺寸: ${btnBox.width}x${btnBox.height}`);
        console.log('PASS 1: LaTeX 识别按钮已精简为纯图标按钮，移除了“转 LaTeX”文字');

        // ---------------------------------------------------------------------
        // 2. 在第 1 页草稿纸不同区域书写 3 笔（上红、中蓝、下绿），验证右键双向联动框选模式
        // ---------------------------------------------------------------------
        await phoneTraceDoc([[0.16, 0.18], [0.46, 0.18]], '#dc2626'); // 上左红
        await phoneTraceDoc([[0.22, 0.48], [0.58, 0.48]], '#2563eb'); // 中部蓝
        await phoneTraceDoc([[0.36, 0.78], [0.76, 0.80]], '#16a34a'); // 下方绿
        await desktop.waitForFunction(() => SidecarHandwriting.getPageDoc(1)?.strokes?.length === 3);

        // 电脑右键点击识别按钮 -> 电脑与手机同步进入手动框选模式
        await recogBtn.click({ button: 'right' });
        await desktop.waitForFunction(() => SidecarHandwriting.isRegionSelecting() === true);
        await desktop.locator('#sidecar-region-overlay').waitFor({ state: 'visible' });
        assert.equal(await recogBtn.getAttribute('aria-pressed'), 'true');
        await phone.waitForFunction(() => window.__airtex.regionRecogMode === true && window.__airtex.regionShape === 'lasso');
        await phone.locator('#regionRecogBar').waitFor({ state: 'visible' });

        // 手机端点击“取消” -> 桌面与手机双向退出框选模式
        await phone.locator('#regionCancelBtn').tap();
        await phone.waitForFunction(() => window.__airtex.regionRecogMode === false);
        await desktop.waitForFunction(() => SidecarHandwriting.isRegionSelecting() === false);
        assert.equal(await desktop.locator('#sidecar-region-overlay').count(), 0);

        // 电脑再次右键进入，再按 Esc 取消 -> 手机同步退出
        await recogBtn.click({ button: 'right' });
        await phone.waitForFunction(() => window.__airtex.regionRecogMode === true);
        await desktop.keyboard.press('Escape');
        await desktop.waitForFunction(() => SidecarHandwriting.isRegionSelecting() === false);
        await phone.waitForFunction(() => window.__airtex.regionRecogMode === false);
        console.log('PASS 2: 电脑右键识别按钮双向联动进入/退出手动框选模式（支持手机取消与 Esc 取消）');

        // ---------------------------------------------------------------------
        // 3. 电脑端矩形框选：先框空区域不发请求，再框选下方绿色笔迹 -> 仅识别绿色 -> 置入仅替换绿色
        // ---------------------------------------------------------------------
        await recogBtn.click({ button: 'right' });
        await desktop.locator('#sidecar-region-overlay').waitFor({ state: 'visible' });
        const overlayBox = await desktop.locator('#sidecar-region-overlay').boundingBox();
        const reqBeforeEmpty = glm.requests.length;

        // 拖动空白区域（右下角空白）
        await desktop.mouse.move(overlayBox.x + overlayBox.width * 0.78, overlayBox.y + overlayBox.height * 0.20);
        await desktop.mouse.down();
        await desktop.mouse.move(overlayBox.x + overlayBox.width * 0.92, overlayBox.y + overlayBox.height * 0.30, { steps: 5 });
        await desktop.mouse.up();
        await desktop.waitForTimeout(120);
        assert.equal(glm.requests.length, reqBeforeEmpty, '空框选不得发起 AI 识别');
        assert.equal(await desktop.evaluate(() => SidecarHandwriting.isRegionSelecting()), true, '空框选后保持在框选模式便于重框');

        // 拖动矩形框选下方绿色笔迹（y: 0.72..0.88, x: 0.28..0.85）
        glm.setReply('绿色局部段落 $G = 1$');
        await desktop.mouse.move(overlayBox.x + overlayBox.width * 0.28, overlayBox.y + overlayBox.height * 0.72);
        await desktop.mouse.down();
        await desktop.mouse.move(overlayBox.x + overlayBox.width * 0.85, overlayBox.y + overlayBox.height * 0.88, { steps: 6 });
        const badgeText = await desktop.locator('.sidecar-region-badge').textContent();
        assert.equal(badgeText.trim(), '已选 1 笔', '拖动矩形期间实时显示命中笔数');
        await desktop.mouse.up();

        await desktop.locator('#sidecar-hw-result').waitFor({ state: 'visible' });
        await desktop.waitForFunction(() => SidecarHandwriting.isRegionSelecting() === false);
        await phone.waitForFunction(() => window.__airtex.regionRecogMode === false);

        // 逐像素核验送给 AI 的图里只有绿色，没有红色和蓝色
        assert.equal(glm.requests.length, reqBeforeEmpty + 1);
        const pcCropColors = await analyzeImageColors(desktop, glm.requests.at(-1).imageUrl);
        assert.ok(pcCropColors.green > 40, `送检图必须包含绿色选区笔迹: ${JSON.stringify(pcCropColors)}`);
        assert.equal(pcCropColors.red, 0, `送检图不得包含未选中的红色笔迹: ${JSON.stringify(pcCropColors)}`);
        assert.equal(pcCropColors.blue, 0, `送检图不得包含未选中的蓝色笔迹: ${JSON.stringify(pcCropColors)}`);

        // 核验结果面板提示了局部框选，且置入前全部 3 笔均未提前消失
        assert.match(await desktop.locator('#sidecar-hw-result-meta').textContent(), /框选识别.*1 笔/);
        assert.equal(await desktop.evaluate(() => SidecarHandwriting.getPageDoc(1).strokes.length), 3);
        assert.equal(await phone.evaluate(() => window.__airtex.strokes), 3);

        // 点击「置入草稿」：落点精准位于下方选区位置，仅删除绿色 1 笔，红蓝 2 笔双端完好保留
        const baseAnnos = await desktop.evaluate(() => (state.annotations[1] || []).length);
        await desktop.locator('#sidecar-hw-stamp').click();
        await desktop.waitForFunction(n => (state.annotations[1] || []).length === n, baseAnnos + 1);
        const stampedGreen = await desktop.evaluate(() => state.annotations[1].at(-1));
        assert.match(stampedGreen.text, /绿色局部段落/);
        assert.ok(stampedGreen.y > 0.68 && stampedGreen.y < 0.88, `置入 Y 坐标应对齐下方选区而非整页顶部: y=${stampedGreen.y}`);
        assert.ok(stampedGreen.x > 1.25 && stampedGreen.x < 1.55, `置入 X 坐标应对齐下方选区: x=${stampedGreen.x}`);

        await desktop.waitForFunction(() => SidecarHandwriting.getPageDoc(1)?.strokes?.length === 2);
        await phone.waitForFunction(() => window.__airtex.strokes === 2, null, { timeout: 5000 });
        const pcInkAfterGreen = await analyzeCanvasColors(desktop, '#page-wrapper-1 .sidecar-ink-canvas');
        assert.equal(pcInkAfterGreen.green, 0, '置入后已识别的绿色笔迹已清除');
        assert.ok(pcInkAfterGreen.red > 15 && pcInkAfterGreen.blue > 15, '置入后未选中的红色与蓝色笔迹完整保留');
        console.log('PASS 3: 电脑端矩形框选仅送检选区笔迹，置入精准落位且仅替换所选笔迹（双端保留其余笔迹）');

        // ---------------------------------------------------------------------
        // 4. 移动端自由套索（非矩形凹多边形）框选：再在右上角加一笔橙色（位于红+蓝外接矩形凹槽内）
        // ---------------------------------------------------------------------
        await phoneTraceDoc([[0.64, 0.24], [0.84, 0.24]], '#ea580c'); // 上右橙（位于 L 形凹槽内）
        await desktop.waitForFunction(() => SidecarHandwriting.getPageDoc(1)?.strokes?.length === 3);

        // 电脑右键再次进入框选模式 -> 手机端自动切到自由圈选模式
        await showTools();
        await recogBtn.click({ button: 'right' });
        await phone.waitForFunction(() => window.__airtex.regionRecogMode === true && window.__airtex.regionShape === 'lasso');

        // 先测双指缩放平移：绝不能误触发识别，且保持在框选模式
        const pCenter1 = await docToPhoneClient(0.35, 0.50);
        const pCenter2 = await docToPhoneClient(0.65, 0.50);
        const reqBeforePinch = glm.requests.length;
        await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchStart',
            touchPoints: [{ id: 1, x: pCenter1.x, y: pCenter1.y, radiusX: 6, radiusY: 6 }, { id: 2, x: pCenter2.x, y: pCenter2.y, radiusX: 6, radiusY: 6 }]
        });
        await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchMove',
            touchPoints: [{ id: 1, x: pCenter1.x - 18, y: pCenter1.y, radiusX: 6, radiusY: 6 }, { id: 2, x: pCenter2.x + 18, y: pCenter2.y, radiusX: 6, radiusY: 6 }]
        });
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        assert.equal(glm.requests.length, reqBeforePinch, '双指缩放不能误触发选区识别');
        assert.equal(await phone.evaluate(() => window.__airtex.regionRecogMode), true, '双指缩放后仍保持在框选模式');
        await phone.locator('#resetViewBtn').tap();
        await phone.waitForTimeout(80);

        // 在手机上画出凹 L 形自由套索：包住「上左红 (0.16..0.46, 0.18)」和「中部蓝 (0.22..0.58, 0.48)」，绕开凹槽里的「上右橙 (0.64..0.84, 0.24)」
        glm.setReply('手机自由圈选 $R+B=2$');
        await phoneTraceDoc([
            [0.08, 0.10],
            [0.54, 0.10],
            [0.54, 0.36],
            [0.68, 0.36],
            [0.68, 0.58],
            [0.08, 0.58]
        ]);

        await desktop.locator('#sidecar-hw-result').waitFor({ state: 'visible' });
        await phone.waitForFunction(() => window.__airtex.regionRecogMode === false);
        await desktop.waitForFunction(() => SidecarHandwriting.isRegionSelecting() === false);

        // 逐像素核验 AI 收到的图片只有红和蓝，零橙色（严格证明非矩形凹套索生效）
        assert.equal(glm.requests.length, reqBeforePinch + 1);
        const lassoColors = await analyzeImageColors(desktop, glm.requests.at(-1).imageUrl);
        assert.ok(lassoColors.red > 25 && lassoColors.blue > 25, `套索送检图应含红与蓝笔迹: ${JSON.stringify(lassoColors)}`);
        assert.equal(lassoColors.orange, 0, `凹槽内的橙色笔迹必须被排除: ${JSON.stringify(lassoColors)}`);
        assert.match(await desktop.locator('#sidecar-hw-result-meta').textContent(), /框选识别.*2 笔/);

        // 点击「置入草稿」：仅移除被套索的红+蓝 2 笔，右上角橙色 1 笔在桌面与手机完整保留
        await desktop.locator('#sidecar-hw-stamp').click();
        await desktop.waitForFunction(n => (state.annotations[1] || []).length === n, baseAnnos + 2);
        const stampedLasso = await desktop.evaluate(() => state.annotations[1].at(-1));
        assert.match(stampedLasso.text, /手机自由圈选/);
        assert.ok(stampedLasso.y < 0.30, `套索置入 Y 坐标应位于左上红笔区域: y=${stampedLasso.y}`);
        await desktop.waitForFunction(() => SidecarHandwriting.getPageDoc(1)?.strokes?.length === 1);
        await phone.waitForFunction(() => window.__airtex.strokes === 1, null, { timeout: 5000 });
        const pcInkAfterLasso = await analyzeCanvasColors(desktop, '#page-wrapper-1 .sidecar-ink-canvas');
        assert.ok(pcInkAfterLasso.orange > 15, '凹槽内未选中的橙色笔迹必须保留');
        assert.equal(pcInkAfterLasso.red, 0, '已识别的红色笔迹已清除');
        assert.equal(pcInkAfterLasso.blue, 0, '已识别的蓝色笔迹已清除');

        // 手机继续补写一笔：总数为 2 笔（橙 + 新紫），绝不会把已删掉的旧笔迹复活
        await phoneTraceDoc([[0.20, 0.66], [0.44, 0.66]], '#9333ea');
        await desktop.waitForFunction(() => SidecarHandwriting.getPageDoc(1)?.strokes?.length === 2);
        assert.equal(await phone.evaluate(() => window.__airtex.strokes), 2);
        console.log('PASS 4: 移动端非矩形自由套索仅送检圈内笔迹，置入仅清除所选笔迹且续写不复活旧笔迹');

        // ---------------------------------------------------------------------
        // 5. 左键普通点击识别按钮：兼容整页识别，置入后清空剩余笔迹
        // ---------------------------------------------------------------------
        glm.setReply('整页剩余内容 $O+P=3$');
        await showTools();
        await recogBtn.click();
        await desktop.locator('#sidecar-hw-result').waitFor({ state: 'visible' });
        assert.equal(await desktop.locator('#sidecar-hw-result-meta').isVisible(), false, '整页识别不显示局部框选标签');
        await desktop.locator('#sidecar-hw-stamp').click();
        await desktop.waitForFunction(n => (state.annotations[1] || []).length === n, baseAnnos + 3);
        await desktop.waitForFunction(() => SidecarHandwriting.getPageDoc(1)?.strokes?.length === 0);
        await phone.waitForFunction(() => window.__airtex.strokes === 0, null, { timeout: 5000 });
        console.log('PASS 5: 左键整页识别与置入清空规则完全兼容');

        // ---------------------------------------------------------------------
        // 6. 开启 PDF 并排同步后：在 PDF 区域手写并分别用电脑矩形框选、手机自由圈选识别，
        //    置入公式必须精准落在 PDF 手写对应位置（0 < x < 0.98，非 sidecar 区域），且草稿区域仍落在 x > 1
        // ---------------------------------------------------------------------
        await showTools();
        await desktop.locator('#sidecar-hw-pdf').click();
        await phone.waitForFunction(() => window.__airtex.sidecarWithPdf === true && window.__airtex.sidecarBgLoaded === true);
        await phone.locator('#resetViewBtn').tap();
        await phone.waitForTimeout(100);

        // 在 PDF 左侧写两笔（上红、下绿），在右侧草稿纸写一笔（上蓝）
        // 世界坐标中 PDF 占 [-1, 0]，草稿占 [0, 1]
        await phoneTraceDoc([[-0.76, 0.22], [-0.42, 0.22]], '#dc2626'); // PDF 上部红 (relX ≈ 0.24, relY ≈ 0.22)
        await phoneTraceDoc([[-0.62, 0.68], [-0.28, 0.68]], '#16a34a'); // PDF 下部绿 (relX ≈ 0.38, relY ≈ 0.68)
        await phoneTraceDoc([[0.24, 0.26], [0.58, 0.26]], '#2563eb');   // 草稿纸上部蓝 (relX ≈ 1.24, relY ≈ 0.26)
        await desktop.waitForFunction(() => SidecarHandwriting.getPageDoc(1)?.strokes?.length === 3);

        // 6a. 电脑端在 PDF 区域（overlay 左半区）矩形框选上部红色笔迹 -> 置入落在 PDF 上部对应位置
        await showTools();
        await recogBtn.click({ button: 'right' });
        await desktop.locator('#sidecar-region-overlay').waitFor({ state: 'visible' });
        const pdfOverlayBox = await desktop.locator('#sidecar-region-overlay').boundingBox();
        const reqBeforePdfPc = glm.requests.length;
        glm.setReply('PDF 电脑框选 $E=mc^2$');
        // withPdf 时 overlay 覆盖 [PDF(0..0.5), Sidecar(0.5..1.0)]；PDF 的 x=0.24..0.58 对应 overlay 的 0.12..0.29
        await desktop.mouse.move(pdfOverlayBox.x + pdfOverlayBox.width * 0.08, pdfOverlayBox.y + pdfOverlayBox.height * 0.16);
        await desktop.mouse.down();
        await desktop.mouse.move(pdfOverlayBox.x + pdfOverlayBox.width * 0.33, pdfOverlayBox.y + pdfOverlayBox.height * 0.28, { steps: 6 });
        assert.equal((await desktop.locator('.sidecar-region-badge').textContent()).trim(), '已选 1 笔');
        await desktop.mouse.up();

        await desktop.locator('#sidecar-hw-result').waitFor({ state: 'visible' });
        assert.equal(glm.requests.length, reqBeforePdfPc + 1);
        const pdfPcColors = await analyzeImageColors(desktop, glm.requests.at(-1).imageUrl);
        assert.ok(pdfPcColors.red > 25 && pdfPcColors.green === 0 && pdfPcColors.blue === 0,
            `电脑框选 PDF 上部红笔应只送检红色: ${JSON.stringify(pdfPcColors)}`);
        assert.match(await desktop.locator('#sidecar-hw-stamp').textContent(), /置入 PDF/);

        const annosBeforePdf = await desktop.evaluate(() => (state.annotations[1] || []).length);
        await desktop.locator('#sidecar-hw-stamp').click();
        await desktop.waitForFunction(n => (state.annotations[1] || []).length === n, annosBeforePdf + 1);
        const stampedPdfPc = await desktop.evaluate(() => state.annotations[1].at(-1));
        assert.match(stampedPdfPc.text, /E=mc\^2/);
        assert.ok(stampedPdfPc.x > 0.15 && stampedPdfPc.x < 0.35, `PDF 电脑框选公式应落在 PDF 左侧对应位置而非草稿本: x=${stampedPdfPc.x}`);
        assert.ok(stampedPdfPc.y > 0.15 && stampedPdfPc.y < 0.30, `PDF 电脑框选公式 Y 应匹配手写位置: y=${stampedPdfPc.y}`);
        const isSidecarOnlyPc = await desktop.evaluate(id =>
            document.querySelector(`.text-annotation[data-id="${id}"]`)?.classList.contains('sidecar-only-anno'), stampedPdfPc.id);
        assert.equal(isSidecarOnlyPc, false, '置入 PDF 的公式不得标记为 sidecar-only-anno');
        await desktop.waitForFunction(() => SidecarHandwriting.getPageDoc(1)?.strokes?.length === 2);

        // 6b. 手机端在 PDF 下部自由圈选绿色笔迹 -> 置入落在 PDF 下部对应位置
        await showTools();
        await recogBtn.click({ button: 'right' });
        await phone.waitForFunction(() => window.__airtex.regionRecogMode === true);
        glm.setReply('PDF 手机圈选 $F=ma$');
        await phoneTraceDoc([
            [-0.70, 0.60],
            [-0.20, 0.60],
            [-0.20, 0.76],
            [-0.70, 0.76]
        ]);
        await desktop.locator('#sidecar-hw-result').waitFor({ state: 'visible' });
        assert.match(await desktop.locator('#sidecar-hw-stamp').textContent(), /置入 PDF/);
        await desktop.locator('#sidecar-hw-stamp').click();
        await desktop.waitForFunction(n => (state.annotations[1] || []).length === n, annosBeforePdf + 2);
        const stampedPdfMobile = await desktop.evaluate(() => state.annotations[1].at(-1));
        assert.match(stampedPdfMobile.text, /F=ma/);
        assert.ok(stampedPdfMobile.x > 0.28 && stampedPdfMobile.x < 0.48, `PDF 手机圈选公式应落在 PDF 对应位置而非草稿本: x=${stampedPdfMobile.x}`);
        assert.ok(stampedPdfMobile.y > 0.60 && stampedPdfMobile.y < 0.76, `PDF 手机圈选公式 Y 应匹配手写位置: y=${stampedPdfMobile.y}`);
        await desktop.waitForFunction(() => SidecarHandwriting.getPageDoc(1)?.strokes?.length === 1);

        // 6c. 剩余右侧无界草稿本上的蓝色笔迹整页识别 -> 依然精准落在无界草稿本区域 (x > 1.0)
        glm.setReply('草稿本公式 $a+b=c$');
        await showTools();
        await recogBtn.click();
        await desktop.locator('#sidecar-hw-result').waitFor({ state: 'visible' });
        assert.match(await desktop.locator('#sidecar-hw-stamp').textContent(), /置入草稿/);
        await desktop.locator('#sidecar-hw-stamp').click();
        await desktop.waitForFunction(n => (state.annotations[1] || []).length === n, annosBeforePdf + 3);
        const stampedDraft = await desktop.evaluate(() => state.annotations[1].at(-1));
        assert.match(stampedDraft.text, /a\+b=c/);
        assert.ok(stampedDraft.x > 1.15 && stampedDraft.x < 1.35, `无界草稿本手写仍应落在草稿本对应位置: x=${stampedDraft.x}`);
        console.log('PASS 6: PDF 并排手写（电脑框选与手机圈选）识别后精准置入 PDF 对应位置，无界草稿本笔迹仍置入草稿本');

        // ---------------------------------------------------------------------
        // 7. 识别卡住时：电脑端与手机端识别按钮均保持可点，再按一次立即取消，随后可立刻重新识别
        // ---------------------------------------------------------------------
        await phoneTraceDoc([[0.22, 0.42], [0.56, 0.42]], '#2563eb');
        await desktop.waitForFunction(() => SidecarHandwriting.getPageDoc(1)?.strokes?.length === 1);

        // 7a. 电脑端点击无界草稿本识别按钮 -> 卡住 -> 再点同一按钮取消
        let releaseHang = glm.hold();
        await showTools();
        await recogBtn.click();
        await desktop.waitForFunction(() => document.getElementById('sidecar-hw-recognize')?.getAttribute('aria-label') === '取消识别');
        assert.equal(await recogBtn.isEnabled(), true, '识别中草稿本识别按钮必须保持可点用于取消');
        await phone.waitForFunction(() => window.__airtex.busy === true && document.getElementById('recognizeBtn').textContent === '取消识别');
        assert.equal(await phone.locator('#recognizeBtn').isEnabled(), true, '识别中手机端识别按钮必须保持可点用于取消');

        await recogBtn.click();
        await desktop.waitForFunction(() => document.getElementById('sidecar-hw-recognize')?.getAttribute('aria-label') !== '取消识别');
        await phone.waitForFunction(() => window.__airtex.busy === false);
        releaseHang();

        // 7b. 手机端点击识别按钮 -> 卡住 -> 再点手机端“取消识别”取消 -> 立即重新识别成功
        releaseHang = glm.hold();
        await phone.locator('#recognizeBtn').tap();
        await phone.waitForFunction(() => window.__airtex.busy === true && document.getElementById('recognizeBtn').textContent === '取消识别');
        await phone.locator('#recognizeBtn').tap();
        await phone.waitForFunction(() => window.__airtex.busy === false);
        releaseHang();

        glm.setReply('取消后重试成功 $k=9$');
        await phone.locator('#recognizeBtn').tap();
        await desktop.locator('#sidecar-hw-result').waitFor({ state: 'visible' });
        assert.match(await desktop.locator('#sidecar-hw-code').inputValue(), /k=9/);
        console.log('PASS 7: 无界草稿本与手机端识别卡住时再点识别按钮均能立即取消，且随后可立刻重试成功');

        assert.deepEqual(errors, [], '全流程零前端报错');
    } finally {
        await browser.close();
        await py.stop();
        await new Promise(r => glm.server.close(r));
    }
})().catch(err => {
    console.error(err);
    process.exitCode = 1;
});
