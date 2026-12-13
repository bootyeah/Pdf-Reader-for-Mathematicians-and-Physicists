// node tests/reader-hand-zoom.cjs
// 使用真实浏览器和合成密集文字页。检查首个移动事件的位移，耗时只报告，不依赖机器速度。
const assert = require('node:assert/strict');
const path = require('node:path');
const { fixture, startServer, instrument, loadFixture, deps } = require('./reader-performance.cjs');
const { chromium } = require(path.join(deps, 'playwright'));

(async () => {
    const server = await startServer({ 'dense.pdf': await fixture('dense', 12), 'next.pdf': await fixture('text', 2) });
    let browser;
    try {
        browser = await chromium.launch({
            executablePath: process.env.READER_TEST_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
            headless: true
        });
        const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
        const errors = [];
        page.on('pageerror', e => errors.push(e.message));
        await page.goto('http://127.0.0.1:' + server.address().port + '/LOCALPdfReader.html');
        await instrument(page);
        await loadFixture(page, 'dense.pdf');
        await page.evaluate(() => { els.container.scrollTop = pdfPageTop(4) + 35; });
        await page.waitForFunction(() => state.pagesRendered.has(4) && !pageRenderJobs.size && !renderTimers.size);
        const resumed = await page.evaluate(async () => {
            const p = await state.pdfDoc.getPage(4);
            const getLinks = p.getAnnotations;
            const links = document.getElementById('link-layer-4');
            delete links._linksKey;
            let resolveLinks;
            const gate = new Promise(r => { resolveLinks = r; });
            let entered;
            const waiting = new Promise(r => { entered = r; });
            p.getAnnotations = () => { entered(); return gate; };
            try {
                const first = renderPageHighQuality(4, true);
                await waiting;
                const canvas = document.getElementById('canvas-4');
                cancelPageRendering(4);
                resolveLinks([]);
                await first;
                const incomplete = !state.pagesRendered.has(4);
                p.getAnnotations = getLinks;
                await renderPageHighQuality(4);
                return [incomplete, canvas === document.getElementById('canvas-4'), state.pagesRendered.has(4)];
            } finally {
                p.getAnnotations = getLinks;
                resolveLinks([]);
            }
        });
        assert.deepEqual(resumed, [true, true, true]);
        console.log('PASS 补绘中断后保留已完成的同倍率位图，继续补齐文字和链接层');
        await page.evaluate(() => {
            const layer = document.getElementById('text-layer-4');
            const save = window.saveAnnotationsToStorage;
            const resume = window.resumePdfWorkAfterHandDrag;
            window.probe = {
                drafts: 0, resumes: 0, layer, word: layer.querySelector('span'),
                factor: layer.style.getPropertyValue('--scale-factor'),
                wheel: () => els.container.dispatchEvent(new WheelEvent('wheel', {
                    bubbles: true, cancelable: true, ctrlKey: true, deltaY: -120
                }))
            };
            window.saveAnnotationsToStorage = (...args) => { probe.drafts++; return save(...args); };
            window.resumePdfWorkAfterHandDrag = () => { probe.resumes++; return resume(); };
            window.addEventListener('pointerdown', e => { probe.lag = performance.now() - e.timeStamp; }, true);
            performAction(() => { state.annotations[1][0].text = 'edited'; }, [1]);
        });
        assert.equal(await page.evaluate(() => probe.drafts), 1, '编辑动作仍立即保存草稿');

        const scroll = () => page.evaluate(() => els.container.scrollTop);
        const cursor = () => page.evaluate(() => getComputedStyle(document.elementFromPoint(655, 600)).cursor);
        const lags = [];
        for (const hold of [0, 380, 0, 0]) {
            await page.mouse.move(655, 600);
            const start = await scroll();
            await page.keyboard.down('Space');
            if (hold) await page.waitForTimeout(hold);
            await page.mouse.down();
            await page.mouse.move(655, 552);
            assert.equal(await scroll(), start + 48, '第一次移动即产生完整位移');
            assert.equal(await cursor(), 'grabbing');
            lags.push(Math.round(await page.evaluate(() => probe.lag)));
            await page.mouse.up();
            assert.equal(await cursor(), 'grab');
            await page.keyboard.up('Space');
            await page.evaluate(() => cancelPendingSpaceSave());
        }
        assert.deepEqual(await page.evaluate(() => [probe.drafts, probe.resumes, isHandDragBusy()]), [1, 4, false]);
        await page.evaluate(() => updateSaveStatus(false));
        console.log('PASS 立即和延迟拖动，首帧不复制批注，每次只恢复一次。按下鼠标的事件延迟 (ms)', lags);

        // 同一任务内交错滚轮、按键和按下鼠标，验证抓手不会同步冲刷待处理的缩放。
        const initial = await page.evaluate(() => {
            probe.wheel();
            probe.wheel();
            window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space' }));
            document.elementFromPoint(655, 600).dispatchEvent(new MouseEvent('mousedown', {
                bubbles: true, cancelable: true, button: 0, buttons: 1, clientX: 655, clientY: 600
            }));
            return [state.scale, state.handDrag.isDragging];
        });
        assert.deepEqual(initial, [1, true]);
        await page.waitForFunction(() => state.scale === 1.2);
        await page.waitForFunction(() => !state.isZooming && state.pagesRendered.has(4));
        assert.equal(await page.evaluate(() => state.handDrag.isDragging), true, '停稳后仍保持抓手捕获');
        const afterZoom = await scroll();
        await page.evaluate(() => window.dispatchEvent(new MouseEvent('mousemove', { buttons: 1, clientX: 655, clientY: 560 })));
        assert.equal(await scroll(), afterZoom + 40, '缩放后继续拖动不跳回旧位置');
        assert.deepEqual(await page.evaluate(() => [state.isZooming, isHandDragBusy(), renderTimers.size]), [false, true, 0]);
        await page.evaluate(() => window.dispatchEvent(new Event('blur')));
        await page.waitForFunction(() => !state.isZooming && !isHandDragBusy() && state.pagesRendered.has(4));
        assert.equal(await page.evaluate(() => probe.resumes), 6);
        console.log('PASS 同帧滚轮合并，拖动时暂停重绘，失焦后恢复');

        const box = await page.evaluate(() => {
            const span = [...probe.layer.querySelectorAll('span')].find(s =>
                s.textContent.startsWith('theorem') && s.getBoundingClientRect().top > 250);
            const rect = span.getBoundingClientRect();
            return { x: rect.left, y: rect.top + rect.height / 2, width: rect.width };
        });
        await page.mouse.move(box.x + 1, box.y);
        await page.mouse.down();
        await page.mouse.move(box.x + box.width - 1, box.y, { steps: 5 });
        await page.mouse.up();
        assert.equal(await page.evaluate(() => getSelection().toString().trim()), 'theorem');
        for (const scale of [1.71, .85, 1.1]) {
            await page.evaluate(scale => updateZoom(scale), scale);
            await page.waitForFunction(() => !state.isZooming && state.pagesRendered.has(4));
            const geometry = await page.evaluate(() => {
                const a = probe.layer.getBoundingClientRect(), b = document.getElementById('canvas-4').getBoundingClientRect();
                return {
                    reused: probe.word.isConnected && probe.layer.style.getPropertyValue('--scale-factor') === probe.factor,
                    aligned: ['left', 'top', 'width', 'height'].every(k => Math.abs(a[k] - b[k]) < .1),
                    selection: getSelection().toString().trim()
                };
            });
            assert.deepEqual(geometry, { reused: true, aligned: true, selection: 'theorem' });
        }
        await page.evaluate(() => getSelection().removeAllRanges());
        console.log('PASS 放大、缩小后文字层和画布对齐，原生选区与字词节点保持不变');

        await page.locator('#hand-tool-btn').click();
        await page.setViewportSize({ width: 1220, height: 860 });
        await page.waitForFunction(() => {
            const viewer = els.container, rect = viewer.getBoundingClientRect();
            const hand = document.getElementById('pdf-hand-surface').getBoundingClientRect();
            return hand.left === rect.left + viewer.clientLeft && hand.top === rect.top + viewer.clientTop &&
                hand.width === viewer.clientWidth && hand.height === viewer.clientHeight;
        });
        const start = await scroll();
        await page.mouse.move(655, 600);
        await page.mouse.down({ button: 'middle' });
        await page.mouse.move(655, 550);
        await page.mouse.up({ button: 'middle' });
        assert.equal(await scroll(), start + 50);
        await page.locator('.tool-btn[data-tool="highlight"]').click();
        assert.equal(await page.evaluate(() => state.isHandToolActive || isHandDragBusy()), false);
        assert.notEqual(await cursor(), 'grab');
        console.log('PASS 工具栏抓手、中键、窗口调宽和批注工具切换');

        const previousScale = await page.evaluate(async () => {
            const file = new File([await (await fetch('/fixtures/next.pdf')).blob()], 'next.pdf', { type: 'application/pdf' });
            const scale = state.scale;
            probe.wheel();
            window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space' }));
            await loadPDFFromFile(file);
            return scale;
        });
        await page.waitForFunction(() => state.pdfDoc?.numPages === 2 && state.pagesRendered.has(1));
        assert.deepEqual(await page.evaluate(() => [isHandDragBusy(), state.isZooming, state.scale]), [false, false, previousScale]);
        assert.deepEqual(errors, []);
        assert.deepEqual(await page.evaluate(() => readerTest.errors), []);
        console.log('PASS 切换文档清理旧抓手和待处理的滚轮请求');
    } finally {
        await browser?.close();
        server.close();
    }
})().catch(e => { console.error(e); process.exitCode = 1; });
