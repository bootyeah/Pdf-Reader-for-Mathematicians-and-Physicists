// Chat protocol regressions with local static files and scripted SSE; no model calls.
const assert = require('node:assert/strict');
const path = require('node:path');
const { fixture, startServer, instrument, loadFixture, deps } = require('./reader-performance.cjs');
const { chromium } = require(path.join(deps, 'playwright'));

(async () => {
    const server = await startServer({
        'sample.pdf': await fixture('text', 200),
        'long.pdf': await fixture('text', 400)
    });
    let browser;
    const errors = [];
    try {
        browser = await chromium.launch({ executablePath: process.env.READER_TEST_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true });
        const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
        page.on('pageerror', error => errors.push(error.message));
        await page.route('**/api/ai-config', route => route.fulfill({ json: {
            model: 'Kimi-K3.1-Pro', models: ['GLM-5.3-Flash'], thinking: 'high', revision: 'ai-regression',
            model_thinking: { 'Kimi-K3.1-Pro': 'high', 'GLM-5.3-Flash': 'high' },
            model_capabilities: { 'Kimi-K3.1-Pro': { can_disable: false }, 'GLM-5.3-Flash': { can_disable: false } }
        } }));
        await page.addInitScript(() => {
            const originalFetch = window.fetch.bind(window);
            window.aiTest = { controller: null, requests: [] };
            window.fetch = (input, init) => {
                if (new URL(typeof input === 'string' ? input : input.url, location.href).pathname !== '/api/chat') return originalFetch(input, init);
                window.aiTest.requests.push(JSON.parse(init.body));
                return Promise.resolve(new Response(new ReadableStream({ start(controller) {
                    window.aiTest.controller = controller;
                    init.signal.addEventListener('abort', () => controller.error(new DOMException('Stopped', 'AbortError')), { once: true });
                } }), { headers: { 'Content-Type': 'text/event-stream' } }));
            };
        });
        const url = `http://127.0.0.1:${server.address().port}/LOCALPdfReader.html`;
        const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem('pdf_reader_deepseek_chat_state')).history);
        const assistantHistory = async () => (await stored()).filter(m => m.role === 'assistant');
        const lastRequest = () => page.evaluate(() => window.aiTest.requests.at(-1));
        const open = async () => {
            await page.goto(url);
            await page.click('#deepseek-chat-btn');
            await page.waitForFunction(() => document.getElementById('ds-chat-model-label').textContent === 'Kimi-K3.1-Pro');
        };
        const start = async text => {
            await page.evaluate(() => { window.aiTest.controller = null; });
            await page.fill('#ds-chat-input', text);
            await page.click('#ds-chat-send-btn');
            await page.waitForFunction(() => !!window.aiTest.controller);
        };
        const emit = obj => page.evaluate(obj => window.aiTest.controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(obj) + '\n\n')), obj);
        const close = async () => {
            await page.evaluate(() => window.aiTest.controller.close());
            await page.waitForFunction(() => !document.querySelector('#ds-chat-panel.is-streaming'));
        };
        await open();
        assert.equal(await page.locator('#ds-chat-thinking-btn').isDisabled(), true);
        assert.match(await page.locator('#ds-chat-thinking-btn').getAttribute('title'), /不能关闭/);
        await start('first');
        assert.equal(Object.hasOwn(await lastRequest(), 'thinking'), false);
        await emit({ model: 'Kimi-K3.1-Pro', reasoning: ' reasoning\n', delta: ' answer\n' });
        await emit({ done: true });
        await close();
        const expected = { role: 'assistant', content: ' answer\n', reasoning_content: ' reasoning\n', _reader_model: 'Kimi-K3.1-Pro' };
        assert.deepEqual(await assistantHistory(), [expected]);
        await open();
        await open();
        assert.deepEqual(await assistantHistory(), [expected]);
        await start('follow up');
        assert.deepEqual((await lastRequest()).messages.find(m => m.role === 'assistant'), expected);
        await emit({ delta: 'incomplete answer' });
        await close();
        assert.deepEqual(await assistantHistory(), [expected]);
        assert.match(await page.locator('#ds-chat-body').textContent(), /提前结束/);
        console.log('PASS mandatory reasoning, complete Kimi history and repeated reloads');

        await start('truncated');
        await emit({ delta: 'truncated answer' });
        await emit({ error: '输出达到 token 上限，回答未完成' });
        await page.waitForFunction(() => !document.querySelector('#ds-chat-panel.is-streaming'));
        assert.deepEqual(await assistantHistory(), [expected]);
        await start('reasoning only');
        await emit({ reasoning: 'no final content' });
        await emit({ done: true });
        await close();
        assert.deepEqual(await assistantHistory(), [expected]);
        assert.match(await page.locator('#ds-chat-body').textContent(), /未返回正文/);
        await start('stop');
        await emit({ delta: 'stopped answer' });
        await page.click('#ds-chat-stop-btn');
        await page.waitForFunction(() => !document.querySelector('#ds-chat-panel.is-streaming'));
        assert.deepEqual(await assistantHistory(), [expected]);
        assert.match(await page.locator('#ds-chat-body').textContent(), /已停止生成/);
        console.log('PASS EOF, truncation, reasoning-only and stopped outputs are excluded from completed history');

        await page.click('#ds-chat-model-btn');
        await page.click('.ds-chat-model-opt[data-model="GLM-5.3-Flash"]');
        await start('different model');
        assert.equal((await lastRequest()).model, 'GLM-5.3-Flash');
        await emit({ model: 'GLM-5.3-Flash', delta: 'GLM answer' });
        await emit({ done: true });
        await close();
        assert.equal((await assistantHistory()).at(-1)._reader_model, 'GLM-5.3-Flash');
        assert.deepEqual(errors, []);
        console.log('PASS actual response model tags and no JavaScript errors');

        // 底部输入栏：输入框高度与左右按钮严格协调，不受对话正文 A+/A- 字号缩放影响
        const readInputRowHeights = () => page.evaluate(() => ({
            pdf: document.getElementById('ds-chat-pdf-btn').getBoundingClientRect().height,
            input: document.getElementById('ds-chat-input').getBoundingClientRect().height,
            send: document.getElementById('ds-chat-send-btn').getBoundingClientRect().height
        }));
        assert.deepEqual(await readInputRowHeights(), { pdf: 34, input: 34, send: 34 });
        await page.click('#ds-chat-font-in-btn');
        await page.click('#ds-chat-font-in-btn');
        await page.click('#ds-chat-font-in-btn');
        assert.deepEqual(await readInputRowHeights(), { pdf: 34, input: 34, send: 34 });
        await page.fill('#ds-chat-input', '第一行\n第二行');
        assert.ok((await readInputRowHeights()).input > 34, 'Multiline text must auto-grow input');
        await page.fill('#ds-chat-input', '');
        assert.deepEqual(await readInputRowHeights(), { pdf: 34, input: 34, send: 34 });
        console.log('PASS input row height stays aligned at 34px across font-scale changes');

        // PDF 页面转高清图选择器回归测试
        await page.click('#ds-chat-pdf-btn');
        assert.equal(await page.locator('#ds-pdf-picker').isHidden(), true);
        assert.match(await page.locator('.ds-chat-flash').textContent(), /请先打开 PDF/);
        console.log('PASS PDF picker shows friendly hint before opening a PDF');

        await instrument(page);
        await loadFixture(page, 'sample.pdf');
        // 跳转到第 105 页并设置正文偏移 pageOffset=17（正文第 88 页），验证卡片只显示正文页数与图标按钮
        await page.evaluate(() => {
            state.pageOffset = 17;
            els.container.scrollTop = pdfPageTop(105) - 60;
            updateHUDAndOutline();
        });
        await page.waitForFunction(() => state.currentPhysicalPage === 105);

        await page.click('#ds-chat-pdf-btn');
        await page.waitForSelector('#ds-pdf-picker', { state: 'visible' });
        assert.equal(await page.locator('#ds-chat-image-btn').count(), 0);
        assert.equal(await page.locator('#ds-chat-file-input').count(), 0);
        assert.equal(await page.locator('#ds-pdf-range-input').count(), 0);
        assert.equal(await page.locator('#ds-pdf-range-btn').count(), 0);
        assert.equal(await page.locator('#ds-pdf-cur-btn').count(), 0);
        assert.equal(await page.locator('#ds-pdf-pair-btn').count(), 0);
        assert.equal(await page.locator('#ds-pdf-clear-btn').textContent(), '');
        assert.equal(await page.locator('#ds-pdf-locate-btn').textContent(), '');
        assert.equal(await page.locator('#ds-pdf-clear-btn i.ph-trash').count(), 1);
        assert.equal(await page.locator('#ds-pdf-locate-btn i.ph-crosshair').count(), 1);
        assert.equal(await page.locator('#ds-pdf-grid .ds-pdf-card').count(), 200);
        assert.equal(await page.locator('#ds-pdf-grid .ds-pdf-card[data-page="105"].is-current').count(), 1);
        assert.equal(await page.locator('#ds-pdf-grid .ds-pdf-card-logical').count(), 0);

        // 打开选页抽屉应立即自动定位到当前阅读页，且当前页整圈边框与护眼模式均清晰可见
        const assertCardCentered = async (pageNum, label) => {
            await page.waitForFunction((p) => {
                const g = document.getElementById('ds-pdf-grid');
                const c = g && g.querySelector('.ds-pdf-card[data-page="' + p + '"]');
                if (!g || !c) return false;
                const gr = g.getBoundingClientRect();
                const cr = c.getBoundingClientRect();
                const gCenter = gr.top + gr.height / 2;
                const cCenter = cr.top + cr.height / 2;
                const atBottomEdge = g.scrollTop + g.clientHeight >= g.scrollHeight - 4;
                const atTopEdge = g.scrollTop <= 4;
                const fitsFully = cr.height <= gr.height;
                const inView = fitsFully
                    ? (cr.top >= gr.top - 4 && cr.bottom <= gr.bottom + 4)
                    : (Math.abs(cr.top - gr.top) <= 8 || Math.abs(cCenter - gCenter) <= 12);
                return inView && (Math.abs(cCenter - gCenter) <= 36 || !fitsFully || atBottomEdge || atTopEdge);
            }, pageNum, { timeout: 3000 });
            const info = await page.evaluate((p) => {
                const g = document.getElementById('ds-pdf-grid');
                const c = g.querySelector('.ds-pdf-card[data-page="' + p + '"]');
                const gr = g.getBoundingClientRect();
                const cr = c.getBoundingClientRect();
                return {
                    grH: Math.round(gr.height),
                    crH: Math.round(cr.height),
                    topDelta: Math.round(cr.top - gr.top),
                    centerDelta: Math.round((cr.top + cr.height / 2) - (gr.top + gr.height / 2)),
                    visible: cr.bottom > gr.top && cr.top < gr.bottom
                };
            }, pageNum);
            assert.equal(info.visible, true, `${label}: page ${pageNum} must be visible (${JSON.stringify(info)})`);
        };
        await assertCardCentered(105, '200-page auto-locate on open');

        const curCardStyles = await page.evaluate(() => {
            const cur = document.querySelector('#ds-pdf-grid .ds-pdf-card[data-page="105"]');
            const normal = document.querySelector('#ds-pdf-grid .ds-pdf-card[data-page="106"]');
            const light = {
                curBorder: getComputedStyle(cur).borderColor,
                normalBorder: getComputedStyle(normal).borderColor,
                curShadow: getComputedStyle(cur).boxShadow
            };
            document.body.classList.add('eye-protection-mode');
            const eye = {
                curBorder: getComputedStyle(cur).borderColor,
                normalBorder: getComputedStyle(normal).borderColor,
                curShadow: getComputedStyle(cur).boxShadow
            };
            document.body.classList.remove('eye-protection-mode');
            return { light, eye };
        });
        assert.notEqual(curCardStyles.light.curBorder, curCardStyles.light.normalBorder, 'Current page border must stand out in light mode');
        assert.notEqual(curCardStyles.light.curShadow, 'none', 'Current page must have subtle border ring in light mode');
        assert.notEqual(curCardStyles.eye.curBorder, curCardStyles.eye.normalBorder, 'Current page border must stand out in eye-protection mode');
        assert.notEqual(curCardStyles.eye.curShadow, 'none', 'Current page must have subtle border ring in eye-protection mode');

        const cardLayout = await page.evaluate(() => {
            const card = document.querySelector('#ds-pdf-grid .ds-pdf-card[data-page="105"]');
            const thumb = card.querySelector('.ds-pdf-card-thumb');
            const foot = card.querySelector('.ds-pdf-card-foot');
            const frontNum = document.querySelector('#ds-pdf-grid .ds-pdf-card[data-page="17"] .ds-pdf-card-num').textContent;
            return {
                cardH: card.getBoundingClientRect().height,
                thumbH: thumb.getBoundingClientRect().height,
                footH: foot.getBoundingClientRect().height,
                numText: foot.querySelector('.ds-pdf-card-num').textContent,
                curBadge: foot.querySelector('.ds-pdf-card-cur')?.textContent || '',
                frontNum
            };
        });
        assert.ok(cardLayout.cardH >= 200, `Expected full card height >= 200, got ${cardLayout.cardH}`);
        assert.ok(cardLayout.thumbH >= 190, `Expected thumb height >= 190, got ${cardLayout.thumbH}`);
        assert.ok(cardLayout.footH >= 28, `Expected footer height >= 28, got ${cardLayout.footH}`);
        assert.equal(cardLayout.numText, '第 88 页');
        assert.equal(cardLayout.curBadge, '当前页');
        assert.equal(cardLayout.frontNum, '前 1 页');

        await page.waitForFunction(() => {
            const img = document.querySelector('#ds-pdf-grid .ds-pdf-card[data-page="105"] .ds-pdf-card-img');
            return !!img && !img.hidden && img.src.startsWith('data:image/jpeg');
        });
        if (process.env.READER_TEST_ARTIFACTS === '1') {
            await page.locator('#ds-chat-panel').screenshot({ path: path.join(__dirname, 'results', 'pdf-picker-current-highlight.png') });
            await page.evaluate(() => document.body.classList.add('eye-protection-mode'));
            await page.locator('#ds-chat-panel').screenshot({ path: path.join(__dirname, 'results', 'pdf-picker-eye-protection.png') });
            await page.evaluate(() => document.body.classList.remove('eye-protection-mode'));
        }

        await page.click('#ds-pdf-grid .ds-pdf-card[data-page="105"]');
        assert.deepEqual(await page.locator('#ds-pdf-grid .ds-pdf-card.is-selected').evaluateAll(els => els.map(e => e.dataset.page)), ['105']);
        if (process.env.READER_TEST_ARTIFACTS === '1') {
            await page.locator('#ds-chat-panel').screenshot({ path: path.join(__dirname, 'results', 'pdf-picker-preview.png') });
        }
        await page.click('#ds-pdf-grid .ds-pdf-card[data-page="106"]');
        assert.deepEqual(await page.locator('#ds-pdf-grid .ds-pdf-card.is-selected').evaluateAll(els => els.map(e => e.dataset.page)), ['105', '106']);
        assert.match(await page.locator('#ds-pdf-status').textContent(), /P\.88, P\.89/);
        assert.match(await page.locator('#ds-pdf-confirm-btn').textContent(), /添加高清图 \(2\)/);
        await page.click('#ds-pdf-clear-btn');
        assert.equal(await page.locator('#ds-pdf-grid .ds-pdf-card.is-selected').count(), 0);
        assert.equal(await page.locator('#ds-pdf-confirm-btn').isDisabled(), true);

        // 滚回顶部再点「定位当前页」图标按钮能回到第 105 页
        await page.evaluate(() => { document.getElementById('ds-pdf-grid').scrollTop = 0; });
        await page.click('#ds-pdf-locate-btn');
        await page.waitForFunction(() => {
            const g = document.getElementById('ds-pdf-grid');
            const c = g.querySelector('.ds-pdf-card[data-page="105"]');
            const gr = g.getBoundingClientRect();
            const cr = c.getBoundingClientRect();
            return cr.bottom > gr.top && cr.top < gr.bottom;
        });

        await page.click('#ds-pdf-grid .ds-pdf-card[data-page="104"]');
        await page.click('#ds-pdf-grid .ds-pdf-card[data-page="107"]', { modifiers: ['Shift'] });
        assert.deepEqual(await page.locator('#ds-pdf-grid .ds-pdf-card.is-selected').evaluateAll(els => els.map(e => [e.dataset.page, e.querySelector('.ds-pdf-card-order').textContent])), [['104', '1'], ['105', '2'], ['106', '3'], ['107', '4']]);

        await page.keyboard.press('Escape');
        assert.equal(await page.locator('#ds-pdf-picker').isHidden(), true);
        assert.equal(await page.locator('#ds-chat-panel').isVisible(), true);
        console.log('PASS 200-page card layout, icon bar, logical-only page labels, Shift selection and Escape');

        await page.click('#ds-chat-pdf-btn');
        await page.waitForSelector('#ds-pdf-picker', { state: 'visible' });
        assert.equal(await page.locator('#ds-pdf-clear-btn').isDisabled(), true);
        await page.click('#ds-pdf-grid .ds-pdf-card[data-page="105"]');
        await page.click('#ds-pdf-grid .ds-pdf-card[data-page="106"]');
        await page.click('#ds-pdf-confirm-btn');
        await page.waitForSelector('#ds-pdf-picker', { state: 'hidden' });
        await page.waitForSelector('#ds-chat-thumbs.show');
        assert.deepEqual(await page.locator('#ds-chat-thumbs .ds-thumb-badge').evaluateAll(els => els.map(e => e.textContent)), ['P.88', 'P.89']);

        const thumbDims = await page.evaluate(async () => {
            const imgs = Array.from(document.querySelectorAll('#ds-chat-thumbs .ds-thumb img'));
            return Promise.all(imgs.map(el => new Promise(resolve => {
                const probe = new Image();
                probe.onload = () => resolve({ prefix: el.src.slice(0, 22), w: probe.naturalWidth, h: probe.naturalHeight });
                probe.src = el.src;
            })));
        });
        assert.equal(thumbDims.length, 2);
        for (const dim of thumbDims) {
            assert.equal(dim.prefix, 'data:image/png;base64,');
            assert.ok(dim.w >= 1400 && dim.h >= 2000, `Expected HD image, got ${dim.w}x${dim.h}`);
        }

        // 再次打开抽屉：即便已有其他已选页，只要主视图翻到第 160 页，打开仍应自动定位到当前页 160
        await page.evaluate(() => {
            els.container.scrollTop = pdfPageTop(160) - 60;
            updateHUDAndOutline();
        });
        await page.waitForFunction(() => state.currentPhysicalPage === 160);
        await page.click('#ds-chat-pdf-btn');
        await page.waitForSelector('#ds-pdf-picker', { state: 'visible' });
        assert.deepEqual(await page.locator('#ds-pdf-grid .ds-pdf-card.is-selected').evaluateAll(els => els.map(e => e.dataset.page)), ['105', '106']);
        await assertCardCentered(160, 'reopen picker with existing selections must still auto-locate to current page 160');
        await page.click('#ds-pdf-cancel-btn');
        assert.equal(await page.locator('#ds-chat-thumbs .ds-thumb').count(), 2);

        // 点击已放入对话框的图片缩略图内部，弹出裁剪窗口并验证框选、调整、Esc 取消、应用裁剪与还原原图
        const firstOrigDim = thumbDims[0];
        await page.click('#ds-chat-thumbs .ds-thumb:first-child');
        await page.waitForSelector('#ds-crop-modal', { state: 'visible' });
        await page.waitForFunction(() => {
            const w = document.getElementById('ds-crop-canvas-wrap');
            return w && w.getBoundingClientRect().width > 80 && w.getBoundingClientRect().height > 80;
        });
        assert.equal(await page.locator('#ds-crop-reset-btn').isDisabled(), true);
        assert.equal(await page.locator('.ds-crop-hint').count(), 0);
        if (process.env.READER_TEST_ARTIFACTS === '1') {
            await page.locator('#ds-crop-modal').screenshot({ path: path.join(__dirname, 'results', 'crop-modal-full.png') });
        }

        // 直接在整页上拖拽框选区域
        const wrapBox = await page.locator('#ds-crop-canvas-wrap').boundingBox();
        await page.mouse.move(wrapBox.x + wrapBox.width * 0.12, wrapBox.y + wrapBox.height * 0.10);
        await page.mouse.down();
        await page.mouse.move(wrapBox.x + wrapBox.width * 0.88, wrapBox.y + wrapBox.height * 0.52, { steps: 10 });
        await page.mouse.up();
        assert.equal(await page.locator('#ds-crop-reset-btn').isDisabled(), false);

        // 双击裁剪框不应触发确认或关闭弹窗
        await page.locator('#ds-crop-box').dblclick();
        assert.equal(await page.locator('#ds-crop-modal').isVisible(), true);

        // 拖动右下角手柄微调选区
        const seBox = await page.locator('.ds-crop-corner-se').boundingBox();
        await page.mouse.move(seBox.x + seBox.width / 2, seBox.y + seBox.height / 2);
        await page.mouse.down();
        await page.mouse.move(seBox.x + seBox.width / 2 - 14, seBox.y + seBox.height / 2 - 12, { steps: 6 });
        await page.mouse.up();

        // 按 Esc 只关闭裁剪弹窗，不关闭对话面板且不改动原图
        await page.keyboard.press('Escape');
        await page.waitForSelector('#ds-crop-modal', { state: 'hidden' });
        assert.equal(await page.locator('#ds-chat-panel').isVisible(), true);
        assert.equal(await page.locator('#ds-chat-thumbs .ds-thumb.is-cropped').count(), 0);

        // 再次点击缩略图并应用裁剪
        await page.click('#ds-chat-thumbs .ds-thumb:first-child');
        await page.waitForSelector('#ds-crop-modal', { state: 'visible' });
        await page.waitForFunction(() => document.getElementById('ds-crop-canvas-wrap').getBoundingClientRect().width > 80);
        const wrapBox2 = await page.locator('#ds-crop-canvas-wrap').boundingBox();
        await page.mouse.move(wrapBox2.x + wrapBox2.width * 0.10, wrapBox2.y + wrapBox2.height * 0.08);
        await page.mouse.down();
        await page.mouse.move(wrapBox2.x + wrapBox2.width * 0.85, wrapBox2.y + wrapBox2.height * 0.48, { steps: 10 });
        await page.mouse.up();
        if (process.env.READER_TEST_ARTIFACTS === '1') {
            await page.mouse.move(wrapBox2.x + wrapBox2.width * 0.5, wrapBox2.y + wrapBox2.height * 0.3);
            await page.locator('#ds-crop-modal').screenshot({ path: path.join(__dirname, 'results', 'crop-modal-active.png') });
            await page.evaluate(() => document.body.classList.add('eye-protection-mode'));
            await page.locator('#ds-crop-modal').screenshot({ path: path.join(__dirname, 'results', 'crop-modal-eye-protection.png') });
            await page.evaluate(() => document.body.classList.remove('eye-protection-mode'));
        }
        await page.click('#ds-crop-confirm-btn');
        await page.waitForSelector('#ds-crop-modal', { state: 'hidden' });
        assert.equal(await page.locator('#ds-chat-thumbs .ds-thumb:first-child.is-cropped').count(), 1);
        if (process.env.READER_TEST_ARTIFACTS === '1') {
            await page.locator('#ds-chat-panel').screenshot({ path: path.join(__dirname, 'results', 'chat-thumbs-cropped.png') });
        }

        const croppedDim = await page.evaluate(() => new Promise(resolve => {
            const el = document.querySelector('#ds-chat-thumbs .ds-thumb:first-child img');
            const probe = new Image();
            probe.onload = () => resolve({ prefix: el.src.slice(0, 22), w: probe.naturalWidth, h: probe.naturalHeight, src: el.src });
            probe.src = el.src;
        }));
        assert.equal(croppedDim.prefix, 'data:image/png;base64,');
        assert.ok(croppedDim.w > firstOrigDim.w * 0.65 && croppedDim.w < firstOrigDim.w * 0.85, `Expected cropped width ~75% of ${firstOrigDim.w}, got ${croppedDim.w}`);
        assert.ok(croppedDim.h > firstOrigDim.h * 0.30 && croppedDim.h < firstOrigDim.h * 0.50, `Expected cropped height ~40% of ${firstOrigDim.h}, got ${croppedDim.h}`);

        // 再次打开已裁剪图片的弹窗，应保留上次裁剪框且可「还原原图」
        await page.click('#ds-chat-thumbs .ds-thumb:first-child');
        await page.waitForSelector('#ds-crop-modal', { state: 'visible' });
        assert.equal(await page.locator('#ds-crop-reset-btn').isDisabled(), false);
        await page.click('#ds-crop-reset-btn');
        assert.equal(await page.locator('#ds-crop-reset-btn').isDisabled(), true);
        await page.click('#ds-crop-confirm-btn');
        await page.waitForSelector('#ds-crop-modal', { state: 'hidden' });
        assert.equal(await page.locator('#ds-chat-thumbs .ds-thumb.is-cropped').count(), 0);

        // 重新裁剪一次以便校验发送出去的载荷为裁剪后的高清图
        await page.click('#ds-chat-thumbs .ds-thumb:first-child');
        await page.waitForSelector('#ds-crop-modal', { state: 'visible' });
        const wrapBox3 = await page.locator('#ds-crop-canvas-wrap').boundingBox();
        await page.mouse.move(wrapBox3.x + wrapBox3.width * 0.10, wrapBox3.y + wrapBox3.height * 0.08);
        await page.mouse.down();
        await page.mouse.move(wrapBox3.x + wrapBox3.width * 0.85, wrapBox3.y + wrapBox3.height * 0.48, { steps: 8 });
        await page.mouse.up();
        await page.click('#ds-crop-confirm-btn');
        await page.waitForSelector('#ds-crop-modal', { state: 'hidden' });
        const finalCroppedUrl = await page.locator('#ds-chat-thumbs .ds-thumb:first-child img').getAttribute('src');

        await start('请总结这两页内容');
        const sentContent = (await lastRequest()).messages.at(-1).content;
        assert.equal(Array.isArray(sentContent), true);
        assert.deepEqual(sentContent.map(part => part.type), ['text', 'image_url', 'image_url']);
        assert.equal(sentContent[0].text, '请总结这两页内容');
        assert.equal(sentContent[1].image_url.url, finalCroppedUrl, 'First sent image must be the cropped PNG');
        assert.ok(sentContent[2].image_url.url.startsWith('data:image/png;base64,'));
        await emit({ model: 'GLM-5.3-Flash', delta: '已收到两页高清图' });
        await emit({ done: true });
        await close();
        assert.equal(await page.locator('#ds-chat-thumbs .ds-thumb').count(), 0);
        console.log('PASS attachment image crop modal, reset, Escape guard and cropped payload');

        // 编辑含图片的对话历史：应展示已有图片并支持逐张删除、取消不改动、保存修改与保存并重发
        const imgUserMsg = page.locator('#ds-chat-body .ds-msg-user').last();
        assert.equal(await imgUserMsg.locator('.ds-bubble .ds-chat-img').count(), 2);
        await imgUserMsg.locator('.ds-msg-edit').click();
        assert.equal(await imgUserMsg.locator('.ds-edit-thumbs .ds-edit-thumb').count(), 2);
        if (process.env.READER_TEST_ARTIFACTS === '1') {
            await page.locator('#ds-chat-panel').screenshot({ path: path.join(__dirname, 'results', 'edit-history-thumbs.png') });
        }
        // 删除一张后点取消：气泡与历史应保持 2 张图不变
        await imgUserMsg.locator('.ds-edit-thumb-del').first().click();
        assert.equal(await imgUserMsg.locator('.ds-edit-thumbs .ds-edit-thumb').count(), 1);
        await imgUserMsg.locator('.ds-edit-cancel').click();
        assert.equal(await imgUserMsg.locator('.ds-bubble .ds-chat-img').count(), 2);

        // 再次编辑并删掉第 1 张后点「保存修改」：气泡只剩第 2 张图
        await imgUserMsg.locator('.ds-msg-edit').click();
        assert.equal(await imgUserMsg.locator('.ds-edit-thumbs .ds-edit-thumb').count(), 2);
        await imgUserMsg.locator('.ds-edit-thumb-del').first().click();
        await imgUserMsg.locator('.ds-edit-save').click();
        assert.equal(await imgUserMsg.locator('.ds-bubble .ds-chat-img').count(), 1);
        assert.equal(await imgUserMsg.locator('.ds-bubble .ds-chat-img').first().getAttribute('src'), sentContent[2].image_url.url);

        // 再次编辑并删掉最后一张图后点「保存并重发」：请求变为纯文本且气泡不再含图片
        await imgUserMsg.locator('.ds-msg-edit').click();
        assert.equal(await imgUserMsg.locator('.ds-edit-thumbs .ds-edit-thumb').count(), 1);
        await imgUserMsg.locator('.ds-edit-thumb-del').first().click();
        assert.equal(await imgUserMsg.locator('.ds-edit-thumbs').isHidden(), true);
        await page.evaluate(() => { window.aiTest.controller = null; });
        await imgUserMsg.locator('.ds-edit-resend').click();
        await page.waitForFunction(() => !!window.aiTest.controller);
        assert.equal(await imgUserMsg.locator('.ds-bubble .ds-chat-img').count(), 0);
        assert.equal((await lastRequest()).messages.at(-1).content, '请总结这两页内容');
        await emit({ model: 'GLM-5.3-Flash', delta: '已按纯文本重发' });
        await emit({ done: true });
        await close();
        console.log('PASS editing user history messages shows and deletes images cleanly');

        // 400 页虚拟列表回归：加宽面板使行高显著大于估算值，验证打开即准确定位与单次点击定位按钮准确居中
        await loadFixture(page, 'long.pdf');
        await page.evaluate(() => {
            document.getElementById('ds-chat-panel').style.width = '560px';
            els.container.scrollTop = pdfPageTop(285) - 60;
            updateHUDAndOutline();
        });
        await page.waitForFunction(() => state.currentPhysicalPage === 285);
        await page.click('#ds-chat-pdf-btn');
        await page.waitForSelector('#ds-pdf-picker', { state: 'visible' });
        await assertCardCentered(285, '400-page virtual auto-locate on open (page 285)');
        // 滚到顶部后单次点击定位按钮应一次居中到 285
        await page.evaluate(() => { document.getElementById('ds-pdf-grid').scrollTop = 0; });
        await page.waitForTimeout(80);
        await page.click('#ds-pdf-locate-btn');
        await assertCardCentered(285, '400-page virtual locate button single-click (page 285)');
        await page.click('#ds-pdf-cancel-btn');

        // 翻到末尾附近第 395 页再次打开，不应被旧 scrollHeight 截断
        await page.evaluate(() => {
            els.container.scrollTop = pdfPageTop(395) - 60;
            updateHUDAndOutline();
        });
        await page.waitForFunction(() => state.currentPhysicalPage === 395);
        await page.click('#ds-chat-pdf-btn');
        await page.waitForSelector('#ds-pdf-picker', { state: 'visible' });
        await assertCardCentered(395, '400-page virtual auto-locate near end (page 395)');
        await page.click('#ds-pdf-cancel-btn');

        assert.deepEqual(errors, []);
        console.log('PASS 400-page virtual picker auto-locate and single-click locate accuracy');
    } finally {
        if (browser) await browser.close();
        await new Promise(resolve => server.close(resolve));
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
