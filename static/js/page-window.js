// 原始页高索引：缩放只更新已挂载的页面，异形页尺寸按点修正。
const PDF_PAGE_GAP = 24;
const PDF_CACHE_BYTES = 128 * 1024 * 1024;
const PDF_CACHE_PAGES = 12;
const pageWrappers = new Map();
const cachedPdfPages = new Map();
let cachedPdfBytes = 0;

// Account for mounted pages, the LRU, companion pages and detached renders
// from allocation through swap/cancellation. This measures RGBA pixels only.
const pdfBitmapBudget = (() => {
    const MiB = 1024 * 1024;
    const limit = 256 * MiB;
    const allocations = new Map();
    const deferred = new Set();
    let used = 0;
    function release(canvas) {
        const bytes = allocations.get(canvas) || 0;
        used -= bytes;
        if (bytes && deferred.size) {
            for (const retry of deferred) setTimeout(retry, 0);
            deferred.clear();
        }
        allocations.delete(canvas);
        if (canvas) canvas.width = canvas.height = 0;
    }
    function allocate(canvas, viewport, requested, maxMiB, reserveMiB = 0, onAvailable = null) {
        const { width, height } = viewport;
        if (!(width > 0 && height > 0 && Number.isFinite(width * height))) return 0;
        const desired = Math.min(maxMiB * MiB, width * height * requested * requested * 4);
        const cap = limit - reserveMiB * MiB;
        while (used + desired > cap && cachedPdfPages.size) {
            evictCachedPdfPage(cachedPdfPages.keys().next().value);
        }
        const available = Math.min(cap - used, desired);
        if (available < Math.min(desired, 256 * 1024)) {
            if (onAvailable) deferred.add(onAvailable);
            return 0;
        }
        const scale = Math.min(requested, 16384 / width, 16384 / height,
            Math.sqrt(available / (4 * width * height)));
        const w = Math.max(1, Math.floor(width * scale));
        const h = Math.max(1, Math.floor(height * scale));
        const prevBytes = allocations.get(canvas) || 0;
        const nextBytes = w * h * 4;
        if (used - prevBytes + nextBytes > limit) return 0;
        canvas.width = w;
        canvas.height = h;
        allocations.set(canvas, nextBytes);
        used = used - prevBytes + nextBytes;
        return scale;
    }
    return { allocate, release, limit, get used() { return used; }, get count() { return allocations.size; } };
})();
let pdfHeightIndex = new Float64Array(0);
let pdfWindowFrame = 0;
let pdfWindowWidth = 0;
let lastPdfWindowScale = 0;
let lastPdfScrollTop = -1;
let lastPdfViewportHeight = -1;
// 起点页离开窗口后，只为仍经过阅读区域的跨页批注保留轻量 SVG（保留窗口为当前视口前后各 5 页）。
const CROSS_PAGE_RETAIN_PAGES = 5;
const crossPageArrows = new Map();
const detachedArrowLayers = new Map();

