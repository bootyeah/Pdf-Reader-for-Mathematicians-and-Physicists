"""End-to-end regression tests for global keyboard shortcut reliability:
1. IME residual keyCode === 229 / key === 'Process' / isComposing handling in non-editable reading state,
   CapsLock Ctrl+Z/Y/F, non-text <input> (color/range) focus, and strict editing-state protection.
2. Explicit focus release (blurReaderFocusWithin) when hiding/collapsing modals, inputs, and floating panels.
3. Scoped keydown stopPropagation on floating panels/docks (Companion PDF, Whiteboard, Sidecar HW Dock,
   Dictionary, Time Panel) so non-consumed global shortcuts keep working without breaking panel-local keys.
4. Main viewer mousedown focus clearing for Hand Tool and drawing tools whose mousedown calls preventDefault().
"""
import functools
import os
import shutil
import subprocess
import sys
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


class ShortcutReliabilityTests(unittest.TestCase):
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

    def test_shortcut_reliability_e2e(self):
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
const { PDFDocument, StandardFonts, PDFHexString } = require(path.join(process.env.ROOT_DIR, 'static/lib/pdf-lib.min.js'));

async function makePdf(label, idHex, pages = 2) {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    for (let i = 1; i <= pages; i++) {
        doc.addPage([595, 842]).drawText(`${label} Page ${i}`, { x: 48, y: 760, font, size: 22 });
    }
    doc.context.trailerInfo.ID = doc.context.obj([PDFHexString.of(idHex), PDFHexString.of(idHex)]);
    return Buffer.from(await doc.save()).toString('base64');
}

