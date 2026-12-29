// Regression & performance test for max-zoom handwriting smoothness, halved default pen width,
// fine width granularity, and fullscreen left vertical width bar (phone + iPad + PC rendering).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startServer, deps } = require('./reader-performance.cjs');
const { chromium } = require(path.join(deps, 'playwright'));

const shotDir = process.env.SMOOTH_WIDTH_SHOT_DIR || '';

(async () => {
    const server = await startServer({});
    const browser = await chromium.launch({
        executablePath: process.env.READER_TEST_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
        headless: true
    });
    const origin = `http://127.0.0.1:${server.address().port}`;
    try {
        // =========================================================================
        // 1. Mobile & iPad layout, halved default width (1.5), fine slider (0.5..6 step 0.1),
        //    fullscreen left vertical bar drag / sync / collapse / lock / zero overlap
        // =========================================================================
        const viewports = [
            { name: 'phone-portrait', w: 390, h: 844, isMobile: true, ipad: false },
            { name: 'phone-narrow', w: 320, h: 568, isMobile: true, ipad: false },
            { name: 'phone-landscape', w: 844, h: 390, isMobile: true, ipad: false },
            { name: 'phone-short-landscape', w: 844, h: 300, isMobile: true, ipad: false },
            { name: 'ipad-landscape', w: 1024, h: 768, isMobile: false, ipad: true },
            { name: 'ipad-portrait', w: 834, h: 1194, isMobile: false, ipad: true },
        ];

        for (const vp of viewports) {
            const context = await browser.newContext({
                viewport: { width: vp.w, height: vp.h },
                deviceScaleFactor: 2,
                isMobile: vp.isMobile,
                hasTouch: true,
                userAgent: vp.ipad
                    ? 'Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1'
                    : undefined
            });
            const page = await context.newPage();
            const errors = [];
            let remoteDoc = { w: 1000, h: 700, strokes: [] }, rev = 0, mode = 'phone';
            page.on('pageerror', e => errors.push(e.message));
            await page.addInitScript(({ ipad }) => {
                window.WebSocket = class {};
                Element.prototype.requestFullscreen = () => Promise.reject(new Error('LAN'));
                if (ipad) {
                    Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel' });
                    Object.defineProperty(navigator, 'maxTouchPoints', { get: () => 5 });
                }
            }, { ipad: vp.ipad });
            await page.route('**/api/**', async route => {
                const url = new URL(route.request().url());
                if (url.pathname === '/api/update') {
                    remoteDoc = route.request().postDataJSON().doc;
                    rev++;
                }
                await route.fulfill({ json: { ok: true, accepted: true, online: true, mode, session: 'smooth-test', doc: remoteDoc, rev } });
            });

            await page.goto(`${origin}/airtex/web/index.html`);
            await page.waitForTimeout(240);

            // Default width is 1.5 (exact half of old 3) with fine range 0.5..6 step 0.1
            const initWidth = await page.evaluate(() => ({
                penWidth: __airtex.penWidth,
                min: document.getElementById('width').min,
                max: document.getElementById('width').max,
                step: document.getElementById('width').step,
                value: document.getElementById('width').value,
                readout: document.getElementById('fullscreenWidthReadout').textContent
            }));
            assert.equal(initWidth.penWidth, 1.5, `${vp.name}: default penWidth must be 1.5`);
            assert.equal(initWidth.min, '0.5');
            assert.equal(initWidth.max, '6');
            assert.equal(initWidth.step, '0.1');
            assert.equal(initWidth.value, '1.5');
            assert.equal(initWidth.readout, '1.5');

            // Ensure fullscreen mode
            const isFull = await page.evaluate(() => document.getElementById('app').classList.contains('writing-fullscreen'));
            if (!isFull) {
                assert.equal(await page.locator('#fullscreenWidthBar').isVisible(), false, `${vp.name}: fullscreen bar hidden when not fullscreen`);
                await page.locator('#viewBtn').tap();
                await page.waitForTimeout(220);
            }
            assert.equal(await page.locator('#fullscreenWidthBar').isVisible(), true, `${vp.name}: fullscreen width bar visible in fullscreen`);

            // Check geometry: on left edge, between select button and canvasView, zero overflow, zero overlap with selectionModes
            const boxes = await page.evaluate(() => {
                const r = id => {
                    const el = document.getElementById(id);
                    if (!el) return null;
                    const b = el.getBoundingClientRect();
                    return { x: b.x, y: b.y, w: b.width, h: b.height, right: b.right, bottom: b.bottom };
                };
                return {
                    select: r('fullscreenSelectBtn'),
                    widthBar: r('fullscreenWidthBar'),
                    canvasView: r('canvasView'),
                    palette: r('colorPalette'),
                    overflow: document.documentElement.scrollWidth > innerWidth || document.documentElement.scrollHeight > innerHeight
                };
            });
            assert.equal(boxes.overflow, false, `${vp.name}: no viewport overflow`);
            assert.ok(boxes.widthBar.x >= 0 && boxes.widthBar.right < vp.w * 0.25, `${vp.name}: width bar sits at left edge`);
            assert.ok(boxes.widthBar.y >= boxes.select.bottom, `${vp.name}: width bar sits below select button`);
            assert.ok(boxes.widthBar.bottom <= boxes.canvasView.y, `${vp.name}: width bar sits above canvasView`);
            assert.ok(boxes.widthBar.h >= 120, `${vp.name}: width bar keeps comfortable drag height (${boxes.widthBar.h})`);

            // Opening selection mode temporarily hides #fullscreenWidthBar so the left margin is free for lasso/box selection,
            // and exiting selection mode restores it cleanly.
            await page.locator('#fullscreenSelectBtn').tap();
            assert.equal(await page.locator('#fullscreenWidthBar').isVisible(), false, `${vp.name}: width bar hides during selection`);
            const selModesBox = await page.locator('#selectionModes').boundingBox();
            assert.ok(selModesBox && selModesBox.x >= 0 && selModesBox.x + selModesBox.width <= vp.w, `${vp.name}: selectionModes inside viewport`);
            await page.locator('#fullscreenSelectBtn').tap(); // exit selection mode
            assert.equal(await page.locator('#fullscreenWidthBar').isVisible(), true, `${vp.name}: width bar restores after exiting selection`);

            // Drag fullscreen vertical width slider to top (6.0), bottom (0.5), and fine intermediate (~2.x)
            const trackBox = await page.locator('#fullscreenWidthSlider .fs-width-track').boundingBox();
            const cx = trackBox.x + trackBox.width / 2;
            await page.mouse.move(cx, trackBox.y + trackBox.height * 0.5);
            await page.mouse.down();
            await page.mouse.move(cx, trackBox.y, { steps: 4 });
            await page.mouse.up();
            assert.equal(await page.evaluate(() => __airtex.penWidth), 6, `${vp.name}: drag to top reaches max 6.0`);
            assert.equal(await page.evaluate(() => __airtex.strokes), 0, `${vp.name}: dragging width bar must never draw ink`);

            await page.mouse.move(cx, trackBox.y + trackBox.height);
            await page.mouse.down();
            await page.mouse.up();
            assert.equal(await page.evaluate(() => __airtex.penWidth), 0.5, `${vp.name}: tap bottom reaches min 0.5`);

            // Drag to ~32% from bottom -> 0.5 + 0.32 * 5.5 = 2.26 -> 2.3 (fine 0.1 granularity!)
            const targetY = trackBox.y + trackBox.height * (1 - 0.32);
            await page.mouse.move(cx, trackBox.y + trackBox.height);
            await page.mouse.down();
            await page.mouse.move(cx, targetY, { steps: 6 });
            await page.mouse.up();
            const fineWidth = await page.evaluate(() => __airtex.penWidth);
            assert.ok(fineWidth >= 2.1 && fineWidth <= 2.4 && Math.round(fineWidth * 10) / 10 === fineWidth,
                `${vp.name}: fine 0.1 drag landed at ${fineWidth}`);
            assert.equal(await page.locator('#width').inputValue(), String(fineWidth), `${vp.name}: footer slider synced`);
            assert.equal(await page.locator('#fullscreenWidthReadout').textContent(), fineWidth.toFixed(1));

            // Keyboard fine adjustment (+0.1 / -0.1)
            await page.locator('#fullscreenWidthSlider').focus();
            await page.keyboard.press('ArrowUp');
            assert.equal(await page.evaluate(() => __airtex.penWidth), Math.round((fineWidth + 0.1) * 10) / 10);
            await page.keyboard.press('ArrowDown');
            assert.equal(await page.evaluate(() => __airtex.penWidth), fineWidth);

            // Color change updates preview dot color
            await page.locator('[data-color="#dc2626"]').tap();
            const dotBg = await page.locator('#fullscreenWidthDot').evaluate(el => getComputedStyle(el).backgroundColor);
            assert.equal(dotBg, 'rgb(220, 38, 38)', `${vp.name}: preview dot reflects active pen color`);

            // Collapse tools via #dot hides width bar; re-tap restores
            await page.locator('#dot').tap();
            assert.equal(await page.locator('#fullscreenWidthBar').isVisible(), false, `${vp.name}: collapsed tools hide width bar`);
            await page.locator('#dot').tap();
            assert.equal(await page.locator('#fullscreenWidthBar').isVisible(), true, `${vp.name}: expanded tools restore width bar`);

            // Persistence across reload
            await page.reload();
            await page.waitForTimeout(240);
            assert.equal(await page.evaluate(() => __airtex.penWidth), fineWidth, `${vp.name}: pen width survives reload`);

            if (shotDir && (vp.name === 'phone-landscape' || vp.name === 'ipad-landscape')) {
                fs.mkdirSync(shotDir, { recursive: true });
                const fullNow = await page.evaluate(() => document.getElementById('app').classList.contains('writing-fullscreen'));
                if (!fullNow) { await page.locator('#viewBtn').tap(); await page.waitForTimeout(200); }
                await page.screenshot({ path: path.join(shotDir, `width-bar-${vp.name}.png`) });
            }

            assert.deepEqual(errors, [], `${vp.name}: zero page errors`);
            await context.close();
        }
        console.log('PASS: default pen width 1.5, fine 0.5..6.0 (step 0.1), and fullscreen left vertical width bar across all phone/iPad viewports');

        // =========================================================================
        // 2. Max-zoom smoothness (view.scale = 8) on phone/iPad AND PC rendering + Performance
        // =========================================================================
        const context = await browser.newContext({
            viewport: { width: 1024, height: 768 },
            deviceScaleFactor: 2,
            hasTouch: true,
            userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1'
        });
        const page = await context.newPage();
        const cdp = await context.newCDPSession(page);
        const errors = [];
        let remoteDoc = { w: 1000, h: 700, strokes: [] }, rev = 0;
        page.on('pageerror', e => errors.push(e.message));
        await page.addInitScript(() => {
            window.WebSocket = class {};
            localStorage.setItem('airtex_palm_guard', 'off');
            Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel' });
            Object.defineProperty(navigator, 'maxTouchPoints', { get: () => 5 });
        });
        await page.route('**/api/**', async route => {
            if (new URL(route.request().url()).pathname === '/api/update') {
                remoteDoc = route.request().postDataJSON().doc;
                rev++;
            }
            await route.fulfill({ json: { ok: true, accepted: true, online: true, mode: 'phone', session: 'zoom-smooth', doc: remoteDoc, rev } });
        });

        await page.goto(`${origin}/airtex/web/index.html`);
        await page.waitForTimeout(240);

        // Zoom all the way to maximum (view.scale = 8) via Ctrl+wheel
        await page.evaluate(() => {
            const stage = document.getElementById('stage');
            for (let i = 0; i < 30; i++) {
                stage.dispatchEvent(new WheelEvent('wheel', {
                    deltaY: -120, ctrlKey: true, clientX: 512, clientY: 384, bubbles: true, cancelable: true
                }));
            }
        });
        await page.waitForTimeout(120);
        const maxView = await page.evaluate(() => __airtex.view);
        assert.equal(maxView.scale, 8, `Expected max view.scale === 8, got ${maxView.scale}`);

        // Draw a small curved loop (radius 24 CSS px, 48 samples ~3.1 CSS px apart) at max zoom!
        // With the old fixed world threshold (1.2 -> 8.76 CSS px), only ~14 points would survive!
        const box = await page.locator('#board').boundingBox();
        const cx = box.x + box.width * 0.5, cy = box.y + box.height * 0.5;
        const radiusCss = 24;
        const samples = 48;
        for (let i = 0; i <= samples; i++) {
            const angle = (i / samples) * Math.PI * 2;
            const x = cx + Math.cos(angle) * radiusCss;
            const y = cy + Math.sin(angle) * radiusCss;
            await cdp.send('Input.dispatchTouchEvent', {
                type: i === 0 ? 'touchStart' : 'touchMove',
                touchPoints: [{ id: 1, x, y, radiusX: 2, radiusY: 2 }]
            });
        }
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await page.waitForTimeout(260);
        await page.waitForFunction(() => !__airtex.dirty);

        assert.equal(remoteDoc.strokes.length, 1);
        assert.equal(remoteDoc.strokes[0].w, 1.5, 'new stroke uses halved default width 1.5');
        const ptsCount = remoteDoc.strokes[0].p.length;
        assert.ok(ptsCount >= 40, `Max-zoom small circle should keep dense points (>= 40), got ${ptsCount}`);

        // Verify consecutive point spacing at max zoom stays fine (<= 0.5 doc units = <= 4 CSS px)
        let maxSegDoc = 0;
        const pts = remoteDoc.strokes[0].p;
        for (let i = 1; i < pts.length; i++) {
            const d = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
            if (d > maxSegDoc) maxSegDoc = d;
        }
        assert.ok(maxSegDoc < 0.5, `Max segment length in doc coords at max zoom should be < 0.5, got ${maxSegDoc.toFixed(3)}`);

        if (shotDir) {
            fs.mkdirSync(shotDir, { recursive: true });
            await page.screenshot({ path: path.join(shotDir, 'max-zoom-smooth-circle.png') });
        }

        // Verify quadratic Bezier curve smoothing on BOTH local canvas AND PC PhoneHandwriting.drawStroke!
        // A 3-point V-bend (A -> B -> C) with straight lineTo touches vertex B; midpoint quadraticCurveTo
        // cuts smoothly inside the corner so the exact vertex B stays white while the smooth arc midpoint is inked!
        await page.evaluate(() => __airtex.clear());
        await page.waitForTimeout(220);
        const cornerA = { x: cx - 80, y: cy + 60 };
        const cornerB = { x: cx, y: cy - 60 };
        const cornerC = { x: cx + 80, y: cy + 60 };
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ id: 1, x: cornerA.x, y: cornerA.y, radiusX: 2, radiusY: 2 }] });
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ id: 1, x: cornerB.x, y: cornerB.y, radiusX: 2, radiusY: 2 }] });
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ id: 1, x: cornerC.x, y: cornerC.y, radiusX: 2, radiusY: 2 }] });
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await page.waitForTimeout(240);

        const localCurveCheck = await page.evaluate(({ bx, by }) => {
            const canvas = document.getElementById('board');
            const r = canvas.getBoundingClientRect();
            const dpr = canvas.width / r.width;
            const ctx = canvas.getContext('2d');
            // For quadratic Bezier between M0=(A+B)/2 and M1=(B+C)/2 with control B:
            // apex at t=0.5 is 0.25*M0 + 0.5*B + 0.25*M1 = (A + 6B + C) / 8
            // Here A=(-80,+60), B=(0,-60), C=(+80,+60) relative to center -> apex is at y = (-360 + 120)/8 = -30 (30px below B!)
            const sample = (sx, sy) => {
                const px = Math.round((sx - r.left) * dpr);
                const py = Math.round((sy - r.top) * dpr);
                const d = ctx.getImageData(px, py, 1, 1).data;
                return (d[0] + d[1] + d[2]) / 3; // dark ink < 100, white bg ~ 255
            };
            return {
                atVertexB: sample(bx, by),
                atCurveApex: sample(bx, by + 30)
            };
        }, { bx: cornerB.x, by: cornerB.y });
        assert.ok(localCurveCheck.atCurveApex < 80 && localCurveCheck.atVertexB > 220,
            `Local canvas must render smooth quadratic Bezier curve (not polyline): ${JSON.stringify(localCurveCheck)}`);

        // Verify start & end round caps stay 100% solid across all 4 quadrants (zero square notch)
        // both during live Apple Pencil writing AND after pen-up, even with touchdown micro-jitter at max zoom.
        await page.evaluate(() => __airtex.clear());
        await page.waitForTimeout(220);
        const capStart = { x: cx - 40, y: cy };
        const capJitter = { x: cx - 38, y: cy - 2 };
        const capEnd = { x: cx + 40, y: cy };
        await page.evaluate(({ s, j, e }) => {
            const board = document.getElementById('board');
            const fire = (type, pt) => board.dispatchEvent(new PointerEvent(type, {
                pointerId: 77, pointerType: 'pen', isPrimary: true,
                clientX: pt.x, clientY: pt.y, buttons: type === 'pointerup' ? 0 : 1,
                bubbles: true, cancelable: true
            }));
            fire('pointerdown', s);
            fire('pointermove', j);
            fire('pointermove', e);
        }, { s: capStart, j: capJitter, e: capEnd });

        const checkCapQuadrants = async (pt, label) => {
            const q = await page.evaluate(({ x, y }) => {
                const canvas = document.getElementById('board');
                const r = canvas.getBoundingClientRect();
                const dpr = canvas.width / r.width;
                const ctx = canvas.getContext('2d');
                // lw at view.scale=8, dpr=2, w=1.5 is 24 device px -> radius = 12 px; sample 4 quadrants at +-6px
                const px = Math.round((x - r.left) * dpr);
                const py = Math.round((y - r.top) * dpr);
                const lum = (dx, dy) => {
                    const d = ctx.getImageData(px + dx, py + dy, 1, 1).data;
                    return (d[0] + d[1] + d[2]) / 3;
                };
                return { tl: lum(-6, -6), bl: lum(-6, 6), tr: lum(6, -6), br: lum(6, 6), left: lum(-9, 0) };
            }, pt);
            assert.ok(q.tl < 80 && q.bl < 80 && q.tr < 80 && q.br < 80 && q.left < 80,
                `${label} must be completely filled across all 4 quadrants (no notch): ${JSON.stringify(q)}`);
        };
        await checkCapQuadrants(capStart, 'Live pen-down start cap');

        await page.evaluate(({ e }) => {
            const board = document.getElementById('board');
            board.dispatchEvent(new PointerEvent('pointerup', {
                pointerId: 77, pointerType: 'pen', isPrimary: true,
                clientX: e.x, clientY: e.y, buttons: 0, bubbles: true, cancelable: true
            }));
        }, { e: capEnd });
        await page.waitForTimeout(160);
        await checkCapQuadrants(capStart, 'Committed start cap');
        await checkCapQuadrants(capEnd, 'Committed end cap');

        // Verify PC PhoneHandwriting.drawStroke uses the exact same smooth quadratic Bezier curve AND fine width floor
        await page.addScriptTag({ url: `${origin}/js/phone-handwriting.js` });
        const pcCurveCheck = await page.evaluate(() => {
            const c = document.createElement('canvas');
            c.width = 400; c.height = 300;
            const ctx = c.getContext('2d');
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, 400, 300);
            PhoneHandwriting.drawStroke(ctx, {
                k: 'pen', c: '#111111', w: 4,
                p: [[120, 200], [200, 80], [280, 200]]
            });
            const lum = (x, y) => {
                const d = ctx.getImageData(x, y, 1, 1).data;
                return (d[0] + d[1] + d[2]) / 3;
            };
            // Apex at (200, (200 + 6*80 + 200)/8 = 110), vertex B at (200, 80)
            return { atVertexB: lum(200, 80), atCurveApex: lum(200, 110) };
        });
        assert.ok(pcCurveCheck.atCurveApex < 80 && pcCurveCheck.atVertexB > 220,
            `PC PhoneHandwriting.drawStroke must render smooth quadratic Bezier curve: ${JSON.stringify(pcCurveCheck)}`);

        // Verify fine width differentiation on PC drawMapped (w=0.5 vs w=1.5 vs w=3.0)
        const pcWidthCheck = await page.evaluate(() => {
            const measure = w => {
                const c = document.createElement('canvas');
                c.style.cssText = 'position:fixed;left:0;top:0;width:500px;height:200px';
                document.body.appendChild(c);
                PhoneHandwriting.drawMapped(c, { w: 1000, h: 400, strokes: [{ k: 'pen', c: '#111111', w, p: [[100, 200], [900, 200]] }] });
                const data = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
                let alphaSum = 0;
                for (let i = 3; i < data.length; i += 4) alphaSum += data[i];
                c.remove();
                return alphaSum;
            };
            return { w05: measure(0.5), w15: measure(1.5), w30: measure(3.0) };
        });
        assert.ok(pcWidthCheck.w05 > 0 && pcWidthCheck.w05 < pcWidthCheck.w15 && pcWidthCheck.w15 < pcWidthCheck.w30,
            `PC drawMapped must preserve distinct fine stroke widths: ${JSON.stringify(pcWidthCheck)}`);

        // Performance check: 300 strokes × 40 points (12,000 points) at max zoom -> fast pan/zoom redraws & live writing
        const perf = await page.evaluate(() => {
            const strokes = [];
            for (let s = 0; s < 300; s++) {
                const ox = (s % 20) * 50;
                const oy = Math.floor(s / 20) * 45;
                const p = [];
                for (let k = 0; k < 40; k++) {
                    p.push([ox + k * 1.1, oy + Math.sin(k * 0.3) * 8]);
                }
                strokes.push({ k: 'pen', c: '#111111', w: 1.5, p });
            }
            // Inject via adopt-compatible state poll simulation isn't needed; trigger wheel pans after populating via canvas events?
            // Measure PhoneHandwriting.drawMapped static cache + live stroke rendering speed directly!
            const c = document.createElement('canvas');
            c.style.cssText = 'position:fixed;left:0;top:0;width:800px;height:1100px';
            document.body.appendChild(c);
            const board = { w: 1000, h: 1414, infinite: true, strokes };
            const live = [{ k: 'pen', c: '#dc2626', w: 1.5, p: [[200, 200]] }];
            PhoneHandwriting.drawMapped(c, board, { liveStrokes: live }); // warm static cache
            const t0 = performance.now();
            for (let f = 0; f < 40; f++) {
                live[0].p.push([200 + f * 3, 200 + Math.sin(f * 0.4) * 15]);
                PhoneHandwriting.drawMapped(c, board, { liveStrokes: live });
            }
            const pcLiveMs = (performance.now() - t0) / 40;
            c.remove();
            return { pcLiveMs };
        });
        assert.ok(perf.pcLiveMs < 25, `PC live stroke rendering over 300 smooth strokes must stay fast (<25ms/frame), got ${perf.pcLiveMs.toFixed(2)}ms`);

        // Also test mobile/iPad viewport-culled redraw performance with 300 strokes loaded via /api/hello reload
        remoteDoc = { w: 1000, h: 700, infinite: true, strokes: [] };
        for (let s = 0; s < 300; s++) {
            const ox = (s % 20) * 50, oy = Math.floor(s / 20) * 35;
            const p = [];
            for (let k = 0; k < 40; k++) p.push([ox + k * 1.1, oy + Math.sin(k * 0.3) * 8]);
            remoteDoc.strokes.push({ k: 'pen', c: '#111111', w: 1.5, p });
        }
        rev++;
        await page.reload();
        await page.waitForFunction(() => __airtex.strokes === 300);
        // Zoom to max and measure 30 pan redraw frames
        const panPerf = await page.evaluate(() => {
            const stage = document.getElementById('stage');
            for (let i = 0; i < 30; i++) {
                stage.dispatchEvent(new WheelEvent('wheel', {
                    deltaY: -120, ctrlKey: true, clientX: 512, clientY: 384, bubbles: true, cancelable: true
                }));
            }
            const t0 = performance.now();
            for (let i = 0; i < 30; i++) {
                stage.dispatchEvent(new WheelEvent('wheel', {
                    deltaX: 18, deltaY: 12, ctrlKey: false, clientX: 512, clientY: 384, bubbles: true, cancelable: true
                }));
            }
            return { avgPanMs: (performance.now() - t0) / 30, scale: __airtex.view.scale };
        });
        assert.equal(panPerf.scale, 8);
        assert.ok(panPerf.avgPanMs < 20, `Max-zoom culled redraw over 300 strokes (12k pts) must stay fast (<20ms/frame), got ${panPerf.avgPanMs.toFixed(2)}ms`);

        assert.deepEqual(errors, []);
        console.log(`PASS: max-zoom smoothness (${ptsCount} pts, maxSeg=${maxSegDoc.toFixed(3)}), quadratic Bezier verified on phone+PC, fine PC widths verified, perf: pan=${panPerf.avgPanMs.toFixed(2)}ms/f, pcLive=${perf.pcLiveMs.toFixed(2)}ms/f`);
        await context.close();
    } finally {
        await browser.close();
        await new Promise(resolve => server.close(resolve));
    }
})().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