function isArrowAnnotation(anno) {
    return ['arrow', 'implies', 'equivalence', 'line', 'brace', 'rect', 'highlight-block', 'free-parenthesis'].includes(anno?.type) && Boolean(anno.start && anno.end);
}
function isCrossPageArrow(anno, pageNum) {
    return isArrowAnnotation(anno) && [anno.start, anno.end].some(point =>
        point.y < 0 || point.y > 1 || (point.pageAnchor && (point.pageAnchor.pageNum !== pageNum || point.pageAnchor.gapRatio > 0)));
}
function pdfPageLeft(pageNum, scale = state.scale) {
    const leftWing = typeof window.MindMap?.getAttachedOffset === 'function' ? window.MindMap.getAttachedOffset() : 0;
    const dim = state.pageDimensions[pageNum - 1];
    const width = dim ? dim.width * scale : 0;
    return Math.max(leftWing, (pdfWindowWidth - width) / 2);
}
window.pdfPageLeft = pdfPageLeft;
function anchorArrowAnnotation(anno, pageNum) {
    if (!isArrowAnnotation(anno)) return;
    const dim = state.pageDimensions[pageNum - 1];
    if (!dim) return;
    const points = [anno.start, anno.end].filter(point => !point.pageAnchor &&
        Number.isFinite(point.x) && Number.isFinite(point.y) && (point.y < 0 || point.y > 1));
    if (!points.length) return;
    // 绘制时除以的是 client rect：非整数缩放下浏览器会把 CSS 尺寸取整到子像素。
    const rect = pageWrappers.get(pageNum)?.getBoundingClientRect();
    const sourceWidth = rect?.width || dim.width * state.scale;
    const sourceHeight = rect?.height || dim.height * state.scale;
    for (const point of points) {
        let offset = pdfPageTop(pageNum) + point.y * sourceHeight;
        let target = pdfPageAtOffset(offset);
        // 页顶的子像素舍入误差也归给下一页，避免横竖混排时误绑前一页。
        if (target < state.pageDimensions.length) {
            const nextTop = pdfPageTop(target + 1);
            if (offset >= nextTop - .05) { target++; offset = Math.max(offset, nextTop); }
        }
        const targetDim = state.pageDimensions[target - 1];
        const localY = offset - pdfPageTop(target), height = targetDim.height * state.scale;
        const anchor = {
            pageNum: target,
            x: (pdfPageLeft(pageNum) + point.x * sourceWidth - pdfPageLeft(target)) / (targetDim.width * state.scale),
            y: localY / height
        };
        // 间隔中的落点保存为固定间隔的比例，不把 24px 混入可缩放的页高。
        if (localY > height && target < state.pageDimensions.length) {
            anchor.y = 1;
            anchor.gapRatio = (localY - height) / PDF_PAGE_GAP;
        }
        // 保留旧的起点页比例坐标供旧版读取，新增页码与页内比例用于精确重定位。
        point.pageAnchor = anchor;
    }
}
function normalizeArrowAnchors(annotations = state.annotations, changedPages = null) {
    for (const key of changedPages || Object.keys(annotations)) {
        const pageNum = Number(key);
        if (!Number.isInteger(pageNum) || pageNum < 1 || !Array.isArray(annotations[key])) continue;
        for (const anno of annotations[key]) anchorArrowAnnotation(anno, pageNum);
    }
}
function arrowPointPosition(point, pageNum, w, h, layoutScale = state.scale) {
    const anchor = point.pageAnchor;
    const targetDim = anchor && state.pageDimensions[anchor.pageNum - 1];
    if (!targetDim || !Number.isInteger(anchor.pageNum) || !Number.isFinite(anchor.x) || !Number.isFinite(anchor.y)) {
        return { x: point.x * w, y: point.y * h };
    }
    const dim = state.pageDimensions[pageNum - 1];
    // w/h 可属于缩放中的临时批注层；先在当前页面布局中定位，再换算回层坐标。
    return {
        x: (pdfPageLeft(anchor.pageNum, layoutScale) - pdfPageLeft(pageNum, layoutScale) + anchor.x * targetDim.width * layoutScale) * w / (dim.width * layoutScale),
        y: (pdfPageTop(anchor.pageNum, layoutScale) - pdfPageTop(pageNum, layoutScale) + anchor.y * targetDim.height * layoutScale + (anchor.gapRatio || 0) * PDF_PAGE_GAP) * h / (dim.height * layoutScale)
    };
}
function arrowGeometry(anno, pageNum, w, h, layoutScale = state.scale) {
    return {
        start: arrowPointPosition(anno.start, pageNum, w, h, layoutScale),
        end: arrowPointPosition(anno.end, pageNum, w, h, layoutScale)
    };
}

