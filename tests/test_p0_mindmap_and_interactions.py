"""End-to-end regression tests for Stage 1 (P0) fixes:
1. Mindmap preservation across PDF switches, loading-window T-toggle, inline-edit flush/loadToken guard,
   virtual-cursor cleanup, and pending local draft recovery across page reloads during annotationsLoading.
2. Whiteboard PhoneHandwriting.draw zero-frame & single-dot blowup clamp, pointer-capture drag/resize release
   over stopPropagation elements + lostpointercapture cleanup, scoped shortcuts (capture Ctrl+S, Video Shift,
   Mindmap focus vs hover, modal key guard), and MindMapRouter C-detour preservation + convergeTo cycle guard.
"""
import functools
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import server  # noqa: E402


class QuietHandler(server.PDFReaderHandler):
    def log_message(self, *_):
        pass


class Stage1P0RegressionTests(unittest.TestCase):
    def setUp(self):
        self.httpd = ThreadingHTTPServer(
            ('127.0.0.1', 0),
            functools.partial(QuietHandler, directory=str(ROOT)),
        )
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        self.origin = f'http://127.0.0.1:{self.httpd.server_port}'

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join()

    def test_p0_mindmap_and_interaction_fixes_e2e(self):
        home = Path.home()
        node_candidates = [
            Path(os.environ['READER_TEST_NODE']) if os.environ.get('READER_TEST_NODE') else None,
            Path(shutil.which('node')) if shutil.which('node') else None,
            home / '.cache' / 'codex-runtimes' / 'codex-primary-runtime' / 'dependencies' / 'node' / 'bin' / 'node.exe',
        ]
        node = next((p for p in node_candidates if p and p.exists()), None)

        pw_candidates = [
            Path(os.environ['READER_TEST_NODE_MODULES']) / 'playwright' if os.environ.get('READER_TEST_NODE_MODULES') else None,
            ROOT / 'node_modules' / 'playwright',
            home / '.cache' / 'codex-runtimes' / 'codex-primary-runtime' / 'dependencies' / 'node' / 'node_modules' / 'playwright',
        ]
        playwright_dir = next((p for p in pw_candidates if p and p.exists()), None)

        edge_candidates = [
            Path(os.environ['READER_TEST_BROWSER']) if os.environ.get('READER_TEST_BROWSER') else None,
            Path(r'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'),
            Path(r'C:\Program Files\Microsoft\Edge\Application\msedge.exe'),
            Path(shutil.which('msedge')) if shutil.which('msedge') else None,
        ]
        edge = next((p for p in edge_candidates if p and p.exists()), None)

        if not (node and playwright_dir and edge):
            self.skipTest('Playwright / Edge runtime not available')

        script = r"""
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require(process.env.PW_PATH);
const { PDFDocument, StandardFonts, PDFName, PDFHexString } = require(path.join(process.env.ROOT_DIR, 'static/lib/pdf-lib.min.js'));

function encodeHex(str) {
    return Buffer.from(str, 'utf8').toString('hex');
}

async function makePdf(label, idHex, embeddedAnnos = null) {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    doc.addPage([595, 842]).drawText(label, { x: 48, y: 760, font, size: 22 });
    doc.context.trailerInfo.ID = doc.context.obj([PDFHexString.of(idHex), PDFHexString.of(idHex)]);
    if (embeddedAnnos) {
        doc.getInfoDict().set(
            PDFName.of('ReaderProAnnos'),
            PDFHexString.of(encodeHex(JSON.stringify(embeddedAnnos)))
        );
    }
    return Buffer.from(await doc.save()).toString('base64');
}

(async () => {
    const pdfAB64 = await makePdf('Document Alpha', '11111111111111111111111111111111');
    const savedMindmapB = {
        version: 4,
        activePageId: 'mm_page_b1',
        pages: [{
            id: 'mm_page_b1',
            title: '核心页',
            page: 1,
            zoom: 1,
            panX: 0,
            panY: 0,
            root: {
                id: 'b_root',
                text: '拓扑学核心脉络',
                page: 1,
                collapsed: false,
                children: [
                    { id: 'b_c1', text: '紧致性定理', page: 1, collapsed: false, children: [], branches: [], convergeTo: [], mergeTo: [] },
                    { id: 'b_c2', text: '连通分支', page: null, collapsed: false, children: [], branches: [], convergeTo: [], mergeTo: [] }
                ],
                branches: [],
                convergeTo: [],
                mergeTo: []
            },
            nodes: null
        }]
    };
    savedMindmapB.pages[0].nodes = [savedMindmapB.pages[0].root];
    savedMindmapB.root = savedMindmapB.pages[0].root;
    savedMindmapB.nodes = savedMindmapB.pages[0].nodes;

    const pdfBB64 = await makePdf('Document Beta', '22222222222222222222222222222222', {
        mindmap: savedMindmapB
    });
    const pdfCB64 = await makePdf('Document Gamma', '33333333333333333333333333333333');

    const browser = await chromium.launch({ executablePath: process.env.EDGE_PATH, headless: true });
    try {
        const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
        await context.route('**/api/cloud-anno*', route => route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ ok: true, configured: false, enabled: false })
        }));
        await context.route('**/api/formula/**', route => route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
                ok: true,
                session: 'p0-test',
                pairing: { connection: 'lan', status: 'ready', pairingRev: 1, urls: ['http://127.0.0.1:9/?t=1'], qr: '' },
                online: false,
                doc: { w: 900, h: 400, strokes: [] },
                result: null
            })
        }));

        const page = await context.newPage();
        const errors = [];
        page.on('pageerror', e => errors.push(String(e)));

        await page.goto(process.env.ORIGIN + '/index.html');
        await page.evaluate(({ a, b, c }) => {
            window.__fixtures = { a, b, c };
            window.__openB64 = async (b64, name, waitReady = true) => {
                const bytes = Uint8Array.from(atob(b64), ch => ch.charCodeAt(0));
                await processSelectedFile(new File([bytes], name, { type: 'application/pdf' }), null);
                if (waitReady) await state.annotationsReady;
            };
        }, { a: pdfAB64, b: pdfBB64, c: pdfCB64 });

        // =========================================================================
        // 1A. 打开思维导图面板状态下切换 PDF，新文档原有思维导图绝不被清空
        // =========================================================================
        await page.evaluate(() => window.__openB64(window.__fixtures.a, 'alpha.pdf'));
        await page.keyboard.press('t');
        assert.equal(await page.locator('#mindmap-panel').isVisible(), true);

        await page.evaluate(() => window.__openB64(window.__fixtures.b, 'beta.pdf'));
        const mmStateB = await page.evaluate(() => ({
            rootText: state.annotations.mindmap?.root?.text,
            childTexts: (state.annotations.mindmap?.root?.children || []).map(n => n.text),
            domCards: [...document.querySelectorAll('#mindmap-tree-root .mm-card')].map(el => el.dataset.id)
        }));
        assert.equal(mmStateB.rootText, '拓扑学核心脉络');
        assert.deepEqual(mmStateB.childTexts, ['紧致性定理', '连通分支']);
        assert.deepEqual(mmStateB.domCards, ['b_root', 'b_c1', 'b_c2']);

        // =========================================================================
        // 1B. 在 annotationsLoading 解析窗口期按 T 打开思维导图，不污染加载结果
        // =========================================================================
        await page.keyboard.press('t');
        assert.equal(await page.locator('#mindmap-panel').isHidden(), true);
        const loadingOpenCheck = await page.evaluate(async () => {
            const orig = readEmbeddedAnnotations;
            readEmbeddedAnnotations = async (...args) => {
                await new Promise(r => setTimeout(r, 140));
                return orig(...args);
            };
            try {
                await window.__openB64(window.__fixtures.b, 'beta.pdf', false);
                window.MindMap.toggle(true);
                const duringLoadHasMindmapKey = Object.prototype.hasOwnProperty.call(state.annotations, 'mindmap');
                const guarded = document.getElementById('mindmap-viewport').inert &&
                    document.getElementById('mindmap-pages-bar').inert &&
                    !document.getElementById('mindmap-loading').hidden &&
                    !document.querySelector('#mindmap-tree-root .mm-card');
                await state.annotationsReady;
                return {
                    guarded, ready: !document.getElementById('mindmap-viewport').inert &&
                        document.getElementById('mindmap-loading').hidden,
                    duringLoadHasMindmapKey,
                    afterRootText: state.annotations.mindmap?.root?.text,
                    afterChildren: (state.annotations.mindmap?.root?.children || []).length
                };
            } finally {
                readEmbeddedAnnotations = orig;
            }
        });
        assert.equal(loadingOpenCheck.guarded, true, 'The placeholder tree must not be editable while loading');
        assert.equal(loadingOpenCheck.ready, true, 'Editing must resume after document recovery');
        assert.equal(loadingOpenCheck.duringLoadHasMindmapKey, false, 'Opening mindmap while annotationsLoading must not write empty default into state.annotations');
        assert.equal(loadingOpenCheck.afterRootText, '拓扑学核心脉络');
        assert.equal(loadingOpenCheck.afterChildren, 2);

        const reopened = await page.evaluate(async () => {
            const timer = window.setTimeout;
            // 缩短后台等待，不改变回收与重建逻辑。
            window.setTimeout = (fn, ms, ...args) => timer(fn, ms === 30000 ? 5 : ms, ...args);
            try { MindMap.toggle(false); } finally { window.setTimeout = timer; }
            await new Promise(resolve => timer(resolve, 50));
            const released = !document.querySelector('#mindmap-tree-root .mm-card, #mm-dock-bar button');
            MindMap.toggle(true);
            return [released, document.querySelectorAll('#mindmap-tree-root .mm-card').length,
                !!document.querySelector('#mm-dock-bar button'), state.annotations.mindmap.root.text];
        });
        assert.deepEqual(reopened, [true, 3, true, '拓扑学核心脉络']);

        // =========================================================================
        // 1C. 内联编辑未回车直接切文档：旧文档修改落库、不串写新文档；切文档自动回收虚拟光标
        // =========================================================================
        await page.evaluate(() => window.__openB64(window.__fixtures.a, 'alpha.pdf'));
        await page.locator('#mindmap-tree-root .mm-card').first().dblclick();
        await page.locator('.mm-inline-editor').fill('Alpha导图未回车内容');

        // 不按 Enter，直接切到 beta.pdf：既检验 commitActiveEdit 落盘，又检验 detached blur 绝不串写 beta
        await page.evaluate(() => window.__openB64(window.__fixtures.b, 'beta.pdf'));
        assert.equal(await page.evaluate(() => state.annotations.mindmap?.root?.text), '拓扑学核心脉络',
            'Detached blur from alpha must never overwrite beta');

        // 切回 alpha.pdf，验证切走前的内联导图编辑已自动保存至 alpha 本地缓存；同时打开批注编辑框产生虚拟光标
        await page.evaluate(async () => {
            await window.__openB64(window.__fixtures.a, 'alpha.pdf');
            performAction(() => {
                state.annotations[1] = [{ id: 'txt-a1', type: 'text', text: '公式 $x+1$', color: '#000000', x: 0.2, y: 0.2 }];
            }, [1]);
            renderAnnotations(1, true);
            const anno = state.annotations[1][0];
            openNoteModal(anno, 1, 920, 220, true);
            els.noteInput.dispatchEvent(new Event('input', { bubbles: true }));
        });
        assert.equal(await page.evaluate(() => state.annotations.mindmap?.root?.text), 'Alpha导图未回车内容');
        await page.waitForFunction(() => document.getElementById('virtual-cursor')?.style.display === 'block');

        // 不关批注弹窗直接切到 beta.pdf：虚拟光标与幻影节点必须彻底清理
        await page.evaluate(() => window.__openB64(window.__fixtures.b, 'beta.pdf'));
        const cursorSwitchCleanup = await page.evaluate(() => {
            const vc = document.getElementById('virtual-cursor');
            const vic = document.getElementById('virtual-inner-cursor');
            return {
                phantomLeft: document.querySelectorAll('#phantom-cursor, #phantom-cursor-block').length,
                vCursorHidden: !vc || vc.style.display === 'none',
                vInnerHidden: !vic || vic.style.display === 'none'
            };
        });
        assert.equal(cursorSwitchCleanup.phantomLeft, 0);
        assert.equal(cursorSwitchCleanup.vCursorHidden, true, 'Virtual cursor must hide on document switch');
        assert.equal(cursorSwitchCleanup.vInnerHidden, true);

        // 切回 alpha.pdf 供后续用例使用已有文本批注
        await page.evaluate(() => window.__openB64(window.__fixtures.a, 'alpha.pdf'));

        // =========================================================================
        // 1D. annotationsLoading 期间新建批注并立即刷新页面：临时草稿键兜底恢复并自动清理
        // =========================================================================
        const pendingKeyUsed = await page.evaluate(async () => {
            readEmbeddedAnnotations = async () => {
                await new Promise(r => setTimeout(r, 5000));
                return { annotations: {}, pageGrids: {}, fingerprint: '33333333333333333333333333333333' };
            };
            await window.__openB64(window.__fixtures.c, 'gamma.pdf', false);
            performAction(() => {
                state.annotations[1] = [{ id: 'early-crash-anno', type: 'highlight', color: '#fde047', rects: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.03 }] }];
            }, [1]);
            await saveAnnotationsToStorage();
            const keys = await localforage.keys();
            return keys.find(k => k.startsWith('pdf_annos_pending_')) || '';
        });
        assert.ok(pendingKeyUsed.startsWith('pdf_annos_pending_'), 'Pending draft key must be written during annotationsLoading');

        await page.reload();
        await page.evaluate(({ a, b, c }) => {
            window.__fixtures = { a, b, c };
            window.__openB64 = async (b64, name, waitReady = true) => {
                const bytes = Uint8Array.from(atob(b64), ch => ch.charCodeAt(0));
                await processSelectedFile(new File([bytes], name, { type: 'application/pdf' }), null);
                if (waitReady) await state.annotationsReady;
            };
        }, { a: pdfAB64, b: pdfBB64, c: pdfCB64 });

        const recoveredAfterReload = await page.evaluate(async (pKey) => {
            await window.__openB64(window.__fixtures.c, 'gamma.pdf', true);
            await new Promise(r => setTimeout(r, 50));
            const remainingPending = await localforage.getItem(pKey);
            return {
                ids: (state.annotations[1] || []).map(a => a.id),
                dirty: state.unsavedChanges,
                remainingPending
            };
        }, pendingKeyUsed);
        assert.deepEqual(recoveredAfterReload.ids, ['early-crash-anno']);
        assert.equal(recoveredAfterReload.dirty, true);
        assert.equal(recoveredAfterReload.remainingPending, null, 'Consumed pending draft key must be cleaned up');

        // =========================================================================
        // 2A. PhoneHandwriting.draw 零尺寸画板与单点轻触缩放上限校验（杜绝 Infinity 与 162x 放大）
        // =========================================================================
        const wbDrawStats = await page.evaluate(() => {
            const c = document.createElement('canvas');
            c.style.width = '720px';
            c.style.height = '400px';
            c.style.position = 'fixed';
            c.style.left = '0';
            c.style.top = '0';
            document.body.appendChild(c);
            try {
                PhoneHandwriting.draw(c, { w: 0, h: 0, strokes: [] }, false, 6);
                PhoneHandwriting.draw(c, {
                    w: 900,
                    h: 400,
                    strokes: [{ k: 'pen', c: '#111827', w: 3, p: [[450, 200]] }]
                }, false, 6);
                const ctx = c.getContext('2d');
                const img = ctx.getImageData(0, 0, c.width, c.height).data;
                let minX = Infinity, minY = Infinity, maxX = -1, maxY = -1;
                for (let y = 0; y < c.height; y++) {
                    for (let x = 0; x < c.width; x++) {
                        const i = (y * c.width + x) * 4;
                        if (img[i] < 200) {
                            if (x < minX) minX = x;
                            if (x > maxX) maxX = x;
                            if (y < minY) minY = y;
                            if (y > maxY) maxY = y;
                        }
                    }
                }
                const dpr = window.devicePixelRatio || 1;
                return {
                    hasInk: maxX >= minX,
                    cssSpanW: (maxX - minX + 1) / dpr,
                    cssSpanH: (maxY - minY + 1) / dpr
                };
            } finally {
                c.remove();
            }
        });
        assert.equal(wbDrawStats.hasInk, true, 'Single-dot stroke must render visible ink');
        assert.ok(wbDrawStats.cssSpanW <= 24 && wbDrawStats.cssSpanH <= 24,
            `Single-dot ink must stay capped (<=24px), got ${wbDrawStats.cssSpanW}x${wbDrawStats.cssSpanH}`);

        // =========================================================================
        // 2B. 拖拽释放在吞 mouseup 的浮层上方绝不锁死 + lostpointercapture 自动复位
        // =========================================================================
        await page.evaluate(() => {
            const blocker = document.createElement('div');
            blocker.id = 'test-mouseup-swallower';
            Object.assign(blocker.style, {
                position: 'fixed', left: '620px', top: '260px', width: '240px', height: '240px', zIndex: '99999'
            });
            for (const ev of ['mousedown', 'mouseup', 'click']) {
                blocker.addEventListener(ev, e => e.stopPropagation());
            }
            document.body.appendChild(blocker);

            const anno = state.annotations[1][0];
            openNoteModal(anno, 1, 300, 220, false);
            window.MindMap.toggle(true);
            document.getElementById('mindmap-panel').style.width = '420px';
        });

        const nhBox = await page.locator('#note-header').boundingBox();
        await page.mouse.move(nhBox.x + 60, nhBox.y + 14);
        await page.mouse.down();
        await page.mouse.move(700, 340, { steps: 5 });
        await page.mouse.up(); // Released directly over #test-mouseup-swallower
        const afterNoteUp = await page.locator('#note-modal').boundingBox();
        await page.mouse.move(500, 180, { steps: 4 });
        const afterNoteExtraMove = await page.locator('#note-modal').boundingBox();
        assert.ok(Math.abs(afterNoteExtraMove.x - afterNoteUp.x) < 1 && Math.abs(afterNoteExtraMove.y - afterNoteUp.y) < 1,
            'Note modal drag must terminate cleanly even when released over a mouseup-swallowing element');

        const rsBox = await page.locator('#mindmap-resizer').boundingBox();
        await page.mouse.move(rsBox.x + rsBox.width / 2, rsBox.y + 120);
        await page.mouse.down();
        await page.mouse.move(700, 340, { steps: 5 });
        await page.mouse.up(); // Released over #test-mouseup-swallower
        const widthAfterUp = await page.locator('#mindmap-panel').evaluate(el => el.offsetWidth);
        await page.mouse.move(360, 340, { steps: 4 });
        const widthAfterExtraMove = await page.locator('#mindmap-panel').evaluate(el => el.offsetWidth);
        assert.equal(widthAfterExtraMove, widthAfterUp, 'Mindmap resizer must not stay stuck after mouseup over overlay');

        await page.evaluate(() => {
            document.getElementById('test-mouseup-swallower')?.remove();
            openNoteModal(state.annotations[1][0], 1, 760, 220, true);
        });

        // Formula crop lostpointercapture cleanup
        await page.locator('#formula-input-bar [data-mode="image"]').click();
        await page.locator('#formula-crop').click();
        assert.ok(await page.locator('#formula-crop-overlay').count() === 1);
        const canvasBox = await page.locator('#canvas-1').boundingBox();
        await page.mouse.move(canvasBox.x + 40, canvasBox.y + 40);
        await page.mouse.down();
        await page.mouse.move(canvasBox.x + 120, canvasBox.y + 90);
        await page.locator('#formula-crop-overlay').dispatchEvent('lostpointercapture');
        await page.mouse.up();
        assert.equal(await page.locator('#formula-crop-overlay').count(), 0, 'lostpointercapture must cancel active formula crop cleanly');
        await page.locator('#close-note-btn').click();
        const cropClicks = await page.evaluate(() => {
            // 在同一事件循环中模拟下一次手势，避免靠执行速度触发框选后吞点击的回归。
            const probe = document.createElement('button');
            document.body.appendChild(probe);
            try {
                const ev = { pointerId: 1, bubbles: true, cancelable: true, detail: 1 };
                probe.dispatchEvent(new PointerEvent('pointerdown', ev));
                return probe.dispatchEvent(new PointerEvent('click', ev));
            } finally { probe.remove(); }
        });
        assert.equal(cropClicks, true, 'A new click after losing crop capture must not be swallowed');

        // =========================================================================
        // 2C. 快捷键作用域收口：子面板 Ctrl+S 统一触发阅读器保存、视频 Shift 聚焦/悬停限定、导图仅聚焦响应删改
        // =========================================================================
        await page.evaluate(() => {
            window.__saveCount = 0;
            const origSave = performSave;
            performSave = () => {
                window.__saveCount++;
                window.MindMap?.commitActiveEdit?.();
            };
            window.__restoreSave = () => { performSave = origSave; };
        });

        // (i) 导图内联编辑器内按 Ctrl+S：阻止默认另存网页，提交节点文本并调用 performSave
        await page.locator('#mindmap-tree-root .mm-card').first().dblclick();
        await page.locator('.mm-inline-editor').fill('CtrlS导图落盘');
        const ctrlSInMm = await page.evaluate(() => {
            const ed = document.querySelector('.mm-inline-editor');
            const ev = new KeyboardEvent('keydown', { key: 's', code: 'KeyS', ctrlKey: true, bubbles: true, cancelable: true });
            ed.dispatchEvent(ev);
            return { prevented: ev.defaultPrevented, saveCount: window.__saveCount, rootText: state.annotations.mindmap?.root?.text };
        });
        assert.equal(ctrlSInMm.prevented, true);
        assert.equal(ctrlSInMm.saveCount, 1);
        assert.equal(ctrlSInMm.rootText, 'CtrlS导图落盘');

        // (ii) 白板、对照小窗、AI 对话框内按 Ctrl+S 均触发 performSave 且阻止浏览器默认行为
        await page.evaluate(() => {
            HandwritingWhiteboard.show();
            CompanionPdf.show();
        });
        await page.keyboard.press('d');
        const ctrlSOthers = await page.evaluate(() => {
            const targets = [
                document.getElementById('handwriting-whiteboard'),
                document.getElementById('companion-pdf-panel'),
                document.getElementById('ds-chat-input')
            ];
            return targets.map(t => {
                const ev = new KeyboardEvent('keydown', { key: 's', code: 'KeyS', ctrlKey: true, bubbles: true, cancelable: true });
                t.dispatchEvent(ev);
                return ev.defaultPrevented;
            });
        });
        assert.deepEqual(ctrlSOthers, [true, true, true]);
        assert.equal(await page.evaluate(() => window.__saveCount), 4);
        await page.evaluate(() => {
            HandwritingWhiteboard.hide();
            CompanionPdf.hide();
            window.__restoreSave();
            document.getElementById('ds-chat-shortcut-btn')?.click();
        });

        // (iii) 视频窗口 Shift：阅读任意区域均可全局快捷折叠/展开（输入态除外）
        await page.mouse.move(10, 10);
        await page.keyboard.press('F9');
        assert.equal(await page.locator('#video-panel').evaluate(el => el.classList.contains('is-collapsed')), false);
        // 点击空白阅读区后按 Shift 仍应快速折叠/展开视频窗
        await page.mouse.click(20, 500);
        await page.keyboard.press('Shift');
        assert.equal(await page.locator('#video-panel').evaluate(el => el.classList.contains('is-collapsed')), true,
            'Bare Shift from reading area must toggle video collapse globally');
        await page.keyboard.press('Shift');
        assert.equal(await page.locator('#video-panel').evaluate(el => el.classList.contains('is-collapsed')), false);
        await page.keyboard.press('F9');

        // (iv) 思维导图悬停但不聚焦时按 Delete / 方向键绝不误删或跳选节点；点击聚焦后恢复响应
        await page.evaluate(() => {
            const root = state.annotations.mindmap.root;
            root.children = [
                { id: 'hover_guard_1', text: '受保护节点1', children: [], branches: [], convergeTo: [], mergeTo: [] },
                { id: 'hover_guard_2', text: '受保护节点2', children: [], branches: [], convergeTo: [], mergeTo: [] }
            ];
            window.MindMap.render();
        });
        await page.locator('.mm-card[data-id="hover_guard_1"]').click();
        // 点击左侧 PDF 容器外部区域释放导图焦点，但把鼠标悬停回导图画布上
        await page.mouse.click(20, 500);
        const vpBox = await page.locator('#mindmap-viewport').boundingBox();
        await page.mouse.move(vpBox.x + 40, vpBox.y + 40);
        await page.keyboard.press('Delete');
        await page.keyboard.press('Backspace');
        assert.equal(await page.locator('.mm-card[data-id="hover_guard_1"]').count(), 1,
            'Hovering mindmap while focus is on PDF must NOT delete selected mindmap node');

        // 真正点击卡片标题栏获得焦点（不触发二次点击正文进入行内编辑）后按 Delete 正常删除
        await page.locator('.mm-card[data-id="hover_guard_1"] .mm-card-head').click();
        assert.equal(await page.evaluate(() => document.querySelector('.mm-card.selected:focus')?.dataset.id), 'hover_guard_1');
        await page.keyboard.press('Delete');
        assert.equal(await page.locator('.mm-card[data-id="hover_guard_1"]').count(), 0,
            'Focused mindmap card should delete on Delete key');

        // (v) MindMapRouter C 形避障折线不被拍平 & convergeTo 环检测拦截
        const routerAndCycle = await page.evaluate(() => {
            const cDetour = window.MindMapRouter.roundedRoute([[100, 200], [100, 140], [500, 140], [500, 200]]);
            const microJitter = window.MindMapRouter.roundedRoute([[100, 200], [200, 200], [200, 200.6], [300, 200.6]]);
            const rootId = state.annotations.mindmap.root.id;
            const childId = 'hover_guard_2';
            const cycleResult = window.MindMap.toggleConvergeLink(childId, rootId);
            return {
                cDetour,
                microJitter,
                cycleResult,
                childConvergeTo: state.annotations.mindmap.root.children[0].convergeTo || []
            };
        });
        assert.notEqual(routerAndCycle.cDetour, 'M 100 200 L 500 200', 'C-shaped obstacle detour must not collapse into straight line');
        assert.ok(routerAndCycle.cDetour.includes('Q '), 'C-shaped detour must retain rounded corners');
        assert.equal(routerAndCycle.microJitter, 'M 100 200 L 300 200.6', 'True <=1.2px monotonic jitter still straightens');
        assert.equal(routerAndCycle.cycleResult, false, 'Descendant -> ancestor convergeTo cycle must be rejected');
        assert.deepEqual(routerAndCycle.childConvergeTo, []);

        assert.deepEqual(errors, [], 'Zero uncaught page errors allowed');
        console.log('ALL_P0_REGRESSIONS_PASSED');
    } finally {
        try { await context.close(); } catch (_) {}
        await Promise.race([
            browser.close().catch(() => {}),
            new Promise(resolve => setTimeout(resolve, 4000))
        ]);
    }
    process.exit(0);
})().catch(err => {
    console.error(err);
    process.exit(1);
});
"""
        env = os.environ.copy()
        env.update({
            'PW_PATH': str(playwright_dir),
            'EDGE_PATH': str(edge),
            'ROOT_DIR': str(ROOT),
            'ORIGIN': self.origin,
            'PYTHONIOENCODING': 'utf-8',
        })
        proc = subprocess.run(
            [str(node), '-e', script],
            capture_output=True,
            text=True,
            encoding='utf-8',
            errors='replace',
            env=env,
            timeout=90,
        )
        self.assertEqual(proc.returncode, 0, msg=f'STDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}')
        self.assertIn('ALL_P0_REGRESSIONS_PASSED', proc.stdout)


if __name__ == '__main__':
    unittest.main()
