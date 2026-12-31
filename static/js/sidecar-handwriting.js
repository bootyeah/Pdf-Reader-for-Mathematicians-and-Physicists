/* 右侧无界草稿本手机映射手写：真实草稿纸界面映射至手机、实时笔迹回显（纯显示不入 PDF 批注）、跨页切换与手写转 LaTeX 段落。 */
(() => {
    const pageDocs = new Map();      // pageNum -> { w, h, infinite: true, strokes: [] }
    const pageResults = new Map();   // pageNum -> { key, latex, dismissed, scope, recogId, bounds, docSize, strokeCount, recognizedStrokes }
    const consumedResultKeys = new Set(); // 已置入草稿的结果指纹，防止在途轮询把刚置入的结果重新弹回
    const drawFrames = new Map();    // pageNum -> rAF id
    const livePages = new Set();     // 当前或刚刚有实时笔迹的页码，确保取消/清空时能及时擦净
    const inkResizeObserver = typeof ResizeObserver === 'function'
        ? new ResizeObserver(entries => {
            if (typeof state !== 'undefined' && state.isZooming) return;
            for (const entry of entries) {
                const p = Number(entry.target.closest?.('.sidecar-hw-layer')?.dataset.pageNum);
                if (p > 0 && (pageDocs.has(p) || livePages.has(p))) scheduleDrawPageInk(p);
            }
        })
        : null;

    let phone = null;
    let sidecarActive = false;
    let pausedByFold = false;
    let activePage = 0;
    let autoFollow = true;
    let withPdf = false;
    let phoneOnline = false;
    let phoneWasOnline = false;
    let phoneConnectedOnce = false;
    let handledReqSeq = 0;
    let dock = null;
    let codeVisible = false;
    let bgRefreshTimer = 0;
    let scrollFollowTimer = 0;
    let syncGeneration = 0;
    let katexCssPromise = null;
    let syncedSessionId = '';
    const syncedPages = new Set();
    let lastSnapshotLayout = null;
    let regionSelectMode = false;
    let selectModeSyncPending = 0;
    let dragHighlightIndices = null;
    let pendingLocalSelection = null;
    let regionOverlay = null;
    const DOCK_COLLAPSE_PAD = 30;
    const DOCK_COLLAPSE_GRACE_MS = 200;
    let dockExpanded = false;
    let dockCollapseTimer = 0;
    let dockTrackBound = false;

    const $ = id => document.getElementById('sidecar-hw-' + id);

    function isDockPinnedOpen() {
        if (!dock || !dock.isConnected) return false;
        if (dock.querySelector('.sidecar-hw-popover:not([hidden])')) return true;
        try {
            if (dock.querySelector(':focus-visible')) return true;
        } catch (_) {}
        return false;
    }

    function isPointInExpandedDockHalo(clientX, clientY) {
        if (!dock || !dock.isConnected) return false;
        const pair = dock.querySelector('#sidecar-hw-pair');
        const actions = dock.querySelector('.sidecar-hw-actions');
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        const includeRect = (r, extraH = 0, extraW = 0) => {
            if (!r || (r.width === 0 && r.height === 0 && extraH === 0 && extraW === 0)) return;
            minX = Math.min(minX, r.left);
            minY = Math.min(minY, r.top);
            maxX = Math.max(maxX, r.right, r.left + extraW);
            maxY = Math.max(maxY, r.bottom, r.top + extraH);
        };
        if (pair) includeRect(pair.getBoundingClientRect(), 0, 72);
        if (actions) {
            const ar = actions.getBoundingClientRect();
            // 展开动画首帧即按完整目标高度保护，避免刚移入胶囊就快速下移误触发收起
            includeRect(ar, Math.max(ar.height, actions.scrollHeight || 0, 150), Math.max(ar.width, 32));
        }
        const status = dock.querySelector('#sidecar-hw-status:not([hidden])');
        if (status) includeRect(status.getBoundingClientRect());
        if (!Number.isFinite(minX)) return false;
        return clientX >= minX - DOCK_COLLAPSE_PAD
            && clientX <= maxX + DOCK_COLLAPSE_PAD
            && clientY >= minY - DOCK_COLLAPSE_PAD
            && clientY <= maxY + DOCK_COLLAPSE_PAD;
    }

    function collapseDockNow() {
        clearTimeout(dockCollapseTimer);
        dockCollapseTimer = 0;
        dockExpanded = false;
        if (dock) dock.classList.remove('is-expanded');
        if (dockTrackBound) {
            dockTrackBound = false;
            window.removeEventListener('mousemove', onDockTrackMove);
            window.removeEventListener('pointerdown', onDockOutsidePointerDown, true);
            window.removeEventListener('blur', collapseDockNow);
            document.removeEventListener('mouseleave', scheduleDockCollapse);
        }
    }

    function scheduleDockCollapse() {
        if (!dockExpanded || dockCollapseTimer) return;
        if (isDockPinnedOpen()) return;
        dockCollapseTimer = setTimeout(() => {
            dockCollapseTimer = 0;
            if (!isDockPinnedOpen()) collapseDockNow();
        }, DOCK_COLLAPSE_GRACE_MS);
    }

    function onDockTrackMove(e) {
        if (!dockExpanded) return;
        if (!dock || !dock.isConnected) {
            collapseDockNow();
            return;
        }
        if (isDockPinnedOpen() || isPointInExpandedDockHalo(e.clientX, e.clientY)) {
            if (dockCollapseTimer) {
                clearTimeout(dockCollapseTimer);
                dockCollapseTimer = 0;
            }
            return;
        }
        scheduleDockCollapse();
    }

    function onDockOutsidePointerDown(e) {
        if (!dockExpanded || !dock) return;
        if (dock.contains(e.target) || isDockPinnedOpen()) return;
        collapseDockNow();
    }

    function expandDock() {
        if (!dock || !dock.isConnected) return;
        if (dockCollapseTimer) {
            clearTimeout(dockCollapseTimer);
            dockCollapseTimer = 0;
        }
        dockExpanded = true;
        dock.classList.add('is-expanded');
        if (!dockTrackBound) {
            dockTrackBound = true;
            window.addEventListener('mousemove', onDockTrackMove, { passive: true });
            window.addEventListener('pointerdown', onDockOutsidePointerDown, true);
            window.addEventListener('blur', collapseDockNow);
            document.addEventListener('mouseleave', scheduleDockCollapse);
        }
    }

    function currentDocLoaded() {
        return typeof state !== 'undefined' && !!state.pdfDoc && state.pageDimensions?.length > 0;
    }

    function isSidecarShown() {
        return document.body.classList.contains('show-sidecars');
    }

    function worldSizeForPage(pageNum) {
        const dim = state.pageDimensions?.[pageNum - 1] || { width: 595, height: 842 };
        const w = 1000;
        const h = Math.max(200, Math.min(4000, Math.round(w * (dim.height / Math.max(1, dim.width)))));
        return { w, h };
    }

    function hasStrokes(pageNum) {
        const doc = pageDocs.get(pageNum);
        return !!(doc?.strokes?.some(s => s.k !== 'eraser' && s.p?.length));
    }

    function strokeKey(st) {
        if (!st || !Array.isArray(st.p) || !st.p.length) return '';
        const kind = String(st.k || 'pen');
        const color = String(st.c || '').toLowerCase();
        const w = Number.isFinite(Number(st.w)) ? Math.round(Number(st.w) * 100) / 100 : 3;
        const pts = st.p
            .filter(p => Array.isArray(p) && p.length >= 2)
            .map(p => `${Math.round(Number(p[0]) * 100) / 100},${Math.round(Number(p[1]) * 100) / 100}`)
            .join(';');
        return pts ? `${kind}|${color}|${w}|${pts}` : '';
    }

    function removeMatchingStrokes(allStrokes, targetStrokes) {
        if (!Array.isArray(allStrokes) || !allStrokes.length) return [];
        if (!Array.isArray(targetStrokes) || !targetStrokes.length) return allStrokes.slice();
        const counts = new Map();
        for (const st of targetStrokes) {
            const k = strokeKey(st);
            if (k) counts.set(k, (counts.get(k) || 0) + 1);
        }
        const remaining = [];
        for (const st of allStrokes) {
            const k = strokeKey(st);
            const c = k ? (counts.get(k) || 0) : 0;
            if (c > 0) {
                counts.set(k, c - 1);
                continue;
            }
            remaining.push(st);
        }
        return remaining;
    }

    function strokeIntersectsRect(st, rect) {
        if (!st || st.k === 'eraser' || !st.p?.length) return false;
        const bb = window.PhoneHandwriting?.getStrokeBBox?.(st);
        if (bb && (bb.right < rect.left || bb.left > rect.right || bb.bottom < rect.top || bb.top > rect.bottom)) {
            return false;
        }
        const r = (st.w || 3) / 2;
        const left = rect.left - r, top = rect.top - r;
        const right = rect.right + r, bottom = rect.bottom + r;
        for (const p of st.p) {
            if (p[0] >= left && p[0] <= right && p[1] >= top && p[1] <= bottom) return true;
        }
        for (let i = 1; i < st.p.length; i++) {
            const a = st.p[i - 1], z = st.p[i];
            const dx = z[0] - a[0], dy = z[1] - a[1];
            const ps = [-dx, dx, -dy, dy];
            const qs = [a[0] - left, right - a[0], a[1] - top, bottom - a[1]];
            let low = 0, high = 1, hit = true;
            for (let j = 0; j < 4; j++) {
                if (ps[j] === 0) {
                    if (qs[j] < 0) { hit = false; break; }
                } else {
                    const t = qs[j] / ps[j];
                    if (ps[j] < 0) low = Math.max(low, t);
                    else high = Math.min(high, t);
                    if (low > high) { hit = false; break; }
                }
            }
            if (hit) return true;
        }
        return false;
    }

    function selectStrokesInWorldRect(doc, worldRect) {
        const indices = [];
        const strokes = [];
        const all = doc?.strokes || [];
        for (let i = 0; i < all.length; i++) {
            if (strokeIntersectsRect(all[i], worldRect)) {
                indices.push(i);
                strokes.push(all[i]);
            }
        }
        return { indices, strokes };
    }

    // ---------- 嵌入本地 KaTeX 字体 CSS（仅首次需要截取含公式批注的草稿纸时懒加载并永久缓存） ----------
    function blobToDataUrl(blob) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ''));
            reader.onerror = () => reject(reader.error || new Error('read failed'));
            reader.readAsDataURL(blob);
        });
    }

    function getEmbeddedKatexCss() {
        if (katexCssPromise) return katexCssPromise;
        katexCssPromise = (async () => {
            try {
                const cssUrl = new URL('./lib/katex/katex.min.css', window.location.href).href;
                const resp = await fetch(cssUrl);
                if (!resp.ok) return '';
                let css = await resp.text();
                // 仅保留紧凑的 woff2 字体源并转成内联 data URL，使 SVG foreignObject 完全同源无污染且字形精确。
                css = css.replace(/,\s*url\([^)]*\.(?:woff|ttf)\)\s*format\(["'][^"']*["']\)/g, '');
                const matches = [...css.matchAll(/url\((['"]?)([^)'"]+\.woff2)\1\)/g)];
                const uniquePaths = [...new Set(matches.map(m => m[2]))];
                const replacements = new Map();
                await Promise.all(uniquePaths.map(async rel => {
                    try {
                        const fUrl = new URL(rel, cssUrl).href;
                        const fResp = await fetch(fUrl);
                        if (!fResp.ok) return;
                        const dataUrl = await blobToDataUrl(await fResp.blob());
                        if (dataUrl) replacements.set(rel, dataUrl);
                    } catch (_) {}
                }));
                for (const [rel, dataUrl] of replacements) {
                    css = css.split(rel).join(dataUrl);
                }
                return css;
            } catch (_) {
                return '';
            }
        })();
        return katexCssPromise;
    }

    function loadImage(src) {
        return new Promise((resolve, reject) => {
            const img = new Image();
            img.onload = () => resolve(img);
            img.onerror = err => reject(err);
            img.src = src;
        });
    }

    async function loadSvgMarkupImage(svgMarkup) {
        // Chromium 规定含 foreignObject 的 SVG 必须通过 data: URL 载入才不会污染 2D Canvas（blob: URL 会导致 toBlob/toDataURL 报 SecurityError）。
        // 用 FileReader 原生转 data:image/svg+xml;base64 避免大段内联字体 CSS 在主线程做 encodeURIComponent 膨胀。
        if (typeof Blob === 'function' && typeof FileReader === 'function') {
            try {
                const dataUrl = await blobToDataUrl(new Blob([svgMarkup], { type: 'image/svg+xml;charset=utf-8' }));
                if (dataUrl) return await loadImage(dataUrl);
            } catch (_) {}
        }
        return loadImage('data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgMarkup));
    }

    // 优先复用已完成的页面位图。手机翻到尚未渲染的页时，单独绘制快照，不改变桌面视口。
    async function drawPdfBackground(ctx, pageNum, wrapper, width, height) {
        const source = wrapper?._pdfCanvas || wrapper?.querySelector('canvas.block');
        const hasPaintedBitmap = Boolean(
            source && source.width >= width && source.height > 0 &&
            !source._pdfContextLost && !source._ctx2d?.isContextLost?.() &&
            (state.pagesRendered.has(pageNum) ||
                (typeof renderedPageScales !== 'undefined' && renderedPageScales.has(pageNum)) ||
                source._pdfPaintGeneration > 0)
        );
        if (hasPaintedBitmap) {
            ctx.drawImage(source, 0, 0, width, height);
            return;
        }
        const pdf = state.pdfDoc;
        const page = await pdf.getPage(pageNum);
        try {
            const viewport = page.getViewport({ scale: 1 });
            await page.render({
                canvasContext: ctx, viewport,
                transform: [width / viewport.width, 0, 0, height / viewport.height, 0, 0]
            }).promise;
        } finally {
            window.cleanupPdfPageSafely?.(pdf, pageNum, page);
        }
    }

    // ---------- 只截取草稿，只截取 PDF，或将同页 PDF 和草稿拼成一张等高背景 ----------
    async function captureSidecarSnapshot(pageNum, includePdf = withPdf, options = {}) {
        if (!currentDocLoaded() || pageNum < 1 || pageNum > state.pdfDoc.numPages) return options?.asBlob ? null : '';
        const pdfOnly = !!options?.pdfOnly;
        const asBlob = !!options?.asBlob;
        const drawPdf = pdfOnly || !!includePdf;
        const drawSidecar = !pdfOnly;
        const wrapper = typeof ensurePdfPage === 'function'
            ? ensurePdfPage(pageNum)
            : document.getElementById(`page-wrapper-${pageNum}`);
        let annoLayer = wrapper?.querySelector(`#annotation-layer-${pageNum}`);
        // 截图前始终对齐批注层到当前 wrapper 坐标系与缩放比例，避免残留 transform 或旧视口缓存导致批注错位
        if (wrapper && typeof ensureAnnotationLayer === 'function') {
            annoLayer = ensureAnnotationLayer(pageNum) || annoLayer;
        }
        const dim = state.pageDimensions[pageNum - 1] || { width: 595, height: 842 };
        const scale = state.scale || 1;
        const pageW = Math.max(1, parseFloat(wrapper?.style.width) || (dim.width * scale));
        const cssH = Math.max(1, parseFloat(wrapper?.style.height) || (dim.height * scale));
        const originX = drawPdf ? 0 : pageW;
        const cssW = (drawPdf && drawSidecar) ? pageW * 2 : pageW;

        const isRemote = phone?.connection === 'internet';
        const maxSide = isRemote ? 1280 : 1600;
        let paperW = isRemote ? ((drawPdf && drawSidecar) ? 800 : 900) : 1100;
        if (options?.maxPaperW > 0) paperW = Math.min(paperW, options.maxPaperW);
        let snapH = Math.max(200, Math.round(paperW * (cssH / pageW)));
        if (snapH > maxSide) {
            snapH = maxSide;
            paperW = Math.max(200, Math.round(snapH * (pageW / cssH)));
        }
        const snapW = (drawPdf && drawSidecar) ? paperW * 2 : paperW;
        const snapScale = snapW / cssW;
        const snapScaleY = snapH / cssH;

        const canvas = document.createElement('canvas');
        canvas.width = snapW;
        canvas.height = snapH;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
            canvas.width = canvas.height = 0;
            return asBlob ? null : '';
        }

        let out = '';
        let outBlob = null;
        try {
        const eyeMode = document.body.classList.contains('eye-protection-mode');
        if (drawPdf) {
            await drawPdfBackground(ctx, pageNum, wrapper, paperW, snapH);
            if (eyeMode) {
                ctx.globalCompositeOperation = 'multiply';
                ctx.fillStyle = '#F4EFE6';
                ctx.fillRect(0, 0, paperW, snapH);
                ctx.globalCompositeOperation = 'source-over';
            }
            // 绘制当前 PDF 文本选区（便于在副屏拖选/高亮时实时可见）
            try {
                const sel = window.getSelection?.();
                if (sel && !sel.isCollapsed && sel.rangeCount > 0 && wrapper) {
                    const wr = wrapper.getBoundingClientRect();
                    if (wr.width > 0 && wr.height > 0) {
                        const rects = sel.getRangeAt(0).getClientRects();
                        ctx.save();
                        ctx.fillStyle = 'rgba(59, 130, 246, 0.28)';
                        for (const rr of rects) {
                            if (rr.width < 1 || rr.height < 1) continue;
                            if (rr.right < wr.left || rr.left > wr.right || rr.bottom < wr.top || rr.top > wr.bottom) continue;
                            const rx = (rr.left - wr.left) * (paperW / wr.width);
                            const ry = (rr.top - wr.top) * (snapH / wr.height);
                            const rw = rr.width * (paperW / wr.width);
                            const rh = rr.height * (snapH / wr.height);
                            ctx.fillRect(rx, ry, rw, rh);
                        }
                        ctx.restore();
                    }
                }
            } catch (_) {}
        }
        if (drawSidecar) {
            ctx.save();
            ctx.translate(snapW - paperW, 0);
            ctx.fillStyle = eyeMode ? '#FAF7F2' : '#FDFCF9';
            ctx.fillRect(0, 0, paperW, snapH);

            // 康奈尔横线网格（与 .sidecar-bg 32px 行距一致，高倍率缩放下不做硬下限截断以免网格累积错位）
            const lineStep = 32 * snapScaleY;
            if (lineStep >= 2) {
                ctx.strokeStyle = 'rgba(0, 0, 0, 0.06)';
                ctx.lineWidth = Math.max(1, snapScale * 0.9);
                ctx.beginPath();
                for (let y = lineStep; y < snapH; y += lineStep) {
                    const py = Math.round(y) + 0.5;
                    ctx.moveTo(0, py);
                    ctx.lineTo(paperW, py);
                }
                ctx.stroke();
            }

            // 左侧虚线装订边
            ctx.strokeStyle = eyeMode ? '#D1CDA8' : '#CBD5E1';
            ctx.lineWidth = Math.max(1.5, 2 * snapScale);
            ctx.setLineDash([6 * snapScale, 5 * snapScale]);
            ctx.beginPath();
            ctx.moveTo(1, 0);
            ctx.lineTo(1, snapH);
            ctx.stroke();
            ctx.restore();
        }

        if (annoLayer && !document.body.classList.contains('hide-annotations')) {
            // 1. 矢量图形与跨区箭头合并为单张 SVG 一次解码绘制，避免逐个批注串行解码卡顿
            const vectorSvgs = [...annoLayer.querySelectorAll('svg.vector-svg')];
            if (vectorSvgs.length > 0) {
                try {
                    const svgNS = 'http://www.w3.org/2000/svg';
                    const composite = document.createElementNS(svgNS, 'svg');
                    composite.setAttribute('xmlns', svgNS);
                    composite.setAttribute('width', String(snapW));
                    composite.setAttribute('height', String(snapH));
                    composite.setAttribute('viewBox', `${originX} 0 ${cssW} ${cssH}`);
                    composite.setAttribute('preserveAspectRatio', 'none');
                    const svgStyle = document.createElementNS(svgNS, 'style');
                    svgStyle.textContent = '.vector-path{fill:none;stroke-linecap:round;stroke-linejoin:round;}';
                    composite.appendChild(svgStyle);
                    for (const svgEl of vectorSvgs) {
                        const group = document.createElementNS(svgNS, 'g');
                        for (const child of svgEl.childNodes) {
                            group.appendChild(child.cloneNode(true));
                        }
                        composite.appendChild(group);
                    }
                    const xml = new XMLSerializer().serializeToString(composite);
                    const img = await loadSvgMarkupImage(xml);
                    ctx.drawImage(img, 0, 0, snapW, snapH);
                } catch (_) {
                    for (const svgEl of vectorSvgs) {
                        try {
                            const clone = svgEl.cloneNode(true);
                            const svgStyle = document.createElementNS('http://www.w3.org/2000/svg', 'style');
                            svgStyle.textContent = '.vector-path{fill:none;stroke-linecap:round;stroke-linejoin:round;}';
                            clone.insertBefore(svgStyle, clone.firstChild);
                            clone.setAttribute('width', String(snapW));
                            clone.setAttribute('height', String(snapH));
                            clone.setAttribute('viewBox', `${originX} 0 ${cssW} ${cssH}`);
                            clone.setAttribute('preserveAspectRatio', 'none');
                            const xml = new XMLSerializer().serializeToString(clone);
                            const img = await loadImage('data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml));
                            ctx.drawImage(img, 0, 0, snapW, snapH);
                        } catch (__) {}
                    }
                }
            }

            // 2. 视野内的文本块（含 KaTeX 公式、TikZ 图）、高亮、标记与气泡锚点
            const sidecarMin = typeof SIDECAR_X_MIN === 'number' ? SIDECAR_X_MIN : 0.98;
            const wrapRect = wrapper?.getBoundingClientRect?.();
            const hasWrapRect = !!(wrapRect && wrapRect.width > 0);
            const domNodes = [...annoLayer.children].filter(el => {
                if (el.tagName?.toLowerCase() === 'svg' || el.classList.contains('text-placeholder')) return false;
                const left = parseFloat(el.style.left);
                if (!Number.isFinite(left)) return false;
                if (pdfOnly) return left < pageW * sidecarMin;
                if (drawPdf && drawSidecar) return true;
                let visualRight = left + (el.offsetWidth || 24);
                if (hasWrapRect) {
                    const er = el.getBoundingClientRect();
                    if (er.width > 0) visualRight = er.right - wrapRect.left;
                }
                return visualRight > pageW * sidecarMin;
            });

            if (domNodes.length > 0) {
                let drawnByForeignObject = false;
                try {
                    const hasKatex = domNodes.some(el => el.querySelector?.('.katex'));
                    const katexCss = hasKatex ? await getEmbeddedKatexCss() : '';
                    const bodyFont = getComputedStyle(document.body).fontFamily || 'ui-sans-serif,system-ui,sans-serif';
                    const host = document.createElement('div');
                    host.setAttribute('lang', document.documentElement.lang || 'zh-CN');
                    host.style.cssText = `position:relative;width:${cssW}px;height:${cssH}px;overflow:hidden;line-height:1.5;tab-size:4;-moz-tab-size:4;`;
                    host.style.fontFamily = bodyFont;

                    const styleEl = document.createElement('style');
                    // 与主页面 Tailwind Preflight + KaTeX + style.css 保持完全一致：
                    // 1) 保留 KaTeX 原生 .katex-display { margin: 1em 0 }（绝不改写为 0.35em，否则独立公式块会相对 PC 整体上移导致手写笔迹上下错位）；
                    // 2) 保留 .text-annotation .katex { font-size: 1.0em } 与 tab-size: 4，确保自动折行与行内缩进和 PC 端像素级一致。
                    styleEl.textContent = `
                        *,::before,::after{box-sizing:border-box;border-width:0;border-style:solid;border-color:#e5e7eb;}
                        blockquote,dd,dl,figure,h1,h2,h3,h4,h5,h6,hr,p,pre{margin:0;}
                        menu,ol,ul{list-style:none;margin:0;padding:0;}
                        b,strong{font-weight:bolder;}
                        sub,sup{font-size:75%;line-height:0;position:relative;vertical-align:baseline;}
                        sub{bottom:-.25em;}
                        sup{top:-.5em;}
                        img,svg{display:block;vertical-align:middle;}
                        img{max-width:100%;height:auto;}
                        ${katexCss}
                        .absolute,.highlight-rect,.underline-rect{position:absolute;}
                        .highlight-rect{opacity:0.35;border-radius:4px;}
                        .underline-rect{border-bottom-style:solid;box-sizing:border-box;}
                        .w-full{width:100%;}
                        .h-full{height:100%;}
                        .text-annotation{position:absolute;background-color:rgba(255,255,255,0.3);border:none;line-height:1.5;white-space:pre-wrap;word-wrap:break-word;box-sizing:border-box;border-radius:6px;box-shadow:0 1px 2px rgba(0,0,0,0.05);font-family:ui-sans-serif,system-ui,sans-serif;overflow:hidden;}
                        .text-annotation .katex{font-size:1.0em;}
                        .compact-prose p{margin-top:0.25em;margin-bottom:0.25em;}
                        ${window.AnnotationMarkdown?.EMBEDDED_CSS || ''}
                    `;
                    host.appendChild(styleEl);

                    for (const el of domNodes) {
                        const clone = el.cloneNode(true);
                        const origLeft = parseFloat(el.style.left) || 0;
                        clone.style.left = (origLeft - originX) + 'px';
                        if (el.isConnected && el.classList.contains('text-annotation')) {
                            const cs = getComputedStyle(el);
                            clone.style.fontFamily = cs.fontFamily;
                            clone.style.fontSize = cs.fontSize;
                            clone.style.fontWeight = cs.fontWeight;
                            clone.style.fontStyle = cs.fontStyle;
                            clone.style.lineHeight = cs.lineHeight;
                            clone.style.letterSpacing = cs.letterSpacing;
                            clone.style.wordSpacing = cs.wordSpacing;
                            clone.style.tabSize = cs.tabSize;
                            clone.style.textAlign = cs.textAlign;
                            clone.style.whiteSpace = cs.whiteSpace;
                            clone.style.wordWrap = cs.wordWrap;
                            clone.style.overflowWrap = cs.overflowWrap;
                            clone.style.wordBreak = cs.wordBreak;
                            clone.style.padding = cs.padding;
                            clone.style.borderRadius = cs.borderRadius;
                            clone.style.overflow = cs.overflow;
                            clone.style.boxSizing = cs.boxSizing;
                        }
                        // 移除非 data: 的外部图片链接以确保画布洁净不污染
                        clone.querySelectorAll?.('img').forEach(img => {
                            const src = img.getAttribute('src') || '';
                            if (src && !src.startsWith('data:')) img.remove();
                        });
                        host.appendChild(clone);
                    }

                    const svgMarkup = `<svg xmlns="http://www.w3.org/2000/svg" width="${snapW}" height="${snapH}" viewBox="0 0 ${cssW} ${cssH}" preserveAspectRatio="none"><foreignObject x="0" y="0" width="${cssW}" height="${cssH}">${new XMLSerializer().serializeToString(host)}</foreignObject></svg>`;
                    const img = await loadSvgMarkupImage(svgMarkup);
                    ctx.drawImage(img, 0, 0, snapW, snapH);
                    drawnByForeignObject = true;
                } catch (_) {}

                // 兜底：若极端字符导致 foreignObject 解析失败，直接用 Canvas 2D 绘制文本块
                if (!drawnByForeignObject) {
                    ctx.save();
                    ctx.scale(snapScale, snapScale);
                    for (const el of domNodes) {
                        if (!el.classList.contains('text-annotation')) continue;
                        const x = parseFloat(el.style.left) - originX;
                        const y = parseFloat(el.style.top) || 0;
                        const fs = parseFloat(el.style.fontSize) || (8 * scale);
                        ctx.fillStyle = el.style.color || '#111827';
                        ctx.font = `${fs}px ui-sans-serif, system-ui, "Microsoft YaHei", sans-serif`;
                        const lines = (el.innerText || el.textContent || '').split('\n');
                        lines.forEach((line, idx) => ctx.fillText(line, x + 6, y + fs * 1.2 + idx * fs * 1.5));
                    }
                    ctx.restore();
                }
            }
        }

        // 右下角轻量页码水印，便于手机缩放挪动时辨认当前所属页
        if (drawSidecar) {
            ctx.save();
            const fontPx = Math.max(12, Math.round(paperW * 0.015));
            ctx.font = `600 ${fontPx}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
            ctx.fillStyle = eyeMode ? 'rgba(120, 113, 108, 0.36)' : 'rgba(148, 163, 184, 0.45)';
            ctx.textAlign = 'right';
            ctx.textBaseline = 'bottom';
            const logical = (typeof state.pageOffset === 'number' && state.pageOffset > 0 && pageNum > state.pageOffset)
                ? `${pageNum - state.pageOffset} (P${pageNum})`
                : `P${pageNum}`;
            ctx.fillText(`草稿 · ${logical}`, snapW - Math.round(fontPx * 0.8), snapH - Math.round(fontPx * 0.65));
            ctx.restore();
        }

        const webpQuality = options?.quality || (isRemote ? 0.72 : 0.85);
        try {
            if (typeof canvas.toBlob === 'function') {
                let blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/webp', webpQuality));
                if (isRemote && blob && blob.type === 'image/webp' && blob.size > 240 * 1024) {
                    const smaller = await new Promise(resolve => canvas.toBlob(resolve, 'image/webp', 0.52));
                    if (smaller && smaller.type === 'image/webp' && smaller.size < blob.size) blob = smaller;
                }
                if (!blob || blob.type !== 'image/webp') {
                    blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
                }
                if (blob) {
                    canvas.width = canvas.height = 0;
                    if (asBlob) {
                        outBlob = { blob, width: snapW, height: snapH, ctype: blob.type || 'image/webp' };
                    } else {
                        out = await blobToDataUrl(blob);
                    }
                }
            }
            if (!asBlob && !out) {
                out = canvas.toDataURL('image/webp', webpQuality);
                if (!out.startsWith('data:image/webp')) out = canvas.toDataURL('image/png');
            }
        } catch (_) {
            if (!asBlob && canvas.width > 0 && canvas.height > 0) {
                try { out = canvas.toDataURL('image/png'); } catch (__) {}
            }
        }
        } finally {
            canvas.width = canvas.height = 0;
        }
        if (asBlob) return outBlob;
        if (out && !pdfOnly) {
            lastSnapshotLayout = { page: pageNum, pageW, cssH, scale, withPdf: includePdf };
        }
        return out;
    }

    // ---------- PC 端草稿纸笔迹渲染（纯显示层，绝不写入 state.annotations） ----------
    function drawPageInkNow(pageNum) {
        const wrapper = document.getElementById(`page-wrapper-${pageNum}`);
        const canvas = wrapper?.querySelector('.sidecar-ink-canvas');
        if (!canvas) return;
        if (!isSidecarShown()) {
            PhoneHandwriting.releaseCanvasCache?.(canvas);
            if (canvas.width > 0 || canvas.height > 0) {
                canvas.width = 0;
                canvas.height = 0;
            }
            return;
        }
        const board = pageDocs.get(pageNum);
        const liveStrokes = phone?.getLiveStrokes?.({ scene: 'sidecar', sidecarPage: pageNum }) || [];
        if (liveStrokes.length > 0) livePages.add(pageNum);
        else livePages.delete(pageNum);
        if (!board?.strokes?.length && !liveStrokes.length) {
            PhoneHandwriting.releaseCanvasCache?.(canvas);
            if (canvas.width > 0 || canvas.height > 0) {
                canvas.width = 0;
                canvas.height = 0;
            }
            return;
        }
        const effectiveBoard = board || { ...worldSizeForPage(pageNum), infinite: true, strokes: [] };
        let options = null;
        if (sidecarActive && pageNum === activePage) {
            if (regionSelectMode && dragHighlightIndices) {
                options = { highlightIndices: dragHighlightIndices };
            } else if (pendingLocalSelection && pendingLocalSelection.page === pageNum && phone?.state?.recognizing) {
                options = { highlightBounds: pendingLocalSelection.bounds };
            } else {
                const entry = pageResults.get(pageNum);
                if (entry && !entry.dismissed && entry.scope === 'selection' && entry.bounds) {
                    options = { highlightBounds: entry.bounds };
                }
            }
        }
        const preserveSize = Boolean(typeof state !== 'undefined' && state.isZooming && canvas.width > 0 && canvas.height > 0);
        PhoneHandwriting.drawMapped(canvas, effectiveBoard, { ...options, withPdf, liveStrokes, preserveSize });
    }

    function scheduleDrawPageInk(pageNum) {
        if (drawFrames.has(pageNum)) return;
        const id = requestAnimationFrame(() => {
            drawFrames.delete(pageNum);
            drawPageInkNow(pageNum);
        });
        drawFrames.set(pageNum, id);
    }

    // ---------- 浮动控制条与识别面板（单例挂载至当前激活页，保持 DOM 极简） ----------
    function statusToast(msg = '', kind = '') {
        const el = $('status');
        if (!el) return;
        el.textContent = msg;
        el.dataset.kind = kind;
        el.hidden = !msg;
    }

    function showPairingPopover(show) {
        const pop = $('pairing');
        const btn = $('pair');
        if (!pop || !btn) return;
        pop.hidden = !show;
        btn.setAttribute('aria-expanded', String(show));
        btn.classList.toggle('is-active', show);
    }

    function setCodeVisibleState(vis) {
        codeVisible = !!vis;
        const code = $('code');
        const btn = $('code-toggle');
        if (code) code.hidden = !codeVisible;
        if (btn) {
            btn.setAttribute('aria-expanded', String(codeVisible));
            btn.textContent = codeVisible ? '收起代码' : '改代码';
        }
    }

    function updateResultUI() {
        if (!dock) return;
        const entry = pageResults.get(activePage);
        const hasRes = !!entry?.latex?.trim();
        const toggleBtn = $('result-toggle');
        const resCard = $('result');
        const metaEl = $('result-meta');
        const stampBtn = $('stamp');
        const codeEl = $('code');
        const previewEl = $('preview');
        if (toggleBtn) toggleBtn.hidden = !hasRes;
        if (!hasRes) {
            if (resCard) resCard.hidden = true;
            if (metaEl) metaEl.hidden = true;
            if (codeEl) {
                codeEl.value = '';
                delete codeEl.dataset.pageKey;
            }
            if (previewEl) previewEl.replaceChildren();
            setCodeVisibleState(false);
            return;
        }
        if (codeEl && codeEl.dataset.pageKey !== `${activePage}:${entry.key}`) {
            codeEl.value = entry.latex;
            codeEl.dataset.pageKey = `${activePage}:${entry.key}`;
            if (previewEl) {
                previewEl.textContent = entry.latex;
                if (typeof renderLatex === 'function') renderLatex(previewEl);
            }
            setCodeVisibleState(false);
        }
        if (metaEl) {
            const isSel = entry.scope === 'selection';
            if (metaEl.hidden !== !isSel) metaEl.hidden = !isSel;
            if (isSel) {
                const countTxt = entry.strokeCount > 0 ? `（${entry.strokeCount} 笔）` : '';
                if (metaEl.dataset.metaKey !== countTxt) {
                    metaEl.dataset.metaKey = countTxt;
                    metaEl.innerHTML = `<i class="ph ph-selection"></i><span>框选识别${countTxt} · 置入仅替换所选笔迹</span>`;
                }
            }
        }
        if (stampBtn) {
            const doc = pageDocs.get(activePage);
            const bounds = entry.bounds || (doc ? PhoneHandwriting.getContentBounds(doc) : null);
            const dw = (entry.docSize?.[0] > 0 ? entry.docSize[0] : doc?.w) || 1000;
            const onPdf = isBoundsOnPdf(bounds, dw);
            const labelEl = stampBtn.querySelector('span');
            if (labelEl) labelEl.textContent = onPdf ? '置入 PDF' : '置入草稿';
            stampBtn.title = entry.scope === 'selection'
                ? (onPdf
                    ? '作为文本块置入框选对应的 PDF 位置，仅清除本次框选笔迹（其余笔迹保留）'
                    : '作为文本块置入框选对应位置，仅清除本次框选笔迹（其余笔迹保留）')
                : (onPdf
                    ? '作为文本块置入本页 PDF 对应位置'
                    : '作为文本块置入本页无界草稿纸对应位置');
        }
        const visible = !entry.dismissed;
        if (resCard) resCard.hidden = !visible;
        if (toggleBtn) {
            toggleBtn.classList.toggle('is-active', visible);
            toggleBtn.title = visible ? '收起 LaTeX 识别结果' : '查看本页 LaTeX 识别结果';
        }
    }

    function ensureRegionOverlay() {
        if (regionOverlay) return regionOverlay;
        const overlay = document.createElement('div');
        overlay.id = 'sidecar-region-overlay';
        overlay.className = 'sidecar-region-overlay';
        overlay.innerHTML = `<div class="sidecar-region-box" hidden><span class="sidecar-region-badge"></span></div>`;
        const box = overlay.querySelector('.sidecar-region-box');
        const badge = overlay.querySelector('.sidecar-region-badge');
        let drag = null;

        for (const evt of ['mousedown', 'mouseup', 'click', 'dblclick']) {
            overlay.addEventListener(evt, e => e.stopPropagation());
        }
        overlay.addEventListener('contextmenu', e => {
            e.preventDefault();
            e.stopPropagation();
            setRegionSelectMode(false, { syncServer: true });
        });

        const getRect = (clientX, clientY, bounds) => {
            const cx = Math.max(0, Math.min(bounds.width, clientX - bounds.left));
            const cy = Math.max(0, Math.min(bounds.height, clientY - bounds.top));
            const left = Math.min(drag.startX, cx);
            const top = Math.min(drag.startY, cy);
            const width = Math.abs(cx - drag.startX);
            const height = Math.abs(cy - drag.startY);
            return { left, top, right: left + width, bottom: top + height, width, height };
        };

        const toWorldRect = (cssRect, bounds, doc) => {
            const bw = doc?.w || 1000;
            const bh = doc?.h || 1414;
            const origin = withPdf ? bounds.width / 2 : 0;
            const sx = bw / Math.max(1, bounds.width - origin);
            const sy = bh / Math.max(1, bounds.height);
            return {
                left: (cssRect.left - origin) * sx,
                top: cssRect.top * sy,
                right: (cssRect.right - origin) * sx,
                bottom: cssRect.bottom * sy
            };
        };

        let dragMoveFrame = 0;
        let pendingMoveX = 0;
        let pendingMoveY = 0;

        const resetDrag = () => {
            if (dragMoveFrame) {
                cancelAnimationFrame(dragMoveFrame);
                dragMoveFrame = 0;
            }
            drag = null;
            box.hidden = true;
            dragHighlightIndices = null;
            if (activePage > 0) scheduleDrawPageInk(activePage);
        };

        overlay.addEventListener('pointerdown', e => {
            e.stopPropagation();
            if (e.button !== 0 || !regionSelectMode || !activePage) return;
            const bounds = overlay.getBoundingClientRect();
            if (!bounds.width || !bounds.height) return;
            e.preventDefault();
            drag = {
                pointerId: e.pointerId,
                bounds,
                startX: Math.max(0, Math.min(bounds.width, e.clientX - bounds.left)),
                startY: Math.max(0, Math.min(bounds.height, e.clientY - bounds.top))
            };
            box.hidden = true;
            if ($('status')?.dataset.kind === 'error') {
                statusToast('拖动框选要识别的笔迹，或在手机上自由圈选（Esc 取消）', 'select');
            }
            try { overlay.setPointerCapture(e.pointerId); } catch (_) {}
        });

        overlay.addEventListener('pointermove', e => {
            if (!drag || e.pointerId !== drag.pointerId) return;
            if (!(e.buttons & 1)) { resetDrag(); return; }
            e.preventDefault();
            e.stopPropagation();
            pendingMoveX = e.clientX;
            pendingMoveY = e.clientY;
            if (dragMoveFrame) return;
            dragMoveFrame = requestAnimationFrame(() => {
                dragMoveFrame = 0;
                if (!drag) return;
                const cssRect = getRect(pendingMoveX, pendingMoveY, drag.bounds);
                box.hidden = false;
                box.style.left = cssRect.left + 'px';
                box.style.top = cssRect.top + 'px';
                box.style.width = cssRect.width + 'px';
                box.style.height = cssRect.height + 'px';

                const doc = pageDocs.get(activePage);
                const worldRect = toWorldRect(cssRect, drag.bounds, doc);
                const matched = selectStrokesInWorldRect(doc, worldRect);
                dragHighlightIndices = new Set(matched.indices);
                badge.textContent = matched.indices.length > 0 ? `已选 ${matched.indices.length} 笔` : '无笔迹';
                badge.dataset.empty = String(matched.indices.length === 0);
                scheduleDrawPageInk(activePage);
            });
        });

        overlay.addEventListener('pointerup', e => {
            if (!drag || e.pointerId !== drag.pointerId) return;
            e.preventDefault();
            e.stopPropagation();
            const bounds = drag.bounds;
            const cssRect = getRect(e.clientX, e.clientY, bounds);
            try { overlay.releasePointerCapture(e.pointerId); } catch (_) {}
            resetDrag();
            if (cssRect.width < 6 && cssRect.height < 6) return;

            const doc = pageDocs.get(activePage);
            if (!doc?.strokes?.length) return;
            const worldRect = toWorldRect(cssRect, bounds, doc);
            const matched = selectStrokesInWorldRect(doc, worldRect);
            if (!matched.strokes.length) {
                statusToast('框选区域内没有手写笔迹，请重新框选', 'error');
                return;
            }

            const regionDoc = {
                w: doc.w || 1000,
                h: doc.h || 1414,
                infinite: true,
                strokes: matched.strokes
            };
            pendingLocalSelection = {
                page: activePage,
                strokes: matched.strokes,
                bounds: PhoneHandwriting.getContentBounds(regionDoc)
            };
            setRegionSelectMode(false, { syncServer: false });
            statusToast('正在识别框选笔迹…', 'info');
            scheduleDrawPageInk(activePage);
            ensurePhone().action('recognize', { regionDoc });
        });

        overlay.addEventListener('pointercancel', () => {
            if (!drag) return;
            resetDrag();
        });
        overlay.addEventListener('lostpointercapture', () => {
            if (!drag) return;
            resetDrag();
        });

        regionOverlay = overlay;
        return regionOverlay;
    }

    function syncRegionOverlayDOM() {
        const shouldShow = sidecarActive && activePage > 0 && regionSelectMode;
        if (!shouldShow) {
            if (regionOverlay) {
                const box = regionOverlay.querySelector('.sidecar-region-box');
                if (box) box.hidden = true;
                regionOverlay.remove();
            }
            return;
        }
        const activeLayer = document.querySelector(`.sidecar-hw-layer[data-page-num="${activePage}"]`);
        if (!activeLayer) return;
        const overlay = ensureRegionOverlay();
        const anchor = activeLayer.querySelector('.sidecar-hw-anchor');
        if (overlay.parentElement !== activeLayer) {
            if (anchor) activeLayer.insertBefore(overlay, anchor);
            else activeLayer.appendChild(overlay);
        }
    }

    function setRegionSelectMode(active, { syncServer = false } = {}) {
        const next = !!active && sidecarActive && activePage > 0 && hasStrokes(activePage) && !phone?.state?.recognizing;
        const prev = regionSelectMode;
        regionSelectMode = next;
        if (!next) {
            dragHighlightIndices = null;
        } else {
            showPairingPopover(false);
            const entry = pageResults.get(activePage);
            if (entry && !entry.dismissed) {
                entry.dismissed = true;
            }
        }
        syncRegionOverlayDOM();
        if (next) {
            statusToast('拖动框选要识别的笔迹，或在手机上自由圈选（Esc 取消）', 'select');
        } else if ($('status')?.dataset.kind === 'select') {
            statusToast('');
        }
        if (activePage > 0) scheduleDrawPageInk(activePage);
        updateTriggersAndDock();

        if (syncServer && (next !== prev || !next) && phone?.id) {
            selectModeSyncPending++;
            Promise.resolve(phone.action('sidecar_select_mode', { active: next, page: activePage }))
                .finally(() => {
                    selectModeSyncPending = Math.max(0, selectModeSyncPending - 1);
                });
        }
    }

    function updateTriggersAndDock() {
        document.querySelectorAll('.sidecar-hw-layer').forEach(layer => {
            const p = Number(layer.dataset.pageNum);
            const trigger = layer.querySelector('.sidecar-hw-trigger');
            const isCurrent = sidecarActive && p === activePage;
            const prevWithPdf = layer.classList.contains('with-pdf');
            layer.classList.toggle('with-pdf', withPdf);
            if (prevWithPdf !== withPdf && p > 0 && (pageDocs.has(p) || livePages.has(p))) {
                scheduleDrawPageInk(p);
            }
            layer.classList.toggle('is-active-page', isCurrent);
            layer.classList.toggle('is-region-selecting', isCurrent && regionSelectMode);
            if (!trigger) return;
            trigger.hidden = isCurrent;
            if (!isCurrent) {
                const label = trigger.querySelector('.sidecar-hw-trigger-label');
                const dot = trigger.querySelector('.sidecar-hw-dot');
                if (sidecarActive) {
                    if (label) label.textContent = '切到本页';
                    trigger.title = `将手机无界草稿纸切换到第 ${p} 页`;
                } else {
                    if (label) label.textContent = phoneOnline ? '手机手写' : '连接手写';
                    trigger.title = phoneOnline
                        ? `手机已连接，点击将第 ${p} 页无界草稿纸映射到手机`
                        : `扫码或连接手机，在第 ${p} 页无界草稿纸上实时手写`;
                }
                if (dot) dot.dataset.online = String(phoneOnline);
            }
        });

        syncRegionOverlayDOM();

        if (!dock) return;
        if (!sidecarActive || !activePage) {
            collapseDockNow();
            dock.remove();
            return;
        }
        const activeLayer = document.querySelector(`.sidecar-hw-layer[data-page-num="${activePage}"] .sidecar-hw-anchor`);
        if (activeLayer && dock.parentElement !== activeLayer) {
            activeLayer.appendChild(dock);
        }

        const pairBtn = $('pair');
        if (pairBtn) {
            const onlineStr = String(phoneOnline);
            if (pairBtn.dataset.online !== onlineStr) pairBtn.dataset.online = onlineStr;
            const txt = pairBtn.querySelector('.sidecar-hw-pair-text');
            const nextPairTxt = phoneOnline ? '已连' : '扫码';
            if (txt && txt.textContent !== nextPairTxt) txt.textContent = nextPairTxt;
            const nextPairTitle = phoneOnline ? '手机已连接（点击查看二维码或切换网络）' : '点击显示配对二维码';
            if (pairBtn.title !== nextPairTitle) pairBtn.title = nextPairTitle;
        }

        const pdfBtn = $('pdf');
        if (pdfBtn) {
            const pdfPressed = String(withPdf);
            if (pdfBtn.getAttribute('aria-pressed') !== pdfPressed) pdfBtn.setAttribute('aria-pressed', pdfPressed);
            const nextPdfTitle = withPdf ? '关闭 PDF 同步，仅显示草稿' : '在手机上并排显示 PDF 和草稿';
            if (pdfBtn.title !== nextPdfTitle) pdfBtn.title = nextPdfTitle;
        }

        const followBtn = $('follow');
        if (followBtn) {
            const followStr = String(autoFollow);
            if (followBtn.getAttribute('aria-pressed') !== followStr) followBtn.setAttribute('aria-pressed', followStr);
            followBtn.classList.toggle('is-pinned', !autoFollow);
            if (followBtn.dataset.iconState !== followStr) {
                followBtn.dataset.iconState = followStr;
                followBtn.innerHTML = `<i class="ph ${autoFollow ? 'ph-arrows-down-up' : 'ph-push-pin'}"></i>`;
            }
            const nextFollowTitle = autoFollow
                ? '跟随翻页已开启：滚动阅读器时手机自动跟到当前页草稿纸（点击锁定本页）'
                : `已锁定第 ${activePage} 页草稿纸：滚动查阅其他页时手机保持在本页（点击恢复跟随）`;
            if (followBtn.title !== nextFollowTitle) followBtn.title = nextFollowTitle;
        }

        const strokesExist = hasStrokes(activePage);
        const recognizing = !!phone?.state?.recognizing;
        const myRecognizing = recognizing && (!phone?.state?.recognizingTarget || phone.state.recognizingTarget === 'sidecar');
        const clearBtn = $('clear');
        if (clearBtn) {
            const nextClearDisabled = !strokesExist || recognizing;
            if (clearBtn.disabled !== nextClearDisabled) clearBtn.disabled = nextClearDisabled;
        }
        const recogBtn = $('recognize');
        if (recogBtn) {
            const nextRecogDisabled = myRecognizing ? false : (!strokesExist || recognizing);
            if (recogBtn.disabled !== nextRecogDisabled) recogBtn.disabled = nextRecogDisabled;
            const isSel = regionSelectMode && !recognizing;
            recogBtn.classList.toggle('is-selecting', isSel);
            const selStr = String(isSel);
            if (recogBtn.getAttribute('aria-pressed') !== selStr) recogBtn.setAttribute('aria-pressed', selStr);
            const modelName = window.ReaderModelLabels?.name('whiteboard', false) || '';
            const recogVisualState = myRecognizing ? 'spin' : (regionSelectMode ? 'select' : 'idle');
            if (recogBtn.dataset.recogState !== recogVisualState) {
                recogBtn.dataset.recogState = recogVisualState;
                if (recogVisualState === 'spin') {
                    recogBtn.setAttribute('aria-label', '取消识别');
                    recogBtn.innerHTML = `<i class="ph ph-spinner ph-spin"></i>`;
                } else if (recogVisualState === 'select') {
                    recogBtn.setAttribute('aria-label', '退出手动框选识别模式');
                    recogBtn.innerHTML = `<i class="ph ph-selection"></i>`;
                } else {
                    recogBtn.setAttribute('aria-label', '手写转 LaTeX（右键框选识别）');
                    recogBtn.innerHTML = `<i class="ph ph-sparkle"></i>`;
                }
            }
            const nextRecogTitle = myRecognizing
                ? '正在识别手写草稿（再点一次取消）'
                : (regionSelectMode
                    ? '手动框选识别中：拖动矩形框选范围，或在手机上自由圈选（点击或按 Esc 退出）'
                    : (modelName
                        ? `左键识别整页手写为 LaTeX 段落，右键进入手动框选识别（模型：${modelName}）`
                        : '左键识别整页手写为 LaTeX 段落，右键进入手动框选识别'));
            if (recogBtn.title !== nextRecogTitle) recogBtn.title = nextRecogTitle;
        }
        updateResultUI();
    }

    function ensurePhone() {
        if (phone) return phone;
        phone = PhoneHandwriting.connect({
            id: 'sidecar',
            purpose: 'whiteboard',
            engine: () => '',
            active: () => sidecarActive && isSidecarShown(),
            live: info => {
                if (info?.all) {
                    const targets = new Set(livePages);
                    if (activePage > 0) targets.add(activePage);
                    for (const p of targets) scheduleDrawPageInk(p);
                    return;
                }
                if (info?.scene === 'sidecar' && info.sidecarPage > 0) {
                    livePages.add(info.sidecarPage);
                    scheduleDrawPageInk(info.sidecarPage);
                }
            },
            error: message => {
                if (sidecarActive) statusToast(message, 'error');
            },
            change: (data, pairing) => {
                let sessionSwitched = false;
                if (phone?.id && phone.id !== syncedSessionId) {
                    syncedSessionId = phone.id;
                    syncedPages.clear();
                    sessionSwitched = true;
                } else if (!phone?.id && syncedSessionId) {
                    syncedSessionId = '';
                    syncedPages.clear();
                }
                if (sessionSwitched && sidecarActive && activePage > 0 && !window.ExtendedScreen?.isNonSidecarScene?.()) {
                    syncActivePageToPhone(true);
                }
                phoneOnline = !!data.online;
                if (phoneOnline) phoneConnectedOnce = true;

                // 1. 接收任意草稿页的增量笔迹（含快速翻页时的尾帧）
                if (data.sidecarDocs && typeof data.sidecarDocs === 'object') {
                    for (const [pStr, doc] of Object.entries(data.sidecarDocs)) {
                        const p = Number(pStr);
                        if (Number.isInteger(p) && p > 0 && doc) {
                            syncedPages.add(p);
                            if (pageDocs.get(p) !== doc) {
                                pageDocs.set(p, doc);
                                scheduleDrawPageInk(p);
                            }
                        }
                    }
                }
                // 2. 当前激活草稿页实时笔迹（兼容本地 WebSocket 直推与单页状态快照）
                if (data.scene === 'sidecar' && Number.isInteger(data.sidecarPage) && data.sidecarPage > 0 && data.doc) {
                    if (!data.pageId || data.pageId === `sidecar:${data.sidecarPage}`) {
                        syncedPages.add(data.sidecarPage);
                        if (pageDocs.get(data.sidecarPage) !== data.doc) {
                            pageDocs.set(data.sidecarPage, data.doc);
                            scheduleDrawPageInk(data.sidecarPage);
                        }
                    }
                }

                // 3. 响应手机端翻页按钮请求（‹ / ›）
                if (sidecarActive && Number.isInteger(data.sidecarPageReqSeq) &&
                    data.sidecarPageReqSeq !== handledReqSeq && data.sidecarPageRequest > 0) {
                    handledReqSeq = data.sidecarPageReqSeq;
                    if (currentDocLoaded() && data.sidecarPageRequest !== activePage) {
                        activatePage(data.sidecarPageRequest, { scrollIntoView: autoFollow });
                    }
                }

                ensureDock();
                if (dock.isConnected) PhoneHandwriting.renderPairing(phone, pairing, {
                    qr: $('qr'),
                    link: $('url'),
                    modes: $('modes'),
                    hint: $('hint'),
                    retry: $('retry'),
                    placeholder: $('qr-placeholder')
                });

                if (phoneOnline && !phoneWasOnline) {
                    phoneWasOnline = true;
                    if (sidecarActive) showPairingPopover(false);
                } else if (!phoneOnline) {
                    phoneWasOnline = false;
                }

                const myRecognizing = data.isMyRecognizing !== undefined
                    ? data.isMyRecognizing
                    : (!!data.recognizing && (!data.recognizingTarget || data.recognizingTarget === 'sidecar'));
                const myError = data.myError !== undefined
                    ? data.myError
                    : (data.error && (!data.errorTarget || data.errorTarget === 'sidecar') ? data.error : '');

                // 3b. 同步手动框选识别模式（来自手机端开启/取消，或识别开始时自动关闭）
                if (data.recognizing) {
                    if (regionSelectMode) {
                        regionSelectMode = false;
                        dragHighlightIndices = null;
                        syncRegionOverlayDOM();
                    }
                } else if (selectModeSyncPending === 0 && typeof data.sidecarSelectMode === 'boolean') {
                    const serverSelect = data.sidecarSelectMode && sidecarActive && data.scene === 'sidecar' &&
                        data.sidecarPage === activePage && hasStrokes(activePage);
                    if (serverSelect !== regionSelectMode) {
                        regionSelectMode = serverSelect;
                        if (!regionSelectMode) dragHighlightIndices = null;
                        syncRegionOverlayDOM();
                        if (activePage > 0) scheduleDrawPageInk(activePage);
                    }
                } else if (regionSelectMode && (!sidecarActive || !hasStrokes(activePage))) {
                    regionSelectMode = false;
                    dragHighlightIndices = null;
                    syncRegionOverlayDOM();
                }

                if (myRecognizing) {
                    statusToast(pendingLocalSelection?.page === activePage ? '正在识别框选笔迹…（再点识别按钮取消）' : '正在识别手写草稿…（再点识别按钮取消）', 'info');
                } else if (myError && sidecarActive) {
                    if (pendingLocalSelection) {
                        pendingLocalSelection = null;
                        if (activePage > 0) scheduleDrawPageInk(activePage);
                    }
                    statusToast(myError, 'error');
                } else if (regionSelectMode && sidecarActive) {
                    if ($('status')?.dataset.kind !== 'error') {
                        statusToast('拖动框选要识别的笔迹，或在手机上自由圈选（Esc 取消）', 'select');
                    }
                } else if ($('status')?.dataset.kind === 'info' || $('status')?.dataset.kind === 'select' || ($('status')?.dataset.kind === 'error' && !myError)) {
                    statusToast('');
                }

                // 4. 接收本场景（sidecar）识别完成的 LaTeX 段落
                const myResult = data.myResult !== undefined
                    ? data.myResult
                    : (data.result?.latex && data.result.target === 'sidecar' ? data.result : null);
                if (myResult) {
                    let targetPage = activePage;
                    if (typeof myResult.pageId === 'string' && myResult.pageId.startsWith('sidecar:')) {
                        const parsed = Number(myResult.pageId.split(':')[1]);
                        if (Number.isInteger(parsed) && parsed > 0) targetPage = parsed;
                    }
                    if (targetPage > 0) {
                        const key = JSON.stringify(myResult);
                        const prev = pageResults.get(targetPage);
                        if ((!prev || prev.key !== key) && !consumedResultKeys.has(key)) {
                            const localMatched = pendingLocalSelection && pendingLocalSelection.page === targetPage
                                ? pendingLocalSelection
                                : null;
                            pageResults.set(targetPage, {
                                key,
                                latex: myResult.latex,
                                dismissed: false,
                                scope: myResult.scope === 'selection' ? 'selection' : 'full',
                                recogId: myResult.recogId || '',
                                bounds: myResult.bounds || localMatched?.bounds || null,
                                docSize: Array.isArray(myResult.docSize) ? myResult.docSize : null,
                                strokeCount: Number(myResult.strokeCount) || localMatched?.strokes?.length || 0,
                                recognizedStrokes: localMatched?.strokes || null
                            });
                            if (localMatched) pendingLocalSelection = null;
                            statusToast('');
                            scheduleDrawPageInk(targetPage);
                        }
                    }
                }

                updateTriggersAndDock();
            }
        });
        return phone;
    }

    function ensureDock() {
        if (dock) return dock;
        dock = document.createElement('div');
        dock.id = 'sidecar-hw-dock';
        dock.className = 'sidecar-hw-dock';
        dock.innerHTML = `
            <div class="sidecar-hw-bar">
                <button type="button" id="sidecar-hw-pair" class="sidecar-hw-btn sidecar-hw-pair-btn" data-online="false" aria-expanded="false" title="手机连接状态 / 二维码">
                    <i class="ph ph-device-mobile" aria-hidden="true"></i>
                    <span class="sidecar-hw-dot" data-online="false"></span>
                    <span class="sidecar-hw-pair-text">扫码</span>
                    <i class="ph ph-qr-code"></i>
                </button>
                <div class="sidecar-hw-actions">
                    <button type="button" id="sidecar-hw-pdf" class="sidecar-hw-btn" aria-label="同步 PDF 正文" aria-pressed="false">PDF</button>
                    <button type="button" id="sidecar-hw-follow" class="sidecar-hw-btn sidecar-hw-icon-btn" aria-pressed="true" title="滚动时自动切换草稿纸页码">
                        <i class="ph ph-arrows-down-up"></i>
                    </button>
                    <button type="button" id="sidecar-hw-clear" class="sidecar-hw-btn sidecar-hw-icon-btn" title="清空本页临时手写笔迹" disabled>
                        <i class="ph ph-trash"></i>
                    </button>
                    <button type="button" id="sidecar-hw-result-toggle" class="sidecar-hw-btn sidecar-hw-icon-btn" hidden title="查看/收起识别结果">
                        <i class="ph ph-file-text"></i>
                    </button>
                    <button type="button" id="sidecar-hw-recognize" class="sidecar-hw-btn sidecar-hw-icon-btn sidecar-hw-primary-btn" aria-label="手写转 LaTeX（右键框选识别）" aria-pressed="false" title="左键识别整页手写为 LaTeX 段落，右键进入手动框选识别" disabled>
                        <i class="ph ph-sparkle"></i>
                    </button>
                    <button type="button" id="sidecar-hw-exit" class="sidecar-hw-btn sidecar-hw-icon-btn sidecar-hw-exit-btn" title="退出草稿纸映射（保留已写笔迹与手机连接）">
                        <i class="ph ph-x"></i>
                    </button>
                </div>
            </div>
            <div class="sidecar-hw-side-stack">
                <div id="sidecar-hw-status" class="sidecar-hw-status" hidden role="status"></div>
                <div id="sidecar-hw-pairing" class="sidecar-hw-popover sidecar-hw-pairing" hidden>
                    <div class="sidecar-hw-qr-box">
                        <img id="sidecar-hw-qr" alt="无界草稿本手机配对二维码" hidden>
                        <div id="sidecar-hw-qr-placeholder" class="sidecar-hw-qr-loading"><i class="ph ph-spinner ph-spin"></i><span>生成配对码…</span></div>
                    </div>
                    <div id="sidecar-hw-modes" class="phone-connection-modes" role="group" aria-label="手机连接方式">
                        <button type="button" data-connection="lan" aria-pressed="true">同一 Wi-Fi</button>
                        <button type="button" data-connection="internet" aria-pressed="false">互联网</button>
                    </div>
                    <div id="sidecar-hw-hint" class="phone-connection-hint" role="status">手机与电脑连接同一 Wi-Fi 后扫码</div>
                    <button type="button" id="sidecar-hw-retry" class="sidecar-hw-sub-btn" hidden>重试连接</button>
                    <div class="sidecar-hw-pair-links">
                        <a id="sidecar-hw-url" target="_blank" rel="noopener noreferrer">直接打开手写页</a>
                        <button type="button" id="sidecar-hw-reconnect" class="sidecar-hw-sub-btn"><i class="ph ph-arrows-clockwise"></i><span>重新配对</span></button>
                    </div>
                </div>
                <div id="sidecar-hw-result" class="sidecar-hw-popover sidecar-hw-result" hidden>
                    <div id="sidecar-hw-result-meta" class="sidecar-hw-result-meta" hidden></div>
                    <div id="sidecar-hw-preview" class="sidecar-hw-preview compact-prose"></div>
                    <textarea id="sidecar-hw-code" class="sidecar-hw-code" rows="3" spellcheck="false" hidden aria-label="识别出的 LaTeX 段落代码"></textarea>
                    <div class="sidecar-hw-result-actions">
                        <button type="button" id="sidecar-hw-code-toggle" class="sidecar-hw-sub-btn" aria-expanded="false">改代码</button>
                        <button type="button" id="sidecar-hw-copy" class="sidecar-hw-sub-btn"><i class="ph ph-copy"></i><span>复制</span></button>
                        <button type="button" id="sidecar-hw-stamp" class="sidecar-hw-btn sidecar-hw-primary-btn" title="作为文本块置入本页无界草稿纸对应位置"><i class="ph ph-check"></i><span>置入草稿</span></button>
                        <button type="button" id="sidecar-hw-result-close" class="sidecar-hw-sub-btn" title="收起面板">收起</button>
                    </div>
                </div>
            </div>
        `;

        // 阻止操作穿透到 PDF 页面批注/抓手/弹窗外点击关闭逻辑
        for (const evt of ['mousedown', 'mouseup', 'click', 'dblclick', 'pointerdown', 'contextmenu']) {
            dock.addEventListener(evt, e => e.stopPropagation());
        }
        dock.addEventListener('keydown', e => {
            if (window.isReaderEditableElement?.(e.target)) {
                e.stopPropagation();
                return;
            }
            const isSpaceKey = e.code === 'Space' || e.key === ' ' || e.key === 'Spacebar';
            if (e.target.closest?.('button, a') && (isSpaceKey || e.key === 'Enter')) {
                e.stopPropagation();
                return;
            }
            if (e.key === 'Escape') {
                if (regionSelectMode) { setRegionSelectMode(false, { syncServer: true }); e.preventDefault(); e.stopPropagation(); return; }
                if (!$('pairing').hidden) { showPairingPopover(false); e.preventDefault(); e.stopPropagation(); return; }
                if (!$('result').hidden) { dismissResult(); e.preventDefault(); e.stopPropagation(); }
            }
        });

        const q = selector => dock.querySelector(selector);
        // 展开判定不变（仅正常悬停在胶囊上触发），展开后外扩缓冲环避免移向竖向按钮时误收起
        q('#sidecar-hw-pair').addEventListener('mouseenter', expandDock);
        q('.sidecar-hw-actions').addEventListener('mouseenter', expandDock);
        q('#sidecar-hw-pair').onclick = () => showPairingPopover(q('#sidecar-hw-pairing').hidden);
        q('#sidecar-hw-pdf').onclick = () => {
            if ($('status')?.dataset.kind === 'warning') statusToast('');
            withPdf = !withPdf;
            updateTriggersAndDock();
            syncActivePageToPhone(true);
        };
        q('#sidecar-hw-follow').onclick = () => {
            autoFollow = !autoFollow;
            updateTriggersAndDock();
        };
        q('#sidecar-hw-clear').onclick = () => clearPageStrokes(activePage);
        const recogBtn = q('#sidecar-hw-recognize');
        recogBtn.onclick = () => {
            const myRecognizing = !!phone?.state?.recognizing && (!phone?.state?.recognizingTarget || phone.state.recognizingTarget === 'sidecar');
            if (myRecognizing) {
                pendingLocalSelection = null;
                if (activePage > 0) scheduleDrawPageInk(activePage);
                statusToast('已取消识别', 'warning');
                setTimeout(() => { if ($('status')?.textContent === '已取消识别') statusToast(''); }, 1800);
                ensurePhone().action('cancel_recognize');
                return;
            }
            if (regionSelectMode) {
                setRegionSelectMode(false, { syncServer: true });
                return;
            }
            if (!activePage || !hasStrokes(activePage)) return;
            pendingLocalSelection = null;
            statusToast('');
            ensurePhone().action('recognize');
        };
        recogBtn.addEventListener('contextmenu', e => {
            e.preventDefault();
            e.stopPropagation();
            if (!activePage || !hasStrokes(activePage) || phone?.state?.recognizing) return;
            setRegionSelectMode(!regionSelectMode, { syncServer: true });
        });
        q('#sidecar-hw-exit').onclick = () => deactivate();
        q('#sidecar-hw-modes').querySelectorAll('[data-connection]').forEach(btn => {
            btn.onclick = async () => {
                const prevConn = phone?.connection;
                await ensurePhone().setConnection(btn.dataset.connection);
                if (sidecarActive && activePage > 0 && phone?.connection !== prevConn) {
                    syncActivePageToPhone(false);
                }
            };
        });
        q('#sidecar-hw-retry').onclick = () => ensurePhone().setConnection('internet', true);
        q('#sidecar-hw-url').onclick = e => { if (!q('#sidecar-hw-url').getAttribute('href')) e.preventDefault(); };
        q('#sidecar-hw-reconnect').onclick = async () => {
            phoneOnline = false;
            phoneWasOnline = false;
            showPairingPopover(true);
            q('#sidecar-hw-qr').hidden = true;
            q('#sidecar-hw-qr-placeholder').hidden = false;
            q('#sidecar-hw-url').removeAttribute('href');
            await ensurePhone().start(true);
            if (sidecarActive && activePage > 0) syncActivePageToPhone(true, { forceScene: true });
        };

        q('#sidecar-hw-result-toggle').onclick = () => {
            const entry = pageResults.get(activePage);
            if (!entry) return;
            entry.dismissed = !entry.dismissed;
            updateResultUI();
            if (activePage > 0) scheduleDrawPageInk(activePage);
        };
        const dismissResult = () => {
            const entry = pageResults.get(activePage);
            if (entry) entry.dismissed = true;
            updateResultUI();
            if (activePage > 0) scheduleDrawPageInk(activePage);
        };
        q('#sidecar-hw-result-close').onclick = dismissResult;
        q('#sidecar-hw-code-toggle').onclick = () => setCodeVisibleState(!codeVisible);
        q('#sidecar-hw-code').addEventListener('input', () => {
            const val = q('#sidecar-hw-code').value;
            const entry = pageResults.get(activePage);
            if (entry) entry.latex = val;
            const prev = q('#sidecar-hw-preview');
            prev.textContent = val;
            if (typeof renderLatex === 'function') renderLatex(prev);
        });

        let copyTimer = 0;
        q('#sidecar-hw-copy').onclick = async () => {
            const code = q('#sidecar-hw-code').value.trim();
            if (!code) return;
            try {
                const ok = await window.copyPlainText?.(code, dock);
                if (!ok) throw new Error();
                const btn = q('#sidecar-hw-copy');
                clearTimeout(copyTimer);
                btn.innerHTML = `<i class="ph ph-check"></i><span>已复制</span>`;
                copyTimer = setTimeout(() => { btn.innerHTML = `<i class="ph ph-copy"></i><span>复制</span>`; }, 1500);
            } catch (_) {
                statusToast('复制失败，请展开代码手动复制', 'error');
            }
        };

        q('#sidecar-hw-stamp').onclick = () => stampToSidecarPage(activePage);
        return dock;
    }

    function consumeRecognizedStrokes(pageNum, entry) {
        if (!pageNum) return;
        const cur = pageDocs.get(pageNum);
        const scope = entry?.scope === 'selection' ? 'selection' : 'full';
        const recogId = entry?.recogId || '';
        const localStrokes = Array.isArray(entry?.recognizedStrokes) && entry.recognizedStrokes.length
            ? entry.recognizedStrokes
            : null;

        if (cur && Array.isArray(cur.strokes)) {
            if (localStrokes) {
                pageDocs.set(pageNum, { ...cur, strokes: removeMatchingStrokes(cur.strokes, localStrokes) });
                drawPageInkNow(pageNum);
            } else if (scope === 'full' && (!entry?.strokeCount || cur.strokes.length <= entry.strokeCount)) {
                pageDocs.set(pageNum, { ...cur, strokes: [] });
                drawPageInkNow(pageNum);
            } else {
                drawPageInkNow(pageNum);
            }
        }

        if (phone?.id) {
            if (recogId || scope === 'selection' || localStrokes) {
                const payload = { page: pageNum, recogId, scope };
                if (localStrokes) payload.strokes = localStrokes;
                phone.action('sidecar_consume_recognized', payload);
            } else {
                phone.action('sidecar_clear', { page: pageNum });
            }
        }
    }

    function isBoundsOnPdf(bounds, dw) {
        if (!bounds || !(dw > 0) || !Number.isFinite(bounds.left)) return false;
        const rawLeft = 1 + bounds.left / dw;
        const rawCenter = Number.isFinite(bounds.right)
            ? 1 + ((bounds.left + bounds.right) / 2) / dw
            : rawLeft;
        return rawLeft < 1 && rawCenter < 1;
    }

    function computeStampPosition(bounds, dw, dh) {
        let relX = 1.06, relY = 0.10;
        if (bounds && dw > 0 && dh > 0) {
            if (isBoundsOnPdf(bounds, dw)) {
                relX = Math.max(0.03, Math.min(0.82, 1 + bounds.left / dw));
            } else {
                relX = 1 + Math.max(0.03, Math.min(0.82, bounds.left / dw));
            }
            relY = Math.max(0.03, Math.min(0.88, bounds.top / dh));
        }
        return { x: relX, y: relY };
    }

    function stampToSidecarPage(pageNum) {
        if (!currentDocLoaded() || !pageNum) return;
        const entry = pageResults.get(pageNum);
        const code = ($('code')?.value || entry?.latex || '').trim();
        if (!code) return;

        const doc = pageDocs.get(pageNum);
        const bounds = entry?.bounds || (doc ? PhoneHandwriting.getContentBounds(doc) : null);
        const dw = (entry?.docSize?.[0] > 0 ? entry.docSize[0] : doc?.w) || 1000;
        const dh = (entry?.docSize?.[1] > 0 ? entry.docSize[1] : doc?.h) || 1414;
        const { x: relX, y: relY } = computeStampPosition(bounds, dw, dh);

        window.stampTextAnnotation?.(pageNum, {
            text: code,
            x: relX,
            y: relY,
            notifySidecar: false
        });

        if (entry?.key) {
            consumedResultKeys.add(entry.key);
            if (consumedResultKeys.size > 32) {
                consumedResultKeys.delete(consumedResultKeys.values().next().value);
            }
        }
        pageResults.delete(pageNum);
        if (pendingLocalSelection?.page === pageNum) pendingLocalSelection = null;
        consumeRecognizedStrokes(pageNum, entry);
        updateTriggersAndDock();
        notifyAnnotationsChanged(pageNum);
    }

    function clearPageStrokes(pageNum) {
        if (!pageNum) return;
        if (pageNum === activePage && regionSelectMode) {
            regionSelectMode = false;
            dragHighlightIndices = null;
            syncRegionOverlayDOM();
        }
        if (pendingLocalSelection?.page === pageNum) pendingLocalSelection = null;
        const cur = pageDocs.get(pageNum);
        if (cur) {
            pageDocs.set(pageNum, { ...cur, strokes: [] });
        }
        phone?.clearLocalLiveStrokes?.({ scene: 'sidecar', sidecarPage: pageNum });
        drawPageInkNow(pageNum);
        if (phone?.id) {
            phone.action('sidecar_clear', { page: pageNum });
        }
        updateTriggersAndDock();
    }

    async function syncActivePageToPhone(includeInitialDoc = false, { forceScene = false, targetClient = '', targetScope = '' } = {}) {
        if (!sidecarActive || !activePage || !currentDocLoaded()) return;
        const isMulti = Boolean(window.ExtendedScreen?.isMultiDevice?.());
        const effScope = targetScope || (!forceScene && !targetClient && isMulti ? 'sidecar_only' : '');
        if (effScope === 'sidecar_only' && !phone?.state?.anyOnSidecar) return;
        if (!forceScene && !targetClient && effScope !== 'sidecar_only' && window.ExtendedScreen?.isNonSidecarScene?.()) return;
        const p = ensurePhone();
        const myGen = ++syncGeneration;
        const targetPage = activePage;
        await p.start();
        if (myGen !== syncGeneration || !sidecarActive || activePage !== targetPage || !p.id) return;
        if (effScope === 'sidecar_only' && !phone?.state?.anyOnSidecar) return;
        if (!forceScene && !targetClient && effScope !== 'sidecar_only' && window.ExtendedScreen?.isNonSidecarScene?.()) return;

        const { w, h } = worldSizeForPage(targetPage);
        const existing = pageDocs.get(targetPage);
        if (existing) { existing.w = w; existing.h = h; }
        // 若主阅读器正在为目标页渲染高清 PDF 位图，先短暂让路等其落盘后再复用位图，避免并行二次渲染抢占主线程。
        if (withPdf && typeof pageRenderJobs !== 'undefined') {
            const activeJob = pageRenderJobs.get(targetPage);
            if (activeJob?.promise) {
                await Promise.race([activeJob.promise.catch(() => {}), new Promise(r => setTimeout(r, 320))]);
                if (myGen !== syncGeneration || !sidecarActive || activePage !== targetPage || !p.id) return;
            }
        }
        let bgImage;
        try {
            bgImage = await captureSidecarSnapshot(targetPage);
        } catch (error) {
            if (myGen !== syncGeneration) return;
            console.warn('手写同步背景生成失败', error);
        }
        if (myGen !== syncGeneration || !sidecarActive || activePage !== targetPage || !p.id) return;
        if (effScope === 'sidecar_only' && !phone?.state?.anyOnSidecar) return;
        if (!forceScene && !targetClient && effScope !== 'sidecar_only' && window.ExtendedScreen?.isNonSidecarScene?.()) return;
        if (!bgImage && withPdf) {
            withPdf = false;
            updateTriggersAndDock();
            statusToast('PDF 画面加载失败，已切回仅同步草稿', 'warning');
            return syncActivePageToPhone(includeInitialDoc, { forceScene, targetClient, targetScope: effScope });
        }

        if (p.id !== syncedSessionId) {
            syncedSessionId = p.id;
            syncedPages.clear();
        }
        const payload = {
            active: true,
            page: targetPage,
            totalPages: state.pdfDoc.numPages,
            width: w,
            height: h,
            withPdf,
            bgImage
        };
        if (targetClient) payload.targetClient = targetClient;
        if (effScope) payload.targetScope = effScope;
        if (includeInitialDoc && existing?.strokes?.length && !syncedPages.has(targetPage)) {
            payload.doc = existing;
        }
        const res = await p.action('sidecar_sync', payload);
        if (res && p.id === syncedSessionId) {
            syncedPages.add(targetPage);
        }
    }

    async function activatePage(pageNum, options = {}) {
        if (!currentDocLoaded()) return;
        const multiSidecar = Boolean(window.ExtendedScreen?.isMultiDevice?.() && phone?.state?.anyOnSidecar);
        if (options.fromScroll && !multiSidecar && (window.ExtendedScreen?.isNonSidecarScene?.() || (phone?.state?.scene && phone.state.scene !== 'sidecar'))) {
            return;
        }
        pageNum = Math.max(1, Math.min(state.pdfDoc.numPages, Number(pageNum) || 1));
        if (!options.fromScroll) {
            window.ExtendedScreen?.onSidecarExplicitActivate?.(!options.fromExtended);
        }
        if (!isSidecarShown() && typeof toggleSidecar === 'function') {
            toggleSidecar(true, true);
        }
        if (options.scrollIntoView && typeof scrollPdfPageIntoView === 'function') {
            scrollPdfPageIntoView(pageNum, 'start');
        } else if (typeof ensurePdfPage === 'function') {
            ensurePdfPage(pageNum);
        }

        const wasActive = sidecarActive;
        const prevPage = activePage;
        if (prevPage !== pageNum || !wasActive) {
            regionSelectMode = false;
            dragHighlightIndices = null;
            pendingLocalSelection = null;
            syncRegionOverlayDOM();
            if (prevPage > 0) scheduleDrawPageInk(prevPage);
        }
        sidecarActive = true;
        pausedByFold = false;
        activePage = pageNum;

        ensurePhone();
        ensureDock();
        statusToast('');
        updateTriggersAndDock();

        if (!phoneOnline && !wasActive) {
            showPairingPopover(true);
        } else if (phoneOnline) {
            showPairingPopover(false);
        }

        await syncActivePageToPhone(!wasActive || prevPage !== pageNum, {
            forceScene: !options.fromScroll,
            targetClient: options.targetClient || '',
            targetScope: options.targetScope || ''
        });
        updateTriggersAndDock();
    }

    // 供移动副屏切换至导图 / PDF / 白板 / 公式时静默让出草稿本同步权：保留全部已写笔迹，不向服务端发多余的退回指令避免闪屏
    function suspendForOtherScene() {
        clearTimeout(bgRefreshTimer);
        bgRefreshTimer = 0;
        clearTimeout(scrollFollowTimer);
        scrollFollowTimer = 0;
        syncGeneration++;
        const prevPage = activePage;
        sidecarActive = false;
        pausedByFold = false;
        activePage = 0;
        regionSelectMode = false;
        dragHighlightIndices = null;
        pendingLocalSelection = null;
        syncRegionOverlayDOM();
        if (prevPage > 0) scheduleDrawPageInk(prevPage);
        if (dock) {
            collapseDockNow();
            window.blurReaderFocusWithin?.(dock);
            showPairingPopover(false);
            statusToast('');
            dock.remove();
        }
        updateTriggersAndDock();
    }

    function deactivate(keepPausedFlag = false) {
        clearTimeout(bgRefreshTimer);
        clearTimeout(scrollFollowTimer);
        syncGeneration++;
        const wasActive = sidecarActive;
        const prevPage = activePage;
        sidecarActive = false;
        if (!keepPausedFlag) pausedByFold = false;
        activePage = 0;
        regionSelectMode = false;
        dragHighlightIndices = null;
        pendingLocalSelection = null;
        syncRegionOverlayDOM();
        if (prevPage > 0) scheduleDrawPageInk(prevPage);
        if (dock) {
            collapseDockNow();
            window.blurReaderFocusWithin?.(dock);
            showPairingPopover(false);
            statusToast('');
            dock.remove();
        }
        updateTriggersAndDock();
        if (wasActive && phone?.id) {
            phone.action('sidecar_sync', { active: false });
            phone.schedule();
        }
    }

    // ---------- 页面挂载与生命周期钩子 ----------
    function mountPage(pageNum, wrapper) {
        if (!wrapper) return;
        let layer = wrapper.querySelector('.sidecar-hw-layer');
        if (!layer) {
            layer = document.createElement('div');
            layer.className = 'sidecar-hw-layer';
            layer.dataset.pageNum = String(pageNum);
            layer.innerHTML = `
                <canvas class="sidecar-ink-canvas" aria-hidden="true"></canvas>
                <div class="sidecar-hw-anchor">
                    <button type="button" class="sidecar-hw-trigger" title="连接手机手写">
                        <span class="sidecar-hw-dot" data-online="false"></span>
                        <i class="ph ph-device-mobile"></i>
                        <span class="sidecar-hw-trigger-label">连接手写</span>
                    </button>
                </div>
            `;
            const trigger = layer.querySelector('.sidecar-hw-trigger');
            for (const evt of ['mousedown', 'mouseup', 'pointerdown', 'dblclick', 'contextmenu']) {
                trigger.addEventListener(evt, e => e.stopPropagation());
            }
            trigger.addEventListener('click', e => {
                e.preventDefault();
                e.stopPropagation();
                activatePage(Number(layer.dataset.pageNum), { fromClick: true });
            });
            wrapper.appendChild(layer);
            const canvas = layer.querySelector('.sidecar-ink-canvas');
            if (canvas && inkResizeObserver) inkResizeObserver.observe(canvas);
        } else {
            layer.dataset.pageNum = String(pageNum);
        }
        if (sidecarActive) {
            updateTriggersAndDock();
        } else {
            layer.classList.toggle('with-pdf', withPdf);
            const trigger = layer.querySelector('.sidecar-hw-trigger');
            if (trigger) {
                trigger.hidden = false;
                const label = trigger.querySelector('.sidecar-hw-trigger-label');
                const dot = trigger.querySelector('.sidecar-hw-dot');
                if (label) label.textContent = phoneOnline ? '手机手写' : '连接手写';
                trigger.title = phoneOnline
                    ? `手机已连接，点击将第 ${pageNum} 页无界草稿纸映射到手机`
                    : `扫码或连接手机，在第 ${pageNum} 页无界草稿纸上实时手写`;
                if (dot) dot.dataset.online = String(phoneOnline);
            }
        }
        if (pageDocs.has(pageNum) || livePages.has(pageNum)) {
            scheduleDrawPageInk(pageNum);
        }
    }

    function onPageLayout(pageNum, wrapper) {
        // 缩放手势期间直接由 GPU 合成器拉伸现有笔迹位图，避免逐帧销毁/重建大画布与重绘全页笔迹。
        if (typeof state !== 'undefined' && state.isZooming) return;
        if (pageDocs.has(pageNum) || livePages.has(pageNum)) {
            scheduleDrawPageInk(pageNum);
        }
        if (sidecarActive && pageNum === activePage && lastSnapshotLayout?.page === pageNum) {
            const pageW = parseFloat(wrapper?.style.width) || 0;
            const cssH = parseFloat(wrapper?.style.height) || 0;
            if (pageW > 0 && cssH > 0 && (Math.abs(pageW - lastSnapshotLayout.pageW) > 1 || Math.abs(cssH - lastSnapshotLayout.cssH) > 1)) {
                notifyAnnotationsChanged(pageNum);
            }
        }
    }

    function redrawAllVisible() {
        if (!isSidecarShown()) return;
        const targets = new Set();
        if (typeof pageWrappers !== 'undefined') {
            for (const p of pageWrappers.keys()) {
                if (pageDocs.has(p) || livePages.has(p)) targets.add(p);
            }
        } else {
            for (const p of pageDocs.keys()) targets.add(p);
            for (const p of livePages) targets.add(p);
        }
        for (const p of targets) scheduleDrawPageInk(p);
    }

    function onZoomSettled() {
        redrawAllVisible();
        if (!sidecarActive || !activePage || !currentDocLoaded()) return;
        const wrapper = document.getElementById(`page-wrapper-${activePage}`);
        const pageW = parseFloat(wrapper?.style.width) || 0;
        const cssH = parseFloat(wrapper?.style.height) || 0;
        const layoutChanged = !lastSnapshotLayout || lastSnapshotLayout.page !== activePage
            || Math.abs(pageW - lastSnapshotLayout.pageW) > 1
            || Math.abs(cssH - lastSnapshotLayout.cssH) > 1;
        if (layoutChanged || lastSnapshotLayout.withPdf !== withPdf) {
            notifyAnnotationsChanged(activePage);
        }
    }

    function releasePageInkCanvas(wrapper) {
        const canvas = wrapper?.querySelector?.('.sidecar-ink-canvas');
        if (!canvas) return;
        PhoneHandwriting.releaseCanvasCache?.(canvas);
        if (canvas.width !== 0) canvas.width = 0;
        if (canvas.height !== 0) canvas.height = 0;
    }

    function unmountWrapper(wrapper) {
        const canvas = wrapper?.querySelector?.('.sidecar-ink-canvas');
        if (canvas) {
            inkResizeObserver?.unobserve(canvas);
            PhoneHandwriting.releaseCanvasCache?.(canvas);
            canvas.width = 0;
            canvas.height = 0;
        }
        if (dock && wrapper?.contains(dock)) {
            collapseDockNow();
            dock.remove();
        }
        if (regionOverlay && wrapper?.contains(regionOverlay)) {
            regionOverlay.remove();
        }
    }

    function cancelPendingBgRefresh() {
        clearTimeout(bgRefreshTimer);
        bgRefreshTimer = 0;
        syncGeneration++;
    }

    function notifyAnnotationsChanged(pageNum) {
        window.ExtendedScreen?.notifyPdfLiveChange?.(pageNum);
        if (!sidecarActive || Number(pageNum) !== activePage) return;
        const multiSidecar = Boolean(window.ExtendedScreen?.isMultiDevice?.() && phone?.state?.anyOnSidecar);
        if (!multiSidecar) {
            if (window.ExtendedScreen?.isNonSidecarScene?.()) return;
            if (phone?.state?.scene && phone.state.scene !== 'sidecar') return;
        }
        if (typeof state !== 'undefined' && state.isZooming) return;
        clearTimeout(bgRefreshTimer);
        bgRefreshTimer = setTimeout(() => {
            bgRefreshTimer = 0;
            const stillMultiSidecar = Boolean(window.ExtendedScreen?.isMultiDevice?.() && phone?.state?.anyOnSidecar);
            if (sidecarActive && Number(pageNum) === activePage && !(typeof state !== 'undefined' && state.isZooming)
                && (stillMultiSidecar || (!window.ExtendedScreen?.isNonSidecarScene?.()
                && (!phone?.state?.scene || phone.state.scene === 'sidecar')))) {
                syncActivePageToPhone(false);
            }
        }, 180);
    }

    function onCurrentPageChanged(pageNum) {
        if (!sidecarActive || !autoFollow || !isSidecarShown()) return;
        const multiSidecar = Boolean(window.ExtendedScreen?.isMultiDevice?.() && phone?.state?.anyOnSidecar);
        if (!multiSidecar) {
            if (window.ExtendedScreen?.isNonSidecarScene?.()) return;
            if (phone?.state?.scene && phone.state.scene !== 'sidecar') return;
        }
        if (!Number.isInteger(pageNum) || pageNum < 1 || pageNum === activePage) return;
        clearTimeout(scrollFollowTimer);
        scrollFollowTimer = setTimeout(() => {
            scrollFollowTimer = 0;
            if (!sidecarActive || !autoFollow || !isSidecarShown()) return;
            const stillMultiSidecar = Boolean(window.ExtendedScreen?.isMultiDevice?.() && phone?.state?.anyOnSidecar);
            if (!stillMultiSidecar) {
                if (window.ExtendedScreen?.isNonSidecarScene?.()) return;
                if (phone?.state?.scene && phone.state.scene !== 'sidecar') return;
            }
            if (phone?.state?.recognizing || regionSelectMode) return;
            const latest = state.currentPhysicalPage;
            if (Number.isInteger(latest) && latest >= 1 && latest !== activePage) {
                activatePage(latest, { fromScroll: true });
            }
        }, 220);
    }

    function onSidecarVisibilityChange(open) {
        if (!open) {
            if (sidecarActive) {
                const lastPage = activePage;
                pausedByFold = lastPage > 0;
                deactivate(true);
            }
            if (typeof pageWrappers !== 'undefined') {
                for (const wrapper of pageWrappers.values()) releasePageInkCanvas(wrapper);
            }
        } else if (pausedByFold && currentDocLoaded()
            && !window.ExtendedScreen?.isNonSidecarScene?.()
            && !window.FormulaInput?.isPhoneActive?.()
            && !window.HandwritingWhiteboard?.isOpen?.()) {
            pausedByFold = false;
            const target = (state.currentPhysicalPage >= 1 && state.currentPhysicalPage <= state.pdfDoc.numPages)
                ? state.currentPhysicalPage
                : 1;
            activatePage(target);
            redrawAllVisible();
        } else {
            pausedByFold = false;
            // 展开时重绘已存在的各页笔迹（隐藏期间已释放位图以节省显存）
            redrawAllVisible();
            updateTriggersAndDock();
        }
        window.ExtendedScreen?.onMindmapLayoutChange?.();
    }

    function pauseToBoard() {
        pausedByFold = false;
        // 多设备下若跨屏目标设备正在查看草稿本，保持草稿本服务与实时画面运行，不强行踢走跨屏副屏
        if (window.ExtendedScreen?.isMultiDevice?.()) {
            const extState = window.ExtendedScreen.getState?.();
            if (extState?.extendedScene === 'sidecar') return;
            if (sidecarActive) suspendForOtherScene();
            return;
        }
        if (sidecarActive) deactivate(false);
    }

    function resetForDocument() {
        pausedByFold = false;
        withPdf = false;
        lastSnapshotLayout = null;
        for (const id of drawFrames.values()) cancelAnimationFrame(id);
        drawFrames.clear();
        pageDocs.clear();
        pageResults.clear();
        consumedResultKeys.clear();
        syncedPages.clear();
        livePages.clear();
        clearTimeout(bgRefreshTimer);
        clearTimeout(scrollFollowTimer);
        syncGeneration++;
        const wasActive = sidecarActive;
        sidecarActive = false;
        activePage = 0;
        regionSelectMode = false;
        dragHighlightIndices = null;
        pendingLocalSelection = null;
        syncRegionOverlayDOM();
        if (dock) {
            collapseDockNow();
            window.blurReaderFocusWithin?.(dock);
            dock.remove();
        }
        if (phone?.id) {
            phone.action('sidecar_reset');
            if (wasActive) phone.schedule();
        }
    }

    // 护眼模式与批注可见性跟随桌面。
    for (const id of ['eye-protection-btn', 'toggle-visibility-btn']) {
        document.getElementById(id)?.addEventListener('click', () => notifyAnnotationsChanged(activePage));
    }
    window.addEventListener('reader-model-labels-changed', () => {
        if (dock && !dock.hidden) updateTriggersAndDock();
    });
    document.addEventListener('keydown', e => {
        if (regionSelectMode && e.key === 'Escape') {
            e.preventDefault();
            e.stopImmediatePropagation();
            setRegionSelectMode(false, { syncServer: true });
        }
    }, true);

    // 预注册到统一会话中枢，使得在白板或公式框已扫码后，草稿纸按钮能立即感知手机在线状态
    if (window.PhoneHandwriting?.connect) {
        ensurePhone();
    }

    window.SidecarHandwriting = {
        mountPage,
        onPageLayout,
        onZoomSettled,
        redrawAllVisible,
        releasePageInkCanvas,
        unmountWrapper,
        notifyAnnotationsChanged,
        onCurrentPageChanged,
        onSidecarVisibilityChange,
        pauseToBoard,
        suspendForOtherScene,
        resetForDocument,
        activate: activatePage,
        deactivate,
        isActive: () => sidecarActive,
        isOnline: () => phoneOnline,
        getActivePage: () => activePage,
        getWithPdf: () => withPdf,
        setWithPdf: next => {
            const val = !!next;
            if (withPdf === val) return;
            withPdf = val;
            updateTriggersAndDock();
            if (sidecarActive) syncActivePageToPhone(true);
        },
        updateExtendUi: updateTriggersAndDock,
        cancelPendingBgRefresh,
        getEmbeddedKatexCss,
        isRegionSelecting: () => regionSelectMode,
        setRegionSelecting: active => setRegionSelectMode(active, { syncServer: true }),
        getPageDoc: p => pageDocs.get(Number(p)) || null,
        captureSnapshot: captureSidecarSnapshot
    };
})();
