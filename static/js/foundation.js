        // 跨屏鼠标（Pointer Lock）最高优先级事件闸门：在全部业务模块加载前抢占 window 捕获链首位，
        // 锁定期间独占消费浏览器原始冻结坐标事件，彻底杜绝 extras/mindmap/annotate 收到错位原生事件导致拖屏闪动或松手回跳。
        window.__extendedCursorGate = null;
        for (const _extEvt of ['mousemove', 'mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu', 'pointerdown', 'pointermove', 'pointerup', 'wheel']) {
            window.addEventListener(_extEvt, e => {
                const gate = window.__extendedCursorGate;
                if (gate) gate(e);
            }, { capture: true, passive: false });
        }

        const readerAssetVersion = (document.currentScript && document.currentScript.src)
            ? new URL(document.currentScript.src).searchParams.get('_readerAsset')
            : null;
        function readerAssetUrl(relativePath) {
            const mapped = window.__readerWorkerAssets?.[relativePath];
            const url = new URL(mapped || relativePath, window.location.href);
            if (!mapped && readerAssetVersion) url.searchParams.set('_readerAsset', readerAssetVersion);
            return url.href;
        }
        pdfjsLib.GlobalWorkerOptions.workerSrc = readerAssetUrl('./lib/pdf.worker.min.js');
        
        function getBracePath(x1, y1, x2, y2) {
            const dx = x2 - x1;
            const dy = y2 - y1;
            
            // 智能判断方向：纵向位移大于横向，则是垂直括号；反之则是水平括号
            if (Math.abs(dy) > Math.abs(dx)) {
                // 垂直大括号
                const x = x1, y = y1, w = dx, h = dy;
                return `M ${x} ${y} 
                        Q ${x+w/2} ${y} ${x+w/2} ${y+h/4} 
                        Q ${x+w/2} ${y+h/2} ${x+w} ${y+h/2} 
                        Q ${x+w/2} ${y+h/2} ${x+w/2} ${y+3*h/4} 
                        Q ${x+w/2} ${y+h} ${x} ${y+h}`;
            } else {
                // 水平大括号
                const x = x1, y = y1, w = dx, h = dy;
                return `M ${x} ${y} 
                        Q ${x} ${y+h/2} ${x+w/4} ${y+h/2} 
                        Q ${x+w/2} ${y+h/2} ${x+w/2} ${y+h} 
                        Q ${x+w/2} ${y+h/2} ${x+3*w/4} ${y+h/2} 
                        Q ${x+w} ${y+h/2} ${x+w} ${y}`;
            }
        }

        function getDirectionalBraceGeometry(x1, y1, x2, y2, depth) {
            const dx = x2 - x1;
            const dy = y2 - y1;
            const len = Math.hypot(dx, dy);
            if (len < 1e-6) {
                return {
                    len: 0, ux: 0, uy: 0, nx: 0, ny: 0,
                    peak: { x: x1, y: y1 },
                    minX: x1, maxX: x1, minY: y1, maxY: y1
                };
            }
            const ux = dx / len;
            const uy = dy / len;
            const nx = -uy;
            const ny = ux;
            const halfD = depth / 2;
            const peak = { x: (x1 + x2) / 2 + depth * nx, y: (y1 + y2) / 2 + depth * ny };
            const xs = [x1, x2, x1 + halfD * nx, x2 + halfD * nx, peak.x];
            const ys = [y1, y2, y1 + halfD * ny, y2 + halfD * ny, peak.y];
            return {
                len, ux, uy, nx, ny, peak,
                minX: Math.min(...xs), maxX: Math.max(...xs),
                minY: Math.min(...ys), maxY: Math.max(...ys)
            };
        }

        function getDirectionalBracePath(x1, y1, x2, y2, depth) {
            const geom = getDirectionalBraceGeometry(x1, y1, x2, y2, depth);
            if (geom.len < 1e-6) return "";
            const { len, ux, uy, nx, ny } = geom;
            const halfD = depth / 2;
            const p = (u, v) => `${x1 + u * ux + v * nx} ${y1 + u * uy + v * ny}`;
            return `M ${p(0, 0)} ` +
                   `Q ${p(0, halfD)} ${p(len / 4, halfD)} ` +
                   `Q ${p(len / 2, halfD)} ${p(len / 2, depth)} ` +
                   `Q ${p(len / 2, halfD)} ${p(3 * len / 4, halfD)} ` +
                   `Q ${p(len, halfD)} ${p(len, 0)}`;
        }

        function getImpliesPath(x1, y1, x2, y2, scale = 1, bidirectional = false) {
            const dx = x2 - x1;
            const dy = y2 - y1;
            if (Math.hypot(dx, dy) < 1) return "";
            
            const angle = Math.atan2(dy, dx);
            // 两种双线箭头共用紧凑尺寸；短箭头进一步缩小，避免两端交叠。
            const size = Math.min(0.7 * scale, Math.hypot(dx, dy) / 20);
            const gap = 2.5 * size; // 双线的一半间距
            const headLen = 10 * size; // 箭头两翼的长度
            const headAngle = Math.PI / 6; // 30度夹角
            
            // 法向量
            const nx = -Math.sin(angle) * gap;
            const ny = Math.cos(angle) * gap;
            
            // 箭头尖端及两翼
            const tipX = x2, tipY = y2;
            const wing1X = x2 - headLen * Math.cos(angle - headAngle);
            const wing1Y = y2 - headLen * Math.sin(angle - headAngle);
            const wing2X = x2 - headLen * Math.cos(angle + headAngle);
            const wing2Y = y2 - headLen * Math.sin(angle + headAngle);
            
            // 将双线回缩，让其正好顶在箭头V字翼的内侧
            const backoff = gap / Math.tan(headAngle);
            const endCenterX = x2 - Math.cos(angle) * backoff;
            const endCenterY = y2 - Math.sin(angle) * backoff;
            const startCenterX = x1 + (bidirectional ? Math.cos(angle) * backoff : 0);
            const startCenterY = y1 + (bidirectional ? Math.sin(angle) * backoff : 0);
            const startHead = bidirectional
                ? `M ${x1 + headLen * Math.cos(angle - headAngle)} ${y1 + headLen * Math.sin(angle - headAngle)} L ${x1} ${y1} L ${x1 + headLen * Math.cos(angle + headAngle)} ${y1 + headLen * Math.sin(angle + headAngle)}`
                : '';
            
            // 返回包含3段的一体化 SVG 路径
            return `M ${startCenterX + nx} ${startCenterY + ny} L ${endCenterX + nx} ${endCenterY + ny} 
                    M ${startCenterX - nx} ${startCenterY - ny} L ${endCenterX - nx} ${endCenterY - ny} 
                    M ${wing1X} ${wing1Y} L ${tipX} ${tipY} L ${wing2X} ${wing2Y} ${startHead}`;
        }

        function getFreeParenthesisMetrics(scale = 1) {
            const safeScale = Number.isFinite(scale) && scale > 0 ? scale : 1;
            return {
                tipOffset: 6 * safeScale,
                ctrlOffset: 4 * safeScale,
                minHitWidth: 12 * safeScale,
            };
        }

        function updateBubbleTail(pathEl, cx, cy, ax, ay, scale) {
            const dx = ax - cx;
            const dy = ay - cy;
            const dist = Math.hypot(dx, dy);
            
            const localScale = scale * 0.7; 
            const localDist = dist / localScale;
            
            const maxTail = 40;
            const tailLen = Math.min(localDist, maxTail);

            // 距离小于 8px 不显示尾巴
            if (localDist < 8) {
                pathEl.setAttribute('d', '');
                return;
            }

            const angle = Math.atan2(dy, dx);
            const radius = 6;

            const spread = 0.65; // 稍微加大张角，让极小尺寸下的尾巴融合更平滑
            const b1x = Math.cos(angle - spread) * radius;
            const b1y = Math.sin(angle - spread) * radius;
            const b2x = Math.cos(angle + spread) * radius;
            const b2y = Math.sin(angle + spread) * radius;

            const tx = Math.cos(angle) * tailLen;
            const ty = Math.sin(angle) * tailLen;

            // 二次贝塞尔曲线
            const d = `M ${b1x} ${b1y} Q ${tx * 0.4} ${ty * 0.4} ${tx} ${ty} Q ${tx * 0.4} ${ty * 0.4} ${b2x} ${b2y} Z`;
            pathEl.setAttribute('d', d);
        }

        const state = {
            pdfDoc: null,
            rawFile: null,
            blobUrl: null,
            fileName: '',
            showAnnotations: true,
            fileHandle: null, 
            localFilePath: null,
            fingerprint: '',
            pageDimensions: [],
            scale: 1.0,
            pagesRendered: new Set(),
            renderTasks: {}, 
            annotations: {}, 
            pageGrids: {},           // 纯图片页自动分格数据（仅存本地 PDF 与 IndexedDB，不上传云端）
            pageGridBase: '{}',      // PDF 内嵌分格数据基线
            history: [], 
            historyIndex: -1,
            currentTool: 'cursor', 
            currentColor: '#fde047',
            activeAnnotationId: null,
            activePageNum: 1,
            isEditingNote: false,
            sidebarOpen: true, 
            unsavedChanges: false,
            isSaving: false,         // 保存重入闸门（见 extras.js performSave）
            loadToken: 0,            // 文档加载序号：并发加载时淘汰过期的那一次（见 loadPDFFromFile）
            loadingTask: null,
            firstPagePaint: null,
            annotationsReady: null,
            annotationsLoading: false,
            annotationBase: '{}',     // PDF 内嵌批注基线，供本地草稿三方恢复。
            cancelAnnotationRead: null,
            isEyeProtectionMode: false,
            drawingArrow: { isDrawing: false, startX: 0, startY: 0, pageWrapper: null, tempSvgLine: null, pageNum: 0 },
            draggingText: { isDragging: false, isPressed: false, id: null, pageNum: 0, startX: 0, startY: 0, offsetX: 0, offsetY: 0 }, 
            resizingText: null,   // 右下角缩放手势进行中的上下文（见 render.js beginTextResize）
            draggingBubble: null,
            searchMatches: [], 
            currentMatchIndex: -1,
            isHandToolActive: false,
            handDrag: { isDragging: false, startX: 0, startY: 0, scrollLeft: 0, scrollTop: 0 },
            lastScrollPosition: null,
            livePreviewTimer: null,     
            originalAnnoSnapshot: null,
            searchAbortController: null, // 用于中断连续搜索
            sidebarMode: 'annotations',   // 记录侧边栏当前所处模式
            isOutlineOpen: false,
            isTimePanelOpen: false,
            pageOffset: 0,           // 物理页码与逻辑页码的偏移量
            outlineMap: [],          // 解析后的有序目录地图，用于二分定位。
            currentPhysicalPage: 1,  // 记录当前屏幕中心的物理页
            toolbarCollapsed: false, // 顶部工具栏是否折叠为细条
            pageHudHidden: false,    // 三段折叠循环中是否同时收起右上角页码浮窗
            cloudSync: { phase: 'idle', text: '', detail: '' } // 云端批注库状态镜像（实现见 cloud-sync.js）
        };

        // 过滤只在内存渲染期使用的临时 TikZ 位图字段，避免写入撤销栈、本地缓存、PDF 嵌入层或云端。
        function stripTransientAnnotationFields(anno) {
            if (!anno || typeof anno !== 'object') return anno;
            if (!('tikzBase64' in anno) && !('tikzSource' in anno)) return anno;
            const cleaned = { ...anno };
            delete cleaned.tikzBase64;
            delete cleaned.tikzSource;
            return cleaned;
        }

        function serializeAnnotationsClean(annotations = state.annotations) {
            if (!annotations || typeof annotations !== 'object') return {};
            const cleaned = {};
            Object.keys(annotations).forEach((key) => {
                const val = annotations[key];
                if (key === 'mindmap' && val && typeof val === 'object' && Array.isArray(val.pages) && val.pages.length > 0) {
                    // Canonicalize mindmap persistence to pages[].nodes only (eliminating 2x-4x JSON duplication from root/nodes aliases).
                    const { root, nodes, ...restMap } = val;
                    cleaned[key] = {
                        ...restMap,
                        pages: val.pages.map(p => {
                            if (!p || typeof p !== 'object') return p;
                            const { root: _pageRoot, ...restPage } = p;
                            return restPage;
                        })
                    };
                } else {
                    cleaned[key] = Array.isArray(val) ? val.map(stripTransientAnnotationFields) : val;
                }
            });
            return cleaned;
        }
        function serializePageGridsClean(grids = state.pageGrids) {
            if (!grids || typeof grids !== 'object') return {};
            const cleaned = {};
            Object.keys(grids).forEach((key) => {
                if (!/^\d+$/.test(key)) return;
                const entry = grids[key];
                if (entry && typeof entry === 'object' && Array.isArray(entry.items) && entry.items.length > 0) {
                    cleaned[key] = { v: entry.v || 1, items: entry.items };
                }
            });
            return cleaned;
        }
        window.stripTransientAnnotationFields = stripTransientAnnotationFields;
        window.serializeAnnotationsClean = serializeAnnotationsClean;
        window.serializePageGridsClean = serializePageGridsClean;

        const els = {
            container: document.getElementById('viewer-container'),
            pagesContainer: document.getElementById('pages-container'),
            toggleVisBtn: document.getElementById('toggle-visibility-btn'),
            visIcon: document.getElementById('visibility-icon'),
            fileInput: document.getElementById('file-input'),
            docTitle: document.getElementById('doc-title'),
            copyDocTitleBtn: document.getElementById('copy-doc-title-btn'),
            docMeta: document.getElementById('doc-meta'),
            emptyState: document.getElementById('empty-state'),
            toolBtns: document.querySelectorAll('.tool-btn'),
            colorBtns: document.querySelectorAll('.color-btn'),
            customColorInput: document.getElementById('custom-color-input'),
            customColorWrapper: document.getElementById('custom-color-wrapper'),
            toggleToolbarBtn: document.getElementById('toggle-toolbar-btn'),
            minusCollapseToggle: document.getElementById('minus-collapse-toggle'),
            noteModal: document.getElementById('note-modal'),
            noteInput: document.getElementById('note-input'),
            notePreview: document.getElementById('note-preview'),
            modalTitle: document.getElementById('modal-title'),
            zoomLevel: document.getElementById('zoom-level'),
            sidebar: document.getElementById('sidebar'),
            sidebarList: document.getElementById('sidebar-list'),
            annoCount: document.getElementById('annotation-count'),
            saveStatusBtn: document.getElementById('save-status-btn'),
            saveIcon: document.getElementById('save-icon'),
            toggleEditBtn: document.getElementById('toggle-edit-btn'),
            copyNoteBtn: document.getElementById('copy-note-btn'),
            selectAllBtn: document.getElementById('select-all-btn'),
            saveNoteBtn: document.getElementById('save-note-btn'),
            toggleSidebarBtn: document.getElementById('toggle-sidebar'),
            fullscreenBtn: document.getElementById('fullscreen-btn'),
            searchBar: document.getElementById('search-bar'),
            searchInput: document.getElementById('search-input'),
            searchCount: document.getElementById('search-count'),
            searchPrev: document.getElementById('search-prev'),
            searchNext: document.getElementById('search-next'),
            searchClose: document.getElementById('search-close'),
            toggleSearchBtn: document.getElementById('toggle-search-btn'),
            eyeProtectionBtn: document.getElementById('eye-protection-btn'),
            openBtn: document.getElementById('open-btn'),
            openNewBtn: document.getElementById('open-new-btn'),
            openCompanionBtn: document.getElementById('open-companion-btn'),
            closeAppBtn: document.getElementById('close-app-btn'),
            handToolBtn: document.getElementById('hand-tool-btn'),
            backJumpBtn: document.getElementById('back-jump-btn'),
            mindmapBtn: document.getElementById('mindmap-btn'),
            mindmapPanel: document.getElementById('mindmap-panel'),
            sidecarBtn: document.getElementById('sidecar-btn'),
            outlineTriggerBtn: document.getElementById('outline-trigger-btn'),
            dictTriggerBtn: document.getElementById('dict-trigger-btn'),
            outlinePanel: document.getElementById('outline-panel'),
            outlineContent: document.getElementById('outline-content'),
            closeOutlineBtn: document.getElementById('close-outline-btn'),
            timeTriggerBtn: document.getElementById('time-trigger-btn'),
            timePanel: document.getElementById('time-panel'),
            closeTimeBtn: document.getElementById('close-time-btn'),
            currentTimeDisplay: document.getElementById('current-time-display'),
            countdownDisplay: document.getElementById('countdown-display'),
            countdownSlider: document.getElementById('countdown-slider'),
            countdownStartBtn: document.getElementById('countdown-start-btn'),
            countdownResetBtn: document.getElementById('countdown-reset-btn'),
            pageHud: document.getElementById('page-hud'),
            hudCurrent: document.getElementById('hud-current-page'),
            hudTotal: document.getElementById('hud-total-pages'),
            hudPhysicalTotal: document.getElementById('hud-physical-total'),
            hudPhysicalNumber: document.getElementById('hud-physical-number'),
            setOffsetBtn: document.getElementById('set-offset-btn'),
            resetOffsetBtn: document.getElementById('reset-offset-btn'),
            autoGridBtn: document.getElementById('auto-grid-btn'),
            autoGridIcon: document.getElementById('auto-grid-icon')
        };

        let _lastAnnotationIdMs = 0;
        function nextAnnotationId(prefix = '') {
            const now = Date.now();
            _lastAnnotationIdMs = now > _lastAnnotationIdMs ? now : _lastAnnotationIdMs + 1;
            return prefix ? `${prefix}${_lastAnnotationIdMs}` : String(_lastAnnotationIdMs);
        }

        const textResizeDataMap = new WeakMap();
        // 原生拖拉角已废弃，文本框尺寸仅由 render.js 的显式手势写入与入栈；保留空壳兼容外部引用，不再异步标脏纯净文档。
        const globalTextResizeObserver = { observe() {}, unobserve() {}, disconnect() {} };

        function isReaderModalOrOverlayBlockingKeys() {
            const qfModal = document.getElementById('quick-folder-modal');
            if (qfModal && !qfModal.classList.contains('hidden')) return true;
            if (document.getElementById('formula-crop-overlay')) return true;
            const dsCropModal = document.getElementById('ds-crop-modal');
            if (dsCropModal && !dsCropModal.hidden) return true;
            if (window.SidecarHandwriting?.isRegionSelecting?.()) return true;
            return false;
        }
        window.isReaderModalOrOverlayBlockingKeys = isReaderModalOrOverlayBlockingKeys;

        // 统一快捷键辅助函数：区分真正的文本输入控件（排除颜色/滑块/按钮等非文本 input）、
        // 支持物理键码 e.code 兜底以免疫 Windows 中文输入法残留态（keyCode === 229），
        // 并在弹窗/面板关闭或折叠时主动释放焦点。
        const NON_TEXT_INPUT_TYPES = new Set([
            'button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit'
        ]);

        function isReaderEditableElement(el) {
            if (!el || el.nodeType !== 1) return false;
            const tag = el.tagName;
            if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
            if (tag === 'INPUT') {
                const type = String(el.type || 'text').toLowerCase();
                return !NON_TEXT_INPUT_TYPES.has(type);
            }
            if (el.isContentEditable) return true;
            return Boolean(el.closest && el.closest('[contenteditable="true"]'));
        }
        window.isReaderEditableElement = isReaderEditableElement;

        function isReaderTypingEvent(e) {
            return isReaderEditableElement(e?.target) || isReaderEditableElement(document.activeElement);
        }
        window.isReaderTypingEvent = isReaderTypingEvent;

        function matchReaderKey(e, code, ...keys) {
            if (!e) return false;
            if (code && e.code === code) return true;
            const k = String(e.key || '').toLowerCase();
            return keys.some(candidate => k === candidate);
        }
        window.matchReaderKey = matchReaderKey;

        function blurReaderFocusWithin(container) {
            const active = document.activeElement;
            if (!active || active === document.body || active === document.documentElement) return false;
            if (container && !(container === active || (typeof container.contains === 'function' && container.contains(active)))) {
                return false;
            }
            if (typeof active.blur === 'function') {
                try { active.blur(); } catch (_) {}
                return true;
            }
            return false;
        }
        window.blurReaderFocusWithin = blurReaderFocusWithin;

        // 无界草稿本右边界统一阈值（供渲染、复制、侧边栏跳转与手写映射共享）
        const SIDECAR_X_MIN = 0.98;
        window.SIDECAR_X_MIN = SIDECAR_X_MIN;

        const DEFAULT_HEADER_HEIGHT = 72;
        function getReaderHeaderHeight() {
            if (document.body?.classList.contains('toolbar-collapsed')) return 12;
            const h = document.getElementById('main-toolbar') || document.querySelector('header');
            return (h && h.offsetHeight) ? h.offsetHeight : DEFAULT_HEADER_HEIGHT;
        }
        window.getReaderHeaderHeight = getReaderHeaderHeight;

        function escapeHtmlText(str) {
            return String(str ?? '')
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;')
                .replace(/"/g, '&quot;')
                .replace(/'/g, '&#39;');
        }
        window.escapeHtmlText = escapeHtmlText;

        async function copyPlainText(text, fallbackHost = document.body) {
            const content = String(text ?? '');
            if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
                try {
                    await navigator.clipboard.writeText(content);
                    return true;
                } catch (_) {}
            }
            const host = fallbackHost && fallbackHost.isConnected ? fallbackHost : document.body;
            if (!host) return false;
            const ta = document.createElement('textarea');
            ta.value = content;
            ta.setAttribute('readonly', '');
            ta.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0;pointer-events:none;';
            host.appendChild(ta);
            try {
                ta.focus({ preventScroll: true });
                ta.select();
                return !!document.execCommand('copy');
            } catch (_) {
                return false;
            } finally {
                ta.remove();
            }
        }
        window.copyPlainText = copyPlainText;

        // setSelectionRange 不会自动滚动 textarea；用镜像排版求光标所在行并滚动可见。
        function scrollTextareaToCaret(textarea, index) {
            if (!textarea || textarea.scrollHeight <= textarea.clientHeight) return;
            const value = String(textarea.value || '');
            const pos = Math.max(0, Math.min(Number(index) || 0, value.length));
            const style = getComputedStyle(textarea);
            const mirror = document.createElement('div');
            mirror.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;white-space:pre-wrap;overflow-wrap:break-word;box-sizing:border-box;';
            for (const property of ['font', 'letterSpacing', 'wordSpacing', 'textIndent', 'tabSize', 'padding', 'direction']) {
                mirror.style[property] = style[property];
            }
            mirror.style.width = textarea.clientWidth + 'px';
            mirror.textContent = value.slice(0, pos);
            const caret = document.createElement('span');
            caret.textContent = value.slice(pos) || '\u200b';
            mirror.appendChild(caret);
            document.body.appendChild(mirror);
            try {
                const top = caret.offsetTop;
                const height = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.2;
                if (top < textarea.scrollTop) textarea.scrollTop = top;
                else if (top + height > textarea.scrollTop + textarea.clientHeight) {
                    textarea.scrollTop = top + height - textarea.clientHeight;
                }
            } finally {
                mirror.remove();
            }
        }
        window.scrollTextareaToCaret = scrollTextareaToCaret;

        // 统一向指定页面插入文本批注（支持撤销栈、兜底持久化与页面闪烁反馈）。
        function stampTextAnnotation(pageNum, { text, x, y, color = null, wrapper = null, flash = false, notifySidecar = false } = {}) {
            const pNum = Number(pageNum);
            if (!Number.isInteger(pNum) || pNum < 1) return null;
            const stampColor = color || ((state.currentTool === 'text' && state.currentColor)
                ? state.currentColor
                : ((typeof TOOL_COLORS !== 'undefined' && TOOL_COLORS.text) || '#000000'));
            const anno = {
                id: nextAnnotationId(),
                type: 'text',
                color: stampColor,
                x,
                y,
                text,
                timestamp: new Date().toLocaleString()
            };
            const insert = () => {
                if (!state.annotations[pNum]) state.annotations[pNum] = [];
                state.annotations[pNum].push(anno);
            };
            if (typeof performAction === 'function') {
                performAction(insert, [pNum]);
            } else {
                insert();
                if (typeof saveAnnotationsToStorage === 'function') saveAnnotationsToStorage();
                if (typeof refreshUI === 'function') refreshUI([pNum]);
            }
            if (flash && wrapper) {
                wrapper.style.transition = 'filter 0.3s ease';
                wrapper.style.filter = 'brightness(0.92) contrast(1.08)';
                setTimeout(() => { wrapper.style.filter = ''; }, 300);
            }
            if (notifySidecar) {
                window.SidecarHandwriting?.notifyAnnotationsChanged?.(pNum);
            }
            return anno;
        }
        window.stampTextAnnotation = stampTextAnnotation;

