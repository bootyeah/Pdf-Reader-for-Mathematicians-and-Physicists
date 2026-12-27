// 内嵌批注提取独立于 PDF.js 的绘制 worker；读取完成即释放原始字节。
function isAnnotationTable(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value) &&
        Object.entries(value).every(([key, list]) =>
            !(/^\d+$/.test(key) || key === 'snippets') ||
            (Array.isArray(list) && list.every(anno => anno && typeof anno === 'object' && anno.id != null)));
}
function isPageGridTable(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value) &&
        Object.entries(value).every(([key, entry]) =>
            !/^\d+$/.test(key) ||
            (entry && typeof entry === 'object' && Array.isArray(entry.items)));
}
const FP_CACHE_STORAGE_KEY = 'pdf_fp_cache_v1';
const FP_CACHE_MAX_ENTRIES = 256;
const annotationWorkers = new Map();
let _pdfLibLoadPromise = null;

function ensurePdfLibLoaded() {
    if (typeof PDFLib !== 'undefined') return Promise.resolve(PDFLib);
    if (_pdfLibLoadPromise) return _pdfLibLoadPromise;
    _pdfLibLoadPromise = new Promise((resolve, reject) => {
        const done = () => {
            if (typeof PDFLib !== 'undefined') {
                resolve(PDFLib);
            } else {
                _pdfLibLoadPromise = null;
                reject(new Error('PDF-Lib 加载失败'));
            }
        };
        const existing = document.querySelector('script[src*="pdf-lib"]');
        if (existing && document.readyState === 'loading') {
            const onReady = () => {
                existing.removeEventListener('load', onReady);
                existing.removeEventListener('error', onError);
                document.removeEventListener('DOMContentLoaded', onReady);
                done();
            };
            const onError = () => {
                existing.removeEventListener('load', onReady);
                existing.removeEventListener('error', onError);
                document.removeEventListener('DOMContentLoaded', onReady);
                _pdfLibLoadPromise = null;
                reject(new Error('PDF-Lib 脚本加载失败'));
            };
            existing.addEventListener('load', onReady, { once: true });
            existing.addEventListener('error', onError, { once: true });
            document.addEventListener('DOMContentLoaded', onReady, { once: true });
            return;
        }
        const script = document.createElement('script');
        script.src = existing?.getAttribute('src') || './lib/pdf-lib.min.js';
        script.onload = done;
        script.onerror = () => {
            _pdfLibLoadPromise = null;
            reject(new Error('PDF-Lib 脚本加载失败'));
        };
        document.head.appendChild(script);
    });
    return _pdfLibLoadPromise;
}
window.ensurePdfLibLoaded = ensurePdfLibLoaded;
let _sharedAnnoReqSeq = 0;
const _sharedAnnoPending = new Map(); // reqId -> { resolve, reject, kind, cancelled, startedAt }
let _fpCacheMem = null;
let _fpCacheLoadPromise = null;

function _loadFpCacheDict() {
    if (_fpCacheMem) return Promise.resolve(_fpCacheMem);
    if (_fpCacheLoadPromise) return _fpCacheLoadPromise;
    if (typeof localforage?.getItem !== 'function') {
        _fpCacheMem = {};
        return Promise.resolve(_fpCacheMem);
    }
    _fpCacheLoadPromise = localforage.getItem(FP_CACHE_STORAGE_KEY).then(raw => {
        _fpCacheMem = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? { ...raw } : {};
        return _fpCacheMem;
    }).catch(() => {
        _fpCacheMem = {};
        return _fpCacheMem;
    });
    return _fpCacheLoadPromise;
}

function _persistFpCacheEntry(sig, fp) {
    if (!sig || !/^[a-f0-9]{32}$/i.test(fp || '')) return;
    _loadFpCacheDict().then(dict => {
        const clean = fp.toLowerCase();
        if (dict[sig] === clean) return;
        delete dict[sig];
        dict[sig] = clean;
        const keys = Object.keys(dict);
        while (keys.length > FP_CACHE_MAX_ENTRIES) {
            delete dict[keys.shift()];
        }
        if (typeof localforage?.setItem === 'function') {
            localforage.setItem(FP_CACHE_STORAGE_KEY, { ...dict }).catch(() => {});
        }
    });
}

