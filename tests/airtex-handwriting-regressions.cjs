// Mobile connected handwriting regression tests covering:
// 1. Lasso move release stays at moved position (no staticCanvas snap-back) and Undo updates pixels immediately without zooming.
// 2. High-volume erasing across 200+ strokes stays responsive and removes rendered ink cleanly.
// 3. Stylus PointerEvent + TouchEvent overlap creates a single stroke without duplication.
// 4. All bottom-center #toast popups are completely suppressed on mobile button interactions.
const assert = require('node:assert/strict');
const path = require('node:path');
const { startServer, deps } = require('./reader-performance.cjs');
const { chromium } = require(path.join(deps, 'playwright'));

(async () => {
    const server = await startServer({});
    const browser = await chromium.launch({
        executablePath: process.env.READER_TEST_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
        headless: true,
    });
    const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 2,
        isMobile: true,
        hasTouch: true,
    });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    const errors = [];
    let remoteDoc = { w: 1000, h: 700, infinite: true, strokes: [] };
    let rev = 0;

    page.on('pageerror', err => errors.push(err.message));
    await page.addInitScript(() => {
        Element.prototype.requestFullscreen = () => Promise.reject(new Error('Fullscreen unavailable'));
        window.WebSocket = class { constructor() { this.readyState = 0; } };
    });

    await page.route('**/api/**', async route => {
        const url = new URL(route.request().url());
        const body = route.request().postDataJSON() || {};
        if (url.pathname === '/api/update') {
            if (Array.isArray(body.appendStrokes)) {
                remoteDoc = { ...remoteDoc, strokes: remoteDoc.strokes.concat(body.appendStrokes) };
            } else if (body.doc) {
                remoteDoc = body.doc;
            }
            rev++;
            return route.fulfill({
                json: { ok: true, accepted: true, rev, mode: 'phone', session: 'hw-reg', clearedSeq: 0, doc: remoteDoc, online: true },
            });
        }
        return route.fulfill({
            json: {
                ok: true, accepted: true, rev, mode: 'phone', session: 'hw-reg', clearedSeq: 0,
                doc: remoteDoc, online: true,
                capabilities: { incrementalUpdate: true, partialMerge: true },
            },
        });
    });

    async function geometry() {
        return page.evaluate(() => {
            const b = document.getElementById('board').getBoundingClientRect();
            return { x: b.x, y: b.y, w: b.width, h: b.height, view: __airtex.view, strokes: __airtex.strokes };
        });
    }

    async function settled() {
        await page.waitForFunction(() => {
            const b = document.getElementById('board'), s = document.getElementById('stage');
            return b.width > 0 && Math.abs(b.clientWidth - s.clientWidth) < 1 && Math.abs(b.clientHeight - s.clientHeight) < 1;
        });
        await page.waitForTimeout(220);
    }

    async function touchStroke(points, stepDelayMs = 0) {
        const g = await geometry();
        for (let i = 0; i < points.length; i++) {
            await cdp.send('Input.dispatchTouchEvent', {
                type: i === 0 ? 'touchStart' : 'touchMove',
                touchPoints: [{ x: g.x + points[i][0] * g.w, y: g.y + points[i][1] * g.h, id: 1 }],
            });
            if (stepDelayMs > 0) await page.waitForTimeout(stepDelayMs);
        }
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await page.waitForTimeout(120);
    }

    // Count red ink pixels inside normalized canvas region [x0, y0, x1, y1]
    async function countRedPixels(x0, y0, x1, y1) {
        return page.evaluate(([rx0, ry0, rx1, ry1]) => {
            const c = document.getElementById('board');
            const ctx = c.getContext('2d');
            const sx = Math.max(0, Math.floor(rx0 * c.width));
            const sy = Math.max(0, Math.floor(ry0 * c.height));
            const sw = Math.max(1, Math.min(c.width - sx, Math.ceil((rx1 - rx0) * c.width)));
            const sh = Math.max(1, Math.min(c.height - sy, Math.ceil((ry1 - ry0) * c.height)));
            const data = ctx.getImageData(sx, sy, sw, sh).data;
            let red = 0;
            for (let i = 0; i < data.length; i += 4) {
                if (data[i] > 160 && data[i] > data[i + 1] + 60 && data[i] > data[i + 2] + 60) red++;
            }
            return red;
        }, [x0, y0, x1, y1]);
    }

    async function countDarkPixels(x0, y0, x1, y1) {
        return page.evaluate(([rx0, ry0, rx1, ry1]) => {
            const c = document.getElementById('board');
            const ctx = c.getContext('2d');
            const sx = Math.max(0, Math.floor(rx0 * c.width));
            const sy = Math.max(0, Math.floor(ry0 * c.height));
            const sw = Math.max(1, Math.min(c.width - sx, Math.ceil((rx1 - rx0) * c.width)));
            const sh = Math.max(1, Math.min(c.height - sy, Math.ceil((ry1 - ry0) * c.height)));
            const data = ctx.getImageData(sx, sy, sw, sh).data;
            let dark = 0;
            for (let i = 0; i < data.length; i += 4) {
                if (data[i] < 120 && data[i + 1] < 120 && data[i + 2] < 120 && data[i + 3] > 120) dark++;
            }
            return dark;
        }, [x0, y0, x1, y1]);
    }

    async function assertNoToast() {
        const info = await page.evaluate(() => {
            const el = document.getElementById('toast');
            if (!el) return { exists: false };
            const style = getComputedStyle(el);
            return {
                exists: true,
                text: el.textContent,
                hasShow: el.classList.contains('show'),
                display: style.display,
            };
        });
        assert.equal(info.text, '', 'toast must remain empty');
        assert.equal(info.hasShow, false, 'toast must never receive .show');
        assert.equal(info.display, 'none', 'toast must stay display:none');
    }

    try {
        await page.goto(`http://127.0.0.1:${server.address().port}/airtex/web/index.html`, { waitUntil: 'networkidle' });
        await settled();

        // --- TEST 1: Bottom-center #toast suppression across button interactions ---
        await page.locator('[data-color="#dc2626"]').tap();
        await assertNoToast();
        await page.locator('#eraserBtn').click();
        await assertNoToast();
        await page.locator('#selectBtn').click();
        await assertNoToast();
        await page.locator('#selectBtn').click(); // back to pen
        await assertNoToast();
        await page.locator('#viewBtn').click();
        await settled();
        await assertNoToast();
        await page.locator('#palmGuardBtn').click();
        await assertNoToast();
        await page.locator('#palmGuardBtn').click();
        await assertNoToast();
        await page.locator('#viewBtn').click();
        await settled();
        await assertNoToast();
        console.log('PASS: all mobile buttons suppress bottom-center #toast popups');

        // --- TEST 2: Lasso move release (NO snap-back!) + immediate Undo pixel update ---
        // Select red pen and draw 2 distinct strokes in left box x=[0.18..0.32], y=[0.35..0.50]
        await page.locator('[data-color="#dc2626"]').tap();
        await touchStroke([[0.20, 0.38], [0.25, 0.42], [0.30, 0.40]]);
        await touchStroke([[0.20, 0.46], [0.26, 0.48], [0.30, 0.46]]);
        await page.waitForTimeout(260);
        assert.equal((await geometry()).strokes, 2, 'two red strokes drawn');

        const redLeftBefore = await countRedPixels(0.14, 0.32, 0.36, 0.54);
        const redRightBefore = await countRedPixels(0.54, 0.32, 0.80, 0.54);
        assert.ok(redLeftBefore > 40, `expected red ink on left before lasso move, got ${redLeftBefore}`);
        assert.equal(redRightBefore, 0, 'right area must be empty before move');

        // Enter lasso selection mode and circle the left box
        await page.locator('#selectBtn').click();
        await assertNoToast();
        await touchStroke([
            [0.14, 0.32], [0.36, 0.32], [0.36, 0.54], [0.14, 0.54], [0.14, 0.33],
        ], 10);
        assert.equal(await page.evaluate(() => __airtex.selection), 2, 'lasso must select both strokes');

        // Drag selection rightward by +0.40 canvas width (from x=0.25 to x=0.65)
        await touchStroke([
            [0.25, 0.43], [0.38, 0.43], [0.52, 0.43], [0.65, 0.43],
        ], 15);
        await page.waitForTimeout(80);

        // CRITICAL CHECK: Immediately after finger release (NO zoom!), ink MUST stay at right and NOT snap back to left!
        const redLeftAfterMove = await countRedPixels(0.14, 0.32, 0.36, 0.54);
        const redRightAfterMove = await countRedPixels(0.54, 0.32, 0.80, 0.54);
        assert.equal(redLeftAfterMove, 0, `lasso move snapped back! leftover red pixels at old position: ${redLeftAfterMove}`);
        assert.ok(redRightAfterMove > 40, `moved red pixels missing at destination after release: ${redRightAfterMove}`);

        // CRITICAL CHECK: Tap Undo immediately (NO zoom!) -> pixels MUST immediately return to left!
        await page.locator('#undoBtn').click();
        await page.waitForTimeout(80);
        const redLeftAfterUndo = await countRedPixels(0.14, 0.32, 0.36, 0.54);
        const redRightAfterUndo = await countRedPixels(0.54, 0.32, 0.80, 0.54);
        assert.ok(redLeftAfterUndo > 40, `Undo did not repaint moved strokes back to original position: ${redLeftAfterUndo}`);
        assert.equal(redRightAfterUndo, 0, `Undo left stale ghost ink at moved position: ${redRightAfterUndo}`);
        console.log('PASS: lasso move release stays at destination (no snap-back) and Undo repaints immediately without zooming');

        // --- TEST 3: High-volume erasing across 220 strokes ---
        // Clear & inject 220 black strokes arranged in a dense grid via server adoption
        await page.evaluate(() => __airtex.clear());
        await page.waitForTimeout(250);
        const manyStrokes = [];
        for (let row = 0; row < 20; row++) {
            for (let col = 0; col < 11; col++) {
                const x = 80 + col * 78;
                const y = 70 + row * 28;
                manyStrokes.push({
                    k: 'pen', c: '#111111', w: 2.5,
                    p: [[x, y], [x + 25, y + 6], [x + 50, y]],
                });
            }
        }
        remoteDoc = { w: 1000, h: 700, infinite: true, strokes: manyStrokes };
        rev++;
        await page.reload({ waitUntil: 'networkidle' });
        await settled();
        assert.equal((await geometry()).strokes, 220, '220 strokes loaded on board');

        // Switch to eraser and sweep across 6 rows in one continuous zigzag drag (70+ strokes)
        await page.locator('#eraserBtn').click();
        await assertNoToast();
        const g = await geometry();
        const worldToNorm = (wx, wy) => [
            (wx - g.view.x) * g.view.scale / g.w,
            (wy - g.view.y) * g.view.scale / g.h,
        ];
        // First benchmark pure in-page JS cost for 100 rapid eraser moves (excluding CDP IPC latency)
        const jsPerf = await page.evaluate(() => {
            const board = document.getElementById('board');
            const r = board.getBoundingClientRect();
            const v = __airtex.view;
            const toClient = (wx, wy) => [r.left + (wx - v.x) * v.scale, r.top + (wy - v.y) * v.scale];
            const pts = [];
            for (let row = 0; row <= 3; row++) {
                const wy = 70 + row * 28 + 2;
                for (let step = 0; step <= 24; step++) {
                    pts.push(toClient(60 + (step / 24) * 880, wy));
                }
            }
            const before = __airtex.strokes;
            const t0 = performance.now();
            board.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 91, pointerType: 'pen', isPrimary: true, clientX: pts[0][0], clientY: pts[0][1], buttons: 1, bubbles: true, cancelable: true }));
            for (let i = 1; i < pts.length; i++) {
                board.dispatchEvent(new PointerEvent('pointermove', { pointerId: 91, pointerType: 'pen', isPrimary: true, clientX: pts[i][0], clientY: pts[i][1], buttons: 1, bubbles: true, cancelable: true }));
            }
            board.dispatchEvent(new PointerEvent('pointerup', { pointerId: 91, pointerType: 'pen', isPrimary: true, clientX: pts[pts.length - 1][0], clientY: pts[pts.length - 1][1], buttons: 0, bubbles: true, cancelable: true }));
            const elapsed = performance.now() - t0;
            return { elapsed, erased: before - __airtex.strokes, remaining: __airtex.strokes };
        });
        assert.ok(jsPerf.erased >= 40, `rapid JS eraser drag should erase 40+ strokes, erased=${jsPerf.erased}`);
        assert.ok(jsPerf.elapsed < 250, `rapid JS eraser drag (100 moves, ${jsPerf.erased} strokes) took too long: ${jsPerf.elapsed.toFixed(1)}ms`);

        // Also run a real CDP touch sweep over rows 6..10 with fine spacing and verify visual canvas pixels cleared cleanly
        const sweepPoints = [];
        for (let row = 6; row <= 10; row++) {
            const wy = 70 + row * 28 + 2;
            const forward = (row % 2) === 0;
            for (let step = 0; step <= 24; step++) {
                const t = forward ? (step / 24) : (1 - step / 24);
                sweepPoints.push(worldToNorm(60 + t * 880, wy));
            }
        }
        await touchStroke(sweepPoints, 0);
        await page.waitForFunction(() => !__airtex.dirty);
        const remaining = (await geometry()).strokes;
        assert.ok(remaining <= 130, `combined eraser sweeps should erase 90+ strokes, remaining=${remaining}`);

        // Verify erased row 8 has ZERO remaining strokes AND ZERO dark pixels on canvas (no stale staticCanvas cache)
        const row8Y = 70 + 8 * 28 + 2;
        const row8LeftInModel = remoteDoc.strokes.filter(s => s.p && s.p.some(pt => Math.abs(pt[1] - row8Y) < 12)).length;
        assert.equal(row8LeftInModel, 0, `row 8 should be completely erased from model, left=${row8LeftInModel}`);
        const [, bandNormY] = worldToNorm(500, row8Y);
        const midDark = await countDarkPixels(0.15, bandNormY - 0.006, 0.85, bandNormY + 0.006);
        assert.equal(midDark, 0, `erased horizontal band still has stale dark pixels: ${midDark}`);
        console.log(`PASS: bulk eraser removed ${220 - remaining} strokes cleanly (100 moves in ${jsPerf.elapsed.toFixed(1)}ms JS time) with zero stale ink`);

        // --- TEST 4: Stylus PointerEvent + TouchEvent overlap does not duplicate strokes ---
        await page.evaluate(() => __airtex.clear());
        await page.waitForTimeout(220);
        await page.locator('#eraserBtn').click(); // back to pen
        const dupCount = await page.evaluate(() => {
            const board = document.getElementById('board');
            const r = board.getBoundingClientRect();
            const mkTouch = (x, y) => {
                try {
                    return new Touch({ identifier: 7, target: board, clientX: x, clientY: y, radiusX: 2, radiusY: 2, force: 0.5 });
                } catch (_) {
                    return { identifier: 7, target: board, clientX: x, clientY: y };
                }
            };
            const p1x = r.left + r.width * 0.3, p1y = r.top + r.height * 0.5;
            const p2x = r.left + r.width * 0.5, p2y = r.top + r.height * 0.5;
            // Fire PointerEvent (pen) immediately followed by overlapping TouchEvent
            board.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 42, pointerType: 'pen', isPrimary: true, clientX: p1x, clientY: p1y, buttons: 1, bubbles: true, cancelable: true }));
            try {
                const t1 = mkTouch(p1x, p1y);
                board.dispatchEvent(new TouchEvent('touchstart', { touches: [t1], targetTouches: [t1], changedTouches: [t1], bubbles: true, cancelable: true }));
            } catch (_) {}
            board.dispatchEvent(new PointerEvent('pointermove', { pointerId: 42, pointerType: 'pen', isPrimary: true, clientX: p2x, clientY: p2y, buttons: 1, bubbles: true, cancelable: true }));
            try {
                const t2 = mkTouch(p2x, p2y);
                board.dispatchEvent(new TouchEvent('touchmove', { touches: [t2], targetTouches: [t2], changedTouches: [t2], bubbles: true, cancelable: true }));
            } catch (_) {}
            board.dispatchEvent(new PointerEvent('pointerup', { pointerId: 42, pointerType: 'pen', isPrimary: true, clientX: p2x, clientY: p2y, buttons: 0, bubbles: true, cancelable: true }));
            try {
                const t2 = mkTouch(p2x, p2y);
                board.dispatchEvent(new TouchEvent('touchend', { touches: [], targetTouches: [], changedTouches: [t2], bubbles: true, cancelable: true }));
            } catch (_) {}
            return __airtex.strokes;
        });
        assert.equal(dupCount, 1, `stylus PointerEvent + TouchEvent overlap must create exactly 1 stroke, got ${dupCount}`);
        // Subsequent regular finger touch must still work cleanly
        await touchStroke([[0.3, 0.7], [0.5, 0.7]]);
        assert.equal((await geometry()).strokes, 2, 'regular touch works cleanly after stylus stroke');
        console.log('PASS: stylus PointerEvent + TouchEvent dedup prevents duplicate strokes');

        assert.deepEqual(errors, [], `unexpected page errors: ${errors.join('; ')}`);
        console.log('ALL AIRTEX HANDWRITING REGRESSION TESTS PASSED');
    } finally {
        await browser.close();
        await new Promise(resolve => server.close(resolve));
    }
})().catch(err => {
    console.error(err);
    process.exitCode = 1;
});