(async () => {
    const mainPdfB64 = await makePdf('Shortcut Test Main', '44444444444444444444444444444444', 2);
    const compPdfB64 = await makePdf('Shortcut Test Comp', '55555555555555555555555555555555', 3);

    const browser = await chromium.launch({ executablePath: process.env.EDGE_PATH, headless: true });
    const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
    try {
        await context.route('**/api/cloud-anno*', route => route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ ok: true, configured: false, enabled: false })
        }));
        await context.route('**/api/ai-config*', route => route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ model: 'test', models: ['test'], thinking: 'omit', revision: 'test' })
        }));
        await context.route('**/api/formula/**', route => route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
                ok: true,
                session: 'shortcut-test',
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
        await page.evaluate(async ({ mainB64, compB64 }) => {
            window.__mainB64 = mainB64;
            window.__compB64 = compB64;
            const bytes = Uint8Array.from(atob(mainB64), ch => ch.charCodeAt(0));
            await processSelectedFile(new File([bytes], 'shortcut-main.pdf', { type: 'application/pdf' }), null);
            await state.annotationsReady;

            window.__dispatchImeKey = (target, code, extra = {}) => {
                const ev = new KeyboardEvent('keydown', {
                    key: 'Process',
                    code,
                    bubbles: true,
                    cancelable: true,
                    ...extra
                });
                Object.defineProperty(ev, 'keyCode', { get: () => 229 });
                Object.defineProperty(ev, 'which', { get: () => 229 });
                Object.defineProperty(ev, 'isComposing', { get: () => true });
                (target || document.activeElement || document.body).dispatchEvent(ev);
                return ev;
            };
        }, { mainB64: mainPdfB64, compB64: compPdfB64 });

        // =====================================================================
        // 1. IME residual keyCode === 229 / Process in non-editable reading state
        // =====================================================================
        const imeResult = await page.evaluate(() => {
            window.blurReaderFocusWithin?.();
            // Z/X/C annotations
            window.__dispatchImeKey(document.body, 'KeyZ');
            const afterZ = state.currentTool;
            window.__dispatchImeKey(document.body, 'KeyX');
            const afterX = state.currentTool;
            window.__dispatchImeKey(document.body, 'KeyC');
            const afterC = state.currentTool;
            // Reset tool to cursor
            state.currentTool = 'cursor';
            updateToolButtons();

            // T mindmap
            window.__dispatchImeKey(document.body, 'KeyT');
            const mmOpen = !document.getElementById('mindmap-panel').classList.contains('hidden');
            window.__dispatchImeKey(document.body, 'KeyT');
            const mmClosed = document.getElementById('mindmap-panel').classList.contains('hidden');

            // Y sidecar
            window.__dispatchImeKey(document.body, 'KeyY');
            const sidecarOpen = document.body.classList.contains('show-sidecars');
            window.__dispatchImeKey(document.body, 'KeyY');
            const sidecarClosed = !document.body.classList.contains('show-sidecars');

            // D AI chat
            window.__dispatchImeKey(document.body, 'KeyD');
            const chatOpen = document.getElementById('ds-chat-panel')?.style.display === 'flex';
            window.__dispatchImeKey(document.body, 'KeyD');
            const chatClosed = document.getElementById('ds-chat-panel')?.style.display === 'none';

            // Minus toolbar collapse (default 3-step cycle: collapse toolbar -> hide page HUD -> restore all)
            window.__dispatchImeKey(document.body, 'Minus');
            const tbCollapsed = document.body.classList.contains('toolbar-collapsed');
            window.__dispatchImeKey(document.body, 'Minus');
            const hudHidden = document.body.classList.contains('page-hud-hidden');
            window.__dispatchImeKey(document.body, 'Minus');
            const tbRestored = !document.body.classList.contains('toolbar-collapsed') && !document.body.classList.contains('page-hud-hidden');

            // V whiteboard collapse & P companion collapse under IME 229
            HandwritingWhiteboard.show();
            window.__dispatchImeKey(document.body, 'KeyV');
            const wbCollapsed = document.getElementById('handwriting-whiteboard').classList.contains('collapsed');
            window.__dispatchImeKey(document.body, 'KeyV');
            HandwritingWhiteboard.hide();

            CompanionPdf.show();
            window.__dispatchImeKey(document.body, 'KeyP');
            const cpCollapsed = CompanionPdf.isCollapsed();
            if (CompanionPdf.isCollapsed()) document.getElementById('cp-collapse-btn')?.click();
            CompanionPdf.hide();

            // CapsLock Ctrl+Z / Ctrl+Y / Ctrl+F
            let undoCalled = 0, redoCalled = 0;
            const origUndo = undo, origRedo = redo;
            undo = () => { undoCalled++; };
            redo = () => { redoCalled++; };
            try {
                document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Z', code: 'KeyZ', ctrlKey: true, bubbles: true, cancelable: true }));
                document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Y', code: 'KeyY', ctrlKey: true, bubbles: true, cancelable: true }));
                document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'F', code: 'KeyF', ctrlKey: true, bubbles: true, cancelable: true }));
            } finally {
                undo = origUndo;
                redo = origRedo;
            }
            const searchOpened = !els.searchBar.classList.contains('hidden');
            toggleSearch(); // close search

            return {
                afterZ, afterX, afterC,
                mmOpen, mmClosed,
                sidecarOpen, sidecarClosed,
                chatOpen, chatClosed,
                tbCollapsed, hudHidden, tbRestored,
                wbCollapsed, cpCollapsed,
                undoCalled, redoCalled, searchOpened
            };
        });
        assert.deepEqual(imeResult, {
            afterZ: 'highlight', afterX: 'underline', afterC: 'parenthesis',
            mmOpen: true, mmClosed: true,
            sidecarOpen: true, sidecarClosed: true,
            chatOpen: true, chatClosed: true,
            tbCollapsed: true, hudHidden: true, tbRestored: true,
            wbCollapsed: true, cpCollapsed: true,
            undoCalled: 1, redoCalled: 1, searchOpened: true
        }, 'All global shortcuts must work under residual IME keyCode=229 and CapsLock Ctrl combos');

        // Typing inside a real text input must STILL block all shortcuts (normal & IME 229)
        const typingBlocked = await page.evaluate(() => {
            const searchInput = document.getElementById('anno-search-input');
            searchInput.focus();
            state.currentTool = 'cursor';
            window.__dispatchImeKey(searchInput, 'KeyZ');
            window.__dispatchImeKey(searchInput, 'KeyT');
            window.__dispatchImeKey(searchInput, 'KeyY');
            window.__dispatchImeKey(searchInput, 'KeyD');
            window.__dispatchImeKey(searchInput, 'Minus');
            searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', bubbles: true, cancelable: true }));
            const ok = state.currentTool === 'cursor' &&
                document.getElementById('mindmap-panel').classList.contains('hidden') &&
                !document.body.classList.contains('show-sidecars') &&
                (!document.getElementById('ds-chat-panel') || document.getElementById('ds-chat-panel').style.display === 'none') &&
                !document.body.classList.contains('toolbar-collapsed');
            searchInput.blur();
            return ok;
        });
        assert.equal(typingBlocked, true, 'Typing in a text input must continue blocking global shortcuts');

        // Non-text <input type="color"> focus must NOT lock out global shortcuts
        const colorInputCheck = await page.evaluate(() => {
            const colorInput = document.getElementById('custom-color-input');
            colorInput.focus();
            state.currentTool = 'cursor';
            colorInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', bubbles: true, cancelable: true }));
            const afterZ = state.currentTool;
            state.currentTool = 'cursor';
            updateToolButtons();
            colorInput.blur();
            return afterZ;
        });
        assert.equal(colorInputCheck, 'highlight', 'Focus on <input type="color"> must not block global shortcuts');

        // =====================================================================
        // 2. Focus release on hiding/collapsing modals, inputs & panels
        // =====================================================================
        const blurChecks = await page.evaluate(async () => {
            // (a) Note modal: open edit -> close via outside click / close button / preview toggle
            performAction(() => {
                state.annotations[1] = [{ id: 'blur-test-note', type: 'text', text: 'hello', color: '#000000', x: 0.2, y: 0.2 }];
            }, [1]);
            openNoteModal(state.annotations[1][0], 1, 400, 240, true);
            els.noteInput.focus();
            document.getElementById('close-note-btn').click();
            const noteClosedBlurred = !els.noteModal.contains(document.activeElement);

            // (b) AI Chat: open -> focus input -> hide via D
            document.getElementById('deepseek-chat-btn').click();
            document.getElementById('ds-chat-input').focus();
            document.getElementById('ds-chat-shortcut-btn').click();
            const chatHiddenBlurred = !document.getElementById('ds-chat-panel').contains(document.activeElement);

            // (c) Search bar: open -> focus input -> close
            toggleSearch();
            els.searchInput.focus();
            toggleSearch();
            const searchClosedBlurred = !els.searchBar.contains(document.activeElement);

            // (d) Mindmap: open -> focus card -> close via T -> Z must immediately work
            window.MindMap.toggle(true);
            const card = document.querySelector('#mindmap-tree-root .mm-card');
            card?.focus();
            document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 't', code: 'KeyT', bubbles: true, cancelable: true }));
            const mmClosedBlurred = !document.getElementById('mindmap-panel').contains(document.activeElement);
            state.currentTool = 'cursor';
            document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', bubbles: true, cancelable: true }));
            const zAfterMmClose = state.currentTool;
            state.currentTool = 'cursor';
            updateToolButtons();

            // (e) Dictionary standalone: open -> focus search -> close via Esc
            window.ReaderDictionary.openStandalone();
            const dictInput = document.getElementById('dict-search-input');
            dictInput?.focus();
            dictInput?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
            const dictClosedBlurred = !document.getElementById('dict-panel').contains(document.activeElement);

            return { noteClosedBlurred, chatHiddenBlurred, searchClosedBlurred, mmClosedBlurred, zAfterMmClose, dictClosedBlurred };
        });
        assert.deepEqual(blurChecks, {
            noteClosedBlurred: true,
            chatHiddenBlurred: true,
            searchClosedBlurred: true,
            mmClosedBlurred: true,
            zAfterMmClose: 'highlight',
            dictClosedBlurred: true
        }, 'Closing modals and panels must release focus cleanly');

        // =====================================================================
        // 3. Floating panels must NOT swallow unrelated global shortcuts
        //    (when collapsed OR when open with focus on panel / non-input button)
        // =====================================================================
        // (3a) Companion PDF: collapsed via P & via button click + expanded panel focus
        await page.evaluate(async () => {
            CompanionPdf.show();
            const bytes = Uint8Array.from(atob(window.__compB64), ch => ch.charCodeAt(0));
            await CompanionPdf.loadFile(new File([bytes], 'shortcut-comp.pdf', { type: 'application/pdf' }));
        });
        await page.click('#companion-pdf-title');
        // Collapse via P while panel focused -> must blur panel and let Z/T/Y work
        await page.keyboard.press('p');
        assert.equal(await page.evaluate(() => CompanionPdf.isCollapsed()), true);
        assert.equal(await page.evaluate(() => document.getElementById('companion-pdf-panel').contains(document.activeElement)), false,
            'Collapsing Companion PDF via P must release panel focus');
        await page.keyboard.press('z');
        assert.equal(await page.evaluate(() => state.currentTool), 'highlight', 'Z must work right after collapsing Companion PDF');
        await page.keyboard.press('y');
        assert.equal(await page.evaluate(() => document.body.classList.contains('show-sidecars')), true, 'Y must work right after collapsing Companion PDF');
        await page.keyboard.press('y');
        await page.keyboard.press('t');
        assert.equal(await page.evaluate(() => !document.getElementById('mindmap-panel').classList.contains('hidden')), true, 'T must work right after collapsing Companion PDF');
        await page.keyboard.press('t');

        // Expand Companion PDF & keep focus on #companion-pdf-panel:
        // Companion's own keys (ArrowRight, Space) stay isolated, while Z/T/Y/D/- still bubble to main reader!
        await page.click('#cp-collapse-btn');
        await page.click('#companion-pdf-title');
        assert.equal(await page.evaluate(() => document.activeElement.id), 'companion-pdf-panel');
        await page.keyboard.press('ArrowRight');
        assert.equal(await page.inputValue('#cp-page-input'), '2', 'Companion PDF ArrowRight must still flip companion page');
        await page.keyboard.press('Space');
        assert.equal(await page.evaluate(() => state.handDrag.isSpaceDown), false, 'Companion PDF Space must not trigger main hand drag');
        await page.evaluate(() => { state.currentTool = 'cursor'; updateToolButtons(); });
        await page.keyboard.press('z');
        assert.equal(await page.evaluate(() => state.currentTool), 'highlight', 'Z must still work when Companion PDF panel is focused');
        await page.keyboard.press('t');
        assert.equal(await page.evaluate(() => !document.getElementById('mindmap-panel').classList.contains('hidden')), true, 'T must still work when Companion PDF panel is focused');
        await page.keyboard.press('t');
        // Collapse via button click must also blur
        await page.click('#cp-collapse-btn');
        assert.equal(await page.evaluate(() => document.getElementById('companion-pdf-panel').contains(document.activeElement)), false,
            'Collapsing Companion PDF via button click must release focus');
        await page.evaluate(() => {
            if (CompanionPdf.isCollapsed()) document.getElementById('cp-collapse-btn')?.click();
            CompanionPdf.hide();
            state.currentTool = 'cursor';
            updateToolButtons();
        });

        // (3b) Handwriting Whiteboard: clicking buttons & collapsing must NOT swallow global shortcuts or keyup
        await page.evaluate(() => HandwritingWhiteboard.show());
        await page.click('#whiteboard-view');
        assert.equal(await page.evaluate(() => document.getElementById('handwriting-whiteboard').contains(document.activeElement)), true);
        await page.keyboard.press('z');
        assert.equal(await page.evaluate(() => state.currentTool), 'highlight', 'Z must work when a Whiteboard button is focused');
        await page.keyboard.press('y');
        assert.equal(await page.evaluate(() => document.body.classList.contains('show-sidecars')), true, 'Y must work when a Whiteboard button is focused');
        await page.keyboard.press('y');
        // Collapse via button click must blur whiteboard
        await page.click('#whiteboard-collapse');
        assert.equal(await page.evaluate(() => document.getElementById('handwriting-whiteboard').contains(document.activeElement)), false,
            'Collapsing Whiteboard must release focus');
        await page.keyboard.press('t');
        assert.equal(await page.evaluate(() => !document.getElementById('mindmap-panel').classList.contains('hidden')), true, 'T must work right after collapsing Whiteboard');
        await page.keyboard.press('t');
        await page.evaluate(() => { HandwritingWhiteboard.hide(); state.currentTool = 'cursor'; updateToolButtons(); });

        // (3c) Sidecar Handwriting Dock: clicking dock button must NOT kill Y/T/Z/X/C
        await page.evaluate(async () => {
            toggleSidecar(true, true);
            await window.SidecarHandwriting.activate(1);
        });
        await page.click('#sidecar-hw-follow');
        assert.equal(await page.evaluate(() => document.getElementById('sidecar-hw-dock')?.contains(document.activeElement)), true);
        await page.keyboard.press('z');
        assert.equal(await page.evaluate(() => state.currentTool), 'highlight', 'Z must work after clicking Sidecar HW dock button');
        await page.keyboard.press('y');
        assert.equal(await page.evaluate(() => !document.body.classList.contains('show-sidecars')), true, 'Y must fold sidecar even after clicking Sidecar HW dock button');
        await page.evaluate(() => { state.currentTool = 'cursor'; updateToolButtons(); });

        // (3d) Time panel: clicking start button must NOT swallow Z/T/Y; Esc closes and blurs
        await page.click('#time-trigger-btn');
        await page.click('#countdown-start-btn');
        await page.keyboard.press('z');
        assert.equal(await page.evaluate(() => state.currentTool), 'highlight', 'Z must work while Time panel button is focused');
        await page.keyboard.press('Escape');
        assert.equal(await page.evaluate(() => state.isTimePanelOpen), false, 'Escape must close Time panel');
        assert.equal(await page.evaluate(() => document.getElementById('time-panel').contains(document.activeElement)), false, 'Closing Time panel must release focus');
        await page.evaluate(() => { document.getElementById('countdown-reset-btn')?.click(); state.currentTool = 'cursor'; updateToolButtons(); });

        // =====================================================================
        // 4. Main viewer mousedown (Hand tool & Drawing tool) clears stale focus
        // =====================================================================
        // (4a) Hand tool mousedown blurs focused mindmap card / chat input
        await page.evaluate(() => {
            window.MindMap.toggle(true);
            document.querySelector('#mindmap-tree-root .mm-card')?.focus();
            els.handToolBtn.click();
        });
        assert.equal(await page.evaluate(() => document.getElementById('mindmap-panel').contains(document.activeElement)), true);
        const viewerBox = await page.locator('#viewer-container').boundingBox();
        await page.mouse.move(viewerBox.x + viewerBox.width * 0.6, viewerBox.y + 200);
        await page.mouse.down();
        await page.mouse.up();
        assert.equal(await page.evaluate(() => document.getElementById('mindmap-panel').contains(document.activeElement)), false,
            'Hand tool mousedown on main viewer must clear stale mindmap focus');
        await page.keyboard.press('z');
        assert.equal(await page.evaluate(() => state.currentTool), 'highlight', 'Z must work right after hand-dragging PDF while mindmap is open');

        // (4b) Drawing tool mousedown blurs focused mindmap card
        await page.evaluate(() => {
            state.currentTool = 'arrow';
            updateToolButtons();
            document.querySelector('#mindmap-tree-root .mm-card')?.focus();
        });
        assert.equal(await page.evaluate(() => document.getElementById('mindmap-panel').contains(document.activeElement)), true);
        const pageBox = await page.locator('.page-wrapper[data-page-num="1"]').boundingBox();
        await page.mouse.move(pageBox.x + 80, pageBox.y + 80);
        await page.mouse.down();
        await page.mouse.move(pageBox.x + 140, pageBox.y + 110);
        await page.mouse.up();
        assert.equal(await page.evaluate(() => document.getElementById('mindmap-panel').contains(document.activeElement)), false,
            'Drawing tool mousedown on PDF page must clear stale mindmap focus');
        await page.keyboard.press('x');
        assert.equal(await page.evaluate(() => state.currentTool), 'underline', 'X must work right after drawing on PDF while mindmap is open');

        assert.deepEqual(errors, [], 'Zero uncaught page errors allowed');
        console.log('ALL_SHORTCUT_RELIABILITY_PASSED');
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
        self.assertIn('ALL_SHORTCUT_RELIABILITY_PASSED', proc.stdout)


if __name__ == '__main__':
    unittest.main()
