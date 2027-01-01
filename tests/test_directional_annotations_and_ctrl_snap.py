"""Regression tests for arbitrary-direction braces, Ctrl-gated H/V snapping, and Ctrl+wheel behavior while drawing."""
import os
import re
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class DirectionalAnnotationsAndCtrlSnapTests(unittest.TestCase):
    def _find_edge(self) -> Path:
        for candidate in (
            Path(r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"),
            Path(r"C:\Program Files\Microsoft\Edge\Application\msedge.exe"),
        ):
            if candidate.exists():
                return candidate
        self.skipTest("Microsoft Edge not found for headless browser verification")

    def test_directional_brace_ctrl_snap_and_wheel_scroll_while_drawing(self):
        edge_path = self._find_edge()
        index_html = (ROOT / "static/index.html").read_text(encoding="utf-8")
        base_tag = f'<base href="{(ROOT / "static").as_uri()}/">'

        test_script = r"""
<script>
window.addEventListener('error', (ev) => {
    document.title = 'DIRECTIONAL_ANNOTATIONS_UNCAUGHT: ' + (ev.message || ev.error);
});
window.addEventListener('unhandledrejection', (ev) => {
    document.title = 'DIRECTIONAL_ANNOTATIONS_REJECTION: ' + (ev.reason && ev.reason.stack ? ev.reason.stack : ev.reason);
});
window.addEventListener('load', () => {
    setTimeout(async () => {
        try {
            function assert(cond, msg) {
                if (!cond) throw new Error(msg);
            }
            function approx(a, b, eps = 1e-4) {
                return Math.abs(a - b) <= eps;
            }
            function waitRaf(timeoutMs = 1200) {
                return new Promise((resolve) => {
                    let done = false;
                    const finish = () => { if (!done) { done = true; resolve(); } };
                    requestAnimationFrame(() => setTimeout(finish, 0));
                    setTimeout(finish, timeoutMs);
                });
            }
            function parseBracePath(d) {
                const nums = (d || '').match(/[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi);
                assert(nums && nums.length === 18, `Expected 18 coordinates in brace path, got ${nums ? nums.length : 0}: ${d}`);
                const n = nums.map(Number);
                return {
                    start: { x: n[0], y: n[1] },
                    c1: { x: n[2], y: n[3] },
                    p1: { x: n[4], y: n[5] },
                    c2: { x: n[6], y: n[7] },
                    peak: { x: n[8], y: n[9] },
                    c3: { x: n[10], y: n[11] },
                    p3: { x: n[12], y: n[13] },
                    c4: { x: n[14], y: n[15] },
                    end: { x: n[16], y: n[17] },
                };
            }

            // Prepare a real scrollable container + mock single-page document for zoom/scroll/draw checks
            const baseW = 600;
            const baseH = 800;
            state.pdfDoc = { numPages: 1 };
            state.pageDimensions = [{ width: baseW, height: baseH }];
            resetPdfHeightIndex();
            state.scale = 1.0;
            state.annotations = { 1: [] };

            els.container.style.position = 'fixed';
            els.container.style.left = '0px';
            els.container.style.top = '0px';
            els.container.style.width = '900px';
            els.container.style.height = '500px';
            els.container.style.overflow = 'auto';
            els.pagesContainer.innerHTML = '';
            els.pagesContainer.style.position = 'relative';
            els.pagesContainer.style.width = '1800px';
            els.pagesContainer.style.height = '2400px';

            const host = document.createElement('div');
            host.className = 'page-wrapper';
            host.id = 'page-wrapper-1';
            host.dataset.pageNum = '1';
            host.style.position = 'absolute';
            host.style.left = '40px';
            host.style.top = '40px';
            host.style.width = baseW + 'px';
            host.style.height = baseH + 'px';
            const layer = document.createElement('div');
            layer.className = 'annotation-layer';
            layer.id = 'annotation-layer-1';
            host.appendChild(layer);
            els.pagesContainer.appendChild(host);
            pageWrappers.set(1, host);

            const rect0 = () => host.getBoundingClientRect();

            // =========================================================
            // 1. Directional Brace: 2-phase arbitrary angle, flip side, zoom invariance, bubble anchor, legacy compat
            // =========================================================
            state.currentTool = 'brace';
            state.currentColor = '#f87171';
            const r1 = rect0();
            const sx = r1.left + 100, sy = r1.top + 120;
            const ex = r1.left + 260, ey = r1.top + 240; // dx=160, dy=120, len=200, unit=(0.8, 0.6), normal=(-0.6, 0.8)

            // Phase 1: drag diagonal
            host.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: sx, clientY: sy }));
            assert(state.drawingArrow.isDrawing && state.drawingArrow.phase === 1, 'Brace should enter phase 1 on mousedown');
            document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: ex, clientY: ey, ctrlKey: false }));
            const tempPath1 = document.querySelector('#temp-drawing-svg path');
            assert(tempPath1, 'Expected temporary brace path during phase 1');
            assert(approx(state.drawingArrow.endX, 260) && approx(state.drawingArrow.endY, 240), 'Brace phase 1 should allow arbitrary diagonal direction');

            // Mouseup transitions to phase 2 (does not commit yet)
            document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, clientX: ex, clientY: ey, ctrlKey: false }));
            assert(state.drawingArrow.isDrawing && state.drawingArrow.phase === 2, 'Brace should transition to phase 2 on mouseup');
            assert((state.annotations[1] || []).length === 0, 'Brace must not commit on phase 1 mouseup');

            // Phase 2: move to +normal side by 50px from midpoint (180, 180) -> (180 - 30, 180 + 40) = (150, 220)
            document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: r1.left + 150, clientY: r1.top + 220 }));
            assert(approx(state.drawingArrow.depth, 50, 0.5), `Expected positive brace depth ~50, got ${state.drawingArrow.depth}`);
            let previewBrace = parseBracePath(tempPath1.getAttribute('d'));
            assert(approx(previewBrace.peak.x, 150, 0.5) && approx(previewBrace.peak.y, 220, 0.5),
                `Brace peak should track cursor on +normal side: (${previewBrace.peak.x}, ${previewBrace.peak.y})`);

            // Phase 2: flip to -normal side by 40px from midpoint (180, 180) -> (180 + 24, 180 - 32) = (204, 148)
            document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: r1.left + 204, clientY: r1.top + 148 }));
            assert(approx(state.drawingArrow.depth, -40, 0.5), `Expected negative brace depth ~-40, got ${state.drawingArrow.depth}`);
            previewBrace = parseBracePath(tempPath1.getAttribute('d'));
            assert(approx(previewBrace.peak.x, 204, 0.5) && approx(previewBrace.peak.y, 148, 0.5),
                `Brace peak should flip cleanly to -normal side: (${previewBrace.peak.x}, ${previewBrace.peak.y})`);

            // Phase 2 click commits brace; following mouseup does not create duplicate
            host.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: r1.left + 204, clientY: r1.top + 148 }));
            document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, clientX: r1.left + 204, clientY: r1.top + 148 }));
            assert(!state.drawingArrow.isDrawing, 'Brace drawing should complete after phase 2 mousedown');
            assert(!document.getElementById('temp-drawing-svg'), 'Temporary SVG should be removed after commit');
            assert(state.annotations[1].length === 1, `Expected 1 brace annotation, got ${state.annotations[1].length}`);

            const savedBrace = state.annotations[1][0];
            assert(savedBrace.type === 'brace', 'Saved annotation type should be brace');
            assert(Number.isFinite(savedBrace.depth) && approx(savedBrace.depth, -40 / baseW, 1e-3),
                `Saved brace depth ratio mismatch: ${savedBrace.depth}`);

            // Zoom invariance & note bubble peak anchor verification
            const braceWithNote = { ...savedBrace, id: 'brace-zoom-note', note: 'Peak note' };
            let baselineRatio = null;
            let baselineAngle = null;
            for (const scale of [0.5, 1.0, 1.5, 2.0, 3.0]) {
                const c = document.createElement('div');
                const w = baseW * scale, h = baseH * scale;
                appendAnnotationNodes(braceWithNote, 1, c, w, h, scale);
                const pathEl = c.querySelector('svg path.vector-path');
                assert(pathEl, `Missing brace path at scale ${scale}`);
                const parsed = parseBracePath(pathEl.getAttribute('d'));
                const span = Math.hypot(parsed.end.x - parsed.start.x, parsed.end.y - parsed.start.y);
                const angle = Math.atan2(parsed.end.y - parsed.start.y, parsed.end.x - parsed.start.x);
                const midX = (parsed.start.x + parsed.end.x) / 2;
                const midY = (parsed.start.y + parsed.end.y) / 2;
                const peakDist = Math.hypot(parsed.peak.x - midX, parsed.peak.y - midY);
                const ratio = peakDist / span;
                if (baselineRatio === null) {
                    baselineRatio = ratio;
                    baselineAngle = angle;
                } else {
                    assert(approx(ratio, baselineRatio, 1e-6), `Brace depth/span ratio changed at scale ${scale}`);
                    assert(approx(angle, baselineAngle, 1e-6), `Brace angle changed at scale ${scale}`);
                }
                const bubble = c.querySelector('div.z-30');
                assert(bubble, `Expected note bubble for brace at scale ${scale}`);
                assert(approx(parseFloat(bubble.style.left), parsed.peak.x, 0.5) &&
                       approx(parseFloat(bubble.style.top), parsed.peak.y, 0.5),
                    `Note bubble should anchor at directional brace peak at scale ${scale}`);
            }

            // Legacy brace backwards compatibility (no depth property)
            const legacyBrace = {
                id: 'legacy-brace-1',
                type: 'brace',
                color: '#f87171',
                start: { x: 0.2, y: 0.2 },
                end: { x: 0.25, y: 0.5 },
                note: '',
                text: '[大括号]'
            };
            const legacyContainer = document.createElement('div');
            appendAnnotationNodes(legacyBrace, 1, legacyContainer, baseW, baseH, 1.0);
            const legacyPath = legacyContainer.querySelector('svg path.vector-path');
            assert(legacyPath && legacyPath.getAttribute('d') === getBracePath(0.2 * baseW, 0.2 * baseH, 0.25 * baseW, 0.5 * baseH),
                'Legacy brace without depth must keep exact getBracePath rendering');

            // Escape cancels brace in phase 2 cleanly
            host.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: sx, clientY: sy }));
            document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: ex, clientY: ey }));
            document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, clientX: ex, clientY: ey }));
            assert(state.drawingArrow.isDrawing && state.drawingArrow.phase === 2, 'Expected phase 2 before Escape');
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            assert(!state.drawingArrow.isDrawing && !document.getElementById('temp-drawing-svg'), 'Escape must cancel phase 2 brace');

            // =========================================================
            // 2. All 7 directional tools: NO auto-snap without Ctrl; H/V snap WITH Ctrl; instant Ctrl toggle
            // =========================================================
            const directionalTools = ['highlight-block', 'line', 'free-parenthesis', 'arrow', 'implies', 'equivalence', 'brace'];
            for (const tool of directionalTools) {
                state.currentTool = tool;
                const r = rect0();
                const p0x = r.left + 100, p0y = r.top + 150;

                // 2a. Small near-horizontal angle (dx=200, dy=4 => atan=0.02 < old 0.05) WITHOUT Ctrl must NOT snap
                host.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: p0x, clientY: p0y, ctrlKey: false }));
                document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: p0x + 200, clientY: p0y + 4, ctrlKey: false }));
                assert(approx(state.drawingArrow.endX, 300, 0.5) && approx(state.drawingArrow.endY, 154, 0.5),
                    `${tool}: small near-H angle without Ctrl must NOT auto-snap (got ${state.drawingArrow.endX}, ${state.drawingArrow.endY})`);

                // 2b. Small near-vertical angle (dx=4, dy=200) WITHOUT Ctrl must NOT snap
                document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: p0x + 4, clientY: p0y + 200, ctrlKey: false }));
                assert(approx(state.drawingArrow.endX, 104, 0.5) && approx(state.drawingArrow.endY, 350, 0.5),
                    `${tool}: small near-V angle without Ctrl must NOT auto-snap (got ${state.drawingArrow.endX}, ${state.drawingArrow.endY})`);

                // 2c. Press Control key while stationary at (104, 350) -> immediate vertical snap without extra mousemove!
                window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Control', ctrlKey: true, bubbles: true }));
                assert(approx(state.drawingArrow.endX, 100, 0.5) && approx(state.drawingArrow.endY, 350, 0.5),
                    `${tool}: pressing Ctrl should immediately snap vertically (got ${state.drawingArrow.endX}, ${state.drawingArrow.endY})`);

                // 2d. Release Control key while stationary -> immediate unsnap back to (104, 350)
                window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Control', ctrlKey: false, bubbles: true }));
                assert(approx(state.drawingArrow.endX, 104, 0.5) && approx(state.drawingArrow.endY, 350, 0.5),
                    `${tool}: releasing Ctrl should immediately unsnap (got ${state.drawingArrow.endX}, ${state.drawingArrow.endY})`);

                // 2e. Move with Ctrl held: horizontal dominance (dx=200, dy=45) -> snap horizontal
                document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: p0x + 200, clientY: p0y + 45, ctrlKey: true }));
                assert(approx(state.drawingArrow.endX, 300, 0.5) && approx(state.drawingArrow.endY, 150, 0.5),
                    `${tool}: Ctrl+drag horizontal must snap Y to startY (got ${state.drawingArrow.endX}, ${state.drawingArrow.endY})`);

                // 2f. Move with Ctrl held: vertical dominance (dx=45, dy=200) -> snap vertical
                document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: p0x + 45, clientY: p0y + 200, ctrlKey: true }));
                assert(approx(state.drawingArrow.endX, 100, 0.5) && approx(state.drawingArrow.endY, 350, 0.5),
                    `${tool}: Ctrl+drag vertical must snap X to startX (got ${state.drawingArrow.endX}, ${state.drawingArrow.endY})`);

                cancelActiveDrawing();
            }

            // Verify non-directional rect still draws freely when Ctrl is held
            state.currentTool = 'rect';
            const rRect = rect0();
            host.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: rRect.left + 80, clientY: rRect.top + 80, ctrlKey: true }));
            document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: rRect.left + 200, clientY: rRect.top + 130, ctrlKey: true }));
            assert(approx(state.drawingArrow.endX, 200, 0.5) && approx(state.drawingArrow.endY, 130, 0.5),
                'rect tool should not collapse to a line when Ctrl is held');
            cancelActiveDrawing();

            // =========================================================
            // 3. Ctrl + Wheel: zooms normally when NOT drawing, scrolls WITHOUT zooming while drawing
            // =========================================================
            state.currentTool = 'brace';
            els.container.scrollTop = 100;
            els.container.scrollLeft = 50;
            const scaleBeforeIdle = state.scale;

            // 3a. NOT drawing (tool selected, idle): Ctrl+wheel MUST still zoom!
            const idleWheel = new WheelEvent('wheel', {
                bubbles: true, cancelable: true, deltaY: -120, ctrlKey: true, clientX: 200, clientY: 200
            });
            els.container.dispatchEvent(idleWheel);
            await waitRaf();
            assert(idleWheel.defaultPrevented, 'Idle Ctrl+wheel must call preventDefault');
            assert(state.scale > scaleBeforeIdle, `Idle Ctrl+wheel should zoom even when brace tool is selected: ${scaleBeforeIdle} -> ${state.scale}`);

            // Reset scale cleanly
            state.scale = 1.0;
            state.isZooming = false;
            clearTimeout(state.zoomEndTimer);
            host.style.width = baseW + 'px';
            host.style.height = baseH + 'px';
            els.pagesContainer.style.width = '1800px';
            els.pagesContainer.style.height = '2400px';
            els.container.scrollTop = 100;
            els.container.scrollLeft = 50;

            // 3b. Active drawing across directional tools (phase 1): Ctrl+wheel scrolls container & NEVER zooms
            for (const tool of ['brace', 'highlight-block', 'line', 'arrow', 'implies', 'equivalence', 'free-parenthesis']) {
                state.currentTool = tool;
                els.container.scrollTop = 100;
                els.container.scrollLeft = 50;
                const r = rect0();
                const startCx = r.left + 120, startCy = r.top + 120;

                host.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: startCx, clientY: startCy, ctrlKey: true }));
                document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: startCx + 15, clientY: startCy + 100, ctrlKey: true }));
                assert(approx(state.drawingArrow.endX, 120, 0.5), `${tool}: expected vertical snap before wheel`);

                const scaleBeforeDrawWheel = state.scale;
                const scrollTopBefore = els.container.scrollTop;
                const drawWheelV = new WheelEvent('wheel', {
                    bubbles: true, cancelable: true, deltaY: 140, deltaX: 0, deltaMode: 0, ctrlKey: true,
                    clientX: startCx + 15, clientY: startCy + 100
                });
                els.container.dispatchEvent(drawWheelV);

                assert(drawWheelV.defaultPrevented, `${tool}: Ctrl+wheel while drawing must prevent browser zoom`);
                assert(wheelZoomRafId === 0 && pendingWheelZoomSteps === 0, `${tool}: Ctrl+wheel while drawing must not queue zoom`);
                assert(approx(state.scale, scaleBeforeDrawWheel, 1e-6),
                    `${tool}: Ctrl+wheel while drawing must NOT zoom (${scaleBeforeDrawWheel} -> ${state.scale})`);
                assert(approx(els.container.scrollTop, scrollTopBefore + 140, 1),
                    `${tool}: Ctrl+wheel vertical should scroll container (${scrollTopBefore} -> ${els.container.scrollTop})`);
                // Preview should stay vertically snapped after scrolling down!
                assert(approx(state.drawingArrow.endX, 120, 0.5) && state.drawingArrow.endY > 230,
                    `${tool}: preview should extend vertically and stay snapped after Ctrl+wheel scroll (endX=${state.drawingArrow.endX}, endY=${state.drawingArrow.endY})`);

                // Horizontal Ctrl+wheel while drawing should scroll horizontally without zooming
                const scrollLeftBefore = els.container.scrollLeft;
                const drawWheelH = new WheelEvent('wheel', {
                    bubbles: true, cancelable: true, deltaX: 40, deltaY: 0, deltaMode: 0, ctrlKey: true,
                    clientX: startCx + 15, clientY: startCy + 100
                });
                els.container.dispatchEvent(drawWheelH);
                assert(drawWheelH.defaultPrevented, `${tool}: horizontal Ctrl+wheel while drawing must preventDefault`);
                assert(wheelZoomRafId === 0 && pendingWheelZoomSteps === 0, `${tool}: horizontal Ctrl+wheel while drawing must not queue zoom`);
                assert(approx(state.scale, scaleBeforeDrawWheel, 1e-6), `${tool}: horizontal Ctrl+wheel while drawing must NOT zoom`);
                assert(approx(els.container.scrollLeft, scrollLeftBefore + 60, 1),
                    `${tool}: horizontal Ctrl+wheel should scrollLeft by deltaX*1.5 (${scrollLeftBefore} -> ${els.container.scrollLeft})`);

                // Line-mode wheel (deltaMode=1) while drawing should also scroll without zooming
                const scrollTopLineBefore = els.container.scrollTop;
                const drawWheelLine = new WheelEvent('wheel', {
                    bubbles: true, cancelable: true, deltaY: 3, deltaX: 0, deltaMode: 1, ctrlKey: true
                });
                els.container.dispatchEvent(drawWheelLine);
                assert(wheelZoomRafId === 0 && pendingWheelZoomSteps === 0, `${tool}: deltaMode=1 Ctrl+wheel must not queue zoom`);
                assert(approx(state.scale, scaleBeforeDrawWheel, 1e-6), `${tool}: deltaMode=1 Ctrl+wheel while drawing must NOT zoom`);
                assert(els.container.scrollTop > scrollTopLineBefore + 80,
                    `${tool}: deltaMode=1 Ctrl+wheel should scroll container (${scrollTopLineBefore} -> ${els.container.scrollTop})`);

                cancelActiveDrawing();
            }

            // 3c. Multi-phase Phase 2 (brace) & Phase 3 (free-parenthesis) + window-level guard also suppress Ctrl+wheel zoom
            state.currentTool = 'brace';
            els.container.scrollTop = 100;
            const rB = rect0();
            host.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: rB.left + 100, clientY: rB.top + 100 }));
            document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: rB.left + 260, clientY: rB.top + 100 }));
            document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, clientX: rB.left + 260, clientY: rB.top + 100 }));
            assert(state.drawingArrow.phase === 2, 'Brace should be in phase 2');
            const st2 = els.container.scrollTop;
            const w2 = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 80, ctrlKey: true });
            els.container.dispatchEvent(w2);
            assert(w2.defaultPrevented && wheelZoomRafId === 0 && approx(state.scale, 1.0, 1e-6) && approx(els.container.scrollTop, st2 + 80, 1),
                'Brace phase 2 Ctrl+wheel must scroll without zooming');
            // Window wheel guard when wheel event originates outside viewer-container during drawing
            const stGuard = els.container.scrollTop;
            const wGuard = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 50, ctrlKey: true });
            document.body.dispatchEvent(wGuard);
            assert(wGuard.defaultPrevented && wheelZoomRafId === 0 && approx(els.container.scrollTop, stGuard + 50, 1),
                'Window wheel guard should prevent browser zoom and scroll container while drawing');
            cancelActiveDrawing();
            assert(!hasDrawingWindowWheelGuard, 'Window wheel guard must detach after cancelActiveDrawing');

            // Free-parenthesis Phase 3 Ctrl+wheel check
            state.currentTool = 'free-parenthesis';
            els.container.scrollTop = 100;
            const rFp = rect0();
            host.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: rFp.left + 100, clientY: rFp.top + 100 }));
            document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: rFp.left + 260, clientY: rFp.top + 100 }));
            document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, clientX: rFp.left + 260, clientY: rFp.top + 100 }));
            document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: rFp.left + 260, clientY: rFp.top + 140 }));
            host.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: rFp.left + 260, clientY: rFp.top + 140 }));
            assert(state.drawingArrow.phase === 3, 'Free-parenthesis should be in phase 3');
            const st3 = els.container.scrollTop;
            const w3 = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 70, ctrlKey: true });
            els.container.dispatchEvent(w3);
            assert(w3.defaultPrevented && wheelZoomRafId === 0 && approx(state.scale, 1.0, 1e-6) && approx(els.container.scrollTop, st3 + 70, 1),
                'Free-parenthesis phase 3 Ctrl+wheel must scroll without zooming');
            cancelActiveDrawing();

            // 3d. After finishing/canceling drawing, Ctrl+wheel resumes zooming immediately
            const scaleBeforeResume = state.scale;
            const resumeWheel = new WheelEvent('wheel', {
                bubbles: true, cancelable: true, deltaY: -120, ctrlKey: true, clientX: 200, clientY: 200
            });
            els.container.dispatchEvent(resumeWheel);
            await waitRaf();
            assert(state.scale > scaleBeforeResume,
                `Ctrl+wheel should resume zooming after drawing ends: ${scaleBeforeResume} -> ${state.scale} ` +
                `(isDrawing=${state.drawingArrow.isDrawing}, type=${state.drawingArrow.type}, ` +
                `prevented=${resumeWheel.defaultPrevented}, raf=${wheelZoomRafId}, steps=${pendingWheelZoomSteps}, ` +
                `guard=${hasDrawingWindowWheelGuard})`);

            document.title = 'DIRECTIONAL_ANNOTATIONS_TEST_OK';
        } catch (err) {
            document.title = 'DIRECTIONAL_ANNOTATIONS_TEST_ERR: ' + (err && err.stack ? err.stack : err);
        }
    }, 100);
});
</script>
"""
        patched_html = index_html.replace("<head>", "<head>" + base_tag, 1).replace("</body>", test_script + "</body>", 1)
        with tempfile.NamedTemporaryFile(suffix=".html", delete=False, mode="w", encoding="utf-8") as f:
            f.write(patched_html)
            temp_path = f.name

        try:
            cmd = [
                str(edge_path),
                "--headless=new",
                "--disable-gpu",
                "--window-size=1440,920",
                "--virtual-time-budget=6000",
                "--dump-dom",
                temp_path,
            ]
            res = subprocess.run(cmd, capture_output=True, timeout=30)
            stdout = res.stdout.decode("utf-8", errors="replace")
            m = re.search(r"<title>(.*?)</title>", stdout, re.S)
            self.assertIsNotNone(m, "Headless browser did not produce a <title>")
            self.assertEqual(m.group(1), "DIRECTIONAL_ANNOTATIONS_TEST_OK")
        finally:
            try:
                os.unlink(temp_path)
            except OSError:
                pass


if __name__ == "__main__":
    unittest.main()