const annotationWorkerIdleTimers = new Map();
const ANNOTATION_WORKER_IDLE_MS = 45000;

function scheduleAnnotationWorkerIdleReap(kind, worker) {
    const prev = annotationWorkerIdleTimers.get(kind);
    if (prev) clearTimeout(prev);
    annotationWorkerIdleTimers.set(kind, setTimeout(() => {
        annotationWorkerIdleTimers.delete(kind);
        if (annotationWorkers.get(kind) !== worker) return;
        for (const task of _sharedAnnoPending.values()) {
            if (task.worker === worker) return;
        }
        annotationWorkers.delete(kind);
        try { worker.terminate(); } catch (_) {}
    }, ANNOTATION_WORKER_IDLE_MS));
}

function resetAnnotationWorker(worker, error) {
    if (!worker) return;
    for (const [kind, active] of annotationWorkers) {
        if (worker === active) {
            annotationWorkers.delete(kind);
            const t = annotationWorkerIdleTimers.get(kind);
            if (t) { clearTimeout(t); annotationWorkerIdleTimers.delete(kind); }
        }
    }
    worker.terminate();
    for (const [id, task] of _sharedAnnoPending) {
        if (task.worker !== worker) continue;
        clearTimeout(task.timeout);
        _sharedAnnoPending.delete(id);
        if (!task.cancelled) task.reject(error || new Error('批注任务已取消'));
    }
}

function annotationWorker(kind, cache) {
    const idleT = annotationWorkerIdleTimers.get(kind);
    if (idleT) { clearTimeout(idleT); annotationWorkerIdleTimers.delete(kind); }
    if (annotationWorkers.has(kind)) return annotationWorkers.get(kind);
    const url = './js/annotation-worker.js';
    const worker = new Worker(typeof readerAssetUrl === 'function' ? readerAssetUrl(url) : url);
    worker.onmessage = ({ data }) => {
        const entry = _sharedAnnoPending.get(data.reqId);
        if (!entry || entry.worker !== worker) return;
        clearTimeout(entry.timeout);
        _sharedAnnoPending.delete(data.reqId);
        scheduleAnnotationWorkerIdleReap(kind, worker);
        if (entry.cancelled) return;
        if (data.cacheEntry) _persistFpCacheEntry(data.cacheEntry.sig, data.cacheEntry.fp);
        if (data.error) entry.reject(new Error(data.error));
        else entry.resolve(data);
    };
    worker.onerror = worker.onmessageerror = event => {
        event.preventDefault?.();
        resetAnnotationWorker(worker, new Error(event.message || '批注 worker 执行失败'));
    };
    annotationWorkers.set(kind, worker);
    if (cache && Object.keys(cache).length) worker.postMessage({ action: 'seedCache', entries: cache });
    return worker;
}

async function runAnnotationWorkerTask(payload, { kind = 'read', onCancelRegister, loadToken } = {}) {
    if (typeof Worker !== 'function') throw new Error('当前环境不支持 Web Worker');
    const cache = kind === 'read' ? await _loadFpCacheDict() : null;
    if (loadToken !== undefined && state.loadToken !== loadToken) return {};
    // A cancelled promise does not interrupt PDF parsing. Recycle that worker
    // before dispatching a new read. Encoding has a separate lifetime.
    for (const task of _sharedAnnoPending.values()) {
        if (task.kind === kind && task.cancelled) resetAnnotationWorker(task.worker);
    }
    const worker = annotationWorker(kind, cache);
    return new Promise((resolve, reject) => {
        const reqId = ++_sharedAnnoReqSeq;
        const entry = { worker, resolve, reject, kind };
        entry.timeout = setTimeout(() => resetAnnotationWorker(worker, new DOMException('批注处理超时', 'TimeoutError')), kind === 'save' ? 180000 : 90000);
        _sharedAnnoPending.set(reqId, entry);
        onCancelRegister?.(() => {
            if (!_sharedAnnoPending.has(reqId) || entry.cancelled) return;
            entry.cancelled = true;
            clearTimeout(entry.timeout);
            entry.timeout = setTimeout(() => resetAnnotationWorker(worker), 180);
            resolve({});
        });
        try {
            worker.postMessage({ ...payload, reqId });
        } catch (error) {
            clearTimeout(entry.timeout);
            _sharedAnnoPending.delete(reqId);
            reject(error);
        }
    });
}
window.runAnnotationWorkerTask = runAnnotationWorkerTask;

