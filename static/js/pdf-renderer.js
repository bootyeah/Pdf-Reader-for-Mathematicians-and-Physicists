// PDF 位图调度。保留 1200px 缓冲、150ms 邻页延迟、缩放防抖与原始像素密度。
const PDF_PRELOAD_MARGIN = 1200;
const ZOOM_MOUNT_MARGIN = 160;
const HOT_PDF_PAGE_LIMIT = 8;
const renderTimers = new Map();
const pageRenderJobs = new Map();
const renderedPageScales = new Map();
const pageRenderFailures = new Map();
const annotationPages = new Set();
const hotPdfPages = new Map();
let renderGeneration = 0;
let repaintPumpFrame = 0;

function isHandDragBusy() {
    return Boolean(state.handDrag?.isDragging || state.handDrag?.isSpaceDown);
}
window.isHandDragBusy = isHandDragBusy;

function retainHotPdfPage(doc, pageNum, page) {
    if (!doc || !page) return;
    pageNum = Number(pageNum);
    const prev = hotPdfPages.get(pageNum);
    if (prev && prev.page === page && prev.doc === doc) {
        hotPdfPages.delete(pageNum);
        hotPdfPages.set(pageNum, prev);
        return;
    }
    if (prev && prev.page !== page && typeof cleanupPdfPageSafely === 'function') {
        cleanupPdfPageSafely(prev.doc, pageNum, prev.page);
    }
    hotPdfPages.delete(pageNum);
    hotPdfPages.set(pageNum, { doc, page });
    while (hotPdfPages.size > HOT_PDF_PAGE_LIMIT) {
        const oldestKey = hotPdfPages.keys().next().value;
        if (oldestKey === pageNum) break;
        const oldest = hotPdfPages.get(oldestKey);
        hotPdfPages.delete(oldestKey);
        if (oldest && typeof cleanupPdfPageSafely === 'function') {
            cleanupPdfPageSafely(oldest.doc, oldestKey, oldest.page);
        }
    }
}
function releaseHotPdfPage(pageNum) {
    pageNum = Number(pageNum);
    const entry = hotPdfPages.get(pageNum);
    if (!entry) return;
    hotPdfPages.delete(pageNum);
    if (typeof cleanupPdfPageSafely === 'function') {
        cleanupPdfPageSafely(entry.doc, pageNum, entry.page);
    }
}
function detachPdfDocResources(doc) {
    if (!doc) return;
    for (const [pageNum, entry] of [...hotPdfPages.entries()]) {
        if (entry?.doc === doc) {
            hotPdfPages.delete(pageNum);
            if (typeof cleanupPdfPageSafely === 'function') {
                cleanupPdfPageSafely(entry.doc, pageNum, entry.page);
            }
        }
    }
    for (const [pageNum, job] of [...pageRenderJobs.entries()]) {
        if (job?.doc === doc) {
            cancelPageRendering(pageNum);
        }
    }
}
window.detachPdfDocResources = detachPdfDocResources;
window.releaseHotPdfPage = releaseHotPdfPage;

function isPageInViewport(pageNum, viewTop, viewBottom) {
    const dim = state.pageDimensions[pageNum - 1];
    if (!dim) return false;
    const top = pdfPageTop(pageNum);
    const height = dim.height * state.scale;
    return top + height > viewTop && top < viewBottom;
}

