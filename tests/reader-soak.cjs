// Launch via reader-soak.py so the PDFs and fingerprint cache stay disposable.
const path = require('node:path');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { deps } = require('./reader-performance.cjs');
const { chromium } = require(path.join(deps, 'playwright'));
const { PDFDocument, StandardFonts } = require('../static/lib/pdf-lib.min.js');

async function createBooks(folder) {
    const files = [];
    for (let i = 0; i < 9; i++) {
        const doc = await PDFDocument.create();
        const font = await doc.embedFont(StandardFonts.Helvetica);
        for (let j = 0; j < 120 + i; j++) {
            const p = doc.addPage([595, 842]);
            for (let row = 0; row < 31; row++) {
                const text = 'Book ' + i + ' Page ' + (j + 1) + ' row ' + row +
                    ' | Mathematics tutorial, calculus examples. ' + (row + 407) * (j + 331) * (i + 2);
                p.drawText(text, { x: 32, y: 780 - row * 20, size: 11, font });
            }
        }
        const file = path.join(folder, 'book-' + i + '.pdf');
        files.push(file);
        fs.writeFileSync(file, await doc.save({ useObjectStreams: false }));
    }
    return files;
}

function observeDocuments(files) {
    window.books = files;
    window.liveDocs = new Set();
    window.loadedDocs = window.slowBackground = window.slowForeground = 0;
    const lib = pdfjsLib;
    window.pdfjsLib = { ...lib, getDocument(...args) {
        const task = lib.getDocument(...args);
        task.promise.then(doc => {
            loadedDocs++;
            liveDocs.add(new WeakRef(doc));
        }, () => {});
        return task;
    }};
}

async function runRound(i) {
    const index = (i - 1) % 6, path = books[index];
    const file = await openLocalStreamFile(path);
    await processSelectedFile(file, null, false, path);
    await state.annotationsReady;
    if (!state.fingerprint || state.pdfDoc.numPages !== 120 + index || state.localFilePath !== path || !file.__streamUrl) {
        throw Error('Wrong document on round ' + i);
    }
    if (i % 8 === 1) await CompanionPdf.loadFile(await openLocalStreamFile(books[6]));
    else CompanionPdf.show();
    CompanionPdf.goToPage(1 + (i * 7) % 120, false);
    window.destination = 5 + (i * 7) % 100;
    scrollPdfPageIntoView(destination);
    updateZoom(i % 2 ? 1.4 : 1);
    const toggle = () => {
        for (const id of ['video-btn', 'deepseek-chat-btn']) document.getElementById(id).click();
    };
    toggle();
    MindMap.toggle(true);
    HandwritingWhiteboard.show();
    await new Promise(r => setTimeout(r, 170));
    HandwritingWhiteboard.hide();
    MindMap.toggle(false);
    toggle();
    CompanionPdf.hide();
    if (i % 8 === 0) CompanionPdf.closeDocument();
    await new Promise(r => setTimeout(r, 440));
    if (!state.pagesRendered.has(destination)) {
        if (document.hidden || !document.hasFocus()) slowBackground++;
        else slowForeground++;
    }
    if (i % 4 === 0) {
        performAction(() => {
            state.annotations[1] = [{ id: 'm' + i, type: 'highlight', text: 'save-' + i,
                color: '#ffe000', rects: [{ x: .1, y: .2, w: .12, h: .02 }] }];
        }, [1]);
        await performSave();
        if (state.unsavedChanges) throw Error('Save failed on round ' + i);
    }
}

async function sample(page, cdp, round, start) {
    const switched = Date.now();
    await page.bringToFront();
    await page.waitForFunction(() => state.pagesRendered.has(destination), null, { timeout: 8000 });
    const resumeMs = Date.now() - switched;
    await page.waitForFunction(() => !pageRenderJobs.size && !renderTimers.size && !repaintQueue.length &&
        !_sharedAnnoPending.size && !annotationStorageWrites.size && !pageGridStorageWrites.size, null, { timeout: 8000 });
    await cdp.send('HeapProfiler.collectGarbage');
    await cdp.send('HeapProfiler.collectGarbage');
    const heap = await cdp.send('Runtime.getHeapUsage');
    const dom = await cdp.send('Memory.getDOMCounters');
    const cpu = (await cdp.send('Performance.getMetrics')).metrics.find(m => m.name === 'TaskDuration');
    const usage = await page.evaluate(() => {
        for (const ref of liveDocs) if (!ref.deref()) liveDocs.delete(ref);
        return { loadedDocs, live: liveDocs.size, slowBackground, slowForeground,
            bytes: pdfBitmapBudget.used, limit: pdfBitmapBudget.limit, hot: hotPdfPages.size,
            mounted: pageWrappers.size, cached: cachedPdfPages.size, children: window._readerChildWindows?.length || 0 };
    });
    assert.ok(usage.bytes <= usage.limit && usage.hot <= 8 && usage.cached <= 12);
    assert.ok(usage.live <= 4, JSON.stringify(usage));
    console.log(JSON.stringify({ round, elapsed: (Date.now() - start) / 1000, resumeMs,
        cpuSeconds: cpu?.value, heapMiB: +(heap.usedSize / 1048576).toFixed(2),
        workers: page.workers().length, ...dom, ...usage }));
}

(async () => {
    const [, , folder, origin, rounds] = process.argv;
    const files = await createBooks(folder);
    const browser = await chromium.launch({ headless: true, executablePath: process.env.READER_TEST_BROWSER ||
        'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' });
    try {
        const ctx = await browser.newContext({ viewport: { width: 1440, height: 950 } });
        const errors = [], kids = [];
        ctx.on('page', p => {
            p.on('pageerror', e => errors.push(e.message));
            p.on('crash', () => errors.push('crash'));
            p.on('dialog', async d => { errors.push(d.message()); await d.dismiss(); });
        });
        const page = await ctx.newPage();
        await page.goto(origin + '/LOCALPdfReader.html');
        const cdp = await ctx.newCDPSession(page);
        const start = Date.now();
        await cdp.send('Performance.enable');
        await page.evaluate(observeDocuments, files);
        for (let i = 1; i <= Number(rounds); i++) {
            await page.evaluate(runRound, i);
            if (i % 4 === 1) {
                const opened = ctx.waitForEvent('page', { timeout: 10000 });
                await page.evaluate(index => {
                    const url = freshReaderWindowUrl();
                    url.searchParams.set('open', books[index]);
                    trackChildWindow(window.open(url.href, '_blank'));
                }, 7 + Math.floor(i / 4) % 2);
                const child = await opened;
                await child.waitForFunction(() => typeof state !== 'undefined' && state.pdfDoc &&
                    !state.annotationsLoading && state.pagesRendered.has(1), null, { timeout: 15000 });
                kids.push(child);
            }
            if (i % 8 === 0 || i === Number(rounds)) {
                for (const child of kids.splice(0)) await child.close();
                await sample(page, cdp, i, start);
                assert.equal(ctx.pages().length, 1);
                assert.deepEqual(errors, []);
            }
        }
    } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