async function readEmbeddedAnnotations(file, loadToken, includeIdentity = false) {
    // 1. 本地路径极速通道：后端直接读取尾部 xref / Info 与文件指纹缓存，免除百兆文件传输与全量解析
    if (file?.__localPath) {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 15000);
        let cancelled = false;
        const cancelLocal = () => {
            cancelled = true;
            controller.abort();
            if (state.cancelAnnotationRead === cancelLocal) state.cancelAnnotationRead = null;
        };
        state.cancelAnnotationRead = cancelLocal;
        try {
            const metaResp = await fetch('/api/pdf-meta?path=' + encodeURIComponent(file.__localPath), { signal: controller.signal });
            if (cancelled || state.loadToken !== loadToken) return {};
            if (metaResp.ok) {
                const meta = await metaResp.json();
                if (cancelled || state.loadToken !== loadToken) return {};
                if (file.__etag && meta.etag && file.__etag !== meta.etag) {
                    throw new DOMException('文件版本已变动，请重新打开。', 'InvalidStateError');
                }
                if (meta?.ok && (!includeIdentity || meta.complete)) {
                    if (meta.annotationError) console.warn('未读取到内嵌批注:', meta.annotationError);
                    if (state.cancelAnnotationRead === cancelLocal) state.cancelAnnotationRead = null;
                    return includeIdentity
                        ? {
                            annotations: meta.annotations || {},
                            pageGrids: meta.pageGrids || {},
                            annotationError: meta.annotationError,
                            fingerprint: meta.fingerprint || ''
                        }
                        : (meta.annotations || {});
                }
            }
        } catch (error) {
            if (cancelled || state.loadToken !== loadToken) return {};
            if (error.name === 'InvalidStateError') throw error;
        } finally {
            clearTimeout(timeout);
            if (state.cancelAnnotationRead === cancelLocal) state.cancelAnnotationRead = null;
        }
    }

    // 2. 常驻单例 Web Worker（内置尾部扫描与稀疏哈希缓存，仅首次未知文件按需加载 pdf-lib）
    if (typeof Worker === 'function') {
        let registeredCancel = null;
        try {
            const workerPayload = file?.__streamUrl
                ? { action: 'read', url: file.__streamUrl, expectedEtag: file.__etag, includeIdentity }
                : { action: 'read', file, includeIdentity };
            const data = await runAnnotationWorkerTask(workerPayload, {
                kind: 'read', loadToken,
                onCancelRegister: fn => {
                    registeredCancel = fn;
                    state.cancelAnnotationRead = fn;
                }
            });
            if (state.cancelAnnotationRead === registeredCancel) state.cancelAnnotationRead = null;
            if (!data || state.loadToken !== loadToken) return {};
            if (data.annotationError) console.warn('未读取到内嵌批注:', data.annotationError);
            if (file?.__localPath && data.fingerprint) {
                fetch('/api/pdf-meta', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ path: file.__localPath, expectedEtag: file.__etag, fingerprint: data.fingerprint })
                }).catch(() => {});
            }
            return includeIdentity ? data : (data.annotations || {});
        } catch (error) {
            if (state.cancelAnnotationRead === registeredCancel) state.cancelAnnotationRead = null;
            if (state.loadToken !== loadToken) return {};
            if (error.name === 'TimeoutError') throw error;
            console.warn('批注 worker 不可用，使用兼容读取:', error);
        }
    }
    if (state.loadToken !== loadToken) return {};
    // Worker 不可用时保留旧解析器；不额外 slice 整份文件，也不长期保留第二份数据。
    if (typeof PDFLib === 'undefined') {
        await ensurePdfLibLoaded();
        if (state.loadToken !== loadToken) return {};
    }
    const buffer = await file.arrayBuffer();
    if (state.loadToken !== loadToken) return {};
    const doc = await PDFLib.PDFDocument.load(buffer, { ignoreEncryption: true });
    if (state.loadToken !== loadToken) return {};
    const info = doc.getInfoDict();
    const readInfoEntryBytes = (keyName) => {
        let entry = info.get(PDFLib.PDFName.of(keyName));
        if (entry && typeof doc.context?.lookup === 'function') entry = doc.context.lookup(entry);
        if (!entry) return null;
        if (entry instanceof PDFLib.PDFHexString || (typeof entry.value === 'string' && /^[0-9a-fA-F\s]*$/.test(entry.value) && !(entry instanceof PDFLib.PDFString))) {
            const hex = entry.value.replace(/\s+/g, '');
            if (!hex) return new Uint8Array(0);
            const bytes = new Uint8Array(hex.length / 2);
            for (let i = 0; i < hex.length; i += 2) bytes[i / 2] = parseInt(hex.substring(i, i + 2), 16);
            return bytes;
        }
        if (typeof entry.asBytes === 'function') return entry.asBytes();
        return null;
    };
    const readInfoHexStr = (keyName) => {
        let entry = info.get(PDFLib.PDFName.of(keyName));
        if (entry && typeof doc.context?.lookup === 'function') entry = doc.context.lookup(entry);
        if (!entry) return '';
        if (typeof entry.value === 'string') return entry.value.replace(/\s+/g, '');
        if (typeof entry.decodeText === 'function') return entry.decodeText().trim();
        return '';
    };
    const fpRaw = readInfoHexStr('ReaderProFp');
    const fingerprint = includeIdentity
        ? (/^[a-f0-9]{32}$/i.test(fpRaw)
            ? fpRaw.toLowerCase()
            : await readerDocumentFingerprint(doc))
        : '';
    if (file?.__localPath && fingerprint) {
        fetch('/api/pdf-meta', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: file.__localPath, expectedEtag: file.__etag, fingerprint })
        }).catch(() => {});
    }
    let annotations = {};
    try {
        const bytes = readInfoEntryBytes('ReaderProAnnos');
        if (bytes && bytes.length) {
            annotations = JSON.parse(new TextDecoder().decode(bytes));
        }
    } catch (error) { console.warn('未读取到内嵌批注:', error); }
    let pageGrids = {};
    try {
        const bytes = readInfoEntryBytes('ReaderProGrids');
        if (bytes && bytes.length) {
            pageGrids = JSON.parse(new TextDecoder().decode(bytes));
        }
    } catch (_) {}
    return includeIdentity ? { annotations, pageGrids, fingerprint } : annotations;
}