// 仅重画已有位图时使用临时画布；初次绘制仍直接渐进显示。
// 串行化页面光栅化（可视页严格优先，总计不超过 64 MiB），避免缩放/滚页时并发抢占主线程与 Worker。
const repaintQueue = [];
let repaintBytes = 0;
let repaintCount = 0;
function pumpRepaints() {
    if (repaintPumpFrame) {
        cancelAnimationFrame(repaintPumpFrame);
        repaintPumpFrame = 0;
    }
    if (repaintQueue.length > 1) {
        repaintQueue.sort((a, b) => {
            const visDiff = (a.job.isVisible ? 0 : 1) - (b.job.isVisible ? 0 : 1);
            if (visDiff !== 0) return visDiff;
            return Math.abs(a.job.pageNum - state.currentPhysicalPage) - Math.abs(b.job.pageNum - state.currentPhysicalPage);
        });
    }
    const dragPaused = isHandDragBusy();
    for (let i = 0; i < repaintQueue.length;) {
        const entry = repaintQueue[i];
        if (!isCurrentRender(entry.job)) {
            repaintQueue.splice(i, 1);
            entry.resolve(false);
            continue;
        }
        if (dragPaused && (entry.detached || !entry.job.isVisible)) {
            i++;
            continue;
        }
        if (repaintCount >= 1 || (repaintCount > 0 && repaintBytes + entry.bytes > 64 * 1024 * 1024)) break;
        repaintQueue.splice(i, 1);
        repaintCount++;
        repaintBytes += entry.bytes;
        entry.job.repaintBytes = entry.bytes;
        entry.resolve(true);
    }
}
function schedulePumpRepaints() {
    if (repaintQueue.length === 0 || repaintPumpFrame || isHandDragBusy()) return;
    repaintPumpFrame = requestAnimationFrame(() => {
        repaintPumpFrame = 0;
        pumpRepaints();
    });
}
function releaseRepaint(job, deferPump = false) {
    if (!job.repaintBytes) return;
    repaintBytes -= job.repaintBytes;
    repaintCount--;
    job.repaintBytes = 0;
    if (deferPump && repaintQueue.length > 0 && !isHandDragBusy()) {
        schedulePumpRepaints();
    } else {
        pumpRepaints();
    }
}
function isCurrentRender(job) {
    return !job.cancelled && state.pdfDoc === job.doc && state.loadToken === job.loadToken &&
        renderGeneration === job.generation && state.scale === job.scale &&
        pageRenderJobs.get(job.pageNum) === job && job.wrapper.isConnected;
}
function clearPageTimer(pageNum) {
    const pending = renderTimers.get(pageNum);
    if (pending) clearTimeout(pending.id);
    renderTimers.delete(pageNum);
}
function cancelPageRendering(pageNum) {
    clearPageTimer(pageNum);
    const job = pageRenderJobs.get(pageNum);
    if (job) {
        job.cancelled = true;
        job.task?.cancel();
        job.textTask?.cancel();
        pageRenderJobs.delete(pageNum);
    }
    pumpRepaints();
}
function releasePage(pageNum, allowCache = true) {
    clearPageTimer(pageNum);
    detachPdfPage(pageNum, allowCache);
}
function resetPdfRendering() { if (typeof hideLinkPreview === 'function') hideLinkPreview(true);
    renderGeneration++;
    window.cancelPendingWheelZoom?.();
    clearTimeout(state.zoomEndTimer);
    if (repaintPumpFrame) { cancelAnimationFrame(repaintPumpFrame); repaintPumpFrame = 0; }
    state.isZooming = false;
    observer.disconnect();
    observer.takeRecords();
    for (const pageNum of [...renderTimers.keys()]) clearPageTimer(pageNum);
    for (const pageNum of [...pageRenderJobs.keys()]) cancelPageRendering(pageNum);
    for (const pageNum of [...pageWrappers.keys()]) releasePage(pageNum, false);
    for (const pageNum of [...cachedPdfPages.keys()]) evictCachedPdfPage(pageNum);
    for (const pageNum of [...hotPdfPages.keys()]) releaseHotPdfPage(pageNum);
    for (const pageNum of detachedArrowLayers.keys()) removeDetachedArrowLayer(pageNum);
    crossPageArrows.clear();
    cancelAnimationFrame(pdfWindowFrame);
    pdfWindowFrame = 0;
    lastPdfWindowScale = 0;
    lastPdfScrollTop = -1;
    lastPdfViewportHeight = -1;
    pdfTextCaches = new WeakMap();
    if (typeof pageTextVersions !== 'undefined') pageTextVersions.clear();
    renderedPageScales.clear();
    pageRenderFailures.clear();
    annotationPages.clear();
    state.pagesRendered.clear();
    pageWrappers.clear();
    if (state.firstPagePaint && !state.firstPagePaint.settled) {
        state.firstPagePaint.settled = true;
        state.firstPagePaint.resolve(false);
    }
    state.firstPagePaint = null;
}

