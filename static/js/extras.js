(() => {
const annoSearchInput = document.getElementById('anno-search-input');
if (annoSearchInput) {
    // 换成防抖函数，防止打字太快卡死
    annoSearchInput.addEventListener('input', debouncedUpdateSidebar); 
}

els.saveStatusBtn.addEventListener('click', performSave);

const spaceSaveToggle = document.getElementById('space-save-toggle');
spaceSaveToggle?.addEventListener('click', (e) => {
    const enabled = spaceSaveToggle.getAttribute('aria-pressed') !== 'true';
    spaceSaveToggle.setAttribute('aria-pressed', String(enabled));
    spaceSaveToggle.title = enabled
        ? '空格：保存（有未保存修改时）+ 抓手；点击关闭空格保存'
        : '空格：仅抓手；点击启用空格保存';
    if (e.detail > 0) spaceSaveToggle.blur();
});
spaceSaveToggle?.addEventListener('keydown', (e) => {
    // 保留按钮自身的空格激活，避免同时触发阅读器的抓手/保存。
    if (e.code === 'Space' || e.key === ' ' || e.key === 'Spacebar') e.stopPropagation();
});

const _readerShutdownChannel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('reader_shutdown_bus') : null;

let _readerClosingToken = '';
let _readerExitRequested = false;

function _newShutdownToken() {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

async function _requestServerShutdown(token) {
    const body = JSON.stringify({ token });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1000);
    try {
        const response = await fetch('/api/shutdown', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body, keepalive: true, signal: controller.signal
        });
        if (response.ok) return;
    } catch (_) {} finally { clearTimeout(timer); }
    try {
        navigator.sendBeacon?.('/api/shutdown', new Blob([body], { type: 'application/json' }));
    } catch (_) {}
}

function _broadcastShutdown(token, action, ok) {
    const message = { action, token, sender: tabId, ok };
    try { _readerShutdownChannel?.postMessage(message); } catch (_) {}
    try { localStorage.setItem('reader_app_shutdown_trigger', JSON.stringify(message)); } catch (_) {}
    // postMessage also reaches same-origin children without BroadcastChannel.
    pruneReaderWindows();
    for (const child of window._readerChildWindows || []) {
        try { if (child && !child.closed) child.postMessage(message, location.origin); } catch (_) {}
    }
    try {
        if (window.opener && !window.opener.closed) window.opener.postMessage(message, location.origin);
    } catch (_) {}
}

function _markReaderClosing(token) {
    if (!/^[a-f0-9]{32}$/.test(token || '') || _readerClosingToken) return false;
    _readerClosingToken = token;
    // Native browser window titles include this exact marker plus the browser suffix.
    // Keep it until the backend's 2.8-second shutdown deadline has passed.
    document.title = 'PDF Reader Pro - Closing ' + token;
    if (els.closeAppBtn) {
        els.closeAppBtn.disabled = true;
        els.closeAppBtn.innerHTML = '<i class="ph ph-spinner text-[20px] animate-spin text-red-500"></i>';
    }
    return true;
}

function _closeCurrentReaderTab() {
    try { window.close(); } catch (_) {}
    setTimeout(() => {
        try { window.close(); } catch (_) {}
        if (!window.closed && document.body) {
            document.body.innerHTML = '<div style="display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;background:#f9fafb;color:#6b7280;font-family:sans-serif;"><div style="font-size:18px;font-weight:600;margin-bottom:8px;">阅读器退出请求已发送</div><div style="font-size:13px;">浏览器未允许自动关闭此标签页，请按 Ctrl+W 关闭。</div></div>';
            document.title = 'PDF 阅读器 - 已退出';
        }
    }, 4000);
}

// A held Web Lock records a live tab even if its timers are throttled.
const tabId = _newShutdownToken();
window.readerWindowId = tabId;
const tabLockPrefix = 'reader-window:';
let releaseRegistration;
function registerReader() {
    if (!navigator.locks) return;
    navigator.locks.request(tabLockPrefix + tabId, () => new Promise(resolve => {
        releaseRegistration = resolve;
    })).catch(() => {});
}
registerReader();
window.addEventListener('pageshow', e => { if (e.persisted) registerReader(); });
// A tab closed with Ctrl+W cannot wait for asynchronous IndexedDB writes.
// Ask the browser to guard only the interval in which edits are still volatile.
window.addEventListener('beforeunload', event => {
    if (_readerClosingToken) return;
    if (state.pdfDoc) commitEditors();
    if (state.isSaving || failedDrafts.size || (state.unsavedChanges &&
        (annotationStorageWrites.size || pageGridStorageWrites.size))) {
        event.preventDefault();
        event.returnValue = '';
    }
});
window.addEventListener('pagehide', () => {
    releaseRegistration?.();
    if (!_readerClosingToken && state.pdfDoc) {
        commitEditors();
        if (state.unsavedChanges) saveAnnotationsToStorage();
        if (state.pageGridsDirty) savePageGridsToStorage();
    }
});

let preparation = null;
window.readerExitPending = () => Boolean(preparation || _readerClosingToken);
function commitEditors() {
    if (state.isEditingNote) commitNoteEdit();
    window.MindMap?.commitActiveEdit?.();
    if (state.resizingText) finishTextResize();
}

function cancelPreparation(token) {
    if (preparation?.token !== token || _readerClosingToken) return;
    clearTimeout(preparation.expiry);
    document.body.inert = preparation.wasInert;
    preparation = null;
    _readerExitRequested = false;
    if (els.closeAppBtn) els.closeAppBtn.disabled = false;
}

async function prepareForExit(record) {
    commitEditors();
    document.body.inert = true;
    // 开始退出时的保存可能在枚举窗口的间隙结束，也要核对它的结果。
    const writes = await Promise.all([record.activeSave, flushPendingSpaceSave(), _activeSavePromise]);
    if (writes.includes(false)) throw new Error('PDF 写入未完成，已取消退出。请核对后重试。');
    if (state.isSaving) throw new Error('有窗口正在保存。');
    if (state.pdfDoc && state.annotationsLoading) await state.annotationsReady;
    if (preparation !== record) return false;
    const saved = await Promise.all([saveAnnotationsToStorage(), savePageGridsToStorage()]);
    if (saved.includes(false) || !await flushDraftWrites()) throw new Error('草稿保存失败或存在版本冲突。');
    if (typeof CloudSync !== 'undefined') {
        await Promise.race([CloudSync.flushQueue(), new Promise(resolve => setTimeout(resolve, 8000))]);
    }
    return preparation === record && !state.isSaving;
}

function startPreparation(token) {
    const record = { token, activeSave: _activeSavePromise, wasInert: document.body.inert, waiting: new Set(), replies: new Map() };
    preparation = record;
    record.expiry = setTimeout(() => cancelPreparation(token), 30000);
    return record;
}

async function handleShutdownMessage(message) {
    const { action, token, sender, ok } = message || {};
    if (!/^[a-f0-9]{32}$/.test(token || '') || !sender || sender === tabId || _readerClosingToken) return;
    if (action === 'EXIT_PREPARE') {
        if (preparation?.token === token) return;
        if (preparation) return _broadcastShutdown(token, 'EXIT_READY', false);
        const record = startPreparation(token);
        _broadcastShutdown(token, 'EXIT_PRESENT');
        try { record.ready = await prepareForExit(record); }
        catch (error) { console.warn('准备退出失败', error); }
        if (preparation === record) _broadcastShutdown(token, 'EXIT_READY', !!record.ready);
        return;
    }
    if (preparation?.token !== token) return;
    if (action === 'EXIT_CANCEL') return cancelPreparation(token);
    if (action === 'EXIT_PRESENT') preparation.waiting.add(sender);
    if (action === 'EXIT_READY') preparation.replies.set(sender, ok);
    if (action === 'APP_SHUTDOWN' && preparation.ready && _markReaderClosing(token)) {
        window.PhoneHandwriting?.stop?.();
        _closeCurrentReaderTab();
    }
}

if (_readerShutdownChannel) _readerShutdownChannel.onmessage = e => handleShutdownMessage(e.data);
window.addEventListener('storage', e => {
    if (e.key !== 'reader_app_shutdown_trigger') return;
    try { handleShutdownMessage(JSON.parse(e.newValue)); } catch (_) {}
});
window.addEventListener('message', e => {
    if (e.origin === location.origin) handleShutdownMessage(e.data);
});

async function closeAppAndServer() {
    if (preparation || _readerClosingToken || _readerExitRequested) return;
    if (state.isSaving && !_activeSavePromise) return alert('正在保存，请等保存完成后再关闭。');
    commitEditors();
    if (state.unsavedChanges && !confirm('检测到未保存的修改，保留本地草稿并退出所有阅读器窗口？')) return;
    _readerExitRequested = true;
    if (els.closeAppBtn) els.closeAppBtn.disabled = true;
    const token = _newShutdownToken();
    const record = startPreparation(token);
    const deadline = Date.now() + 20000;
    const timeoutMessage = '部分窗口没有确认草稿保存成功，已取消退出。请检查其他阅读器窗口后重试。';
    let timer;
    try {
        async function findPeers() {
            if (!navigator.locks?.query) return;
            for (const lock of (await navigator.locks.query()).held) {
                if (lock.name.startsWith(tabLockPrefix) && lock.name !== tabLockPrefix + tabId) {
                    record.waiting.add(lock.name.slice(tabLockPrefix.length));
                }
            }
        }
        await findPeers();
        _broadcastShutdown(token, 'EXIT_PREPARE');
        const ownReady = await Promise.race([prepareForExit(record), new Promise(resolve => {
            timer = setTimeout(() => resolve(false), 20000);
        })]);
        if (!ownReady) throw new Error(timeoutMessage);
        await new Promise(resolve => setTimeout(resolve, navigator.locks ? 80 : 500));
        await findPeers();
        while (true) {
            if (preparation !== record || Date.now() > deadline || [...record.replies.values()].includes(false)) {
                throw new Error(timeoutMessage);
            }
            if ([...record.waiting].every(id => record.replies.get(id))) break;
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        if (!_markReaderClosing(token)) return;
        _broadcastShutdown(token, 'APP_SHUTDOWN');
        window.PhoneHandwriting?.stop?.();
        await _requestServerShutdown(token);
        _closeCurrentReaderTab();
    } catch (error) {
        _broadcastShutdown(token, 'EXIT_CANCEL');
        cancelPreparation(token);
        alert(error.message || timeoutMessage);
    } finally {
        clearTimeout(timer);
    }
}

if (els.closeAppBtn) {
    els.closeAppBtn.addEventListener('click', e => {
        e.stopPropagation();
        closeAppAndServer();
    });
}

async function verifyPermission(fileHandle) {
    const options = { mode: 'readwrite' };
    // 1. 检查是否已经拥有权限 (如果之前允许过，直接返回 true)
    if ((await fileHandle.queryPermission(options)) === 'granted') {
        return true;
    }
    // 2. 如果没有权限，立刻趁着用户的“点击动作”还没过期，弹出系统授权框
    if ((await fileHandle.requestPermission(options)) === 'granted') {
        return true;
    }
    return false; // 用户点击了拒绝
}

let _spaceSaveTimer = null;
let _spaceSaveLoadToken = 0;

function cancelPendingSpaceSave() {
    if (_spaceSaveTimer !== null) {
        clearTimeout(_spaceSaveTimer);
        _spaceSaveTimer = null;
    }
}
window.cancelPendingSpaceSave = cancelPendingSpaceSave;

function scheduleSpaceSave(delayMs = 450) {
    if (!state.pdfDoc || !state.unsavedChanges) return;
    // 编辑动作已写入 IndexedDB。这里只登记一次保存意图，页码、批注和分格
    // 统一由 performSave 在交互结束后快照，避免空格首帧再复制整本批注。
    cancelPendingSpaceSave();
    const expectedToken = state.loadToken;
    _spaceSaveLoadToken = expectedToken;
    const tick = () => {
        _spaceSaveTimer = null;
        if (state.loadToken !== expectedToken || !state.pdfDoc || !state.unsavedChanges) return;
        // 用户仍在按住鼠标拖拽平移视口、按住空格或缩放时延后物理写盘，避免抢占交互帧率
        if (state.handDrag?.isDragging || state.handDrag?.isSpaceDown || state.isZooming) {
            _spaceSaveTimer = setTimeout(tick, 220);
            return;
        }
        performSave();
    };
    _spaceSaveTimer = setTimeout(tick, delayMs);
}

async function flushPendingSpaceSave() {
    if (_spaceSaveTimer === null) return;
    const expectedToken = _spaceSaveLoadToken;
    cancelPendingSpaceSave();
    if (state.loadToken === expectedToken && state.pdfDoc && state.unsavedChanges) {
        return performSave();
    }
}
window.flushPendingSpaceSave = flushPendingSpaceSave;

// 🛡️ 保存重入闸门：大文件编码 + 写盘需要数秒，期间保存按钮 / Ctrl+S / 空格 都可能再次触发，
//    两个保存并发会对同一份 PDF 做两次「截断 + 写入」，足以写坏你唯一的那份文件。
let _activeSavePromise = null;
let queuedSaveToken = null;
function performSave() {
    cancelPendingSpaceSave();
    if (!state.pdfDoc) return;
    if (_activeSavePromise) {
        queuedSaveToken = state.loadToken;
        return _activeSavePromise;
    }
    if (state.isSaving) return;
    state.isSaving = true;
    els.saveStatusBtn.disabled = true;
    _activeSavePromise = drainSaveRequests(state.loadToken);
    return _activeSavePromise;
}

async function drainSaveRequests(token) {
    try {
        let saved = false;
        do {
            const currentToken = token;
            queuedSaveToken = null;
            try {
                saved = await saveDocumentSnapshot(currentToken);
            } catch (error) {
                saved = false;
                console.error('保存任务失败', error);
                if (state.loadToken === currentToken) alert('保存没有完成，请重试。' + error.message);
            }
            token = queuedSaveToken;
        } while (token != null && state.loadToken === token && state.pdfDoc && state.unsavedChanges);
        return saved === true;
    } finally {
        _activeSavePromise = null;
        state.isSaving = false;
        els.saveStatusBtn.disabled = !state.pdfDoc;
    }
}

async function saveDocumentSnapshot(saveLoadToken) {
    window.MindMap?.commitActiveEdit?.();
    await state.annotationsReady;
    if (state.loadToken !== saveLoadToken) return;
    window.MindMap?.commitActiveEdit?.();
    if (state.isEditingNote) {
        const anno = commitNoteEdit();
        if (anno) renderNotePreview(els.noteInput.value, anno, state.activePageNum);
    }
    if (state.currentPhysicalPage > 0) {
        state.annotations.settings ||= {};
        state.annotations.settings.lastPage = state.currentPhysicalPage;
    }
    const drafts = Promise.all([saveAnnotationsToStorage(), savePageGridsToStorage()]);
    const context = {
        loadToken: saveLoadToken, rawFile: state.rawFile, expectedEtag: state.rawFile?.__etag || '',
        fileHandle: state.fileHandle, localPath: state.localFilePath,
        fileName: state.fileName, fingerprint: state.fingerprint,
        annotations: JSON.stringify(typeof serializeAnnotationsClean === 'function' ? serializeAnnotationsClean(state.annotations) : state.annotations),
        pageGrids: JSON.stringify(typeof serializePageGridsClean === 'function' ? serializePageGridsClean(state.pageGrids) : (state.pageGrids || {}))
    };
    await drafts;
    if (state.loadToken !== saveLoadToken) return;
    if (draftSession.conflict || draftSession.readError) {
        queuedSaveToken = null;
        alert('当前文档有未核对的版本或读取失败，已暂停覆盖保存。请重新打开文档后核对草稿。');
        return;
    }
    await performSaveInner(context);
    return context.written === true;
}

async function encodeSavedPdfBytes(context, isCurrent = () => true) {
    if (typeof Worker === 'function' && typeof window.runAnnotationWorkerTask === 'function') {
        try {
            const payload = context.rawFile?.__streamUrl
                ? {
                    action: 'save',
                    url: context.rawFile.__streamUrl, expectedEtag: context.expectedEtag,
                    fingerprint: context.fingerprint,
                    annotations: context.annotations,
                    pageGrids: context.pageGrids
                }
                : {
                    action: 'save',
                    file: context.rawFile,
                    fingerprint: context.fingerprint,
                    annotations: context.annotations,
                    pageGrids: context.pageGrids
                };
            const data = await window.runAnnotationWorkerTask(payload, { kind: 'save' });
            return data?.pdfBytes || null;
        } catch (workerErr) {
            if (!isCurrent()) return null;
            if (workerErr.name === 'TimeoutError') throw workerErr;
            console.warn('保存 worker 不可用，回退至主线程编码:', workerErr);
        }
    }

    if (typeof PDFLib === 'undefined' && typeof window.ensurePdfLibLoaded === 'function') {
        await window.ensurePdfLibLoaded();
        if (!isCurrent()) return null;
    }
    if (typeof PDFLib === 'undefined') throw new Error('保存组件未加载');
    const { PDFDocument, PDFName, PDFHexString } = PDFLib;
    const data = await context.rawFile.arrayBuffer();
    if (!isCurrent()) return null;
    const pdfDoc = await PDFDocument.load(data, { ignoreEncryption: true });
    if (!isCurrent()) return null;
    const cleanFp = String(context.fingerprint || '').trim().toLowerCase();
    const hasValidFp = /^[a-f0-9]{32}$/.test(cleanFp);
    if (!pdfDoc.context.trailerInfo.ID && hasValidFp) {
        pdfDoc.context.trailerInfo.ID = pdfDoc.context.obj([
            PDFHexString.of(cleanFp), PDFHexString.of(cleanFp)
        ]);
    }
    const encodeHex = (str) => {
        const utf8Bytes = new TextEncoder().encode(str);
        const hexArray = new Array(utf8Bytes.length);
        for (let i = 0; i < utf8Bytes.length; i++) {
            hexArray[i] = utf8Bytes[i].toString(16).padStart(2, '0');
        }
        return hexArray.join('');
    };
    const infoDict = pdfDoc.getInfoDict();
    infoDict.set(PDFName.of('ReaderProAnnos'), PDFHexString.of(encodeHex(context.annotations)));
    if (context.pageGrids && context.pageGrids !== '{}') {
        infoDict.set(PDFName.of('ReaderProGrids'), PDFHexString.of(encodeHex(context.pageGrids)));
    } else {
        infoDict.delete(PDFName.of('ReaderProGrids'));
    }
    if (hasValidFp) {
        infoDict.set(PDFName.of('ReaderProFp'), PDFHexString.of(cleanFp));
    }
    return await pdfDoc.save();
}

async function performSaveInner(context) {
    const isCurrent = () => state.loadToken === context.loadToken;
    if (!context.rawFile && !context.localPath) return;
    function versionConflict() {
        if (!isCurrent()) return;
        queuedSaveToken = null;
        updateSaveStatus(true);
        saveAnnotationsToStorage();
        alert('其他窗口或程序已经修改此 PDF，已停止覆盖。请先导出批注备份，再重新打开核对本地草稿。');
    }

    // 此时用户的“点击”或“Ctrl+S”动作是绝对新鲜的，绝不会触发超时拦截。
    if (context.fileHandle) {
        try {
            const hasPermission = await verifyPermission(context.fileHandle);
            if (!isCurrent()) return;
            if (!hasPermission) {
                alert("保存已取消：需要允许浏览器修改该文件才能原位保存。");
                return; // 没有权限，直接中止，避免白白消耗 CPU
            }
        } catch (error) {
            console.warn("权限请求被拒绝或发生错误:", error);
            if (isCurrent()) alert('保存已取消：无法取得文件写入权限。');
            return;
        }
    }

    const originalIconClass = els.saveIcon.className; 
    els.saveIcon.className = "ph ph-spinner animate-spin text-xl"; 

    try {
        // 原位保存目标 = 当前窗口这份文档自己的磁盘路径（唯一真源，绝不跨文档复用）
        const localPath = context.localPath;

        function commitSavedState(nextRawFile, handle = context.fileHandle) {
            if (!isCurrent()) return;
            if (nextRawFile) state.rawFile = nextRawFile;
            state.fileHandle = handle;
            context.written = true;
            state.annotationBase = context.annotations;
            state.pageGridBase = context.pageGrids || '{}';
            // 编码/写盘期间仍允许编辑；只清除此次快照实际覆盖的修改。
            const cleanLive = JSON.stringify(typeof serializeAnnotationsClean === 'function' ? serializeAnnotationsClean(state.annotations) : state.annotations);
            const cleanLiveGrids = JSON.stringify(typeof serializePageGridsClean === 'function' ? serializePageGridsClean(state.pageGrids) : (state.pageGrids || {}));
            updateSaveStatus(cleanLive !== context.annotations || cleanLiveGrids !== state.pageGridBase);
            saveAnnotationsToStorage();
            if (typeof savePageGridsToStorage === 'function') savePageGridsToStorage();
            updateDocMeta();
            if (typeof CloudSync !== 'undefined') CloudSync.upload({ savedAnnotations: context.annotations });
        }

        // 🚀 极速通道：本地路径保存优先走后端 O(1) 增量修订（零前端全书重编码、零百兆上传、零常驻内存副本）
        if (!context.fileHandle && localPath) {
            let needFullFallback = false;
            try {
                const fastResp = await fetch('/api/save-pdf-meta', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        path: localPath, expectedEtag: context.expectedEtag,
                        fingerprint: context.fingerprint,
                        annotations: context.annotations,
                        pageGrids: context.pageGrids
                    })
                });
                if (fastResp.status === 409 || fastResp.status === 412) return versionConflict();
                if (fastResp.status === 404 || fastResp.status === 501) {
                    needFullFallback = true;
                } else {
                    const fastText = await fastResp.text();
                    let fastResult = null;
                    try { fastResult = fastText ? JSON.parse(fastText) : null; } catch (_) {}
                    if (fastResp.ok && fastResult?.ok) {
                        const prevBytes = Number(context.rawFile?.__byteSize || 0);
                        const nextBytes = Number(fastResult.bytes || prevBytes || 0);
                        const refreshedFile = typeof window.createLocalStreamFile === 'function'
                            ? window.createLocalStreamFile(localPath, context.fileName, nextBytes, fastResult.etag || '')
                            : context.rawFile;
                        commitSavedState(refreshedFile, null);
                        // 若增量保存使磁盘文件变短（如删除大批注/分格或合并冗余修订），热切换 PDF.js 流长度避免后续懒加载 416 / Bad end offset
                        if (context.rawFile?.__streamUrl && nextBytes > 0 && prevBytes > 0 && nextBytes < prevBytes
                            && typeof window.refreshActiveLocalPdfStream === 'function') {
                            await window.refreshActiveLocalPdfStream(refreshedFile, context.loadToken);
                        }
                        return;
                    }
                    if (fastResult?.fallback) {
                        needFullFallback = true;
                    } else {
                        throw new Error(fastResult?.error || `HTTP ${fastResp.status}`);
                    }
                }
            } catch (fastErr) {
                if (!needFullFallback) {
                    console.error("原位保存失败:", fastErr);
                    if (isCurrent()) alert("原位保存失败：" + fastErr.message + "\n请确保通过 start.bat 启动了本地服务。");
                    return;
                }
            }
        }

        // 通用通道：交由常驻 Web Worker 完成 PDF 序列化（用于文件句柄模式、下载副本或加密 PDF 回退）
        const pdfBytes = await encodeSavedPdfBytes(context, isCurrent);
        if (!pdfBytes || !isCurrent()) return;
        const blob = new Blob([pdfBytes], { type: 'application/pdf' });

        async function writeHandle(handle) {
            if (handle === context.fileHandle && handle.getFile && context.rawFile?.lastModified) {
                const current = await handle.getFile();
                if (current.lastModified !== context.rawFile.lastModified || current.size !== context.rawFile.size) {
                    versionConflict();
                    return false;
                }
                if (!isCurrent()) return false;
            }
            const writable = await handle.createWritable();
            try {
                await writable.write(blob);
                await writable.close();
                return true;
            } catch (error) {
                try { await writable.abort(); } catch (_) {}
                throw error;
            }
        }
        async function saved(handle = context.fileHandle, savedMeta = null) {
            const nextBytes = Number(savedMeta?.bytes || blob.size || 0);
            const nextFile = handle?.getFile ? await handle.getFile() :
                (localPath && !handle && typeof window.createLocalStreamFile === 'function')
                    ? window.createLocalStreamFile(localPath, context.fileName, nextBytes, savedMeta?.etag || '')
                    : new File([blob], context.fileName, { type: 'application/pdf' });
            commitSavedState(nextFile, handle);
            // 全量 pdf-lib 重写会改变文件内所有对象偏移，若当前正在 Range 流式读取，必须热切换 PDF.js 文档实例
            if (localPath && !handle && context.rawFile?.__streamUrl
                && typeof window.refreshActiveLocalPdfStream === 'function') {
                await window.refreshActiveLocalPdfStream(nextFile, context.loadToken);
            }
        }

        if (context.fileHandle) {
            if (await writeHandle(context.fileHandle)) await saved();
        } else if (localPath) {
            // 兜底：当加密/异构 PDF 不适用尾部增量修订时，回退至全量原子替换
            try {
                const saveUrl = '/api/save-file?path=' + encodeURIComponent(localPath);
                const saveResp = await fetch(saveUrl, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/octet-stream',
                        ...(context.expectedEtag ? { 'If-Match': context.expectedEtag } : {}),
                        'X-File-Path': encodeURIComponent(localPath)
                    },
                    body: blob
                });
                if (saveResp.status === 409 || saveResp.status === 412) return versionConflict();
                const saveText = await saveResp.text();
                let saveResult = null;
                try { saveResult = saveText ? JSON.parse(saveText) : null; } catch (_) {}
                if (saveResp.ok && saveResult?.ok) {
                    await saved(null, saveResult);
                } else {
                    throw new Error(saveResult?.error || `HTTP ${saveResp.status}`);
                }
            } catch (saveErr) {
                console.error("原位保存失败:", saveErr);
                if (isCurrent()) alert("原位保存失败：" + saveErr.message + "\n请确保通过 start.bat 启动了本地服务。");
            }
        } else {
            if (window.showSaveFilePicker) {
                try {
                    const handle = await window.showSaveFilePicker({ suggestedName: context.fileName, types: [{ description: 'PDF', accept: {'application/pdf': ['.pdf']} }] });
                    if (!isCurrent()) return;
                    if (await writeHandle(handle)) await saved(handle);
                } catch (e) { if (isCurrent() && e.name !== 'AbortError') await download(blob); }
            } else await download(blob);
        }

        function download(b) { 
            const l = document.createElement('a'); 
            l.href = URL.createObjectURL(b); 
            l.download = context.fileName; 
            l.click(); 
            setTimeout(() => URL.revokeObjectURL(l.href), 60000);
            return saved(null);
        }
    } catch (err) { 
        console.error(err); 
        if (isCurrent()) alert("保存失败: " + err.message); 
    } finally { 
        if (isCurrent()) {
            els.saveIcon.className = originalIconClass;
            updateSaveStatus(state.unsavedChanges);
        }
    }
}

