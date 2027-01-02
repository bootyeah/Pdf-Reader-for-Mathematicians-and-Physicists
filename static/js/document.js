        function init() {
            // 【新增】彻底封杀浏览器的自带滚动记忆功能
            if ('scrollRestoration' in history) {
                history.scrollRestoration = 'manual';
            }

            updateSaveStatus(false);
            initHistory();
             if (typeof updateSliderUI === 'function') updateSliderUI(state.scale, false);

            if (new URLSearchParams(window.location.search).get('mode') === 'receiver') {
                // 1. 提取旧窗口给的接头暗号 (sid)
                const urlParams = new URLSearchParams(window.location.search);
                const sid = urlParams.get('sid');

                // 2. 清理 URL 尾巴，让用户的地址栏保持纯净
                const cleanUrl = new URL(window.location.href);
                cleanUrl.searchParams.delete('mode');
                cleanUrl.searchParams.delete('sid');
                window.history.replaceState(null, '', cleanUrl.href);

                // 3. 监听老网页隔空投送过来的消息
                window.addEventListener('message', async (e) => {
                    if (!e.data || e.origin !== window.location.origin ||
                        (window.opener && e.source !== window.opener)) return;

                    if (e.data.action === 'PING' && e.data.sid === sid) {
                        if (e.source) e.source.postMessage({ action: 'PONG', sid: sid }, readerMessageOrigin());
                        return;
                    }

                    // 正常接收：包含高级门禁卡的传送方案
                    if (e.data.type === 'TRANSFER_FILE') {
                        await loadPDFFromFile(e.data.file, { handle: e.data.handle });
                    } 
                    else if (e.data.type === 'TRANSFER_BUFFER') {
                        
                        // 将二进制流当场重塑为 Blob 对象，伪装成 File 喂给阅读器
                        const blob = new Blob([e.data.buffer], { type: 'application/pdf' });
                        blob.name = e.data.name; 
                        await loadPDFFromFile(blob);
                    }
                });

                // 4. 传统回拨（对 Live Server / http 环境依然有效）
                if (window.opener) {
                    window.opener.postMessage({ action: 'READY', sid: sid }, readerMessageOrigin());
                }

                // 5. 接收页是脚本新开的窗口：这里再尽力抢一次前台。
                //    window.open 在有手势时本来就会开在前台，这一句只兜住"被浏览器丢到后台"的情况
                //    （无手势的 focus() 可能被忽略，那就只能由用户自己切过去了）
                try { window.focus(); } catch (e) {}
            }

            // 🔗 快捷入口的「Ctrl + 点击 → 新标签页」：本页按 URL 里的路径自己去读这份教材。
            //    好处是发送端完全不用先下载一遍，新标签页开出来就是前台 + 正在加载，
            //    观感与下拉里的「新页打开」完全一致。
            const openPath = new URLSearchParams(window.location.search).get('open');
            if (openPath) {
                // 立刻把参数从地址栏摘掉（刷新时不会重复触发），随后异步加载
                try {
                    const u = new URL(window.location.href);
                    u.searchParams.delete('open');
                    window.history.replaceState(null, '', u.href);
                } catch (e) {}
                (async () => {
                    try {
                        const name = openPath.split(/[\\/]/).pop() || 'document.pdf';
                        const file = await openLocalStreamFile(openPath, name);
                        await processSelectedFile(file, null, false, openPath);
                    } catch (err) {
                        console.error("按路径打开教材失败:", err);
                        alert(`未能打开教材：${err.message}\n请确认已通过 start.bat 启动本地服务。`);
                    }
                })();
            }
        }

        function initHistory() {
            // 初始状态存入唯一的全量快照，后续全部采用增量 Delta
            const cleanSnapshot = typeof serializeAnnotationsClean === 'function' ? serializeAnnotationsClean(state.annotations) : state.annotations;
            state.history = [{ type: 'FULL', data: JSON.stringify(cleanSnapshot) }];
            state.historyIndex = 0;
        }

        // 注意：原有的 saveHistory 函数被彻底删除，其逻辑已被融入 performAction 的增量追踪中！

        function rehydrateMindMapAliases(map) {
            if (!map || typeof map !== 'object' || !Array.isArray(map.pages) || !map.pages.length) return;
            const activePage = map.pages.find(p => p && p.id === map.activePageId) || map.pages[0];
            if (!activePage || !Array.isArray(activePage.nodes)) return;
            activePage.root = activePage.nodes[0] || null;
            map.nodes = activePage.nodes;
            map.root = activePage.root;
        }

        function applyHistoryDelta(delta) {
            if (!delta) return;
            Object.keys(delta).forEach(k => {
                if (delta[k] === "[]" && k !== 'snippets' && k !== 'mindmap' && k !== 'settings') {
                    state.annotations[k] = [];
                } else {
                    const parsed = JSON.parse(delta[k]);
                    if (parsed === null && (k === 'mindmap' || k === 'settings')) {
                        delete state.annotations[k];
                    } else {
                        state.annotations[k] = parsed;
                        if (k === 'mindmap') rehydrateMindMapAliases(parsed);
                    }
                }
            });
        }

        function undo() {
            if (state.historyIndex > 0) {
                const step = state.history[state.historyIndex];
                const mindmapTouched = step.type === 'FULL'
                    || Boolean((step.backward && 'mindmap' in step.backward) || (step.forward && 'mindmap' in step.forward));
                if (step.type === 'FULL') {
                    state.annotations = JSON.parse(step.data);
                    if (state.annotations?.mindmap) rehydrateMindMapAliases(state.annotations.mindmap);
                } else {
                    applyHistoryDelta(step.backward);
                }
                state.historyIndex--;
                refreshUI(step.type === 'FULL' ? null : Object.keys(step.backward || step.forward));
                updateSaveStatus(true);     // 【修改】将状态判定提前
                saveAnnotationsToStorage(); // 这样这里的防呆逻辑才能准确判断状态
                if (mindmapTouched) {
                    if (window.MindMap?.syncFromHistory) window.MindMap.syncFromHistory();
                    else window.MindMap?.render?.();
                }
            }
        }

        function redo() {
            if (state.historyIndex < state.history.length - 1) {
                state.historyIndex++;
                const step = state.history[state.historyIndex];
                const mindmapTouched = step.type === 'FULL'
                    || Boolean((step.backward && 'mindmap' in step.backward) || (step.forward && 'mindmap' in step.forward));
                if (step.type === 'FULL') {
                    state.annotations = JSON.parse(step.data);
                    if (state.annotations?.mindmap) rehydrateMindMapAliases(state.annotations.mindmap);
                } else {
                    applyHistoryDelta(step.forward);
                }
                refreshUI(step.type === 'FULL' ? null : Object.keys(step.backward || step.forward));
                updateSaveStatus(true);     // 【修改】将状态判定提前
                saveAnnotationsToStorage();
                if (mindmapTouched) {
                    if (window.MindMap?.syncFromHistory) window.MindMap.syncFromHistory();
                    else window.MindMap?.render?.();
                }
            }
        }
        

        // ================= 侧边栏高性能防抖引擎 =================
        let sidebarDebounceTimer = null;

        // UI 防抖剥离：保护主线程，密集拖拽和画图时不卡顿
        function debouncedUpdateSidebar() {
            clearTimeout(sidebarDebounceTimer);
            sidebarDebounceTimer = setTimeout(() => {
                if (state.sidebarMode === 'snippets') {
                    renderSnippetsSidebar();
                } else if (state.sidebarMode === 'search') {
                    // 搜索模式由其专属引擎接管，保持不变
                } else {
                    updateSidebar();
                }
            }, 150); // 150ms 延时完美平衡跟手度与性能
        }

        function refreshUI(changedPages = null) {
            // 画布局部重绘（极速，立即执行，保证阅读不卡）
            (changedPages || [...pageWrappers.keys()]).forEach(pageNum => {
                if (/^\d+$/.test(String(pageNum))) renderAnnotations(Number(pageNum), true);
            });
            updateCrossPageArrows(changedPages);
            // 侧边栏的DOM重排交由防抖队列处理
            debouncedUpdateSidebar();
        }

        // 捕获阶段统一接管 Ctrl+S / Cmd+S，防止子面板 stopPropagation 导致弹出浏览器原生「另存网页为 HTML」对话框
        window.addEventListener('keydown', (e) => {
            if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey &&
                (e.code === 'KeyS' || String(e.key || '').toLowerCase() === 's')) {
                e.preventDefault();
                if (!e.repeat) performSave();
            }
        }, true);

        document.addEventListener('keydown', (e) => {
            // 智能判断：当前事件目标或焦点是否位于文本输入框(INPUT/TEXTAREA/SELECT/contenteditable)内
            const isTyping = window.isReaderTypingEvent
                ? window.isReaderTypingEvent(e)
                : Boolean(
                    e.target && (
                        e.target.tagName === 'INPUT' ||
                        e.target.tagName === 'TEXTAREA' ||
                        e.target.tagName === 'SELECT' ||
                        e.target.isContentEditable ||
                        e.target.closest?.('[contenteditable="true"]')
                    )
                );
            const matchKey = window.matchReaderKey || ((ev, code, ...keys) => (code && ev.code === code) || keys.includes(String(ev.key || '').toLowerCase()));

            if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey) {
                if (matchKey(e, 'KeyZ', 'z')) {
                    if (isTyping) return;
                    e.preventDefault(); undo();
                    return;
                }
                if (matchKey(e, 'KeyY', 'y')) {
                    if (isTyping) return;
                    e.preventDefault(); redo();
                    return;
                }
                if (matchKey(e, 'KeyF', 'f')) {
                    e.preventDefault(); toggleSearch();
                    return;
                }
            }

            // 只有在非打字状态、无遮罩模态框、焦点不在展开的导图内、未被其他组件拦截，且没有按住 Ctrl/Alt/Meta 等修饰键时才触发；
            // 非编辑态按物理键码 e.code 兜底，不再被中文输入法残留的 keyCode === 229 / Process 误杀。
            const mmPanel = document.getElementById('mindmap-panel');
            const inMindmapFocus = Boolean(
                mmPanel && !mmPanel.classList.contains('hidden') && (
                    (e.target instanceof Node && mmPanel.contains(e.target)) ||
                    (document.activeElement instanceof Node && mmPanel.contains(document.activeElement))
                )
            );
            if (!e.defaultPrevented && !e.repeat && !isTyping && !inMindmapFocus &&
                !window.isReaderModalOrOverlayBlockingKeys?.() &&
                !e.ctrlKey && !e.metaKey && !e.altKey) {
                if (matchKey(e, 'KeyZ', 'z')) {
                    e.preventDefault();
                    const highlightBtn = document.querySelector('button[data-tool="highlight"]');
                    if (highlightBtn) highlightBtn.click(); // 多次按下在高亮/自由高亮块/关闭间切换
                } else if (matchKey(e, 'KeyX', 'x')) {
                    e.preventDefault();
                    const underlineBtn = document.querySelector('button[data-tool="underline"]');
                    if (underlineBtn) underlineBtn.click(); // 多次按下会自动在下划线/直线/关闭间切换
                } else if (matchKey(e, 'KeyC', 'c')) {
                    e.preventDefault();
                    const parenthesisBtn = document.querySelector('button[data-tool="parenthesis"]');
                    if (parenthesisBtn) parenthesisBtn.click(); // 多次按下在括号/矩形框/自由括号/关闭间切换
                }
            }
        });

        document.addEventListener('click', (e) => {
            // 原有的笔记弹窗关闭逻辑：
            // 点击弹窗外部时，输入框里已经打好的内容按「保存」处理（落库 + 存本地 + 进撤销栈），不再回滚丢弃。
            if (!els.noteModal.classList.contains('hidden')
                && !e.target.closest('#note-modal')
                && !e.target.closest('#note-typo-popover')) {
                if (typeof commitNoteEdit === 'function') commitNoteEdit();
                if (typeof closeAnnoColorPopover === 'function') closeAnnoColorPopover();
                window.TypoChecker?.reset?.();
                window.blurReaderFocusWithin?.(els.noteModal);
                delete els.noteModal.dataset.offscreenDock;
                delete els.noteModal.dataset.offscreenPreviewHeight;
                els.noteModal.classList.remove('is-offscreen-docked');
                els.noteModal.classList.add('hidden');
                state.activeAnnotationId = null;
                state.isEditingNote = false;
                clearTimeout(state.livePreviewTimer);
                // 编辑器已关：按源码把文本块重建干净，否则幻影节点会把公式内容一起带走。
                if (typeof endCursorTracking === 'function') endCursorTracking();
            }

            if (state.isOutlineOpen && !e.target.closest('#outline-panel') && !e.target.closest('#outline-trigger-btn')) {
                toggleOutline(false);
            }
            if (state.isTimePanelOpen && !e.target.closest('#time-panel') && !e.target.closest('#time-trigger-btn')) {
                if (typeof toggleTimePanel === 'function') toggleTimePanel(false);
            }
        });

        function updateSaveStatus(isDirty) {
            state.unsavedChanges = isDirty;
            if (isDirty) {
                els.saveStatusBtn.classList.remove('btn-saved'); els.saveStatusBtn.classList.add('btn-unsaved');
                els.saveIcon.className = 'ph ph-floppy-disk text-2xl animate-pulse'; 
                els.saveStatusBtn.title = (state.localFilePath || state.fileHandle) ? "点击覆盖保存到原文件" : "点击保存更改到本地";
            } else {
                els.saveStatusBtn.classList.remove('btn-unsaved'); els.saveStatusBtn.classList.add('btn-saved');
                els.saveIcon.className = 'ph ph-check-circle text-2xl'; 
                els.saveStatusBtn.title = "所有更改已保存";
            }
        }
        
        // 彻底脱离主渲染链条，后台默默提取庞大的 Hex 字典，拒绝阻塞首屏！
        async function runAsyncWakeUpTail(file, fingerprint, loadToken, firstPaint) {
            const isStale = () => state.loadToken !== loadToken;

            let embeddedAnnos = {};
            let embeddedGrids = {};
            let localAnnos = {};
            let localDraft = null;
            const session = draftSession;
            let pendingDrafts = [];
            let localGrids = {};
            let localGridDraft = null;
            const pendingKey = getPendingDraftKey(file, state.localFilePath);

            // Identify the complete document before touching its cache. A PDF.js
            // prefix fingerprint can belong to several unrelated PDFs.
            await afterPdfPaint(firstPaint);
            if (isStale()) return;
            try {
                const result = await readEmbeddedAnnotations(file, loadToken, true);
                if (isStale()) return;
                embeddedAnnos = result.annotations || {};
                embeddedGrids = result.pageGrids || {};
                fingerprint = result.fingerprint || '';
                session.readError = !!result.annotationError;
            } catch (e) {
                fingerprint = '';
                session.readError = true;
                console.warn('文档身份及内嵌批注读取失败，已跳过本地缓存恢复:', e);
            }
            if (isStale()) return;
            state.fingerprint = session.fingerprint = fingerprint;
            if (!isAnnotationTable(embeddedAnnos)) embeddedAnnos = {};
            if (typeof isPageGridTable === 'function' && !isPageGridTable(embeddedGrids)) embeddedGrids = {};

            try {
                // 1. 极速读取本地 indexedDB 缓存（无阻塞）
                const localKey = `pdf_annos_${fingerprint}`;
                const localGridKey = `pdf_grids_${fingerprint}`;
                await Promise.all([
                    annotationStorageWrites.get(localKey)?.promise,
                    pageGridStorageWrites.get(localGridKey)?.promise,
                    pendingKey ? annotationStorageWrites.get(pendingKey)?.promise : undefined
                ]);
                if (isStale()) return;
                const [localData, localGridData, pendingData] = await Promise.all([
                    fingerprint ? localforage.getItem(localKey) : null,
                    fingerprint ? localforage.getItem(localGridKey) : null,
                    pendingKey ? localforage.getItem(pendingKey) : null
                ]);
                if (isStale()) return;
                if (localData) {
                    localAnnos = typeof localData === 'string' ? JSON.parse(localData) : localData;
                    if (!isAnnotationTable(localAnnos)) throw new Error('本地批注格式无效');
                    localDraft = localAnnos.__readerLocalState;
                    delete localAnnos.__readerLocalState;
                }
                session.annos = localDraft?.revision;
                if (pendingData) {
                    const identity = await pendingIdentity(file);
                    if (isStale()) return;
                    pendingDrafts = Object.values(pendingData).filter(d =>
                        d.identity === identity && d.sessionId !== session.id && isAnnotationTable(d.annotations));
                }
                if (localGridData) {
                    localGrids = typeof localGridData === 'string' ? JSON.parse(localGridData) : localGridData;
                    localGridDraft = localGrids?.__readerLocalState;
                    session.grids = localGridDraft?.revision;
                    if (localGrids && typeof localGrids === 'object') delete localGrids.__readerLocalState;
                    if (typeof isPageGridTable === 'function' && !isPageGridTable(localGrids)) localGrids = {};
                }

            } catch (e) { 
                localAnnos = {}; localDraft = null;
                pendingDrafts = [];
                localGrids = {}; localGridDraft = null;
                console.warn('本地批注缓存读取失败:', e);
            }
            if (isStale()) return;

            // 2. 自动分格数据合并（仅存本地 PDF 与 IndexedDB，不进撤销栈、不上传云端）
            const cleanGridsMap = (obj) => (typeof serializePageGridsClean === 'function' ? serializePageGridsClean(obj) : (obj || {}));
            const cleanEmbeddedGrids = cleanGridsMap(embeddedGrids);
            const cleanLocalGrids = cleanGridsMap(localGrids);
            const liveEditsBeforeRestore = cleanGridsMap(state.pageGrids);
            state.pageGridBase = JSON.stringify(cleanEmbeddedGrids);
            let restoredGrids = Object.keys(cleanEmbeddedGrids).length > 0 ? { ...cleanEmbeddedGrids } : { ...cleanLocalGrids };
            if (localGridDraft?.unsaved) {
                restoredGrids = { ...cleanEmbeddedGrids, ...cleanLocalGrids };
                let baseObj = {};
                try { baseObj = cleanGridsMap(JSON.parse(localGridDraft.base || '{}')); } catch (_) {}
                for (const k of Object.keys(baseObj)) {
                    if (!Object.prototype.hasOwnProperty.call(cleanLocalGrids, k)) delete restoredGrids[k];
                }
                if (JSON.stringify(restoredGrids) !== state.pageGridBase) updateSaveStatus(true);
            }
            for (const draft of pendingDrafts) {
                if (draft.grids) Object.assign(restoredGrids, cleanGridsMap(draft.grids));
            }
            Object.assign(restoredGrids, liveEditsBeforeRestore);
            state.pageGrids = restoredGrids;
            if (Object.keys(state.pageGrids).length > 0) {
                const mountedPages = new Set(state.pagesRendered);
                if (typeof pageWrappers !== 'undefined' && pageWrappers?.keys) {
                    for (const p of pageWrappers.keys()) mountedPages.add(p);
                }
                mountedPages.forEach(pageNum => {
                    if (state.pageGrids[pageNum]) window.PageAutoGrid?.refreshPageTextLayer?.(pageNum);
                });
            }
            window.PageAutoGrid?.updateHudButton?.();

            // 3. 数据合并与状态初始化
            // 保持内嵌优先、本地兜底，并保留恢复期间的新编辑及对应的撤销增量。
            const cleanAnnosMap = (obj) => (typeof serializeAnnotationsClean === 'function' ? serializeAnnotationsClean(obj) : obj);
            const cleanEmbedded = cleanAnnosMap(embeddedAnnos);
            const cleanLocal = cleanAnnosMap(localAnnos);
            state.annotationBase = JSON.stringify(cleanEmbedded);
            let restored = Object.keys(cleanEmbedded).length > 0 ? cleanEmbedded : cleanLocal;
            if (localDraft?.unsaved && typeof localDraft.base === 'string') {
                try {
                    // PDF 在另一窗口更新过时，保留外部新增内容，并重新应用本机的增删改。
                    restored = JSON.parse(state.annotationBase);
                    applyAnnotationChanges(restored, cleanAnnosMap(JSON.parse(localDraft.base)), cleanLocal);
                    updateSaveStatus(true);
                } catch (error) { console.warn('本地草稿恢复失败:', error); }
            }
            if (pendingDrafts.length) {
                restored = clonePlainSnapshot(cleanAnnosMap(restored));
                for (const draft of pendingDrafts) applyAnnotationChanges(restored, {}, cleanAnnosMap(draft.annotations));
                updateSaveStatus(true);
            }
            restoreAnnotationsPreservingEdits(cleanAnnosMap(restored));
            updateCrossPageArrows();
            state.annotationsLoading = false;
            showRecoveryButton(fingerprint);

            if (state.annotations['settings'] && typeof state.annotations['settings'].pageOffset === 'number') {
                state.pageOffset = state.annotations['settings'].pageOffset;
                
                // 如果曾经设置过偏移，恢复右上角 UI 按钮的状态
                if (state.pageOffset > 0) {
                    els.resetOffsetBtn.classList.remove('hidden');
                    els.resetOffsetBtn.classList.add('flex');
                    els.setOffsetBtn.classList.add('hidden');
                    els.setOffsetBtn.classList.remove('flex');
                }
                
                // 强制下一帧重新渲染 HUD
                state.currentPhysicalPage = -1;
                updateHUDAndOutline(); 
            }

            updateSidebar();

            // 4. 时空空降：在当前用户正看着的所有已挂载页面上，瞬间叠加批注！
            const pagesToAnnotate = new Set(state.pagesRendered);
            if (typeof pageWrappers !== 'undefined' && pageWrappers?.keys) {
                for (const p of pageWrappers.keys()) pagesToAnnotate.add(p);
            }
            pagesToAnnotate.forEach(pageNum => {
                renderAnnotations(pageNum);
            });
            window.MindMap?.onAnnotationsLoaded?.();

            // ================= 自动恢复到上次阅读的页码 =================
            // 兼容旧数据：若内嵌(embedded)版本缺少 lastPage，但本地缓存有，则补上
            if ((!state.annotations['settings'] || !state.annotations['settings'].lastPage)
                && localAnnos['settings'] && localAnnos['settings'].lastPage) {
                if (!state.annotations['settings']) state.annotations['settings'] = {};
                state.annotations['settings'].lastPage = localAnnos['settings'].lastPage;
            }

            const writes = [];
            if (Object.keys(embeddedAnnos).length || state.unsavedChanges) writes.push(saveAnnotationsToStorage());
            if (Object.keys(embeddedGrids).length || Object.keys(state.pageGrids).length) writes.push(savePageGridsToStorage());
            if (fingerprint && pendingKey && (pendingDrafts.length || session.pending)) {
                // A crash between the two writes must leave the original recovery copy intact.
                Promise.all([...writes, session.pending]).then(results => {
                    if (results.includes(false)) return;
                    return withDraftLock(pendingKey, async () => {
                        const bucket = await localforage.getItem(pendingKey);
                        if (!bucket) return;
                        for (const d of pendingDrafts) {
                            if (bucket[d.sessionId]?.revision === d.revision) delete bucket[d.sessionId];
                        }
                        delete bucket[session.id];
                        if (Object.keys(bucket).length) await localforage.setItem(pendingKey, bucket);
                        else await localforage.removeItem(pendingKey);
                    });
                }).catch(error => console.warn('保留临时草稿', error));
            }
            const restoreScrollTop = els.container.scrollTop;
            if (restoreScrollTop > 5) return; // 已经开始阅读时，不让迟到的恢复把用户拉回去。
            // 等待首屏布局稳定后恢复：150ms 先快速到位；700ms 后若用户未手动滚动则再校准一次
            // （第二次校准兼容异形页渲染后对 pageDimensions 的尺寸修正）
            setTimeout(() => {
                if (isStale() || Math.abs(els.container.scrollTop - restoreScrollTop) >= 5) return;
                restoreLastPage();
                setTimeout(() => {
                    if (!isStale() && lastRestoreScrollTop !== null
                        && Math.abs(els.container.scrollTop - lastRestoreScrollTop) < 5) {
                        restoreLastPage();
                    }
                }, 700);
            }, 150);
        }

        // 📌 恢复上次阅读页码：坐标计算与 HUD 视界雷达 (updateHUDAndOutline) 完全同源
        let lastRestoreScrollTop = null;

        function restoreLastPage() {
            if (!state.annotations || !state.annotations['settings']) return;
            const targetPage = parseInt(state.annotations['settings'].lastPage, 10);
            if (!(targetPage > 1) || state.pageDimensions.length === 0) return;

            const targetScrollTop = pdfPageTop(Math.min(targetPage, state.pageDimensions.length));
            els.container.scrollTop = targetScrollTop;
            lastRestoreScrollTop = targetScrollTop;
        }

        const draftId = () => crypto.randomUUID?.() || Date.now() + '-' + Math.random().toString(36).slice(2);
        let draftSession = { id: draftId() };
        function getPendingDraftKey(file = state.rawFile, localPath = state.localFilePath) {
            if (!file) return '';
            if (localPath && file.__etag) return 'pdf_annos_pending_v2_path_' + localPath + '|' + file.__etag;
            return 'pdf_annos_pending_v2_file_' + file.name + '|' + (file.__byteSize || file.size);
        }

        // Name/size locate a bucket only. Verify all bytes in bounded blocks, and
        // pay the cost only on early edits or when such a bucket actually exists.
        const pendingIdentities = new WeakMap();
        function pendingIdentity(file) {
            if (file.__etag && file.__localPath) return file.__localPath + '|' + file.__etag;
            if (!pendingIdentities.has(file)) pendingIdentities.set(file, (async () => {
                const block = 4 * 1024 * 1024;
                if (file.__streamUrl || !file.slice) return readerContentHash(await file.arrayBuffer());
                const hashes = [];
                for (let i = 0; i < file.size; i += block) {
                    hashes.push(await readerContentHash(await file.slice(i, i + block).arrayBuffer()));
                }
                return readerContentHash(new TextEncoder().encode(hashes.join('')));
            })());
            return pendingIdentities.get(file);
        }

        function chooseLocalRangeChunkSize(byteSize = 0) {
            const bytes = Number(byteSize) || 0;
            if (bytes >= 16 * 1024 * 1024) return 524288; // 512 KiB for large textbooks (>= 16 MiB)
            if (bytes >= 2 * 1024 * 1024) return 262144;  // 256 KiB for medium textbooks (2-16 MiB)
            return 65536;                                 // 64 KiB for smaller PDFs (< 2 MiB)
        }
        window.chooseLocalRangeChunkSize = chooseLocalRangeChunkSize;

        function buildLocalStreamDocParams(file) {
            const cmapsAbsoluteUrl = new URL('./lib/cmaps/', window.location.href).href;
            const standardFontsAbsoluteUrl = new URL('./lib/standard_fonts/', window.location.href).href;
            return {
                url: file.__streamUrl,
                length: file.__byteSize || undefined,
                rangeChunkSize: chooseLocalRangeChunkSize(file.__byteSize),
                disableAutoFetch: true,
                disableStream: true,
                cMapUrl: cmapsAbsoluteUrl,
                cMapPacked: true,
                standardFontDataUrl: standardFontsAbsoluteUrl,
                fontExtraProperties: true
            };
        }

        let _streamRefreshSeq = 0;
        async function refreshActiveLocalPdfStream(nextFile, expectedLoadToken) {
            if (!nextFile?.__streamUrl || state.loadToken !== expectedLoadToken) return false;
            const refreshSeq = ++_streamRefreshSeq;
            const freshTask = pdfjsLib.getDocument(buildLocalStreamDocParams(nextFile));
            try {
                const freshDoc = await freshTask.promise;
                if (state.loadToken !== expectedLoadToken || refreshSeq !== _streamRefreshSeq || state.rawFile !== nextFile) {
                    freshTask.destroy().catch(() => {});
                    return false;
                }
                const oldTask = state.loadingTask;
                const oldDoc = state.pdfDoc;
                state.loadingTask = freshTask;
                state.pdfDoc = freshDoc;
                if (typeof window.detachPdfDocResources === 'function') {
                    window.detachPdfDocResources(oldDoc);
                }
                const oldResource = oldTask || oldDoc;
                if (oldResource && oldResource !== freshTask && oldResource !== freshDoc) {
                    oldResource.destroy().catch(() => {});
                }
                if (typeof refreshPdfRenderWindow === 'function') {
                    refreshPdfRenderWindow();
                }
                return true;
            } catch (err) {
                freshTask.destroy().catch(() => {});
                console.warn('本地 PDF 流句柄热切换失败:', err);
                return false;
            }
        }
        window.refreshActiveLocalPdfStream = refreshActiveLocalPdfStream;

        function createLocalStreamFile(localPath, fileName, byteSize = 0, etag = '') {
            const safeName = fileName || String(localPath || '').split(/[\\/]/).pop() || 'document.pdf';
            const streamUrl = '/api/read-file?path=' + encodeURIComponent(localPath)
                + (etag ? '&_v=' + encodeURIComponent(etag) : '&_t=' + Date.now());
            const file = new File([], safeName, { type: 'application/pdf' });
            Object.defineProperties(file, {
                __localPath: { value: localPath, configurable: true },
                __etag: { value: etag, configurable: true },
                __streamUrl: { value: streamUrl, configurable: true },
                __byteSize: { value: Number(byteSize) || 0, configurable: true },
                arrayBuffer: {
                    value: async function () {
                        const resp = await fetch(streamUrl);
                        if (etag && resp.headers.get('ETag') && etag !== resp.headers.get('ETag')) throw new Error('文件版本已变动，请重新打开。');
                        if (!resp.ok) throw new Error(`读取文件失败 (HTTP ${resp.status})`);
                        return await resp.arrayBuffer();
                    },
                    configurable: true
                }
            });
            return file;
        }
        window.createLocalStreamFile = createLocalStreamFile;

        async function openLocalStreamFile(localPath, fallbackName = '') {
            const safeName = fallbackName || String(localPath || '').split(/[\\/]/).pop() || 'document.pdf';
            const readUrl = '/api/read-file?path=' + encodeURIComponent(localPath);
            let headResp = null;
            try {
                headResp = await fetch(readUrl, { method: 'HEAD' });
            } catch (_) {
                headResp = null;
            }
            if (headResp && headResp.status !== 405 && headResp.status !== 501) {
                if (!headResp.ok) {
                    throw new Error(`读取文件失败 (HTTP ${headResp.status})`);
                }
                if ((headResp.headers.get('Accept-Ranges') || '').toLowerCase() === 'bytes') {
                    const byteSize = Number(headResp.headers.get('Content-Length')) || 0;
                    const etag = headResp.headers.get('ETag') || '';
                    return createLocalStreamFile(localPath, safeName, byteSize, etag);
                }
            }
            const fileResp = await fetch(readUrl);
            if (!fileResp.ok) {
                throw new Error(`读取文件失败 (HTTP ${fileResp.status})`);
            }
            const blob = await fileResp.blob();
            const file = new File([blob], safeName, { type: 'application/pdf' });
            file.__etag = fileResp.headers.get('ETag') || '';
            return file;
        }
        window.openLocalStreamFile = openLocalStreamFile;
        const annotationStorageWrites = new Map();
        const pageGridStorageWrites = new Map();
        function withDraftLock(key, write) {
            return navigator.locks ? navigator.locks.request('pdf-draft:' + key, write) : write();
        }

        const recoveryButton = document.getElementById('recover-draft-btn');
        function showRecoveryButton(fingerprint) {
            recoveryButton?.classList.add('hidden');
            if (!fingerprint) return;
            localforage.getItem('pdf_conflicts_' + fingerprint).then(versions => {
                if (state.fingerprint === fingerprint && versions && Object.keys(versions).length) {
                    recoveryButton?.classList.remove('hidden');
                }
            }).catch(error => console.warn('冲突草稿读取失败', error));
        }

        async function preserveConflict(session, kind, snapshot) {
            const key = 'pdf_conflicts_' + session.fingerprint;
            await withDraftLock(key, async () => {
                const versions = await localforage.getItem(key) || {};
                const branch = versions[session.id] ||= {};
                branch[kind] = snapshot;
                branch.savedAt = Date.now();
                branch.revision = draftId();
                await localforage.setItem(key, versions);
            });
            if (session === draftSession) recoveryButton?.classList.remove('hidden');
            if (!session.conflict) {
                session.conflict = true;
                alert('另一窗口已更改这份文档。已单独保留当前修改。请重新打开文档，在批注列表中点击“恢复冲突草稿”核对。');
            }
        }

        let recoveringConflict = false;
        recoveryButton?.addEventListener('click', async () => {
            if (recoveringConflict) return;
            const session = draftSession;
            if (state.annotationsLoading) {
                try { await state.annotationsReady; } catch (_) {}
                if (session !== draftSession || state.annotationsLoading) return;
            }
            if (session.conflict) return alert('请先重新打开文档，加载其他窗口保存的版本。');
            const key = 'pdf_conflicts_' + session.fingerprint;
            recoveringConflict = true;
            try {
                const branches = await localforage.getItem(key) || {};
                for (const [id, branch] of Object.entries(branches)) {
                    if (session !== draftSession) return;
                    const when = new Date(branch.savedAt).toLocaleString();
                    if (!confirm('恢复 ' + when + ' 的冲突草稿？同一条批注或分格的改动将以草稿为准，包含删除操作。取消可保留草稿。')) continue;
                    if (branch.annos) {
                        const { __readerLocalState: meta, ...incoming } = branch.annos;
                        window.MindMap?.commitActiveEdit?.();
                        if (state.isEditingNote) commitNoteEdit();
                        performAction(() => applyAnnotationChanges(state.annotations, JSON.parse(meta?.base || '{}'), incoming));
                        window.MindMap?.onAnnotationsLoaded?.();
                    }
                    if (branch.grids) {
                        const { __readerLocalState: meta, ...incoming } = branch.grids;
                        const base = JSON.parse(meta?.base || '{}');
                        for (const n of new Set([...Object.keys(base), ...Object.keys(incoming)])) {
                            if (JSON.stringify(incoming[n]) === JSON.stringify(base[n])) continue;
                            if (incoming[n]) state.pageGrids[n] = incoming[n];
                            else delete state.pageGrids[n];
                            window.PageAutoGrid?.refreshPageTextLayer?.(Number(n));
                        }
                    }
                    updateSaveStatus(true);
                    const writes = await Promise.all([saveAnnotationsToStorage(), savePageGridsToStorage()]);
                    if (writes.includes(false) || session.conflict) return;
                    await withDraftLock(key, async () => {
                        const latest = await localforage.getItem(key);
                        if (latest?.[id]?.revision !== branch.revision) return;
                        delete latest[id];
                        if (Object.keys(latest).length) await localforage.setItem(key, latest);
                        else await localforage.removeItem(key);
                    });
                }
                if (session === draftSession) showRecoveryButton(session.fingerprint);
            } catch (error) { alert('冲突草稿仍保留在本机。' + error.message); }
            finally { recoveringConflict = false; }
        });

        async function writeDraft(key, { snapshot, session, kind, file }) {
            const identity = file ? await pendingIdentity(file) : null;
            return withDraftLock(key, async () => {
                const current = await localforage.getItem(key);
                if (file) {
                    const bucket = current || {};
                    bucket[session.id] = { ...snapshot, identity, sessionId: session.id, revision: draftId() };
                    await localforage.setItem(key, bucket);
                    return;
                }
                const previous = typeof current === 'string' ? JSON.parse(current) : current;
                const prior = previous?.__readerLocalState;
                const meta = snapshot.__readerLocalState;
                if (session.conflict && meta.unsaved) {
                    await preserveConflict(session, kind, snapshot);
                    return;
                }
                // A passive tab never clears a different editor's pending changes.
                if (prior && prior.revision !== session[kind]) {
                    if (!meta.unsaved) return;
                    if (prior.unsaved || prior.base !== meta.base) {
                        await preserveConflict(session, kind, snapshot);
                        return;
                    }
                }
                // An unedited reopen must not advance the revision or steal
                // ownership from a tab that is still editing the same draft.
                // Skip expensive double JSON.stringify when this session already owns an active dirty draft.
                const isOwnActiveDirty = Boolean(prior && prior.revision === session[kind] && meta.unsaved && prior.unsaved && prior.base === meta.base);
                if (!isOwnActiveDirty && prior && prior.unsaved === meta.unsaved && prior.base === meta.base) {
                    delete previous.__readerLocalState;
                    const { __readerLocalState, ...data } = snapshot;
                    if (JSON.stringify(previous) === JSON.stringify(data)) return;
                }
                meta.revision = draftId();
                await localforage.setItem(key, snapshot);
                session[kind] = meta.revision;
            });
        }

        const failedDrafts = new Map();
        function enqueueStorageWrite(storeMap, key, snapshot, errLabel, file = null) {
            const session = draftSession;
            const kind = storeMap === pageGridStorageWrites ? 'grids' : 'annos';
            const job = { snapshot, session, kind, file };
            let entry = storeMap.get(key);
            if (entry) {
                if (entry.queue.at(-1)?.session === session) entry.queue.pop();
                entry.queue.push(job);
                return entry.promise;
            }
            entry = { queue: [job] };
            storeMap.set(key, entry);
            entry.promise = Promise.resolve().then(async () => {
                let ok = true;
                while (entry.queue.length) {
                    const next = entry.queue.shift();
                    try {
                        if (await writeDraft(key, next) === false) ok = false;
                        failedDrafts.delete(key);
                    } catch (error) {
                        ok = false;
                        if (next.file || next.snapshot.__readerLocalState?.unsaved) failedDrafts.set(key, next);
                        console.error(errLabel, error);
                        if (!next.session.warned) {
                            next.session.warned = true;
                            alert('本地草稿写入失败，请检查可用空间并保存 PDF 后再关闭。');
                        }
                    }
                }
                storeMap.delete(key);
                return ok;
            });
            return entry.promise;
        }

        async function flushDraftWrites() {
            while (annotationStorageWrites.size || pageGridStorageWrites.size) {
                await Promise.all([...annotationStorageWrites.values(), ...pageGridStorageWrites.values()].map(e => e.promise));
            }
            for (const [key, job] of failedDrafts) {
                if (await writeDraft(key, job) === false) return false;
                if (failedDrafts.get(key) === job) failedDrafts.delete(key);
            }
            return !failedDrafts.size;
        }
        function clonePlainSnapshot(obj) {
            if (typeof structuredClone === 'function') {
                try { return structuredClone(obj); } catch (_) {}
            }
            return JSON.parse(JSON.stringify(obj));
        }
        function savePageGridsToStorage() {
            if (!state.fingerprint || state.annotationsLoading) return savePendingDraft();
            const key = `pdf_grids_${state.fingerprint}`;
            const cleanGrids = typeof serializePageGridsClean === 'function' ? serializePageGridsClean(state.pageGrids) : (state.pageGrids || {});
            const serialized = JSON.stringify(cleanGrids);
            const snapshot = JSON.parse(serialized);
            snapshot.__readerLocalState = {
                unsaved: serialized !== (state.pageGridBase || '{}'),
                base: state.pageGridBase || '{}'
            };
            state.pageGridsDirty = false;
            return enqueueStorageWrite(pageGridStorageWrites, key, snapshot, 'Local page grid save error');
        }
        window.savePageGridsToStorage = savePageGridsToStorage;
        function savePendingDraft() {
            if (!state.pdfDoc || !(state.unsavedChanges || state.pageGridsDirty)) return;
            const key = getPendingDraftKey();
            if (!key) return false;
            const snapshot = clonePlainSnapshot({
                annotations: serializeAnnotationsClean(state.annotations),
                grids: typeof serializePageGridsClean === 'function' ? serializePageGridsClean(state.pageGrids) : state.pageGrids
            });
            return draftSession.pending = enqueueStorageWrite(annotationStorageWrites, key, snapshot, '临时草稿写入失败', state.rawFile);
        }

        function saveAnnotationsToStorage() {
            if (!state.fingerprint || state.annotationsLoading) return savePendingDraft();
            
            // ================= 新增：条件拦截记录最后阅读位置 =================
            // 只有在文档处于有新修改（unsavedChanges 为真）状态时，正常保存才会带上页码。
            // 完美拦截干净状态下你用空格(Ctrl+S)抓手工具乱触发位置更新。
            if (state.unsavedChanges) {
                if (!state.annotations['settings']) {
                    state.annotations['settings'] = {};
                }
                if (state.currentPhysicalPage && state.currentPhysicalPage > 0) {
                    state.annotations['settings'].lastPage = state.currentPhysicalPage;
                }
            }
            // =======================================================

            const key = `pdf_annos_${state.fingerprint}`;
            // 捕获独立快照；同一文档串行写入，避免迟到的旧写入回滚新批注。
            // 元信息只进入 IndexedDB，导出和 PDF 内嵌仍沿用原有格式。
            const snapshot = clonePlainSnapshot(typeof serializeAnnotationsClean === 'function' ? serializeAnnotationsClean(state.annotations) : state.annotations);
            snapshot.__readerLocalState = { unsaved: state.unsavedChanges, base: state.annotationBase };
            return enqueueStorageWrite(annotationStorageWrites, key, snapshot, 'Local data save error');
        }

        let isOpeningInNewWindow = false;
        function readerMessageOrigin() {
            return window.location.origin === 'null' ? '*' : window.location.origin;
        }

        // 🎨 保存模式指示器
        //    绿色标题 = 「本地原位保存模式」（快捷入口，或 Ctrl+点击开出来的新标签页）—— 唯一的染色信号；
        //    文件句柄模式（主按钮 / 下拉新页打开）虽然同样能原位覆盖，但不再染色，信息只放在 title 悬浮提示里；
        //    两种都没有时才是降级：灰标题 + 一行小字「另存为模式」。
        function updateDocMeta() {
            const isLocalPathMode = !!state.localFilePath;
            const canSaveInPlace = isLocalPathMode || !!state.fileHandle;
            if (els.docTitle) {
                els.docTitle.classList.toggle('text-green-600', isLocalPathMode);
                els.docTitle.classList.toggle('text-gray-500', !isLocalPathMode);
                const mode = isLocalPathMode ? '保存方式：原位覆盖（本地路径）'
                    : canSaveInPlace ? '保存方式：原位覆盖（文件句柄）'
                    : '保存方式：另存为 / 下载副本';
                els.docTitle.title = (els.docTitle.textContent || '未打开文档') + '\n' + mode;
            }
            if (!els.docMeta) return;
            if (canSaveInPlace) {
                els.docMeta.classList.add('hidden');
            } else {
                els.docMeta.textContent = '另存为模式 · 无法原位覆盖';
                els.docMeta.classList.remove('hidden', 'text-green-600');
                els.docMeta.classList.add('text-gray-400');
            }
        }

        // newWindow：本次是否要在新标签页并行打开（由调用方显式传入，避免全局标志残留串味）
        // localPath ：本次文件在磁盘上的真实路径（快捷入口提供），用于原位静默保存
        function freshReaderWindowUrl() {
            const url = new URL(window.location.href);
            url.search = '';
            url.hash = '';
            url.searchParams.set('_readerLoad', window.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`);
            return url;
        }
        function pruneReaderWindows() {
            window._readerChildWindows = (window._readerChildWindows || []).filter(w => w && !w.closed);
        }
        window.addEventListener('focus', pruneReaderWindows);
        window.addEventListener('message', event => {
            if (event.origin !== location.origin || event.data?.action !== 'READER_CHILD_CLOSED') return;
            window._readerChildWindows = (window._readerChildWindows || []).filter(w => w !== event.source && !w.closed);
        });
        window.addEventListener('pagehide', event => {
            if (!event.persisted && window.opener) {
                try { window.opener.postMessage({ action: 'READER_CHILD_CLOSED' }, readerMessageOrigin()); } catch (_) {}
            }
        });
        function trackChildWindow(win) {
            pruneReaderWindows();
            if (win) window._readerChildWindows.push(win);
            return win;
        }
        function generateSessionId() {
            if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
                return crypto.randomUUID();
            }
            return 'sid-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
        }
        async function processSelectedFile(file, handle, newWindow = false, localPath = null) {
            if (newWindow) {
                // 🚀 新窗口发信端模式：生成唯一暗号 (Session ID)
                const sid = generateSessionId();
                const target = freshReaderWindowUrl();
                target.searchParams.set('mode', 'receiver');
                target.searchParams.set('sid', sid);
                const newUrl = target.href;

                // 开新标签页：选完文件（或点完下拉项）之后立刻开，浏览器会把它切到前台
                const newWin = trackChildWindow(window.open(newUrl, '_blank'));
                if (!newWin) {
                    alert("未能打开新标签页：多半被浏览器的弹窗拦截拦住了。\n请在地址栏右侧允许本站弹窗后重试。");
                    return;
                }
                
                // 只要虫洞开着，我们就每隔 200ms 向里扔探测器，直到收到新窗口的回声。
                let pingTimer = setInterval(() => {
                    if (newWin && !newWin.closed) {
                        newWin.postMessage({ action: 'PING', sid: sid }, readerMessageOrigin());
                    } else {
                        cleanup(); // 新窗口被手动关闭了，停止探测
                    }
                }, 200);

                // 兜底：新页面若一直没回音（引擎没起、被扩展拦截），20 秒后也摘掉监听器与定时器，
                // 避免这个 once 用的 messageHandler 永久驻留
                let giveUpTimer = setTimeout(() => cleanup(), 20000);
                function cleanup() {
                    clearInterval(pingTimer);
                    clearTimeout(giveUpTimer);
                    window.removeEventListener('message', messageHandler);
                }

                // 注意这里要改成 async (e)，因为里面要用到 await
                const messageHandler = async (e) => {
                    if (e.source !== newWin || e.origin !== window.location.origin) return;
                    // 同时核对来源窗口、同源身份与此次打开的暗号。
                    if (e.data && (e.data.action === 'READY' || e.data.action === 'PONG') && e.data.sid === sid) {
                        cleanup(); // 收到回音，立即停止声呐

                        if (newWin) {
                            try {
                                // 尝试 A 计划：投递完整的高级门禁卡（在 VS Code 服务器环境下完美运行，支持原位保存）
                                newWin.postMessage({ type: 'TRANSFER_FILE', file: file, handle: handle }, readerMessageOrigin());
                            } catch (err) {
                                // 此时立刻放弃传送门禁卡，执行 B 计划：将 PDF 抽成纯粹的二进制水流，强行灌注过去！
                                console.warn("本地离线沙盒拦截：无法克隆物理文件句柄。启动二进制流降级传送...");
                                const arrayBuffer = await file.arrayBuffer();
                                newWin.postMessage({ 
                                    type: 'TRANSFER_BUFFER', 
                                    buffer: arrayBuffer, 
                                    name: file.name
                                }, readerMessageOrigin());
                            }
                        }
                    }
                };
                window.addEventListener('message', messageHandler);
            } else {
                await loadPDFFromFile(file, { handle, localPath });
            }
        }

        const LAST_OPEN_FOLDER_KEY = 'pdf_reader_last_open_folder';
        function extractParentFolder(pathStr) {
            if (!pathStr) return '';
            const cleaned = String(pathStr).replace(/[\\\/]+$/, '');
            const idx = Math.max(cleaned.lastIndexOf('\\'), cleaned.lastIndexOf('/'));
            if (idx < 0) return '';
            const parent = cleaned.slice(0, idx);
            return /^[A-Za-z]:$/.test(parent) ? parent + '\\' : parent;
        }

        function loadLastOpenFolder() {
            try {
                const saved = localStorage.getItem(LAST_OPEN_FOLDER_KEY);
                if (saved) return saved;
            } catch (_) {}
            return extractParentFolder(state.localFilePath || '');
        }

        function saveLastOpenFolder(filePath) {
            const folder = extractParentFolder(filePath);
            if (!folder) return;
            try {
                localStorage.setItem(LAST_OPEN_FOLDER_KEY, folder);
            } catch (_) {}
        }

        async function triggerFileSelect(newWindow = false) {
            // 统一采用与顶部快捷双按钮相同的后台系统文件选择与原位保存通道（不退全屏、保存无需授权确认）
            await pickAndOpenFileFromFolder(loadLastOpenFolder(), newWindow, { rememberFolder: true });
        }

        // 事件绑定：主按钮覆盖当前（支持 Ctrl/Cmd + 点击在新标签页打开），下拉图标在新标签页打开
        els.openBtn.addEventListener('click', (e) => {
            e.preventDefault();
            triggerFileSelect(!!(e.ctrlKey || e.metaKey));
        });
        if (els.openNewBtn) {
            els.openNewBtn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                triggerFileSelect(true);
            });
        }

        // =========================================================================
        // 📁 顶部快捷教材文件夹双按钮 (Quick Folder Shortcuts)
        // =========================================================================
        const QUICK_FOLDERS_KEY = 'pdf_reader_quick_folders';
        const DEFAULT_QUICK_FOLDERS = {
            btn1: {
                path: 'D:\\下载\\数学专业课',
                label: '数',
                name: '数学专业课'
            },
            btn2: {
                path: 'D:\\下载\\物理专业课',
                label: '物',
                name: '物理专业课'
            }
        };

        function loadQuickFoldersConfig() {
            try {
                const saved = localStorage.getItem(QUICK_FOLDERS_KEY);
                if (saved) {
                    const parsed = JSON.parse(saved);
                    return {
                        btn1: Object.assign({}, DEFAULT_QUICK_FOLDERS.btn1, parsed.btn1 || {}),
                        btn2: Object.assign({}, DEFAULT_QUICK_FOLDERS.btn2, parsed.btn2 || {})
                    };
                }
            } catch (e) {
                console.warn("读取快捷文件夹配置失败，使用默认配置:", e);
            }
            return JSON.parse(JSON.stringify(DEFAULT_QUICK_FOLDERS));
        }

        function saveQuickFoldersConfig(config) {
            try {
                localStorage.setItem(QUICK_FOLDERS_KEY, JSON.stringify(config));
            } catch (e) {
                console.error("保存快捷文件夹配置失败:", e);
            }
        }

        let quickFoldersConfig = loadQuickFoldersConfig();
        const quickFolderBtn1 = document.getElementById('quick-folder-btn-1');
        const quickFolderBtn2 = document.getElementById('quick-folder-btn-2');
        const quickFolderModal = document.getElementById('quick-folder-modal');
        const quickFolderPathInput = document.getElementById('quick-folder-path-input');
        const quickFolderLabelInput = document.getElementById('quick-folder-label-input');
        const quickFolderModalTitle = document.getElementById('quick-folder-modal-title');
        const closeQuickFolderBtn = document.getElementById('close-quick-folder-btn');
        const cancelQuickFolderBtn = document.getElementById('cancel-quick-folder-btn');
        const saveQuickFolderBtn = document.getElementById('save-quick-folder-btn');
        const resetQuickFolderBtn = document.getElementById('reset-quick-folder-btn');
        const browseQuickFolderBtn = document.getElementById('browse-quick-folder-btn');

        // 从完整路径里拆出「文件夹名」与「1 字简称」(如 D:\下载\数学专业课 → { name: '数学专业课', label: '数' })
        function parseFolderPath(pathStr) {
            const segs = (pathStr || '').replace(/[\\\/]+$/, '').split(/[\\\/]/);
            const name = segs[segs.length - 1] || '';
            return { name: name, label: name.substring(0, 1) };
        }

        function updateQuickFolderButtonsUI() {
            if (quickFolderBtn1) {
                const conf1 = quickFoldersConfig.btn1;
                // 按钮只有 19px 宽，简称统一截断成 1 个字（兼容历史遗留的 2 字配置）
                quickFolderBtn1.textContent = (conf1.label || '数').substring(0, 1);
                quickFolderBtn1.title = `${conf1.name || conf1.path} (${conf1.path})\n点击直接选择打开 PDF 教材\nCtrl + 点击：在新标签页并行打开\n右键更改设置`;
            }
            if (quickFolderBtn2) {
                const conf2 = quickFoldersConfig.btn2;
                quickFolderBtn2.textContent = (conf2.label || '物').substring(0, 1);
                quickFolderBtn2.title = `${conf2.name || conf2.path} (${conf2.path})\n点击直接选择打开 PDF 教材\nCtrl + 点击：在新标签页并行打开\n右键更改设置`;
            }
        }
        updateQuickFolderButtonsUI();

        let quickFolderBusy = false; // 防连点：原生选择窗口没关闭前，忽略重复点击

        // 🚀 核心：直接在目标文件夹中打开系统文件选择对话框，直接选取文件并加载
        // openInNewTab：Ctrl/Cmd + 点击 或 下拉菜单「新页打开」—— 选完文件后开一个新标签页，由它自己按路径读取
        async function pickAndOpenFileFromFolder(folderPath, openInNewTab = false, options = {}) {
            if (quickFolderBusy) return;
            quickFolderBusy = true;
            try {
                const resp = await fetch('/api/pick-file', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ folder: folderPath || '' })
                });
                const data = await resp.json();
                if (data.cancelled) {
                    return; // 用户取消选择，静默返回
                }
                if (!data.ok || !data.path) {
                    alert(`选择文件失败：${data.error || '未知错误'}`);
                    return;
                }
                const selectedName = data.name || data.path.split(/[\\/]/).pop() || 'document.pdf';
                if (!/\.pdf$/i.test(selectedName)) {
                    alert(`只支持打开 PDF 文件：\n${selectedName || data.path}`);
                    return;
                }
                if (options.rememberFolder) {
                    saveLastOpenFolder(data.path);
                }

                // 🚀 新标签页打开：新标签页自己按 URL 里的路径去读这份文件。
                //    选完文件才开页，开出来就在前台并且已经在加载；
                //    也不需要在当前窗口先下载一遍（省一份内存、少一次拷贝），且同样支持原位静默保存。
                if (openInNewTab) {
                    const target = freshReaderWindowUrl();            // 每次新开都绕过升级前的旧页面缓存
                    target.searchParams.set('open', data.path);       // 路径由 URLSearchParams 负责编码
                    const win = trackChildWindow(window.open(target.href, '_blank'));
                    if (!win) {
                        alert("未能打开新标签页：多半被浏览器的弹窗拦截拦住了。\n请在地址栏右侧允许本站弹窗后重试。");
                    }
                    return;
                }

                if (typeof window.flushPendingSpaceSave === 'function') {
                    await window.flushPendingSpaceSave();
                }

                // 🛡️ 换文档前的未保存提醒：批注只落在本地缓存里，没有写进 PDF 就先问一句
                if (state.unsavedChanges) {
                    const proceed = confirm(
                        `当前文档「${state.fileName || '未命名'}」还有未保存到 PDF 的批注改动。\n\n` +
                        `继续打开新文件不会删除本地缓存，但要重新打开这份文档才能继续编辑它。\n\n` +
                        `确定要打开「${selectedName}」吗？`
                    );
                    if (!proceed) return;
                }

                const file = await openLocalStreamFile(data.path, selectedName);

                // 带上磁盘真实路径，由 processSelectedFile 把它绑定为原位静默保存目标
                // await：PDF 真正加载完之前保持 quickFolderBusy，杜绝并发加载串味
                await processSelectedFile(file, null, false, data.path);
            } catch (err) {
                console.error("选取并打开文件异常:", err);
                alert(`未能读取或打开所选文件。\n请确保通过 start.bat 启动了本地服务。\n\n错误信息：${err.message}`);
            } finally {
                quickFolderBusy = false;
            }
        }

        // 打开特定文件夹（在 Windows 资源管理器中查看）
        async function openSystemFolder(folderPath) {
            try {
                const resp = await fetch('/api/open-folder', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ path: folderPath })
                });
                const data = await resp.json();
                if (!data.ok) {
                    alert(`打开文件夹失败：${data.error || '未知错误'}`);
                }
            } catch (err) {
                console.error("呼叫后台打开文件夹失败:", err);
                alert(`未能连接后台 Python 引擎。\n请确保通过 start.bat 启动了本地阅读器服务。\n\n尝试打开的路径：\n${folderPath}`);
            }
        }

        // 左键点击：唤起文件选择器选 PDF 打开；Ctrl/Cmd + 左键：在新标签页并行打开
        function handleQuickFolderClick(btnKey, e) {
            e.preventDefault();
            e.stopPropagation();
            const openInNewTab = !!(e.ctrlKey || e.metaKey);
            pickAndOpenFileFromFolder(quickFoldersConfig[btnKey].path, openInNewTab);
        }
        if (quickFolderBtn1) quickFolderBtn1.addEventListener('click', (e) => handleQuickFolderClick('btn1', e));
        if (quickFolderBtn2) quickFolderBtn2.addEventListener('click', (e) => handleQuickFolderClick('btn2', e));

        // 右键设置弹窗状态
        let currentEditingBtnKey = null; // 'btn1' 或 'btn2'

        function openQuickFolderModal(btnKey) {
            currentEditingBtnKey = btnKey;
            // loadQuickFoldersConfig 保证 btn1/btn2 一定存在，无需再兜底默认值
            const conf = quickFoldersConfig[btnKey];
            const isLeft = (btnKey === 'btn1');

            if (quickFolderModalTitle) {
                quickFolderModalTitle.textContent = isLeft 
                    ? '快捷入口设置 · 左侧按钮 (数学)' 
                    : '快捷入口设置 · 右侧按钮 (物理)';
            }
            if (quickFolderPathInput) {
                quickFolderPathInput.value = conf.path || '';
            }
            if (quickFolderLabelInput) {
                quickFolderLabelInput.value = (conf.label || (isLeft ? '数' : '物')).substring(0, 1);
            }
            if (quickFolderModal) {
                quickFolderModal.classList.remove('hidden');
            }
            setTimeout(() => {
                if (quickFolderPathInput) {
                    quickFolderPathInput.focus();
                    quickFolderPathInput.select();
                }
            }, 60);
        }

        function closeQuickFolderModal() {
            if (quickFolderModal) {
                window.blurReaderFocusWithin?.(quickFolderModal);
                quickFolderModal.classList.add('hidden');
            }
            currentEditingBtnKey = null;
        }

        // 绑定右键菜单
        if (quickFolderBtn1) {
            quickFolderBtn1.addEventListener('contextmenu', (e) => {
                e.preventDefault();
                e.stopPropagation();
                openQuickFolderModal('btn1');
            });
        }
        if (quickFolderBtn2) {
            quickFolderBtn2.addEventListener('contextmenu', (e) => {
                e.preventDefault();
                e.stopPropagation();
                openQuickFolderModal('btn2');
            });
        }

        // 弹窗内部事件
        if (closeQuickFolderBtn) closeQuickFolderBtn.addEventListener('click', closeQuickFolderModal);
        if (cancelQuickFolderBtn) cancelQuickFolderBtn.addEventListener('click', closeQuickFolderModal);

        if (quickFolderModal) {
            // 点击黑色半透明背景关闭
            quickFolderModal.addEventListener('click', (e) => {
                if (e.target === quickFolderModal) closeQuickFolderModal();
            });
        }

        // 允许在路径输入框和标签输入框内正常使用浏览器原生右键菜单（复制/粘贴）
        // Esc 关弹窗由下面的 window 级监听统一负责，此处不再重复绑定
        if (quickFolderPathInput) {
            quickFolderPathInput.addEventListener('contextmenu', (e) => e.stopPropagation());
            quickFolderPathInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') { e.preventDefault(); handleSaveQuickFolder(); }
            });
        }
        if (quickFolderLabelInput) {
            quickFolderLabelInput.addEventListener('contextmenu', (e) => e.stopPropagation());
            quickFolderLabelInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') { e.preventDefault(); handleSaveQuickFolder(); }
            });
        }

        // 弹窗中「在资源管理器中打开文件夹」按钮
        const openFolderExplorerBtn = document.getElementById('open-folder-explorer-btn');
        if (openFolderExplorerBtn) {
            openFolderExplorerBtn.addEventListener('click', () => {
                const curPath = (quickFolderPathInput ? quickFolderPathInput.value.trim() : '');
                if (curPath) {
                    openSystemFolder(curPath);
                } else if (currentEditingBtnKey && quickFoldersConfig[currentEditingBtnKey]) {
                    openSystemFolder(quickFoldersConfig[currentEditingBtnKey].path);
                }
            });
        }

        // 恢复默认按钮
        if (resetQuickFolderBtn) {
            resetQuickFolderBtn.addEventListener('click', () => {
                if (!currentEditingBtnKey) return;
                const def = DEFAULT_QUICK_FOLDERS[currentEditingBtnKey];
                if (quickFolderPathInput) quickFolderPathInput.value = def.path;
                if (quickFolderLabelInput) quickFolderLabelInput.value = def.label;
            });
        }

        // 浏览系统文件夹按钮
        if (browseQuickFolderBtn) {
            browseQuickFolderBtn.addEventListener('click', async () => {
                const currentVal = (quickFolderPathInput ? quickFolderPathInput.value.trim() : '');
                const idleHtml = browseQuickFolderBtn.innerHTML; // 记下常态图标，选完原样还原
                try {
                    browseQuickFolderBtn.disabled = true;
                    browseQuickFolderBtn.innerHTML = '<i class="ph ph-spinner text-xs animate-spin"></i> <span>选择中</span>';
                    const resp = await fetch('/api/pick-folder', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ initial_dir: currentVal })
                    });
                    const data = await resp.json();
                    if (data.ok && data.path) {
                        if (quickFolderPathInput) quickFolderPathInput.value = data.path;
                        // 智能推断 1 个字的简称
                        const parsed = parseFolderPath(data.path);
                        if (quickFolderLabelInput && parsed.label) {
                            quickFolderLabelInput.value = parsed.label;
                        }
                    } else if (!data.cancelled) {
                        alert(`选择文件夹失败：${data.error || '未知错误'}`);
                    }
                } catch (err) {
                    console.warn("调用后台文件夹选择器失败:", err);
                    alert("无法调起本地窗口，请直接在此输入或粘贴文件夹路径。");
                } finally {
                    browseQuickFolderBtn.disabled = false;
                    browseQuickFolderBtn.innerHTML = idleHtml;
                }
            });
        }

        // 探测文件夹是否存在（返回 null 表示探测失败/离线，此时不阻断保存）
        async function checkFolderExists(pathStr) {
            try {
                const resp = await fetch('/api/check-folder', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ path: pathStr })
                });
                const data = await resp.json();
                return data.ok ? !!data.exists : null;
            } catch (_) {
                return null;
            }
        }

        // 保存设置
        async function handleSaveQuickFolder() {
            if (!currentEditingBtnKey) return;
            const newPath = (quickFolderPathInput ? quickFolderPathInput.value.trim() : '');
            if (!newPath) {
                alert("请输入有效的文件夹路径！");
                if (quickFolderPathInput) quickFolderPathInput.focus();
                return;
            }

            const parsed = parseFolderPath(newPath);
            // 简称统一 1 个字（按钮宽度只有 19px）
            let newLabel = (quickFolderLabelInput ? quickFolderLabelInput.value.trim() : '').substring(0, 1);
            if (!newLabel) {
                newLabel = parsed.label || (currentEditingBtnKey === 'btn1' ? '数' : '物');
            }

            // 路径不存在先提醒（防止打错字后一路静默失败）；用户确认后仍可保存，
            // 兼顾移动硬盘/网络盘暂时未挂载的情况
            const exists = await checkFolderExists(newPath);
            if (exists === false && !confirm(`该文件夹当前不存在：\n${newPath}\n\n仍要保存这个路径吗？`)) {
                if (quickFolderPathInput) quickFolderPathInput.focus();
                return;
            }

            quickFoldersConfig[currentEditingBtnKey] = {
                path: newPath,
                label: newLabel,
                name: parsed.name || newLabel
            };

            saveQuickFoldersConfig(quickFoldersConfig);
            updateQuickFolderButtonsUI();
            closeQuickFolderModal();
        }

        if (saveQuickFolderBtn) {
            saveQuickFolderBtn.addEventListener('click', handleSaveQuickFolder);
        }

        // 全局键盘监听 Esc 关闭快捷文件夹弹窗
        window.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && quickFolderModal && !quickFolderModal.classList.contains('hidden')) {
                closeQuickFolderModal();
            }
        });

        // 复制文档标题
        if (els.copyDocTitleBtn) {
            els.copyDocTitleBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                const nameToCopy = state.fileName || (els.docTitle && els.docTitle.textContent !== '未打开文档' ? els.docTitle.textContent : '');
                if (!nameToCopy) return;
                navigator.clipboard.writeText(nameToCopy).then(() => {
                    const icon = els.copyDocTitleBtn.querySelector('i');
                    if (icon) {
                        icon.className = 'ph ph-check text-green-600 text-[14px]';
                        setTimeout(() => { icon.className = 'ph ph-copy text-[14px]'; }, 1500);
                    }
                }).catch(() => {});
            });
        }

        // 旧版 input 选择器 fallback（仅当 showOpenFilePicker 不存在或抛错时才会走到）
        els.fileInput.addEventListener('change', function(e) {
            const file = e.target.files[0];
            if (!file) return;
            // 取走 triggerFileSelect 在点开对话框前留下的「新窗口打开」意图，用完立刻复位
            const openInNewWindow = isOpeningInNewWindow;
            isOpeningInNewWindow = false;
            processSelectedFile(file, null, openInNewWindow);
            els.fileInput.value = ''; // 清空选择，允许下次继续选中同一文件
        });

        let openSequence = 0;
        async function loadPDFFromFile(file, { handle = null, localPath = file.__localPath || null } = {}) {
            if (window.readerExitPending?.()) return;
            if (file.type !== 'application/pdf' && !/\.pdf$/i.test(file.name || '')) { alert('请选择 PDF 文件'); return; }

            // 换文档前完成旧笔记与思维导图内联编辑，并终止与旧文本块关联的识别/手机连接。
            if (typeof window.cancelPendingSpaceSave === 'function') window.cancelPendingSpaceSave();
            if (!els.noteModal.classList.contains('hidden') && typeof commitNoteEdit === 'function') commitNoteEdit();
            window.MindMap?.commitActiveEdit?.();
            if (state.resizingText) finishTextResize();
            const request = ++openSequence;
            if (state.pdfDoc && (state.unsavedChanges || state.pageGridsDirty)) {
                const saved = await Promise.all([saveAnnotationsToStorage(), savePageGridsToStorage()]);
                if (request !== openSequence || saved.includes(false) || window.readerExitPending?.()) return;
            }
            window.PageAutoGrid?.reset?.();
            clearTimeout(state.zoomEndTimer);
            state.isZooming = false;
            window.resetPdfHandDrag?.({ resume: false });
            if (typeof cancelActiveDrawing === 'function') cancelActiveDrawing();
            state.drawingArrow.tempSvgLine?.remove();
            state.drawingArrow = { isDrawing: false, pageNum: 0, pageWrapper: null };
            state.draggingText = { isDragging: false, isPressed: false };
            state.draggingBubble = null;
            window.FormulaInput?.reset();
            window.ReaderDictionary?.reset();
            clearTimeout(state.livePreviewTimer);
            if (typeof closeAnnoColorPopover === 'function') closeAnnoColorPopover();
            if (typeof endCursorTracking === 'function') endCursorTracking();
            els.noteModal.classList.add('hidden');
            state.activeAnnotationId = null;
            state.isEditingNote = false;
            state.originalAnnoSnapshot = null;
            if (typeof window.syncVirtualCursor === 'function') window.syncVirtualCursor();

            // 🛡️ 加载序号令牌：三个入口（快捷 / 主按钮 / 新页打开的接收端）理论上可能并发触发，
            //    后一次加载会 revoke 前一次的 blobUrl、并交错写 pdfDoc / pageDimensions / 骨架。
            //    每个 await 之后比对令牌，过期的那次就地退出（并把它的 PDFDocument 释放掉）。
            const loadToken = ++state.loadToken;
            draftSession = { id: draftId() };
            recoveryButton?.classList.add('hidden');
            state.fileHandle = handle || null;
            state.localFilePath = localPath || null;
            const isStale = () => state.loadToken !== loadToken;

            const oldLoadingTask = state.loadingTask;
            const oldDoc = state.pdfDoc;
            resetPdfRendering();
            state.cancelAnnotationRead?.();
            state.searchAbortController?.abort();
            state.searchMatches = [];
            state.currentMatchIndex = -1;
            clearSearchHighlights();
            state.loadingTask = null;
            state.pdfDoc = null;
            state.annotations = {};
            state.annotationBase = '{}';
            state.pageGrids = {};
            state.pageGridBase = '{}';
            state.pageGridsDirty = false;
            state.searchQuery = '';
            searchSidebarView = null;
            setSidebarMode('annotations');
            state.fingerprint = '';
            state.fileName = file.name;
            state.rawFile = file; // 挂载物理文件引用（置于子模块重置之前，供只读占位标题读取）
            updateDocMeta();
            state.annotationsReady = null;
            state.annotationsLoading = true;
            if (typeof CloudSync !== 'undefined') CloudSync.resetForDocument();   // 换文档：上一份的「云端有更新」提示必须立刻消失
            window.TikzRender?.clearFailedCache?.();
            window.MindMap?.resetForDocument?.();
            window.SidecarHandwriting?.resetForDocument?.();
            window.ExtendedScreen?.resetForDocument?.();
            state.pageDimensions = [];
            state.outlineMap = [];
            lastRestoreScrollTop = null;
            state.lastScrollPosition = null;
            els.backJumpBtn.classList.add('translate-y-24', 'opacity-0', 'pointer-events-none');
            els.backJumpBtn.classList.remove('translate-y-0', 'opacity-100', 'pointer-events-auto');
            initHistory();
            els.outlineContent.replaceChildren();
            if (typeof resetOutlineBranches === 'function') resetOutlineBranches();
            els.outlineTriggerBtn.classList.add('hidden');
            toggleOutline(false);
            updateSaveStatus(false);
            // 旧 worker 异步退出，不阻塞新首屏。销毁的始终是捕获的旧实例。
            const oldResource = oldLoadingTask || oldDoc;
            if (oldResource) oldResource.destroy().catch(() => {});

            updateSidebar();
            
            try {
                // 1. 回收旧虫洞
                if (state.blobUrl) {
                    URL.revokeObjectURL(state.blobUrl);
                    state.blobUrl = null;
                }
                
                // 【新增】物理清零容器的滚动状态，清除上一个文件留下的“残影”
                els.container.scrollTop = 0;
                
                const cmapsAbsoluteUrl = new URL('./lib/cmaps/', window.location.href).href;
                const standardFontsAbsoluteUrl = new URL('./lib/standard_fonts/', window.location.href).href;

                // 2. 🚀 本地路径直连 HTTP Range 分片流（按文件体积自适应 64~512 KiB 分片，零整书内存拷贝）；
                //    普通 File / Blob 对象继续走 O(1) Blob URL 虚拟指针通道。
                let docParams;
                if (file.__streamUrl) {
                    docParams = buildLocalStreamDocParams(file);
                } else {
                    state.blobUrl = URL.createObjectURL(file);
                    docParams = {
                        url: state.blobUrl,
                        cMapUrl: cmapsAbsoluteUrl,
                        cMapPacked: true,
                        standardFontDataUrl: standardFontsAbsoluteUrl,
                        fontExtraProperties: true
                    };
                }
                const loadingTask = pdfjsLib.getDocument(docParams);
                state.loadingTask = loadingTask;
                const pdfDoc = await loadingTask.promise;

                // 过期令牌：说明用户又开了另一份，主动释放本次的 worker 文档后退出
                if (isStale()) {
                    try { await loadingTask.destroy(); } catch (_) {}
                    return;
                }
                state.pdfDoc = pdfDoc;
                
                // 3. 🚀 同构尺寸坍缩假设 (O(1) 替代 O(N))
                // 智能嗅探基准尺寸：如果>=3页读取第3页；否则读取最后1页 (避开封面异形)
                const numPages = state.pdfDoc.numPages;
                const basePageNum = numPages >= 3 ? 3 : numPages;
                const basePage = await state.pdfDoc.getPage(basePageNum);
                if (isStale()) {
                    if (typeof window.cleanupPdfPageSafely === 'function') {
                        window.cleanupPdfPageSafely(pdfDoc, basePageNum, basePage);
                    }
                    return;
                }
                const baseVp = basePage.getViewport({ scale: 1 });
                if (typeof window.cleanupPdfPageSafely === 'function') {
                    window.cleanupPdfPageSafely(pdfDoc, basePageNum, basePage);
                }
                
                // 瞬间将基础尺寸灌满整个千页/万页数组！
                state.pageDimensions = Array.from({ length: numPages }, () => ({ width: baseVp.width, height: baseVp.height }));

                // UI 状态就绪
                els.docTitle.textContent = file.name;
                els.docTitle.title = file.name;
                updateDocMeta(); // 刷新标题颜色与悬浮提示（此处文件名已就位，提示里能带上正确的名字）
                els.emptyState.classList.add('hidden');
                els.saveStatusBtn.disabled = false;
                state.pagesRendered.clear();
                
                state.pageOffset = 0;
                state.currentPhysicalPage = -1;
                els.hudTotal.textContent = numPages;
                els.pageHud.classList.remove('opacity-0', 'pointer-events-none');
                els.pageHud.classList.add('opacity-100', 'pointer-events-auto');
                
                // 确保重置按钮隐藏，定位按钮显示
                els.resetOffsetBtn.classList.add('hidden');
                els.resetOffsetBtn.classList.remove('flex');
                els.setOffsetBtn.classList.remove('hidden');
                els.setOffsetBtn.classList.add('flex');
                
                // 立即计算一次
                setTimeout(() => { if (!isStale()) updateHUDAndOutline(); }, 100);

                // 4. 瞬间生成 DOM 物理骨架（true = 强制重建：换文档时必须丢弃上一份的
                //    canvas 位图与 observer 订阅，否则页数相同的两份 PDF 会残留旧图像）
                let resolveFirstPaint;
                const firstPaint = new Promise(resolve => { resolveFirstPaint = resolve; });
                state.firstPagePaint = { promise: firstPaint, resolve: resolveFirstPaint };
                generatePageSkeletons(true);
                refreshPdfRenderWindow();
                updateSaveStatus(false);
                
                // 5. 🚀 斩断串行锁链：首屏渲染完毕后，立刻启动异步尾流去提取大批注！
                // 不使用 await，让它在后台静默运行
                // 完整文档身份由批注 worker 确认；不能提前使用 PDF.js 的前缀指纹。
                state.annotationsReady = runAsyncWakeUpTail(file, state.fingerprint, loadToken, firstPaint)
                    .catch(error => {
                        if (!isStale()) {
                            draftSession.readError = true;
                            console.error('批注恢复失败:', error);
                        }
                    })
                    .finally(() => {
                        if (isStale()) return;
                        state.annotationsLoading = false;
                        window.MindMap?.setLoading?.(false);
                    });
                // ☁️ 等批注恢复完毕再问云端：一是此时才知道该跟什么比，二是别跟首屏抢带宽。
                //    它只负责「补传离线积压」和「提示云端有更新」，绝不自动改动本地批注。
                state.annotationsReady.then(() => {
                    if (isStale() || typeof CloudSync === 'undefined') return;
                    CloudSync.afterAnnotationsReady(loadToken);
                });
                // 目录与其目标解析都离开首屏的依赖链，并绑定本次文档。
                afterPdfPaint(firstPaint).then(async () => {
                    if (isStale()) return;
                    const outline = await pdfDoc.getOutline();
                    if (isStale()) return;
                    if (outline?.length) {
                        await renderOutline(outline, els.outlineContent, 0, pdfDoc, loadToken);
                        if (!isStale()) els.outlineTriggerBtn.classList.remove('hidden');
                    }
                }).catch(error => { if (!isStale()) console.warn('目录读取失败:', error); });

            } catch (err) {
                // 已被后一次加载取代时，本次 blobUrl 被回收导致的失败属预期，静默退出不打扰用户
                if (isStale()) return;
                state.firstPagePaint?.resolve(false);
                resetPdfRendering();
                state.annotationsLoading = false;
                window.MindMap?.resetForDocument?.();
                state.loadingTask?.destroy().catch(() => {});
                state.loadingTask = null;
                state.pdfDoc = null;
                state.rawFile = null;
                state.fingerprint = '';
                state.pageDimensions = [];
                els.pagesContainer.replaceChildren();
                if (state.blobUrl) URL.revokeObjectURL(state.blobUrl);
                state.blobUrl = null;
                els.saveStatusBtn.disabled = true;
                els.docTitle.textContent = file.name + '（打开失败）';
                els.emptyState.classList.remove('hidden');
                console.error(err);
                alert("无法打开 PDF 文件");
            }
        }

