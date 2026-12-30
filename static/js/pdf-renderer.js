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
    return Boolean(state.handDrag?.isDragging && state.handDrag.moving);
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
    if (repaintQueue.length) {
        const top = els.container.scrollTop - els.pagesContainer.offsetTop;
        const bottom = top + els.container.clientHeight;
        const center = state.pageDimensions.length ? pdfPageAtOffset((top + bottom) / 2) : 0;
        for (const { job } of repaintQueue) {
            job.isVisible = isPageInViewport(job.pageNum, top, bottom);
            job.priority = job.pageNum === center ? 2 : Number(job.isVisible);
        }
    }
    if (repaintQueue.length > 1) {
        repaintQueue.sort((a, b) => {
            const visDiff = b.job.priority - a.job.priority;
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
        if ((dragPaused && !entry.job.preview) || (document.hidden && !entry.job.isVisible)) {
            i++;
            continue;
        }
        if (repaintCount >= 1) break;
        repaintQueue.splice(i, 1);
        repaintCount++;
        repaintBytes += entry.job.bytes || 0;
        // Pixel bytes are reserved only after the job reaches the head.
        entry.job.acquired = true;
        entry.resolve(true);
    }
}
let repaintPumpTimer;
function schedulePumpRepaints() {
    if (repaintQueue.length === 0 || repaintPumpFrame || isHandDragBusy()) return;
    const run = () => {
        clearTimeout(repaintPumpTimer);
        cancelAnimationFrame(repaintPumpFrame);
        repaintPumpFrame = 0;
        pumpRepaints();
    };
    repaintPumpFrame = requestAnimationFrame(run);
    clearTimeout(repaintPumpTimer);
    repaintPumpTimer = setTimeout(run, 80);
}
function releaseRepaint(job, deferPump = false) {
    if (!job.acquired) return;
    job.acquired = false;
    repaintCount--;
    repaintBytes -= job.bytes || 0;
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
    clearTimeout(contextRecoveryTimer);
    contextRecoveryTimer = 0;
    gpuContextLostPending = false;
    clearTimeout(repaintPumpTimer);
    cancelPdfDetail();
    els.pagesContainer.classList.remove('pdf-interacting');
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
    if (!state.isZooming && (gpuContextLostPending || isAnyVisiblePdfCanvasLost())) {
        schedulePdfContextRecovery(0);
    }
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
        if (dragging || zooming) {
            if (dragging && !pageRenderJobs.has(pageNum) && isPageInViewport(pageNum, viewTop, viewBottom)
                && !(wrapper._pdfCanvas || wrapper.querySelector('canvas.block'))?.width) renderPageHighQuality(pageNum, false, true);
            continue;
        }
        const visible = isPageInViewport(pageNum, viewTop, viewBottom);
        if (visible || !document.hidden) schedulePageRender(pageNum, visible ? 0 : 150);
    }
    if (reclaim || zooming || dragging) {
        for (const pageNum of [...pageWrappers.keys()]) {
            if (!near.has(pageNum) && (!(dragging || zooming) || pageNum < first - 1 || pageNum > last + 1)) releasePage(pageNum);
        }
    }
    refreshDetachedArrows({ scrollTop, offsetTop, clientHeight });
}
function beginPdfZoom() {
    cancelPdfDetail();
    if (typeof hideLinkPreview === 'function') hideLinkPreview(true);
    renderGeneration++;
    for (const pageNum of [...renderTimers.keys()]) clearPageTimer(pageNum);
    for (const pageNum of [...pageRenderJobs.keys()]) cancelPageRendering(pageNum);
    state.pagesRendered.clear();
}
function pausePdfWorkForHandDrag() {
    cancelPdfDetail();

    for (const pageNum of [...renderTimers.keys()]) clearPageTimer(pageNum);
    for (const [pageNum, job] of [...pageRenderJobs]) {
        const canvas = document.getElementById(`canvas-${pageNum}`);
        // 已有可读旧位图（如缩放重绘中）或非视口页：立刻让出主线程与 Worker 给抓手拖拽
        if ((canvas && canvas.width > 0) || !job.isVisible) {
            cancelPageRendering(pageNum);
        }
    }
}
function resumePdfWorkAfterHandDrag(options = {}) {
    if (!state.pdfDoc || isHandDragBusy()) return;
    if (!state.isZooming) els.pagesContainer.classList.remove('pdf-interacting');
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
    // 拖拽未松手前的短暂停顿不重建高清细节层，避免极慢拖拽时 detail 画布反复创建/销毁导致页面闪动
    if (!options.midDrag && !state.handDrag?.isDragging) {
        schedulePdfDetail();
    }
}
window.pausePdfWorkForHandDrag = pausePdfWorkForHandDrag;
window.resumePdfWorkAfterHandDrag = resumePdfWorkAfterHandDrag;