let isDragging = false, noteDragPointerId = null, noteModalDragged = false, startX, startY, initialLeft, initialTop;
const dragHeader = document.getElementById('note-header');
const stopNoteHeaderDrag = (e) => {
    if (!isDragging) return;
    if (e && e.pointerId !== undefined && noteDragPointerId !== null && e.pointerId !== noteDragPointerId) return;
    const pid = noteDragPointerId;
    isDragging = false;
    noteDragPointerId = null;
    dragHeader.style.cursor = 'move';
    if (pid !== null && dragHeader.hasPointerCapture?.(pid)) {
        try { dragHeader.releasePointerCapture(pid); } catch (_) {}
    }
    if (noteModalDragged) window.FloatingWindowLayers?.resetViewportBase(els.noteModal);
};
dragHeader.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('button, input, .note-modal-resize-nw, #anno-color-popover')) return;
    isDragging = true; noteDragPointerId = e.pointerId; noteModalDragged = false; startX = e.clientX; startY = e.clientY;
    const r = els.noteModal.getBoundingClientRect(); initialLeft = r.left; initialTop = r.top;
    dragHeader.style.cursor = 'grabbing';
    try { dragHeader.setPointerCapture(e.pointerId); } catch (_) {}
});
dragHeader.addEventListener('pointermove', (e) => {
    if (!isDragging || (noteDragPointerId !== null && e.pointerId !== noteDragPointerId)) return;
    if (!(e.buttons & 1)) { stopNoteHeaderDrag(e); return; }
    noteModalDragged = true;
    if (els.noteModal.dataset.offscreenDock) {
        delete els.noteModal.dataset.offscreenDock;
        delete els.noteModal.dataset.offscreenPreviewHeight;
        els.noteModal.classList.remove('is-offscreen-docked');
    }
    const r = els.noteModal.getBoundingClientRect();
    const nextLeft = Math.max(8, Math.min(window.innerWidth - r.width - 8, initialLeft + e.clientX - startX));
    const nextTop = Math.max(8, Math.min(window.innerHeight - r.height - 8, initialTop + e.clientY - startY));
    els.noteModal.style.left = `${nextLeft}px`;
    els.noteModal.style.top = `${nextTop}px`;
});
for (const evt of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    dragHeader.addEventListener(evt, stopNoteHeaderDrag);
}
window.addEventListener('blur', () => stopNoteHeaderDrag());