function generatePageSkeletons(forceRebuild = false, skipDetachedArrows = false, knownWindowWidth = null) {
    if (forceRebuild) {
        resetPdfHeightIndex();
        els.pagesContainer.replaceChildren();
        els.pagesContainer.classList.add('pdf-virtual-pages');
    }
    layoutPdfWindow(skipDetachedArrows, knownWindowWidth);
}

function pageIntersectsRoot(wrapper, margin = 0) {
    const rect = wrapper.getBoundingClientRect();
    const root = els.container.getBoundingClientRect();
    return rect.bottom > root.top + els.container.clientTop - margin &&
        rect.top < root.top + els.container.clientTop + els.container.clientHeight + margin &&
        rect.right > root.left - margin && rect.left < root.right + margin;
}
function schedulePageRender(pageNum, delay = 150) {
    if (!state.pdfDoc || state.isZooming || isHandDragBusy()) return;
    if (state.pagesRendered.has(pageNum) && renderedPageScales.get(pageNum) === state.scale) return;
    const active = pageRenderJobs.get(pageNum);
    if (active && isCurrentRender(active)) return;
    const due = performance.now() + delay;
    const pending = renderTimers.get(pageNum);
    if (pending && pending.generation === renderGeneration && pending.due <= due) return;
    clearPageTimer(pageNum);
    const loadToken = state.loadToken;
    const generation = renderGeneration;
    const id = setTimeout(() => {
        renderTimers.delete(pageNum);
        if (state.loadToken !== loadToken || renderGeneration !== generation) return;
        if (isHandDragBusy()) return;
        const wrapper = document.getElementById(`page-wrapper-${pageNum}`);
        if (wrapper && pageIntersectsRoot(wrapper, PDF_PRELOAD_MARGIN)) renderPageHighQuality(pageNum);
    }, Math.max(0, due - performance.now()));
    renderTimers.set(pageNum, { id, due, generation });
}
const observer = new IntersectionObserver(() => {
    // 几何判断/挂载/回收统一在一个 rAF 中处理，忽略迟到的观察条目。
    queuePdfWindowRefresh();
}, { root: els.container, rootMargin: '1200px', threshold: 0.01 });

function refreshPdfRenderWindow(reclaim = false, knownMetrics = null) {
    if (!state.pdfDoc || !state.pageDimensions.length) return;
    const scrollTop = knownMetrics ? knownMetrics.scrollTop : els.container.scrollTop;
    const offsetTop = knownMetrics ? knownMetrics.offsetTop : els.pagesContainer.offsetTop;
    const clientHeight = knownMetrics ? knownMetrics.clientHeight : els.container.clientHeight;
    const viewTop = scrollTop - offsetTop;
    const viewBottom = viewTop + clientHeight;
    const dragging = isHandDragBusy();
    const zooming = Boolean(state.isZooming);
    const mountMargin = (zooming || dragging) ? ZOOM_MOUNT_MARGIN : PDF_PRELOAD_MARGIN;
    const first = pdfPageAtOffset(Math.max(0, viewTop - mountMargin));
    const last = pdfPageAtOffset(viewBottom + mountMargin);
    const near = pinnedPdfPages();
    for (let pageNum = first; pageNum <= last; pageNum++) near.add(pageNum);
    for (const pageNum of near) {
        const wrapper = ensurePdfPage(pageNum);
        if (!wrapper) continue;
        if (dragging || zooming) continue;
        schedulePageRender(pageNum, isPageInViewport(pageNum, viewTop, viewBottom) ? 0 : 150);
    }
    if (reclaim && !zooming && !dragging) {
        for (const pageNum of [...pageWrappers.keys()]) {
            if (!near.has(pageNum)) releasePage(pageNum);
        }
    }
    refreshDetachedArrows();
}
function beginPdfZoom() { if (typeof hideLinkPreview === 'function') hideLinkPreview(true);
    renderGeneration++;
    for (const pageNum of [...renderTimers.keys()]) clearPageTimer(pageNum);
    for (const pageNum of [...pageRenderJobs.keys()]) cancelPageRendering(pageNum);
    state.pagesRendered.clear();
}
function pausePdfWorkForHandDrag() {
    for (const pageNum of [...renderTimers.keys()]) clearPageTimer(pageNum);
    for (const [pageNum, job] of [...pageRenderJobs]) {
        const canvas = document.getElementById(`canvas-${pageNum}`);
        // 已有可读旧位图（如缩放重绘中）或非视口页：立刻让出主线程与 Worker 给抓手拖拽
        if ((canvas && canvas.width > 0) || !job.isVisible) {
            cancelPageRendering(pageNum);
        }
    }
}
function resumePdfWorkAfterHandDrag() {
    if (!state.pdfDoc || isHandDragBusy()) return;
    if (state.isZooming) {
        if (typeof window.settleZoomNowIfReady === 'function') {
            window.settleZoomNowIfReady();
        } else {
            refreshPdfRenderWindow(true);
        }
        return;
    }
    pumpRepaints();
    refreshPdfRenderWindow(true);
}
window.pausePdfWorkForHandDrag = pausePdfWorkForHandDrag;
window.resumePdfWorkAfterHandDrag = resumePdfWorkAfterHandDrag;