function renderPageHighQuality(pageNum, forceRender = false, preview = false) {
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
    const job = { doc, wrapper, pageNum, preview, forceRender, scale: state.scale, loadToken: state.loadToken, generation: renderGeneration, cancelled: false, isVisible };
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

        const oldCanvas = wrapper._pdfCanvas?.isConnected ? wrapper._pdfCanvas : document.getElementById(`canvas-${pageNum}`);
        const oldLost = Boolean(oldCanvas._pdfForceReplace || oldCanvas._pdfContextLost || oldCanvas._ctx2d?.isContextLost?.());
        detached = (oldCanvas.width > 0 && oldCanvas.height > 0) || oldLost;
        const acquired = await new Promise(resolve => {
            repaintQueue.push({ job, resolve });
            pumpRepaints();
        });
        if (!acquired || !isCurrentRender(job)) return false;
        // 修正异形页的逻辑保持不变，且只由当前文档/当前缩放写入。
        updatePdfPageDimensions(pageNum, viewport.width / job.scale, viewport.height / job.scale);
        setPdfStyle(wrapper, 'width', viewport.width + 'px');
        setPdfStyle(wrapper, 'height', viewport.height + 'px');
        setPdfStyle(oldCanvas, 'width', viewport.width + 'px');
        setPdfStyle(oldCanvas, 'height', viewport.height + 'px');
        // 抓手可能只取消了文字或链接的构建。复用同一轮已完成的清晰位图，
        // 不复用预览、失败任务、旧缩放、丢失上下文或显式要求重绘的页面。
        const resumeLayers = detached && !oldLost && !job.forceRender && !job.preview &&
            oldCanvas._pdfPaintGeneration === job.generation && renderedPageScales.get(pageNum) === job.scale;
        if (!resumeLayers) {
            targetCanvas = detached ? document.createElement('canvas') : oldCanvas;
            const outputScale = pdfBitmapBudget.allocate(targetCanvas, viewport,
                job.preview ? 1 : Math.max(window.devicePixelRatio || 1, 2),
                job.preview ? 4 : 64, job.isVisible ? 0 : 72, job.isVisible ? queuePdfWindowRefresh : null);
            if (!outputScale) return false;
            targetCanvas.style.width = viewport.width + 'px';
            targetCanvas.style.height = viewport.height + 'px';
            const targetCtx = targetCanvas.getContext('2d');
            targetCanvas._ctx2d = targetCtx;
            if (!targetCtx || targetCtx.isContextLost?.()) {
                targetCanvas._pdfContextLost = true;
                schedulePdfContextRecovery(160);
                return false;
            }
            const task = page.render({ canvasContext: targetCtx, viewport,
                transform: outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : null });
            job.task = task;
            await task.promise;
            if (!isCurrentRender(job)) return false;
            if (targetCtx.isContextLost?.()) {
                targetCanvas._pdfContextLost = true;
                schedulePdfContextRecovery(160);
                return false;
            }
            targetCanvas._pdfContextLost = false;
            targetCanvas._pdfForceReplace = false;
            if (detached) {
                // 同一次 JS 执行内交换完整位图。旧画布直到这一刻都保持可见。
                targetCanvas.id = oldCanvas.id;
                targetCanvas.className = oldCanvas.className;
                oldCanvas.replaceWith(targetCanvas);
                wrapper._pdfCanvas = targetCanvas;
                pdfBitmapBudget.release(oldCanvas);
            } else {
                wrapper._pdfCanvas = targetCanvas;
            }
            if (job.preview) renderedPageScales.delete(pageNum);
            else {
                targetCanvas._pdfPaintGeneration = job.generation;
                renderedPageScales.set(pageNum, job.scale);
            }
        }
        state.pagesRendered.delete(pageNum);
        wrapper._pdfCompleteScale = 0;
        job.painted = true;
        releaseRepaint(job, true);
        if (state.firstPagePaint && !state.firstPagePaint.settled && pageIntersectsRoot(wrapper)) {
            state.firstPagePaint.settled = true;
            state.firstPagePaint.resolve(true);
        }
        if (job.preview) return true;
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
                ? renderPrecisionTextLayer(page, textContent, textLayer, viewport, job.priority)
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
        if (targetCanvas && !job.painted) pdfBitmapBudget.release(targetCanvas);
        releaseRepaint(job, false);
        if (pageRenderJobs.get(job.pageNum) === job) pageRenderJobs.delete(job.pageNum);
        if (page) {
            if (state.pdfDoc === job.doc && state.loadToken === job.loadToken && job.wrapper.isConnected && pageWrappers.get(job.pageNum) === job.wrapper) {
                retainHotPdfPage(job.doc, job.pageNum, page);
            } else if (typeof cleanupPdfPageSafely === 'function') {
                cleanupPdfPageSafely(job.doc, job.pageNum, page, job);
            }
        }
        if (!job.cancelled && job.wrapper.isConnected && state.loadToken === job.loadToken) {
            if (job.preview && !isHandDragBusy()) schedulePageRender(job.pageNum, 0);
            else if (job.painted && job.isVisible) schedulePdfDetail();
        }
        if (job.retry && !job.cancelled && state.loadToken === job.loadToken && renderGeneration === job.generation &&
            job.wrapper.isConnected && pageIntersectsRoot(job.wrapper, PDF_PRELOAD_MARGIN)) {
            schedulePageRender(job.pageNum, 150);
        }
    }
}