(function bindNoteModalTopLeftResize() {
    const nwHandle = els.noteModal?.querySelector('.note-modal-resize-nw');
    if (!nwHandle || !els.noteModal) return;
    let resizingNw = false, nwPointerId = null, rStartX = 0, rStartY = 0, rStartLeft = 0, rStartTop = 0, rAnchorRight = 0, rAnchorBottom = 0;
    const MIN_W = 260, MIN_H = 200;

    function onNwMove(e) {
        if (!resizingNw || (nwPointerId !== null && e.pointerId !== nwPointerId)) return;
        if (!(e.buttons & 1)) { onNwEnd(e); return; }
        const nextLeft = Math.max(8, Math.min(rAnchorRight - MIN_W, rStartLeft + e.clientX - rStartX));
        const nextTop = Math.max(8, Math.min(rAnchorBottom - MIN_H, rStartTop + e.clientY - rStartY));
        els.noteModal.style.left = `${nextLeft}px`;
        els.noteModal.style.top = `${nextTop}px`;
        els.noteModal.style.width = `${rAnchorRight - nextLeft}px`;
        els.noteModal.style.height = `${rAnchorBottom - nextTop}px`;
    }

    function onNwEnd(e) {
        if (!resizingNw) return;
        if (e && e.pointerId !== undefined && nwPointerId !== null && e.pointerId !== nwPointerId) return;
        const pid = nwPointerId;
        resizingNw = false;
        nwPointerId = null;
        document.body.style.userSelect = '';
        document.body.style.cursor = '';
        if (pid !== null && nwHandle.hasPointerCapture?.(pid)) {
            try { nwHandle.releasePointerCapture(pid); } catch (_) {}
        }
        window.FloatingWindowLayers?.resetViewportBase(els.noteModal);
    }

    nwHandle.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        resizingNw = true;
        nwPointerId = e.pointerId;
        rStartX = e.clientX;
        rStartY = e.clientY;
        rStartLeft = els.noteModal.offsetLeft;
        rStartTop = els.noteModal.offsetTop;
        rAnchorRight = rStartLeft + els.noteModal.offsetWidth;
        rAnchorBottom = rStartTop + els.noteModal.offsetHeight;
        document.body.style.userSelect = 'none';
        document.body.style.cursor = 'nwse-resize';
        try { nwHandle.setPointerCapture(e.pointerId); } catch (_) {}
    });
    nwHandle.addEventListener('pointermove', onNwMove);
    for (const evt of ['pointerup', 'pointercancel', 'lostpointercapture']) {
        nwHandle.addEventListener(evt, onNwEnd);
    }
    window.addEventListener('blur', () => onNwEnd());
})();
const syncNoteModalViewport = () => {
    if (!els.noteModal || els.noteModal.classList.contains('hidden')) return;
    const dockSide = els.noteModal.dataset?.offscreenDock || '';
    if ((dockSide === 'left' || dockSide === 'right') && typeof window.LatexLivePreview?.computeOffscreenDockLayout === 'function') {
        const r = els.noteModal.getBoundingClientRect();
        const anchorY = Number(els.noteModal.dataset.offscreenAnchorY);
        const layout = window.LatexLivePreview.computeOffscreenDockLayout({
            side: dockSide,
            anchorY: Number.isFinite(anchorY) ? anchorY : r.top,
            editorHeight: r.height || 260,
            editorWidth: r.width || 320,
            withPreview: Boolean(state.isEditingNote)
        });
        els.noteModal.dataset.offscreenPreviewHeight = String(layout.previewHeight || 0);
        els.noteModal.style.width = `${layout.width}px`;
        els.noteModal.style.height = `${layout.editorHeight}px`;
        els.noteModal.style.left = `${layout.left}px`;
        els.noteModal.style.top = `${layout.editorTop}px`;
        return;
    }
    if (!window.FloatingWindowLayers?.hasViewportBase(els.noteModal)) return;
    window.FloatingWindowLayers.syncViewportBottom(els.noteModal);
    const r = els.noteModal.getBoundingClientRect();
    const maxLeft = Math.max(8, window.innerWidth - r.width - 8);
    const maxTop = Math.max(8, window.innerHeight - r.height - 8);
    if (r.left > maxLeft) els.noteModal.style.left = `${maxLeft}px`;
    if (r.top > maxTop) els.noteModal.style.top = `${maxTop}px`;
    window.FloatingWindowLayers.noteViewportClamped(els.noteModal);
};
window.addEventListener('resize', syncNoteModalViewport);
window.FloatingWindowLayers?.bindViewportFullscreenSync(els.noteModal, syncNoteModalViewport);