function updateCrossPageArrows(changedPages = null) {
    normalizeArrowAnchors(state.annotations, changedPages);
    if (!changedPages) crossPageArrows.clear();
    for (const key of changedPages || Object.keys(state.annotations)) {
        const pageNum = Number(key);
        if (!Number.isInteger(pageNum) || pageNum < 1) continue;
        const arrows = (state.annotations[pageNum] || []).filter(anno => isCrossPageArrow(anno, pageNum));
        if (arrows.length) crossPageArrows.set(pageNum, arrows);
        else crossPageArrows.delete(pageNum);
    }
    refreshDetachedArrows();
}
function removeDetachedArrowLayer(pageNum) {
    detachedArrowLayers.get(pageNum)?.layer.remove();
    detachedArrowLayers.delete(pageNum);
}
function refreshDetachedArrows(knownMetrics = null) {
    if (!state.pdfDoc || !state.pageDimensions.length) return;
    if (!crossPageArrows.size && !detachedArrowLayers.size) return;
    const scrollTop = knownMetrics ? knownMetrics.scrollTop : els.container.scrollTop;
    const offsetTop = knownMetrics ? knownMetrics.offsetTop : els.pagesContainer.offsetTop;
    const clientHeight = knownMetrics ? knownMetrics.clientHeight : els.container.clientHeight;
    const rawViewTop = Math.max(0, scrollTop - offsetTop);
    const rawViewBottom = rawViewTop + clientHeight;
    const firstViewPage = pdfPageAtOffset(rawViewTop);
    const lastViewPage = pdfPageAtOffset(Math.max(rawViewTop, rawViewBottom));
    const minRetainPage = Math.max(1, firstViewPage - CROSS_PAGE_RETAIN_PAGES);
    const maxRetainPage = Math.min(state.pageDimensions.length, lastViewPage + CROSS_PAGE_RETAIN_PAGES);
    const viewTop = Math.min(rawViewTop - PDF_PRELOAD_MARGIN, pdfPageTop(minRetainPage));
    const viewBottom = Math.max(rawViewBottom + PDF_PRELOAD_MARGIN, pdfPageTop(maxRetainPage + 1));


    const retained = new Set();
    for (const [pageNum, arrows] of crossPageArrows) {
        if (pageWrappers.has(pageNum)) continue;
        const dim = state.pageDimensions[pageNum - 1];
        if (!dim) continue;
        const top = pdfPageTop(pageNum), w = dim.width * state.scale, h = dim.height * state.scale;
        const padding = 12 * state.scale;
        const visible = arrows.map(anno => ({ anno, ...arrowGeometry(anno, pageNum, w, h) })).filter(({ anno, start, end }) => {
            const startPage = anno.start?.pageAnchor?.pageNum || pageNum;
            const endPage = anno.end?.pageAnchor?.pageNum || pageNum;
            const annoMinPage = Math.min(pageNum, startPage, endPage);
            const annoMaxPage = Math.max(pageNum, startPage, endPage);
            let localMinY = Math.min(start.y, end.y);
            let localMaxY = Math.max(start.y, end.y);
            if (anno.type === 'brace' && Number.isFinite(anno.depth) && typeof getDirectionalBraceGeometry === 'function') {
                const geom = getDirectionalBraceGeometry(start.x, start.y, end.x, end.y, anno.depth * w);
                localMinY = Math.min(localMinY, geom.minY);
                localMaxY = Math.max(localMaxY, geom.maxY);
            }
            return (annoMaxPage >= minRetainPage && annoMinPage <= maxRetainPage) || (
                top + localMaxY + padding >= viewTop &&
                top + localMinY - padding <= viewBottom);
        });


        if (!visible.length) continue;
        retained.add(pageNum);
        let entry = detachedArrowLayers.get(pageNum);
        if (!entry) {
            const layer = document.createElement('div');
            layer.className = 'annotation-layer cross-page-arrow-layer';
            layer.dataset.pageNum = pageNum;
            entry = { layer, signature: '' };
            detachedArrowLayers.set(pageNum, entry);
            els.pagesContainer.appendChild(layer);
        }
        const { layer } = entry;
        setPdfStyle(layer, 'top', top + 'px');
        setPdfStyle(layer, 'left', pdfPageLeft(pageNum) + 'px');
        const signature = `${w.toFixed(2)}|${h.toFixed(2)}|${state.scale}|` + visible.map(({ anno, start, end }) =>
            `${anno.id}:${anno.type}:${anno.color || ''}:${anno.note || ''}:${anno.bubbleOffset?.x ?? 0},${anno.bubbleOffset?.y ?? 0}:${start.x.toFixed(1)},${start.y.toFixed(1)},${end.x.toFixed(1)},${end.y.toFixed(1)}:${anno.thickness || ''}:${anno.depth ?? ''}:${anno.localX || ''}:${anno.lineOffset || ''}:${anno.angle ?? ''}`
        ).join(';');
        if (signature === entry.signature) continue;
        layer.style.setProperty('--annotation-page-width', w + 'px');
        layer.style.setProperty('--annotation-page-height', h + 'px');
        let minY = 0, maxY = h;
        const fragment = document.createDocumentFragment();
        for (const { anno, start, end } of visible) {
            minY = Math.min(minY, start.y, end.y);
            maxY = Math.max(maxY, start.y, end.y);
            if (anno.type === 'brace' && Number.isFinite(anno.depth) && typeof getDirectionalBraceGeometry === 'function') {
                const geom = getDirectionalBraceGeometry(start.x, start.y, end.x, end.y, anno.depth * w);
                minY = Math.min(minY, geom.minY);
                maxY = Math.max(maxY, geom.maxY);
            }
            appendAnnotationNodes(anno, pageNum, fragment, w, h, state.scale);
        }
        // 纵向覆盖整支箭头，右侧仍服从原有侧翼开关。
        layer.style.setProperty('--arrow-clip-top', minY - padding + 'px');
        layer.style.setProperty('--arrow-clip-bottom', h - maxY - padding + 'px');
        layer.replaceChildren(fragment);
        entry.signature = signature;
    }
    for (const pageNum of detachedArrowLayers.keys()) {
        if (!retained.has(pageNum)) removeDetachedArrowLayer(pageNum);
    }
}