// At extreme zoom keep a bounded full-page preview and one sharp viewport
// patch. The text, links and annotations continue to use PDF coordinates.
let pdfDetail = null;
let detailTimer;
function cancelPdfDetail(pageNum) {
    if (pageNum != null && pdfDetail?.pageNum !== pageNum) return;
    clearTimeout(detailTimer);
    if (!pdfDetail) return;
    const { canvas, task } = pdfDetail;
    pdfDetail = null;
    if (task) task.cancel();
    else pdfBitmapBudget.release(canvas);
    canvas.remove();
}
function schedulePdfDetail() {
    clearTimeout(detailTimer);
    if (document.hidden || state.isZooming || isHandDragBusy() || state.handDrag?.isDragging) return;
    detailTimer = setTimeout(async () => {
        if (!state.pdfDoc || document.hidden || state.isZooming || isHandDragBusy() || state.handDrag?.isDragging) return;
        const doc = state.pdfDoc;
        const token = state.loadToken;
        const targetScale = state.scale;
        const pageNum = pdfPageAtOffset(els.container.scrollTop - els.pagesContainer.offsetTop + els.container.clientHeight / 2);
        const wrapper = pageWrappers.get(pageNum);
        if (!wrapper || wrapper._pdfCompleteScale !== targetScale) return;
        let page = hotPdfPages.get(pageNum)?.page;
        if (!page) {
            try {
                page = await doc.getPage(pageNum);
            } catch (_) {
                return;
            }
            if (state.pdfDoc !== doc || state.loadToken !== token || state.scale !== targetScale ||
                document.hidden || state.isZooming || isHandDragBusy() ||
                !wrapper.isConnected || pageWrappers.get(pageNum) !== wrapper ||
                wrapper._pdfCompleteScale !== targetScale) {
                return;
            }
            retainHotPdfPage(doc, pageNum, page);
        }
        const view = els.container.getBoundingClientRect();
        const rect = wrapper.getBoundingClientRect();
        const dpr = Math.max(2, devicePixelRatio || 1);
        const base = wrapper._pdfCanvas || wrapper.querySelector('canvas.block');
        if (!base || base._pdfContextLost || base._ctx2d?.isContextLost?.()) return;
        if (base.width >= rect.width * dpr - 1) return;
        const x = Math.max(0, Math.floor(view.left - rect.left - 48));
        const y = Math.max(0, Math.floor(view.top - rect.top - 48));
        const width = Math.min(rect.width - x, view.width + 96);
        const height = Math.min(rect.height - y, view.height + 96);
        if (width < 1 || height < 1) return;
        const key = [pageNum, state.scale, x, y, width, height].join(':');
        if (pdfDetail?.key === key) return;
        cancelPdfDetail();
        const canvas = document.createElement('canvas');
        const ratio = pdfBitmapBudget.allocate(canvas, { width, height }, dpr, 24, 16);
        if (ratio <= base.width / rect.width) return pdfBitmapBudget.release(canvas);
        const detail = pdfDetail = { key, canvas, pageNum };
        canvas.className = 'pdf-page-detail';
        canvas.style.cssText = 'left:' + x + 'px;top:' + y + 'px;width:' + width + 'px;height:' + height + 'px';
        try {
            const detailCtx = canvas.getContext('2d');
            canvas._ctx2d = detailCtx;
            if (!detailCtx || detailCtx.isContextLost?.()) return;
            detail.task = page.render({ canvasContext: detailCtx,
                viewport: page.getViewport({ scale: state.scale }),
                transform: [ratio, 0, 0, ratio, -x * ratio, -y * ratio] });
            await detail.task.promise;
            detail.task = null;
            if (pdfDetail === detail && base.isConnected && !detailCtx.isContextLost?.()) base.after(canvas);
        } catch (error) {
            if (pdfDetail === detail) console.warn('视口高清补绘失败', error);
        } finally {
            if (!canvas.isConnected) {
                pdfBitmapBudget.release(canvas);
                if (pdfDetail === detail) pdfDetail = null;
            }
        }
    }, 135);
}
els.container.addEventListener('scroll', schedulePdfDetail, { passive: true });