document.getElementById('font-minus-btn').addEventListener('click', (e) => { e.stopPropagation(); adjustFontSize(-0.2); });
document.getElementById('font-plus-btn').addEventListener('click', (e) => { e.stopPropagation(); adjustFontSize(0.2); });

function adjustFontSize(delta) {
    if (!state.activeAnnotationId) return;
    const anno = state.annotations[state.activePageNum]?.find(a => a.id === state.activeAnnotationId);

    if (anno) {
        if (anno.type === 'text') {
            // 文本块调节倍率 (最少缩小到 0.4 倍)
            if (state.isEditingNote) {
                anno.fontSizeScale = Math.max(0.4, (anno.fontSizeScale || 1) + delta);
                resetTextAnnotationSize(anno);
                renderAnnotations(state.activePageNum);
                updateSaveStatus(true);
            } else {
                performAction(() => {
                    anno.fontSizeScale = Math.max(0.4, (anno.fontSizeScale || 1) + delta);
                    resetTextAnnotationSize(anno);
                }, [state.activePageNum]);
            }
        } 
        else if (MARKER_CONFIG[anno.type]) {
            const conf = MARKER_CONFIG[anno.type];
            const minSize = conf.defaultSize; // 默认大小就是最小底线，防止缩太小不见了

            // 把传入的 0.2 倍率转化为像素 (点击一次放大或缩小 2 像素)
            const sizeChange = delta > 0 ? 2 : -2;

            if (state.isEditingNote) {
                anno.size = Math.max(minSize, (anno.size || minSize) + sizeChange);
                renderAnnotations(state.activePageNum); // 立即重绘看效果
                updateSaveStatus(true);
            } else {
                performAction(() => {
                    anno.size = Math.max(minSize, (anno.size || minSize) + sizeChange);
                }, [state.activePageNum]);
            }
        }
    }
}


