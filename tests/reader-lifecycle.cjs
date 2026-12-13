// Local-only Edge regression for document, window, rendering and save lifetimes.
const assert = require('node:assert/strict');
const path = require('node:path');
const { fixture, startServer, deps } = require('./reader-performance.cjs');
const { chromium } = require(path.join(deps, 'playwright'));

(async () => {
    const files = { 'a.pdf': await fixture('text', 36, 'A'), 'b.pdf': await fixture('text', 12, 'B') };
    const server = await startServer(files);
    const origin = 'http://127.0.0.1:' + server.address().port;
    const browser = await chromium.launch({ headless: true, executablePath: process.env.READER_TEST_BROWSER ||
        'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' });
    try {
        const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
        const errors = [], alerts = [];
        async function createTab() {
            const p = await context.newPage();
            p.on('pageerror', error => errors.push(error.message));
            p.on('dialog', async d => { alerts.push(d.message()); await d.accept(); });
            await p.goto(origin + '/LOCALPdfReader.html');
            await p.evaluate(async () => {
                window.books = {};
                for (const id of ['a', 'b']) {
                    const blob = await (await fetch('/fixtures/' + id + '.pdf')).blob();
                    books[id] = new File([blob], id + '.pdf', { type: 'application/pdf' });
                }
                window.openBook = async id => {
                    await processSelectedFile(books[id], null, false, 'mock/' + id + '.pdf');
                    await state.annotationsReady;
                };
                window.addNote = id => performAction(() => {
                    (state.annotations[1] ||= []).push({ id, type: 'highlight', text: id, color: '#ffe000',
                        rects: [{ x: .1, y: .2, w: .1, h: .03 }] });
                }, [1]);
                window.delay = ms => new Promise(resolve => setTimeout(resolve, ms));
                window.close = () => { window.closedByReader = true; };
            });
            return p;
        }
        const page = await createTab();
        const cancelled = await page.evaluate(async () => {
            const original = window.Worker;
            const workers = [];
            class StallWorker {
                constructor() { workers.push(this); }
                postMessage(data) {
                    if (data.action === 'save') setTimeout(() => this.onmessage({ data: { reqId: data.reqId, done: true } }), 240);
                }
                terminate() { this.terminated = true; }
            }
            try {
                window.Worker = StallWorker;
                let cancelRead;
                const read = runAnnotationWorkerTask({ action: 'read' }, { onCancelRegister: fn => { cancelRead = fn; } });
                while (!cancelRead) await delay(1);
                const save = runAnnotationWorkerTask({ action: 'save' }, { kind: 'save' });
                cancelRead();
                await read;
                const tracked = _sharedAnnoPending.size;
                const result = await save;
                return [tracked, workers.length, workers[0].terminated, result.done, _sharedAnnoPending.size];
            } finally {
                for (const w of workers) resetAnnotationWorker(w);
                window.Worker = original;
            }
        });
        assert.deepEqual(cancelled, [2, 2, true, true, 0]);
        console.log('PASS a stuck cancelled parser is reclaimed without interrupting an encoder');

        const early = await page.evaluate(async () => {
            const read = readEmbeddedAnnotations;
            let release;
            const gate = new Promise(r => { release = r; });
            window.readEmbeddedAnnotations = async (...args) => {
                if (args[0] === books.a) await gate;
                return read(...args);
            };
            await processSelectedFile(books.a, null, false, 'mock/a.pdf');
            addNote('early-a');
            const firstKey = getPendingDraftKey();
            await openBook('b');
            const wrong = state.annotations[1].some(a => a.id === 'early-a');
            release();
            window.readEmbeddedAnnotations = read;
            await openBook('a');
            await flushDraftWrites();
            for (let i = 0; i < 30 && await localforage.getItem(firstKey); i++) await delay(25);
            return [wrong, state.annotations[1].filter(a => a.id === 'early-a').length,
                state.unsavedChanges, await localforage.getItem(firstKey)];
        });
        assert.deepEqual(early, [false, 1, true, null]);
        console.log('PASS A → B → A recovers early edits once, under the original identity');

        await page.evaluate(async () => {
            await openBook('b');
            await saveAnnotationsToStorage();
        });
        const peer = await createTab();
        await peer.evaluate(async () => { await openBook('b'); await saveAnnotationsToStorage(); });
        await page.evaluate(async () => { addNote('first-tab'); await saveAnnotationsToStorage(); });
        await peer.evaluate(() => openBook('a'));
        assert.equal(await page.evaluate(async () => {
            const draft = await localforage.getItem('pdf_annos_' + state.fingerprint);
            return draft.__readerLocalState.unsaved && draft[1].some(a => a.id === 'first-tab');
        }), true);
        await peer.close();
        await page.bringToFront();
        console.log('PASS a clean window cannot erase another editor’s draft');

        const overlap = await page.evaluate(async () => {
            const original = window.fetch;
            let start, finish;
            const posted = new Promise(r => { start = r; });
            const gate = new Promise(r => { finish = r; });
            const writes = [];
            window.fetch = async (url, opts) => {
                if (url !== '/api/save-pdf-meta') return original(url, opts);
                const data = JSON.parse(opts.body);
                writes.push([data.expectedEtag, JSON.parse(data.annotations)[1].some(a => a.id === 'during')]);
                start(); await gate;
                return Response.json({ ok: true, bytes: 200, etag: 'version' + writes.length });
            };
            const save = performSave();
            await posted;
            addNote('during');
            document.getElementById('space-save-toggle').setAttribute('aria-pressed', 'true');
            window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space' }));
            window.dispatchEvent(new KeyboardEvent('keyup', { code: 'Space' }));
            await delay(610);
            finish();
            await save;
            const saved = !state.unsavedChanges;
            window.fetch = async url => {
                if (url !== '/api/save-pdf-meta') throw Error('unexpected fallback');
                return Response.json({ ok: false, fallback: true }, { status: 409 });
            };
            addNote('conflict');
            await performSave();
            window.fetch = original;
            return { writes, saved, dirty: state.unsavedChanges, etag: state.rawFile.__etag };
        });
        assert.deepEqual(overlap, { writes: [['', false], ['version1', true]], saved: true, dirty: true, etag: 'version2' });
        assert.match(alerts.pop(), /停止覆盖/);
        console.log('PASS overlapping Space saves drain in order, version conflict preserves dirty edits');
        await page.evaluate(async () => {
            await openBook('a');
            document.getElementById('space-save-toggle').setAttribute('aria-pressed', 'false');
        });
        await page.evaluate(() => {
            toggleToolbarCollapsed();
            setTimeout(() => { els.container.scrollTop = pdfPageTop(14) + 120; }, 25);
        });
        await page.waitForFunction(() => !state.toolbarTransitioning && state.pagesRendered.has(14));
        await page.mouse.move(650, 840);
        await page.keyboard.down('Space');
        for (let n = 0; n < 10; n++) {
            await page.mouse.move(650, 840);
            await page.mouse.down();
            await page.mouse.move(650, 180, { steps: 4 });
            await page.mouse.up();
        }
        await page.waitForFunction(() => {
            const n = pdfPageAtOffset(els.container.scrollTop - els.pagesContainer.offsetTop + els.container.clientHeight / 2);
            return n > 18 && state.handDrag.isSpaceDown && state.pagesRendered.has(n);
        });
        await page.keyboard.up('Space');
        await page.evaluate(() => { cancelPendingSpaceSave(); updateZoom(3); });
        await page.waitForFunction(() => !state.isZooming && document.querySelector('.pdf-page-detail'));
        const anchor = await page.evaluate(async () => {
            const center = pdfPageAtOffset(els.container.scrollTop - els.pagesContainer.offsetTop + els.container.clientHeight / 2);
            const pos = () => {
                const r = pageWrappers.get(center).getBoundingClientRect();
                return [(730 - r.left) / r.width, (490 - r.top) / r.height];
            };
            const old = pos();
            els.container.dispatchEvent(new WheelEvent('wheel', { ctrlKey: true, deltaY: -120, clientX: 730, clientY: 490 }));
            await new Promise(requestAnimationFrame);
            return pos().map((v, i) => Math.abs(v - old[i]));
        });
        assert.ok(anchor.every(d => d < .001), String(anchor));
        await page.evaluate(() => updateZoom(5));
        await page.waitForFunction(() => !state.isZooming && document.querySelector('.pdf-page-detail'));
        assert.ok(await page.evaluate(() => pdfBitmapBudget.used <= pdfBitmapBudget.limit &&
            [...document.querySelectorAll('canvas[id^="canvas-"]')].every(c => c.width * c.height * 4 <= 64 * 1024 ** 2)));
        console.log('PASS toolbar scroll, held Space, anchored zoom and bounded 500% rendering');
        await page.evaluate(async () => {
            await CompanionPdf.loadFile(books.b);
            CompanionPdf.setZoom(1);
            CompanionPdf.goToPage(5, false);
            CompanionPdf.setHandTool(true);
        });
        const viewport = page.locator('#companion-pdf-viewport');
        const box = await viewport.boundingBox();
        const x = box.x + box.width / 2, y = box.y + box.height / 2;
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x, y - 15);
        await page.keyboard.down('Control');
        await page.mouse.wheel(0, -120);
        await page.keyboard.up('Control');
        await page.waitForTimeout(240);
        const top = await viewport.evaluate(el => el.scrollTop);
        await page.mouse.move(x, y - 25);
        assert.equal(await viewport.evaluate(el => el.scrollTop), top + 10);
        await page.mouse.up();
        await page.click('#cp-unload-btn');
        assert.equal(await page.locator('.cp-page-card').count(), 0);
        console.log('PASS companion drag continues after zoom, unload clears page resources');

        // Force true, concurrent dirty branches of the same document.
        const editor = await createTab();
        await editor.evaluate(() => openBook('a'));
        await page.evaluate(async () => { addNote('left'); await saveAnnotationsToStorage(); });
        await editor.evaluate(async () => { addNote('right'); await saveAnnotationsToStorage(); });
        assert.match(alerts.pop(), /单独保留/);
        await editor.close();
        await page.bringToFront();
        await page.evaluate(() => openBook('a'));
        await page.waitForFunction(() => !document.getElementById('recover-draft-btn').classList.contains('hidden'));
        await page.evaluate(() => document.getElementById('recover-draft-btn').click());
        await page.waitForFunction(() => state.annotations[1].some(a => a.id === 'right'));
        assert.ok(await page.evaluate(() => state.annotations[1].some(a => a.id === 'left')));
        assert.match(alerts.pop(), /恢复.*冲突草稿/);
        console.log('PASS two dirty windows retain separate recoverable drafts');

        const blocked = await page.evaluate(async () => {
            const write = localforage.setItem;
            localforage.setItem = async (key, ...args) => {
                if (key.startsWith('pdf_annos_')) throw Error('Simulated quota failure');
                return write.call(localforage, key, ...args);
            };
            try {
                addNote('unsaved');
                await openBook('b');
                return state.fileName === 'a.pdf' && state.annotations[1].some(a => a.id === 'unsaved');
            } finally {
                localforage.setItem = write;
                await saveAnnotationsToStorage();
            }
        });
        assert.ok(blocked);
        assert.match(alerts.pop(), /草稿写入失败/);
        console.log('PASS failed local draft write keeps the document open');

        const paired = await page.evaluate(async () => {
            const request = window.fetch;
            let started = 0, closed = 0;
            const sessions = new Set();
            window.fetch = (url, options) => {
                if (url !== '/api/formula/phone') return request(url, options);
                const { action, session } = JSON.parse(options.body);
                if (action === 'state') sessions.add(session);
                if (action === 'start') started++;
                if (action === 'close') closed++;
                return Promise.resolve(Response.json({ ok: true, session: 'mock', online: true, urls: [] }));
            };
            try {
                HandwritingWhiteboard.show();
                await delay(100);
                const connected = document.getElementById('whiteboard-connection').dataset.online === 'true';
                HandwritingWhiteboard.hide();
                window.dispatchEvent(new Event('online'));
                HandwritingWhiteboard.show();
                await delay(100);
                HandwritingWhiteboard.hide();
                return [started, closed, [...sessions], connected, !!document.getElementById('whiteboard-disconnect')];
            } finally { window.fetch = request; }
        });
        assert.deepEqual(paired, [1, 0, ['mock'], true, false]);
        console.log('PASS phone pairing survives hiding, network recovery and reopening the whiteboard');

        await page.evaluate(() => CompanionPdf.hide());
        await page.mouse.move(650, 840);
        let shutdowns = 0;
        await page.route('**/api/shutdown', route => { shutdowns++; return route.fulfill({ json: { ok: true } }); });
        const refused = await page.evaluate(async () => {
            const request = window.fetch;
            window.fetch = (url, opts) => url === '/api/save-pdf-meta'
                ? Promise.resolve(Response.json({ ok: false }, { status: 409 })) : request(url, opts);
            try {
                document.getElementById('space-save-toggle').setAttribute('aria-pressed', 'true');
                window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space' }));
                if (!state.handDrag.isSpaceDown || !state.unsavedChanges) throw Error('Main reader did not receive Space');
                window.dispatchEvent(new KeyboardEvent('keyup', { code: 'Space' }));
                await closeAppAndServer();
                return state.unsavedChanges && !document.body.inert && !readerExitPending();
            } finally {
                window.fetch = request;
                document.getElementById('space-save-toggle').setAttribute('aria-pressed', 'false');
            }
        });
        assert.equal(shutdowns, 0);
        assert.ok(refused);
        assert.match(alerts.pop(), /写入未完成.*取消退出/);
        assert.match(alerts.pop(), /停止覆盖/);
        console.log('PASS queued PDF write conflict prevents shutdown despite a healthy draft');

        const child = await createTab();
        await child.evaluate(async () => {
            await openBook('b');
            openNoteModal(state.annotations[1][0], 1, 280, 220, true);
            els.noteInput.value = 'remote editor text';
            els.noteInput.dispatchEvent(new Event('input', { bubbles: true }));
            window.originalWrite = saveAnnotationsToStorage;
            window.saveAnnotationsToStorage = async () => false;
        });
        await page.evaluate(() => closeAppAndServer());
        assert.equal(shutdowns, 0);
        await child.waitForFunction(() => !document.body.inert);
        assert.match(alerts.pop(), /取消退出/);
        await child.evaluate(() => { window.saveAnnotationsToStorage = originalWrite; });
        await page.evaluate(() => closeAppAndServer());
        await child.waitForFunction(() => window.closedByReader);
        assert.equal(shutdowns, 1);
        assert.equal(await child.evaluate(async () => (await localforage.getItem('pdf_annos_' + state.fingerprint))[1][0].note), 'remote editor text');
        assert.deepEqual(errors, []);
        assert.ok(alerts.every(s => s.includes('未保存')), alerts.join(', '));
        console.log('PASS failed remote draft cancels shutdown, retry commits editor before service shutdown');
    } finally {
        await browser.close();
        server.closeAllConnections();
        server.close();
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
