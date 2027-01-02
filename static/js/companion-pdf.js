/**
 * =============================================================================
 * ⑪ 小窗对照阅读 (Companion PDF / 画中画副文档阅读器)
 * -----------------------------------------------------------------------------
 * 功能：在不离开当前主阅读界面的前提下，在同一个页面内以悬浮画中画小窗打开另一个 PDF。
 *       - 专为文献对照、答案批阅、课件讲义参考、公式定理查表设计。
 *       - 深度打磨桌面级小窗交互体验：
 *         * 打开菜单呼出窗口，在窗口内选文件，支持 F10 全局快捷键切换；
 *         * 标题栏拖拽平移，智能贴边 clamp 防出界；
 *         * 8 向边缘调整尺寸 + 右下角精美条纹手柄自由拉伸；
 *         * 分屏贴靠对比 (Dock) 模式支持拖动中缝灵活调节分屏宽度比例；
 *         * 双击标题栏快速切换「半屏分屏对比」与「浮动小窗」，折叠时双击自动展开；
 *         * 一键折叠为便携标题栏，展开后保留阅读位置；
 *         * 窗口位置、尺寸、缩放模式及阅读进度自动记忆 (localStorage)；
 *         * 支持文件直接拖拽放入小窗，或点击窗口内的文件按钮；
 *         * 独立窗口焦点与键盘劫持保护：独立响应 PageUp/PageDown/方向键/空格/Ctrl+滚轮缩放，不干扰主文档；
 *         * 支持文档目录大纲 (Outline) 侧边抽屉快速跳转，点击视口自动收起；
 *         * 视网膜高清级 (Retina/DPR) 矢量渲染 + 自适应宽 / 自适应整页 / 常用倍率快速切换；
 *         * 高保真文本层 (Text Layer)，支持文本选择与精准复制 (Ctrl+C)；
 *         * 页面按需虚拟化懒加载，高性能低内存占用；
 *         * 自动适配护眼模式与极简纯净界面风格。
 * -----------------------------------------------------------------------------
 * 架构：自包含独立 IIFE，DOM 惰性单例创建，全局挂载 window.CompanionPdf。
 * =============================================================================
 */