// =========================================================================
// =========================================================================
let isSidecarOpen = false;
state.isSidecarOpen = isSidecarOpen;

// 封装为全局函数：支持强制打开/关闭，且支持静默展开（不强制滑动屏幕）
function toggleSidecar(forceOpen = null, skipScroll = false) {
    const targetState = forceOpen !== null ? forceOpen : !isSidecarOpen;
    if (isSidecarOpen === targetState) return;

    isSidecarOpen = targetState;
    state.isSidecarOpen = isSidecarOpen;
    if (isSidecarOpen) {
        document.body.classList.add('show-sidecars');
        els.sidecarBtn.classList.add('text-blue-600', 'bg-blue-50');
        els.sidecarBtn.classList.remove('text-gray-600');
        if (!skipScroll) {
            setTimeout(() => els.container.scrollBy({ left: 300, behavior: 'smooth' }), 50);
        }
    } else {
        document.body.classList.remove('show-sidecars');
        els.sidecarBtn.classList.remove('text-blue-600', 'bg-blue-50');
        els.sidecarBtn.classList.add('text-gray-600');
        if (!skipScroll) {
            els.container.scrollBy({ left: -els.container.scrollLeft, behavior: 'smooth' });
        }
    }
    window.SidecarHandwriting?.onSidecarVisibilityChange?.(isSidecarOpen);
}