function renderPageHighQuality(pageNum, forceRender = false) {
    const doc = state.pdfDoc;
    const wrapper = ensurePdfPage(pageNum);
    if (!doc || !wrapper) return Promise.resolve(false);
    const active = pageRenderJobs.get(pageNum);
    if (!forceRender && active && isCurrentRender(active)) return active.promise;
    if (!forceRender && state.pagesRendered.has(pageNum) && renderedPageScales.get(pageNum) === state.scale) return Promise.resolve(true);
    cancelPageRendering(pageNum);
    const viewTop = els.container.scrollTop - els.pagesContainer.offsetTop;
    const viewBottom = viewTop + els.container.clientHeight;
    const isVisible = isPageInViewport(pageNum, viewTop, viewBottom);
    const job = { doc, wrapper, pageNum, scale: state.scale, loadToken: state.loadToken, generation: renderGeneration, cancelled: false, isVisible };
    pageRenderJobs.set(pageNum, job);
    job.promise = drawPdfPage(job);
    return job.promise;
}

async function drawPdfPage(job) {
    let page = null;
    let targetCanvas;
    let detached = false;
    try {
        page = await job.doc.getPage(job.pageNum);
        if (!isCurrentRender(job)) return false;
        const viewport = page.getViewport({ scale: job.scale });
        const { wrapper, pageNum } = job;
        const outputScale = Math.max(window.devicePixelRatio || 1, 2);
        const width = Math.floor(viewport.width * outputScale);
        const height = Math.floor(viewport.height * outputScale);
        const oldCanvas = document.getElementById(`canvas-${pageNum}`);
        detached = oldCanvas.width > 0 && oldCanvas.height > 0;
        const acquired = await new Promise(resolve => {
            repaintQueue.push({ job, detached, bytes: Math.max(1, width * height * 4), resolve });
            pumpRepaints();
        });
        if (!acquired || !isCurrentRender(job)) return false;
        // 修正异形页的逻辑保持不变，且只由当前文档/当前缩放写入。
        updatePdfPageDimensions(pageNum, viewport.width / job.scale, viewport.height / job.scale);
        setPdfStyle(wrapper, 'width', viewport.width + 'px');
        setPdfStyle(wrapper, 'height', viewport.height + 'px');
        setPdfStyle(oldCanvas, 'width', viewport.width + 'px');
        setPdfStyle(oldCanvas, 'height', viewport.height + 'px');
        targetCanvas = detached ? document.createElement('canvas') : oldCanvas;
        targetCanvas.width = width;
        targetCanvas.height = height;
        targetCanvas.style.width = viewport.width + 'px';
        targetCanvas.style.height = viewport.height + 'px';
        const task = page.render({ canvasContext: targetCanvas.getContext('2d'), viewport,
            transform: outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : null });
        job.task = task;
        await task.promise;
        if (!isCurrentRender(job)) return false;
        if (detached) {
            // 同一次 JS 执行内交换完整位图。旧画布直到这一刻都保持可见。
            targetCanvas.id = oldCanvas.id;
            targetCanvas.className = oldCanvas.className;
            oldCanvas.replaceWith(targetCanvas);
            oldCanvas.width = 0;
            oldCanvas.height = 0;
        }
        wrapper._pdfCompleteScale = 0;
        renderedPageScales.set(pageNum, job.scale);
        releaseRepaint(job, true);
        if (state.firstPagePaint && !state.firstPagePaint.settled && pageIntersectsRoot(wrapper)) {
            state.firstPagePaint.settled = true;
            state.firstPagePaint.resolve(true);
        }
        const annoView = wrapper._annotationView;
        if (!annoView || annoView._pdZooming || annoView.scale !== job.scale || annoView.width !== viewport.width || annoView.height !== viewport.height) {
            renderAnnotations(pageNum);
        }
        const textLayer = document.getElementById(`text-layer-${pageNum}`);
        const textVersion = typeof getPdfPageTextVersion === 'function' ? getPdfPageTextVersion(pageNum) : 0;
        const precisionKey = `${job.loadToken}:${pageNum}:${textVersion}`;
        const canReuseTextLayer = Boolean(
            typeof renderPrecisionTextLayer === 'function' &&
            textLayer &&
            textLayer._precisionKey === precisionKey
        );
        let textPromise = Promise.resolve();
        // 既有精确文本层沿用首次排版坐标。layoutPdfPage 已按比例同步几何，
        // 此处再改 --scale-factor 会使每个字词重新排版，并打断下一次交互。
        if (!canReuseTextLayer) {
            const textContent = await getPdfTextContent(job.doc, pageNum, page);
            if (!isCurrentRender(job)) return false;
            textLayer._pdfScale = job.scale;
            textLayer.style.transform = '';
            textLayer.style.width = viewport.width + 'px';
            textLayer.style.height = viewport.height + 'px';
            textLayer.style.setProperty('--scale-factor', job.scale);
            textLayer.replaceChildren();
            job.textTask = typeof renderPrecisionTextLayer === 'function'
                ? renderPrecisionTextLayer(page, textContent, textLayer, viewport)
                : pdfjsLib.renderTextLayer({ textContentSource: textContent, container: textLayer, viewport, textDivs: [] });
            textPromise = job.textTask.promise.then(() => {
                if (typeof renderPrecisionTextLayer === 'function' && isCurrentRender(job)) {
                    textLayer._precisionKey = precisionKey;
                }
            });
        }
        await Promise.all([textPromise, renderNativeLinks(page, pageNum, viewport, () => isCurrentRender(job), job.loadToken)]);
        if (isCurrentRender(job)) {
            // 位图换好后仍可能被抓手取消。文字和链接都就绪后才允许跳过后续补绘。
            state.pagesRendered.add(pageNum);
            pageRenderFailures.delete(pageNum);
            wrapper._pdfCompleteScale = job.scale;
            wrapper._pdfLayersScale = job.scale;
        }
        return isCurrentRender(job);
    } catch (error) {
        if (isCurrentRender(job) && error.name !== 'RenderingCancelledException' && error.name !== 'AbortException') {
            console.error('PDF 页面渲染失败:', job.pageNum, error);
            state.pagesRendered.delete(job.pageNum);
            renderedPageScales.delete(job.pageNum);
            const failure = pageRenderFailures.get(job.pageNum);
            const attempts = failure?.generation === job.generation ? failure.attempts : 0;
            pageRenderFailures.set(job.pageNum, { generation: job.generation, attempts: attempts + 1 });
            job.retry = attempts === 0;
            if (state.firstPagePaint && !state.firstPagePaint.settled) {
                state.firstPagePaint.settled = true;
                state.firstPagePaint.resolve(false);
            }
        }
        return false;
    } finally {
        // 已交换到 DOM 的画布绝不能释放；取消/失败时仅回收未展示的临时画布。
        if (detached && targetCanvas && !targetCanvas.isConnected) { targetCanvas.width = 0; targetCanvas.height = 0; }
        releaseRepaint(job, false);
        if (pageRenderJobs.get(job.pageNum) === job) pageRenderJobs.delete(job.pageNum);
        if (page) {
            if (state.pdfDoc === job.doc && state.loadToken === job.loadToken && job.wrapper.isConnected && pageWrappers.get(job.pageNum) === job.wrapper) {
                retainHotPdfPage(job.doc, job.pageNum, page);
            } else if (typeof cleanupPdfPageSafely === 'function') {
                cleanupPdfPageSafely(job.doc, job.pageNum, page, job);
            }
        }
        if (job.retry && !job.cancelled && state.loadToken === job.loadToken && renderGeneration === job.generation &&
            job.wrapper.isConnected && pageIntersectsRoot(job.wrapper, PDF_PRELOAD_MARGIN)) {
            schedulePageRender(job.pageNum, 150);
        }
    }
}

