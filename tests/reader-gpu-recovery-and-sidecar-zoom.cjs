// Real-browser verification for:
// 1. Bounded VRAM on sidecar ink canvases at extreme zoom + HiDPI, cache eviction on detach/fold,
//    and automatic self-healing recovery after Canvas 2D GPU contextlost / contextrestored without user zoom.
// 2. Smooth & fast Ctrl+Wheel zooming while connected to sidecar handwriting: zero ink canvas
//    reallocations mid-zoom, proportional high-zoom step speed, crisp settle redraw, and zero DOM thrashing.
const assert = require('node:assert/strict');
const path = require('node:path');
const { fixture, startServer, loadFixture, deps } = require('./reader-performance.cjs');
const { chromium } = require(path.join(deps, 'playwright'));

(async () => {
    const server = await startServer({ 'book.pdf': await fixture('text', 12) });
    let browser;
    try {
        browser = await chromium.launch({
            executablePath: process.env.READER_TEST_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
            headless: true
        });
        const context = await browser.newContext({
            viewport: { width: 1520, height: 960 },
            deviceScaleFactor: 2
        });
        const page = await context.newPage();
        const errors = [];
        page.on('pageerror', e => errors.push(String(e)));

        await page.goto(`http://127.0.0.1:${server.address().port}/index.html`);
        await page.evaluate(() => {
            window.readerTest = { renders: [], errors: [], completed: new WeakSet(), start: 0 };
            const original = pdfjsLib;
            window.pdfjsLib = {
                ...original,
                getDocument(...args) {
                    const task = original.getDocument(...args);
                    task.promise.then(doc => {
                        const getPage = doc.getPage.bind(doc);
                        doc.getPage = (...pageArgs) => getPage(...pageArgs).then(p => {
                            if (!p.__testRender) {
                                p.__testRender = true;
                                const render = p.render.bind(p);
                                p.render = options => {
                                    const ev = { page: p.pageNumber, scale: options.viewport.scale, start: performance.now(), end: null };
                                    readerTest.renders.push(ev);
                                    const rt = render(options);
                                    rt.promise.then(() => { ev.end = performance.now(); }, () => { ev.cancelled = true; });
                                    return rt;
                                };
                            }
                            return p;
                        });
                    }, () => {});
                    return task;
                }
            };
        });
        await loadFixture(page, 'book.pdf');
        await page.waitForFunction(() => state.pagesRendered.has(1) && !state.annotationsLoading);

        // Enable eye-protection mode + open infinite sidecar (matches real user setup)
        await page.evaluate(() => {
            document.body.classList.add('eye-protection-mode');
            toggleSidecar(true, true);
        });

        // Inject realistic dense handwriting strokes on page 1 via PhoneHandwriting.drawMapped
        // and simulate active sidecar with 200% spread width (`with-pdf`) at 400% zoom on 2x HiDPI!
        const boundedCheck = await page.evaluate(async () => {
            const strokes = [];
            for (let s = 0; s < 180; s++) {
                const ox = (s % 15) * 60 + 20;
                const oy = Math.floor(s / 15) * 90 + 40;
                const pts = [];
                for (let k = 0; k < 25; k++) pts.push([ox + k * 2, oy + Math.sin(k * 0.4) * 10]);
                strokes.push({ k: 'pen', c: '#dc2626', w: 2.5, p: pts });
            }
            updateZoom(4.0);
            await new Promise(r => setTimeout(r, 420));
            const wrapper = document.getElementById('page-wrapper-1');
            const layer = wrapper.querySelector('.sidecar-hw-layer');
            layer.classList.add('with-pdf');
            const inkCanvas = wrapper.querySelector('.sidecar-ink-canvas');
            const board = { w: 1000, h: 1414, infinite: true, strokes };
            PhoneHandwriting.drawMapped(inkCanvas, board, { withPdf: true });
            const rect = inkCanvas.getBoundingClientRect();
            const rawIdealBytes = Math.round(rect.width * devicePixelRatio) * Math.round(rect.height * devicePixelRatio) * 4;
            const actualBytes = inkCanvas.width * inkCanvas.height * 4;
            // Verify red ink pixels exist on right half
            const ctx = inkCanvas.getContext('2d');
            const img = ctx.getImageData(Math.floor(inkCanvas.width * 0.5), 0, Math.floor(inkCanvas.width * 0.5), inkCanvas.height).data;
            let redCount = 0;
            for (let i = 0; i < img.length; i += 4) {
                if (img[i + 3] > 60 && img[i] > 160 && img[i] - img[i + 1] > 60) redCount++;
            }
            return {
                cssW: Math.round(rect.width),
                cssH: Math.round(rect.height),
                dpr: devicePixelRatio,
                w: inkCanvas.width,
                h: inkCanvas.height,
                actualBytes,
                rawIdealBytes,
                redCount
            };
        });
        assert.ok(boundedCheck.w <= 3072 && boundedCheck.h <= 3072,
            `Sidecar ink canvas dimensions must be bounded <= 3072px at 400% HiDPI spread: ${JSON.stringify(boundedCheck)}`);
        assert.ok(boundedCheck.actualBytes <= 20 * 1024 * 1024 + 65536,
            `Sidecar ink canvas bytes must stay <= 20 MiB (unbounded would be ${(boundedCheck.rawIdealBytes / 1048576).toFixed(1)} MiB): ${JSON.stringify(boundedCheck)}`);
        assert.ok(boundedCheck.rawIdealBytes > 100 * 1024 * 1024,
            `Test setup must exercise >100 MiB unbounded pressure, got ${(boundedCheck.rawIdealBytes / 1048576).toFixed(1)} MiB`);
        assert.ok(boundedCheck.redCount > 500, `Bounded ink canvas must still render crisp strokes, got ${boundedCheck.redCount} red px`);
        console.log(`PASS 1: 400% HiDPI 双页展开草稿画布显存从 ${(boundedCheck.rawIdealBytes / 1048576).toFixed(1)} MiB 收敛至 ${(boundedCheck.actualBytes / 1048576).toFixed(1)} MiB (${boundedCheck.w}x${boundedCheck.h})`);

        // Reset zoom to 1.0 and verify Ctrl+Wheel zooming:
        // - Exact 1.0 -> 1.1 -> 1.2 for initial 2 notches
        // - Fast proportional progression above 1.2 (10 notches reaches >= 2.8x instead of slow 2.0x)
        // - ZERO sidecar ink canvas reallocations during the entire wheel zoom gesture!
        await page.evaluate(async () => {
            updateZoom(1.0);
            await new Promise(r => setTimeout(r, 400));
            const wrapper = document.getElementById('page-wrapper-1');
            const layer = wrapper.querySelector('.sidecar-hw-layer');
            layer.classList.remove('with-pdf');
            // Seed real pageDocs via SidecarHandwriting's draw path by triggering a single wheel-zoom check with ink
            const inkCanvas = wrapper.querySelector('.sidecar-ink-canvas');
            const strokes = [];
            for (let s = 0; s < 120; s++) {
                strokes.push({ k: 'pen', c: '#dc2626', w: 2, p: [[80 + (s % 10) * 80, 80 + Math.floor(s / 10) * 90], [140 + (s % 10) * 80, 120 + Math.floor(s / 10) * 90]] });
            }
            window.__testBoard = { w: 1000, h: 1414, infinite: true, strokes };
            PhoneHandwriting.drawMapped(inkCanvas, window.__testBoard, { withPdf: false });
        });

        const zoomAudit = await page.evaluate(async () => {
            const inkCanvas = document.querySelector('#page-wrapper-1 .sidecar-ink-canvas');
            const origDrawMapped = PhoneHandwriting.drawMapped;
            let drawCallsDuringZoom = 0;
            let inkResizesDuringZoom = 0;
            PhoneHandwriting.drawMapped = function (...args) {
                if (state.isZooming) drawCallsDuringZoom++;
                return origDrawMapped.apply(this, args);
            };
            const widthDesc = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'width');
            Object.defineProperty(inkCanvas, 'width', {
                configurable: true,
                get() { return widthDesc.get.call(this); },
                set(v) {
                    if (state.isZooming) inkResizesDuringZoom++;
                    widthDesc.set.call(this, v);
                }
            });

            const frames = [];
            let lastTs = performance.now();
            let measuring = true;
            const rafLoop = (ts) => {
                if (!measuring) return;
                frames.push(ts - lastTs);
                lastTs = ts;
                requestAnimationFrame(rafLoop);
            };
            requestAnimationFrame(rafLoop);

            const scales = [];
            for (let i = 0; i < 10; i++) {
                els.container.dispatchEvent(new WheelEvent('wheel', {
                    bubbles: true, cancelable: true, ctrlKey: true, deltaY: -120, clientX: 600, clientY: 450
                }));
                await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
                scales.push(state.scale);
            }
            measuring = false;
            await new Promise(r => setTimeout(r, 420));
            delete inkCanvas.width;
            PhoneHandwriting.drawMapped = origDrawMapped;
            frames.sort((a, b) => a - b);
            const p95 = frames[Math.floor(frames.length * 0.95)] || 0;
            return { scales, drawCallsDuringZoom, inkResizesDuringZoom, p95, finalScale: state.scale, settled: !state.isZooming };
        });

        assert.equal(zoomAudit.scales[0], 1.1, `First wheel notch from 1.0 must land on 1.1: ${JSON.stringify(zoomAudit.scales)}`);
        assert.equal(zoomAudit.scales[1], 1.2, `Second wheel notch must land on 1.2: ${JSON.stringify(zoomAudit.scales)}`);
        assert.ok(zoomAudit.finalScale >= 2.8, `10 wheel notches must proportionally reach >= 2.8x (was slow 2.0x), got ${zoomAudit.finalScale} (${JSON.stringify(zoomAudit.scales)})`);
        assert.equal(zoomAudit.inkResizesDuringZoom, 0, 'Sidecar ink canvas must NEVER reallocate during wheel zoom');
        assert.equal(zoomAudit.drawCallsDuringZoom, 0, 'Sidecar ink must NEVER trigger full drawMapped redraws during wheel zoom');
        assert.equal(zoomAudit.settled, true, 'Zoom must settle cleanly');
        assert.ok(zoomAudit.p95 < 40, `Wheel zoom frame P95 must stay smooth (<40ms), got ${zoomAudit.p95.toFixed(1)}ms`);
        console.log(`PASS 2: 滚轮缩放 10 格直达 ${Math.round(zoomAudit.finalScale * 100)}% (缩放过程零画布重建/零重绘, P95=${zoomAudit.p95.toFixed(1)}ms)`);

        // Test 3: GPU Context Loss & Automatic Self-Healing Recovery (NO user zoom needed!)
        await page.waitForFunction(() => state.pagesRendered.has(1));
        const recovery = await page.evaluate(async () => {
            const oldCanvas = document.getElementById('canvas-1');
            assertExists = Boolean(oldCanvas && oldCanvas.width > 0 && oldCanvas.height > 0);
            const countNonWhite = (canvas) => {
                if (!canvas || !canvas.width || !canvas.height) return 0;
                const d = canvas.getContext('2d').getImageData(0, 0, Math.min(canvas.width, 600), Math.min(canvas.height, 400)).data;
                let n = 0;
                for (let i = 0; i < d.length; i += 4) {
                    if (d[i + 3] > 50 && (d[i] < 240 || d[i + 1] < 240 || d[i + 2] < 240)) n++;
                }
                return n;
            };
            const beforePixels = countNonWhite(oldCanvas);
            const rendersBefore = readerTest.renders.length;

            // Simulate GPU process crash wiping canvas backing store to transparent + dispatching contextlost & contextrestored
            oldCanvas.getContext('2d').clearRect(0, 0, oldCanvas.width, oldCanvas.height);
            const blankPixels = countNonWhite(oldCanvas);

            const lostEvt = new Event('contextlost', { cancelable: true, bubbles: false });
            oldCanvas.dispatchEvent(lostEvt);
            const prevented = lostEvt.defaultPrevented;

            await new Promise(r => setTimeout(r, 50));
            const restoredEvt = new Event('contextrestored', { cancelable: false, bubbles: false });
            oldCanvas.dispatchEvent(restoredEvt);

            // Wait for automatic recovery WITHOUT touching zoom or scrolling!
            const deadline = performance.now() + 5000;
            while (performance.now() < deadline) {
                const curCanvas = document.getElementById('canvas-1');
                if (state.pagesRendered.has(1) && curCanvas && curCanvas !== oldCanvas && curCanvas.width > 0) {
                    break;
                }
                await new Promise(r => setTimeout(r, 40));
            }
            const recoveredCanvas = document.getElementById('canvas-1');
            const afterPixels = countNonWhite(recoveredCanvas);
            return {
                assertExists,
                beforePixels,
                blankPixels,
                prevented,
                replacedCanvas: recoveredCanvas !== oldCanvas,
                afterPixels,
                rendersAdded: readerTest.renders.length - rendersBefore,
                pageRenderedFlag: state.pagesRendered.has(1)
            };
        });

        assert.equal(recovery.assertExists, true);
        assert.ok(recovery.beforePixels > 500, `PDF page 1 must initially have rendered ink/graphics: ${recovery.beforePixels}`);
        assert.equal(recovery.blankPixels, 0, 'Simulated GPU loss must clear canvas to blank');
        assert.equal(recovery.prevented, true, 'contextlost event MUST call preventDefault() so Chromium restores the context');
        assert.equal(recovery.replacedCanvas, true, 'Recovered page must swap in a fresh live canvas');
        assert.equal(recovery.pageRenderedFlag, true, 'Recovered page must complete rendering cleanly');
        assert.ok(recovery.afterPixels > 500, `PDF page 1 must automatically repaint without user zoom: ${recovery.afterPixels}`);
        console.log(`PASS 3: 模拟 GPU 进程重启触发 contextlost 后无需手动缩放即自动重绘恢复 (${recovery.beforePixels} -> 0 -> ${recovery.afterPixels} px)`);

        // Test 4: Verify silent context loss detection on focus (isContextLost() === true without DOM event)
        const silentRecovery = await page.evaluate(async () => {
            const curCanvas = document.getElementById('canvas-1');
            const ctx = curCanvas._ctx2d || curCanvas.getContext('2d');
            curCanvas._ctx2d = ctx;
            ctx.clearRect(0, 0, curCanvas.width, curCanvas.height);
            const origIsLost = ctx.isContextLost;
            ctx.isContextLost = () => true;
            window.dispatchEvent(new Event('focus'));
            const deadline = performance.now() + 5000;
            while (performance.now() < deadline) {
                const nextCanvas = document.getElementById('canvas-1');
                if (state.pagesRendered.has(1) && nextCanvas && nextCanvas !== curCanvas && nextCanvas.width > 0) break;
                await new Promise(r => setTimeout(r, 40));
            }
            ctx.isContextLost = origIsLost;
            const nextCanvas = document.getElementById('canvas-1');
            const d = nextCanvas.getContext('2d').getImageData(0, 0, Math.min(nextCanvas.width, 600), Math.min(nextCanvas.height, 400)).data;
            let nonWhite = 0;
            for (let i = 0; i < d.length; i += 4) {
                if (d[i + 3] > 50 && (d[i] < 240 || d[i + 1] < 240 || d[i + 2] < 240)) nonWhite++;
            }
            return { replaced: nextCanvas !== curCanvas, nonWhite };
        });
        assert.equal(silentRecovery.replaced, true, 'Silent isContextLost() must trigger automatic canvas replacement on resume');
        assert.ok(silentRecovery.nonWhite > 500, `Silent context loss must restore painted PDF content: ${silentRecovery.nonWhite}`);
        console.log(`PASS 4: 静默上下文失效 (isContextLost=true) 恢复窗口焦点时自动检测并重绘 (${silentRecovery.nonWhite} px)`);

        // Test 5: Detach into cachedPdfPages & fold sidecar release ink VRAM cleanly
        const detachRelease = await page.evaluate(async () => {
            updateZoom(1.5);
            await new Promise(r => setTimeout(r, 380));
            const wrapper = document.getElementById('page-wrapper-1');
            const inkCanvas = wrapper.querySelector('.sidecar-ink-canvas');
            PhoneHandwriting.drawMapped(inkCanvas, window.__testBoard, { withPdf: false });
            const beforeW = inkCanvas.width;
            // Fold sidecar -> must release ink backing store immediately
            toggleSidecar(false, true);
            const foldedW = inkCanvas.width;
            // Re-open sidecar, draw again, then scroll far away so page 1 moves into cachedPdfPages
            toggleSidecar(true, true);
            PhoneHandwriting.drawMapped(inkCanvas, window.__testBoard, { withPdf: false });
            const reopenedW = inkCanvas.width;
            scrollPdfPageIntoView(12, 'start');
            await new Promise(r => setTimeout(r, 200));
            const cachedEntry = cachedPdfPages.get(1);
            const cachedInkW = cachedEntry ? cachedEntry.wrapper.querySelector('.sidecar-ink-canvas')?.width : -1;
            return { beforeW, foldedW, reopenedW, cachedInkW };
        });
        assert.ok(detachRelease.beforeW > 0 && detachRelease.reopenedW > 0);
        assert.equal(detachRelease.foldedW, 0, 'Folding sidecar must release sidecar ink canvas VRAM');
        assert.equal(detachRelease.cachedInkW, 0, 'Detaching a page into cachedPdfPages must release its sidecar ink canvas VRAM');
        console.log('PASS 5: 折叠草稿本与页面离屏缓存均即时释放草稿笔迹画布显存 (width=0)');

        assert.deepEqual(errors, [], `Zero uncaught browser errors allowed, got: ${JSON.stringify(errors)}`);
        console.log('ALL_GPU_RECOVERY_AND_SIDECAR_ZOOM_TESTS_PASSED');
    } finally {
        await browser?.close();
        server.close();
    }
})().catch(e => {
    console.error(e);
    process.exitCode = 1;
});