(function () {
    'use strict';

    const STORAGE_KEY = 'pdf_reader_companion_pdf_state';
    const MIN_W = 340;
    const MIN_H = 240;
    const getHeaderHeight = () => (typeof window.getReaderHeaderHeight === 'function' ? window.getReaderHeaderHeight() : 72);

    // 内部 DOM 引用
    let panel = null;
    let header = null;
    let controls = null;
    let titleEl = null;
    let shortcutBtn = null;
    let navGroup = null;
    let prevBtn = null;
    let nextBtn = null;
    let pageInput = null;
    let pageTotal = null;
    let zoomGroup = null;
    let handBtn = null;
    let isHandToolActive = false;
    let isSpaceDown = false;
    let handDrag = { isDragging: false, startX: 0, startY: 0, scrollLeft: 0, scrollTop: 0 };
    let zoomSelect = null;
    let zoomOutBtn = null;
    let zoomInBtn = null;
    let outlineBtn = null;
    let openBtn = null;
    let dockBtn = null;
    let collapseBtn = null;
    let closeBtn = null;
    let bodyEl = null;
    let viewportEl = null;
    let pagesContainer = null;
    let emptyState = null;
    let emptyOpenBtn = null;
    let dropzone = null;
    let loadingMask = null;
    let outlineDrawer = null;
    let outlineList = null;
    let outlineCloseBtn = null;
    let resizeGrip = null;
    let errorEl = null;
    let returnFocus = null;
    let restoredLayout = false;

    // 状态管理
    let isOpen = false;
    let isCollapsed = false;
    let collapseDir = 'up';
    let collapseDirBtn = null;
    let isDocked = false;
    let savedFloatingRect = null; // 贴靠前保存的浮动位置尺寸
    let expandedHeight = 480;

    let currentFile = null;
    let currentBlobUrl = null;
    let companionDoc = null;
    let loadingTask = null;
    let loadGeneration = 0;
    let pickingFile = false;
    let pageDimensions = []; // { width, height } at scale=1
    let numPages = 0;
    let currentPage = 1;
    let currentScaleMode = 'fit-width'; // 'fit-width' | 'fit-page' | 0.5 | 0.75 | 1.0 | 1.25 | 1.5 | 2.0
    let effectiveScale = 1.0;
    let outlineItems = [];

    // 渲染管理与虚拟窗口
    const CP_PAGE_GAP = 16;
    const CP_MOUNT_BUFFER = 6;
    let pageWrappers = new Map(); // pageNum -> { wrapper, canvas, textLayer, rendered, rendering, renderTask }
    let heightCorrections = new Float64Array(1);
    let wheelFrame = 0, wheelDelta = 0, wheelPoint = null;
    let cpCustomSizePages = new Set();
    let cpMaxBaseWidth = 595;
    let cpTopSpacer = null;
    let cpBottomSpacer = null;
    let cpMountStart = 0;
    let cpMountEnd = -1;
    let resizeObserver = null;
    let scrollDebounceTimer = null;
    let fileInputEl = null;
    let isNavigating = false;
    let navigatingTimer = null;
    let renderFrame = null;
    let zoomFrame = null;
    let lastReadingPosition = null;
    let refreshQuickFolderChips = null;

    function getQuickFolders() {
        try {
            return typeof loadQuickFoldersConfig === 'function'
                ? loadQuickFoldersConfig()
                : JSON.parse(localStorage.getItem('pdf_reader_quick_folders') || '{}');
        } catch (_) { return {}; }
    }

    // ---------- 读取与存储窗口记忆 ----------
    let savedStateCache = null;
    function loadSavedState() {
        if (savedStateCache) return savedStateCache;
        try {
            const raw = localStorage.getItem(STORAGE_KEY);
            const saved = raw ? JSON.parse(raw) : {};
            savedStateCache = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
            return savedStateCache;
        } catch (_) {
            savedStateCache = {};
            return savedStateCache;
        }
    }

    function saveState() {
        if (!panel || panel.hidden) return;
        const previous = loadSavedState();
        const rect = panel.getBoundingClientRect();
        const data = {
            x: isDocked && savedFloatingRect ? savedFloatingRect.x : rect.x,
            y: isDocked && savedFloatingRect ? savedFloatingRect.y : rect.y,
            w: isDocked && savedFloatingRect ? savedFloatingRect.w : rect.width,
            h: isDocked && savedFloatingRect ? savedFloatingRect.h : (isCollapsed ? expandedHeight : rect.height),
            collapsed: isCollapsed,
            collapseDir,
            docked: isDocked,
            dockWidth: isDocked ? rect.width : previous.dockWidth,
            scaleMode: currentScaleMode,
            lastPage: currentFile ? currentPage : (previous.lastPage || 1),
            lastFileName: currentFile ? currentFile.name : (previous.lastFileName || ''),
            lastFileSize: currentFile ? (currentFile.__byteSize ?? currentFile.size) : (previous.lastFileSize || 0),
            position: currentFile ? (isCollapsed ? lastReadingPosition : capturePosition()) : (previous.position || null)
        };
        savedStateCache = data;
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
        } catch (_) {}
    }

    function syncOpenButton() {
        document.getElementById('open-companion-btn')?.setAttribute('aria-expanded', String(isOpen));
    }

    // ---------- 窗口置顶与焦点提升 ----------
    function bringToFront() {
        if (!panel) return;
        window.FloatingWindowLayers?.bringToFront(panel);
        panel.classList.add('cp-focused');
    }

    // ---------- 边界约束保护 (Clamp) ----------
    function clampPosition() {
        if (!panel || isDocked) return;
        const r = panel.getBoundingClientRect();
        const maxW = Math.max(1, window.innerWidth - 16);
        const maxH = Math.max(40, window.innerHeight - 16);
        const w = Math.max(Math.min(MIN_W, maxW), Math.min(r.width, maxW));
        const h = isCollapsed ? 40 : Math.max(Math.min(MIN_H, maxH), Math.min(r.height, maxH));

        if (!isCollapsed && h < expandedHeight) expandedHeight = Math.max(MIN_H, h);

        const left = Math.max(8, Math.min(r.left, window.innerWidth - w - 8));
        const top = Math.max(0, Math.min(r.top, window.innerHeight - h - 8));

        panel.style.width = w + 'px';
        panel.style.height = h + 'px';
        panel.style.left = left + 'px';
        panel.style.top = top + 'px';
    }

    // ---------- DOM 结构构建 ----------
    function ensureDom() {
        if (panel) return;

        panel = document.createElement('section');
        panel.id = 'companion-pdf-panel';
        panel.className = 'companion-pdf-panel';
        panel.hidden = true;
        panel.setAttribute('tabindex', '-1');
        panel.setAttribute('aria-label', '小窗 PDF 对照阅读器');

        panel.innerHTML = `
            <div id="companion-pdf-header" class="companion-pdf-header">
                <div class="cp-header-brand">
                    <div class="cp-brand-icon"><i class="ph ph-file-pdf"></i></div>
                    <strong id="companion-pdf-title" class="cp-title" title="小窗对照阅读">小窗对照阅读</strong>
                    <button type="button" id="cp-shortcut-btn" class="window-shortcut-btn cp-shortcut-btn" title="折叠为标题栏 (快捷键: P)" aria-label="折叠小窗 (P)">
                        <span class="ws-action">折叠</span>
                        <kbd class="ws-key">P</kbd>
                    </button>
                </div>

                <!-- 顶栏快捷翻页与页码输入 -->
                <div id="companion-pdf-nav" class="cp-nav-group" style="display:none;">
                    <button type="button" id="cp-prev-page" class="cp-hbtn" title="上一页 (PageUp / ←)" aria-label="上一页">
                        <i class="ph ph-caret-left"></i>
                    </button>
                    <div class="cp-page-counter">
                        <input type="text" inputmode="numeric" id="cp-page-input" class="cp-page-input" value="1" title="输入页码按回车跳转" aria-label="当前页码">
                        <span class="cp-page-slash">/</span>
                        <span id="cp-page-total" class="cp-page-total">1</span>
                    </div>
                    <button type="button" id="cp-next-page" class="cp-hbtn" title="下一页 (PageDown / →)" aria-label="下一页">
                        <i class="ph ph-caret-right"></i>
                    </button>
                </div>

                <!-- 缩放与抓手控制 -->
                <div id="companion-pdf-zoom-group" class="cp-zoom-group" style="display:none;">
                    <button type="button" id="cp-hand-btn" class="cp-hbtn" title="抓手模式 (空格键拖动 / 点击保持)" aria-label="抓手模式"><i class="ph ph-hand-palm"></i></button>
                    <button type="button" id="cp-zoom-out" class="cp-hbtn" title="缩小 (Ctrl + -)" aria-label="缩小"><i class="ph ph-minus"></i></button>
                    <select id="cp-zoom-select" class="cp-zoom-select" title="缩放比例" aria-label="缩放比例">
                        <option value="fit-width" selected>自适应宽</option>
                        <option value="fit-page">自适应整页</option>
                        <option value="0.5">50%</option>
                        <option value="0.75">75%</option>
                        <option value="1.0">100%</option>
                        <option value="1.25">125%</option>
                        <option value="1.5">150%</option>
                        <option value="2.0">200%</option>
                    </select>
                    <button type="button" id="cp-zoom-in" class="cp-hbtn" title="放大 (Ctrl + +)" aria-label="放大"><i class="ph ph-plus"></i></button>
                </div>

                <div class="cp-header-spacer"></div>

                <!-- 窗口操作按钮 -->
                <div class="cp-header-actions">
                    <button type="button" id="cp-outline-btn" class="cp-hbtn" title="展开/收起文档目录" aria-label="目录" style="display:none;">
                        <i class="ph ph-list-dashes"></i>
                    </button>
                    <button type="button" id="cp-open-btn" class="cp-hbtn" title="打开或更换副文档 PDF" aria-label="打开 PDF">
                        <i class="ph ph-folder-open"></i>
                    </button>
                    <button type="button" id="cp-dock-btn" class="cp-hbtn" title="半屏贴靠对比 (再次点击恢复浮动)" aria-label="半屏对比">
                        <i class="ph ph-sidebar-simple"></i>
                    </button>
                    ${window.FloatingWindowLayers ? window.FloatingWindowLayers.collapseDirectionHtml('cp-collapse-dir-btn', collapseDir) : ''}
                    <button type="button" id="cp-collapse-btn" class="cp-hbtn" title="折叠为标题栏 (P)" aria-label="折叠" aria-expanded="true">
                        <i class="ph ph-caret-up"></i>
                    </button>
                    <button type="button" id="cp-unload-btn" class="cp-hbtn" hidden title="关闭文档并释放内存" aria-label="关闭副文档"><i class="ph ph-file-x"></i></button>
                    <button type="button" id="cp-close-btn" class="cp-hbtn cp-hbtn-close" title="关闭小窗" aria-label="关闭">
                        <i class="ph ph-x"></i>
                    </button>
                </div>
            </div>

            <div id="companion-pdf-body" class="companion-pdf-body">
                <!-- 侧边目录抽屉 -->
                <div id="companion-pdf-outline-drawer" class="cp-outline-drawer" hidden>
                    <div class="cp-outline-head">
                        <span class="cp-outline-head-title"><i class="ph ph-list-dashes"></i> 文档目录</span>
                        <button type="button" id="cp-outline-close" class="cp-hbtn" title="收起目录 (Esc)" aria-label="收起目录"><i class="ph ph-x"></i></button>
                    </div>
                    <div id="companion-pdf-outline-list" class="cp-outline-list custom-scrollbar"></div>
                </div>

                <!-- 极简高质感空状态 -->
                <div id="companion-pdf-empty" class="cp-empty-state">
                    <div class="cp-empty-card" id="companion-pdf-dropzone">
                        <div class="cp-empty-icon-wrap">
                            <i class="ph ph-browsers"></i>
                        </div>
                        <div class="cp-empty-title">打开另一份 PDF</div>
                        <div class="cp-empty-sub">拖入 PDF，或点击下方选择文件</div>
                        <div class="cp-empty-actions">
                            <button type="button" id="cp-empty-open-btn" class="cp-empty-main-btn" title="选择并打开副文档">
                                <i class="ph ph-folder-open"></i>
                                <span>选择文件</span>
                            </button>
                            <div class="cp-empty-quick-wrap" id="cp-empty-quick-wrap">
                                <button type="button" class="cp-empty-quick-btn" id="cp-quick-btn-1" title="从快捷文件夹选择">数</button>
                                <button type="button" class="cp-empty-quick-btn" id="cp-quick-btn-2" title="从快捷文件夹选择">物</button>
                            </div>
                        </div>
                    </div>
                </div>

                <!-- 加载中指示器 -->
                <div id="companion-pdf-loading" class="cp-loading-mask" role="status" hidden>
                    <div class="cp-loading-spinner"><i class="ph ph-spinner ph-spin"></i></div>
                    <span class="cp-loading-text">正在解析文档…</span>
                </div>

                <!-- PDF 滚动主视口 -->
                <div id="companion-pdf-viewport" class="cp-viewport custom-scrollbar" style="display:none;">
                    <div id="companion-pdf-pages" class="cp-pages-container"></div>
                </div>
            </div>

            <!-- 8 向调整手柄与右下角拖拽角标 -->
            ${['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'].map(edge => `<div class="cp-resize-edge" data-edge="${edge}"></div>`).join('')}
            <div class="cp-resize-grip" title="拖拽调整尺寸">
                <svg viewBox="0 0 16 16"><line x1="14" y1="2" x2="2" y2="14"/><line x1="14" y1="7" x2="7" y2="14"/><line x1="14" y1="12" x2="12" y2="14"/></svg>
            </div>
        `;

        document.body.appendChild(panel);

        // 获取元素引用
        header = panel.querySelector('#companion-pdf-header');
        titleEl = panel.querySelector('#companion-pdf-title');
        shortcutBtn = panel.querySelector('#cp-shortcut-btn');
        navGroup = panel.querySelector('#companion-pdf-nav');
        prevBtn = panel.querySelector('#cp-prev-page');
        nextBtn = panel.querySelector('#cp-next-page');
        pageInput = panel.querySelector('#cp-page-input');
        pageTotal = panel.querySelector('#cp-page-total');
        zoomGroup = panel.querySelector('#companion-pdf-zoom-group');
        handBtn = panel.querySelector('#cp-hand-btn');
        zoomSelect = panel.querySelector('#cp-zoom-select');
        zoomOutBtn = panel.querySelector('#cp-zoom-out');
        zoomInBtn = panel.querySelector('#cp-zoom-in');
        outlineBtn = panel.querySelector('#cp-outline-btn');
        openBtn = panel.querySelector('#cp-open-btn');
        dockBtn = panel.querySelector('#cp-dock-btn');
        collapseDirBtn = panel.querySelector('#cp-collapse-dir-btn');
        collapseBtn = panel.querySelector('#cp-collapse-btn');
        closeBtn = panel.querySelector('#cp-close-btn');
        bodyEl = panel.querySelector('#companion-pdf-body');
        viewportEl = panel.querySelector('#companion-pdf-viewport');
        pagesContainer = panel.querySelector('#companion-pdf-pages');
        emptyState = panel.querySelector('#companion-pdf-empty');
        emptyOpenBtn = panel.querySelector('#cp-empty-open-btn');
        dropzone = panel.querySelector('#companion-pdf-dropzone');
        loadingMask = panel.querySelector('#companion-pdf-loading');
        outlineDrawer = panel.querySelector('#companion-pdf-outline-drawer');
        outlineList = panel.querySelector('#companion-pdf-outline-list');
        outlineCloseBtn = panel.querySelector('#cp-outline-close');
        resizeGrip = panel.querySelector('.cp-resize-grip');

        // 阅读控制独立成行，窄窗口也能完整显示文件名和窗口按钮。
        controls = document.createElement('div');
        controls.className = 'cp-controls';
        controls.hidden = true;
        controls.append(navGroup, zoomGroup);
        header.after(controls);
        errorEl = document.createElement('div');
        errorEl.id = 'cp-error';
        errorEl.className = 'cp-error';
        errorEl.setAttribute('role', 'alert');
        errorEl.hidden = true;
        controls.after(errorEl);

        // 创建隐式文件选择器
        fileInputEl = document.createElement('input');
        fileInputEl.type = 'file';
        fileInputEl.accept = 'application/pdf';
        fileInputEl.style.display = 'none';
        document.body.appendChild(fileInputEl);

        fileInputEl.addEventListener('change', e => {
            const file = e.target.files?.[0];
            if (file) loadFile(file);
            fileInputEl.value = '';
        });

        // 恢复历史位置与状态
        const saved = loadSavedState();
        const finite = (value, fallback) => Number.isFinite(value) ? value : fallback;
        const initW = Math.max(1, finite(saved.w, Math.min(620, window.innerWidth - 32)));
        const initH = Math.max(40, finite(saved.h, Math.min(500, window.innerHeight - 32)));
        const initX = finite(saved.x, Math.max(16, window.innerWidth - initW - 24));
        const initY = finite(saved.y, getHeaderHeight() + 16);

        expandedHeight = Math.max(MIN_H, initH);
        panel.style.width = initW + 'px';
        panel.style.height = (saved.collapsed && !saved.docked ? 40 : initH) + 'px';
        panel.style.left = initX + 'px';
        panel.style.top = initY + 'px';

        collapseDir = window.FloatingWindowLayers
            ? window.FloatingWindowLayers.normalizeCollapseDirection(saved.collapseDir)
            : (saved.collapseDir === 'down' ? 'down' : 'up');
        window.FloatingWindowLayers?.syncCollapseDirectionControl(collapseDirBtn, collapseDir);

        currentScaleMode = normalizeScale(saved.scaleMode);
        syncZoomSelectUI(currentScaleMode);

        bindEvents();
    }

    // ---------- 抓手模式辅助函数 ----------
    function updateHandCursor() {
        if (!viewportEl) return;
        const canGrab = isHandToolActive || isSpaceDown;
        viewportEl.classList.toggle('cp-hand-active', canGrab);
        if (!canGrab && !handDrag.isDragging) {
            viewportEl.classList.remove('cp-hand-grabbing');
        }
    }

    function endHandDrag() {
        if (handDrag.isDragging) {
            handDrag.isDragging = false;
        }
        if (viewportEl) {
            viewportEl.classList.remove('cp-hand-grabbing');
        }
        updateHandCursor();
    }

    // ---------- 事件绑定 ----------
    function bindEvents() {
        // 打开文件按钮
        const triggerOpen = () => openFilePicker();
        openBtn.addEventListener('click', e => { e.stopPropagation(); triggerOpen(); });
        emptyOpenBtn.addEventListener('click', e => { e.stopPropagation(); triggerOpen(); });

        // 空状态快捷文件夹药丸按钮
        refreshQuickFolderChips = () => {
            try {
                const conf = getQuickFolders();
                const b1 = panel.querySelector('#cp-quick-btn-1');
                const b2 = panel.querySelector('#cp-quick-btn-2');
                if (b1) {
                    const l1 = (conf.btn1?.label || '数').substring(0, 1);
                    b1.textContent = l1;
                    b1.title = `从「${conf.btn1?.name || conf.btn1?.path || '数学专业课'}」选择打开副文档`;
                    b1.onclick = e => { e.stopPropagation(); openFilePicker(getQuickFolders().btn1?.path); };
                }
                if (b2) {
                    const l2 = (conf.btn2?.label || '物').substring(0, 1);
                    b2.textContent = l2;
                    b2.title = `从「${conf.btn2?.name || conf.btn2?.path || '物理专业课'}」选择打开副文档`;
                    b2.onclick = e => { e.stopPropagation(); openFilePicker(getQuickFolders().btn2?.path); };
                }
            } catch (_) {}
        };
        refreshQuickFolderChips();
        panel.querySelector('.cp-empty-actions').addEventListener('pointerenter', refreshQuickFolderChips);

        // 窗口焦点提升与置顶
        panel.addEventListener('pointerdown', e => {
            bringToFront();
            const focusTarget = e.target.closest('button, input, select, textarea, a, [tabindex], [contenteditable]');
            if (!focusTarget || focusTarget === panel) {
                panel.focus({ preventScroll: true });
            }
        });
        panel.addEventListener('focusin', () => {
            bringToFront();
        });
        panel.addEventListener('focusout', (e) => {
            if (!panel.contains(e.relatedTarget)) {
                panel.classList.remove('cp-focused');
                if (isSpaceDown) {
                    isSpaceDown = false;
                    if (!isHandToolActive && handDrag.isDragging) {
                        endHandDrag();
                    }
                    updateHandCursor();
                }
            }
        });
        panel.addEventListener('pointerleave', () => {
            if (!handDrag.isDragging && isSpaceDown) {
                isSpaceDown = false;
                updateHandCursor();
            }
        });

        // 折叠 / 展开 & 折叠方向
        window.FloatingWindowLayers?.bindCollapseDirectionControl(
            collapseDirBtn,
            () => collapseDir,
            nextDir => {
                collapseDir = nextDir;
                if (isDocked && isCollapsed) {
                    layoutDocked(panel.getBoundingClientRect().width);
                }
                saveState();
            }
        );
        collapseBtn.addEventListener('click', e => { e.stopPropagation(); toggleCollapsed(); });
        if (shortcutBtn) {
            shortcutBtn.addEventListener('click', e => {
                e.stopPropagation();
                toggleCollapsed();
            });
        }

        // 关闭
        panel.querySelector('#cp-unload-btn').onclick = closeDocument;
        closeBtn.addEventListener('click', e => { e.stopPropagation(); hide(); });

        // 半屏贴靠 / 浮动切换
        dockBtn.addEventListener('click', e => { e.stopPropagation(); toggleDock(); });

        // 目录开关
        outlineBtn.addEventListener('click', e => {
            e.stopPropagation();
            toggleOutline();
        });
        outlineCloseBtn.addEventListener('click', e => {
            e.stopPropagation();
            toggleOutline(false);
        });

        // 翻页操作
        prevBtn.addEventListener('click', e => { e.stopPropagation(); goToPage(currentPage - 1); });
        nextBtn.addEventListener('click', e => { e.stopPropagation(); goToPage(currentPage + 1); });

        // 页码输入跳转
        pageInput.addEventListener('keydown', e => {
            if (e.key === 'Enter') {
                e.preventDefault();
                e.stopPropagation();
                const p = Number(pageInput.value.trim());
                if (Number.isInteger(p) && p >= 1 && p <= numPages) {
                    goToPage(p);
                } else {
                    pageInput.value = currentPage;
                }
                panel.focus({ preventScroll: true });
            }
        });
        pageInput.addEventListener('blur', () => { pageInput.value = currentPage; });

        // 缩放控制
        zoomSelect.addEventListener('change', e => {
            const val = e.target.value;
            currentScaleMode = normalizeScale(val);
            applyZoom();
            saveState();
            panel.focus({ preventScroll: true });
        });

        zoomInBtn.addEventListener('click', e => {
            e.stopPropagation();
            zoomStep(0.25);
            panel.focus({ preventScroll: true });
        });
        zoomOutBtn.addEventListener('click', e => {
            e.stopPropagation();
            zoomStep(-0.25);
            panel.focus({ preventScroll: true });
        });

        // 抓手模式按钮：点击切换保持抓取状态
        handBtn.addEventListener('click', e => {
            e.stopPropagation();
            isHandToolActive = !isHandToolActive;
            handBtn.classList.toggle('active', isHandToolActive);
            if (!isHandToolActive && handDrag.isDragging) {
                endHandDrag();
            }
            updateHandCursor();
            panel.focus({ preventScroll: true });
        });

        // 视口拖拽平移事件 (左键/中键响应抓手模式或按住空格)
        viewportEl.addEventListener('mousedown', e => {
            if (document.activeElement !== panel && !panel.contains(document.activeElement)) {
                panel.focus({ preventScroll: true });
            }
            const canGrab = isHandToolActive || isSpaceDown;
            if (canGrab && (e.button === 0 || e.button === 1)) {
                e.preventDefault();
                e.stopPropagation();
                handDrag.isDragging = true;
                handDrag.startX = e.clientX;
                handDrag.startY = e.clientY;
                handDrag.scrollLeft = viewportEl.scrollLeft;
                handDrag.scrollTop = viewportEl.scrollTop;
                viewportEl.classList.add('cp-hand-grabbing');
            }
        });

        window.addEventListener('mousemove', e => {
            if (handDrag.isDragging) {
                if (!(e.buttons & 1) && !(e.buttons & 4)) {
                    endHandDrag();
                    return;
                }
                e.preventDefault();
                e.stopPropagation();
                const dx = e.clientX - handDrag.startX;
                const dy = e.clientY - handDrag.startY;
                viewportEl.scrollLeft = handDrag.scrollLeft - dx;
                viewportEl.scrollTop = handDrag.scrollTop - dy;
            }
        }, { capture: true, passive: false });

        window.addEventListener('mouseup', e => {
            if (handDrag.isDragging && (e.button === 0 || e.button === 1)) {
                endHandDrag();
            }
        }, { capture: true });

        viewportEl.addEventListener('click', e => {
            const canGrab = isHandToolActive || isSpaceDown;
            if (canGrab) {
                e.preventDefault();
                e.stopPropagation();
            }
        }, { capture: true });

        // 双击标题栏：若折叠中则展开；若已展开则快速在“半屏对比”与“浮动小窗”之间切换
        header.addEventListener('dblclick', e => {
            if (e.target.closest('button') || e.target.closest('select') || e.target.closest('input')) return;
            if (isCollapsed) {
                setCollapsed(false);
            } else {
                toggleDock();
            }
        });

        // 拖拽移动与边缘缩放
        setupPointerDragAndResize();

        // 视口滚动监听（计算当前可视页码）
        viewportEl.addEventListener('scroll', onViewportScroll, { passive: true });

        // 点击视口空白处收起目录抽屉
        viewportEl.addEventListener('click', () => {
            if (outlineDrawer && !outlineDrawer.hidden) {
                toggleOutline(false);
            }
        });

        // 拖拽放入文件打开
        setupDragAndDrop();

        // Ctrl + 滚轮对副文档进行缩放；普通滚轮正常纵向滚动
        panel.addEventListener('wheel', e => {
            if (e.ctrlKey) {
                e.preventDefault();
                e.stopPropagation();
                if (!e.deltaY || !companionDoc) return;
                wheelDelta += e.deltaY < 0 ? 0.25 : -0.25;
                wheelPoint = { x: e.clientX, y: e.clientY };
                if (!wheelFrame) wheelFrame = requestAnimationFrame(() => {
                    wheelFrame = 0;
                    if (wheelDelta && isOpen && !isCollapsed) zoomStep(wheelDelta, wheelPoint);
                    wheelDelta = 0;
                    wheelPoint = null;
                });
                return;
            }
            e.stopPropagation();
        }, { passive: false });

        // 专属快捷键支持（当小窗处于激活或有焦点时生效；未消费的主阅读器全局快捷键继续向上冒泡）
        panel.addEventListener('keydown', e => {
            const isInput = window.isReaderEditableElement
                ? window.isReaderEditableElement(e.target)
                : Boolean(e.target && (['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName) || e.target.isContentEditable));
            const matchKey = window.matchReaderKey || ((ev, code, ...keys) => (code && ev.code === code) || keys.includes(String(ev.key || '').toLowerCase()));
            if (isInput) {
                if (e.isComposing || e.keyCode === 229) {
                    e.stopPropagation();
                    return;
                }
                if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    pageInput.value = currentPage;
                    panel.focus({ preventScroll: true });
                    return;
                }
                e.stopPropagation();
                return;
            }
            const isSpaceKey = e.code === 'Space' || e.key === ' ' || e.key === 'Spacebar';
            if (e.target.closest('button') && (isSpaceKey || e.key === 'Enter')) {
                if (isSpaceKey && !isCollapsed && (viewportEl?.matches?.(':hover') || window.ExtendedCursor?.isHovering?.(viewportEl))) {
                    e.target.blur();
                    panel.focus({ preventScroll: true });
                } else {
                    e.stopPropagation();
                    return;
                }
            }
            if (e.key === 'Escape') {
                if (isCollapsed) return;
                e.preventDefault();
                e.stopPropagation();
                if (!outlineDrawer.hidden) {
                    toggleOutline(false);
                    return;
                }
                if (isDocked) {
                    toggleDock();
                    return;
                }
                hide();
                return;
            }
            if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && matchKey(e, 'KeyO', 'o')) {
                e.preventDefault();
                e.stopPropagation();
                openFilePicker();
                return;
            }
            if (!e.ctrlKey && !e.metaKey && !e.altKey && matchKey(e, 'KeyP', 'p')) {
                e.preventDefault();
                e.stopPropagation();
                if (!e.repeat) toggleCollapsed();
                return;
            }
            if (isCollapsed) return;
            if (isSpaceKey) {
                e.preventDefault();
                e.stopPropagation();
                if (companionDoc && !isSpaceDown) {
                    isSpaceDown = true;
                    updateHandCursor();
                }
                return;
            }
            // 保留文字选择的 Shift+方向键与浏览器的复制等组合键。
            if (e.shiftKey && e.key.startsWith('Arrow')) {
                e.stopPropagation();
                return;
            }
            if ((e.ctrlKey || e.metaKey) && !['=', '+', '-', '_', '0'].includes(e.key)) return;
            if (e.altKey && !['ArrowUp', 'ArrowDown'].includes(e.key)) return;
            if (!companionDoc) return;

            if (e.key === 'PageUp' || (e.altKey && e.key === 'ArrowUp') || e.key === 'ArrowLeft') {
                e.preventDefault();
                e.stopPropagation();
                goToPage(currentPage - 1);
            } else if (e.key === 'PageDown' || (e.altKey && e.key === 'ArrowDown') || e.key === 'ArrowRight') {
                e.preventDefault();
                e.stopPropagation();
                goToPage(currentPage + 1);
            } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                e.stopPropagation();
                viewportEl.scrollBy({ top: 120, behavior: 'smooth' });
            } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                e.stopPropagation();
                viewportEl.scrollBy({ top: -120, behavior: 'smooth' });
            } else if (e.key === 'Home') {
                e.preventDefault();
                e.stopPropagation();
                goToPage(1);
            } else if (e.key === 'End') {
                e.preventDefault();
                e.stopPropagation();
                goToPage(numPages);
            } else if (e.ctrlKey && (e.key === '=' || e.key === '+')) {
                e.preventDefault();
                e.stopPropagation();
                zoomStep(0.25);
            } else if (e.ctrlKey && (e.key === '-' || e.key === '_')) {
                e.preventDefault();
                e.stopPropagation();
                zoomStep(-0.25);
            } else if (e.ctrlKey && e.key === '0') {
                e.preventDefault();
                e.stopPropagation();
                currentScaleMode = 'fit-width';
                syncZoomSelectUI('fit-width');
                applyZoom();
                saveState();
            }
        });
        panel.addEventListener('keyup', e => {
            if (e.code === 'Space' || e.key === ' ' || e.key === 'Spacebar') {
                if (isSpaceDown) {
                    isSpaceDown = false;
                    if (!isHandToolActive && handDrag.isDragging) {
                        endHandDrag();
                    }
                    updateHandCursor();
                }
            }
        });

        // 全局空格与失焦监听：与主阅读器体验保持一致，按下空格随时在副窗口抓手拖拽
        window.addEventListener('keydown', e => {
            if (e.code === 'Space' || e.key === ' ' || e.key === 'Spacebar') {
                if (!isOpen || !panel || panel.hidden || isCollapsed) return;
                const isInput = window.isReaderTypingEvent
                    ? window.isReaderTypingEvent(e)
                    : Boolean(e.target && (['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName) || e.target.isContentEditable));
                if (isInput) return;
                const isOverPanel = panel.contains(document.activeElement) ||
                                    panel.contains(e.target) ||
                                    panel.matches(':hover') ||
                                    Boolean(window.ExtendedCursor?.isHovering?.(panel));
                if (!isOverPanel) return;
                if (e.target.closest?.('button') && !viewportEl?.matches?.(':hover') && !window.ExtendedCursor?.isHovering?.(viewportEl)) return;
                e.preventDefault();
                if (!isCollapsed && companionDoc && !isSpaceDown) {
                    isSpaceDown = true;
                    updateHandCursor();
                }
            }
        });

        window.addEventListener('keyup', e => {
            if (e.code === 'Space' || e.key === ' ' || e.key === 'Spacebar') {
                if (isSpaceDown) {
                    isSpaceDown = false;
                    if (!isHandToolActive && handDrag.isDragging) {
                        endHandDrag();
                    }
                    updateHandCursor();
                }
            }
        });

        window.addEventListener('blur', () => {
            if (isSpaceDown) {
                isSpaceDown = false;
                if (!isHandToolActive && handDrag.isDragging) {
                    endHandDrag();
                }
                updateHandCursor();
            }
        });

        // 避免小窗内部操作穿透到主 PDF
        for (const evt of ['click', 'mousedown', 'pointerdown', 'contextmenu']) {
            panel.addEventListener(evt, e => e.stopPropagation());
        }

        // 视口尺寸变化监视：自适应宽重新计算
        resizeObserver = new ResizeObserver(() => {
            if (!isOpen || isCollapsed) return;
            if (currentScaleMode === 'fit-width' || currentScaleMode === 'fit-page') {
                queueZoom();
            }
        });
        resizeObserver.observe(viewportEl);

        const syncLayoutOnViewportChange = () => {
            if (!isOpen) return;
            if (isDocked) {
                layoutDocked(panel.offsetWidth);
            } else {
                window.FloatingWindowLayers?.syncViewportBottom(panel);
                clampPosition();
                window.FloatingWindowLayers?.noteViewportClamped(panel);
            }
            queueZoom();
        };
        window.addEventListener('resize', syncLayoutOnViewportChange);
        window.FloatingWindowLayers?.bindViewportFullscreenSync(panel, syncLayoutOnViewportChange);
    }

    // ---------- 拖拽移动与 8 向缩放 ----------
    function setupPointerDragAndResize() {
        let gesture = null;

        panel.addEventListener('pointerdown', e => {
            const edge = e.target.closest('[data-edge]')?.dataset.edge;
            const isGrip = !!e.target.closest('.cp-resize-grip');
            const isHeader = !!e.target.closest('#companion-pdf-header') && !e.target.closest('button') && !e.target.closest('select') && !e.target.closest('input');

            if (e.button !== 0 || (!edge && !isGrip && !isHeader)) return;
            if (isDocked && isHeader) return; // 贴靠模式禁止拖动平移

            gesture = {
                edge: edge || (isGrip ? 'se' : null),
                x: e.clientX,
                y: e.clientY,
                r: panel.getBoundingClientRect(),
                pointer: e.pointerId,
                userSelect: document.body.style.userSelect
            };
            try { panel.setPointerCapture(e.pointerId); } catch (_) {}
            document.body.style.userSelect = 'none';
            e.preventDefault();
        });

        panel.addEventListener('pointermove', e => {
            if (!gesture || gesture.pointer !== e.pointerId) return;
            const { edge, r, x, y } = gesture;
            const dx = e.clientX - x;
            const dy = e.clientY - y;

            if (!edge) {
                // 平移移动：直接基于初始 rect 计算夹紧边界，避免每帧 clampPosition 触发同步回流
                const maxW = Math.max(1, window.innerWidth - 16);
                const maxH = Math.max(40, window.innerHeight - 16);
                const w = Math.max(Math.min(MIN_W, maxW), Math.min(r.width, maxW));
                const h = isCollapsed ? 40 : Math.max(Math.min(MIN_H, maxH), Math.min(r.height, maxH));
                const newLeft = Math.max(8, Math.min(r.left + dx, window.innerWidth - w - 8));
                const newTop = Math.max(0, Math.min(r.top + dy, window.innerHeight - h - 8));
                panel.style.left = newLeft + 'px';
                panel.style.top = newTop + 'px';
            } else {
                // 调整大小
                if (isDocked) {
                    // 分屏贴靠模式下，拖动左边缘平滑调整分屏对比宽度与比例
                    if (edge === 'w' || edge === 'nw' || edge === 'sw') {
                        const maxW = Math.max(1, window.innerWidth - 16);
                        const minW = Math.min(MIN_W, maxW);
                        const newW = Math.max(minW, Math.min(maxW, r.right - (r.left + dx)));
                        layoutDocked(newW);
                        return;
                    }
                    // 其它边缘拖动自动退回自由浮动状态
                    isDocked = false;
                    panel.classList.remove('cp-docked');
                    dockBtn.classList.remove('active');
                }
                let left = r.left, top = r.top, right = r.right, bottom = r.bottom;
                const maxW = Math.max(1, window.innerWidth - 16);
                const maxH = Math.max(40, window.innerHeight - 16);
                const minW = Math.min(MIN_W, maxW);
                const minH = Math.min(MIN_H, maxH);

                if (edge.includes('e')) right = Math.min(window.innerWidth - 8, Math.max(left + minW, r.right + dx));
                if (edge.includes('s')) bottom = Math.min(window.innerHeight - 8, Math.max(top + minH, r.bottom + dy));
                if (edge.includes('w')) left = Math.max(8, Math.min(right - minW, r.left + dx));
                if (edge.includes('n')) top = Math.max(0, Math.min(bottom - minH, r.top + dy));

                const w = Math.max(minW, Math.min(right - left, maxW));
                const h = isCollapsed ? 40 : Math.max(minH, Math.min(bottom - top, maxH));
                if (edge.includes('w')) left = right - w;
                if (!isCollapsed && edge.includes('n')) top = bottom - h;
                panel.style.width = w + 'px';
                if (!isCollapsed) {
                    panel.style.height = h + 'px';
                    expandedHeight = h;
                }
                panel.style.left = Math.max(8, Math.min(left, window.innerWidth - w - 8)) + 'px';
                panel.style.top = Math.max(0, Math.min(top, window.innerHeight - h - 8)) + 'px';
            }
        });

        const endGesture = e => {
            if (!gesture || gesture.pointer !== e.pointerId) return;
            document.body.style.userSelect = gesture.userSelect;
            gesture = null;
            if (panel.hasPointerCapture(e.pointerId)) panel.releasePointerCapture(e.pointerId);
            if (!isDocked) {
                clampPosition();
                window.FloatingWindowLayers?.resetViewportBase(panel);
            }
            saveState();
        };

        for (const evt of ['pointerup', 'pointercancel', 'lostpointercapture']) {
            panel.addEventListener(evt, endGesture);
        }
    }

    // ---------- 文件拖拽放入支持 ----------
    function setupDragAndDrop() {
        const handleDragOver = e => {
            if (!Array.from(e.dataTransfer?.types || []).includes('Files')) return;
            e.preventDefault();
            e.stopPropagation();
            panel.classList.add('cp-drag-over');
        };
        const handleDragLeave = e => {
            e.preventDefault();
            e.stopPropagation();
            if (!panel.contains(e.relatedTarget)) {
                panel.classList.remove('cp-drag-over');
            }
        };
        const handleDrop = e => {
            e.preventDefault();
            e.stopPropagation();
            panel.classList.remove('cp-drag-over');
            const file = e.dataTransfer?.files?.[0];
            if (file) {
                if (file.type === 'application/pdf' || /\.pdf$/i.test(file.name)) {
                    loadFile(file);
                } else {
                    showError('请拖入有效的 PDF 文档。');
                }
            }
        };

        panel.addEventListener('dragover', handleDragOver);
        panel.addEventListener('dragleave', handleDragLeave);
        panel.addEventListener('drop', handleDrop);
    }

    // ---------- 唤起文件选择 (优先使用快捷文件夹同款 Python 原生选择器) ----------
    async function openFilePicker(preferredFolder = null) {
        ensureDom();
        if (pickingFile) return;
        pickingFile = true;
        let fileWasSelected = false;
        errorEl.hidden = true;
        const pickerButtons = panel.querySelectorAll('#cp-open-btn, #cp-empty-open-btn, .cp-empty-quick-btn');
        pickerButtons.forEach(button => { button.disabled = true; });
        try {
        // 🚀 优先使用 Python 后台提供的原生系统文件选择（与数、物快捷文件夹相同的高级方式）
        try {
            let folderPath = preferredFolder || '';
            if (!folderPath) {
                if (typeof state !== 'undefined' && state?.localFilePath) {
                    const segs = state.localFilePath.replace(/[\\\/]+$/, '').split(/[\\\/]/);
                    segs.pop();
                    folderPath = segs.join('\\');
                } else {
                    try {
                        const savedQuick = JSON.parse(localStorage.getItem('pdf_reader_quick_folders') || '{}');
                        folderPath = savedQuick.btn1?.path || savedQuick.btn2?.path || '';
                    } catch (_) {}
                }
            }

            const resp = await fetch('/api/pick-file', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ folder: folderPath })
            });

            if (resp.status !== 404 && resp.status !== 501) {
                const data = await resp.json().catch(() => ({}));
                if (data.cancelled) return; // 用户取消选择
                if (data.ok && data.path) {
                    fileWasSelected = true;
                    if (!/\.pdf$/i.test(data.name || data.path)) {
                        showError('所选文件不是 PDF：' + (data.name || data.path));
                        return;
                    }
                    if (typeof window.openLocalStreamFile === 'function') {
                        const file = await window.openLocalStreamFile(data.path, data.name || data.path.split(/[\\/]/).pop());
                        await loadFile(file);
                        return;
                    }
                    const fileResp = await fetch('/api/read-file?path=' + encodeURIComponent(data.path));
                    if (fileResp.ok) {
                        const blob = await fileResp.blob();
                        const file = new File([blob], data.name || data.path.split(/[\\/]/).pop(), { type: 'application/pdf' });
                        await loadFile(file);
                        return;
                    }
                    showError('无法读取所选 PDF，请确认文件仍然存在且可访问。');
                    return;
                }
                showError(data.error || '文件选择失败，请重试。');
                return;
            }
        } catch (err) {
            if (fileWasSelected) {
                showError('无法读取所选 PDF，请确认文件仍然存在且可访问。');
                return;
            }
            console.warn('呼叫原生文件选择器受阻，降级至系统选择器:', err);
        }

        // 降级策略：本地离线或无后台时使用浏览器选择器
        if (window.showOpenFilePicker) {
            try {
                const [handle] = await window.showOpenFilePicker({
                    types: [{ description: 'PDF Files', accept: { 'application/pdf': ['.pdf'] } }],
                    multiple: false
                });
                const file = await handle.getFile();
                await loadFile(file);
                return;
            } catch (err) {
                if (err.name === 'AbortError') return;
            }
        }
        fileInputEl.click();
        } finally {
            pickingFile = false;
            pickerButtons.forEach(button => { button.disabled = false; });
        }
    }

    function showError(message) {
        if (!errorEl) return;
        errorEl.textContent = message;
        errorEl.hidden = false;
    }

    function cancelCompanionFrames() {
        cancelAnimationFrame(wheelFrame);
        cancelAnimationFrame(zoomFrame);
        cancelAnimationFrame(renderFrame);
        zoomFrame = renderFrame = null;
        wheelFrame = wheelDelta = 0;
        wheelPoint = null;
    }

    function cancelPageWork() {
        cancelCompanionFrames();
        for (const pageNum of pageWrappers.keys()) recyclePage(pageNum);
        clearTimeout(scrollDebounceTimer);
        clearTimeout(navigatingTimer);
        isNavigating = false;
    }

    function destroyDocument(doc) {
        if (doc) Promise.resolve(doc.destroy()).catch(() => {});
        isHandToolActive = false;
        isSpaceDown = false;
        endHandDrag();
        if (handBtn) handBtn.classList.remove('active');
        if (viewportEl) viewportEl.classList.remove('cp-hand-active', 'cp-hand-grabbing');
    }

    // ---------- 更新翻页按钮禁用状态 ----------
    function updateNavButtons() {
        if (!prevBtn || !nextBtn) return;
        prevBtn.disabled = currentPage <= 1;
        prevBtn.classList.toggle('cp-btn-disabled', currentPage <= 1);
        nextBtn.disabled = currentPage >= numPages;
        nextBtn.classList.toggle('cp-btn-disabled', currentPage >= numPages);
    }

    function closeDocument() {
        if (!panel) return;
        saveState();
        ++loadGeneration;
        cancelPageWork();
        if (loadingTask) loadingTask.destroy().catch(() => {});
        loadingTask = null;
        destroyDocument(companionDoc);
        if (currentBlobUrl) URL.revokeObjectURL(currentBlobUrl);
        currentBlobUrl = currentFile = companionDoc = null;
        pageWrappers.clear();
        cpCustomSizePages.clear();
        heightCorrections = new Float64Array(1);
        cpTopSpacer = cpBottomSpacer = null;
        pageDimensions = [];
        numPages = 0;
        currentPage = 1;
        pagesContainer.replaceChildren();
        toggleOutline(false);
        outlineItems = [];
        outlineList.replaceChildren();
        outlineBtn.style.display = viewportEl.style.display = 'none';
        titleEl.textContent = titleEl.title = '小窗对照阅读';
        panel.querySelector('#cp-unload-btn').hidden = true;
        controls.hidden = loadingMask.hidden = errorEl.hidden = true;
        panel.setAttribute('aria-busy', 'false');
        emptyState.style.display = '';
        viewportEl.scrollTop = viewportEl.scrollLeft = 0;
        if (fileInputEl) fileInputEl.value = '';
    }

    // ---------- 加载 PDF 文档 ----------
    async function loadFile(file) {
        if (!file || (file.type !== 'application/pdf' && !/\.pdf$/i.test(file.name))) {
            ensureDom();
            show();
            showError('请选择有效的 PDF 文件。');
            return;
        }

        ensureDom();
        saveState();
        const saved = loadSavedState();
        show();
        if (isCollapsed) setCollapsed(false);
        cancelCompanionFrames();
        panel.querySelector('#cp-unload-btn').hidden = false;
        const generation = ++loadGeneration;
        const obsoleteTask = loadingTask;
        if (obsoleteTask) Promise.resolve(obsoleteTask.destroy()).catch(() => {});
        errorEl.hidden = true;
        loadingMask.hidden = false;
        panel.setAttribute('aria-busy', 'true');
        toggleOutline(false);
        let candidateDoc = null;
        let candidateUrl = null;
        let task = null;
        let committed = false;
        try {
            const cmapsAbsoluteUrl = new URL('./lib/cmaps/', window.location.href).href;
            const standardFontsAbsoluteUrl = new URL('./lib/standard_fonts/', window.location.href).href;

            if (file.__streamUrl) {
                const chunkSize = typeof window.chooseLocalRangeChunkSize === 'function'
                    ? window.chooseLocalRangeChunkSize(file.__byteSize)
                    : 65536;
                task = loadingTask = pdfjsLib.getDocument({
                    url: file.__streamUrl,
                    length: file.__byteSize || undefined,
                    rangeChunkSize: chunkSize,
                    disableAutoFetch: true,
                    disableStream: true,
                    cMapUrl: cmapsAbsoluteUrl,
                    cMapPacked: true,
                    standardFontDataUrl: standardFontsAbsoluteUrl,
                    fontExtraProperties: true
                });
            } else {
                candidateUrl = URL.createObjectURL(file);
                task = loadingTask = pdfjsLib.getDocument({
                    url: candidateUrl,
                    cMapUrl: cmapsAbsoluteUrl,
                    cMapPacked: true,
                    standardFontDataUrl: standardFontsAbsoluteUrl,
                    fontExtraProperties: true
                });
            }

            candidateDoc = await task.promise;
            if (generation !== loadGeneration) return;
            // 启动阶段仅采样第 1 页尺寸搭建占位骨架，其余页面的真实尺寸在渲染时按需懒校准，避免大文档打开时全量 getPage 循环。
            const firstPage = await candidateDoc.getPage(1);
            if (generation !== loadGeneration) {
                try { firstPage.cleanup?.(); } catch (_) {}
                return;
            }
            const firstVp = firstPage.getViewport({ scale: 1 });
            try { firstPage.cleanup?.(); } catch (_) {}
            const dimensions = Array.from({ length: candidateDoc.numPages }, () => ({
                width: firstVp.width,
                height: firstVp.height
            }));

            // 新文档准备好后才替换旧文档，失败或迟到的加载不会清空当前阅读内容。
            cancelPageWork();
            const previousDoc = companionDoc;
            const previousUrl = currentBlobUrl;
            companionDoc = candidateDoc;
            currentBlobUrl = candidateUrl;
            currentFile = file;
            committed = true;
            loadingTask = null;
            destroyDocument(previousDoc);
            if (previousUrl) URL.revokeObjectURL(previousUrl);
            pageDimensions = dimensions;
            numPages = companionDoc.numPages;
            pageTotal.textContent = numPages;
            titleEl.textContent = file.name;
            titleEl.title = file.name;
            outlineBtn.style.display = 'none';
            emptyState.style.display = 'none';
            viewportEl.style.display = 'block';
            controls.hidden = false;
            navGroup.style.display = 'flex';
            zoomGroup.style.display = 'flex';

            const sameFile = saved.lastFileName === file.name && saved.lastFileSize === (file.__byteSize ?? file.size);
            const targetPage = (sameFile && Number.isInteger(saved.lastPage) && saved.lastPage >= 1 && saved.lastPage <= numPages)
                ? saved.lastPage
                : 1;
            currentPage = targetPage;
            pageInput.value = currentPage;
            updateNavButtons();
            buildPageSkeletons();
            applyZoom(null, true);
            goToPage(targetPage, false);
            if (sameFile && saved.position) restorePosition(saved.position);
            loadOutline(companionDoc);
            scheduleVisiblePages();
            saveState();
        } catch (err) {
            if (generation !== loadGeneration) return;
            console.error('加载副文档 PDF 失败:', err);
            showError(err?.name === 'PasswordException' ? '该 PDF 需要密码，请先解锁后打开。' : '无法读取该 PDF，请确认文件完整后重新选择。');
        } finally {
            if (!committed) {
                if (task) Promise.resolve(task.destroy()).catch(() => {});
                if (candidateUrl) URL.revokeObjectURL(candidateUrl);
            }
            if (generation === loadGeneration) {
                loadingTask = null;
                panel.querySelector('#cp-unload-btn').hidden = !companionDoc;
                loadingMask.hidden = true;
                panel.setAttribute('aria-busy', 'false');
            }
        }
    }

    // ---------- 构建虚拟页面窗口与按需挂载调度 ----------
    // Store deviations from the first page in PDF units. Zoom only changes
    // the multiplier. Cumulative rounding keeps mixed-size spacers aligned.
    function adjustHeight(pageNum, delta) {
        for (let i = pageNum; i <= numPages; i += i & -i) heightCorrections[i] += delta;
    }
    function cpOffset(count) {
        let delta = 0;
        for (let i = count; i > 0; i -= i & -i) delta += heightCorrections[i];
        const h = Math.round((pageDimensions[0]?.height || 842) * effectiveScale);
        return count * (h + CP_PAGE_GAP) + Math.round(delta * effectiveScale)
            - (count === numPages && count > 0 ? CP_PAGE_GAP : 0);
    }
    function cpHeight(pageNum) {
        return cpOffset(pageNum) - cpOffset(pageNum - 1) - (pageNum < numPages ? CP_PAGE_GAP : 0);
    }

    function updateCompanionSpacers() {
        if (!cpTopSpacer || !cpBottomSpacer) return;
        if (!numPages || cpMountStart <= 1) {
            cpTopSpacer.hidden = true;
            cpTopSpacer.style.height = '0px';
        } else {
            cpTopSpacer.hidden = false;
            cpTopSpacer.style.height = Math.max(0, cpOffset(cpMountStart - 1) - CP_PAGE_GAP) + 'px';
        }
        if (!numPages || cpMountEnd < 1 || cpMountEnd >= numPages) {
            cpBottomSpacer.hidden = true;
            cpBottomSpacer.style.height = '0px';
        } else {
            cpBottomSpacer.hidden = false;
            cpBottomSpacer.style.height = Math.max(0, cpOffset(numPages) - cpOffset(cpMountEnd)) + 'px';
        }
    }

    function createCompanionPageInfo(pageNum) {
        const dim = pageDimensions[pageNum - 1] || pageDimensions[0] || { width: 595, height: 842 };
        const baseDefaultDim = pageDimensions[0] || { width: 595, height: 842 };
        const wrapper = document.createElement('div');
        wrapper.className = 'cp-page-card';
        wrapper.dataset.pageNum = String(pageNum);
        const isCustomSize = cpCustomSizePages.has(pageNum)
            || Math.abs(dim.width - baseDefaultDim.width) > 0.5
            || Math.abs(dim.height - baseDefaultDim.height) > 0.5;
        if (isCustomSize) {
            cpCustomSizePages.add(pageNum);
            wrapper.style.width = Math.round(dim.width * effectiveScale) + 'px';
            wrapper.style.height = cpHeight(pageNum) + 'px';
        }

        const canvas = document.createElement('canvas');
        canvas.className = 'cp-page-canvas';
        canvas.width = 1;
        canvas.height = 1;
        wrapper.appendChild(canvas);

        const textLayer = document.createElement('div');
        textLayer.className = 'cp-text-layer textLayer';
        wrapper.appendChild(textLayer);

        const pageNumTag = document.createElement('div');
        pageNumTag.className = 'cp-page-badge';
        pageNumTag.textContent = String(pageNum);
        wrapper.appendChild(pageNumTag);

        return {
            wrapper,
            canvas,
            textLayer,
            customSize: isCustomSize,
            rendered: false,
            rendering: false,
            renderTask: null,
            textTask: null,
            version: 0
        };
    }

    function unmountCompanionPage(pageNum) {
        const info = pageWrappers.get(pageNum);
        if (!info) return;
        recyclePage(pageNum);
        info.wrapper.remove();
        pageWrappers.delete(pageNum);
    }

    function syncMountedPageWindow(hintStart = null, hintEnd = null) {
        if (!pagesContainer || !numPages) return;
        let nextStart, nextEnd;
        if (numPages <= CP_MOUNT_BUFFER * 2 + 4) {
            nextStart = 1;
            nextEnd = numPages;
        } else {
            let vStart = hintStart;
            let vEnd = hintEnd;
            if (!Number.isInteger(vStart) || !Number.isInteger(vEnd)) {
                const vis = getVisiblePages();
                vStart = vis[0] || currentPage || 1;
                vEnd = vis[vis.length - 1] || vStart;
            }
            nextStart = Math.max(1, vStart - CP_MOUNT_BUFFER);
            nextEnd = Math.min(numPages, vEnd + CP_MOUNT_BUFFER);
        }

        if (nextStart === cpMountStart && nextEnd === cpMountEnd && pageWrappers.size === (nextEnd - nextStart + 1)) {
            updateCompanionSpacers();
            return;
        }

        for (const pageNum of Array.from(pageWrappers.keys())) {
            if (pageNum < nextStart || pageNum > nextEnd) {
                unmountCompanionPage(pageNum);
            }
        }

        // 按页码升序挂载缺失卡片，保证 DOM 顺序与物理页序严格一致
        let anchorNode = cpBottomSpacer;
        for (let p = nextEnd; p >= nextStart; p--) {
            let info = pageWrappers.get(p);
            if (!info) {
                info = createCompanionPageInfo(p);
                pageWrappers.set(p, info);
                pagesContainer.insertBefore(info.wrapper, anchorNode);
            }
            anchorNode = info.wrapper;
        }

        cpMountStart = nextStart;
        cpMountEnd = nextEnd;
        updateCompanionSpacers();
    }

    function buildPageSkeletons() {
        pagesContainer.replaceChildren();
        pageWrappers.clear();
        cpCustomSizePages.clear();
        cpMountStart = 0;
        cpMountEnd = -1;

        const baseDefaultDim = pageDimensions[0] || { width: 595, height: 842 };
        cpMaxBaseWidth = baseDefaultDim.width;
        heightCorrections = new Float64Array(numPages + 1);
        for (let i = 0; i < numPages; i++) {
            const dim = pageDimensions[i];
            if (!dim) continue;
            if (dim.width > cpMaxBaseWidth) cpMaxBaseWidth = dim.width;
            if (Math.abs(dim.width - baseDefaultDim.width) > 0.5 || Math.abs(dim.height - baseDefaultDim.height) > 0.5) {
                cpCustomSizePages.add(i + 1);
                adjustHeight(i + 1, dim.height - baseDefaultDim.height);
            }
        }

        pagesContainer.style.setProperty('--cp-page-w', Math.round(baseDefaultDim.width * effectiveScale) + 'px');
        pagesContainer.style.setProperty('--cp-page-h', Math.round(baseDefaultDim.height * effectiveScale) + 'px');

        cpTopSpacer = document.createElement('div');
        cpTopSpacer.className = 'cp-virtual-spacer';
        cpTopSpacer.style.cssText = 'width:1px;flex-shrink:0;pointer-events:none;';
        cpTopSpacer.hidden = true;

        cpBottomSpacer = document.createElement('div');
        cpBottomSpacer.className = 'cp-virtual-spacer';
        cpBottomSpacer.style.cssText = 'width:1px;flex-shrink:0;pointer-events:none;';
        cpBottomSpacer.hidden = true;

        pagesContainer.append(cpTopSpacer, cpBottomSpacer);
        syncMountedPageWindow(currentPage, currentPage);
    }

    // ---------- 渲染指定页面的 Canvas 和文本层 (支持 Retina 高清 + 异形页自适应) ----------
    async function renderPage(pageNum) {
        const info = pageWrappers.get(pageNum);
        if (!info || info.rendered || info.rendering || !companionDoc || !isOpen || isCollapsed) return;
        const doc = companionDoc;
        const scale = effectiveScale;
        const version = info.version;
        const isCurrent = () => companionDoc === doc && pageWrappers.get(pageNum) === info && info.version === version;
        info.rendering = true;
        let page = null;
        let offscreenCanvas = null;
        try {
            page = await doc.getPage(pageNum);
            if (!isCurrent()) return;
            const baseVp = page.getViewport({ scale: 1 });
            const viewport = page.getViewport({ scale });
            const prevDim = pageDimensions[pageNum - 1];
            if (!prevDim || Math.abs(prevDim.width - baseVp.width) > 0.5 || Math.abs(prevDim.height - baseVp.height) > 0.5) {
                const oldHeightPx = cpHeight(pageNum) || Math.round((prevDim?.height || baseVp.height) * scale);
                adjustHeight(pageNum, baseVp.height - (prevDim?.height || baseVp.height));
                pageDimensions[pageNum - 1] = { width: baseVp.width, height: baseVp.height };
                if (baseVp.width > cpMaxBaseWidth) cpMaxBaseWidth = baseVp.width;
                const baseDefaultDim = pageDimensions[0] || { width: 595, height: 842 };
                if (pageNum === 1) {
                    pagesContainer.style.setProperty('--cp-page-w', Math.round(baseDefaultDim.width * scale) + 'px');
                    pagesContainer.style.setProperty('--cp-page-h', Math.round(baseDefaultDim.height * scale) + 'px');
                }
                const isCustomSize = Math.abs(baseVp.width - baseDefaultDim.width) > 0.5 || Math.abs(baseVp.height - baseDefaultDim.height) > 0.5;
                info.customSize = isCustomSize;
                if (isCustomSize) {
                    cpCustomSizePages.add(pageNum);
                    info.wrapper.style.width = Math.round(viewport.width) + 'px';
                    info.wrapper.style.height = cpHeight(pageNum) + 'px';
                } else {
                    cpCustomSizePages.delete(pageNum);
                    info.wrapper.style.removeProperty('width');
                    info.wrapper.style.removeProperty('height');
                }
                updateCompanionSpacers();
                const heightDiff = (cpHeight(pageNum) || 0) - oldHeightPx;
                if (heightDiff && viewportEl && pageNum < currentPage) {
                    const oldTop = viewportEl.scrollTop;
                    viewportEl.scrollTop += heightDiff;
                    if (handDrag.isDragging) handDrag.scrollTop += viewportEl.scrollTop - oldTop;
                }
                if (pagesContainer && viewportEl) {
                    const currentMax = parseFloat(pagesContainer.style.width) || 0;
                    const neededWidth = Math.max(viewportEl.clientWidth - 24, Math.round(cpMaxBaseWidth * scale));
                    if (neededWidth > currentMax) pagesContainer.style.width = neededWidth + 'px';
                }
                if (pageNum === currentPage && (currentScaleMode === 'fit-width' || currentScaleMode === 'fit-page')) {
                    applyZoom(null, false);
                    if (Math.abs(effectiveScale - scale) > 0.0001) return;
                }
            }
            // 后台画完再交换；旧画布留在屏幕上，缩放时不会被清成白页。
            const canvas = offscreenCanvas = document.createElement('canvas');
            canvas.className = 'cp-page-canvas';
            const ctx = canvas.getContext('2d', { alpha: false });
            const dpr = pdfBitmapBudget.allocate(canvas, viewport, window.devicePixelRatio || 1, 32, 24, scheduleVisiblePages);
            if (!dpr) return;

            // 🚀 使用标准 transform 参数实现 Retina/高分屏视网膜高清渲染
            const transform = dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null;
            const renderTask = page.render({
                canvasContext: ctx,
                viewport: viewport,
                transform: transform
            });
            info.renderTask = renderTask;
            await renderTask.promise;
            if (!isCurrent()) return;
            info.renderTask = null;
            const textLayer = document.createElement('div');
            textLayer.className = 'cp-text-layer textLayer';
            await renderTextLayer(page, viewport, textLayer, info, isCurrent);
            if (!isCurrent()) return;
            info.canvas.replaceWith(canvas);
            info.textLayer.replaceWith(textLayer);
            pdfBitmapBudget.release(info.canvas);
            info.canvas = canvas;
            info.textLayer = textLayer;
            info.rendered = true;
            info.wrapper.dataset.renderedScale = String(scale);
        } catch (err) {
            if (isCurrent() && err?.name !== 'RenderingCancelledException') {
                console.warn(`页面 ${pageNum} 渲染受挫:`, err);
            }
        } finally {
            if (offscreenCanvas && !offscreenCanvas.isConnected) {
                pdfBitmapBudget.release(offscreenCanvas);
            }
            info.renderTask = null;
            info.textTask = null;
            info.rendering = false;
            if (page && typeof page.cleanup === 'function') {
                try { page.cleanup(); } catch (_) {}
            }
            if (companionDoc === doc && pageWrappers.get(pageNum) === info && info.version !== version) scheduleVisiblePages();
        }
    }

    // ---------- 渲染文本图层 ----------
    async function renderTextLayer(page, viewport, textLayerDiv, info, isCurrent) {
        try {
            textLayerDiv.replaceChildren();
            textLayerDiv.style.width = Math.floor(viewport.width) + 'px';
            textLayerDiv.style.height = Math.floor(viewport.height) + 'px';
            textLayerDiv.style.setProperty('--scale-factor', String(viewport.scale));

            const textContent = await page.getTextContent();
            if (!isCurrent()) return;
            if (typeof window.renderPrecisionTextLayer === 'function') {
                const textTask = window.renderPrecisionTextLayer(page, textContent, textLayerDiv, viewport);
                info.textTask = textTask;
                if (textTask && textTask.promise) {
                    await textTask.promise;
                }
            } else if (pdfjsLib.renderTextLayer) {
                const textTask = pdfjsLib.renderTextLayer({
                    textContentSource: textContent,
                    textContent: textContent,
                    container: textLayerDiv,
                    viewport: viewport,
                    textDivs: []
                });
                info.textTask = textTask;
                if (textTask && textTask.promise) {
                    await textTask.promise;
                }
            }
        } catch (_) {
            // 文本图层失败不阻碍页面图形浏览
        }
    }

    // ---------- 离开视口回收页面 Canvas ----------
    function recyclePage(pageNum) {
        const info = pageWrappers.get(pageNum);
        if (!info || (!info.rendered && !info.rendering && info.canvas.width <= 1)) return;
        info.version++;
        if (info.renderTask) {
            try { info.renderTask.cancel(); } catch (_) {}
            info.renderTask = null;
        }
        try { info.textTask?.cancel(); } catch (_) {}
        const canvas = info.canvas;
        pdfBitmapBudget.release(canvas);
        canvas.width = canvas.height = 1;
        info.textLayer.replaceChildren();
        info.rendered = false;
        delete info.wrapper.dataset.renderedScale;
    }

    // ---------- 缩放计算与应用 ----------
    function normalizeScale(mode) {
        if (mode === 'fit-width' || mode === 'fit-page') return mode;
        const value = Number(mode);
        return Number.isFinite(value) && value > 0 ? Math.max(0.25, Math.min(4, value)) : 'fit-width';
    }

    function getCompanionPageViewportBox(pageNum, delta) {
        const mounted = pageWrappers.get(pageNum);
        if (mounted && mounted.wrapper.isConnected) {
            const r = mounted.wrapper.getBoundingClientRect();
            if (r.width && r.height) return r;
        }
        if (!pagesContainer || delta === null || pageNum < 1 || pageNum > numPages) return null;
        const containerRect = pagesContainer.getBoundingClientRect();
        const dim = pageDimensions[pageNum - 1] || pageDimensions[0] || { width: 595, height: 842 };
        const w = Math.round(dim.width * effectiveScale);
        const h = cpHeight(pageNum) || Math.round(dim.height * effectiveScale);
        const left = containerRect.left + Math.max(0, (containerRect.width - w) / 2);
        const top = delta + (cpOffset(pageNum - 1) || 0);
        return { left, top, right: left + w, bottom: top + h, width: w, height: h };
    }

    function capturePosition(point) {
        if (!viewportEl || !numPages) return null;
        const view = viewportEl.getBoundingClientRect();
        if (!view.width || !view.height) return null;
        const x = point?.x ?? view.left + view.width / 2;
        const y = point?.y ?? view.top + 14;
        let page = currentPage;
        const delta = getLayoutViewportDelta();
        if (delta !== null) {
            let found = findFirstPageBottomAfter(y, delta);
            if (found !== -1) {
                const bottom = delta + (cpOffset(found - 1) || 0) + (cpHeight(found) || 0);
                if (bottom <= y && found < numPages) {
                    found++;
                }
                page = found;
            }
        }
        const rect = getCompanionPageViewportBox(page, delta);
        if (!rect?.width || !rect.height) return null;
        return { page, x: (x - rect.left) / rect.width, y: (y - rect.top) / rect.height, offsetX: x - view.left, offsetY: y - view.top };
    }

    function restorePosition(position) {
        if (!position || !['page', 'x', 'y', 'offsetX', 'offsetY'].every(key => Number.isFinite(position[key]))) return;
        const page = Math.max(1, Math.min(numPages, Math.round(position.page)));
        syncMountedPageWindow(page, page);
        const view = viewportEl.getBoundingClientRect();
        const delta = getLayoutViewportDelta();
        const rect = getCompanionPageViewportBox(page, delta);
        if (!rect) return;
        viewportEl.scrollLeft += rect.left + position.x * rect.width - view.left - Math.min(view.width, Math.max(0, position.offsetX));
        viewportEl.scrollTop += rect.top + position.y * rect.height - view.top - Math.min(view.height, Math.max(0, position.offsetY));
        syncMountedPageWindow();
    }

    function queueZoom() {
        if (zoomFrame !== null) return;
        zoomFrame = requestAnimationFrame(() => { zoomFrame = null; applyZoom(); });
    }

    function applyZoom(position = null, force = false) {
        if (!companionDoc || !numPages || !isOpen || isCollapsed || !viewportEl.clientWidth) return;

        const previousTop = viewportEl.scrollTop;
        const previousLeft = viewportEl.scrollLeft;
        const viewportWidth = Math.max(100, viewportEl.clientWidth - 28);
        const viewportHeight = Math.max(100, viewportEl.clientHeight - 28);
        const targetPage = currentPage;
        const previousScale = effectiveScale;
        position = position || capturePosition();

        if (currentScaleMode === 'fit-width') {
            const baseDim = pageDimensions[targetPage - 1] || pageDimensions[0] || { width: 595, height: 842 };
            effectiveScale = Math.min(4, viewportWidth / baseDim.width);
        } else if (currentScaleMode === 'fit-page') {
            const baseDim = pageDimensions[targetPage - 1] || pageDimensions[0] || { width: 595, height: 842 };
            const scaleW = viewportWidth / baseDim.width;
            const scaleH = viewportHeight / baseDim.height;
            effectiveScale = Math.min(4, scaleW, scaleH);
        } else {
            effectiveScale = Number(currentScaleMode) || 1.0;
        }

        const changed = force || Math.abs(previousScale - effectiveScale) > 0.0001;
        // 整个页面容器至少有最宽页的宽度，放大后左边内容也可滚动到。
        const baseDefaultDim = pageDimensions[0] || { width: 595, height: 842 };
        const defaultW = Math.round(baseDefaultDim.width * effectiveScale);
        const defaultH = Math.round(baseDefaultDim.height * effectiveScale);
        pagesContainer.style.setProperty('--cp-page-w', defaultW + 'px');
        pagesContainer.style.setProperty('--cp-page-h', defaultH + 'px');


        const maxWidth = Math.max(defaultW, Math.round(cpMaxBaseWidth * effectiveScale));
        for (const [pageNum, info] of pageWrappers) {
            const dim = pageDimensions[pageNum - 1];
            if (!dim) continue;
            const isCustomSize = info.customSize || cpCustomSizePages.has(pageNum);
            if (isCustomSize) {
                info.wrapper.style.width = Math.round(dim.width * effectiveScale) + 'px';
                info.wrapper.style.height = cpHeight(pageNum) + 'px';
            }
            if (changed && (info.rendered || info.rendering || info.wrapper.dataset.renderedScale)) {
                info.version++;
                info.rendered = false;
                try { info.renderTask?.cancel(); } catch (_) {}
                try { info.textTask?.cancel(); } catch (_) {}
                const layerScale = Number(info.wrapper.dataset.renderedScale);
                if (layerScale) info.textLayer.style.transform = `scale(${effectiveScale / layerScale})`;
            }
        }
        updateCompanionSpacers();
        pagesContainer.style.width = Math.max(viewportEl.clientWidth - 24, maxWidth) + 'px';
        restorePosition(position);
        if (handDrag.isDragging) {
            handDrag.scrollTop += viewportEl.scrollTop - previousTop;
            handDrag.scrollLeft += viewportEl.scrollLeft - previousLeft;
        }
        scheduleVisiblePages();
    }

    function zoomStep(delta, point = null) {
        const position = capturePosition(point);
        let current = effectiveScale;
        let next = Math.max(0.25, Math.min(4, Math.round((current + delta) * 4) / 4));
        currentScaleMode = next;
        syncZoomSelectUI(next);
        applyZoom(position);
        saveState();
    }

    function syncZoomSelectUI(scale) {
        if (!zoomSelect) return;
        if (currentScaleMode === 'fit-width' || currentScaleMode === 'fit-page') {
            zoomSelect.value = currentScaleMode;
            return;
        }
        zoomSelect.querySelector('[data-custom-scale]')?.remove();
        let match = Array.from(zoomSelect.options).find(opt => Number(opt.value) === Number(scale));
        if (!match) {
            match = document.createElement('option');
            match.value = String(scale);
            match.textContent = Math.round(Number(scale) * 100) + '%';
            match.dataset.customScale = 'true';
            zoomSelect.appendChild(match);
        }
        zoomSelect.value = match.value;
    }

    let saveStateDebounceTimer = null;
    const MAX_CONCURRENT_CP_RENDERS = 2;

    function scheduleVisiblePages() {
        if (renderFrame !== null) return;
        renderFrame = requestAnimationFrame(() => {
            renderFrame = null;
            if (!isOpen || isCollapsed || !companionDoc || !numPages) return;
            // Read layout rects BEFORE mutating DOM to prevent read-after-write forced reflow.
            const delta = getLayoutViewportDelta();
            const view = viewportEl.getBoundingClientRect();
            const visibleList = getVisiblePages();
            syncMountedPageWindow(visibleList[0], visibleList[visibleList.length - 1]);
            const visible = new Set(visibleList);
            const margin = pdfBitmapBudget.used > pdfBitmapBudget.limit * 0.7 ? 0 : 1200;
            let activeRenders = 0;
            for (const info of pageWrappers.values()) {
                if (info.rendering) activeRenders++;
            }
            let queuedMore = false;
            for (const [pageNum, info] of pageWrappers) {
                if (visible.has(pageNum)) {
                    if (info.rendered || info.rendering) continue;
                    if (activeRenders < MAX_CONCURRENT_CP_RENDERS) {
                        activeRenders++;
                        Promise.resolve(renderPage(pageNum)).finally(() => {
                            if (isOpen && !isCollapsed && companionDoc && info.rendered) scheduleVisiblePages();
                        });
                    } else {
                        queuedMore = true;
                    }
                } else {
                    if (!info.rendered && !info.rendering && info.canvas.width <= 1) continue;
                    const pageTop = (delta !== null ? delta : 0) + cpOffset(pageNum - 1);
                    const pageBottom = pageTop + cpHeight(pageNum);
                    if (pageBottom < view.top - margin || pageTop > view.bottom + margin) recyclePage(pageNum);
                }
            }
            void queuedMore;
        });
    }

    // ---------- 获取当前进入视口的页码（基于前缀和数组 O(log N) 二分，无需挂载全量 DOM） ----------
    function getLayoutViewportDelta() {
        if (!pagesContainer || !numPages) return null;
        return pagesContainer.getBoundingClientRect().top;
    }

    function findFirstPageBottomAfter(targetY, delta) {
        if (!numPages || heightCorrections.length <= numPages) return -1;
        let lo = 1;
        let hi = numPages;
        let ans = -1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            const bottom = delta + cpOffset(mid - 1) + cpHeight(mid);
            if (bottom >= targetY) {
                ans = mid;
                hi = mid - 1;
            } else {
                lo = mid + 1;
            }
        }
        return ans;
    }

    function getVisiblePages() {
        if (!viewportEl || !numPages || panel?.hidden) return [currentPage];
        const delta = getLayoutViewportDelta();
        if (delta === null) return [currentPage];
        const viewRect = viewportEl.getBoundingClientRect();
        const visible = [];
        const startPage = findFirstPageBottomAfter(viewRect.top - 100, delta);
        if (startPage !== -1) {
            for (let p = startPage; p <= numPages; p++) {
                const top = delta + cpOffset(p - 1);
                if (top > viewRect.bottom + 100) break;
                visible.push(p);
            }
        }
        return visible.length ? visible : [currentPage];
    }

    // ---------- 滚动检测更新当前页码 ----------
    function onViewportScroll() {
        scheduleVisiblePages();
        if (isNavigating) return;
        if (scrollDebounceTimer) clearTimeout(scrollDebounceTimer);
        scrollDebounceTimer = setTimeout(() => {
            if (isNavigating || !viewportEl || !numPages) return;
            const delta = getLayoutViewportDelta();
            if (delta === null) return;
            const viewRect = viewportEl.getBoundingClientRect();
            const centerY = viewRect.top + Math.min(140, viewRect.height * 0.4);
            const firstAfter = findFirstPageBottomAfter(centerY + 0.001, delta);
            const closestPage = firstAfter !== -1 ? firstAfter : currentPage;

            if (closestPage !== currentPage) {
                currentPage = closestPage;
                if (document.activeElement !== pageInput) pageInput.value = currentPage;
                updateNavButtons();
            }
            if (saveStateDebounceTimer) clearTimeout(saveStateDebounceTimer);
            saveStateDebounceTimer = setTimeout(() => {
                saveStateDebounceTimer = null;
                saveState();
            }, 400);
        }, 50);
    }

    // ---------- 跳转至指定页 ----------
    function goToPage(targetPage, smooth = true) {
        if (!numPages || !Number.isInteger(targetPage) || targetPage < 1 || targetPage > numPages) return;
        const prevPage = currentPage;
        currentPage = targetPage;
        if (currentScaleMode === 'fit-width' || currentScaleMode === 'fit-page') {
            const prevDim = pageDimensions[prevPage - 1];
            const nextDim = pageDimensions[targetPage - 1];
            if (!prevDim || !nextDim || Math.abs(prevDim.width - nextDim.width) >= 0.5 || Math.abs(prevDim.height - nextDim.height) >= 0.5) {
                applyZoom();
            }
        }
        pageInput.value = currentPage;
        updateNavButtons();

        isNavigating = true;
        clearTimeout(navigatingTimer);
        navigatingTimer = setTimeout(() => { isNavigating = false; }, 350);

        syncMountedPageWindow(targetPage, targetPage);
        const targetTop = cpOffset(targetPage - 1) || 0;
        const nearby = Math.abs(targetTop - viewportEl.scrollTop) < viewportEl.clientHeight * 1.5;
        viewportEl.scrollTo({
            top: targetTop,
            left: 0,
            behavior: smooth && nearby && !window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'smooth' : 'instant'
        });
        syncMountedPageWindow(targetPage, targetPage);
        renderPage(targetPage);
        saveState();
    }

    // ---------- 目录大纲解析与呈现 ----------
    async function loadOutline(doc = companionDoc) {
        outlineItems = [];
        outlineList.replaceChildren();
        if (!doc) return;

        try {
            const rawOutline = await doc.getOutline();
            if (doc !== companionDoc) return;
            if (rawOutline && rawOutline.length) {
                outlineItems = rawOutline;
                outlineBtn.style.display = 'inline-flex';
                renderOutlineTree(outlineItems, outlineList, doc);
            } else {
                outlineBtn.style.display = 'none';
            }
        } catch (_) {
            if (doc === companionDoc) outlineBtn.style.display = 'none';
        }
    }

    function renderOutlineTree(items, container, doc) {
        items.forEach(item => {
            const row = document.createElement('button');
            row.type = 'button';
            row.className = 'cp-outline-item';
            row.textContent = item.title;
            row.title = item.title;

            row.addEventListener('click', async (e) => {
                e.stopPropagation();
                panel.querySelectorAll('.cp-outline-item.active').forEach(el => el.classList.remove('active'));
                row.classList.add('active');
                if (item.dest) {
                    try {
                        let dest = item.dest;
                        if (typeof dest === 'string') dest = await doc.getDestination(dest);
                        if (Array.isArray(dest)) {
                            const pageIndex = Number.isInteger(dest[0]) ? dest[0] : await doc.getPageIndex(dest[0]);
                            if (doc !== companionDoc) return;
                            goToPage(pageIndex + 1, false);
                            toggleOutline(false);
                            panel.focus({ preventScroll: true });
                        }
                    } catch (_) {}
                }
            });

            container.appendChild(row);

            if (item.items && item.items.length) {
                const sub = document.createElement('div');
                sub.className = 'cp-outline-sub';
                renderOutlineTree(item.items, sub, doc);
                container.appendChild(sub);
            }
        });
    }

    function toggleOutline(force) {
        const show = force !== undefined ? force : outlineDrawer.hidden;
        outlineDrawer.hidden = !show;
        outlineBtn.classList.toggle('active', show);
        outlineBtn.setAttribute('aria-expanded', String(show));
    }

    // ---------- 折叠 / 展开 ----------
    function toggleCollapsed() {
        if (!panel || panel.hidden) return;
        setCollapsed(!isCollapsed);
    }

    function setCollapsed(collapse, options = {}) {
        if (!panel) return;
        if (collapse === isCollapsed) return;
        const preservePosition = !!options.preservePosition;
        const rect = {
            top: panel.offsetTop,
            bottom: panel.offsetTop + panel.offsetHeight,
            height: panel.offsetHeight
        };
        if (collapse) lastReadingPosition = capturePosition() || loadSavedState().position || null;
        isCollapsed = !!collapse;
        panel.classList.toggle('cp-collapsed', isCollapsed);

        const Layers = window.FloatingWindowLayers;
        const headerH = getHeaderHeight();
        const dockTop = headerH + 6;
        const dockHeight = Math.max(40, window.innerHeight - headerH - 14);
        const dockBottom = dockTop + dockHeight;
        const anchorRect = isDocked ? { top: dockTop, bottom: dockBottom } : rect;
        const minTop = isDocked ? dockTop : 0;
        const maxBottom = isDocked ? dockBottom : Math.max(40, window.innerHeight - 8);

        if (isCollapsed) {
            window.blurReaderFocusWithin?.(panel);
            if (handDrag.isDragging) endHandDrag();
            isSpaceDown = false;
            updateHandCursor();
            if (!preservePosition && rect.height > 40) expandedHeight = rect.height;
            panel.style.height = '40px';
            if (!preservePosition && Layers) {
                panel.style.top = Layers.computeCollapseAnchorTop({
                    dir: collapseDir,
                    collapsing: true,
                    rect: anchorRect,
                    collapsedHeight: 40,
                    expandedHeight,
                    minTop,
                    maxBottom
                }) + 'px';
            }
            collapseBtn.title = '展开小窗阅读 (P)';
            collapseBtn.setAttribute('aria-label', '展开');
            collapseBtn.innerHTML = '<i class="ph ph-caret-down"></i>';
            if (shortcutBtn) {
                const act = shortcutBtn.querySelector('.ws-action');
                if (act) act.textContent = '展开';
                shortcutBtn.title = '展开小窗阅读 (快捷键: P)';
                shortcutBtn.setAttribute('aria-label', '展开小窗 (P)');
            }
            if (!isDocked) clampPosition();
        } else {
            const maxH = Math.max(40, window.innerHeight - 16);
            const targetH = isDocked
                ? dockHeight
                : Math.max(Math.min(MIN_H, maxH), Math.min(expandedHeight, maxH));
            panel.style.height = targetH + 'px';
            if (!preservePosition && Layers) {
                panel.style.top = Layers.computeCollapseAnchorTop({
                    dir: collapseDir,
                    collapsing: false,
                    rect: anchorRect,
                    collapsedHeight: 40,
                    expandedHeight: targetH,
                    minTop,
                    maxBottom: Math.max(targetH, maxBottom)
                }) + 'px';
            }
            collapseBtn.title = '折叠为标题栏 (P)';
            collapseBtn.setAttribute('aria-label', '折叠');
            collapseBtn.innerHTML = '<i class="ph ph-caret-up"></i>';
            if (shortcutBtn) {
                const act = shortcutBtn.querySelector('.ws-action');
                if (act) act.textContent = '折叠';
                shortcutBtn.title = '折叠为标题栏 (快捷键: P)';
                shortcutBtn.setAttribute('aria-label', '折叠小窗 (P)');
            }
            if (!isDocked) clampPosition();
            applyZoom();
            restorePosition(lastReadingPosition);
            scheduleVisiblePages();
        }
        collapseBtn.setAttribute('aria-expanded', String(!isCollapsed));
        if (!isDocked) window.FloatingWindowLayers?.resetViewportBase(panel);
        saveState();
    }

    // ---------- 半屏贴靠对比 (Dock) ----------
    function toggleDock() {
        if (!panel || panel.hidden) return;
        setDocked(!isDocked);
    }

    function setDocked(dock) {
        if (!panel) return;
        if (dock === isDocked) return;
        const position = capturePosition();
        if (dock && isCollapsed) setCollapsed(false);
        isDocked = !!dock;
        panel.classList.toggle('cp-docked', isDocked);
        dockBtn.classList.toggle('active', isDocked);
        dockBtn.setAttribute('aria-pressed', String(isDocked));

        if (isDocked) {
            const r = panel.getBoundingClientRect();
            savedFloatingRect = { x: r.left, y: r.top, w: r.width, h: r.height };

            // 贴靠在屏幕右半侧（宽约 48%~50%，高自适应顶栏到底部）
            layoutDocked(Math.floor(window.innerWidth * 0.48));
            dockBtn.title = '还原为浮动小窗';
        } else {
            dockBtn.title = '半屏贴靠对比 (再次点击恢复浮动)';
            if (savedFloatingRect) {
                panel.style.left = savedFloatingRect.x + 'px';
                panel.style.top = savedFloatingRect.y + 'px';
                panel.style.width = savedFloatingRect.w + 'px';
                panel.style.height = savedFloatingRect.h + 'px';
                expandedHeight = savedFloatingRect.h;
            }
            clampPosition();
            window.FloatingWindowLayers?.resetViewportBase(panel);
        }
        applyZoom(position);
        saveState();
    }

    function layoutDocked(width) {
        const headerH = getHeaderHeight();
        const maxWidth = Math.max(1, window.innerWidth - 16);
        const dockWidth = Math.min(maxWidth, Math.max(Math.min(MIN_W, maxWidth), width));
        const height = Math.max(40, window.innerHeight - headerH - 14);
        const baseTop = headerH + 6;
        const barTop = (isCollapsed && collapseDir === 'down')
            ? Math.max(baseTop, baseTop + height - 40)
            : baseTop;
        panel.style.left = (window.innerWidth - dockWidth - 8) + 'px';
        panel.style.top = barTop + 'px';
        panel.style.width = dockWidth + 'px';
        panel.style.height = (isCollapsed ? 40 : height) + 'px';
        expandedHeight = height;
    }

    // ---------- 显示 / 隐藏 / 切换 ----------
    function show() {
        ensureDom();
        refreshQuickFolderChips?.();
        if (!isOpen) returnFocus = document.activeElement;
        panel.hidden = false;
        isOpen = true;
        const firstShow = !restoredLayout;
        if (!restoredLayout) {
            restoredLayout = true;
            const saved = loadSavedState();
            if (saved.docked) {
                clampPosition();
                setDocked(true);
                if (Number.isFinite(saved.dockWidth)) layoutDocked(saved.dockWidth);
                if (saved.collapsed) setCollapsed(true, { preservePosition: false });
            } else {
                if (saved.collapsed) {
                    setCollapsed(true, { preservePosition: true });
                }
                clampPosition();
            }
        }
        bringToFront();
        panel.focus({ preventScroll: true });
        syncOpenButton();
        if (!isDocked) {
            if (!firstShow && window.FloatingWindowLayers?.hasViewportBase(panel)) {
                window.FloatingWindowLayers.syncViewportBottom(panel);
            }
            clampPosition();
            if (firstShow || !window.FloatingWindowLayers?.hasViewportBase(panel)) {
                window.FloatingWindowLayers?.resetViewportBase(panel);
            } else {
                window.FloatingWindowLayers?.noteViewportClamped(panel);
            }
        }
        if (currentScaleMode === 'fit-width' || currentScaleMode === 'fit-page') applyZoom();
        scheduleVisiblePages();
    }

    function hide() {
        if (!panel) return;
        saveState();
        if (isHandToolActive) {
            isHandToolActive = false;
            handBtn?.classList.remove('active');
        }
        isSpaceDown = false;
        endHandDrag();
        window.resetPdfHandDrag?.();
        const hadFocus = panel.contains(document.activeElement);
        window.blurReaderFocusWithin?.(panel);
        panel.hidden = true;
        isOpen = false;
        panel.classList.remove('cp-focused');
        cancelPageWork();
        syncOpenButton();
        if (hadFocus) returnFocus?.focus?.({ preventScroll: true });
    }

    function toggle() {
        if (isOpen && !panel.hidden) {
            hide();
        } else {
            show();
        }
    }

    // ---------- 对外公开接口 ----------
    window.CompanionPdf = {
        show,
        hide,
        toggle,
        closeDocument,
        loadFile,
        openFilePicker,
        goToPage,
        setZoom: (mode) => {
            currentScaleMode = normalizeScale(mode);
            syncZoomSelectUI(currentScaleMode);
            applyZoom();
            saveState();
        },
        isOpen: () => isOpen,
        isCollapsed: () => isCollapsed,
        isDocked: () => isDocked,
        isHandToolActive: () => isHandToolActive,
        setHandTool: (active) => {
            isHandToolActive = !!active;
            handBtn?.classList.toggle('active', isHandToolActive);
            if (!isHandToolActive && handDrag.isDragging) endHandDrag();
            updateHandCursor();
        },
        recoverCanvases: () => {
            if (!companionDoc || !pageWrappers.size) return;
            for (const info of pageWrappers.values()) {
                info.version++;
                if (info.renderTask) {
                    try { info.renderTask.cancel(); } catch (_) {}
                    info.renderTask = null;
                }
                if (info.textTask) {
                    try { info.textTask.cancel(); } catch (_) {}
                    info.textTask = null;
                }
                if (info.canvas && typeof pdfBitmapBudget?.release === 'function') {
                    pdfBitmapBudget.release(info.canvas);
                }
                info.rendered = false;
                info.rendering = false;
                delete info.wrapper.dataset.renderedScale;
            }
            if (isOpen && !isCollapsed) scheduleVisiblePages();
        }
    };

    // 菜单只显示窗口；选文件由窗口内的按钮发起。
    function initToolbarButtons() {
        const openCompBtn = document.getElementById('open-companion-btn');
        if (openCompBtn && !openCompBtn._cpBound) {
            openCompBtn._cpBound = true;
            openCompBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                show();
            });
        }
    }

    // 在惰性创建 DOM 之前绑定，首次按 F10 也能打开窗口。
    window.addEventListener('keydown', e => {
        if ((e.key !== 'F10' && e.code !== 'F10') || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
        e.preventDefault();
        e.stopPropagation();
        toggle();
    }, true);

    // 小窗显示时按 P 快捷键折叠/展开；输入文字、组合快捷键（如 Ctrl+P 打印）、思维导图焦点和长按不受影响。
    document.addEventListener('keydown', e => {
        if (!isOpen || !panel || panel.hidden || e.ctrlKey || e.metaKey || e.altKey) return;
        if (window.isReaderModalOrOverlayBlockingKeys?.()) return;
        if (window.isReaderTypingEvent?.(e)) return;
        const matchKey = window.matchReaderKey || ((ev, code, ...keys) => (code && ev.code === code) || keys.includes(String(ev.key || '').toLowerCase()));
        if (!matchKey(e, 'KeyP', 'p')) return;
        const mmPanel = document.getElementById('mindmap-panel');
        const inMindmap = el => Boolean(
            el && (
                (mmPanel && !mmPanel.classList.contains('hidden') && mmPanel.contains(el)) ||
                el.closest?.('#mm-popover-dialog, #mm-context-menu')
            )
        );
        if (inMindmap(e.target) || inMindmap(document.activeElement)) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!e.repeat) toggleCollapsed();
    }, true);

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initToolbarButtons);
    } else {
        initToolbarButtons();
    }
})();