async function renderNativeLinks(page, pageNum, viewport, isCurrent, loadToken = state.loadToken) {
    const div = document.getElementById(`link-layer-${pageNum}`);
    if (!div) return;
    const linkKey = `${loadToken}:${pageNum}`;
    if (div._linksKey === linkKey) {
        div._pdfScale = viewport.scale;
        setPdfStyle(div, 'transform', '');
        setPdfStyle(div, 'width', viewport.width + 'px');
        setPdfStyle(div, 'height', viewport.height + 'px');
        if (div._linkCount > 0 && Array.isArray(div._linkItems)) {
            for (const item of div._linkItems) {
                const viewRect = viewport.convertToViewportRectangle(item.rect);
                item.element.style.left = Math.min(viewRect[0], viewRect[2]) + 'px';
                item.element.style.top = Math.min(viewRect[1], viewRect[3]) + 'px';
                item.element.style.width = Math.abs(viewRect[0] - viewRect[2]) + 'px';
                item.element.style.height = Math.abs(viewRect[1] - viewRect[3]) + 'px';
            }
        }
        return;
    }
    const annotations = await page.getAnnotations();
    if (!isCurrent()) return;
    const fragment = document.createDocumentFragment();
    const linkItems = [];
    for (const anno of annotations) {
        if (anno.subtype !== 'Link') continue;
        const { url, dest, rect } = anno;
        const element = document.createElement('a');
        const viewRect = viewport.convertToViewportRectangle(rect);
        element.style.left = Math.min(viewRect[0], viewRect[2]) + 'px';
        element.style.top = Math.min(viewRect[1], viewRect[3]) + 'px';
        element.style.width = Math.abs(viewRect[0] - viewRect[2]) + 'px';
        element.style.height = Math.abs(viewRect[1] - viewRect[3]) + 'px';
        if (url) {
            try {
                const parsedUrl = new URL(url, window.location.href);
                if (['http:', 'https:', 'mailto:'].includes(parsedUrl.protocol)) {
                    element.href = parsedUrl.href;
                    element.target = '_blank';
                    element.rel = 'noopener noreferrer';
                    element.title = `打开链接: ${parsedUrl.href}`;
                }
            } catch (_) {
                // 忽略格式非法的外部链接
            }
        }
        else if (dest) {
            element.href = '#'; const sourceInfo = { pageNum, rect }; if (typeof bindInternalLinkPreview === 'function') bindInternalLinkPreview(element, dest, sourceInfo);
            element.onclick = e => { e.preventDefault(); if (typeof hideLinkPreview === 'function') hideLinkPreview(true); navigateToDestination(dest, sourceInfo); };
        }
        fragment.appendChild(element);
        linkItems.push({ element, rect });
    }
    div._linksKey = linkKey;
    div._linkCount = linkItems.length;
    div._linkItems = linkItems;
    div._pdfScale = viewport.scale;
    div.style.transform = '';
    div.style.width = viewport.width + 'px';
    div.style.height = viewport.height + 'px';
    div.replaceChildren(fragment);
}