function resetPdfHeightIndex() {
    const dims = state.pageDimensions;
    pdfHeightIndex = new Float64Array(dims.length + 1);
    for (let i = 1; i <= dims.length; i++) {
        pdfHeightIndex[i] += dims[i - 1].height;
        const parent = i + (i & -i);
        if (parent <= dims.length) pdfHeightIndex[parent] += pdfHeightIndex[i];
    }
}
function pdfPageTop(pageNum, scale = state.scale) {
    const count = Math.max(0, Math.min(pageNum - 1, state.pageDimensions.length));
    let height = 0;
    for (let i = count; i > 0; i -= i & -i) height += pdfHeightIndex[i];
    return height * scale + count * PDF_PAGE_GAP;
}
function pdfPageAtOffset(offset) {
    const count = state.pageDimensions.length;
    let index = 0, sum = 0;
    for (let bit = 2 ** Math.floor(Math.log2(count || 1)); bit; bit = Math.floor(bit / 2)) {
        const next = index + bit;
        if (next <= count && (sum + pdfHeightIndex[next]) * state.scale + next * PDF_PAGE_GAP < offset) {
            index = next;
            sum += pdfHeightIndex[next];
        }
    }
    return Math.min(count, index + 1);
}
function updatePdfPageDimensions(pageNum, width, height) {
    const previous = state.pageDimensions[pageNum - 1];
    if (Math.abs(previous.width - width) < 0.05 && Math.abs(previous.height - height) < 0.05) return;
    state.pageDimensions[pageNum - 1] = { width, height };
    for (let i = pageNum; i < pdfHeightIndex.length; i += i & -i) pdfHeightIndex[i] += height - previous.height;
    layoutPdfWindow();
    queuePdfWindowRefresh();
}
function setPdfStyle(element, name, value) {
    if (element && element.style && element.style[name] !== value) element.style[name] = value;
}
function layoutPdfPage(pageNum, wrapper) {
    const dim = state.pageDimensions[pageNum - 1];
    const width = dim.width * state.scale, height = dim.height * state.scale;
    setPdfStyle(wrapper, 'top', pdfPageTop(pageNum) + 'px');
    setPdfStyle(wrapper, 'left', pdfPageLeft(pageNum) + 'px');
    setPdfStyle(wrapper, 'width', width + 'px');
    setPdfStyle(wrapper, 'height', height + 'px');
    const canvas = wrapper._pdfCanvas?.isConnected ? wrapper._pdfCanvas : (wrapper._pdfCanvas = wrapper.querySelector('canvas.block'));
    setPdfStyle(canvas, 'width', width + 'px');
    setPdfStyle(canvas, 'height', height + 'px');
    // 基于首次排版比例做绝对变换，避免连续缩放累积误差或逐字更新字体。
    const textLayer = wrapper._textLayer?.isConnected ? wrapper._textLayer : (wrapper._textLayer = wrapper.querySelector(`#text-layer-${pageNum}`));
    if (textLayer?._pdfScale) {
        const ratio = state.scale / textLayer._pdfScale;
        setPdfStyle(textLayer, 'transform', ratio === 1 ? '' : `scale(${ratio})`);
    }
    const linkLayer = wrapper._linkLayer?.isConnected ? wrapper._linkLayer : (wrapper._linkLayer = wrapper.querySelector(`#link-layer-${pageNum}`));
    if (linkLayer && linkLayer._pdfScale && linkLayer._linkCount !== 0) {
        const ratio = state.scale / linkLayer._pdfScale;
        setPdfStyle(linkLayer, 'transform', ratio === 1 ? '' : `scale(${ratio})`);
    }
    scaleAnnotationLayer(pageNum);
    window.SidecarHandwriting?.onPageLayout?.(pageNum, wrapper);
}
function layoutPdfWindow(skipDetachedArrows = false, knownWindowWidth = null) {
    if (!state.pdfDoc) return;
    pdfWindowWidth = (typeof knownWindowWidth === 'number' && knownWindowWidth > 0)
        ? knownWindowWidth
        : els.pagesContainer.clientWidth;
    lastPdfWindowScale = state.scale;
    lastPdfScrollTop = -1;
    lastPdfViewportHeight = -1;
    setPdfStyle(els.pagesContainer, 'height', pdfPageTop(state.pageDimensions.length + 1) + 80 + 'px');
    for (const [pageNum, wrapper] of pageWrappers) layoutPdfPage(pageNum, wrapper);
    if (!skipDetachedArrows) refreshDetachedArrows();
    window.MindMap?.syncAttachedRailLayout?.();
}
window.layoutPdfWindow = layoutPdfWindow;
function recenterPdfWindow(nextWidth) {
    if (!state.pdfDoc) return;
    pdfWindowWidth = nextWidth;
    for (const [pageNum, wrapper] of pageWrappers) {
        const dim = state.pageDimensions[pageNum - 1];
        if (!dim) continue;
        setPdfStyle(wrapper, 'left', pdfPageLeft(pageNum) + 'px');
        if (crossPageArrows.has(pageNum)) scaleAnnotationLayer(pageNum);
    }
    if (detachedArrowLayers.size > 0 || crossPageArrows.size > 0) refreshDetachedArrows();
    window.MindMap?.syncAttachedRailLayout?.();
}
function ensurePdfPage(pageNum) {
    pageNum = Number(pageNum);
    if (!state.pdfDoc || !Number.isInteger(pageNum) || pageNum < 1 || pageNum > state.pdfDoc.numPages) return null;
    if (pageWrappers.has(pageNum)) return pageWrappers.get(pageNum);
    removeDetachedArrowLayer(pageNum);
    const cached = cachedPdfPages.get(pageNum);
    let wrapper;
    if (cached && cached.scale === state.scale) {
        cachedPdfPages.delete(pageNum);
        cachedPdfBytes -= cached.bytes;
        wrapper = cached.wrapper;
        state.pagesRendered.add(pageNum);
        renderedPageScales.set(pageNum, cached.scale);
    } else {
        if (cached) evictCachedPdfPage(pageNum);
        wrapper = document.createElement('div');
        wrapper.className = 'page-wrapper';
        wrapper.dataset.pageNum = pageNum;
        wrapper.id = `page-wrapper-${pageNum}`;
        wrapper.innerHTML = `
            <div id="sidecar-bg-${pageNum}" class="sidecar-bg">
                <div class="absolute inset-0 pointer-events-none" style="contain:strict;background-image:linear-gradient(rgba(0,0,0,0.06) 1px,transparent 1px);background-size:100% 32px"></div>
                <div class="sidecar-gap-hint">
                    <button type="button" class="window-shortcut-btn sidecar-shortcut-btn" title="折叠无界草稿本 (快捷键: Y)" aria-label="折叠无界草稿本 (Y)">
                        <span class="ws-action">折叠</span>
                        <kbd class="ws-key">Y</kbd>
                    </button>
                </div>
            </div>
            <canvas id="canvas-${pageNum}" class="block" width="0" height="0"></canvas>
            <div class="pdf-text-viewport"><div id="text-layer-${pageNum}" class="textLayer"></div></div>
            <div id="link-layer-${pageNum}" class="link-layer"></div>
            <div id="annotation-layer-${pageNum}" class="annotation-layer"></div>`;
        wrapper._pdfCanvas = wrapper.querySelector('canvas.block');
        wrapper._textLayer = wrapper.querySelector(`#text-layer-${pageNum}`);
        wrapper._linkLayer = wrapper.querySelector(`#link-layer-${pageNum}`);
    }
    pageWrappers.set(pageNum, wrapper);
    layoutPdfPage(pageNum, wrapper);
    // DOM 页序必须保留，否则跨页原生选择会跳过中间文字。
    let nextPageNum = Infinity;
    let nextEl = null;
    for (const [n, el] of pageWrappers) {
        if (n > pageNum && n < nextPageNum && el.isConnected) {
            nextPageNum = n;
            nextEl = el;
        }
    }
    els.pagesContainer.insertBefore(wrapper, nextEl);
    window.SidecarHandwriting?.mountPage?.(pageNum, wrapper);
    if (wrapper._annotationView?.entries.size) annotationPages.add(pageNum);
    renderAnnotations(pageNum);
    observer.observe(wrapper);
    return wrapper;
}
function scrollPdfPageIntoView(pageNum, block = 'start') {
    const wrapper = ensurePdfPage(pageNum);
    if (!wrapper) return null;
    wrapper.scrollIntoView({ behavior: 'auto', block });
    refreshPdfRenderWindow(true);
    return wrapper;
}
function evictCachedPdfPage(pageNum) {
    const entry = cachedPdfPages.get(pageNum);
    if (!entry) return;
    cachedPdfPages.delete(pageNum);
    cachedPdfBytes -= entry.bytes;
    disposePdfWrapper(entry.wrapper);
}
function disposePdfWrapper(wrapper) {
    window.SidecarHandwriting?.unmountWrapper?.(wrapper);
    pdfBitmapBudget.release(wrapper._pdfCanvas || wrapper.querySelector('canvas.block'));
    wrapper.replaceChildren();
    wrapper._annotationView = null;
    wrapper._pdfCanvas = null;
    wrapper._textLayer = null;
    wrapper._linkLayer = null;
}
function detachPdfPage(pageNum, allowCache = true) {
    const wrapper = pageWrappers.get(pageNum);
    if (!wrapper) return;
    cancelPdfDetail(pageNum);
    cancelPageRendering(pageNum);
    observer.unobserve(wrapper);
    wrapper.querySelector('#search-highlight-layer')?.remove();
    for (const node of wrapper.querySelectorAll('.fallback-highlight')) {
        node.style.backgroundColor = '';
        node.classList.remove('fallback-highlight');
    }
    // 离屏进入 LRU 缓存前释放草稿笔迹画布及其静态离线缓存的显存，重新入窗时由 mountPage 自动重绘。
    window.SidecarHandwriting?.releasePageInkCanvas?.(wrapper);
    wrapper.remove();
    pageWrappers.delete(pageNum);
    const canvas = wrapper._pdfCanvas || wrapper.querySelector('canvas.block');
    const bytes = canvas ? canvas.width * canvas.height * 4 : 0;
    const canvasHealthy = Boolean(canvas && !canvas._pdfContextLost && !canvas._ctx2d?.isContextLost?.());
    if (allowCache && canvasHealthy && wrapper._pdfCompleteScale === state.scale && bytes > 0 && bytes <= PDF_CACHE_BYTES) {
        evictCachedPdfPage(pageNum);
        cachedPdfPages.set(pageNum, { wrapper, bytes, scale: state.scale });
        cachedPdfBytes += bytes;
        while (cachedPdfBytes > PDF_CACHE_BYTES || cachedPdfPages.size > PDF_CACHE_PAGES) evictCachedPdfPage(cachedPdfPages.keys().next().value);
    } else disposePdfWrapper(wrapper);
    if (typeof releaseHotPdfPage === 'function') releaseHotPdfPage(pageNum);
    annotationPages.delete(pageNum);
    renderedPageScales.delete(pageNum);
    state.pagesRendered.delete(pageNum);
}
function pinnedPdfPages() {
    const pinned = new Set();
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed) {
        const pageOf = node => Number((node?.nodeType === 1 ? node : node?.parentElement)?.closest('.page-wrapper')?.dataset.pageNum);
        const a = pageOf(selection.anchorNode), b = pageOf(selection.focusNode);
        for (const pageNum of pageWrappers.keys()) if (pageNum >= Math.min(a, b) && pageNum <= Math.max(a, b)) pinned.add(pageNum);
    }
    if (state.drawingArrow?.isDrawing) pinned.add(Number(state.drawingArrow.pageNum));
    if (state.draggingText?.isPressed) pinned.add(Number(state.draggingText.pageNum));
    if (state.resizingText?.div) pinned.add(Number(state.resizingText.pageNum));
    if (state.draggingBubble?.isPressed) pinned.add(Number(state.draggingBubble.pageNum));
    if (state.isEditingNote) pinned.add(Number(state.activePageNum));
    return pinned;
}
function queuePdfWindowRefresh() {
    if (state.toolbarTransitioning) return;
    if (!pdfWindowFrame) pdfWindowFrame = requestAnimationFrame(() => {
        pdfWindowFrame = 0;
        if (!state.toolbarTransitioning) refreshPdfRenderWindow(true);
    });
}
els.container.addEventListener('scroll', () => {
    const top = els.container.scrollTop;
    const ch = els.container.clientHeight;
    if (top === lastPdfScrollTop && ch === lastPdfViewportHeight) return;
    lastPdfScrollTop = top;
    lastPdfViewportHeight = ch;
    queuePdfWindowRefresh();
}, { passive: true });
let smallHeightRefreshTimer = 0;
new ResizeObserver(() => {
    if (!state.pdfDoc) return;
    if (state.toolbarTransitioning) return;
    const nextWidth = els.pagesContainer.clientWidth;
    const nextHeight = els.container.clientHeight;
    const widthChanged = nextWidth !== pdfWindowWidth;
    const heightDelta = Math.abs(nextHeight - lastPdfViewportHeight);
    const heightChanged = nextHeight !== lastPdfViewportHeight;
    if (widthChanged) {
        if (lastPdfWindowScale === state.scale && !state.isZooming && pageWrappers.size > 0) {
            recenterPdfWindow(nextWidth);
        } else {
            layoutPdfWindow();
        }
    }
    if (heightChanged || pageWrappers.size === 0) {
        lastPdfViewportHeight = nextHeight;
        if (!widthChanged && pageWrappers.size > 0 && heightDelta > 0 && heightDelta < 240) {
            clearTimeout(smallHeightRefreshTimer);
            smallHeightRefreshTimer = setTimeout(() => {
                smallHeightRefreshTimer = 0;
                queuePdfWindowRefresh();
            }, 140);
        } else {
            clearTimeout(smallHeightRefreshTimer);
            smallHeightRefreshTimer = 0;
            queuePdfWindowRefresh();
        }
    }
}).observe(els.container);