// GPU 进程崩溃/重启（如显存压力、驱动 TDR、休眠唤醒）会清空全部硬件加速 2D Canvas 的位图，
// 但 DOM/SVG 批注仍可见，导致页面出现“黑屏闪一下后 PDF 正文变白直到缩放才恢复”。
// 这里统一捕获 contextlost / contextrestored 及静默上下文失效并自动无感重绘。
let contextRecoveryTimer = 0;
let contextRecoveryAttempts = 0;
let gpuContextLostPending = false;

function invalidatePdfCanvasesAfterContextLoss(markUnhandled = false) {
    cancelPdfDetail();
    for (const n of [...cachedPdfPages.keys()]) evictCachedPdfPage(n);
    for (const [pageNum, wrapper] of pageWrappers) {
        const canvas = wrapper._pdfCanvas || wrapper.querySelector('canvas.block');
        if (canvas) {
            canvas._pdfPaintGeneration = 0;
            canvas._pdfForceReplace = true;
            canvas._pdfContextLost = markUnhandled;
            pdfBitmapBudget.release(canvas);
        }
        wrapper._pdfCompleteScale = 0;
        state.pagesRendered.delete(pageNum);
        renderedPageScales.delete(pageNum);
        pageRenderFailures.delete(pageNum);
    }
    for (const pageNum of [...renderTimers.keys()]) clearPageTimer(pageNum);
    for (const pageNum of [...pageRenderJobs.keys()]) cancelPageRendering(pageNum);
}