function afterPdfPaint(firstPaint) {
    let deadline;
    return Promise.race([firstPaint, new Promise(resolve => {
        deadline = setTimeout(() => resolve(false), document.hidden ? 0 : 1200);
    })]).then(ok => {
        clearTimeout(deadline);
        if (!ok) return false;
        return new Promise(resolve => {
            let firstFrame, secondFrame;
            const done = () => { clearTimeout(timeout); cancelAnimationFrame(firstFrame); cancelAnimationFrame(secondFrame); resolve(true); };
            // 后台标签页也能完成恢复；前台为首个完成的画布留出一次实际绘制机会。
            const timeout = setTimeout(done, 100);
            firstFrame = requestAnimationFrame(() => { secondFrame = requestAnimationFrame(done); });
        });
    });
}

// 提取期间仍允许创建批注。把这期间的更改合入恢复的数据，并重建对应撤销增量，
// 防止迟到的恢复任务覆盖新批注，或一次撤销把原有批注一起删掉。
function applyAnnotationChanges(target, before, after) {
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
        if (JSON.stringify(before[key]) === JSON.stringify(after[key])) continue;
        if (/^\d+$/.test(key) && (Array.isArray(before[key]) || Array.isArray(after[key]))) {
            const prev = before[key] || [], next = after[key] || [];
            const previousById = new Map(prev.map(a => [a.id, a]));
            const ids = new Set(next.map(a => a.id));
            const deleted = new Set(prev.filter(a => !ids.has(a.id)).map(a => a.id));
            const list = (target[key] || []).filter(a => !deleted.has(a.id));
            const positions = new Map(list.map((a, i) => [a.id, i]));
            for (const anno of next) {
                const old = previousById.get(anno.id);
                if (JSON.stringify(old) === JSON.stringify(anno)) continue;
                const index = positions.get(anno.id);
                if (index === undefined) { positions.set(anno.id, list.length); list.push(anno); }
                else list[index] = anno;
            }
            target[key] = list;
        } else if (key === 'settings') {
            const settings = { ...target.settings };
            for (const name of new Set([...Object.keys(before.settings || {}), ...Object.keys(after.settings || {})])) {
                if (JSON.stringify(before.settings?.[name]) === JSON.stringify(after.settings?.[name])) continue;
                if (Object.prototype.hasOwnProperty.call(after.settings || {}, name)) settings[name] = after.settings[name];
                else delete settings[name];
            }
            target.settings = settings;
        } else if (Object.prototype.hasOwnProperty.call(after, key)) target[key] = after[key];
        else delete target[key];
    }
}
function restoreAnnotationsPreservingEdits(restored) {
    normalizeArrowAnchors(restored);
    // 常见路径没有恢复期间的编辑，直接接管数据，避免为大批注表做多次深拷贝。
    if (state.history.length === 1 && state.historyIndex === 0 && Object.keys(state.annotations).length === 0) {
        state.annotations = restored;
        initHistory();
        return;
    }
    const clone = value => JSON.parse(JSON.stringify(value));
    const originalHistory = state.history;
    const originalIndex = state.historyIndex;
    let early = originalHistory[0]?.type === 'FULL' ? JSON.parse(originalHistory[0].data) : {};
    let merged = clone(restored);
    applyAnnotationChanges(merged, {}, early);
    const history = [{ type: 'FULL', data: JSON.stringify(merged) }];
    let active = clone(merged), activeEarly = clone(early);
    for (let i = 1; i < originalHistory.length; i++) {
        const step = originalHistory[i];
        const next = step.type === 'FULL' ? JSON.parse(step.data) : clone(early);
        if (step.forward) {
            for (const key of Object.keys(step.forward)) {
                const parsed = JSON.parse(step.forward[key]);
                if (parsed === null && (key === 'mindmap' || key === 'settings')) delete next[key];
                else next[key] = parsed;
            }
        }
        const before = clone(merged);
        applyAnnotationChanges(merged, early, next);
        const backward = {}, forward = {};
        for (const key of new Set([...Object.keys(before), ...Object.keys(merged)])) {
            if (JSON.stringify(before[key]) === JSON.stringify(merged[key])) continue;
            const emptyVal = (key === 'mindmap' || key === 'settings') ? 'null' : '[]';
            backward[key] = before[key] === undefined ? emptyVal : JSON.stringify(before[key]);
            forward[key] = merged[key] === undefined ? emptyVal : JSON.stringify(merged[key]);
        }
        history.push({ type: 'DELTA', backward, forward });
        early = next;
        if (i === originalIndex) { active = clone(merged); activeEarly = clone(early); }
    }
    applyAnnotationChanges(active, activeEarly, state.annotations);
    state.annotations = active;
    state.history = history;
    state.historyIndex = Math.max(0, originalIndex);
    const discarded = Math.max(0, Math.min(state.historyIndex, state.history.length - 50));
    if (discarded) {
        state.history.splice(0, discarded);
        state.historyIndex -= discarded;
    }
}