// 渲染与搜索共用提取 Promise。文字层预算 16 MiB，搜索文本预算 32 MiB。
let pdfTextCaches = new WeakMap();
function cleanupPdfPageSafely(doc, pageNum, page, activeJob = null) {
    if (!page || typeof page.cleanup !== 'function') return;
    if (typeof state !== 'undefined' && doc && doc === state.pdfDoc && typeof pageRenderJobs !== 'undefined') {
        const running = pageRenderJobs.get(Number(pageNum));
        if (running && running !== activeJob) return;
    }
    try { page.cleanup(); } catch (_) {}
}
window.cleanupPdfPageSafely = cleanupPdfPageSafely;

function pdfTextCache(doc) {
    let cache = pdfTextCaches.get(doc);
    if (!cache) {
        cache = { content: new Map(), bytes: 0, search: new Map(), searchBytes: 0 };
        pdfTextCaches.set(doc, cache);
    }
    return cache;
}
function getPdfTextContent(doc, pageNum, page = null) {
    const cache = pdfTextCache(doc);
    let entry = cache.content.get(pageNum);
    if (entry) {
        cache.content.delete(pageNum);
        cache.content.set(pageNum, entry);
        return entry.promise;
    }
    entry = { bytes: 0 };
    const ownsPage = !page;
    let fetchedPage = null;
    entry.promise = Promise.resolve(page || doc.getPage(pageNum)).then(async p => {
        if (ownsPage) fetchedPage = p;
        if (doc === state.pdfDoc && state.pageGrids?.[pageNum]?.items?.length && typeof window.buildPageGridTextContent === 'function') {
            return window.buildPageGridTextContent(pageNum, p);
        }
        return p.getTextContent();
    }).then(content => {
        if (cache.content.get(pageNum) !== entry) return content;
        entry.bytes = content.items.reduce((sum, item) => sum + (item.str?.length || 0) * 2 + 200, 128);
        cache.bytes += entry.bytes;
        for (const [key, old] of cache.content) {
            if (cache.bytes <= 16 * 1024 * 1024 && cache.content.size <= 256) break;
            if (!old.bytes) continue;
            cache.content.delete(key);
            cache.bytes -= old.bytes;
        }
        return content;
    }, error => {
        if (cache.content.get(pageNum) === entry) cache.content.delete(pageNum);
        throw error;
    }).finally(() => {
        if (ownsPage && fetchedPage) {
            cleanupPdfPageSafely(doc, pageNum, fetchedPage);
        }
    });
    cache.content.set(pageNum, entry);
    return entry.promise;
}
const pageTextVersions = new Map();
function getPdfPageTextVersion(pageNum) {
    return pageTextVersions.get(Number(pageNum)) || 0;
}
window.getPdfPageTextVersion = getPdfPageTextVersion;
function invalidatePdfPageTextCache(pageNum, doc = state.pdfDoc) {
    const num = Number(pageNum);
    pageTextVersions.set(num, (pageTextVersions.get(num) || 0) + 1);
    const textLayer = document.getElementById(`text-layer-${num}`);
    if (textLayer) textLayer._precisionKey = '';
    if (!doc) return;
    const cache = pdfTextCaches.get(doc);
    if (!cache) return;
    const old = cache.content.get(pageNum);
    if (old) {
        cache.content.delete(pageNum);
        cache.bytes = Math.max(0, cache.bytes - (old.bytes || 0));
    }
    const oldSearch = cache.search.get(pageNum);
    if (oldSearch !== undefined) {
        cache.search.delete(pageNum);
        cache.searchBytes = Math.max(0, cache.searchBytes - oldSearch.length * 2);
    }
}
window.invalidatePdfPageTextCache = invalidatePdfPageTextCache;
async function getPdfSearchText(doc, pageNum) {
    const cache = pdfTextCache(doc);
    if (cache.search.has(pageNum)) {
        const text = cache.search.get(pageNum);
        cache.search.delete(pageNum);
        cache.search.set(pageNum, text);
        return text;
    }
    const content = await getPdfTextContent(doc, pageNum);
    const text = content.items.map(item => item.str + (item.hasEOL ? ' ' : '')).join('');
    if (!cache.search.has(pageNum)) cache.searchBytes += text.length * 2;
    cache.search.set(pageNum, text);
    while ((cache.searchBytes > 32 * 1024 * 1024 || cache.search.size > 1024) && cache.search.size > 1) {
        const key = cache.search.keys().next().value;
        cache.searchBytes -= cache.search.get(key).length * 2;
        cache.search.delete(key);
    }
    return text;
}