// 按钮点击依然执行标准展开（带有屏幕滑动反馈）
els.sidecarBtn.addEventListener('click', () => toggleSidecar());

// Y：打开 / 折叠无界草稿本（与 T 思维导图对称）
window.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
    if (window.isReaderModalOrOverlayBlockingKeys?.()) return;
    if (window.isReaderTypingEvent?.(e)) return;
    const matchKey = window.matchReaderKey || ((ev, code, ...keys) => (code && ev.code === code) || keys.includes(String(ev.key || '').toLowerCase()));
    if (!matchKey(e, 'KeyY', 'y')) return;
    e.preventDefault();
    e.stopPropagation();
    toggleSidecar();
});

// 草稿纸页间缝隙里的快捷键按钮：点击直接折叠草稿本，不穿透触发标注/文本块
els.pagesContainer?.addEventListener('mousedown', (e) => {
    if (e.target.closest?.('.sidecar-shortcut-btn')) e.stopPropagation();
});
els.pagesContainer?.addEventListener('mouseup', (e) => {
    if (e.target.closest?.('.sidecar-shortcut-btn')) e.stopPropagation();
});
els.pagesContainer?.addEventListener('click', (e) => {
    if (!e.target.closest?.('.sidecar-shortcut-btn')) return;
    e.preventDefault();
    e.stopPropagation();
    toggleSidecar(false);
});


// 单独接收抓手命中，避免每次收放手都改动所有页面和文字节点的样式。
// 放在阅读器内部以保留其滚轮事件，固定在可滚动客户区内，不覆盖原生滚动条。
const handSurface = document.createElement('div');
handSurface.id = 'pdf-hand-surface';
handSurface.setAttribute('aria-hidden', 'true');
els.container.appendChild(handSurface);
let handPointerId = null;

function positionHandSurface() {
    const viewer = els.container;
    const rect = viewer.getBoundingClientRect();
    Object.assign(handSurface.style, {
        left: (rect.left + viewer.clientLeft) + 'px',
        top: (rect.top + viewer.clientTop) + 'px',
        width: viewer.clientWidth + 'px',
        height: viewer.clientHeight + 'px'
    });
}
const handSurfaceObserver = new ResizeObserver(positionHandSurface);
handSurfaceObserver.observe(els.container);

function syncHandSurface() {
    const active = state.isHandToolActive || state.handDrag.isSpaceDown;
    handSurface.classList.toggle('active', active);
    els.container.style.cursor = active ? (state.handDrag.isDragging ? 'grabbing' : 'grab') : '';
    window.MindMap?.syncHandToolState?.();
}

function beginPdfHandDragAt(clientX, clientY) {
    const drag = state.handDrag;
    if (drag.isDragging) return;
    if (window.__readerGlobalSpaceDown && !drag.isSpaceDown) {
        drag.isSpaceDown = true;
    }
    drag.startX = clientX;
    drag.startY = clientY;
    drag.scrollLeft = els.container.scrollLeft;
    drag.scrollTop = els.container.scrollTop;
    drag.isDragging = true;
    markHandMovement();
    syncHandSurface();
}
window.beginPdfHandDragAt = beginPdfHandDragAt;

function activatePdfSpaceHandIfHeld() {
    if (!window.__readerGlobalSpaceDown) return;
    if (!state.handDrag.isSpaceDown) {
        state.handDrag.isSpaceDown = true;
        syncHandSurface();
        switchToHandCursor();
    }
}
window.activatePdfSpaceHandIfHeld = activatePdfSpaceHandIfHeld;

function endHandDrag({ releaseSpace = false, resume = true } = {}) {
    const drag = state.handDrag;
    const busy = drag.isDragging;
    clearTimeout(drag.idleTimer);
    drag.moving = false;
    if (releaseSpace) drag.isSpaceDown = false;
    drag.isDragging = false;
    const pointerId = handPointerId;
    handPointerId = null;
    if (pointerId !== null && handSurface.hasPointerCapture(pointerId)) {
        handSurface.releasePointerCapture(pointerId);
    }
    syncHandSurface();
    if (resume && busy) window.resumePdfWorkAfterHandDrag?.();
    if (!resume) els.pagesContainer.classList.remove('pdf-interacting');
}

function resetPdfHandDrag({ disableTool = false, resume = true } = {}) {
    if (disableTool && state.isHandToolActive) {
        state.isHandToolActive = false;
        els.handToolBtn.classList.remove('text-blue-600', 'bg-blue-50');
        els.handToolBtn.classList.add('text-gray-600');
    }
    endHandDrag({ releaseSpace: true, resume });
}
window.resetPdfHandDrag = resetPdfHandDrag;

function switchToHandCursor() {
    if (state.currentTool === 'cursor') return;
    if (state.drawingArrow?.isDrawing) cancelActiveDrawing();
    state.currentTool = 'cursor';
    updateToolButtons();
}

els.handToolBtn.addEventListener('click', () => {
    if (state.isHandToolActive) {
        resetPdfHandDrag({ disableTool: true });
        return;
    }
    state.isHandToolActive = true;
    syncHandSurface();
    els.handToolBtn.classList.add('text-blue-600', 'bg-blue-50');
    els.handToolBtn.classList.remove('text-gray-600');
    switchToHandCursor();
});

