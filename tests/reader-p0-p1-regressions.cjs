// 回归测试：跨页箭头不被下一页遮挡（实时绘制与落盘像素/命中）、未初始化 bubbleOffset 批注球拖拽、
// 预览↔编辑切换公式栏显隐、以及 QuantumSnippetEngine getter 模式原地修改缓存失效。
const path = require('node:path');
const assert = require('node:assert/strict');
const { fixture, startServer, instrument, loadFixture, deps } = require('./reader-performance.cjs');
const { chromium } = require(path.join(deps, 'playwright'));
const sharp = require(path.join(deps, 'sharp'));

async function countRedPixels(page, clip) {
    const png = await page.screenshot({ clip });
    const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    let red = 0;
    for (let i = 0; i < data.length; i += 4) {
        const r = data[i], g = data[i + 1], b = data[i + 2];
        // #f87171 opaque ~(248,113,113) or 0.5-opacity preview over white ~(251,184,184)
        if (r > 190 && (r - g) > 40 && (r - b) > 40) red++;
    }
    return { red, total: info.width * info.height };
}

(async () => {
    const fixtures = { 'regressions.pdf': await fixture('text', 4) };
    const server = await startServer(fixtures);
    const browser = await chromium.launch({
        executablePath: process.env.READER_TEST_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
        headless: true,
    });
    const errors = [];
    const pass = msg => console.log('PASS ' + msg);
    try {
        const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
        page.on('pageerror', err => errors.push(String(err)));
        await page.goto(`http://127.0.0.1:${server.address().port}/LOCALPdfReader.html`);
        await instrument(page);
        await loadFixture(page, 'regressions.pdf');
        await page.evaluate(async () => {
            await state.annotationsReady;
            updateZoom(0.75);
        });
        await page.waitForFunction(() => !state.isZooming);
        await page.evaluate(() => {
            ensurePdfPage(1);
            ensurePdfPage(2);
            els.container.scrollTop = Math.max(0, pdfPageTop(1) + state.pageDimensions[0].height * state.scale - 320);
        });
        await page.waitForFunction(() => state.pagesRendered.has(1) && state.pagesRendered.has(2));

        // 1. 跨页画箭头：实时预览与松手落盘后均不得被第 2 页画布遮挡
        const iso = await page.evaluate(() => getComputedStyle(document.getElementById('page-wrapper-1')).isolation);
        assert.equal(iso, 'auto', '.page-wrapper must not create an isolated stacking context');

        await page.locator('[data-tool="arrow"]').click();
        const geom = await page.evaluate(() => {
            const r1 = document.getElementById('page-wrapper-1').getBoundingClientRect();
            const r2 = document.getElementById('page-wrapper-2').getBoundingClientRect();
            return {
                x1: r1.left + r1.width * 0.45,
                y1: r1.bottom - 90,
                x2: r2.left + r2.width * 0.55,
                y2: r2.top + 160,
                clipOnPage2: {
                    x: Math.round(r2.left + r2.width * 0.42),
                    y: Math.round(r2.top + 35),
                    width: Math.round(r2.width * 0.22),
                    height: 110,
                },
            };
        });

        await page.mouse.move(geom.x1, geom.y1);
        await page.mouse.down();
        await page.mouse.move(geom.x2, geom.y2, { steps: 10 });
        await page.waitForTimeout(80);

        const duringDraw = await countRedPixels(page, geom.clipOnPage2);
        assert.ok(duringDraw.red >= 25, `cross-page arrow preview must be visible on page 2, got ${duringDraw.red} red px`);

        await page.mouse.up();
        await page.waitForTimeout(80);

        const afterDraw = await countRedPixels(page, geom.clipOnPage2);
        assert.ok(afterDraw.red >= 25, `final cross-page arrow must be visible on page 2, got ${afterDraw.red} red px`);

        const hitInfo = await page.evaluate(() => {
            const line = document.querySelector('#annotation-layer-1 line[stroke="#f87171"]');
            if (!line) return { ok: false, reason: 'missing line' };
            const m = line.getScreenCTM();
            const a = new DOMPoint(line.x1.baseVal.value, line.y1.baseVal.value).matrixTransform(m);
            const b = new DOMPoint(line.x2.baseVal.value, line.y2.baseVal.value).matrixTransform(m);
            // Sample a point clearly inside page 2 (80% along the segment)
            const px = a.x + (b.x - a.x) * 0.8;
            const py = a.y + (b.y - a.y) * 0.8;
            const stack = document.elementsFromPoint(px, py);
            const lineIdx = stack.indexOf(line);
            const p2Canvas = document.querySelector('#page-wrapper-2 canvas');
            const canvasIdx = stack.indexOf(p2Canvas);
            return { ok: lineIdx !== -1 && (canvasIdx === -1 || lineIdx < canvasIdx), lineIdx, canvasIdx };
        });
        assert.equal(hitInfo.ok, true, `cross-page arrow must paint & hit-test above page 2 canvas: ${JSON.stringify(hitInfo)}`);
        pass('跨页箭头在绘制中与松手后均清晰显示在第 2 页上方且可命中');

        // 2. 批注球拖拽（初始无 bubbleOffset）与二次拖拽
        await page.evaluate(() => {
            state.currentTool = 'cursor';
            updateToolButtons();
            els.container.scrollTop = 0;
            state.annotations[1] = [{
                id: 'bubble-drag-test',
                type: 'parenthesis',
                color: '#f87171',
                rects: [{ x: 0.25, y: 0.25, w: 0.2, h: 0.04 }],
                note: '初始笔记内容',
            }];
            renderAnnotations(1);
        });
        await page.waitForTimeout(60);

        const preBubbleOffset = await page.evaluate(() => state.annotations[1][0].bubbleOffset);
        assert.equal(preBubbleOffset, undefined, 'renderAnnotations must not mutate anno.bubbleOffset');

        const bubbleLocator = page.locator('#annotation-layer-1 .bubble-tail').locator('..').locator('..');
        const box1 = await bubbleLocator.boundingBox();
        assert.ok(box1 && box1.width > 0, 'note bubble must be rendered');

        const cx1 = box1.x + box1.width / 2;
        const cy1 = box1.y + box1.height / 2;
        await page.mouse.move(cx1, cy1);
        await page.mouse.down();
        await page.mouse.move(cx1 + 64, cy1 + 48, { steps: 8 });
        await page.mouse.up();
        await page.waitForTimeout(80);

        assert.deepEqual(errors, [], 'dragging a bubble without initial bubbleOffset must not throw');
        const afterDrag1 = await page.evaluate(() => state.annotations[1][0].bubbleOffset);
        assert.ok(afterDrag1 && afterDrag1.x > 0.02 && afterDrag1.y > 0.02, `bubbleOffset must persist after first drag: ${JSON.stringify(afterDrag1)}`);

        const box2 = await bubbleLocator.boundingBox();
        assert.ok(Math.abs((box2.x - box1.x) - 64) < 6 && Math.abs((box2.y - box1.y) - 48) < 6,
            `bubble screen position must move with drag: dx=${box2.x - box1.x}, dy=${box2.y - box1.y}`);

        // Second drag from persisted offset
        const cx2 = box2.x + box2.width / 2;
        const cy2 = box2.y + box2.height / 2;
        await page.mouse.move(cx2, cy2);
        await page.mouse.down();
        await page.mouse.move(cx2 - 30, cy2 - 20, { steps: 6 });
        await page.mouse.up();
        await page.waitForTimeout(80);

        const box3 = await bubbleLocator.boundingBox();
        assert.ok(Math.abs((box3.x - box2.x) + 30) < 6 && Math.abs((box3.y - box2.y) + 20) < 6,
            `second bubble drag must move cleanly from persisted offset: dx=${box3.x - box2.x}, dy=${box3.y - box2.y}`);
        pass('未曾拖动过的批注球首次与二次拖拽均平滑生效且无脚本异常');

        // 3. 点击已有笔记批注球 -> 预览态公式栏隐藏 -> 点「编辑」公式栏显示 -> 点「取消」公式栏重新隐藏
        await bubbleLocator.click();
        await page.waitForFunction(() => !els.noteModal.classList.contains('hidden'));
        assert.equal(await page.evaluate(() => document.getElementById('formula-input-bar').hidden), true,
            'formula bar must stay hidden in preview mode');

        await page.locator('#toggle-edit-btn').click();
        await page.waitForFunction(() => state.isEditingNote);
        assert.equal(await page.evaluate(() => document.getElementById('formula-input-bar').hidden), false,
            'formula bar must appear when toggling an existing note from preview to edit mode');

        await page.locator('#toggle-edit-btn').click();
        await page.waitForFunction(() => !state.isEditingNote);
        assert.equal(await page.evaluate(() => document.getElementById('formula-input-bar').hidden), true,
            'formula bar must hide again when leaving edit mode back to preview mode');
        pass('已有笔记预览↔编辑切换时公式输入栏显隐完全同步');

        // 4. QuantumSnippetEngine getter 模式原地修改数组中间项能即时刷新缓存
        const snippetOk = await page.evaluate(() => {
            const ta = document.createElement('textarea');
            const list = [
                { trigger: 'aa', replacement: 'A', options: 'mA', enabled: true },
                { trigger: 'bb', replacement: 'B1', options: 'mA', enabled: true },
                { trigger: 'cc', replacement: 'C', options: 'mA', enabled: true },
            ];
            const engine = new window.QuantumSnippetEngine(ta, () => list, { onlyEnabled: true });
            const first = engine.getSnippets();
            if (first.length !== 3) return 'initial count mismatch';
            list[1].enabled = false;
            const second = engine.getSnippets();
            if (second.length !== 2) return 'disable middle item not reflected';
            list[1].enabled = true;
            list[1].replacement = 'B2';
            const third = engine.getSnippets();
            const bItem = third.find(s => s.trigger === 'bb');
            if (!bItem || bItem.replacement !== 'B2') return 'in-place replacement edit not reflected';
            return 'ok';
        });
        assert.equal(snippetOk, 'ok', `QuantumSnippetEngine dynamic cache failed: ${snippetOk}`);
        pass('QuantumSnippetEngine 动态列表原地修改即时刷新缓存');

        assert.deepEqual(errors, [], 'no uncaught browser errors');
        console.log('ALL_P0_P1_REGRESSION_CHECKS_PASSED');
    } finally {
        await browser.close();
        server.close();
    }
})().catch(err => { console.error(err); process.exit(1); });