function isAnyVisiblePdfCanvasLost() {
    for (const wrapper of pageWrappers.values()) {
        const canvas = wrapper._pdfCanvas || wrapper.querySelector('canvas.block');
        if (!canvas || canvas._pdfForceReplace) continue;
        if (canvas._pdfContextLost) return true;
        if (canvas.width > 0 && canvas.height > 0 && canvas._ctx2d?.isContextLost?.()) return true;
    }
    return false;
}

function recoverCanvasesAfterContextLoss() {
    contextRecoveryTimer = 0;
    if (document.hidden) return;
    // 若 GPU 进程仍在重启中，新建 1x1 探针画布仍会报告上下文丢失；短退避重试直到恢复。
    const probe = document.createElement('canvas');
    probe.width = probe.height = 1;
    const probeCtx = probe.getContext('2d');
    const stillLost = !probeCtx || Boolean(probeCtx.isContextLost?.());
    probe.width = probe.height = 0;
    if (stillLost) {
        if (contextRecoveryAttempts < 12) {
            contextRecoveryAttempts++;
            schedulePdfContextRecovery(Math.min(1000, 140 * contextRecoveryAttempts));
        }
        return;
    }
    gpuContextLostPending = false;
    contextRecoveryAttempts = 0;
    window.PhoneHandwriting?.invalidateAllCaches?.();
    if (state.pdfDoc && state.pageDimensions.length) {
        renderGeneration++;
        invalidatePdfCanvasesAfterContextLoss(false);
        if (state.isZooming && !isHandDragBusy()) {
            window.settleZoomNowIfReady?.();
        } else {
            pumpRepaints();
            refreshPdfRenderWindow(true);
            schedulePdfDetail();
        }
    }
    window.SidecarHandwriting?.redrawAllVisible?.();
    window.HandwritingWhiteboard?.redraw?.();
    window.CompanionPdf?.recoverCanvases?.();
}

function schedulePdfContextRecovery(delay = 120) {
    gpuContextLostPending = true;
    clearTimeout(contextRecoveryTimer);
    contextRecoveryTimer = setTimeout(recoverCanvasesAfterContextLoss, delay);
}

document.addEventListener('contextlost', (e) => {
    if (!(e.target instanceof HTMLCanvasElement)) return;
    if (typeof e.preventDefault === 'function') e.preventDefault();
    e.target._pdfContextLost = true;
    contextRecoveryAttempts = 0;
    window.PhoneHandwriting?.invalidateAllCaches?.();
    if (state.pdfDoc && state.pageDimensions.length) {
        invalidatePdfCanvasesAfterContextLoss(true);
    }
    schedulePdfContextRecovery(180);
}, true);

document.addEventListener('contextrestored', (e) => {
    if (!(e.target instanceof HTMLCanvasElement)) return;
    e.target._pdfContextLost = false;
    contextRecoveryAttempts = 0;
    schedulePdfContextRecovery(40);
}, true);

window.recoverPdfCanvases = recoverCanvasesAfterContextLoss;

function resumeVisiblePdf() {
    if (!state.pdfDoc || document.hidden || !state.pageDimensions.length) return;
    if (gpuContextLostPending || isAnyVisiblePdfCanvasLost()) {
        recoverCanvasesAfterContextLoss();
        return;
    }
    if (state.isZooming && !isHandDragBusy()) window.settleZoomNowIfReady?.();
    pumpRepaints();
    refreshPdfRenderWindow(true);
    schedulePdfDetail();
}
window.addEventListener('focus', resumeVisiblePdf);
document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
        cancelPdfDetail();
        for (const pageNum of [...renderTimers.keys()]) clearPageTimer(pageNum);
        for (const [n, job] of [...pageRenderJobs]) if (!job.isVisible) cancelPageRendering(n);
        for (const n of [...cachedPdfPages.keys()]) evictCachedPdfPage(n);
    } else resumeVisiblePdf();
});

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