state.handDrag.isSpaceDown = false;
window.addEventListener('keydown', (e) => {
    // 当焦点不在文本输入框时，按空格键触发
    const isTyping = window.isReaderTypingEvent
        ? window.isReaderTypingEvent(e)
        : Boolean(e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.isContentEditable));
    if ((e.code === 'Space' || e.key === ' ' || e.key === 'Spacebar') && !isTyping) {
        if (state.handDrag.isSpaceDown) {
            e.preventDefault();
            return;
        }
        // 如果当前交互发生在未折叠的副阅读器小窗、白板、导图或对话/视频悬浮窗内，不劫持主阅读器状态
        const companionPanel = document.getElementById('companion-pdf-panel');
        if (companionPanel && !companionPanel.hidden && !companionPanel.classList.contains('cp-collapsed')) {
            if (e.target.closest?.('#companion-pdf-panel') || companionPanel.contains(document.activeElement) || companionPanel.matches?.(':hover') || window.ExtendedCursor?.isHovering?.(companionPanel)) {
                return;
            }
        }
        const whiteboardPanel = document.getElementById('handwriting-whiteboard');
        if (whiteboardPanel && !whiteboardPanel.hidden && !whiteboardPanel.classList.contains('collapsed')) {
            if (e.target.closest?.('#handwriting-whiteboard') || whiteboardPanel.contains(document.activeElement) || whiteboardPanel.matches?.(':hover') || window.ExtendedCursor?.isHovering?.(whiteboardPanel)) {
                return;
            }
        }
        const mindmapPanel = document.getElementById('mindmap-panel');
        if (mindmapPanel && !mindmapPanel.classList.contains('hidden')) {
            const overMindmap = Boolean(
                e.target.closest?.('#mindmap-panel') ||
                mindmapPanel.contains(document.activeElement) ||
                mindmapPanel.matches?.(':hover') ||
                window.ExtendedCursor?.isHovering?.(mindmapPanel)
            );
            if (overMindmap) {
                return;
            }
        }
        for (const sel of ['#ds-chat-panel', '#video-panel', '#formula-input-panel', '#sidecar-hw-dock']) {
            const panelEl = document.querySelector(sel);
            if (panelEl && !panelEl.hidden && panelEl.style.display !== 'none' &&
                !panelEl.classList.contains('hidden') && !panelEl.classList.contains('is-collapsed')) {
                if (e.target.closest?.(sel) || panelEl.contains(document.activeElement) || panelEl.matches?.(':hover') || window.ExtendedCursor?.isHovering?.(panelEl)) {
                    return;
                }
            }
        }

        e.preventDefault();
        if (document.activeElement && document.activeElement !== document.body) {
            document.activeElement.blur();
        }
        window.__readerGlobalSpaceDown = true;
        state.handDrag.isSpaceDown = true;
        syncHandSurface();
        switchToHandCursor();
        if (spaceSaveToggle?.getAttribute('aria-pressed') !== 'false' && state.unsavedChanges) {
            scheduleSpaceSave();
        }
    }
});

window.addEventListener('keyup', (e) => {
    if (e.code === 'Space' || e.key === ' ' || e.key === 'Spacebar') {
        window.__readerGlobalSpaceDown = false;
        if (state.handDrag.isSpaceDown) {
            resetPdfHandDrag();
        }
    }
});

window.addEventListener('blur', () => {
    window.__readerGlobalSpaceDown = false;
    if (state.handDrag.isSpaceDown || state.handDrag.isDragging) resetPdfHandDrag();
});

// 鼠标移到侧栏、窗口外时仍由同一个抓手接收拖动，失去捕获时及时收尾。
handSurface.addEventListener('pointerdown', e => {
    if (e.pointerType !== 'mouse' || (e.button !== 0 && e.button !== 1)) return;
    if (!e.isTrusted) return;
    handSurface.setPointerCapture(e.pointerId);
    handPointerId = e.pointerId;
});
for (const type of ['lostpointercapture', 'pointercancel']) {
    handSurface.addEventListener(type, e => {
        if (handPointerId !== e.pointerId) return;
        handPointerId = null;
        // 部分浏览器会在首个移动事件前释放捕获，仍按键时沿用 window 监听。
        if (type === 'pointercancel' || !(e.buttons & 5)) endHandDrag();
    });
}

els.container.addEventListener('pointerenter', e => {
    if (state.handDrag.isDragging && !(e.buttons & 5)) endHandDrag();
});

function canGrabViewer(target) {
    return (state.isHandToolActive || state.handDrag.isSpaceDown) &&
        target.closest?.('#viewer-container') && !target.closest('#page-hud') && !target.closest('#mindmap-panel');
}

window.addEventListener('mousedown', e => {
    if (e.isTrusted && window.ExtendedCursor?.isLockIntercepting?.()) return;
    if ((e.button !== 0 && e.button !== 1) || !canGrabViewer(e.target)) return;
    // preventDefault 会阻止浏览器失焦，主动释放停留在侧栏/浮窗/导图/输入框里的焦点。
    window.blurReaderFocusWithin?.();
    e.preventDefault();
    e.stopPropagation();
    const drag = state.handDrag;
    if (drag.isDragging) return;
    drag.startX = e.clientX;
    drag.startY = e.clientY;
    drag.scrollLeft = els.container.scrollLeft;
    drag.scrollTop = els.container.scrollTop;
    drag.isDragging = true;
    markHandMovement();
    syncHandSurface();
}, { capture: true });

function markHandMovement() {
    const drag = state.handDrag;
    if (!drag.moving) {
        drag.moving = true;
        window.pausePdfWorkForHandDrag?.();
    }
    clearTimeout(drag.idleTimer);
    drag.idleTimer = setTimeout(() => {
        drag.moving = false;
        if (drag.isDragging) window.resumePdfWorkAfterHandDrag?.({ midDrag: true });
    }, 260);
}

// 3. 鼠标移动：更新滚动条
window.addEventListener('mousemove', (e) => {
    if (e.isTrusted && window.ExtendedCursor?.isLockIntercepting?.()) return;
    if (state.handDrag.isDragging) {
        // 如果左键和中键都松开了，强行终止拖拽
        // (e.buttons = 1 是左键, 4 是中键，如果都不是说明物理松手了)
        if (!(e.buttons & 1) && !(e.buttons & 4)) {
            endHandDrag();
            return;
        }

        e.preventDefault();
        e.stopPropagation();

        const dx = e.clientX - state.handDrag.startX;
        const dy = e.clientY - state.handDrag.startY;

        markHandMovement();
        els.container.scrollLeft = state.handDrag.scrollLeft - dx;
        els.container.scrollTop = state.handDrag.scrollTop - dy;
    }
}, { capture: true, passive: false });

// 4. 正常的鼠标松开处理（捕获阶段，防止子元素 stopPropagation 导致抓手状态卡死）
window.addEventListener('mouseup', (e) => {
    if (e.isTrusted && window.ExtendedCursor?.isLockIntercepting?.()) return;
    if (state.handDrag.isDragging && (e.button === 0 || e.button === 1)) {
        endHandDrag();
    }
}, { capture: true });

window.addEventListener('click', (e) => {
    if (e.isTrusted && window.ExtendedCursor?.isLockIntercepting?.()) return;
    if (canGrabViewer(e.target)) {
        e.stopPropagation(); // 绝对拦截，吃掉点击事件
        e.preventDefault();
    }
}, { capture: true });



// =========================================================================
// 👁️ 批注视界隐形引擎 (Annotations Visibility Engine)
// =========================================================================
els.toggleVisBtn.addEventListener('click', () => {
    state.showAnnotations = !state.showAnnotations;

    if (state.showAnnotations) {
        // 恢复显示：解除护盾，恢复红色
        document.body.classList.remove('hide-annotations');
        els.visIcon.classList.remove('text-gray-400');
        els.visIcon.classList.add('text-red-600');
        els.toggleVisBtn.title = "隐藏所有批注 (沉浸阅读)";
    } else {
        // 沉浸模式：挂载护盾，图标变灰
        document.body.classList.add('hide-annotations');
        els.visIcon.classList.remove('text-red-600');
        els.visIcon.classList.add('text-gray-400');
        els.toggleVisBtn.title = "显示所有批注";
    }
});

// =========================================================================
// =========================================================================

const tabAnnos = document.getElementById('tab-annos');
const tabSnippets = document.getElementById('tab-snippets');
const saveSnippetBtn = document.getElementById('save-snippet-btn');

// 1. 保存当前文本块到素材库
if (saveSnippetBtn) {
    saveSnippetBtn.addEventListener('click', () => {
        if (!state.activeAnnotationId) return;
        const anno = state.annotations[state.activePageNum]?.find(a => a.id === state.activeAnnotationId);

        if (anno && anno.type === 'text') {
            if (!state.annotations['snippets']) state.annotations['snippets'] = [];
            const liveText = (state.isEditingNote && els.noteInput && !els.noteInput.classList.contains('hidden'))
                ? els.noteInput.value
                : anno.text;

            // 核心动作：存入素材库，支持撤销，并自动触发文件写入！
            performAction(() => {
                state.annotations['snippets'].push({
                    id: nextAnnotationId('snip_'),
                    text: liveText,
                    color: anno.color,
                    timestamp: new Date().toLocaleString()
                });
            }, ['snippets']);

            // UI 反馈
            saveSnippetBtn.innerHTML = '<i class="ph-fill ph-check-circle text-green-500"></i>';
            setTimeout(() => {
                saveSnippetBtn.innerHTML = '<i class="ph-fill ph-star"></i>';
            }, 1000);
        }
    });
}

// 2. 侧边栏模式切换
tabAnnos.addEventListener('click', () => setSidebarMode('annotations'));
tabSnippets.addEventListener('click', () => setSidebarMode('snippets'));

// 3. 渲染素材库列表（DocumentFragment 批量挂载 + IntersectionObserver 按可见区懒渲染 LaTeX）
let snippetSidebarObserver = null;
function renderSnippetsSidebar() {
    if (snippetSidebarObserver) {
        snippetSidebarObserver.disconnect();
        snippetSidebarObserver = null;
    }
    if (state.sidebarMode !== 'snippets') return;
    const list = els.sidebarList;
    list.innerHTML = '';

    const snippets = state.annotations['snippets'] || [];

    if (snippets.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'text-center text-gray-400 text-sm mt-8 p-4';
        empty.innerHTML = '<i class="ph-fill ph-star text-3xl mb-2 opacity-30"></i><p>暂无素材</p>';
        list.appendChild(empty);
        return;
    }

    const fragment = document.createDocumentFragment();
    const pendingPreviews = [];

    // 倒序渲染，最新保存的在最上面
    [...snippets].reverse().forEach(snip => {
        const div = document.createElement('div');
        div.className = 'sidebar-item p-2.5 mb-2 bg-white rounded shadow-sm cursor-pointer border border-gray-100 hover:border-orange-300 group relative transition-all';

        // 删除素材按钮
        const delBtn = document.createElement('button');
        delBtn.className = 'absolute top-1.5 right-1.5 text-gray-300 hover:text-red-500 hover:bg-red-50 p-1 rounded opacity-0 group-hover:opacity-100 transition-opacity';
        delBtn.innerHTML = '<i class="ph ph-trash"></i>';
        delBtn.onclick = (e) => {
            e.stopPropagation(); // 阻止触发天降
            performAction(() => {
                state.annotations['snippets'] = state.annotations['snippets'].filter(s => s.id !== snip.id);
            }, ['snippets']);
        };

        // 渲染 LaTeX / Markdown 预览
        const previewBox = document.createElement('div');
        previewBox.className = 'text-sm text-gray-700 bg-gray-50 p-2 rounded pointer-events-none mt-1 whitespace-pre-wrap';
        previewBox.style.color = snip.color || '#000';
        previewBox.textContent = snip.text; // 预先填充

        const safeTime = typeof escapeHtmlText === 'function' ? escapeHtmlText(snip.timestamp || '') : String(snip.timestamp || '');
        div.innerHTML = `<div class="text-[10px] text-gray-400 font-mono mb-1"><i class="ph-fill ph-star text-orange-400 mr-1"></i>${safeTime}</div>`;
        div.appendChild(delBtn);
        div.appendChild(previewBox);
        pendingPreviews.push(previewBox);

        // 核心交互：一键天降
        div.addEventListener('click', () => {
            dropSnippetToScreenCenter(snip);
        });

        fragment.appendChild(div);
    });

    list.appendChild(fragment);

    if (typeof IntersectionObserver === 'function') {
        snippetSidebarObserver = new IntersectionObserver((entries, obs) => {
            for (const entry of entries) {
                if (!entry.isIntersecting || !entry.target.isConnected) continue;
                obs.unobserve(entry.target);
                renderLatex(entry.target);
            }
        }, { root: list, rootMargin: '200px' });
        for (const box of pendingPreviews) snippetSidebarObserver.observe(box);
    } else {
        setTimeout(() => {
            for (const box of pendingPreviews) {
                if (box.isConnected) renderLatex(box);
            }
        }, 10);
    }
}

// 4. 一键天降核心算法 (纯相对坐标映射)
function dropSnippetToScreenCenter(snip) {
    // 获取当前阅读器视窗的正中心绝对坐标
    const rect = els.container.getBoundingClientRect();
    const centerX = rect.left + rect.width / 2;
    const centerY = rect.top + rect.height / 2;

    // 直接遍历页面包装盒几何边界，避免被打开的浮窗（如笔记弹窗/对照窗）遮挡命中结果
    const wrappers = Array.from(document.querySelectorAll('#pages-container .page-wrapper'));
    let wrapper = wrappers.find((el) => {
        const r = el.getBoundingClientRect();
        return centerX >= r.left && centerX <= r.right && centerY >= r.top && centerY <= r.bottom;
    });
    if (!wrapper) {
        let bestDist = Infinity;
        for (const el of wrappers) {
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) continue;
            const dy = centerY < r.top ? r.top - centerY : (centerY > r.bottom ? centerY - r.bottom : 0);
            if (dy < bestDist && dy <= 48) {
                bestDist = dy;
                wrapper = el;
            }
        }
    }
    if (!wrapper) {
        alert("⚠️ 请将某一页的 PDF 滚动到屏幕中央后再使用天降！");
        return;
    }

    const targetPageNum = parseInt(wrapper.dataset.pageNum);
    const wrapperRect = wrapper.getBoundingClientRect();

    // 将屏幕中心的绝对坐标，完美转换为 PDF 该页内部的相对比例 (0.0~1.0)
    let relativeX = (centerX - wrapperRect.left) / wrapperRect.width;
    let relativeY = (centerY - wrapperRect.top) / wrapperRect.height;

    // 微调：减去文本块预估尺寸的一半并钳位在页面内部
    relativeX = Math.max(0.02, Math.min(0.88, relativeX - 0.05));
    relativeY = Math.max(0.02, Math.min(0.90, relativeY - 0.02));

    // 执行插入与保存（复用公共文本批注插入器）
    if (typeof window.stampTextAnnotation === 'function') {
        window.stampTextAnnotation(targetPageNum, {
            text: snip.text,
            x: relativeX,
            y: relativeY,
            color: snip.color,
            wrapper,
            flash: true,
            notifySidecar: true
        });
    } else {
        performAction(() => {
            if (!state.annotations[targetPageNum]) state.annotations[targetPageNum] = [];
            state.annotations[targetPageNum].push({
                id: nextAnnotationId(),
                type: 'text',
                color: snip.color,
                x: relativeX,
                y: relativeY,
                text: snip.text,
                timestamp: new Date().toLocaleString()
            });
        }, [targetPageNum]);
        wrapper.style.transition = 'filter 0.3s';
        wrapper.style.filter = 'brightness(0.9) contrast(1.1)';
        setTimeout(() => { wrapper.style.filter = ''; }, 300);
    }
    setSidebarMode('annotations');
}

Object.assign(window, {
    closeAppAndServer,
    cancelPendingSpaceSave,
    flushPendingSpaceSave,
    performSave,
    toggleSidecar,
    renderSnippetsSidebar
});
})();

