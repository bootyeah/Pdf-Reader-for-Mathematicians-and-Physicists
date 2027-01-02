/**
 * mindmap.js - PDF 阅读器多主链、自由分支与合并思维导图功能
 * 
 * 功能点：
 * 1. 支持多条并列主链（Multi-Main-Chains），每条主链可独立推演、自由分支（Fork）与汇合（Merge/Converge）。
 * 2. 支持主链内部开启并行分支（1 拆多路并行子主链）并支持合流汇入下游节点，同时保留右侧横向细节侧支。
 * 3. 支持跨分支、跨主链的任意节点自由连线汇合（DAG 多对一汇入）以及双节点内容融合合并。
 * 4. 独立于 PDF 的缩放（35%-250%）与自由平移浏览，滚轮严格隔离不影响 PDF。
 * 5. 页面关联可选化：新建节点默认不绑定页码，可按需绑定或解绑，支持 KaTeX 公式与 TikZ 图形渲染。
 * 6. 导图数据原生存储于 state.annotations['mindmap'] 中，无缝参与保存、撤销/重做与云端同步。
 */

(() => {
    // 内部状态
    let isMindmapOpen = false;
    let isAttachedMode = false;
    let attachedWidth = 560;
    try {
        isAttachedMode = localStorage.getItem('reader_mindmap_attached') === '1';
        const savedAttachedW = parseInt(localStorage.getItem('reader_mindmap_attached_width') || '', 10);
        if (savedAttachedW >= 320 && savedAttachedW <= 1200) attachedWidth = savedAttachedW;
    } catch (_) {}
    let attachedRail = null;
    let originalPanelParent = null;
    let originalPanelNextSibling = null;
    let attachedResizeObserver = null;
    let currentZoom = 1.0;
    let panX = 0;
    let panY = 0;
    let selectedNodeId = null;
    let selectedNodeIds = new Set();
    let editingNodeId = null;
    let activeNodeEditorSession = null;
    let activeTabRenameSession = null;
    let _ephemeralMindmapData = null;
    let _ephemeralMindmapFileName = '';
    let draggingNodeId = null;
    let draggingNodeObj = null;
    let pendingCardDrag = null;
    let suppressCardDragClick = false;
    let activeDockTray = null; // null | 'tag' | 'page' | 'connect' | 'move' | 'sheet'
    let dockConnectMode = 'link'; // 'link' | 'converge' | 'fuse'
    let activeSheetTargetId = null;
    let isSpaceDown = false;
    let isPanning = false;
    let isHandPanSession = false;
    let startPanX = 0, startPanY = 0;
    let panStartX = 0, panStartY = 0;
    let didPanMove = false;
    let isRightMouseDown = false;
    let rightPanMoved = false;
    // 拦截平移后的 click / dblclick，直至下次按下或会话结束。
    let suppressPanClick = false;
    function resetPanGesture() {
        isPanning = isHandPanSession = isRightMouseDown = isSpaceDown = false;
        didPanMove = rightPanMoved = suppressPanClick = false;
        updateCanvasCursor();
    }
    // 按导图页 ID 缓存运行期视口状态（panX / panY / zoom），避免平移缩放污染 state.annotations['mindmap'] 导致误判未保存
    const pageViewportCache = new Map();
    // 规范化缓存、DOM 脏标记与公式 HTML 缓存
    let _lastNormalizedMindmapData = null;
    let _lastNormalizedPageCount = -1;
    let _lastNormalizedActivePageId = null;
    let _lastNormalizedActivePage = null;
    let _lastNormalizedNodeCount = -1;
    let _mindmapDomDirty = true;
    let _lastRenderedMindmapRef = null;
    let _lastRenderedActivePageId = null;
    let _lastRenderIndex = null;
    let _lastHighlightedPdfPage = -1;
    let _lastHighlightedRenderRef = null;
    let _lastHighlightedActivePageVal = undefined;
    const _nodeContentHtmlCache = new Map();
    const MAX_NODE_CONTENT_CACHE = 500;

    // 交互式自由合并连线状态
    let mergingSourceNodeId = null;
    let mergingSourceNodeIds = [];
    let mergingTargetNodeId = null;
    let mergePreviewFrame = null;
    let mergeMouseX = 0;
    let mergeMouseY = 0;

    // 交互式更改挂载父节点（画布点选挂载）状态
    let reparentingSourceNodeId = null;
    let reparentingTargetNodeId = null;
    let lastRawReparentTargetId = undefined;
    let reparentPreviewFrame = null;
    let reparentMouseX = 0;
    let reparentMouseY = 0;

    // 纯数据与图遍历工具（来自 mindmap-model.js）
    const MM = window.MindMapModel;
    const {
        toRoman,
        escapeMindMapText,
        isMindMapPlaceholderText,
        migrateLegacyLateralNode,
        countNodesInSingle,
        isNodeInSubtree,
        collectSubtreeIds,
        wouldCreateConvergeCycle
    } = MM;

    // DOM 元素缓存
    let _cachedEls = null;
    const getEls = () => {
        if (_cachedEls && _cachedEls.panel?.isConnected) return _cachedEls;
        const elsObj = {
            btn: document.getElementById('mindmap-btn'),
            panel: document.getElementById('mindmap-panel'),
            pagesBar: document.getElementById('mindmap-pages-bar'),
            pagesList: document.getElementById('mindmap-pages-list'),
            addPageBtn: document.getElementById('mindmap-add-page-btn'),
            bindPageBtn: document.getElementById('mindmap-bind-page-btn'),
            bindPageText: document.getElementById('mindmap-bind-page-text'),
            viewport: document.getElementById('mindmap-viewport'),
            canvas: document.getElementById('mindmap-canvas'),
            svgCanvas: document.getElementById('mindmap-svg-canvas'),
            treeRoot: document.getElementById('mindmap-tree-root'),
            resizer: document.getElementById('mindmap-resizer'),
            nodeCount: document.getElementById('mindmap-node-count'),
            zoomVal: document.getElementById('mindmap-zoom-val'),
            zoomIn: document.getElementById('mindmap-zoom-in'),
            zoomOut: document.getElementById('mindmap-zoom-out'),
            closeBtn: document.getElementById('mindmap-close-btn'),
            shortcutBtn: document.getElementById('mindmap-shortcut-btn'),
            centerBtn: document.getElementById('mindmap-center-btn'),
            toggleAllBtn: document.getElementById('mindmap-toggle-all-btn'),
            attachBtn: document.getElementById('mindmap-attach-btn'),
            phoneBtn: document.getElementById('mindmap-phone-btn'),
            dock: document.getElementById('mm-command-dock'),
            dockTray: document.getElementById('mm-dock-tray'),
            dockBar: document.getElementById('mm-dock-bar')
        };
        if (elsObj.panel && elsObj.treeRoot) _cachedEls = elsObj;
        return elsObj;
    };

    // ==========================================
    // 1. 数据存取与多主链 + 自由分支合并模型规范
    // ==========================================

    // 数学理论角色体系标签库（供节点徽标与命令栏角色抽屉共用）
    const DOCK_TAG_TRAY_LABELS = { title: '数学理论角色', clear: '清除角色' };
    const MATH_TAGS = {
        axiom: { label: '公理', color: 'amber', icon: 'ph-compass' },
        def: { label: '定义', color: 'blue', icon: 'ph-bookmark-simple' },
        lemma: { label: '引理', color: 'cyan', icon: 'ph-wrench' },
        thm: { label: '定理', color: 'purple', icon: 'ph-lightning' },
        prop: { label: '命题', color: 'fuchsia', icon: 'ph-cube' },
        proof: { label: '证明', color: 'amber', icon: 'ph-pencil-line' },
        idea: { label: '动机', color: 'emerald', icon: 'ph-sparkle' },
        cor: { label: '推论', color: 'indigo', icon: 'ph-target' },
        counter: { label: '反例', color: 'rose', icon: 'ph-warning' }
    };

    function isFiniteNumeric(v) {
        return v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
    }

    function createDefaultRootNode(customText = null) {
        return MM.createDefaultRootNode(customText, state.fileName || '');
    }

    function createDefaultMindMapPage(index = 0, options = {}) {
        return MM.createDefaultMindMapPage(index, options, state.fileName || '');
    }

    function normalizeChainNodes(container, forceMigrate = false) {
        return MM.normalizeChainNodes(container, { fileName: state.fileName || '', forceMigrate });
    }

    function createDefaultMindMapData() {
        return MM.createDefaultMindMapData(state.fileName || '');
    }

    function getMindMapData(options = {}) {
        const allowCreate = options?.forceCreate === true ||
            (options?.createIfMissing !== false && !state.annotationsLoading);
        if (!state.annotations && allowCreate) state.annotations = {};
        let data = state.annotations ? state.annotations['mindmap'] : undefined;

        if (data && data === _lastNormalizedMindmapData &&
            Array.isArray(data.pages) && data.pages.length === _lastNormalizedPageCount &&
            data.activePageId === _lastNormalizedActivePageId &&
            _lastNormalizedActivePage && _lastNormalizedActivePage.id === data.activePageId &&
            Array.isArray(data.nodes) && data.nodes === _lastNormalizedActivePage.nodes &&
            data.nodes.length === _lastNormalizedNodeCount && data.nodes.length > 0 &&
            data.root === data.nodes[0]) {
            data.page = _lastNormalizedActivePage.page;
            if (!isFiniteNumeric(data.zoom)) {
                data.zoom = isFiniteNumeric(_lastNormalizedActivePage.zoom) ? Number(_lastNormalizedActivePage.zoom) : 1.0;
            } else {
                _lastNormalizedActivePage.zoom = Number(data.zoom);
            }
            return data;
        }

        const hasPages = data && Array.isArray(data.pages) && data.pages.length > 0;
        const hasNodes = data && (data.root || (Array.isArray(data.nodes) && data.nodes.length > 0));

        if (!data || (!hasPages && !hasNodes)) {
            const curFile = state.fileName || '';
            if (!_ephemeralMindmapData || _ephemeralMindmapFileName !== curFile) {
                _ephemeralMindmapData = createDefaultMindMapData();
                _ephemeralMindmapFileName = curFile;
            }
            if (!allowCreate) {
                return _ephemeralMindmapData;
            }
            data = _ephemeralMindmapData;
            _ephemeralMindmapData = null;
            state.annotations['mindmap'] = data;
            _lastNormalizedMindmapData = data;
            _lastNormalizedPageCount = data.pages.length;
            _lastNormalizedActivePageId = data.activePageId;
            _lastNormalizedActivePage = data.pages[0];
            _lastNormalizedNodeCount = data.nodes.length;
            return data;
        }
        _ephemeralMindmapData = null;

        if (!hasPages) {
            normalizeChainNodes(data, true);
            const firstPage = createDefaultMindMapPage(0, {
                id: data.activePageId || ('mm_page_' + Date.now()),
                page: (data.page && Number(data.page) > 0) ? parseInt(data.page, 10) : null,
                zoom: isFiniteNumeric(data.zoom) ? Number(data.zoom) : 1.0,
                root: data.root,
                nodes: data.nodes
            });
            data.version = 4;
            data.pages = [firstPage];
            data.activePageId = firstPage.id;
            data.page = firstPage.page;
            data.zoom = firstPage.zoom;
            _lastNormalizedMindmapData = data;
            _lastNormalizedPageCount = 1;
            _lastNormalizedActivePageId = firstPage.id;
            _lastNormalizedActivePage = firstPage;
            _lastNormalizedNodeCount = data.nodes.length;
            return data;
        }

        const seenPageIds = new Set();
        const validPages = [];
        data.pages.forEach((p, idx) => {
            if (!p || typeof p !== 'object') return;
            if (!p.id || seenPageIds.has(p.id)) {
                p.id = 'mm_page_' + Date.now() + '_' + idx + '_' + Math.random().toString(36).slice(2, 5);
            }
            seenPageIds.add(p.id);
            if (typeof p.title !== 'string' || !p.title.trim()) {
                p.title = `第 ${validPages.length + 1} 页`;
            }
            p.page = (p.page && Number(p.page) > 0) ? parseInt(p.page, 10) : null;
            p.zoom = isFiniteNumeric(p.zoom) ? Number(p.zoom) : 1.0;
            validPages.push(p);
        });

        if (validPages.length === 0) {
            const fallbackPage = createDefaultMindMapPage(0);
            data.pages = [fallbackPage];
            data.activePageId = fallbackPage.id;
            data.nodes = fallbackPage.nodes;
            data.root = fallbackPage.root;
            data.page = fallbackPage.page;
            data.zoom = fallbackPage.zoom;
            _lastNormalizedMindmapData = data;
            _lastNormalizedPageCount = 1;
            _lastNormalizedActivePageId = fallbackPage.id;
            _lastNormalizedActivePage = fallbackPage;
            _lastNormalizedNodeCount = data.nodes.length;
            return data;
        }
        if (validPages.length !== data.pages.length) {
            data.pages = validPages;
        }

        const activePage = data.pages.find(p => p.id === data.activePageId) || data.pages[0];
        data.activePageId = activePage.id;

        const needsLegacyMigration = !(Number(data.version) >= 4);

        // Always treat activePage.nodes as the authoritative source whenever pages[] exists,
        // preventing stale top-level data.nodes from overwriting merged/restored activePage nodes after JSON.parse.
        if (Array.isArray(activePage.nodes) && activePage.nodes.length > 0) {
            normalizeChainNodes(activePage, needsLegacyMigration);
            data.nodes = activePage.nodes;
            data.root = activePage.root;
        } else if (Array.isArray(data.nodes) && data.nodes.length > 0) {
            const belongsToOtherPage = data.pages.some(other => other !== activePage && other.nodes === data.nodes);
            if (!belongsToOtherPage) {
                normalizeChainNodes(data, needsLegacyMigration);
                activePage.nodes = data.nodes;
                activePage.root = data.root;
            } else {
                normalizeChainNodes(activePage, needsLegacyMigration);
                data.nodes = activePage.nodes;
                data.root = activePage.root;
            }
        } else {
            normalizeChainNodes(activePage, needsLegacyMigration);
            data.nodes = activePage.nodes;
            data.root = activePage.root;
        }

        data.pages.forEach(p => {
            if (p !== activePage) {
                normalizeChainNodes(p, needsLegacyMigration);
            }
        });
        if (needsLegacyMigration) data.version = 4;

        data.page = activePage.page;
        if (!isFiniteNumeric(data.zoom)) {
            data.zoom = isFiniteNumeric(activePage.zoom) ? Number(activePage.zoom) : 1.0;
        } else {
            activePage.zoom = Number(data.zoom);
        }
        _lastNormalizedMindmapData = data;
        _lastNormalizedPageCount = data.pages.length;
        _lastNormalizedActivePageId = activePage.id;
        _lastNormalizedActivePage = activePage;
        _lastNormalizedNodeCount = data.nodes.length;
        return data;
    }

    function peekMindMapData() {
        return getMindMapData({ createIfMissing: false });
    }

    function getMindMapPages(data = null) {
        const d = data || peekMindMapData();
        return Array.isArray(d.pages) ? d.pages : [];
    }

    function getActiveMindMapPage(data = null) {
        const d = data || peekMindMapData();
        const pages = getMindMapPages(d);
        return pages.find(p => p && p.id === d.activePageId) || pages[0] || null;
    }

    function getAllMainChains(data = null) {
        const d = data || peekMindMapData();
        if (Array.isArray(d.nodes) && d.nodes.length > 0) return d.nodes;
        return d.root ? [d.root] : [];
    }

    // options.render === false：只写数据、不整树重建
    function commitMindMapChange(mutatorFn, options = {}) {
        if (!state.annotationsLoading) {
            getMindMapData({ forceCreate: true });
        }
        const runMutator = () => {
            _lastNormalizedMindmapData = null;
            const data = getMindMapData({ forceCreate: true });
            mutatorFn(data);
            if (!Array.isArray(data.nodes) || data.nodes.length === 0) {
                if (data.root) data.nodes = [data.root];
            } else {
                data.root = data.nodes[0];
            }
            const activePage = getActiveMindMapPage(data);
            if (activePage) {
                activePage.nodes = data.nodes;
                activePage.root = data.root;
                data.page = activePage.page ?? null;
                data.zoom = activePage.zoom || currentZoom || 1.0;
            }
            state.annotations['mindmap'] = data;
            _lastNormalizedMindmapData = null;
            _mindmapDomDirty = true;
        };

        if (typeof performAction === 'function') {
            performAction(runMutator, ['mindmap']);
        } else {
            runMutator();
            if (typeof updateSaveStatus === 'function') updateSaveStatus(true);
            if (typeof saveAnnotationsToStorage === 'function') saveAnnotationsToStorage();
        }
        if (options.render !== false) renderTree();
    }

    // 树与多主链遍历查询委托至 mindmap-model.js
    function findNodeInTree(rootOrData, id) {
        if (!id) return null;
        if (rootOrData && Array.isArray(rootOrData.nodes)) {
            return MM.findNodeInTree(rootOrData, id, null);
        }
        return MM.findNodeInTree(rootOrData, id, getMindMapData());
    }

    function findParentAndList(rootOrData, id, parent = null) {
        if (!id) return null;
        const fallback = (rootOrData && Array.isArray(rootOrData.nodes)) ? rootOrData : getMindMapData();
        return MM.findParentAndList(rootOrData, id, parent, fallback);
    }

    function isVerticalSpineNode(data, nodeId) {
        if (!nodeId) return false;
        const d = (data && Array.isArray(data.nodes)) ? data : getMindMapData();
        return MM.isVerticalSpineNode(d, nodeId);
    }

    function countCollapsedDescendants(node, isSpine) {
        if (!node) return 0;
        if (isSpine) {
            // 纵向主干阶段节点：折叠仅隐藏右侧横向论证子节点 (node.children) 及其下属所有后代，
            // 下方并行主链推演与支线 (node.branches) 仍保持展示，不计入此折叠数量。
            if (!Array.isArray(node.children) || node.children.length === 0) return 0;
            return node.children.reduce((sum, ch) => sum + countNodesInSingle(ch), 0);
        }
        // 侧向子节点：折叠隐藏右侧所有下属后代（包含子节点、侧向推演分支与合流节点）
        return Math.max(0, countNodesInSingle(node) - 1);
    }

    function countNodes(rootOrData) {
        if (!rootOrData) return 0;
        if (Array.isArray(rootOrData.nodes) || rootOrData.root) {
            return MM.countNodes(rootOrData, null);
        }
        return MM.countNodes(rootOrData, getMindMapData());
    }

    function walkAllNodes(data, callback) {
        return MM.walkAllNodes(data || getMindMapData(), callback);
    }

    function getIncomingMergeSources(data, targetNodeId) {
        return MM.getIncomingMergeSources(data, targetNodeId, _lastRenderIndex);
    }

    function buildRenderIndex(data) {
        return MM.buildRenderIndex(data);
    }

    function getReparentCandidates(root, targetNodeId, includeSelfDescendants = false) {
        return MM.getReparentCandidates(getMindMapData(), targetNodeId, includeSelfDescendants);
    }

    // ==========================================
    // 2. 多主链增删、自由分支（Fork）与合并（Merge/Converge）
    // ==========================================

    // 新建一条并列主链
    function addMainChain(customTitle = null, insertAfterId = null) {
        const now = Date.now();
        const newChainId = 'mm_chain_' + now + '_' + Math.random().toString(36).slice(2, 5);
        const firstStepId = 'mm_' + now + '_s1_' + Math.random().toString(36).slice(2, 5);
        const hasCustomTitle = (typeof customTitle === 'string' && customTitle.trim().length > 0);

        commitMindMapChange((d) => {
            if (!Array.isArray(d.nodes)) d.nodes = d.root ? [d.root] : [];
            const nextIdx = d.nodes.length;
            const title = hasCustomTitle ? customTitle.trim() : `主链 ${toRoman(nextIdx)}：并行理论脉络`;
            const newChain = {
                id: newChainId,
                text: title,
                page: null,
                collapsed: false,
                mergeTo: [],
                children: [
                    {
                        id: firstStepId,
                        text: '§1 核心概念与起点',
                        tag: 'def',
                        page: null,
                        collapsed: false,
                        children: [],
                        branches: [],
                        mergeTo: []
                    }
                ]
            };
            if (insertAfterId) {
                const idx = d.nodes.findIndex(n => n && n.id === insertAfterId);
                if (idx !== -1) {
                    d.nodes.splice(idx + 1, 0, newChain);
                    d.root = d.nodes[0];
                    return;
                }
            }
            d.nodes.push(newChain);
            d.root = d.nodes[0];
        });

        selectedNodeId = newChainId;
        setTimeout(() => {
            const card = document.querySelector(`.mm-tree-branch[data-id="${newChainId}"] > .mm-card-wrapper > .mm-card`);
            if (card) {
                ensureNodeVisible(card);
                if (!hasCustomTitle) {
                    startEditingNode(newChainId);
                }
            }
        }, 50);
        return newChainId;
    }

    function addChildNode(parentId) {
        const data = getMindMapData();
        const pId = parentId || (data.root ? data.root.id : null);
        const newNodeId = 'mm_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);

        commitMindMapChange((d) => {
            const r = findParentAndList(d.root, pId);
            // 若当前节点处于侧向节点的横向并行分支轨道内，向右添加即沿该并行支线向右顺延推进
            if (r && r.containerType === 'fork-track' && r.parent && !isVerticalSpineNode(d, r.parent.id) && Array.isArray(r.list)) {
                r.list.splice(r.index + 1, 0, {
                    id: newNodeId,
                    text: '新建子节点',
                    page: null,
                    collapsed: false,
                    children: [],
                    branches: [],
                    mergeTo: []
                });
                return;
            }
            const parent = findNodeInTree(d.root, pId);
            if (!parent) return;
            if (!parent.children) parent.children = [];
            parent.children.push({
                id: newNodeId,
                text: '新建子节点',
                page: null, // 明确：默认不关联页码
                collapsed: false,
                children: [],
                branches: [],
                mergeTo: []
            });
            parent.collapsed = false;
        });

        selectedNodeId = newNodeId;
        setTimeout(() => {
            const card = document.querySelector(`.mm-tree-branch[data-id="${newNodeId}"] > .mm-card-wrapper > .mm-card`);
            if (card) {
                ensureNodeVisible(card);
                startEditingNode(newNodeId);
            }
        }, 50);
    }

    function addSiblingNode(nodeId) {
        const data = getMindMapData();
        const res = findParentAndList(data.root, nodeId);
        if (!res) {
            if (data.root) addChildNode(data.root.id);
            return;
        }

        // 若是某条主链的顶层根节点，向下推进即为在该主链添加主干节点
        if (res.containerType === 'chains') {
            addChildNode(nodeId);
            return;
        }

        const newNodeId = 'mm_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
        commitMindMapChange((d) => {
            const r = findParentAndList(d.root, nodeId);
            if (!r) return;
            // 若当前节点处于侧向节点的横向并行分支轨道内，向下添加即在下方并列新增一条并行支线
            if (r.containerType === 'fork-track' && r.parent && !isVerticalSpineNode(d, r.parent.id) && Array.isArray(r.branchesList)) {
                const nextTrackIdx = r.branchesList.length;
                const labelChar = String.fromCharCode(65 + (nextTrackIdx % 26));
                r.branchesList.splice(r.trackIndex + 1, 0, [
                    {
                        id: newNodeId,
                        text: `并行分支 ${labelChar}`,
                        tag: 'lemma',
                        page: null,
                        collapsed: false,
                        children: [],
                        branches: [],
                        mergeTo: []
                    }
                ]);
                return;
            }
            if (r.list) {
                r.list.splice(r.index + 1, 0, {
                    id: newNodeId,
                    text: '新建同级',
                    page: null, // 默认不关联页码
                    collapsed: false,
                    children: [],
                    branches: [],
                    mergeTo: []
                });
            }
        });

        selectedNodeId = newNodeId;
        setTimeout(() => {
            const card = document.querySelector(`.mm-tree-branch[data-id="${newNodeId}"] > .mm-card-wrapper > .mm-card`);
            if (card) {
                ensureNodeVisible(card);
                startEditingNode(newNodeId);
            }
        }, 50);
    }

    // 并行推演只用于纵向主链；横向子链通过普通子节点与自由合流展开。
    function forkNodeBranch(nodeId) {
        const data = getMindMapData();
        const targetId = nodeId || selectedNodeId || (data.root ? data.root.id : null);
        if (!targetId) return;

        const res = findParentAndList(data.root, targetId);
        if (!res || !res.node) return;
        if (!isVerticalSpineNode(data, targetId)) {
            return false;
        }

        const now = Date.now();
        let focusNodeId = null;

        commitMindMapChange((d) => {
            const node = findNodeInTree(d.root, targetId);
            if (!node) return;
            node.collapsed = false;

            if (!Array.isArray(node.branches) || node.branches.length === 0) {
                // 首次分叉：生成两条并行推演支线（支线 A 与 支线 B）
                const idA = 'mm_fork_' + now + '_a';
                const idB = 'mm_fork_' + now + '_b';
                node.branches = [
                    [{ id: idA, text: '并行分支 A', tag: 'lemma', page: null, collapsed: false, children: [], branches: [], mergeTo: [] }],
                    [{ id: idB, text: '并行分支 B', tag: 'lemma', page: null, collapsed: false, children: [], branches: [], mergeTo: [] }]
                ];
                if (node.forkConverge === undefined) node.forkConverge = true;
                focusNodeId = idA;
            } else {
                // 已有并行分叉：再追加一条并行分支轨道
                const idx = node.branches.length;
                const labelChar = String.fromCharCode(65 + (idx % 26));
                const idNext = 'mm_fork_' + now + '_' + idx;
                node.branches.push([
                    { id: idNext, text: `并行分支 ${labelChar}`, tag: 'lemma', page: null, collapsed: false, children: [], branches: [], mergeTo: [] }
                ]);
                focusNodeId = idNext;
            }
        });

        if (focusNodeId) {
            selectedNodeId = focusNodeId;
            setTimeout(() => {
                const card = document.querySelector(`.mm-tree-branch[data-id="${focusNodeId}"] > .mm-card-wrapper > .mm-card`);
                if (card) {
                    ensureNodeVisible(card);
                    startEditingNode(focusNodeId);
                }
            }, 50);
        }
    }

    // 自由合流与连接下游子节点：
    // 支持：将多个子节点（或选中的任意节点）合流连接到已有的下一个子节点，或者一键创建进一步的新子节点并完成汇合连线
    function convergeNodesToNext(sourceNodeIds, existingTargetId = null) {
        const data = getMindMapData();
        const rawIds = Array.isArray(sourceNodeIds) ? sourceNodeIds : [sourceNodeIds];
        const validIds = [...new Set(rawIds.filter(id => id && findNodeInTree(data.root, id)))];
        if (validIds.length === 0) {
            return;
        }

        // 情况 A：连入已有的目标节点（实线合流至下一个子节点）
        if (existingTargetId) {
            if (findNodeInTree(data.root, existingTargetId)) {
                const safeSrcIds = validIds.filter(srcId => srcId !== existingTargetId && !wouldCreateConvergeCycle(data, srcId, existingTargetId));
                if (safeSrcIds.length === 0) return;
                commitMindMapChange((d) => {
                    safeSrcIds.forEach(srcId => {
                        if (srcId === existingTargetId || wouldCreateConvergeCycle(d, srcId, existingTargetId)) return;
                        const src = findNodeInTree(d.root, srcId);
                        if (!src) return;
                        if (!Array.isArray(src.convergeTo)) src.convergeTo = [];
                        if (!src.convergeTo.includes(existingTargetId)) {
                            src.convergeTo.push(existingTargetId);
                        }
                        // 确保清理旧版 mergeTo 中可能残留的同一目标，避免虚实线重叠
                        if (Array.isArray(src.mergeTo)) {
                            src.mergeTo = src.mergeTo.filter(id => id !== existingTargetId);
                        }
                    });
                });
                selectNode(existingTargetId, true);
                return;
            }
        }

        // 情况 B：自动创建进一步的新子节点，并将选中的子节点全部实线合流汇入
        let createdNodeId = null;
        commitMindMapChange((d) => {
            const newId = 'mm_conv_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
            createdNodeId = newId;
            const newNode = {
                id: newId,
                text: '进一步子节点',
                tag: 'thm',
                page: null,
                collapsed: false,
                children: [],
                branches: [],
                convergeTo: [],
                mergeTo: []
            };

            const nodeInfos = validIds.map(id => findParentAndList(d.root, id)).filter(Boolean);
            if (nodeInfos.length === 0) return;

            // 如果处于同一父级下，按在同级列表中的顺序排序，确保由排在最前的节点承载进一步子分支
            nodeInfos.sort((a, b) => {
                if (a.parent && b.parent && a.parent.id === b.parent.id) {
                    return a.index - b.index;
                }
                return 0;
            });

            // 承载节点挂载新子节点，并自动展开父级保证可见
            const leadInfo = nodeInfos[0];
            const leadNode = leadInfo.node;
            if (!Array.isArray(leadNode.children)) leadNode.children = [];
            leadNode.children.push(newNode);
            leadNode.collapsed = false;
            if (leadInfo.parent) leadInfo.parent.collapsed = false;

            // 所有其余选中的源节点均通过 convergeTo 实线合流汇入该进一步子节点
            validIds.forEach(id => {
                if (id === leadNode.id) return;
                const otherNode = findNodeInTree(d.root, id);
                if (!otherNode) return;
                if (!Array.isArray(otherNode.convergeTo)) otherNode.convergeTo = [];
                if (!otherNode.convergeTo.includes(newId)) {
                    otherNode.convergeTo.push(newId);
                }
                // 清理可能误存的 mergeTo
                if (Array.isArray(otherNode.mergeTo)) {
                    otherNode.mergeTo = otherNode.mergeTo.filter(mId => mId !== newId);
                }
            });
        });

        if (createdNodeId) {
            selectNode(createdNodeId, true);
            setTimeout(() => {
                const card = document.querySelector(`.mm-tree-branch[data-id="${createdNodeId}"] > .mm-card-wrapper > .mm-card`);
                if (card) {
                    ensureNodeVisible(card);
                    startEditingNode(createdNodeId);
                }
            }, 60);
        }
    }

    // 自由实线合流连线（切换 sourceId -> targetId 的实线合流）
    function toggleConvergeLink(sourceId, targetId) {
        if (!sourceId || !targetId || sourceId === targetId) return false;
        const curData = peekMindMapData();
        const curSrc = findNodeInTree(curData.root, sourceId);
        const curTgt = findNodeInTree(curData.root, targetId);
        if (!curSrc || !curTgt) return false;
        const alreadyLinked = Array.isArray(curSrc.convergeTo) && curSrc.convergeTo.includes(targetId);
        if (!alreadyLinked && wouldCreateConvergeCycle(curData, sourceId, targetId)) {
            return false;
        }
        let actionType = 'noop';

        commitMindMapChange((d) => {
            const src = findNodeInTree(d.root, sourceId);
            const tgt = findNodeInTree(d.root, targetId);
            if (!src || !tgt) return;
            if (!Array.isArray(src.convergeTo)) src.convergeTo = [];

            const existingIdx = src.convergeTo.indexOf(targetId);
            if (existingIdx !== -1) {
                src.convergeTo.splice(existingIdx, 1);
                actionType = 'removed';
            } else if (!wouldCreateConvergeCycle(d, sourceId, targetId)) {
                src.convergeTo.push(targetId);
                actionType = 'added';
                // 清理旧版虚线连线避免重叠
                if (Array.isArray(src.mergeTo)) {
                    src.mergeTo = src.mergeTo.filter(id => id !== targetId);
                }
            }
        });

        return actionType === 'added';
    }

    // 自由合流（Converge）：将并行分支、多选子节点或推演阶段汇合至下游节点
    function convergeBranches(nodeId, options = {}) {
        if (!options?.forceFork && selectedNodeIds.size > 1) {
            convergeNodesToNext(Array.from(selectedNodeIds));
            return;
        }

        const data = getMindMapData();
        const targetId = nodeId || selectedNodeId;
        if (!targetId) {
            return;
        }

        const res = findParentAndList(data.root, targetId);
        if (!res) return;

        // 情形 1：当前节点自身带有并行分叉 (node.branches)，或当前节点位于某个并行分叉轨道内 (fork-track)
        let forkOwnerId = null;
        if (Array.isArray(res.node.branches) && res.node.branches.length > 0) {
            forkOwnerId = res.node.id;
        } else if (res.containerType === 'fork-track' && res.parent) {
            forkOwnerId = res.parent.id;
        }

        if (forkOwnerId) {
            let convergedNodeId = null;
            let isNewlyCreated = false;
            commitMindMapChange((d) => {
                const ownerRes = findParentAndList(d.root, forkOwnerId);
                if (!ownerRes || !ownerRes.node || !ownerRes.list) return;
                ownerRes.node.forkConverge = true;

                if (isVerticalSpineNode(d, forkOwnerId)) {
                    // 根节点的下游是本链首个阶段，不能把另一条独立主链当作结论。
                    const nextList = ownerRes.containerType === 'chains'
                        ? (ownerRes.node.children ||= []) : ownerRes.list;
                    const nextIndex = ownerRes.containerType === 'chains' ? 0 : ownerRes.index + 1;
                    const nextNode = nextList[nextIndex];
                    if (nextNode) {
                        convergedNodeId = nextNode.id;
                    } else {
                        convergedNodeId = 'mm_conv_' + Date.now() + '_' + Math.random().toString(36).slice(2, 5);
                        isNewlyCreated = true;
                        nextList.splice(nextIndex, 0, {
                            id: convergedNodeId,
                            text: '汇合结论 / 主定理',
                            tag: 'thm',
                            page: null,
                            collapsed: false,
                            children: [],
                            branches: [],
                            mergeTo: []
                        });
                    }
                }
            });

            if (convergedNodeId) {
                selectedNodeId = convergedNodeId;
                setTimeout(() => {
                    const card = document.querySelector(`.mm-tree-branch[data-id="${convergedNodeId}"] > .mm-card-wrapper > .mm-card`);
                    if (card) {
                        ensureNodeVisible(card);
                        if (isNewlyCreated) {
                            startEditingNode(convergedNodeId);
                        }
                    }
                }, 50);
            }
            return;
        }

        // 情形 2：常规节点或跨主链节点 —— 启动交互式自由合并连线模式，让用户直接点选目标节点汇入
        startInteractiveMergeMode(targetId);
    }

    // 批量切换多源到同一目标的自由虚线合并连线（合并为单次撤销记录与单次渲染）
    function toggleMergeLinks(sourceIds, targetId) {
        const list = [...new Set((Array.isArray(sourceIds) ? sourceIds : [sourceIds]).filter(id => id && id !== targetId))];
        if (!list.length || !targetId) return false;
        let anyAdded = false;

        commitMindMapChange((d) => {
            const tgt = findNodeInTree(d.root, targetId);
            if (!tgt) return;
            for (const sourceId of list) {
                const src = findNodeInTree(d.root, sourceId);
                if (!src) continue;
                if (!Array.isArray(src.mergeTo)) src.mergeTo = [];
                const existingIdx = src.mergeTo.indexOf(targetId);
                if (existingIdx !== -1) {
                    src.mergeTo.splice(existingIdx, 1);
                } else {
                    src.mergeTo.push(targetId);
                    anyAdded = true;
                }
            }
        });

        return anyAdded;
    }

    // 自由连线合并（切换 sourceId -> targetId 的汇合连线）
    function toggleMergeLink(sourceId, targetId) {
        if (!sourceId || !targetId || sourceId === targetId) return false;
        return toggleMergeLinks([sourceId], targetId);
    }

    // 双节点融合合并（将 sourceId 的文本内容、子分支、页码与连线并入 targetId）
    function fuseNodeInto(sourceId, targetId) {
        if (!sourceId || !targetId || sourceId === targetId) return;
        const data = getMindMapData();
        const srcCheck = findNodeInTree(data.root, sourceId);
        const tgtCheck = findNodeInTree(data.root, targetId);
        if (!srcCheck || !tgtCheck) return;
        if (isNodeInSubtree(srcCheck, targetId)) {
            return;
        }

        commitMindMapChange((d) => {
            const srcRes = findParentAndList(d.root, sourceId);
            const tgt = findNodeInTree(d.root, targetId);
            if (!srcRes || !srcRes.list || !tgt) return;

            if (srcRes.containerType === 'chains' && d.nodes.length <= 1) {
                return;
            }

            const [srcNode] = srcRes.list.splice(srcRes.index, 1);
            if (srcRes.containerType === 'fork-track' && srcRes.list.length === 0 && srcRes.branchesList) {
                srcRes.branchesList.splice(srcRes.trackIndex, 1);
            }

            // 合并文本
            const srcText = (srcNode.text || '').trim();
            const tgtText = (tgt.text || '').trim();
            if (srcText && srcText !== tgtText) {
                tgt.text = tgtText ? `${tgtText} ；${srcText}` : srcText;
            }
            if (!tgt.page && srcNode.page) tgt.page = srcNode.page;
            if (!tgt.tag && srcNode.tag) tgt.tag = srcNode.tag;

            // 迁移子节点与并行分叉
            if (Array.isArray(srcNode.children) && srcNode.children.length > 0) {
                if (!Array.isArray(tgt.children)) tgt.children = [];
                tgt.children.push(...srcNode.children);
            }
            if (Array.isArray(srcNode.branches) && srcNode.branches.length > 0) {
                if (!Array.isArray(tgt.branches)) tgt.branches = [];
                tgt.branches.push(...srcNode.branches);
                if (!isVerticalSpineNode(d, targetId)) migrateLegacyLateralNode(tgt);
            }
            if (Array.isArray(srcNode.convergeTo) && srcNode.convergeTo.length > 0) {
                if (!Array.isArray(tgt.convergeTo)) tgt.convergeTo = [];
                srcNode.convergeTo.forEach(cId => {
                    if (cId !== targetId && !tgt.convergeTo.includes(cId) && !wouldCreateConvergeCycle(d, targetId, cId)) {
                        tgt.convergeTo.push(cId);
                    }
                });
            }
            if (Array.isArray(srcNode.mergeTo) && srcNode.mergeTo.length > 0) {
                if (!Array.isArray(tgt.mergeTo)) tgt.mergeTo = [];
                srcNode.mergeTo.forEach(mId => {
                    if (mId !== targetId && !tgt.mergeTo.includes(mId)) tgt.mergeTo.push(mId);
                });
            }

            // 重定向所有指向 sourceId 的外部汇合连线与合流连线
            walkAllNodes(d, (n) => {
                if (Array.isArray(n.mergeTo)) {
                    n.mergeTo = n.mergeTo
                        .map(id => (id === sourceId ? targetId : id))
                        .filter((id, idx, arr) => id !== n.id && arr.indexOf(id) === idx);
                }
                if (Array.isArray(n.convergeTo)) {
                    n.convergeTo = n.convergeTo
                        .map(id => (id === sourceId ? targetId : id))
                        .filter((id, idx, arr) => id !== n.id && arr.indexOf(id) === idx);
                }
            });
        });

        selectNode(targetId, false);
    }

    function deleteNode(nodeId) {
        const data = getMindMapData();
        const res = findParentAndList(data.root, nodeId);
        if (!res) return;

        // 顶层主链根节点的删除处理
        if (res.containerType === 'chains') {
            if (data.nodes.length > 1) {
                commitMindMapChange((d) => {
                    d.nodes.splice(res.index, 1);
                    d.root = d.nodes[0];
                    // 清理残留的跨链 mergeTo 与 convergeTo 引用
                    const validIds = new Set();
                    walkAllNodes(d, n => validIds.add(n.id));
                    walkAllNodes(d, n => {
                        if (Array.isArray(n.mergeTo)) {
                            n.mergeTo = n.mergeTo.filter(id => validIds.has(id));
                        }
                        if (Array.isArray(n.convergeTo)) {
                            n.convergeTo = n.convergeTo.filter(id => validIds.has(id));
                        }
                    });
                });
                if (selectedNodeId === nodeId) selectedNodeId = null;
                selectedNodeIds.delete(nodeId);
            } else {
                if (confirm('是否清空思维导图并重置？')) {
                    commitMindMapChange((d) => {
                        d.root.text = state.fileName ? state.fileName.replace(/\.pdf$/i, '') : '思维导图';
                        d.root.page = null;
                        d.root.children = [];
                        d.root.branches = [];
                        d.root.convergeTo = [];
                        d.root.mergeTo = [];
                        d.nodes = [d.root];
                    });
                }
            }
            return;
        }

        commitMindMapChange((d) => {
            const r = findParentAndList(d.root, nodeId);
            if (r && r.list) {
                const delNode = r.node;
                const deletingIds = new Set();
                const collectSubIds = (n) => {
                    if (!n) return;
                    deletingIds.add(n.id);
                    (n.children || []).forEach(collectSubIds);
                    (n.branches || []).forEach(t => (t || []).forEach(collectSubIds));
                };
                collectSubIds(delNode);

                // 若被删节点的直接子节点被外部存活节点通过 convergeTo 共享引用，则将该共享结论过户给存活来源节点
                const directOwned = [...(delNode.children || [])];
                directOwned.forEach(ch => {
                    let survivingOwner = null;
                    walkAllNodes(d, n => {
                        if (!survivingOwner && !deletingIds.has(n.id) && Array.isArray(n.convergeTo) && n.convergeTo.includes(ch.id)) {
                            survivingOwner = n;
                        }
                    });
                    if (survivingOwner) {
                        survivingOwner.convergeTo = survivingOwner.convergeTo.filter(id => id !== ch.id);
                        if (!Array.isArray(survivingOwner.children)) survivingOwner.children = [];
                        if (!survivingOwner.children.some(c => c.id === ch.id)) {
                            survivingOwner.children.push(ch);
                        }
                    }
                });

                r.list.splice(r.index, 1);
                // 若并行分叉中的某条轨道已空，自动移除空轨道
                if (r.containerType === 'fork-track' && r.list.length === 0 && r.branchesList) {
                    r.branchesList.splice(r.trackIndex, 1);
                }
            }
            // 同步清理指向已删除节点的 mergeTo 与 convergeTo 引用
            const validIds = new Set();
            walkAllNodes(d, n => validIds.add(n.id));
            walkAllNodes(d, n => {
                if (Array.isArray(n.mergeTo)) {
                    n.mergeTo = n.mergeTo.filter(id => validIds.has(id));
                }
                if (Array.isArray(n.convergeTo)) {
                    n.convergeTo = n.convergeTo.filter(id => validIds.has(id));
                }
            });
        });

        if (selectedNodeId === nodeId) selectedNodeId = null;
        selectedNodeIds.delete(nodeId);
    }

    // 重新连接/更改归属（将节点挂载到新父节点下）
    function reparentNode(nodeId, newParentId) {
        if (!nodeId || !newParentId || nodeId === newParentId) return false;
        let moved = false;
        commitMindMapChange((d) => {
            const res = findParentAndList(d.root, nodeId);
            const newParent = findNodeInTree(d.root, newParentId);
            if (!res || !newParent || !res.list) return;
            if (res.containerType === 'chains' && d.nodes.length <= 1) return;
            if (isNodeInSubtree(res.node, newParentId) || wouldCreateConvergeCycle(d, newParentId, nodeId)) return;

            const [movingNode] = res.list.splice(res.index, 1);
            if (res.containerType === 'fork-track' && res.list.length === 0 && res.branchesList) {
                res.branchesList.splice(res.trackIndex, 1);
            }
            const newParentIsChainRoot = Array.isArray(d.nodes) && d.nodes.some(c => c && c.id === newParent.id);
            if (!newParentIsChainRoot) {
                migrateLegacyLateralNode(movingNode);
            }
            if (!newParent.children) newParent.children = [];
            newParent.children.push(movingNode);
            newParent.collapsed = false;
            moved = true;
        });
        if (moved) selectedNodeId = nodeId;
        return moved;
    }

    // 相对移动（用于拖拽调整主干/并行分支/侧枝的前后顺序）
    function moveNodeRelative(sourceId, targetId, pos = 'after') {
        if (!sourceId || !targetId || sourceId === targetId) return;
        commitMindMapChange((d) => {
            const sourceRes = findParentAndList(d.root, sourceId);
            const targetRes = findParentAndList(d.root, targetId);
            if (!sourceRes || !targetRes || !sourceRes.list || !targetRes.list) return;
            if (sourceRes.containerType === 'chains' && targetRes.containerType !== 'chains') return;
            if (isNodeInSubtree(sourceRes.node, targetId)) return;

            const [movingNode] = sourceRes.list.splice(sourceRes.index, 1);
            if (sourceRes.containerType === 'fork-track' && sourceRes.list.length === 0 && sourceRes.branchesList) {
                sourceRes.branchesList.splice(sourceRes.trackIndex, 1);
            }
            const targetIndex = targetRes.list.indexOf(targetRes.node);
            if (targetIndex === -1) {
                targetRes.list.push(movingNode);
            } else {
                const insertIdx = (pos === 'before') ? targetIndex : targetIndex + 1;
                targetRes.list.splice(insertIdx, 0, movingNode);
            }
        });
        selectedNodeId = sourceId;
    }

    // 检查同级节点是否可上移/下移（或并行轨道左移/右移）
    function canMoveNodeStep(data, nodeId, delta) {
        if (!nodeId || !delta) return false;
        const res = findParentAndList(data, nodeId);
        if (!res || !res.list) return false;
        const nextIdx = res.index + delta;
        if (nextIdx >= 0 && nextIdx < res.list.length) return true;
        if (res.containerType === 'fork-track' && res.branchesList && res.branchesList.length > 1) {
            const nextTrack = res.trackIndex + delta;
            return nextTrack >= 0 && nextTrack < res.branchesList.length;
        }
        return false;
    }

    // 同级节点顺序一键上移/下移（delta = -1 上移/前移，delta = 1 下移/后移）
    function moveNodeStep(nodeId, delta) {
        const data = getMindMapData();
        if (!canMoveNodeStep(data, nodeId, delta)) return false;
        commitMindMapChange((d) => {
            const res = findParentAndList(d.root, nodeId);
            if (!res || !res.list) return;
            const nextIdx = res.index + delta;
            if (nextIdx >= 0 && nextIdx < res.list.length) {
                const [item] = res.list.splice(res.index, 1);
                res.list.splice(nextIdx, 0, item);
            } else if (res.containerType === 'fork-track' && res.branchesList && res.branchesList.length > 1) {
                const nextTrack = res.trackIndex + delta;
                if (nextTrack >= 0 && nextTrack < res.branchesList.length) {
                    const [track] = res.branchesList.splice(res.trackIndex, 1);
                    res.branchesList.splice(nextTrack, 0, track);
                }
            }
        });
        selectNode(nodeId, false);
        return true;
    }

    // 检查节点是否可升级（提升到父节点的同级列表，置于父节点之后）
    function canPromoteNode(data, nodeId) {
        if (!nodeId) return false;
        const res = findParentAndList(data, nodeId);
        if (!res || !res.parent || res.containerType === 'chains') return false;
        const parentRes = findParentAndList(data, res.parent.id);
        return Boolean(parentRes && parentRes.list && parentRes.containerType !== 'chains');
    }

    // 节点升级（Alt+Left）：提升一层级，成为原父节点的后续同级节点
    function promoteNode(nodeId) {
        const data = getMindMapData();
        if (!canPromoteNode(data, nodeId)) return false;
        commitMindMapChange((d) => {
            const res = findParentAndList(d.root, nodeId);
            if (!res || !res.parent || !res.list) return;
            const parentRes = findParentAndList(d.root, res.parent.id);
            if (!parentRes || !parentRes.list || parentRes.containerType === 'chains') return;
            const [movingNode] = res.list.splice(res.index, 1);
            if (res.containerType === 'fork-track' && res.list.length === 0 && res.branchesList) {
                res.branchesList.splice(res.trackIndex, 1);
            }
            const pIdx = parentRes.list.indexOf(res.parent);
            parentRes.list.splice(pIdx >= 0 ? pIdx + 1 : parentRes.list.length, 0, movingNode);
        });
        selectNode(nodeId, false);
        return true;
    }

    // 检查节点是否可降级（移入紧邻的上一个同级节点的 children 中）
    function canDemoteNode(data, nodeId) {
        if (!nodeId) return false;
        const res = findParentAndList(data, nodeId);
        return Boolean(res && res.list && res.index > 0 && res.containerType !== 'chains');
    }

    // 节点降级（Alt+Right）：挂载到上一个同级节点之下成为其子节点
    function demoteNode(nodeId) {
        const data = getMindMapData();
        if (!canDemoteNode(data, nodeId)) return false;
        let moved = false;
        commitMindMapChange((d) => {
            const res = findParentAndList(d.root, nodeId);
            if (!res || !res.list || res.index <= 0 || res.containerType === 'chains') return;
            const prevSibling = res.list[res.index - 1];
            if (!prevSibling) return;
            if (isNodeInSubtree(res.node, prevSibling.id) || wouldCreateConvergeCycle(d, prevSibling.id, nodeId)) return;
            const [movingNode] = res.list.splice(res.index, 1);
            migrateLegacyLateralNode(movingNode);
            if (!Array.isArray(prevSibling.children)) prevSibling.children = [];
            prevSibling.children.push(movingNode);
            prevSibling.collapsed = false;
            moved = true;
        });
        if (moved) selectNode(nodeId, false);
        return moved;
    }

    function updateCardTagBadgeInPlace(nodeId, nextTag) {
        const els = getEls();
        if (!els.treeRoot) return false;
        const card = els.treeRoot.querySelector(`.mm-card[data-id="${nodeId}"]`);
        const head = card?.querySelector(':scope > .mm-card-head');
        const leftInfo = head?.querySelector(':scope > .mm-card-left');
        if (!card || !head || !leftInfo) return false;

        let tagBadge = leftInfo.querySelector(':scope > .mm-math-tag');
        if (nextTag && MATH_TAGS[nextTag]) {
            const tagDef = MATH_TAGS[nextTag];
            if (!tagBadge) {
                tagBadge = document.createElement('button');
                tagBadge.type = 'button';
                tagBadge.onclick = (e) => {
                    e.stopPropagation();
                    selectNode(nodeId, false);
                    openDockTray('tag');
                };
                const pageGroup = leftInfo.querySelector(':scope > .mm-page-badge-group');
                if (pageGroup) leftInfo.insertBefore(tagBadge, pageGroup);
                else leftInfo.appendChild(tagBadge);
            }
            tagBadge.className = `mm-math-tag mm-tag-${nextTag}`;
            tagBadge.title = `理论定位: ${tagDef.label}（点击更改）`;
            tagBadge.innerHTML = `<i class="ph ${tagDef.icon}"></i><span>${tagDef.label}</span>`;
        } else if (tagBadge) {
            tagBadge.remove();
        }
        head.classList.toggle('is-empty-head', leftInfo.children.length === 0);
        return true;
    }

    function updateCardPageBadgeInPlace(nodeId, nextPage) {
        const els = getEls();
        if (!els.treeRoot) return false;
        const card = els.treeRoot.querySelector(`.mm-card[data-id="${nodeId}"]`);
        const head = card?.querySelector(':scope > .mm-card-head');
        const leftInfo = head?.querySelector(':scope > .mm-card-left');
        if (!card || !head || !leftInfo) return false;

        let group = leftInfo.querySelector(':scope > .mm-page-badge-group');
        if (nextPage != null && nextPage > 0) {
            const curReadingPage = (state.currentPhysicalPage && state.currentPhysicalPage > 0) ? state.currentPhysicalPage : 1;
            const isCurrent = (nextPage === curReadingPage);
            if (!group) {
                group = document.createElement('div');
                const pageBadge = document.createElement('button');
                pageBadge.type = 'button';
                pageBadge.className = 'mm-page-badge';
                pageBadge.oncontextmenu = (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    selectNode(nodeId, false);
                    openDockTray('page');
                };
                group.appendChild(pageBadge);
                leftInfo.appendChild(group);
            }
            group.className = 'mm-page-badge-group' + (isCurrent ? ' is-active-page' : '');
            const pageBadge = group.querySelector(':scope > .mm-page-badge');
            if (pageBadge) {
                pageBadge.title = `点击直达 PDF 第 ${nextPage} 页（右键在底部操作台修改）`;
                pageBadge.innerHTML = `<i class="ph ph-bookmark-simple"></i><span>P.${nextPage}${isCurrent ? ' · 当前' : ''}</span>`;
                pageBadge.onclick = (e) => {
                    e.stopPropagation();
                    locatePdfPage(nextPage);
                };
            }
        } else if (group) {
            group.remove();
        }
        head.classList.toggle('is-empty-head', leftInfo.children.length === 0);
        return true;
    }

    function setNodeTag(nodeId, tagKey) {
        const normalizedTag = (tagKey && MATH_TAGS[tagKey]) ? tagKey : null;
        const canPatchInPlace = isMindmapOpen && !_mindmapDomDirty;
        commitMindMapChange((data) => {
            const node = findNodeInTree(data.root, nodeId);
            if (node) {
                node.tag = normalizedTag;
            }
        }, { render: false });
        if (canPatchInPlace && updateCardTagBadgeInPlace(nodeId, normalizedTag)) {
            _mindmapDomDirty = false;
            _lastRenderedMindmapRef = state.annotations['mindmap'];
            svgEngine.invalidateLayoutCache();
            renderCommandDock();
            scheduleSvgConnectionsUpdate();
        } else if (isMindmapOpen) {
            renderTree();
        }
    }

    function toggleNodeCollapse(nodeId) {
        const els = getEls();
        const existingBranch = isMindmapOpen && els.treeRoot
            ? els.treeRoot.querySelector(`.mm-tree-branch[data-id="${nodeId}"]`)
            : null;
        let mutatedNode = null;
        let toggledChainRoot = false;
        let hasConvergenceAround = false;

        commitMindMapChange((data) => {
            const chains = getAllMainChains(data);
            const isChainRoot = chains.some(c => c.id === nodeId);
            if (isChainRoot) {
                toggledChainRoot = true;
                const chainRoot = chains.find(c => c.id === nodeId);
                if (!chainRoot) return;
                chainRoot.collapsed = false;
                let anyCollapsed = false;
                const checkSub = (n) => {
                    if (n.collapsed) anyCollapsed = true;
                    if (Array.isArray(n.children)) n.children.forEach(checkSub);
                    if (Array.isArray(n.branches)) n.branches.forEach(t => t.forEach(checkSub));
                };
                (chainRoot.children || []).forEach(checkSub);
                const targetCollapse = !anyCollapsed;
                const applySub = (n) => {
                    const hasSub = (n.children && n.children.length > 0) || (n.branches && n.branches.length > 0);
                    if (hasSub) {
                        n.collapsed = targetCollapse;
                        if (n.children) n.children.forEach(applySub);
                        if (n.branches) n.branches.forEach(t => t.forEach(applySub));
                    }
                };
                (chainRoot.children || []).forEach(applySub);
                return;
            }

            const node = findNodeInTree(data.root, nodeId);
            if (node) {
                node.collapsed = !node.collapsed;
                mutatedNode = node;
                // 若子树内存在 convergeTo 或外部有 convergeTo 指向子树内节点，则需重新计算合流分层布局
                const subIds = new Set();
                const scanSub = (n) => {
                    if (!n) return;
                    subIds.add(n.id);
                    if (Array.isArray(n.convergeTo) && n.convergeTo.length > 0) hasConvergenceAround = true;
                    if (Array.isArray(n.children)) n.children.forEach(scanSub);
                };
                (node.children || []).forEach(scanSub);
                if (!hasConvergenceAround && subIds.size > 0) {
                    walkAllNodes(data, (other) => {
                        if (!hasConvergenceAround && Array.isArray(other.convergeTo) && other.convergeTo.some(tid => subIds.has(tid))) {
                            hasConvergenceAround = true;
                        }
                    });
                }
            }
        }, { render: false });

        // 常规单节点折叠/展开且不涉入合流分层布局时，仅局部更新该节点子树 DOM 与 SVG 连线，避免整树重建
        const inConvLayout = !!(existingBranch && (existingBranch.closest('.mm-convergence-layout') || existingBranch.querySelector('.mm-convergence-layout')));
        if (!toggledChainRoot && mutatedNode && existingBranch && !inConvLayout && !hasConvergenceAround) {
            const level = Number(existingBranch.dataset.level) || 1;
            const isSpine = level === 1;
            const rootBranch = existingBranch.closest('.mm-root-branch');
            const chainIdx = rootBranch ? Number(rootBranch.dataset.chainTheme || 0) : 0;
            const data = peekMindMapData();
            const hasChildren = Array.isArray(mutatedNode.children) && mutatedNode.children.length > 0;
            existingBranch.classList.toggle('has-children', hasChildren && !mutatedNode.collapsed);
            const oldChildrenRow = existingBranch.querySelector(':scope > .mm-children-row');
            if (mutatedNode.collapsed) {
                if (oldChildrenRow) oldChildrenRow.remove();
            } else if (hasChildren && !oldChildrenRow) {
                const childrenRow = document.createElement('div');
                childrenRow.className = 'mm-children-row mm-lateral-column';
                mutatedNode.children.forEach(child => {
                    childrenRow.appendChild(createBranchDOM(child, mutatedNode, level + 1, null, { chainIdx, data, renderIndex: _lastRenderIndex }));
                });
                const forkRowEl = existingBranch.querySelector(':scope > .mm-fork-branches-row');
                if (forkRowEl) existingBranch.insertBefore(childrenRow, forkRowEl);
                else existingBranch.appendChild(childrenRow);
            }
            const toggleBtn = existingBranch.querySelector(':scope > .mm-card-wrapper > .mm-branch-toggle');
            if (toggleBtn) {
                toggleBtn.classList.toggle('is-collapsed', !!mutatedNode.collapsed);
                toggleBtn.setAttribute('aria-expanded', String(!mutatedNode.collapsed));
                const childCount = mutatedNode.collapsed ? Math.max(1, countCollapsedDescendants(mutatedNode, isSpine)) : 0;
                toggleBtn.title = mutatedNode.collapsed ? `已折叠 ${childCount} 个下属节点，点击展开` : '折叠右侧分支';
                toggleBtn.innerHTML = mutatedNode.collapsed
                    ? `<i class="ph ph-caret-right text-xs"></i><span>${childCount}</span>`
                    : `<i class="ph ph-caret-left text-xs"></i>`;
            }
            _mindmapDomDirty = false;
            _lastRenderedMindmapRef = state.annotations['mindmap'];
            _lastRenderIndex = buildRenderIndex(data);
            svgEngine.invalidateLayoutCache();
            renderCommandDock();
            scheduleSvgConnectionsUpdate();
        } else if (isMindmapOpen) {
            renderTree();
        }
    }

    function toggleAllNodes(expand = null) {
        commitMindMapChange((data) => {
            const chains = getAllMainChains(data);
            if (chains.length === 0) return;

            let targetExpand = expand;
            if (targetExpand === null) {
                let anyCollapsed = false;
                walkAllNodes(data, (n, depth) => {
                    if (depth > 0 && n.collapsed) anyCollapsed = true;
                });
                targetExpand = anyCollapsed;
            }

            walkAllNodes(data, (n, depth) => {
                if (depth === 0) {
                    n.collapsed = false;
                } else {
                    const hasSub = (n.children && n.children.length > 0) || (n.branches && n.branches.length > 0);
                    n.collapsed = targetExpand ? false : (hasSub ? true : false);
                }
            });
        });
    }

    function setNodePage(nodeId, newPage) {
        const normalizedPage = (newPage && newPage > 0) ? parseInt(newPage, 10) : null;
        const canPatchInPlace = isMindmapOpen && !_mindmapDomDirty;
        commitMindMapChange((data) => {
            const node = findNodeInTree(data.root, nodeId);
            if (node) {
                node.page = normalizedPage;
            }
        }, { render: false });
        _lastHighlightedPdfPage = -1;
        if (canPatchInPlace && updateCardPageBadgeInPlace(nodeId, normalizedPage)) {
            _mindmapDomDirty = false;
            _lastRenderedMindmapRef = state.annotations['mindmap'];
            svgEngine.invalidateLayoutCache();
            renderCommandDock();
            scheduleSvgConnectionsUpdate();
        } else if (isMindmapOpen) {
            renderTree();
        }
    }

    // 为指定思维导图页设置或清除绑定的 PDF 页码（与节点页码绑定行为完全一致）
    function setMindMapPagePdfPage(pageId, newPage) {
        commitMindMapChange((data) => {
            const pages = getMindMapPages(data);
            const targetId = pageId || data.activePageId;
            const targetPage = pages.find(p => p && p.id === targetId) || getActiveMindMapPage(data);
            if (targetPage) {
                targetPage.page = (newPage && Number(newPage) > 0) ? parseInt(newPage, 10) : null;
                if (targetPage.id === data.activePageId) {
                    data.page = targetPage.page;
                }
            }
        });
    }

    // 新增一页思维导图并切换到新页
    function addMindMapPage(options = {}) {
        const opts = (typeof options === 'string') ? { title: options } : (options || {});
        if (editingNodeId) {
            const activeEditor = document.querySelector('.mm-inline-editor');
            if (activeEditor) activeEditor.blur();
        }
        stopInteractiveMergeMode();
        stopInteractiveReparentMode();
        closeAllPopovers();

        const curData = getMindMapData();
        const prevPage = getActiveMindMapPage(curData);
        if (prevPage) {
            pageViewportCache.set(prevPage.id, { panX, panY, zoom: currentZoom });
        }

        let createdPage = null;
        commitMindMapChange((data) => {
            const pages = getMindMapPages(data);
            const nextIndex = pages.length;
            const pdfPage = (opts.page && Number(opts.page) > 0)
                ? parseInt(opts.page, 10)
                : ((opts.pdfPage && Number(opts.pdfPage) > 0) ? parseInt(opts.pdfPage, 10) : null);
            createdPage = createDefaultMindMapPage(nextIndex, {
                title: opts.title,
                page: pdfPage,
                rootText: opts.rootText
            });
            if (opts.insertAfterId) {
                const idx = pages.findIndex(p => p && p.id === opts.insertAfterId);
                if (idx !== -1) {
                    pages.splice(idx + 1, 0, createdPage);
                } else {
                    pages.push(createdPage);
                }
            } else {
                pages.push(createdPage);
            }
            data.activePageId = createdPage.id;
            data.nodes = createdPage.nodes;
            data.root = createdPage.root;
            data.page = createdPage.page;
            currentZoom = 1.0;
            data.zoom = 1.0;
        }, { render: false });

        if (!createdPage) return null;
        selectedNodeId = createdPage.root ? createdPage.root.id : null;
        selectedNodeIds = new Set(selectedNodeId ? [selectedNodeId] : []);
        renderTree({ skipSvg: true });
        centerView(false, false, { skipSvg: true });
        updateSvgConnections();
        pageViewportCache.set(createdPage.id, { panX, panY, zoom: currentZoom });
        if (selectedNodeId) selectNode(selectedNodeId, false);
        return createdPage.id;
    }

    // 切换到指定的思维导图页
    function switchMindMapPage(pageId, options = {}) {
        if (!pageId) return false;
        if (editingNodeId) {
            const activeEditor = document.querySelector('.mm-inline-editor');
            if (activeEditor) activeEditor.blur();
        }
        stopInteractiveMergeMode();
        stopInteractiveReparentMode();
        closeAllPopovers();

        const data = getMindMapData();
        const pages = getMindMapPages(data);
        const targetPage = pages.find(p => p && p.id === pageId);
        if (!targetPage) return false;

        const prevPage = getActiveMindMapPage(data);
        if (prevPage && prevPage.id !== targetPage.id) {
            pageViewportCache.set(prevPage.id, { panX, panY, zoom: currentZoom });
        }

        data.activePageId = targetPage.id;
        normalizeChainNodes(targetPage);
        data.nodes = targetPage.nodes;
        data.root = targetPage.root;
        data.page = targetPage.page ?? null;
        const cachedVp = pageViewportCache.get(targetPage.id);
        const rawTargetZoom = cachedVp ? cachedVp.zoom : targetPage.zoom;
        currentZoom = isFiniteNumeric(rawTargetZoom)
            ? Math.min(2.5, Math.max(0.35, Number(rawTargetZoom)))
            : 1.0;
        data.zoom = currentZoom;
        _lastNormalizedMindmapData = null;

        selectedNodeId = null;
        selectedNodeIds.clear();

        const savedPanX = cachedVp ? cachedVp.panX : targetPage.panX;
        const savedPanY = cachedVp ? cachedVp.panY : targetPage.panY;
        const hasSavedPan = isFiniteNumeric(savedPanX) && isFiniteNumeric(savedPanY);
        if (hasSavedPan) {
            panX = Number(savedPanX);
            panY = Number(savedPanY);
            renderTree();
        } else {
            renderTree({ skipSvg: true });
            centerView(false, false, { skipSvg: true });
            updateSvgConnections();
            pageViewportCache.set(targetPage.id, { panX, panY, zoom: currentZoom });
        }

        if (typeof saveAnnotationsToStorage === 'function') {
            saveAnnotationsToStorage();
        }
        if (options.locatePdf && targetPage.page) {
            locatePdfPage(targetPage.page);
        }
        return true;
    }

    // 重命名思维导图页
    function renameMindMapPage(pageId, newTitle) {
        const trimmed = (typeof newTitle === 'string') ? newTitle.trim() : '';
        if (!trimmed) return false;
        const data = getMindMapData();
        const targetId = pageId || data.activePageId;
        const targetPage = getMindMapPages(data).find(p => p && p.id === targetId);
        if (!targetPage) return false;
        if (targetPage.title === trimmed) return true;

        commitMindMapChange((d) => {
            const p = getMindMapPages(d).find(item => item && item.id === targetId);
            if (p) p.title = trimmed;
        });
        return true;
    }

    // 删除或重置思维导图页
    function deleteMindMapPage(pageId, options = {}) {
        if (editingNodeId) {
            const activeEditor = document.querySelector('.mm-inline-editor');
            if (activeEditor) activeEditor.blur();
        }
        stopInteractiveMergeMode();
        stopInteractiveReparentMode();
        closeAllPopovers();

        const data = getMindMapData();
        const pages = getMindMapPages(data);
        const targetId = pageId || data.activePageId;
        const idx = pages.findIndex(p => p && p.id === targetId);
        if (idx === -1) return false;

        if (pages.length <= 1) {
            if (options.confirm !== false && typeof confirm === 'function') {
                if (!confirm('当前仅剩一页思维导图，是否清空重置本页内容？')) return false;
            }
            commitMindMapChange((d) => {
                const onlyPage = getMindMapPages(d)[0];
                const freshRoot = createDefaultRootNode();
                if (onlyPage) {
                    onlyPage.title = '第 1 页';
                    onlyPage.page = null;
                    onlyPage.root = freshRoot;
                    onlyPage.nodes = [freshRoot];
                    d.activePageId = onlyPage.id;
                }
                d.nodes = [freshRoot];
                d.root = freshRoot;
                d.page = null;
            });
            selectedNodeId = null;
            selectedNodeIds.clear();
            return true;
        }

        commitMindMapChange((d) => {
            const list = getMindMapPages(d);
            const delIdx = list.findIndex(p => p && p.id === targetId);
            if (delIdx === -1 || list.length <= 1) return;
            list.splice(delIdx, 1);
            if (d.activePageId === targetId) {
                const nextActive = list[Math.min(delIdx, list.length - 1)] || list[0];
                if (nextActive) {
                    d.activePageId = nextActive.id;
                    normalizeChainNodes(nextActive);
                    d.nodes = nextActive.nodes;
                    d.root = nextActive.root;
                    d.page = nextActive.page ?? null;
                    const nextVp = pageViewportCache.get(nextActive.id);
                    const rawNextZoom = nextVp ? nextVp.zoom : nextActive.zoom;
                    currentZoom = isFiniteNumeric(rawNextZoom) ? Math.min(2.5, Math.max(0.35, Number(rawNextZoom))) : 1.0;
                    d.zoom = currentZoom;
                    const nextPanX = nextVp ? nextVp.panX : nextActive.panX;
                    const nextPanY = nextVp ? nextVp.panY : nextActive.panY;
                    if (isFiniteNumeric(nextPanX) && isFiniteNumeric(nextPanY)) {
                        panX = Number(nextPanX);
                        panY = Number(nextPanY);
                    }
                }
            }
        });
        selectedNodeId = null;
        selectedNodeIds.clear();
        return true;
    }

    // 页签行内重命名输入框
    function startInlineRenamePageTab(pageId, tabEl = null) {
        const data = peekMindMapData();
        const pageObj = getMindMapPages(data).find(p => p && p.id === pageId);
        if (!pageObj) return;
        const targetTab = tabEl || document.querySelector(`.mm-page-tab[data-page-id="${pageId}"]`);
        const titleEl = targetTab ? targetTab.querySelector('.mm-page-tab-title') : null;
        if (!titleEl) return;

        const existingInput = targetTab.querySelector('.mm-page-tab-rename-input');
        if (existingInput) {
            existingInput.focus();
            existingInput.select();
            return;
        }

        const renameLoadToken = state.loadToken;
        const originalTitle = pageObj.title || '第 1 页';
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'mm-page-tab-rename-input';
        input.value = originalTitle;
        input.setAttribute('aria-label', '重命名思维导图页');

        titleEl.replaceWith(input);
        input.focus();
        input.select();

        let done = false;
        const finishRename = (save) => {
            if (done) return;
            done = true;
            if (activeTabRenameSession?.finishRename === finishRename) {
                activeTabRenameSession = null;
            }
            if (state.loadToken !== renameLoadToken) return;
            const nextTitle = input.value.trim();
            if (save && nextTitle && nextTitle !== originalTitle) {
                renameMindMapPage(pageId, nextTitle);
            } else if (input.isConnected) {
                renderPagesBar(peekMindMapData());
            }
        };
        activeTabRenameSession = { pageId, loadToken: renameLoadToken, finishRename };

        input.addEventListener('click', e => e.stopPropagation());
        input.addEventListener('dblclick', e => e.stopPropagation());
        input.addEventListener('mousedown', e => e.stopPropagation());
        input.addEventListener('keydown', (e) => {
            e.stopPropagation();
            if (e.isComposing || e.keyCode === 229) return;
            if (e.key === 'Enter') {
                e.preventDefault();
                finishRename(true);
            } else if (e.key === 'Escape') {
                e.preventDefault();
                finishRename(false);
            }
        });
        input.addEventListener('blur', () => finishRename(true));
    }

    // ==========================================
    // 3. 定位 PDF、交互式合并连线与功能弹窗
    // ==========================================

    function locatePdfPage(pageNum) {
        if (!pageNum || pageNum < 1) return;
        const total = (state.pageDimensions && state.pageDimensions.length) || (state.pdfDoc ? state.pdfDoc.numPages : 9999);
        const target = Math.min(pageNum, total);

        if (typeof recordJumpPosition === 'function') {
            recordJumpPosition();
        }

        if (typeof scrollPdfPageIntoView === 'function') {
            scrollPdfPageIntoView(target, 'start');
        } else if (typeof pdfPageTop === 'function' && els.container) {
            els.container.scrollTo({ top: pdfPageTop(target), behavior: 'smooth' });
        }

        // 高亮目标页面以获得即时视觉反馈
        const wrapper = document.getElementById(`page-wrapper-${target}`);
        if (wrapper) {
            wrapper.classList.remove('page-locate-highlight');
            void wrapper.offsetWidth;
            wrapper.classList.add('page-locate-highlight');
            setTimeout(() => wrapper.classList.remove('page-locate-highlight'), 1300);
        }
    }

    // ==========================================
    // 3.1 底部统一上下文操作台 (#mm-command-dock) 与单层内联抽屉 (#mm-dock-tray)
    // ==========================================

    function closeDockTray(options = {}) {
        const hadTray = Boolean(activeDockTray);
        const hadMerge = Boolean(mergingSourceNodeId || (mergingSourceNodeIds && mergingSourceNodeIds.length > 0));
        const hadReparent = Boolean(reparentingSourceNodeId);
        if (!hadTray && !hadMerge && !hadReparent) return;

        activeDockTray = null;
        activeSheetTargetId = null;
        if (!options.keepInteractive) {
            if (hadMerge) stopInteractiveMergeMode({ silentDock: true, keepTray: true });
            if (hadReparent) stopInteractiveReparentMode({ silentDock: true, keepTray: true });
        }
        if (!options.silentDock && isMindmapOpen) {
            renderCommandDock();
        }
    }

    function closeAllPopovers() {
        closeDockTray();
    }

    function openDockTray(trayName, targetId = null, options = {}) {
        if (!trayName) {
            closeDockTray();
            return;
        }
        if (trayName !== 'connect' && (mergingSourceNodeId || (mergingSourceNodeIds && mergingSourceNodeIds.length > 0))) {
            stopInteractiveMergeMode({ silentDock: true, keepTray: true });
        }
        if (trayName !== 'move' && reparentingSourceNodeId) {
            stopInteractiveReparentMode({ silentDock: true, keepTray: true });
        }
        if (trayName === 'sheet') {
            activeSheetTargetId = targetId || getActiveMindMapPage()?.id || null;
        } else {
            activeSheetTargetId = null;
            if (targetId && !selectedNodeIds.has(targetId)) {
                selectNode(targetId, false);
            }
        }
        if (trayName === 'connect') {
            if (options.mode) {
                dockConnectMode = options.mode;
            } else if (activeDockTray !== 'connect' && !mergingSourceNodeId) {
                dockConnectMode = selectedNodeIds.size > 1 ? 'converge' : 'link';
            }
        }
        activeDockTray = trayName;
        renderCommandDock({ focusTrayInput: options.focusInput !== false });
    }

    function toggleDockTray(trayName, targetId = null, options = {}) {
        if (activeDockTray === trayName && (!targetId || activeSheetTargetId === targetId)) {
            closeDockTray();
        } else {
            openDockTray(trayName, targetId, options);
        }
    }

    // 启动交互式自由合并连线模式（与连接面板单层融合，零额外顶部横幅）
    function startInteractiveMergeMode(sourceIds) {
        stopInteractiveReparentMode({ silentDock: true, keepTray: true });
        const data = getMindMapData();
        const raw = Array.isArray(sourceIds) ? sourceIds : [sourceIds];
        const validIds = raw.filter(id => id && findNodeInTree(data.root, id));
        if (validIds.length === 0) {
            if (selectedNodeIds.size > 0) {
                validIds.push(...Array.from(selectedNodeIds).filter(id => findNodeInTree(data.root, id)));
            } else if (selectedNodeId && findNodeInTree(data.root, selectedNodeId)) {
                validIds.push(selectedNodeId);
            }
        }
        if (validIds.length === 0) return;

        mergingSourceNodeIds = validIds;
        mergingSourceNodeId = validIds[0];
        mergingTargetNodeId = null;
        mergeMouseX = 0;
        mergeMouseY = 0;
        const els = getEls();
        if (els.viewport) {
            els.viewport.classList.add('is-merging-mode');
        }

        document.querySelectorAll('.mm-card.mm-merge-source').forEach(c => c.classList.remove('mm-merge-source'));
        validIds.forEach(id => {
            const card = document.querySelector(`.mm-card[data-id="${id}"]`);
            if (card) card.classList.add('mm-merge-source');
        });

        dockConnectMode = 'link';
        activeDockTray = 'connect';
        activeSheetTargetId = null;
        if (isMindmapOpen) {
            renderCommandDock({ focusTrayInput: false });
        }
    }

    function stopInteractiveMergeMode(options = {}) {
        mergingSourceNodeId = null;
        mergingSourceNodeIds = [];
        mergingTargetNodeId = null;
        mergeMouseX = 0;
        mergeMouseY = 0;
        if (mergePreviewFrame !== null) cancelAnimationFrame(mergePreviewFrame);
        mergePreviewFrame = null;
        const els = getEls();
        if (els.viewport) {
            els.viewport.classList.remove('is-merging-mode');
        }
        document.querySelectorAll('.mm-card.mm-merge-source').forEach(c => c.classList.remove('mm-merge-source'));
        document.querySelectorAll('.mm-card.mm-merge-target').forEach(c => c.classList.remove('mm-merge-target'));
        document.querySelectorAll('.mm-connector-merge-preview').forEach(path => path.remove());
        if (!options.keepTray && activeDockTray === 'connect') {
            activeDockTray = null;
        }
        if (!options.silentDock && isMindmapOpen) {
            renderCommandDock();
        }
    }

    // 启动交互式更改挂载父节点模式（与顺序/挂载面板单层融合，零额外顶部横幅）
    function startInteractiveReparentMode(nodeId) {
        stopInteractiveMergeMode({ silentDock: true, keepTray: true });
        const data = getMindMapData();
        const targetId = nodeId || selectedNodeId;
        if (!targetId) return;
        const res = findParentAndList(data.root, targetId);
        if (!res || (res.containerType === 'chains' && data.nodes.length <= 1)) {
            return;
        }

        if (selectedNodeId !== targetId || selectedNodeIds.size > 1) {
            selectNode(targetId, false, false);
        }

        reparentingSourceNodeId = targetId;
        reparentingTargetNodeId = null;
        lastRawReparentTargetId = undefined;
        reparentMouseX = 0;
        reparentMouseY = 0;

        const els = getEls();
        if (els.viewport) {
            els.viewport.classList.add('is-reparenting-mode');
        }

        document.querySelectorAll('.mm-card.mm-reparent-source').forEach(c => c.classList.remove('mm-reparent-source'));
        const card = document.querySelector(`.mm-card[data-id="${targetId}"]`);
        if (card) card.classList.add('mm-reparent-source');

        activeDockTray = 'move';
        activeSheetTargetId = null;
        if (isMindmapOpen) {
            renderCommandDock({ focusTrayInput: false });
        }
    }

    function stopInteractiveReparentMode(options = {}) {
        reparentingSourceNodeId = null;
        reparentingTargetNodeId = null;
        lastRawReparentTargetId = undefined;
        reparentMouseX = 0;
        reparentMouseY = 0;
        if (reparentPreviewFrame !== null) cancelAnimationFrame(reparentPreviewFrame);
        reparentPreviewFrame = null;
        const els = getEls();
        if (els.viewport) {
            els.viewport.classList.remove('is-reparenting-mode');
        }
        document.querySelectorAll('.mm-card.mm-reparent-source').forEach(c => c.classList.remove('mm-reparent-source'));
        document.querySelectorAll('.mm-card.mm-reparent-target').forEach(c => c.classList.remove('mm-reparent-target'));
        document.querySelectorAll('.mm-connector-reparent-preview').forEach(path => path.remove());
        if (!options.keepTray && activeDockTray === 'move') {
            activeDockTray = null;
        }
        if (!options.silentDock && isMindmapOpen) {
            renderCommandDock();
        }
    }

    function showMindMapPagePickerPopover(pageId) {
        const targetId = pageId || getActiveMindMapPage()?.id;
        if (!targetId) return;
        openDockTray('sheet', targetId);
    }

    function refocusSelectedCard() {
        if (!selectedNodeId) return;
        const card = getEls().treeRoot?.querySelector(`.mm-card[data-id="${selectedNodeId}"]`);
        card?.focus({ preventScroll: true });
    }

    // 底部统一命令栏与内联抽屉委托至 mindmap-dock.js
    const dockUi = window.createMindMapDock({
        MATH_TAGS,
        DOCK_TAG_TRAY_LABELS,
        getEls,
        getState: () => ({
            activeDockTray,
            activeSheetTargetId,
            dockConnectMode,
            selectedNodeId,
            selectedNodeIds,
            mergingSourceNodeId,
            mergingSourceNodeIds,
            reparentingSourceNodeId,
            lastRenderIndex: _lastRenderIndex
        }),
        setState: (patch) => {
            if (!patch) return;
            if ('activeDockTray' in patch) activeDockTray = patch.activeDockTray;
            if ('activeSheetTargetId' in patch) activeSheetTargetId = patch.activeSheetTargetId;
            if ('dockConnectMode' in patch) dockConnectMode = patch.dockConnectMode;
        },
        helpers: {
            escapeMindMapText,
            toRoman,
            findNodeInTree,
            findParentAndList,
            getAllMainChains,
            getMindMapPages,
            getActiveMindMapPage,
            peekMindMapData,
            getIncomingMergeSources,
            getReparentCandidates,
            isVerticalSpineNode,
            canMoveNodeStep,
            canPromoteNode,
            canDemoteNode
        },
        actions: {
            addChildNode,
            addMainChain,
            addMindMapPage,
            addSiblingNode,
            centerView,
            closeDockTray,
            convergeBranches,
            convergeNodesToNext,
            deleteMindMapPage,
            deleteNode,
            demoteNode,
            forkNodeBranch,
            fuseNodeInto,
            locatePdfPage,
            moveNodeStep,
            promoteNode,
            refocusSelectedCard,
            renameMindMapPage,
            reparentNode,
            selectNode,
            setMindMapPagePdfPage,
            setNodePage,
            setNodeTag,
            startEditingNode,
            startInteractiveMergeMode,
            startInteractiveReparentMode,
            stopInteractiveMergeMode,
            stopInteractiveReparentMode,
            switchMindMapPage,
            toggleAllNodes,
            toggleConvergeLink,
            toggleDockTray,
            toggleMergeLink,
            toggleMergeLinks,
            toggleNodeCollapse
        }
    });

    function renderDockTray(data, activePage, options = {}) {
        return dockUi.renderDockTray(data, activePage, options);
    }

    function renderCommandDock(options = {}) {
        const res = dockUi.renderCommandDock(options);
        window.ExtendedScreen?.notifyMindmapChanged?.('dock');
        return res;
    }

    // ==========================================

    function startEditingNode(nodeId) {
        const branchEl = document.querySelector(`.mm-tree-branch[data-id="${nodeId}"]`);
        if (!branchEl) return;
        const cardEl = branchEl.querySelector(':scope > .mm-card-wrapper > .mm-card');
        const bodyEl = cardEl ? cardEl.querySelector('.mm-card-body') : null;
        if (!bodyEl) return;

        // 已在编辑同一节点（例如“单击已选中节点进入编辑”后紧跟 dblclick）：仅聚焦，不重建编辑器
        const existing = bodyEl.querySelector('.mm-inline-editor')
            || (editingNodeId === nodeId ? document.querySelector('.mm-offscreen-editor-dock .mm-inline-editor') : null);
        if (existing) {
            existing.focus({ preventScroll: true });
            return;
        }

        const data = peekMindMapData();
        const node = findNodeInTree(data, nodeId);
        if (!node) return;

        // 若此前存在跨屏浮动导图编辑框，先安全结束
        if (activeNodeEditorSession && activeNodeEditorSession.nodeId !== nodeId) {
            activeNodeEditorSession.finish(true, false);
        }

        const editLoadToken = state.loadToken;
        editingNodeId = nodeId;
        closeDockTray({ silentDock: true });
        selectNode(nodeId, false);
        getEls().dock?.classList.add('is-editing-dim');
        // 可拖拽祖先会吞掉 textarea 内的鼠标选字，编辑期间强制关闭
        cardEl.draggable = false;
        cardEl.classList.add('is-editing');

        // 判断目标导图卡片是否位于主屏可视区外（例如跨屏模式下导图贴附在左侧副屏）
        const cardRect = cardEl.getBoundingClientRect();
        const isOffLeft = cardRect.right <= 20 || (cardRect.left < -16 && cardRect.right < 120);
        const isOffRight = cardRect.left >= window.innerWidth - 20 || (cardRect.right > window.innerWidth + 16 && cardRect.left > window.innerWidth - 120);
        const isOffVert = cardRect.bottom <= 20 || cardRect.top >= window.innerHeight - 20;
        const useOffscreenDock = (isOffLeft || isOffRight || isOffVert)
            && typeof window.LatexLivePreview?.computeOffscreenDockLayout === 'function';
        const dockSide = isOffLeft
            ? 'left'
            : (isOffRight ? 'right' : ((cardRect.left + cardRect.right) / 2 <= window.innerWidth / 2 ? 'left' : 'right'));

        bodyEl.innerHTML = '';
        const editorContainer = document.createElement('div');
        editorContainer.className = 'mm-editor-container';

        const textarea = document.createElement('textarea');
        textarea.className = 'mm-inline-editor';
        textarea.value = node.text || '';
        textarea.placeholder = '输入内容，支持 LaTeX 公式、TikZ 绘图与速录快捷键（如 mk, dm, beg, @a, fr...）';

        const hint = document.createElement('div');
        hint.className = 'mm-editor-hint';
        hint.innerHTML = '<span>Shift+Enter 保存 · Enter 换行 · Esc 取消</span>';
        hint.title = 'Tab：跳到下一个公式占位 / 无占位时添加子节点\nShift+Enter / Ctrl+Enter 保存退出；Enter 换行；Ctrl+B 加粗、Ctrl+I 斜体、"- "/"* " 分点、"# " 标题；支持 LaTeX 公式、TikZ 绘图与速录（mk, dm, beg, fr...）';

        let editorDock = null;
        let mirrorProxyEl = null;
        let onDockWindowResize = null;
        let dockDragCleanup = null;
        const syncOffscreenMirror = () => {
            if (!mirrorProxyEl || !mirrorProxyEl.isConnected) return;
            const val = textarea.value || '';
            const pos = typeof textarea.selectionStart === 'number' ? textarea.selectionStart : val.length;
            mirrorProxyEl.replaceChildren();
            mirrorProxyEl.appendChild(document.createTextNode(val.slice(0, pos)));
            const caret = document.createElement('span');
            caret.className = 'mm-mirror-caret';
            mirrorProxyEl.appendChild(caret);
            mirrorProxyEl.appendChild(document.createTextNode(val.slice(pos)));
            window.ExtendedScreen?.notifyMindmapChanged?.('typing');
        };

        if (useOffscreenDock) {
            // 在屏外卡片内保留轻量化实时镜像文本与光标，确保移动副屏依然同步显示正在输入的内容
            mirrorProxyEl = document.createElement('div');
            mirrorProxyEl.className = 'mm-inline-mirror-editor mm-inline-mirror-proxy';
            bodyEl.appendChild(mirrorProxyEl);

            const anchorY = (cardRect.top + cardRect.bottom) / 2;
            const layout = window.LatexLivePreview.computeOffscreenDockLayout({
                side: dockSide,
                anchorY,
                editorHeight: 240,
                editorWidth: 320,
                withPreview: true
            });
            editorDock = document.createElement('section');
            editorDock.className = 'mm-offscreen-editor-dock';
            editorDock.dataset.offscreenDock = dockSide;
            editorDock.dataset.offscreenAnchorY = String(Math.round(anchorY));
            editorDock.dataset.offscreenPreviewHeight = String(layout.previewHeight);
            editorDock.setAttribute('aria-label', '编辑思维导图节点');
            editorDock.style.left = `${layout.left}px`;
            editorDock.style.top = `${layout.editorTop}px`;
            editorDock.style.width = `${layout.width}px`;
            editorDock.style.height = `${layout.editorHeight}px`;

            const dockHeader = document.createElement('div');
            dockHeader.className = 'mm-offscreen-editor-header';
            dockHeader.innerHTML = `
                <span class="mm-offscreen-editor-title"><i class="ph ph-git-branch" aria-hidden="true"></i><span>编辑导图节点</span></span>
                <div class="mm-offscreen-editor-actions">
                    <button type="button" class="mm-offscreen-btn mm-offscreen-cancel" title="取消编辑 (Esc)">取消</button>
                    <button type="button" class="mm-offscreen-btn mm-offscreen-save" title="保存节点 (Shift+Enter)">保存</button>
                </div>
            `;
            const dockBody = document.createElement('div');
            dockBody.className = 'mm-offscreen-editor-body';
            editorContainer.appendChild(textarea);
            editorContainer.appendChild(hint);
            dockBody.appendChild(editorContainer);
            editorDock.append(dockHeader, dockBody);
            document.body.appendChild(editorDock);

            // 阻止事件穿透到底层 PDF，并在点空白/标题/按钮时不先触发 textarea blur
            for (const evName of ['pointerdown', 'click', 'dblclick', 'wheel', 'contextmenu']) {
                editorDock.addEventListener(evName, ev => ev.stopPropagation());
            }
            editorDock.addEventListener('mousedown', ev => {
                ev.stopPropagation();
                if (!ev.target.closest('textarea')) ev.preventDefault();
            });
            dockHeader.querySelector('.mm-offscreen-cancel')?.addEventListener('click', ev => {
                ev.stopPropagation();
                finish(false, true);
            });
            dockHeader.querySelector('.mm-offscreen-save')?.addEventListener('click', ev => {
                ev.stopPropagation();
                finish(true, true);
            });

            // 支持拖动标题栏微调主屏编辑框位置
            let dockDragging = false, dockDragId = null, dStartX = 0, dStartY = 0, dInitL = 0, dInitT = 0;
            const stopDockDrag = ev => {
                if (!dockDragging) return;
                if (ev && ev.pointerId !== undefined && dockDragId !== null && ev.pointerId !== dockDragId) return;
                dockDragging = false;
                dockDragId = null;
                dockHeader.style.cursor = 'move';
            };
            const onDockHeaderDown = ev => {
                if (ev.button !== 0 || ev.target.closest('button')) return;
                ev.preventDefault();
                ev.stopPropagation();
                dockDragging = true;
                dockDragId = ev.pointerId;
                dStartX = ev.clientX;
                dStartY = ev.clientY;
                const dr = editorDock.getBoundingClientRect();
                dInitL = dr.left;
                dInitT = dr.top;
                dockHeader.style.cursor = 'grabbing';
                try { dockHeader.setPointerCapture(ev.pointerId); } catch (_) {}
            };
            const onDockHeaderMove = ev => {
                if (!dockDragging || (dockDragId !== null && ev.pointerId !== dockDragId)) return;
                if (!(ev.buttons & 1)) { stopDockDrag(ev); return; }
                const dx = ev.clientX - dStartX;
                const dy = ev.clientY - dStartY;
                if (Math.hypot(dx, dy) > 2 && editorDock.dataset.offscreenDock) {
                    delete editorDock.dataset.offscreenDock;
                    delete editorDock.dataset.offscreenPreviewHeight;
                }
                const dr = editorDock.getBoundingClientRect();
                const nl = Math.max(8, Math.min(window.innerWidth - dr.width - 8, dInitL + dx));
                const nt = Math.max(8, Math.min(window.innerHeight - dr.height - 8, dInitT + dy));
                editorDock.style.left = `${nl}px`;
                editorDock.style.top = `${nt}px`;
            };
            dockHeader.addEventListener('pointerdown', onDockHeaderDown);
            dockHeader.addEventListener('pointermove', onDockHeaderMove);
            dockHeader.addEventListener('pointerup', stopDockDrag);
            dockHeader.addEventListener('pointercancel', stopDockDrag);
            window.addEventListener('blur', stopDockDrag);
            dockDragCleanup = () => window.removeEventListener('blur', stopDockDrag);

            onDockWindowResize = () => {
                if (!editorDock || !editorDock.isConnected) return;
                const curSide = editorDock.dataset.offscreenDock || '';
                if (!curSide) {
                    const dr = editorDock.getBoundingClientRect();
                    editorDock.style.left = `${Math.max(8, Math.min(dr.left, window.innerWidth - dr.width - 8))}px`;
                    editorDock.style.top = `${Math.max(8, Math.min(dr.top, window.innerHeight - dr.height - 8))}px`;
                    return;
                }
                const dr = editorDock.getBoundingClientRect();
                const nextLayout = window.LatexLivePreview.computeOffscreenDockLayout({
                    side: curSide,
                    anchorY: Number(editorDock.dataset.offscreenAnchorY),
                    editorHeight: dr.height || 240,
                    editorWidth: dr.width || 320,
                    withPreview: true
                });
                editorDock.dataset.offscreenPreviewHeight = String(nextLayout.previewHeight);
                editorDock.style.left = `${nextLayout.left}px`;
                editorDock.style.top = `${nextLayout.editorTop}px`;
                editorDock.style.width = `${nextLayout.width}px`;
                editorDock.style.height = `${nextLayout.editorHeight}px`;
            };
            window.addEventListener('resize', onDockWindowResize);
            syncOffscreenMirror();
        } else {
            editorContainer.appendChild(textarea);
            editorContainer.appendChild(hint);
            bodyEl.appendChild(editorContainer);
        }

        const closeLivePreview = window.LatexLivePreview.open(textarea, editorDock || cardEl);

        // 挂载与阅读器文本块共用的量子速录快捷键引擎 (QuantumSnippetEngine + LATEX_SNIPPETS)
        let snippetEngine = null;
        const snippets = (typeof LATEX_SNIPPETS !== 'undefined') ? LATEX_SNIPPETS : [];
        if (window.QuantumSnippetEngine && snippets.length > 0) {
            snippetEngine = new window.QuantumSnippetEngine(textarea, snippets, {
                onCommit: () => finish(true, true)
            });
        }

        // 自适应高度并按帧合并更新贝塞尔连接线（高度未变时不重算全图连线）；主屏浮动编辑框内部使用独立滚动，不做无限增高
        let lastAutoHeight = 0;
        const autoHeight = () => {
            if (useOffscreenDock) {
                syncOffscreenMirror();
                return;
            }
            textarea.style.height = 'auto';
            const nextHeight = Math.max(48, textarea.scrollHeight);
            textarea.style.height = nextHeight + 'px';
            if (nextHeight !== lastAutoHeight) {
                lastAutoHeight = nextHeight;
                scheduleSvgConnectionsUpdate();
            }
        };
        autoHeight();
        textarea.addEventListener('input', autoHeight);
        if (useOffscreenDock) {
            for (const evName of ['keyup', 'mouseup', 'click', 'select']) {
                textarea.addEventListener(evName, syncOffscreenMirror);
            }
        }
        window.AnnotationMarkdown?.bindFormatShortcuts?.(textarea, {
            onAfterFormat: () => {
                requestAnimationFrame(autoHeight);
            }
        });

        textarea.focus({ preventScroll: true });
        // 新建节点（占位文字）自动全选，方便直接覆盖输入；已有内容则把光标放到末尾，避免误删
        const originalText = node.text || '';
        const isPlaceholder = isMindMapPlaceholderText(originalText);

        if (isPlaceholder) {
            textarea.select();
        } else {
            const len = textarea.value.length;
            textarea.setSelectionRange(len, len);
        }
        if (useOffscreenDock) syncOffscreenMirror();

        let committed = false;
        // 结束编辑：就地刷新该节点内容，不整树重建
        const finish = (save, refocus) => {
            if (committed) return;
            committed = true;
            if (activeNodeEditorSession?.finish === finish) {
                activeNodeEditorSession = null;
            }
            closeLivePreview();
            if (onDockWindowResize) {
                window.removeEventListener('resize', onDockWindowResize);
                onDockWindowResize = null;
            }
            if (dockDragCleanup) {
                dockDragCleanup();
                dockDragCleanup = null;
            }
            if (editorDock) {
                editorDock.remove();
                editorDock = null;
            }
            if (editingNodeId === nodeId) editingNodeId = null;

            if (state.loadToken !== editLoadToken) {
                getEls().dock?.classList.remove('is-editing-dim');
                return;
            }

            let finalText = originalText;
            if (save) {
                const trimmed = textarea.value.trim();
                const chains = getAllMainChains(data);
                const isRoot = chains.some(r => r && r.id === nodeId);
                finalText = trimmed || (isRoot ? '核心主题' : '未命名节点');
                if (finalText !== originalText) {
                    commitMindMapChange((d) => {
                        const n = findNodeInTree(d, nodeId);
                        if (n) n.text = finalText;
                    }, { render: false });
                }
            }

            if (bodyEl.isConnected) {
                renderNodeContent(bodyEl, finalText);
                cardEl.classList.remove('is-editing');
                cardEl.draggable = true;
                getEls().dock?.classList.remove('is-editing-dim');
                renderCommandDock();
                updateSvgConnections();
                if (refocus) cardEl.focus({ preventScroll: true });
            } else {
                getEls().dock?.classList.remove('is-editing-dim');
                if (save) renderTree();
            }
        };
        activeNodeEditorSession = { nodeId, loadToken: editLoadToken, finish };

        textarea.addEventListener('keydown', (e) => {
            e.stopPropagation(); // 严格阻断冒泡，防止触发阅读器快捷键
            // 中文输入法组字过程中的 Enter/Esc 交给输入法，不视为提交
            if (e.isComposing || e.keyCode === 229) return;

            // 1. Ctrl+Enter / Cmd+Enter：兼容阅读器文本块快捷保存逻辑（若已由 QuantumSnippetEngine 处理则不重复触发）
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                if (e.defaultPrevented) return;
                e.preventDefault();
                finish(true, true);
                return;
            }

            // 2. Tab 键：优先由共用的 QuantumSnippetEngine 执行 LaTeX 手动展开或占位符跳转（如 \dfrac{$0}{$1}）
            if (e.key === 'Tab') {
                if (e.defaultPrevented || (snippetEngine && snippetEngine.hasActiveTabStops())) {
                    // 已被 QuantumSnippetEngine 拦截（执行了 Tab 展开或跳入下一/末尾占位符），不退出编辑、不新建子节点
                    return;
                }
                // 无激活占位符时：保存当前内容并快速新建子节点（导图经典分级输入流程）
                e.preventDefault();
                finish(true, false);
                addChildNode(nodeId);
                return;
            }

            // 3. Enter 键与 Shift+Enter 键：Enter 换行，Shift+Enter 退出保存
            if (e.key === 'Enter') {
                if (e.shiftKey) {
                    // Shift+Enter：退出并保存
                    e.preventDefault();
                    finish(true, true);
                    return;
                }
                // 普通 Enter：正常换行（走原生 textarea 换行逻辑，并保证连接线自适应高度更新）
                requestAnimationFrame(autoHeight);
                return;
            }

            // 4. Escape 键：优先清除公式占位符跳跃点；若无跳跃点则取消编辑
            if (e.key === 'Escape') {
                e.preventDefault();
                if (snippetEngine && snippetEngine.hasActiveTabStops()) {
                    snippetEngine.clearTabStops();
                    return;
                }
                finish(false, true);
                return;
            }
        });

        textarea.addEventListener('keyup', (e) => e.stopPropagation());

        textarea.addEventListener('blur', () => {
            finish(true, false);
        });
    }

    let contentLayoutFrame = null;
    function scheduleContentLayout() {
        if (contentLayoutFrame !== null) return;
        contentLayoutFrame = requestAnimationFrame(() => {
            contentLayoutFrame = null;
            if (isMindmapOpen) updateSvgConnections();
        });
    }

    function renderNodeTikz(targetEl, code, slotEl = null) {
        const figure = document.createElement('div');
        figure.className = 'mm-tikz ignored-by-katex';
        figure.setAttribute('role', 'status');
        if (slotEl && slotEl.parentNode) slotEl.replaceWith(figure);
        else targetEl.appendChild(figure);

        const loadToken = state.loadToken;
        let attemptSeq = 0;
        // 编辑、撤销、重建树或切换文档后，旧编译结果不能改写当前节点。
        const isCurrent = seq => state.loadToken === loadToken && targetEl.contains(figure) && seq === attemptSeq;

        const startCompile = (forceRefresh = false) => {
            const seq = ++attemptSeq;
            figure.classList.remove('mm-tikz-error');
            figure.setAttribute('aria-busy', 'true');
            figure.textContent = '图形渲染中…';

            const showError = message => {
                if (!isCurrent(seq)) return;
                figure.classList.add('mm-tikz-error');
                figure.setAttribute('aria-busy', 'false');
                const msgSpan = document.createElement('span');
                msgSpan.className = 'mm-tikz-error-text';
                msgSpan.textContent = '图形渲染失败：' + message;
                const retryBtn = document.createElement('button');
                retryBtn.type = 'button';
                retryBtn.className = 'tikz-retry-btn mm-tikz-retry-btn';
                retryBtn.title = '重新渲染该 TikZ 图形';
                retryBtn.setAttribute('aria-label', '刷新重新渲染 TikZ 图形');
                retryBtn.innerHTML = '<i class="ph ph-arrows-clockwise" aria-hidden="true"></i><span>刷新</span>';
                const stopBubble = ev => { ev.stopPropagation(); ev.preventDefault(); };
                retryBtn.addEventListener('mousedown', stopBubble);
                retryBtn.addEventListener('pointerdown', ev => ev.stopPropagation());
                retryBtn.addEventListener('dblclick', stopBubble);
                retryBtn.addEventListener('click', ev => {
                    ev.stopPropagation();
                    ev.preventDefault();
                    startCompile(true);
                });
                figure.replaceChildren(msgSpan, retryBtn);
                scheduleContentLayout();
            };

            const showResult = entry => {
                if (!isCurrent(seq) || entry.status === 'pending') return;
                if (entry.status === 'error') {
                    showError(entry.error || '请检查 LaTeX 语法或本地引擎日志');
                    return;
                }
                const img = document.createElement('img');
                img.alt = 'TikZ 图形';
                img.draggable = false;
                img.onload = () => {
                    if (!isCurrent(seq) || !targetEl.isConnected) return;
                    // 沿用文本块的图形字号比例，由 CSS 限制在卡片宽度内。
                    img.style.width = (img.naturalWidth / 8) + 'em';
                    scheduleContentLayout();
                };
                img.onerror = () => showError('图形加载失败，请点击刷新重试');
                figure.classList.remove('mm-tikz-error');
                figure.setAttribute('aria-busy', 'false');
                figure.replaceChildren(img);
                img.src = entry.dataUrl;
                scheduleContentLayout();
            };

            // 与文本块共用环境配置、宏包、编译接口和缓存；重复节点合并编译请求。
            const reqOpts = { extractBody: false, consumerEl: figure };
            const onSettled = settled => {
                if (targetEl.isConnected) showResult(settled);
            };
            const entry = (forceRefresh && typeof window.TikzRender.retryTikzSvg === 'function')
                ? window.TikzRender.retryTikzSvg(code, reqOpts, onSettled)
                : window.TikzRender.requestTikzSvg(code, reqOpts, onSettled);
            showResult(entry);
        };

        startCompile(false);
    }

    function renderNodeContent(targetEl, text) {
        if (!text || text.trim() === '') {
            targetEl.classList.add('mm-empty-prompt');
            targetEl.textContent = '双击编辑节点内容...';
            return;
        }
        targetEl.classList.remove('mm-empty-prompt');
        const source = String(text).replace(/\r\n?/g, '\n');
        const mayHaveTikz = Boolean(window.TikzRender && source.includes('\\begin{'));
        const blocks = mayHaveTikz ? window.TikzRender.scanTikzBlocks(source, false) : [];
        const hasMath = source.includes('$') || source.includes('\\(') || source.includes('\\[');
        const md = window.AnnotationMarkdown;
        const mayHaveMd = Boolean(md && md.mayHaveMarkdownSyntax(source));

        if (blocks.length === 0) {
            const renderMathFn = window.renderMathInElementCached || window.renderMathInElement;
            if (!hasMath && !mayHaveMd) {
                targetEl.textContent = source;
                return;
            }
            const cachedHtml = _nodeContentHtmlCache.get(source);
            if (cachedHtml !== undefined) {
                // LRU 命中：直接复用已渲染的 Markdown / KaTeX HTML，跳过重复解析
                _nodeContentHtmlCache.delete(source);
                _nodeContentHtmlCache.set(source, cachedHtml);
                targetEl.innerHTML = cachedHtml;
                return;
            }
            const mdRes = mayHaveMd
                ? md.renderSourceToHtmlResult(source, { includeSourceMap: false })
                : { hasMarkdown: false, html: '' };
            if (!mdRes.hasMarkdown && (!hasMath || !renderMathFn)) {
                targetEl.textContent = source;
                return;
            }
            if (mdRes.hasMarkdown) {
                targetEl.innerHTML = mdRes.html;
            } else {
                targetEl.textContent = source;
            }
            if (hasMath && renderMathFn) {
                try {
                    renderMathFn(targetEl, {
                        delimiters: [
                            { left: '$$', right: '$$', display: true },
                            { left: '$', right: '$', display: false },
                            { left: '\\(', right: '\\)', display: false },
                            { left: '\\[', right: '\\]', display: true }
                        ],
                        throwOnError: false,
                        strict: false,
                        ignoredClasses: ['ignored-by-katex']
                    });
                } catch (err) {
                    console.warn('KaTeX render warning:', err);
                }
            }
            if (_nodeContentHtmlCache.size >= MAX_NODE_CONTENT_CACHE) {
                _nodeContentHtmlCache.delete(_nodeContentHtmlCache.keys().next().value);
            }
            _nodeContentHtmlCache.set(source, targetEl.innerHTML);
            return;
        }

        const mdMixedRes = mayHaveMd
            ? md.renderSourceToHtmlResult(source, {
                includeSourceMap: false,
                renderTikz: (_block, idx) => `<span class="mm-tikz-slot" data-mm-tikz-idx="${idx}"></span>`
            })
            : { hasMarkdown: false, html: '' };

        if (mdMixedRes.hasMarkdown) {
            targetEl.innerHTML = mdMixedRes.html;
            const slots = targetEl.querySelectorAll('.mm-tikz-slot');
            slots.forEach((slot) => {
                const idx = Number(slot.dataset.mmTikzIdx);
                const block = blocks[idx];
                if (block) renderNodeTikz(targetEl, block.code, slot);
                else slot.remove();
            });
        } else {
            targetEl.innerHTML = '';
            let offset = 0;
            blocks.forEach(block => {
                targetEl.appendChild(document.createTextNode(source.slice(offset, block.start)));
                renderNodeTikz(targetEl, block.code);
                offset = block.end;
            });
            targetEl.appendChild(document.createTextNode(source.slice(offset)));
        }

        const renderMixedMathFn = window.renderMathInElementCached || window.renderMathInElement;
        if (hasMath && renderMixedMathFn) {
            try {
                renderMixedMathFn(targetEl, {
                    delimiters: [
                        { left: '$$', right: '$$', display: true },
                        { left: '$', right: '$', display: false },
                        { left: '\\(', right: '\\)', display: false },
                        { left: '\\[', right: '\\]', display: true }
                    ],
                    throwOnError: false,
                    strict: false,
                    ignoredClasses: ['ignored-by-katex']
                });
            } catch (err) {
                console.warn('KaTeX render warning:', err);
            }
        }
    }

    // ==========================================
    // 5. 树 DOM 构建：多主链、并行分支与跨链汇合体系
    // ==========================================

    function createBranchDOM(node, parentNode = null, level = 0, spineIndex = null, options = {}) {
        const isRoot = (level === 0);
        const isSpine = (level === 1);
        const chainIdx = options.chainIdx || 0;
        const forkLabel = options.forkLabel || null;
        const hasForkBranches = (isRoot || isSpine) && Array.isArray(node.branches) && node.branches.some(t => Array.isArray(t) && t.length > 0);
        const hasChildren = node.children && node.children.length > 0;
        const ownForkHasDownstream = isRoot
            ? (!node.collapsed && hasChildren)
            : Boolean(options.hasDownstream);
        const data = options.data || getMindMapData();
        const renderIndex = options.renderIndex || null;

        const branchContainer = document.createElement('div');
        branchContainer.className = 'mm-tree-branch'
            + (isRoot ? ' mm-root-branch' : (isSpine ? ' mm-spine-branch' : ' mm-lateral-branch'))
            + (hasForkBranches ? ' has-fork' : '')
            + (node.children?.length && !node.collapsed ? ' has-children' : '')
            + (selectedNodeIds.has(node.id) ? ' is-selected-branch' : '');
        branchContainer.dataset.id = node.id;
        branchContainer.dataset.level = level;
        if (isRoot) {
            branchContainer.dataset.chainTheme = String(chainIdx % 5);
        }

        // 1. 卡片外包装 (包装卡片、折叠小按钮、悬浮快捷添加/分叉手柄)
        const cardWrapper = document.createElement('div');
        cardWrapper.className = 'mm-card-wrapper'
            + (isRoot ? ' mm-root-wrapper' : (isSpine ? ' mm-spine-wrapper' : ''))
            + (selectedNodeIds.has(node.id) ? ' is-selected-wrapper' : '');

        // 2. 卡片本体 (遵循阅读器严谨统一的设计规范)
        const card = document.createElement('div');
        card.className = 'mm-card'
            + (isRoot ? ' mm-root-card' : '')
            + (isSpine ? ' mm-spine-card' : '')
            + (forkLabel ? ' mm-fork-card' : '')
            + (selectedNodeIds.has(node.id) ? (selectedNodeIds.size > 1 ? ' selected is-multi-selected' : ' selected') : '')
            + (mergingSourceNodeId === node.id ? ' mm-merge-source' : '')
            + (reparentingSourceNodeId === node.id ? ' mm-reparent-source' : '');
        card.tabIndex = 0;
        card.dataset.id = node.id;
        card.dataset.level = level;

        // 基于鼠标/指针事件的节点拖拽重排、跨分支重挂载与 Shift 汇合连线（完美兼容普通鼠标与跨屏 Pointer Lock）
        card.addEventListener('mousedown', (e) => {
            if (e.button !== 0) return;
            if (e.target.closest('button') || e.target.closest('.mm-inline-editor')) return;
            if (card.classList.contains('is-editing') || mergingSourceNodeId || reparentingSourceNodeId) return;
            const handActive = Boolean(isSpaceDown || window.__readerGlobalSpaceDown || (typeof state !== 'undefined' && state.isHandToolActive));
            if (handActive) return;
            pendingCardDrag = {
                node,
                card,
                startX: e.clientX,
                startY: e.clientY,
                active: false,
                dropCard: null,
                dropNodeId: '',
                dropMode: '',
                dropHint: ''
            };
        });

        // 点击选中；若处于交互式合并连线态或交互式挂载态，点击目标节点即完成操作
        card.addEventListener('click', (e) => {
            if (suppressCardDragClick) {
                suppressCardDragClick = false;
                e.stopPropagation();
                e.preventDefault();
                return;
            }
            if (e.target.closest('button') || e.target.closest('.mm-inline-editor')) return;
            if (reparentingSourceNodeId) {
                e.stopPropagation();
                e.preventDefault();
                const srcId = reparentingSourceNodeId;
                const srcNode = findNodeInTree(data, srcId);
                if (srcId === node.id) {
                    stopInteractiveReparentMode();
                } else if (!(srcNode && isNodeInSubtree(srcNode, node.id))) {
                    stopInteractiveReparentMode();
                    reparentNode(srcId, node.id);
                }
                return;
            }
            if (mergingSourceNodeId || (mergingSourceNodeIds && mergingSourceNodeIds.length > 0)) {
                e.stopPropagation();
                e.preventDefault();
                const sources = (mergingSourceNodeIds && mergingSourceNodeIds.length > 0)
                    ? mergingSourceNodeIds
                    : [mergingSourceNodeId];
                if (sources.includes(node.id)) {
                    stopInteractiveMergeMode();
                } else {
                    stopInteractiveMergeMode();
                    toggleMergeLinks(sources, node.id);
                }
                return;
            }
            const wasSelected = (selectedNodeId === node.id && selectedNodeIds.size === 1);
            const isMulti = (e.ctrlKey || e.metaKey || e.shiftKey);
            if (!isMulti && (selectedNodeId !== node.id || activeDockTray === 'sheet')) {
                activeDockTray = null;
                activeSheetTargetId = null;
            }
            selectNode(node.id, false, isMulti);
            if (!card.classList.contains('is-editing')) {
                card.focus({ preventScroll: true });
            }
            if (!isMulti && wasSelected && e.detail === 1 && e.target.closest('.mm-card-body')) {
                const sel = window.getSelection && window.getSelection();
                if (sel && !sel.isCollapsed && card.contains(sel.anchorNode)) return;
                startEditingNode(node.id);
            }
        });

        // 双击就地编辑
        card.addEventListener('dblclick', (e) => {
            if (e.target.closest('button') || e.target.closest('.mm-inline-editor')) return;
            e.stopPropagation();
            startEditingNode(node.id);
        });

        // 编辑框内保留原生系统菜单方便复制/粘贴；其余区域与主阅读器一致支持无遮挡右键平移
        card.addEventListener('contextmenu', (e) => {
            if (e.target.closest('.mm-inline-editor')) {
                e.stopPropagation();
                return;
            }
        });

        // 卡片顶部纯粹徽标栏（主链编号、里程碑序号、数学角色、关联页码；零悬停散落按钮）
        const head = document.createElement('div');
        head.className = 'mm-card-head';

        const leftInfo = document.createElement('div');
        leftInfo.className = 'mm-card-left';

        // 根节点专属身份微标（支持多主链编号：主链 I、主链 II...）
        if (isRoot) {
            const rootBadge = document.createElement('span');
            rootBadge.className = 'mm-root-badge';
            const totalChains = getAllMainChains(data).length;
            rootBadge.title = totalChains > 1 ? `第 ${chainIdx + 1} 条独立主链（共 ${totalChains} 条主链）` : '核心主线 / 论文理论主题';
            rootBadge.innerHTML = `<i class="ph ph-git-commit"></i><span>${totalChains > 1 ? `主链 ${toRoman(chainIdx)}` : '主链 I'}</span>`;
            leftInfo.appendChild(rootBadge);
        }

        // 主干链里程碑序号徽标
        if (isSpine && spineIndex !== null && !forkLabel) {
            const spineBadge = document.createElement('span');
            spineBadge.className = 'mm-spine-index';
            spineBadge.title = `主链第 ${spineIndex + 1} 推演阶段`;
            spineBadge.textContent = `§${spineIndex + 1}`;
            leftInfo.appendChild(spineBadge);
        }

        // 数学理论角色标签徽标 (公理/定义/引理/定理/命题/证明/动机/推论/反例)
        if (node.tag && MATH_TAGS[node.tag]) {
            const tagDef = MATH_TAGS[node.tag];
            const tagBadge = document.createElement('button');
            tagBadge.type = 'button';
            tagBadge.className = `mm-math-tag mm-tag-${node.tag}`;
            tagBadge.title = `理论定位: ${tagDef.label}（点击更改）`;
            tagBadge.innerHTML = `<i class="ph ${tagDef.icon}"></i><span>${tagDef.label}</span>`;
            tagBadge.onclick = (e) => {
                e.stopPropagation();
                selectNode(node.id, false);
                openDockTray('tag');
            };
            leftInfo.appendChild(tagBadge);
        }

        // 页面 Badge：仅在指定了页码时显示，干净无叉号，单击跳转 PDF、右键在操作台修改
        if (node.page != null && node.page > 0) {
            const curReadingPage = (state.currentPhysicalPage && state.currentPhysicalPage > 0) ? state.currentPhysicalPage : 1;
            const isCurrent = (node.page === curReadingPage);

            const pageBadgeGroup = document.createElement('div');
            pageBadgeGroup.className = 'mm-page-badge-group' + (isCurrent ? ' is-active-page' : '');

            const pageBadge = document.createElement('button');
            pageBadge.type = 'button';
            pageBadge.className = 'mm-page-badge';
            pageBadge.title = `点击直达 PDF 第 ${node.page} 页（右键在底部操作台修改）`;
            pageBadge.innerHTML = `<i class="ph ph-bookmark-simple"></i><span>P.${node.page}${isCurrent ? ' · 当前' : ''}</span>`;
            pageBadge.onclick = (e) => {
                e.stopPropagation();
                locatePdfPage(node.page);
            };
            pageBadge.oncontextmenu = (e) => {
                e.preventDefault();
                e.stopPropagation();
                selectNode(node.id, false);
                openDockTray('page');
            };
            pageBadgeGroup.appendChild(pageBadge);
            leftInfo.appendChild(pageBadgeGroup);
        }

        if (leftInfo.children.length === 0) {
            head.classList.add('is-empty-head');
        }
        head.appendChild(leftInfo);
        card.appendChild(head);

        // 卡片内容展示区（保留 card.draggable = true，支持从卡片任意区域拖拽重排或重挂载）
        const body = document.createElement('div');
        body.className = 'mm-card-body';
        renderNodeContent(body, node.text);
        card.appendChild(body);

        cardWrapper.appendChild(card);

        // 折叠/展开胶囊按钮（仅在非根节点确有下属分支时安静显现）
        if (hasChildren && !isRoot) {
            cardWrapper.classList.add('has-children', 'has-toggle');
            const toggleBtn = document.createElement('button');
            toggleBtn.type = 'button';
            toggleBtn.className = 'mm-branch-toggle' + (node.collapsed ? ' is-collapsed' : '');
            toggleBtn.setAttribute('aria-expanded', String(!node.collapsed));
            const childCount = node.collapsed ? Math.max(1, countCollapsedDescendants(node, isSpine)) : 0;
            toggleBtn.title = node.collapsed ? `已折叠 ${childCount} 个下属节点，点击展开` : '折叠右侧分支';
            toggleBtn.innerHTML = node.collapsed
                ? `<i class="ph ph-caret-right text-xs"></i><span>${childCount}</span>`
                : `<i class="ph ph-caret-left text-xs"></i>`;
            toggleBtn.onmousedown = (e) => e.stopPropagation();
            toggleBtn.onclick = (e) => {
                e.stopPropagation();
                e.preventDefault();
                toggleNodeCollapse(node.id);
            };
            cardWrapper.appendChild(toggleBtn);
        } else if (hasChildren && isRoot) {
            cardWrapper.classList.add('has-children');
        }

        branchContainer.appendChild(cardWrapper);

        // 子节点渲染：主链根节点的 children 构成纵向主干链；其他节点的 children 构成右侧横向论证分支
        if (hasChildren && !node.collapsed) {
            const childrenRow = document.createElement('div');
            if (isRoot) {
                childrenRow.className = 'mm-children-row mm-spine-column';
                node.children.forEach((child, idx) => {
                    childrenRow.appendChild(createBranchDOM(child, node, 1, idx, {
                        chainIdx,
                        data,
                        renderIndex,
                        hasDownstream: idx < node.children.length - 1
                    }));
                });
            } else {
                childrenRow.className = 'mm-children-row mm-lateral-column';
                node.children.forEach(child => {
                    childrenRow.appendChild(createBranchDOM(child, node, level + 1, null, { chainIdx, data, renderIndex }));
                });
            }
            branchContainer.appendChild(childrenRow);
        }

        // 并行分叉支线渲染（仅纵向主干节点支持下方横向并列的多条纵向推演支线）
        if (hasForkBranches && (isRoot || isSpine)) {
            const forkRow = document.createElement('div');
            forkRow.className = 'mm-fork-branches-row';
            forkRow.dataset.forkOwnerId = node.id;

            const forkDownstreamActive = ownForkHasDownstream && node.forkConverge !== false;
            node.branches.forEach((track, tIdx) => {
                if (!Array.isArray(track) || track.length === 0) return;
                const trackCol = document.createElement('div');
                trackCol.className = 'mm-fork-column';
                trackCol.dataset.trackIndex = String(tIdx);

                const trackLetter = String.fromCharCode(65 + (tIdx % 26));
                track.forEach((branchNode, bIdx) => {
                    const label = track.length > 1 ? `${trackLetter}${bIdx + 1}` : `支线 ${trackLetter}`;
                    trackCol.appendChild(createBranchDOM(branchNode, node, 1, bIdx, {
                        chainIdx,
                        forkLabel: label,
                        data,
                        renderIndex,
                        hasDownstream: (bIdx < track.length - 1) || forkDownstreamActive
                    }));
                });

                forkRow.appendChild(trackCol);
            });

            // 根节点先分叉，再汇入第一主干阶段；DOM 顺序也必须沿推演方向。
            if (isRoot) {
                branchContainer.insertBefore(forkRow, branchContainer.querySelector(':scope > .mm-children-row'));
            } else {
                branchContainer.appendChild(forkRow);
            }
        }

        return branchContainer;
    }

    // ==========================================
    // 6. SVG 贝塞尔流线引擎：多主链、并行分叉合流与自由合并连线
    // ==========================================

    // SVG 分层合流排版与贝塞尔连线引擎委托至 mindmap-svg.js
    const svgEngine = window.createMindMapSvgEngine({
        getEls,
        getMindMapData,
        getAllMainChains,
        walkAllNodes,
        getLastRenderIndex: () => _lastRenderIndex,
        getZoom: () => currentZoom,
        getSelection: () => ({ selectedNodeId, selectedNodeIds }),
        getInteraction: () => ({
            mergingSourceNodeId,
            mergingSourceNodeIds,
            mergingTargetNodeId,
            mergeMouseX,
            mergeMouseY,
            reparentingSourceNodeId,
            reparentingTargetNodeId,
            reparentMouseX,
            reparentMouseY
        })
    });

    function prepareConvergenceLayouts(data, renderIndex = null) {
        return svgEngine.prepareConvergenceLayouts(data, renderIndex);
    }

    function positionConvergenceLayouts() {
        return svgEngine.positionConvergenceLayouts();
    }

    function scheduleSvgConnectionsUpdate() {
        return svgEngine.scheduleSvgConnectionsUpdate();
    }

    function updateSvgConnections(options = {}) {
        return svgEngine.updateSvgConnections(options);
    }

    function updateInteractivePreviewPaths(providedCanvasRect = null, providedZoom = null) {
        return svgEngine.updateInteractivePreviewPaths(providedCanvasRect, providedZoom);
    }

    function highlightConnections(nodeId) {
        return svgEngine.highlightConnections(nodeId);
    }

    function updateActivePageHighlight() {
        if (!isMindmapOpen) return;
        const curPage = (state.currentPhysicalPage && state.currentPhysicalPage > 0) ? state.currentPhysicalPage : 1;
        const data = getMindMapData();
        const activePage = getActiveMindMapPage(data);
        const activePageVal = activePage?.page ?? null;
        if (
            _lastHighlightedPdfPage === curPage &&
            _lastHighlightedRenderRef === _lastRenderedMindmapRef &&
            _lastHighlightedActivePageVal === activePageVal
        ) {
            return;
        }
        _lastHighlightedPdfPage = curPage;
        _lastHighlightedRenderRef = _lastRenderedMindmapRef;
        _lastHighlightedActivePageVal = activePageVal;

        const pages = getMindMapPages(data);
        const nodeMap = _lastRenderIndex?.nodeMap || null;

        document.querySelectorAll('.mm-page-badge-group').forEach(group => {
            const tabPageId = group.dataset.pageId;
            if (tabPageId) {
                const pageObj = pages.find(p => p && p.id === tabPageId);
                if (pageObj && pageObj.page) {
                    const isCur = (pageObj.page === curPage);
                    group.classList.toggle('is-active-page', isCur);
                    const tab = group.closest('.mm-page-tab');
                    if (tab) tab.classList.toggle('is-reading-page', isCur);
                    const span = group.querySelector('.mm-page-badge span');
                    if (span) {
                        span.textContent = isCur ? `P.${pageObj.page} · 当前` : `P.${pageObj.page}`;
                    }
                }
                return;
            }
            const branch = group.closest('.mm-tree-branch');
            if (!branch) return;
            const nId = branch.dataset.id;
            const node = (nodeMap && nodeMap.get(nId)) || findNodeInTree(data, nId);
            if (node && node.page) {
                const isCur = (node.page === curPage);
                group.classList.toggle('is-active-page', isCur);
                const span = group.querySelector('.mm-page-badge span');
                if (span) {
                    span.textContent = isCur ? `P.${node.page} · 当前` : `P.${node.page}`;
                }
            }
        });

        const els = getEls();
        if (els.bindPageBtn && activePage) {
            els.bindPageBtn.classList.toggle('is-active-page', Boolean(activePage.page && activePage.page === curPage));
        }
    }

    function renderPagesBar(data = null) {
        const els = getEls();
        const d = data || getMindMapData();
        const pages = getMindMapPages(d);
        const activePage = getActiveMindMapPage(d);
        const curReadingPage = (state.currentPhysicalPage && state.currentPhysicalPage > 0) ? state.currentPhysicalPage : 1;

        if (els.bindPageBtn) {
            const boundPage = activePage && activePage.page ? activePage.page : null;
            const isCurPdf = Boolean(boundPage && boundPage === curReadingPage);
            els.bindPageBtn.classList.toggle('is-bound', Boolean(boundPage));
            els.bindPageBtn.classList.toggle('is-active-page', isCurPdf);
            if (els.bindPageText) {
                els.bindPageText.textContent = boundPage ? `P.${boundPage}` : '';
            }
            els.bindPageBtn.title = boundPage
                ? `当前导图页已绑定 PDF 第 ${boundPage} 页（左键打开页设置 · 右键解绑或切换当前阅读页）`
                : '导图页设置与关联页码（点击展开 · 右键一键绑定当前阅读页）';
        }

        if (!els.pagesList) return;
        els.pagesList.innerHTML = '';

        pages.forEach((pageObj, idx) => {
            if (!pageObj) return;
            const isActive = Boolean(activePage && pageObj.id === activePage.id);
            const isCurPdf = Boolean(pageObj.page && pageObj.page === curReadingPage);

            const tab = document.createElement('div');
            tab.className = `mm-page-tab${isActive ? ' is-active' : ''}${isCurPdf ? ' is-reading-page' : ''}`;
            tab.dataset.pageId = pageObj.id;
            tab.setAttribute('role', 'tab');
            tab.setAttribute('aria-selected', String(isActive));
            tab.tabIndex = isActive ? 0 : -1;
            const displayTitle = pageObj.title || `第 ${idx + 1} 页`;
            tab.title = pageObj.page
                ? `${displayTitle} · 已绑定 PDF 第 ${pageObj.page} 页（双击重命名 · 右键更多操作）`
                : `${displayTitle}（双击重命名 · 右键绑定页码或更多操作）`;

            const titleSpan = document.createElement('span');
            titleSpan.className = 'mm-page-tab-title truncate';
            titleSpan.textContent = displayTitle;
            tab.appendChild(titleSpan);

            // 与节点完全一致的 PDF 页码关联徽章组 (.mm-page-badge-group)
            if (pageObj.page) {
                const badgeGroup = document.createElement('div');
                badgeGroup.className = `mm-page-badge-group mm-tab-page-badge ${isCurPdf ? 'is-active-page' : ''}`;
                badgeGroup.dataset.pageId = pageObj.id;

                const pageBadge = document.createElement('button');
                pageBadge.type = 'button';
                pageBadge.className = 'mm-page-badge';
                pageBadge.innerHTML = `<i class="ph-fill ph-book-open-text text-[10px]"></i><span>${isCurPdf ? `P.${pageObj.page} · 当前` : `P.${pageObj.page}`}</span>`;
                pageBadge.title = `点击定位到 PDF 第 ${pageObj.page} 页（右键修改关联页码）`;
                pageBadge.addEventListener('click', (e) => {
                    e.stopPropagation();
                    if (!isActive) {
                        switchMindMapPage(pageObj.id, { locatePdf: true });
                    } else {
                        locatePdfPage(pageObj.page);
                    }
                });
                pageBadge.addEventListener('contextmenu', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    openDockTray('sheet', pageObj.id);
                });

                const clearBtn = document.createElement('button');
                clearBtn.type = 'button';
                clearBtn.className = 'mm-page-clear-btn';
                clearBtn.innerHTML = '<i class="ph ph-x"></i>';
                clearBtn.title = '解除此导图页的 PDF 页码关联';
                clearBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    setMindMapPagePdfPage(pageObj.id, null);
                });

                badgeGroup.appendChild(pageBadge);
                badgeGroup.appendChild(clearBtn);
                tab.appendChild(badgeGroup);
            }

            if (pages.length > 1) {
                const closeBtn = document.createElement('button');
                closeBtn.type = 'button';
                closeBtn.className = 'mm-page-tab-close';
                closeBtn.innerHTML = '<i class="ph ph-x"></i>';
                closeBtn.title = `删除「${displayTitle}」`;
                closeBtn.setAttribute('aria-label', `删除${displayTitle}`);
                closeBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    deleteMindMapPage(pageObj.id);
                });
                tab.appendChild(closeBtn);
            }

            tab.addEventListener('click', (e) => {
                if (e.target.closest('button') || e.target.closest('input')) return;
                if (!isActive) {
                    switchMindMapPage(pageObj.id);
                }
            });

            tab.addEventListener('dblclick', (e) => {
                if (e.target.closest('button') || e.target.closest('.mm-page-badge-group')) return;
                e.stopPropagation();
                startInlineRenamePageTab(pageObj.id, tab);
            });

            tab.addEventListener('contextmenu', (e) => {
                if (e.target.closest('.mm-page-badge-group')) return;
                e.preventDefault();
                e.stopPropagation();
                openDockTray('sheet', pageObj.id);
            });

            tab.addEventListener('keydown', (e) => {
                if (e.target.tagName === 'INPUT') return;
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    e.stopPropagation();
                    if (!isActive) switchMindMapPage(pageObj.id);
                } else if (e.key === 'F2') {
                    e.preventDefault();
                    e.stopPropagation();
                    startInlineRenamePageTab(pageObj.id, tab);
                } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                    e.preventDefault();
                    e.stopPropagation();
                    const nextIdx = (idx + (e.key === 'ArrowRight' ? 1 : pages.length - 1)) % pages.length;
                    const nextPage = pages[nextIdx];
                    if (nextPage) {
                        switchMindMapPage(nextPage.id);
                        els.pagesList.querySelector(`.mm-page-tab[data-page-id="${nextPage.id}"]`)?.focus({ preventScroll: true });
                    }
                }
            });

            els.pagesList.appendChild(tab);
        });

        const activeTabEl = els.pagesList.querySelector('.mm-page-tab.is-active');
        if (activeTabEl && els.pagesList.scrollWidth > els.pagesList.clientWidth) {
            const tabLeft = activeTabEl.offsetLeft;
            const tabRight = tabLeft + activeTabEl.offsetWidth;
            const viewLeft = els.pagesList.scrollLeft;
            const viewRight = viewLeft + els.pagesList.clientWidth;
            if (tabLeft < viewLeft) {
                els.pagesList.scrollLeft = tabLeft;
            } else if (tabRight > viewRight) {
                els.pagesList.scrollLeft = Math.min(tabLeft, tabRight - els.pagesList.clientWidth);
            }
        }
    }

    function renderTree(options = {}) {
        const els = getEls();
        if (!els.treeRoot) return;

        const data = peekMindMapData();
        renderPagesBar(data);
        const chains = getAllMainChains(data);
        const renderIndex = buildRenderIndex(data);
        _lastRenderIndex = renderIndex;
        _lastHighlightedPdfPage = -1;
        const total = renderIndex.total;
        if (selectedNodeId && !renderIndex.nodeMap.has(selectedNodeId)) selectedNodeId = null;
        selectedNodeIds = new Set([...selectedNodeIds].filter(id => renderIndex.nodeMap.has(id)));
        if (selectedNodeId && !selectedNodeIds.has(selectedNodeId)) selectedNodeIds = new Set([selectedNodeId]);
        if (!selectedNodeId) selectedNodeId = [...selectedNodeIds].pop() || null;
        if (mergingSourceNodeId && !renderIndex.nodeMap.has(mergingSourceNodeId)) stopInteractiveMergeMode();
        if (reparentingSourceNodeId && !renderIndex.nodeMap.has(reparentingSourceNodeId)) stopInteractiveReparentMode();
        if (els.nodeCount) {
            const pageCount = getMindMapPages(data).length;
            els.nodeCount.textContent = chains.length > 1 ? `${chains.length}·${total}` : String(total);
            els.nodeCount.title = pageCount > 1
                ? `共 ${pageCount} 页思维导图 · 当前页 ${chains.length} 条主链 · ${total} 个节点`
                : (chains.length > 1 ? `${chains.length} 条主链 · ${total} 个节点` : `${total} 个节点`);
        }

        const hadFocus = !!(document.activeElement && document.activeElement.classList &&
            document.activeElement.classList.contains('mm-card') && els.treeRoot.contains(document.activeElement));

        svgEngine.invalidateLayoutCache();
        const treeFrag = document.createDocumentFragment();
        chains.forEach((chainRoot, idx) => {
            if (chainRoot) {
                treeFrag.appendChild(createBranchDOM(chainRoot, null, 0, null, { chainIdx: idx, data, renderIndex }));
            }
        });
        els.treeRoot.replaceChildren(treeFrag);
        prepareConvergenceLayouts(data, renderIndex);
        updateSelectionTools();

        // 新导图只有根节点时给出轻量上手引导，添加首个节点后自动消失
        if (total === 1 && els.treeRoot.firstElementChild) {
            const guide = document.createElement('div');
            guide.className = 'mm-empty-guide';
            guide.innerHTML = '<p>点选根节点后：</p>'
                + '<div><kbd>Enter</kbd><span>向下推进主链阶段</span></div>'
                + '<div><kbd>Tab</kbd><span>向右展开分支或新主链</span></div>'
                + '<div><kbd>操作台</kbd><span>底部集中管理角色 · 页码 · 连线</span></div>';
            els.treeRoot.firstElementChild.appendChild(guide);
        }

        // 整树重建后把键盘焦点还给选中节点，保证快捷键连续可用
        if (hadFocus && selectedNodeId) {
            const card = els.treeRoot.querySelector(`.mm-card[data-id="${selectedNodeId}"]`);
            if (card) card.focus({ preventScroll: true });
        }

        _mindmapDomDirty = false;
        _lastRenderedMindmapRef = data;
        _lastRenderedActivePageId = data.activePageId;

        // 同步应用当前画布变换并单次绘制 SVG 流线（复用刚完成的合流定位与索引）
        applyTransform(data);
        if (!options.skipSvg) {
            updateSvgConnections({ data, renderIndex, skipConvergencePosition: true });
        }
        window.ExtendedScreen?.notifyMindmapChanged?.('render');
    }

    // ==========================================
    // 6. 独立缩放、自由平移与居中视野 (Transform 2D 引擎)
    // ==========================================

    function applyTransform(dataArg = null) {
        const els = getEls();
        if (!els.canvas) return;
        els.canvas.style.transform = `translate3d(${panX}px, ${panY}px, 0) scale(${currentZoom})`;
        if (els.viewport) {
            const bgX = ((panX % 22) + 22) % 22;
            const bgY = ((panY % 22) + 22) % 22;
            els.viewport.style.backgroundPosition = `${bgX}px ${bgY}px`;
        }
        if (els.zoomVal) {
            const zoomText = `${Math.round(currentZoom * 100)}%`;
            if (els.zoomVal.textContent !== zoomText) {
                els.zoomVal.textContent = zoomText;
            }
        }
        const d = dataArg || state.annotations?.['mindmap'];
        let activePage = null;
        if (d && Array.isArray(d.pages)) {
            if (_lastNormalizedActivePage && _lastNormalizedActivePage.id === d.activePageId) {
                activePage = _lastNormalizedActivePage;
            } else {
                activePage = d.pages.find(p => p && p.id === d.activePageId) || d.pages[0] || null;
            }
        }
        if (activePage) {
            // 运行期平移/缩放仅写入内存视口缓存，不直接回写 state.annotations['mindmap']，
            // 避免异步保存期间用户浏览平移被误判为数据未保存。
            pageViewportCache.set(activePage.id, { panX, panY, zoom: currentZoom });
        }
        window.ExtendedScreen?.notifyMindmapChanged?.('transform');
    }

    function applyZoom(scale) {
        const els = getEls();
        const vpW = els.viewport ? els.viewport.clientWidth : 380;
        const vpH = els.viewport ? els.viewport.clientHeight : 600;
        zoomAt(scale, vpW / 2, vpH / 3);
    }

    function zoomAt(targetZoom, originX, originY) {
        const newZoom = Math.min(2.5, Math.max(0.35, Math.round(targetZoom * 100) / 100));
        if (Math.abs(newZoom - currentZoom) < 0.001) return;

        const ratio = newZoom / currentZoom;
        panX = Math.round(originX - (originX - panX) * ratio);
        panY = Math.round(originY - (originY - panY) * ratio);
        currentZoom = newZoom;
        applyTransform();
    }

    function setZoomDelta(delta) {
        applyZoom(currentZoom + delta);
    }

    function centerView(smooth = true, autoFit = false, options = {}) {
        const els = getEls();
        if (!els.viewport || !els.canvas || !els.treeRoot) return;

        const vpW = els.viewport.clientWidth || 380;
        const vpH = els.viewport.clientHeight || 600;

        const treeW = els.treeRoot.offsetWidth || (els.treeRoot.firstElementChild ? els.treeRoot.firstElementChild.offsetWidth : 260);
        const treeH = els.treeRoot.offsetHeight || (els.treeRoot.firstElementChild ? els.treeRoot.firstElementChild.offsetHeight : 300);

        if (autoFit && treeW > 0 && treeH > 0) {
            const fitW = (vpW - 48) / treeW;
            const fitH = (vpH - 96) / treeH;
            const targetZoom = Math.min(1.0, Math.max(0.35, Math.min(fitW, fitH)));
            currentZoom = Math.round(targetZoom * 100) / 100;
        }

        // 窄侧栏装不下整图时从主链起点显示，保留向右平移查看细节的空间。
        panX = Math.max(24, Math.round((vpW - treeW * currentZoom) / 2));
        panY = Math.max(24, Math.round((vpH - treeH * currentZoom) / 7));

        if (smooth) {
            els.canvas.style.transition = 'transform 0.28s cubic-bezier(0.16, 1, 0.3, 1)';
            applyTransform();
            setTimeout(() => {
                if (els.canvas) els.canvas.style.transition = '';
                const svg = els.svgCanvas || document.getElementById('mindmap-svg-canvas');
                if (!options.skipSvg && (!svg || svg.childElementCount <= 1)) {
                    updateSvgConnections();
                }
            }, 300);
        } else {
            els.canvas.style.transition = '';
            applyTransform();
            if (!options.skipSvg) {
                updateSvgConnections();
            }
        }
    }

    function ensureNodeVisible(card) {
        const els = getEls();
        if (!els.viewport || !card) return;
        const cardRect = card.getBoundingClientRect();
        const vpRect = els.viewport.getBoundingClientRect();
        const pad = 24;
        const padBottom = 68;

        let deltaX = 0;
        let deltaY = 0;

        if (cardRect.left < vpRect.left + pad) {
            deltaX = (vpRect.left + pad) - cardRect.left;
        } else if (cardRect.right > vpRect.right - pad) {
            deltaX = (vpRect.right - pad) - cardRect.right;
        }

        if (cardRect.top < vpRect.top + pad) {
            deltaY = (vpRect.top + pad) - cardRect.top;
        } else if (cardRect.bottom > vpRect.bottom - padBottom) {
            deltaY = (vpRect.bottom - padBottom) - cardRect.bottom;
        }

        if (deltaX !== 0 || deltaY !== 0) {
            panX += Math.round(deltaX);
            panY += Math.round(deltaY);
            applyTransform();
        }
    }

    function updateCanvasCursor() {
        const els = getEls();
        if (!els.viewport) return;
        const handActive = Boolean(isSpaceDown || window.__readerGlobalSpaceDown || (typeof state !== 'undefined' && state.isHandToolActive));
        if (isPanning && (didPanMove || isHandPanSession)) {
            els.viewport.classList.add('is-panning');
            els.viewport.classList.remove('can-grab');
        } else if (handActive) {
            els.viewport.classList.remove('is-panning');
            els.viewport.classList.add('can-grab');
        } else {
            els.viewport.classList.remove('is-panning', 'can-grab');
        }
    }

    // 树状键盘导航 (↑父级/上一节点, ↓下一节点/分叉, ←上一主链/兄弟, →下一主链/侧向细节)
    function handleTreeNavigation(key) {
        if (!selectedNodeId) return false;
        const data = getMindMapData();
        const chains = getAllMainChains(data);
        const currNode = findNodeInTree(data, selectedNodeId);
        if (!currNode) return false;

        const res = findParentAndList(data, selectedNodeId);

        if (key === 'ArrowUp') {
            if (res && res.list && res.index > 0) {
                selectNode(res.list[res.index - 1].id, true);
                return true;
            }
            if (res && res.parent) {
                selectNode(res.parent.id, true);
                return true;
            }
        } else if (key === 'ArrowDown') {
            if (res && res.list && res.index < res.list.length - 1) {
                selectNode(res.list[res.index + 1].id, true);
                return true;
            }
            if (Array.isArray(currNode.branches) && currNode.branches.length > 0 && currNode.branches[0].length > 0) {
                selectNode(currNode.branches[0][0].id, true);
                return true;
            }
            if (currNode.children && currNode.children.length > 0 && !currNode.collapsed) {
                selectNode(currNode.children[0].id, true);
                return true;
            }
        } else if (key === 'ArrowLeft') {
            const rootIdx = chains.findIndex(r => r && r.id === selectedNodeId);
            if (rootIdx > 0) {
                selectNode(chains[rootIdx - 1].id, true);
                return true;
            }
            if (res && res.isForkTrack && res.parent && Array.isArray(res.parent.branches)) {
                if (res.trackIndex > 0 && res.parent.branches[res.trackIndex - 1].length > 0) {
                    selectNode(res.parent.branches[res.trackIndex - 1][0].id, true);
                    return true;
                }
            }
            if (res && res.parent) {
                selectNode(res.parent.id, true);
                return true;
            }
        } else if (key === 'ArrowRight') {
            const rootIdx = chains.findIndex(r => r && r.id === selectedNodeId);
            if (rootIdx !== -1 && rootIdx < chains.length - 1) {
                selectNode(chains[rootIdx + 1].id, true);
                return true;
            }
            if (res && res.isForkTrack && res.parent && Array.isArray(res.parent.branches)) {
                if (res.trackIndex < res.parent.branches.length - 1 && res.parent.branches[res.trackIndex + 1].length > 0) {
                    selectNode(res.parent.branches[res.trackIndex + 1][0].id, true);
                    return true;
                }
            }
            if (currNode.children && currNode.children.length > 0 && !currNode.collapsed) {
                selectNode(currNode.children[0].id, true);
                return true;
            }
        }
        return false;
    }

    function updateSelectionTools() {
        const count = selectedNodeIds.size || (selectedNodeId ? 1 : 0);
        const label = document.getElementById('mindmap-selection-label');
        if (label) label.textContent = count ? `已选 ${count} 项` : '点选节点开始编辑';
        renderCommandDock();
    }

    function clearMindMapSelectionUI() {
        selectedNodeId = null;
        selectedNodeIds.clear();
        document.querySelectorAll('.mm-card.selected').forEach(c => c.classList.remove('selected', 'is-multi-selected'));
        document.querySelectorAll('.mm-tree-branch.is-selected-branch').forEach(b => b.classList.remove('is-selected-branch'));
        document.querySelectorAll('.mm-card-wrapper.is-selected-wrapper').forEach(w => w.classList.remove('is-selected-wrapper'));
        highlightConnections(null);
        updateSelectionTools();
    }

    function selectNode(nodeId, scrollIntoView = true, isMulti = false) {
        if (!nodeId) {
            clearMindMapSelectionUI();
            return;
        }

        if (isMulti) {
            if (selectedNodeIds.has(nodeId)) {
                selectedNodeIds.delete(nodeId);
                const lastId = Array.from(selectedNodeIds).pop();
                selectedNodeId = lastId || null;
            } else {
                selectedNodeIds.add(nodeId);
                selectedNodeId = nodeId;
            }
        } else {
            selectedNodeIds.clear();
            selectedNodeIds.add(nodeId);
            selectedNodeId = nodeId;
        }

        document.querySelectorAll('.mm-card.selected').forEach(c => c.classList.remove('selected', 'is-multi-selected'));
        document.querySelectorAll('.mm-tree-branch.is-selected-branch').forEach(b => b.classList.remove('is-selected-branch'));
        document.querySelectorAll('.mm-card-wrapper.is-selected-wrapper').forEach(w => w.classList.remove('is-selected-wrapper'));

        selectedNodeIds.forEach(id => {
            const branchEl = document.querySelector(`.mm-tree-branch[data-id="${id}"]`);
            if (branchEl) {
                branchEl.classList.add('is-selected-branch');
                const wrapper = branchEl.querySelector(':scope > .mm-card-wrapper');
                if (wrapper) wrapper.classList.add('is-selected-wrapper');
                const card = branchEl.querySelector(':scope > .mm-card-wrapper > .mm-card');
                if (card) {
                    card.classList.add('selected');
                    if (selectedNodeIds.size > 1) {
                        card.classList.add('is-multi-selected');
                    }
                }
            }
        });

        highlightConnections(selectedNodeId);
        updateSelectionTools();

        if (scrollIntoView && selectedNodeId) {
            const card = document.querySelector(`.mm-card[data-id="${selectedNodeId}"]`);
            if (card) {
                ensureNodeVisible(card);
            }
        }
    }

    // ==========================================
    // 7. 面板展开/收起与拖拽调宽
    // ==========================================

    function setLoading(loading) {
        // 占位图与文档中的实际节点没有相同的 ID，不允许在恢复期间提交整棵占位树。
        const els = getEls();
        const status = document.getElementById('mindmap-loading');
        if (status) status.hidden = !loading;
        els.panel?.setAttribute('aria-busy', String(loading));
        for (const area of [els.viewport, els.pagesBar, els.panel?.querySelector('.mm-view-group')]) {
            if (area) area.inert = loading;
        }
    }

    let releaseTreeTimer;
    function releaseHiddenTree() {
        if (isMindmapOpen) return;
        const els = getEls();
        _mindmapDomDirty = true;
        _lastRenderedMindmapRef = _lastHighlightedRenderRef = _lastRenderIndex = null;
        svgEngine.resetConvergenceLayouts();
        els.dockTray?.replaceChildren();
        els.dockBar?.replaceChildren();
        els.treeRoot?.replaceChildren();
        els.svgCanvas?.querySelectorAll('path, g.mm-dynamic')?.forEach(n => n.remove());
        els.pagesList?.replaceChildren();
    }

    function getAttachedOffset() {
        return (isMindmapOpen && isAttachedMode) ? attachedWidth : 0;
    }

    function ensureAttachedRail() {
        if (attachedRail && attachedRail.isConnected) return attachedRail;
        const viewer = document.getElementById('viewer-container');
        if (!viewer) return null;
        let rail = document.getElementById('mindmap-attached-rail');
        if (!rail) {
            rail = document.createElement('div');
            rail.id = 'mindmap-attached-rail';
            rail.className = 'mindmap-attached-rail';
            const pagesEl = document.getElementById('pages-container');
            if (pagesEl && pagesEl.parentElement === viewer) {
                viewer.insertBefore(rail, pagesEl);
            } else {
                viewer.appendChild(rail);
            }
        }
        attachedRail = rail;
        if (!attachedResizeObserver && typeof ResizeObserver === 'function') {
            attachedResizeObserver = new ResizeObserver(() => {
                if (isMindmapOpen && isAttachedMode) syncAttachedRailLayout();
            });
            attachedResizeObserver.observe(viewer);
        }
        return rail;
    }

    function updateAttachButtonUI() {
        const els = getEls();
        if (els.attachBtn) {
            els.attachBtn.classList.toggle('is-active', isAttachedMode);
            els.attachBtn.setAttribute('aria-pressed', String(isAttachedMode));
            els.attachBtn.title = isAttachedMode
                ? '已贴附在 PDF 左侧（点击恢复为独立侧栏）'
                : '贴附到 PDF 页面左侧（像无界草稿本一样扩展同一画布，便于副屏跨屏操作）';
        }
        if (els.phoneBtn) {
            els.phoneBtn.hidden = !isAttachedMode;
        }
    }

    function syncAttachedRailLayout() {
        const els = getEls();
        if (!els.panel) return;
        const active = isMindmapOpen && isAttachedMode;
        document.body.classList.toggle('mindmap-attached', active);
        els.panel.classList.toggle('mm-attached', active);
        updateAttachButtonUI();
        if (!active) {
            if (attachedRail) attachedRail.hidden = true;
            return;
        }
        const viewer = document.getElementById('viewer-container');
        const pagesEl = document.getElementById('pages-container');
        const rail = ensureAttachedRail();
        if (!viewer || !rail) return;
        rail.hidden = false;
        if (els.panel.parentElement !== rail) {
            rail.appendChild(els.panel);
        }
        const pagesOffsetLeft = pagesEl ? pagesEl.offsetLeft : 0;
        const pagesOffsetTop = pagesEl ? pagesEl.offsetTop : 0;
        const curPage = Math.max(1, Math.min(state.pageDimensions?.length || 1, state.currentPhysicalPage || 1));
        const pdfLeft = (typeof window.pdfPageLeft === 'function' && state.pdfDoc && state.pageDimensions?.length)
            ? window.pdfPageLeft(curPage)
            : attachedWidth;
        const railLeft = pagesOffsetLeft + Math.max(0, pdfLeft - attachedWidth);
        const panelH = Math.max(360, viewer.clientHeight - 28);
        const railH = Math.max(pagesEl ? pagesEl.offsetHeight : 0, panelH + 32, viewer.clientHeight - pagesOffsetTop);
        rail.style.left = `${Math.round(railLeft)}px`;
        rail.style.top = `${Math.round(pagesOffsetTop)}px`;
        rail.style.width = `${Math.round(attachedWidth)}px`;
        rail.style.height = `${Math.round(railH)}px`;
        els.panel.style.width = '';
        els.panel.style.setProperty('--mm-attached-height', `${Math.round(panelH)}px`);
        window.ExtendedScreen?.onMindmapLayoutChange?.();
    }

    function applyPanelHost(skipScroll = false) {
        const els = getEls();
        if (!els.panel) return;
        if (!originalPanelParent) {
            originalPanelParent = els.panel.parentElement;
            originalPanelNextSibling = els.panel.nextSibling;
        }
        const viewer = document.getElementById('viewer-container');
        if (isMindmapOpen && isAttachedMode) {
            const rail = ensureAttachedRail();
            if (rail && els.panel.parentElement !== rail) {
                rail.appendChild(els.panel);
            }
            document.body.classList.add('mindmap-attached');
            els.panel.classList.add('mm-attached');
            els.panel.style.width = '';
            if (typeof window.layoutPdfWindow === 'function' && state.pdfDoc) {
                window.layoutPdfWindow();
            }
            syncAttachedRailLayout();
            if (!skipScroll && viewer) {
                const curPage = Math.max(1, Math.min(state.pageDimensions?.length || 1, state.currentPhysicalPage || 1));
                const dim = state.pageDimensions?.[curPage - 1];
                const pageW = dim ? dim.width * (state.scale || 1) : 600;
                const pagesEl = document.getElementById('pages-container');
                const pagesOffsetLeft = pagesEl ? pagesEl.offsetLeft : 0;
                const pdfLeft = (typeof window.pdfPageLeft === 'function' && state.pdfDoc)
                    ? window.pdfPageLeft(curPage)
                    : attachedWidth;
                const peek = Math.min(attachedWidth, Math.max(180, Math.round((viewer.clientWidth - pageW) / 2)));
                const targetScroll = Math.max(0, Math.round(pagesOffsetLeft + pdfLeft - peek));
                requestAnimationFrame(() => {
                    try { viewer.scrollTo({ left: targetScroll, behavior: 'smooth' }); }
                    catch (_) { viewer.scrollLeft = targetScroll; }
                });
            }
        } else {
            document.body.classList.remove('mindmap-attached');
            els.panel.classList.remove('mm-attached');
            if (attachedRail) attachedRail.hidden = true;
            if (originalPanelParent && els.panel.parentElement !== originalPanelParent) {
                if (originalPanelNextSibling && originalPanelNextSibling.parentElement === originalPanelParent) {
                    originalPanelParent.insertBefore(els.panel, originalPanelNextSibling);
                } else {
                    originalPanelParent.appendChild(els.panel);
                }
            }
            const savedSidebarW = parseInt(localStorage.getItem('reader_mindmap_width') || '', 10);
            els.panel.style.width = (savedSidebarW >= 280 && savedSidebarW <= 860) ? `${savedSidebarW}px` : '400px';
            if (typeof window.layoutPdfWindow === 'function' && state.pdfDoc) {
                window.layoutPdfWindow();
            }
            if (!skipScroll && viewer && viewer.scrollLeft > 0 && !document.body.classList.contains('show-sidecars')) {
                requestAnimationFrame(() => {
                    try { viewer.scrollTo({ left: 0, behavior: 'smooth' }); }
                    catch (_) { viewer.scrollLeft = 0; }
                });
            }
        }
        updateAttachButtonUI();
    }

    function setAttachedMode(nextAttached, options = {}) {
        const target = !!nextAttached;
        if (isAttachedMode === target && (isMindmapOpen ? document.body.classList.contains('mindmap-attached') === target : true)) {
            updateAttachButtonUI();
            return;
        }
        isAttachedMode = target;
        if (options.persist !== false) {
            try { localStorage.setItem('reader_mindmap_attached', isAttachedMode ? '1' : '0'); } catch (_) {}
        }
        if (isMindmapOpen) {
            applyPanelHost(!!options.skipScroll);
            requestAnimationFrame(() => {
                updateSvgConnections();
                window.ExtendedScreen?.onMindmapLayoutChange?.();
                window.ExtendedScreen?.notifyMindmapChanged?.('attach');
            });
        } else {
            updateAttachButtonUI();
        }
    }

    function toggleMindmap(forceOpen = null) {
        const targetState = forceOpen !== null ? forceOpen : !isMindmapOpen;
        if (isMindmapOpen === targetState) return;

        clearTimeout(releaseTreeTimer);
        if (!targetState) commitActiveEdit();
        isMindmapOpen = targetState;
        const els = getEls();
        if (!els.panel || !els.btn) return;

        if (isMindmapOpen) {
            els.panel.classList.remove('hidden');
            els.btn.classList.add('text-blue-600', 'bg-blue-50');
            els.btn.classList.remove('text-gray-600');
            applyPanelHost(false);
            if (state.annotationsLoading) return;
            const data = getMindMapData();
            const needsRender = _mindmapDomDirty ||
                _lastRenderedMindmapRef !== data ||
                _lastRenderedActivePageId !== data.activePageId ||
                !els.treeRoot ||
                els.treeRoot.childElementCount === 0;
            if (needsRender) {
                renderTree({ skipSvg: true });
                centerView(false, true, { skipSvg: true });
                updateSvgConnections({ data });
            } else {
                centerView(false, true, { skipSvg: true });
                updateActivePageHighlight();
            }
            window.ExtendedScreen?.onMindmapLayoutChange?.();
            window.ExtendedScreen?.notifyMindmapChanged?.('open');
        } else {
            window.blurReaderFocusWithin?.(els.panel);
            els.panel.classList.add('hidden');
            els.btn.classList.remove('text-blue-600', 'bg-blue-50');
            els.btn.classList.add('text-gray-600');
            applyPanelHost(false);
            resetPanGesture();
            stopInteractiveMergeMode();
            stopInteractiveReparentMode();
            closeAllPopovers();
            window.ExtendedScreen?.onMindmapLayoutChange?.();
            releaseTreeTimer = setTimeout(releaseHiddenTree, 30000);
        }
    }

    function initResizer() {
        const els = getEls();
        if (!els.resizer || !els.panel) return;

        const savedWidth = localStorage.getItem('reader_mindmap_width');
        if (savedWidth) {
            const w = parseInt(savedWidth, 10);
            if (w >= 280 && w <= 860 && !isAttachedMode) {
                els.panel.style.width = `${w}px`;
            }
        }
        updateAttachButtonUI();

        let isDragging = false;
        let resizerPointerId = null;
        let startX = 0;
        let startWidth = 0;
        let pendingWidth = null;
        let resizerRaf = 0;

        const applyWidthLive = (w) => {
            if (isAttachedMode) {
                attachedWidth = w;
                if (typeof window.layoutPdfWindow === 'function' && state.pdfDoc) {
                    window.layoutPdfWindow(true);
                } else {
                    syncAttachedRailLayout();
                }
            } else {
                els.panel.style.width = `${w}px`;
            }
        };

        const finishResize = (e) => {
            if (!isDragging) return;
            if (e && e.pointerId !== undefined && resizerPointerId !== null && e.pointerId !== resizerPointerId) return;
            const pid = resizerPointerId;
            isDragging = false;
            resizerPointerId = null;
            if (resizerRaf) {
                cancelAnimationFrame(resizerRaf);
                resizerRaf = 0;
            }
            if (pendingWidth !== null) {
                applyWidthLive(pendingWidth);
                pendingWidth = null;
            }
            document.body.style.cursor = '';
            document.body.style.userSelect = '';
            if (pid !== null && els.resizer.hasPointerCapture?.(pid)) {
                try { els.resizer.releasePointerCapture(pid); } catch (_) {}
            }
            if (isAttachedMode) {
                try { localStorage.setItem('reader_mindmap_attached_width', String(Math.round(attachedWidth))); } catch (_) {}
                if (typeof window.layoutPdfWindow === 'function' && state.pdfDoc) window.layoutPdfWindow();
            } else {
                localStorage.setItem('reader_mindmap_width', els.panel.offsetWidth);
            }
            updateSvgConnections();
            window.ExtendedScreen?.notifyMindmapChanged?.('resize');
        };

        els.resizer.addEventListener('pointerdown', (e) => {
            if (e.button !== 0) return;
            isDragging = true;
            resizerPointerId = e.pointerId;
            startX = e.clientX;
            startWidth = isAttachedMode ? attachedWidth : els.panel.offsetWidth;
            pendingWidth = null;
            document.body.style.cursor = 'col-resize';
            document.body.style.userSelect = 'none';
            try { els.resizer.setPointerCapture(e.pointerId); } catch (_) {}
            e.preventDefault();
        });

        els.resizer.addEventListener('pointermove', (e) => {
            if (!isDragging || (resizerPointerId !== null && e.pointerId !== resizerPointerId)) return;
            if (!(e.buttons & 1)) { finishResize(e); return; }
            const minW = isAttachedMode ? 320 : 280;
            const maxW = isAttachedMode ? 1200 : 860;
            pendingWidth = Math.min(maxW, Math.max(minW, startWidth + (e.clientX - startX)));
            if (!resizerRaf) {
                resizerRaf = requestAnimationFrame(() => {
                    resizerRaf = 0;
                    if (pendingWidth !== null) {
                        applyWidthLive(pendingWidth);
                        pendingWidth = null;
                    }
                });
            }
        });

        for (const evt of ['pointerup', 'pointercancel', 'lostpointercapture']) {
            els.resizer.addEventListener(evt, finishResize);
        }
        window.addEventListener('blur', () => finishResize());
    }

    // ==========================================
    // 8. 滚轮隔离与自由拖拽平移
    // ==========================================

    function setupEventListeners() {
        const els = getEls();

        // 按钮事件
        if (els.btn) {
            els.btn.addEventListener('click', (e) => {
                e.stopPropagation();
                toggleMindmap();
            });
        }
        if (els.closeBtn) {
            els.closeBtn.addEventListener('click', () => toggleMindmap(false));
        }
        if (els.shortcutBtn) {
            els.shortcutBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                toggleMindmap(false);
            });
        }
        if (els.centerBtn) {
            els.centerBtn.addEventListener('click', () => centerView(true, false));
            els.centerBtn.addEventListener('dblclick', () => centerView(true, true));
        }
        if (els.zoomIn) {
            els.zoomIn.addEventListener('click', () => setZoomDelta(0.1));
        }
        if (els.zoomOut) {
            els.zoomOut.addEventListener('click', () => setZoomDelta(-0.1));
        }
        if (els.zoomVal) {
            els.zoomVal.addEventListener('click', () => applyZoom(1.0));
        }
        if (els.toggleAllBtn) {
            els.toggleAllBtn.addEventListener('click', () => {
                toggleAllNodes(null);
            });
        }
        if (els.attachBtn) {
            els.attachBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                setAttachedMode(!isAttachedMode);
            });
        }
        if (els.panel) {
            els.panel.addEventListener('input', () => {
                window.ExtendedScreen?.notifyMindmapChanged?.('input');
            }, true);
        }
        if (els.addPageBtn) {
            els.addPageBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                addMindMapPage();
            });
            els.addPageBtn.addEventListener('contextmenu', (e) => {
                e.preventDefault();
                e.stopPropagation();
                const curPage = (state.currentPhysicalPage && state.currentPhysicalPage > 0) ? state.currentPhysicalPage : 1;
                addMindMapPage({ page: curPage });
            });
        }
        if (els.bindPageBtn) {
            els.bindPageBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                const activePage = getActiveMindMapPage();
                if (activePage) {
                    toggleDockTray('sheet', activePage.id);
                }
            });
            els.bindPageBtn.addEventListener('contextmenu', (e) => {
                e.preventDefault();
                e.stopPropagation();
                const activePage = getActiveMindMapPage();
                if (!activePage) return;
                const curPage = (state.currentPhysicalPage && state.currentPhysicalPage > 0) ? state.currentPhysicalPage : 1;
                setMindMapPagePdfPage(activePage.id, activePage.page === curPage ? null : curPage);
            });
        }
        if (els.pagesList) {
            els.pagesList.addEventListener('wheel', (e) => {
                e.stopPropagation();
                if (els.pagesList.scrollWidth > els.pagesList.clientWidth) {
                    e.preventDefault();
                    els.pagesList.scrollLeft += (e.deltaY || e.deltaX);
                }
            }, { passive: false });
        }

        if (els.dockTray) {
            els.dockTray.addEventListener('keydown', (e) => {
                if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    closeDockTray();
                    refocusSelectedCard();
                    return;
                }
                const tab = e.target.closest?.('[role="tab"][data-mode]');
                if (tab && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
                    e.preventDefault();
                    e.stopPropagation();
                    const tabs = [...els.dockTray.querySelectorAll('[role="tab"][data-mode]')];
                    if (tabs.length > 0) {
                        const next = tabs[(tabs.indexOf(tab) + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
                        next?.click();
                        next?.focus({ preventScroll: true });
                    }
                }
            });
        }

        // 核心滚轮隔离与缩放：导图区域滚轮绝对不影响底层 PDF
        if (els.viewport) {
            els.viewport.tabIndex = -1;
            els.viewport.style.outline = 'none';

            // overflow:hidden 的视口仍可能被 focus()/选字悄悄滚动，导致平移坐标错位；始终归零
            els.viewport.addEventListener('scroll', () => {
                if (els.viewport.scrollTop || els.viewport.scrollLeft) {
                    els.viewport.scrollTop = 0;
                    els.viewport.scrollLeft = 0;
                }
            });

            // 在导图面板外点击时释放导图键盘焦点，避免 Delete/Enter/方向键等误作用于导图节点
            window.addEventListener('mousedown', (e) => {
                suppressPanClick = false;
                const panel = getEls().panel;
                if (!panel || panel.contains(e.target) || e.target?.closest?.('.latex-live-preview, .mm-offscreen-editor-dock, #note-typo-popover')) return;
                if (mergingSourceNodeId) {
                    stopInteractiveMergeMode();
                }
                if (reparentingSourceNodeId) {
                    stopInteractiveReparentMode();
                }
                if (activeDockTray) {
                    closeDockTray();
                }
                const ae = document.activeElement;
                if (ae && (panel.contains(ae) || ae.closest?.('.mm-offscreen-editor-dock'))) {
                    ae.blur?.();
                }
            }, { capture: true });

            // 右键与主阅读器一致支持全域无遮挡拖拽平移；原地右击取消交互态或安静选中卡片，不弹出右键菜单
            els.viewport.addEventListener('contextmenu', (e) => {
                if (e.target.closest('.mm-inline-editor')) {
                    e.stopPropagation();
                    return;
                }
                if (e.target.closest('#mm-command-dock')) {
                    if (e.target.tagName === 'INPUT') {
                        e.stopPropagation();
                        return;
                    }
                    e.preventDefault();
                    e.stopPropagation();
                    return;
                }
                e.preventDefault();
                e.stopPropagation();
                if (rightPanMoved) {
                    rightPanMoved = false;
                    return;
                }
                if (mergingSourceNodeId) {
                    stopInteractiveMergeMode();
                    return;
                }
                if (reparentingSourceNodeId) {
                    stopInteractiveReparentMode();
                    return;
                }
                const cardEl = e.target.closest('.mm-card');
                if (cardEl && cardEl.dataset.id && !selectedNodeIds.has(cardEl.dataset.id)) {
                    activeDockTray = null;
                    activeSheetTargetId = null;
                    selectNode(cardEl.dataset.id, false);
                }
            });

            els.viewport.addEventListener('wheel', (e) => {
                e.stopPropagation(); // 严格阻断向主阅读器冒泡
                if (e.target.closest('#mm-command-dock')) {
                    if (!e.ctrlKey && !e.metaKey) {
                        const listScrollable = e.target.closest('.mm-connect-list');
                        if (listScrollable && listScrollable.scrollHeight > listScrollable.clientHeight) {
                            return;
                        }
                    }
                    e.preventDefault();
                    return;
                }
                if (e.ctrlKey || e.metaKey) {
                    e.preventDefault();
                    const rect = els.viewport.getBoundingClientRect();
                    const mouseX = e.clientX - rect.left;
                    const mouseY = e.clientY - rect.top;
                    const rawDelta = Math.max(-120, Math.min(120, e.deltaY));
                    const factor = Math.abs(e.deltaY) < 40
                        ? Math.exp(-rawDelta * 0.008)
                        : (e.deltaY < 0 ? 1.1 : 0.9);
                    zoomAt(currentZoom * factor, mouseX, mouseY);
                } else {
                    // 若光标悬停在横向可滚动的公式/节点正文上方，且用户正在横向滚动，优先由该节点横向滚动
                    const delta = (Math.abs(e.deltaX) > Math.abs(e.deltaY)) ? e.deltaX : (e.shiftKey ? e.deltaY : 0);
                    if (delta !== 0) {
                        const scrollable = e.target.closest('.mm-card-body, .katex-display, .katex');
                        if (scrollable && scrollable.scrollWidth > scrollable.clientWidth) {
                            const canScrollLeft = scrollable.scrollLeft > 0;
                            const canScrollRight = scrollable.scrollLeft < (scrollable.scrollWidth - scrollable.clientWidth - 1);
                            if ((delta < 0 && canScrollLeft) || (delta > 0 && canScrollRight)) {
                                scrollable.scrollLeft += delta;
                                e.preventDefault();
                                return;
                            }
                        }
                    }
                    e.preventDefault();
                    if (e.shiftKey) {
                        panX -= (e.deltaY || e.deltaX);
                    } else {
                        panY -= e.deltaY;
                        if (e.deltaX) panX -= e.deltaX;
                    }
                    applyTransform();
                }
            }, { passive: false });

            window.addEventListener('mouseup', (e) => {
                if (pendingCardDrag) {
                    const drag = pendingCardDrag;
                    const srcId = drag.node?.id || draggingNodeId;
                    const dstId = drag.dropNodeId;
                    const mode = drag.dropMode;
                    const wasActive = drag.active;
                    clearPendingCardDrag(false);
                    if (wasActive && srcId && dstId && srcId !== dstId) {
                        const data = getMindMapData();
                        const dragSrcNode = findNodeInTree(data, srcId);
                        if (!(dragSrcNode && isNodeInSubtree(dragSrcNode, dstId))) {
                            if (e.shiftKey || mode === 'merge') {
                                toggleMergeLink(srcId, dstId);
                            } else if (mode === 'child') {
                                reparentNode(srcId, dstId);
                            } else if (mode === 'before' || mode === 'after') {
                                moveNodeRelative(srcId, dstId, mode);
                            }
                        }
                    }
                    if (wasActive) {
                        window.ExtendedScreen?.notifyMindmapChanged?.();
                        setTimeout(() => { suppressCardDragClick = false; }, 0);
                    }
                }
            });
            window.addEventListener('pointercancel', () => clearPendingCardDrag(true));
            window.addEventListener('blur', () => clearPendingCardDrag(true));
            window.addEventListener('keydown', (e) => {
                if (e.key === 'Escape' && pendingCardDrag?.active) {
                    clearPendingCardDrag(true);
                }
            }, true);

            // 视口平移（支持空白画布直接左键拖拽、全域右键拖拽、中键拖拽与空格抓手模式）
            els.viewport.addEventListener('mousedown', (e) => {
                if (e.target.closest('#mm-command-dock') || e.target.closest('.mm-inline-editor')) return;

                const isMiddle = (e.button === 1);
                const isLeft = (e.button === 0);
                const isRight = (e.button === 2);
                const isOverCard = !!e.target.closest('.mm-card');
                const isOverButton = !!e.target.closest('button');

                if (!isOverCard && !isOverButton && els.panel && !els.panel.contains(document.activeElement)) {
                    els.viewport.focus?.({ preventScroll: true });
                }

                // 右键拖拽平移支持（与全局主阅读器右键拖屏交互完全统一）
                if (isRight && !isOverButton) {
                    isRightMouseDown = true;
                    rightPanMoved = false;
                    startPanX = e.clientX;
                    startPanY = e.clientY;
                    panStartX = panX;
                    panStartY = panY;
                    return;
                }

                // 允许在画布空白处直接左键拖拽平移，或按住空格/抓手工具/中键在任意位置拖拽平移
                const handActive = Boolean(isSpaceDown || window.__readerGlobalSpaceDown || (typeof state !== 'undefined' && state.isHandToolActive));
                if (isMiddle || (isLeft && (!isOverCard && !isOverButton || (handActive && !isOverButton)))) {
                    isPanning = true;
                    isHandPanSession = Boolean(isMiddle || handActive);
                    didPanMove = false;
                    suppressPanClick = isHandPanSession;
                    startPanX = e.clientX;
                    startPanY = e.clientY;
                    panStartX = panX;
                    panStartY = panY;
                    updateCanvasCursor();
                    if (isMiddle || handActive) e.preventDefault();
                }
            });

            const clearPendingCardDrag = (notifyMirror = false) => {
                if (!pendingCardDrag) return;
                const wasActive = pendingCardDrag.active;
                if (pendingCardDrag.card) {
                    pendingCardDrag.card.classList.remove('dragging');
                    pendingCardDrag.card._mmDragSubtreeIds = null;
                }
                document.querySelectorAll('.mm-card[data-drop-hint]').forEach(el => {
                    el.classList.remove('drag-over-top', 'drag-over-bottom', 'drag-over-child', 'drag-over-merge');
                    delete el.dataset.dropHint;
                });
                draggingNodeId = null;
                draggingNodeObj = null;
                window._mmActiveDragSubtreeIds = null;
                pendingCardDrag = null;
                if (wasActive && notifyMirror) {
                    window.ExtendedScreen?.notifyMindmapChanged?.();
                }
            };

            const findMindmapCardAtPoint = (clientX, clientY, targetEl) => {
                const direct = targetEl?.closest?.('#mindmap-tree-root .mm-card');
                if (direct) return direct;
                const cards = document.querySelectorAll('#mindmap-tree-root .mm-card');
                for (let i = cards.length - 1; i >= 0; i--) {
                    const r = cards[i].getBoundingClientRect();
                    if (clientX >= r.left && clientX <= r.right && clientY >= r.top && clientY <= r.bottom) {
                        return cards[i];
                    }
                }
                return null;
            };

            window.addEventListener('mousemove', (e) => {
                if (pendingCardDrag) {
                    if (!(e.buttons & 1)) {
                        clearPendingCardDrag(true);
                    } else {
                        if (!pendingCardDrag.active) {
                            if (Math.hypot(e.clientX - pendingCardDrag.startX, e.clientY - pendingCardDrag.startY) >= 6) {
                                pendingCardDrag.active = true;
                                suppressCardDragClick = true;
                                draggingNodeId = pendingCardDrag.node.id;
                                draggingNodeObj = pendingCardDrag.node;
                                const subIds = new Set();
                                collectSubtreeIds(pendingCardDrag.node, subIds);
                                pendingCardDrag.card._mmDragSubtreeIds = subIds;
                                window._mmActiveDragSubtreeIds = subIds;
                                pendingCardDrag.card.classList.add('dragging');
                                try { window.getSelection?.()?.removeAllRanges?.(); } catch (_) {}
                                window.ExtendedScreen?.notifyMindmapChanged?.();
                            }
                        }
                        if (pendingCardDrag.active) {
                            e.preventDefault();
                            const hitCard = findMindmapCardAtPoint(e.clientX, e.clientY, e.target);
                            const hitId = hitCard?.dataset?.id || '';
                            const validTarget = Boolean(
                                hitCard && hitId && hitId !== draggingNodeId && !window._mmActiveDragSubtreeIds?.has(hitId)
                            );
                            let changed = false;
                            if (!validTarget) {
                                if (pendingCardDrag.dropCard) {
                                    pendingCardDrag.dropCard.classList.remove('drag-over-top', 'drag-over-bottom', 'drag-over-child', 'drag-over-merge');
                                    delete pendingCardDrag.dropCard.dataset.dropHint;
                                    pendingCardDrag.dropCard = null;
                                    pendingCardDrag.dropNodeId = '';
                                    pendingCardDrag.dropMode = '';
                                    pendingCardDrag.dropHint = '';
                                    changed = true;
                                }
                            } else {
                                if (pendingCardDrag.dropCard && pendingCardDrag.dropCard !== hitCard) {
                                    pendingCardDrag.dropCard.classList.remove('drag-over-top', 'drag-over-bottom', 'drag-over-child', 'drag-over-merge');
                                    delete pendingCardDrag.dropCard.dataset.dropHint;
                                }
                                const rect = hitCard.getBoundingClientRect();
                                const relY = (e.clientY - rect.top) / Math.max(1, rect.height);
                                const isTargetRoot = Number(hitCard.dataset.level) === 0;
                                let nextClass, nextHint, nextMode;
                                if (e.shiftKey) {
                                    nextClass = 'drag-over-merge';
                                    nextHint = '松开连线汇入';
                                    nextMode = 'merge';
                                } else if (e.altKey || isTargetRoot || (relY >= 0.28 && relY <= 0.72)) {
                                    nextClass = 'drag-over-child';
                                    nextHint = '移为子节点';
                                    nextMode = 'child';
                                } else if (relY < 0.28) {
                                    nextClass = 'drag-over-top';
                                    nextHint = '插入此节点之前';
                                    nextMode = 'before';
                                } else {
                                    nextClass = 'drag-over-bottom';
                                    nextHint = '插入此节点之后';
                                    nextMode = 'after';
                                }
                                if (pendingCardDrag.dropCard !== hitCard || pendingCardDrag.dropMode !== nextMode || hitCard.dataset.dropHint !== nextHint) {
                                    hitCard.classList.remove('drag-over-top', 'drag-over-bottom', 'drag-over-child', 'drag-over-merge');
                                    hitCard.classList.add(nextClass);
                                    hitCard.dataset.dropHint = nextHint;
                                    pendingCardDrag.dropCard = hitCard;
                                    pendingCardDrag.dropNodeId = hitId;
                                    pendingCardDrag.dropMode = nextMode;
                                    pendingCardDrag.dropHint = nextHint;
                                    changed = true;
                                }
                            }
                            if (changed) window.ExtendedScreen?.notifyMindmapChanged?.();
                            return;
                        }
                    }
                }

                // 交互式合并连线模式下实时跟随鼠标绘制动态预览流线
                if (mergingSourceNodeId && isMindmapOpen) {
                    mergeMouseX = e.clientX;
                    mergeMouseY = e.clientY;
                    const target = e.target.closest?.('#mindmap-tree-root .mm-card');
                    const rawId = target ? target.dataset.id : null;
                    const isSelfSource = rawId && (rawId === mergingSourceNodeId || (Array.isArray(mergingSourceNodeIds) && mergingSourceNodeIds.includes(rawId)));
                    const targetId = (rawId && !isSelfSource) ? rawId : null;
                    const targetChanged = targetId !== mergingTargetNodeId;
                    if (targetChanged) {
                        mergingTargetNodeId = targetId;
                        document.querySelectorAll('.mm-merge-target').forEach(card => card.classList.remove('mm-merge-target'));
                        if (targetId) target.classList.add('mm-merge-target');
                        const hint = document.getElementById('mm-merge-target-hint');
                        if (hint) {
                            const data = getMindMapData();
                            const source = findNodeInTree(data, mergingSourceNodeId);
                            const node = targetId && findNodeInTree(data, targetId);
                            hint.textContent = node
                                ? `${source?.mergeTo?.includes(targetId) ? '解除连线' : '连线汇入'} → ${(node.text || '目标节点').slice(0, 24)}`
                                : '点击目标建立连线 · 再点已有目标解除 · Esc 取消';
                        }
                    }
                    // When snapped onto the same target card, skip redundant 60Hz Bezier re-optimization.
                    if ((targetChanged || !targetId) && mergePreviewFrame === null) {
                        mergePreviewFrame = requestAnimationFrame(() => {
                            mergePreviewFrame = null;
                            updateInteractivePreviewPaths();
                        });
                    }
                }

                // 交互式更改挂载父节点模式下实时高亮候选父节点并绘制预览流线
                if (reparentingSourceNodeId && isMindmapOpen) {
                    reparentMouseX = e.clientX;
                    reparentMouseY = e.clientY;
                    const target = e.target.closest?.('#mindmap-tree-root .mm-card');
                    const rawTargetId = target && target.dataset.id !== reparentingSourceNodeId ? target.dataset.id : null;
                    if (rawTargetId !== lastRawReparentTargetId) {
                        lastRawReparentTargetId = rawTargetId;
                        const data = getMindMapData();
                        const srcNode = rawTargetId ? findNodeInTree(data, reparentingSourceNodeId) : null;
                        const validTargetId = (rawTargetId && !(srcNode && isNodeInSubtree(srcNode, rawTargetId))) ? rawTargetId : null;
                        if (validTargetId !== reparentingTargetNodeId || rawTargetId) {
                            reparentingTargetNodeId = validTargetId;
                            document.querySelectorAll('.mm-reparent-target').forEach(card => card.classList.remove('mm-reparent-target'));
                            if (validTargetId && target) target.classList.add('mm-reparent-target');
                            const hint = document.getElementById('mm-reparent-target-hint');
                            if (hint) {
                                const tNode = validTargetId && findNodeInTree(data, validTargetId);
                                hint.textContent = tNode
                                    ? `点击挂载为「${(tNode.text || '目标节点').slice(0, 22)}」的子节点`
                                    : (rawTargetId ? '不可挂载到自身的子孙节点下' : '直接点击画布上的新父节点完成挂载 · Alt+↑/↓ 调整同级顺序 · Esc 取消');
                            }
                        }
                    }
                    if (reparentPreviewFrame === null) reparentPreviewFrame = requestAnimationFrame(() => {
                        reparentPreviewFrame = null;
                        updateInteractivePreviewPaths();
                    });
                }

                // 右键平移处理
                if (isRightMouseDown) {
                    if (!(e.buttons & 2)) {
                        isRightMouseDown = false;
                    } else {
                        const dx = e.clientX - startPanX;
                        const dy = e.clientY - startPanY;
                        if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
                            rightPanMoved = true;
                            panX = panStartX + dx;
                            panY = panStartY + dy;
                            applyTransform();
                        }
                        return;
                    }
                }

                if (!isPanning) return;
                if (!(e.buttons & 1) && !(e.buttons & 4)) {
                    isPanning = false;
                    isHandPanSession = false;
                    didPanMove = false;
                    updateCanvasCursor();
                    return;
                }
                // 抓手拖动兼容：在思维导图区开始抓手拖动后，若鼠标移入 PDF 页面区域，立即无缝交接给 PDF 页面抓手拖动
                if (isHandPanSession && els.panel) {
                    const mmRect = els.panel.getBoundingClientRect();
                    const outsideMindmap = (e.clientX < mmRect.left || e.clientX > mmRect.right || e.clientY < mmRect.top || e.clientY > mmRect.bottom);
                    const viewerEl = document.getElementById('viewer-container');
                    if (outsideMindmap && viewerEl) {
                        const vr = viewerEl.getBoundingClientRect();
                        const hitTarget = (window.ExtendedCursor?.isActive?.() ? window.ExtendedCursor.elementFromPoint(e.clientX, e.clientY) : e.target);
                        const overPdfViewer = (e.clientX >= vr.left && e.clientX <= vr.right && e.clientY >= vr.top && e.clientY <= vr.bottom)
                            || Boolean(hitTarget?.closest?.('.page-wrapper, #pages-container'));
                        if (overPdfViewer && typeof window.beginPdfHandDragAt === 'function') {
                            isPanning = false;
                            isHandPanSession = false;
                            didPanMove = false;
                            if (isSpaceDown) isSpaceDown = false;
                            updateCanvasCursor();
                            window.beginPdfHandDragAt(e.clientX, e.clientY);
                            e.preventDefault();
                            return;
                        }
                    }
                }
                const dx = e.clientX - startPanX;
                const dy = e.clientY - startPanY;
                if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
                    if (!didPanMove) {
                        didPanMove = true;
                        updateCanvasCursor();
                    }
                    panX = panStartX + dx;
                    panY = panStartY + dy;
                    applyTransform();
                    e.preventDefault();
                }
            });

            window.addEventListener('mouseup', (e) => {
                if (isRightMouseDown && e.button === 2) {
                    isRightMouseDown = false;
                }
                if (isPanning) {
                    isPanning = false;
                    isHandPanSession = false;
                    didPanMove = false;
                    updateCanvasCursor();
                }
            }, { capture: true });

            els.viewport.addEventListener('click', (e) => {
                if (suppressPanClick || didPanMove || rightPanMoved) {
                    e.stopPropagation();
                    e.preventDefault();
                    didPanMove = false;
                    rightPanMoved = false;
                    return;
                }
                // 点击空白处退出合并连线模式、退出重挂载模式、收起操作抽屉或取消卡片选中
                if (!e.target.closest('.mm-card') && !e.target.closest('button') && !e.target.closest('#mm-command-dock')) {
                    if (reparentingSourceNodeId) {
                        stopInteractiveReparentMode();
                        return;
                    }
                    if (mergingSourceNodeId || (mergingSourceNodeIds && mergingSourceNodeIds.length > 0)) {
                        stopInteractiveMergeMode();
                        return;
                    }
                    activeDockTray = null;
                    activeSheetTargetId = null;
                    clearMindMapSelectionUI();
                }
            }, { capture: true });

            els.viewport.addEventListener('dblclick', (e) => {
                if (suppressPanClick) {
                    e.stopPropagation();
                    e.preventDefault();
                }
            }, { capture: true });

            // 鼠标移出导图视口时，若正在抓手拖动并进入 PDF 区域，立即无缝交接给 PDF 抓手；若仍按住鼠标键刚经过边线/调宽条，保留拖拽状态交由 window mousemove 接管
            els.viewport.addEventListener('mouseleave', (e) => {
                if (isPanning && isHandPanSession && (e.buttons & 5) && els.panel) {
                    const mmRect = els.panel.getBoundingClientRect();
                    const outsidePanel = (e.clientX < mmRect.left || e.clientX > mmRect.right || e.clientY < mmRect.top || e.clientY > mmRect.bottom);
                    const viewerEl = document.getElementById('viewer-container');
                    if (outsidePanel && viewerEl && typeof window.beginPdfHandDragAt === 'function') {
                        const vr = viewerEl.getBoundingClientRect();
                        if (e.clientX >= vr.left && e.clientX <= vr.right && e.clientY >= vr.top && e.clientY <= vr.bottom) {
                            isPanning = false;
                            isHandPanSession = false;
                            didPanMove = false;
                            isSpaceDown = false;
                            updateCanvasCursor();
                            window.beginPdfHandDragAt(e.clientX, e.clientY);
                            return;
                        }
                    }
                    // 仍按住鼠标键且尚未完全离开导图面板（例如滑过 #mindmap-resizer），保持抓手拖动状态
                    return;
                }
                if (isPanning && (e.buttons & 5)) {
                    return;
                }
                if (isSpaceDown) {
                    isSpaceDown = false;
                    if (window.__readerGlobalSpaceDown) {
                        window.activatePdfSpaceHandIfHeld?.();
                    }
                }
                if (isPanning) {
                    isPanning = false;
                    isHandPanSession = false;
                    didPanMove = false;
                }
                updateCanvasCursor();
            });

            els.viewport.addEventListener('mouseenter', (e) => {
                if (!e.buttons) {
                    isPanning = false;
                    isHandPanSession = false;
                    didPanMove = false;
                }
                if (window.__readerGlobalSpaceDown) {
                    isSpaceDown = true;
                }
                updateCanvasCursor();
            });
        }

        // 交互焦点判断助手：聚焦用于节点增删改查导航，悬停+聚焦仅用于空格平移与视野归中
        function isMindmapFocused(e) {
            const els = getEls();
            if (!isMindmapOpen || !els.panel || els.panel.classList.contains('hidden')) return false;
            if (e && e.target && (e.target instanceof Node) && els.panel.contains(e.target)) return true;
            return Boolean(document.activeElement && (document.activeElement instanceof Node) && els.panel.contains(document.activeElement));
        }

        function isMindmapInteractive(e) {
            const els = getEls();
            if (!isMindmapOpen || !els.panel || els.panel.classList.contains('hidden')) return false;
            if (isMindmapFocused(e)) return true;
            return Boolean((els.panel.matches && els.panel.matches(':hover')) || window.ExtendedCursor?.isHovering?.(els.panel));
        }

        // 键盘快捷键（空格抓手平移、T 收起导图、Tab 侧向分支、Enter 下一阶段、Shift+Enter 开启并行分支、Alt+方向键 调整顺序与层级、R 点选挂载、M 合并连线、Alt+N 新建主链、Delete 删除、F2 编辑、P 绑定当前页）
        window.addEventListener('keydown', (e) => {
            const isSpaceKey = (e.code === 'Space' || e.key === ' ' || e.key === 'Spacebar');
            const isInputTarget = window.isReaderTypingEvent
                ? window.isReaderTypingEvent(e)
                : Boolean(e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT' || e.target.isContentEditable || e.target.closest?.('[contenteditable="true"]')));
            const matchKey = window.matchReaderKey || ((ev, code, ...keys) => (code && ev.code === code) || keys.includes(String(ev.key || '').toLowerCase()));

            // 空格键平移抓手模式（允许悬停画布直接按住空格拖移）
            if (isSpaceKey && !isInputTarget && !window.isReaderModalOrOverlayBlockingKeys?.()) {
                if (isMindmapInteractive(e)) {
                    e.preventDefault();
                    e.stopPropagation();
                    window.__readerGlobalSpaceDown = true;
                    if (!isSpaceDown) {
                        isSpaceDown = true;
                        updateCanvasCursor();
                    }
                    return;
                }
            }

            if (isInputTarget) return;
            if (window.isReaderModalOrOverlayBlockingKeys?.()) return;

            // T：打开 / 关闭思维导图（非编辑态用物理键码 e.code 兜底，不受输入法残留 229 影响）
            if (!e.defaultPrevented && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey && matchKey(e, 'KeyT', 't')) {
                e.preventDefault();
                e.stopPropagation();
                toggleMindmap();
                return;
            }

            if (!isMindmapOpen || state.annotationsLoading) return;

            // Ctrl+0 自适应居中
            if ((e.ctrlKey || e.metaKey) && (e.key === '0' || e.code === 'Digit0')) {
                if (isMindmapInteractive(e)) {
                    e.preventDefault();
                    e.stopPropagation();
                    centerView(true, true);
                    return;
                }
            }

            // 处于点选连线/挂载/操作抽屉交互模式时，悬停或聚焦均可按 Esc 退出
            if (e.key === 'Escape' && isMindmapInteractive(e)) {
                if (reparentingSourceNodeId) {
                    stopInteractiveReparentMode();
                    return;
                }
                if (mergingSourceNodeId || (mergingSourceNodeIds && mergingSourceNodeIds.length > 0)) {
                    stopInteractiveMergeMode();
                    return;
                }
                if (activeDockTray) {
                    closeDockTray();
                    refocusSelectedCard();
                    return;
                }
            }

            // 节点增删改、绑定页码与方向键导航必须在焦点位于思维导图面板内部时才接管，防止阅读 PDF 时悬停误删节点
            if (!isMindmapFocused(e)) return;

            // Alt+N：快速新建一条并列主链
            if (e.altKey && !e.ctrlKey && !e.metaKey && matchKey(e, 'KeyN', 'n')) {
                e.preventDefault();
                e.stopPropagation();
                addMainChain();
                return;
            }

            // Alt+T：快速新增一页思维导图
            if (e.altKey && !e.ctrlKey && !e.metaKey && matchKey(e, 'KeyT', 't')) {
                e.preventDefault();
                e.stopPropagation();
                addMindMapPage();
                return;
            }

            // Alt + ↑/↓/←/→：一键调整同级子节点顺序与父子挂载层级
            if (e.altKey && !e.ctrlKey && !e.metaKey && selectedNodeId && ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
                e.preventDefault();
                e.stopPropagation();
                if (e.key === 'ArrowUp') moveNodeStep(selectedNodeId, -1);
                else if (e.key === 'ArrowDown') moveNodeStep(selectedNodeId, 1);
                else if (e.key === 'ArrowLeft') promoteNode(selectedNodeId);
                else if (e.key === 'ArrowRight') demoteNode(selectedNodeId);
                return;
            }

            if (e.key === 'Escape') {
                if (selectedNodeId || selectedNodeIds.size > 0) {
                    clearMindMapSelectionUI();
                }
                return;
            }

            const hasModifier = e.ctrlKey || e.metaKey || e.altKey;

            // 未选中节点时按 P：直接为当前思维导图页绑定/解绑当前阅读页
            if (!selectedNodeId && selectedNodeIds.size === 0) {
                if (matchKey(e, 'KeyP', 'p') && !hasModifier) {
                    const activePage = getActiveMindMapPage();
                    if (activePage) {
                        e.preventDefault();
                        e.stopPropagation();
                        const curPage = (state.currentPhysicalPage && state.currentPhysicalPage > 0) ? state.currentPhysicalPage : 1;
                        setMindMapPagePdfPage(activePage.id, activePage.page === curPage ? null : curPage);
                    }
                }
                return;
            }
            // 焦点在工具栏按钮上时，Enter/空格交还给按钮本身
            if (e.key === 'Enter' && e.target && e.target.tagName === 'BUTTON') return;

            // 多选状态下：按 Enter 或 Tab 直接合流所选节点到新进一步子节点
            if (selectedNodeIds.size > 1 && !hasModifier && (e.key === 'Enter' || e.key === 'Tab')) {
                e.preventDefault();
                e.stopPropagation();
                convergeNodesToNext(Array.from(selectedNodeIds));
                return;
            }

            if (e.key === 'Tab' && !hasModifier) {
                e.preventDefault();
                e.stopPropagation();
                if (selectedNodeId) {
                    const data = getMindMapData();
                    const chains = getAllMainChains(data);
                    if (chains.some(r => r && r.id === selectedNodeId)) {
                        addMainChain(null, selectedNodeId);
                    } else {
                        addChildNode(selectedNodeId);
                    }
                }
            } else if (e.key === 'Enter' && e.shiftKey && !hasModifier) {
                // Shift+Enter：开启并行分支
                e.preventDefault();
                e.stopPropagation();
                if (selectedNodeId) forkNodeBranch(selectedNodeId);
            } else if (e.key === 'Enter' && !hasModifier) {
                e.preventDefault();
                e.stopPropagation();
                if (selectedNodeId) {
                    const data = getMindMapData();
                    const chains = getAllMainChains(data);
                    if (chains.some(r => r && r.id === selectedNodeId)) {
                        addChildNode(selectedNodeId);
                    } else {
                        addSiblingNode(selectedNodeId);
                    }
                }
            } else if (matchKey(e, 'KeyR', 'r') && !hasModifier) {
                e.preventDefault();
                e.stopPropagation();
                if (reparentingSourceNodeId) {
                    stopInteractiveReparentMode();
                } else if (selectedNodeId) {
                    startInteractiveReparentMode(selectedNodeId);
                }
            } else if (matchKey(e, 'KeyM', 'm') && !hasModifier) {
                e.preventDefault();
                e.stopPropagation();
                const sources = selectedNodeIds.size > 1 ? Array.from(selectedNodeIds) : (selectedNodeId ? [selectedNodeId] : []);
                if (mergingSourceNodeId) {
                    stopInteractiveMergeMode();
                } else if (sources.length > 0) {
                    startInteractiveMergeMode(sources);
                }
            } else if ((e.key === 'Delete' || e.key === 'Backspace') && !hasModifier) {
                e.preventDefault();
                e.stopPropagation();
                if (selectedNodeId) deleteNode(selectedNodeId);
            } else if (e.key === 'F2') {
                e.preventDefault();
                e.stopPropagation();
                if (selectedNodeId) startEditingNode(selectedNodeId);
            } else if (matchKey(e, 'KeyP', 'p') && !hasModifier) {
                if (selectedNodeId) {
                    e.preventDefault();
                    e.stopPropagation();
                    const curPage = (state.currentPhysicalPage && state.currentPhysicalPage > 0) ? state.currentPhysicalPage : 1;
                    const data = getMindMapData();
                    const node = findNodeInTree(data, selectedNodeId);
                    setNodePage(selectedNodeId, (node && node.page === curPage) ? null : curPage);
                }
            } else if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
                if (handleTreeNavigation(e.key)) {
                    e.preventDefault();
                    e.stopPropagation();
                }
            }
        });

        window.addEventListener('keyup', (e) => {
            const isSpaceKey = (e.code === 'Space' || e.key === ' ' || e.key === 'Spacebar');
            if (isSpaceKey) {
                window.__readerGlobalSpaceDown = false;
                if (isSpaceDown) {
                    isSpaceDown = false;
                    updateCanvasCursor();
                }
            }
        });

        window.addEventListener('blur', resetPanGesture);

        // 窗口尺寸变化时节流重新计算 SVG 贝塞尔流线
        window.addEventListener('resize', () => {
            if (isMindmapOpen) {
                scheduleSvgConnectionsUpdate();
            }
        });

        // 监听正文滚动，联动更新当前页对应的思维导图节点 Badge
        const mainViewer = document.getElementById('viewer-container');
        if (mainViewer) {
            let scrollTimer = null;
            mainViewer.addEventListener('scroll', () => {
                if (!isMindmapOpen) return;
                if (scrollTimer) return;
                scrollTimer = setTimeout(() => {
                    scrollTimer = null;
                    updateActivePageHighlight();
                }, 200);
            }, { passive: true });
        }

        initResizer();
    }

    // ==========================================
    // 9. 生命周期回调
    // ==========================================

    function commitActiveEdit() {
        if (activeNodeEditorSession) {
            activeNodeEditorSession.finish(true, false);
        }
        if (activeTabRenameSession) {
            activeTabRenameSession.finishRename(true);
        }
    }

    function abortActiveEdits() {
        if (activeNodeEditorSession) {
            activeNodeEditorSession.finish(false, false);
        }
        if (activeTabRenameSession) {
            activeTabRenameSession.finishRename(false);
        }
    }

    function resetForDocument() {
        abortActiveEdits();
        panX = panY = 0;
        currentZoom = 1;
        pageViewportCache.clear();
        resetPanGesture();
        svgEngine.resetConvergenceLayouts();
        editingNodeId = null;
        selectedNodeId = null;
        selectedNodeIds.clear();
        draggingNodeId = null;
        draggingNodeObj = null;
        _ephemeralMindmapData = null;
        _ephemeralMindmapFileName = '';
        _lastNormalizedMindmapData = null;
        _mindmapDomDirty = true;
        _lastRenderIndex = null;
        _lastHighlightedPdfPage = -1;
        stopInteractiveMergeMode();
        stopInteractiveReparentMode();
        closeAllPopovers();
        clearTimeout(releaseTreeTimer);
        _lastRenderedMindmapRef = _lastHighlightedRenderRef = _lastNormalizedActivePage = null;
        _nodeContentHtmlCache.clear();
        setLoading(state.annotationsLoading);
        if (!isMindmapOpen) releaseHiddenTree();
        if (isMindmapOpen) {
            const els = getEls();
            els.dock?.classList.remove('is-editing-dim');
            els.treeRoot?.replaceChildren();
            els.svgCanvas?.querySelectorAll('path, g.mm-dynamic')?.forEach(n => n.remove());
            els.pagesList?.replaceChildren();
            if (els.nodeCount) els.nodeCount.textContent = '0';
            renderCommandDock({ readOnly: true });
        }
    }

    function syncFromHistory() {
        abortActiveEdits();
        _ephemeralMindmapData = null;
        _lastNormalizedMindmapData = null;
        _mindmapDomDirty = true;
        _lastRenderIndex = null;
        _lastHighlightedPdfPage = -1;
        svgEngine.invalidateLayoutCache();
        stopInteractiveMergeMode();
        stopInteractiveReparentMode();
        closeAllPopovers();
        if (state.annotations?.['mindmap']) {
            const data = getMindMapData();
            const activePage = getActiveMindMapPage(data);
            const cachedVp = activePage ? pageViewportCache.get(activePage.id) : null;
            const rawZoom = cachedVp ? cachedVp.zoom : (activePage?.zoom ?? data?.zoom);
            if (isFiniteNumeric(rawZoom)) currentZoom = Math.min(2.5, Math.max(0.35, Number(rawZoom)));
            const rawPanX = cachedVp ? cachedVp.panX : activePage?.panX;
            const rawPanY = cachedVp ? cachedVp.panY : activePage?.panY;
            if (isFiniteNumeric(rawPanX)) panX = Number(rawPanX);
            if (isFiniteNumeric(rawPanY)) panY = Number(rawPanY);
        }
        if (isMindmapOpen) {
            renderTree();
        }
    }

    function onAnnotationsLoaded() {
        abortActiveEdits();
        editingNodeId = null;
        selectedNodeId = null;
        selectedNodeIds.clear();
        draggingNodeId = null;
        draggingNodeObj = null;
        _ephemeralMindmapData = null;
        _ephemeralMindmapFileName = '';
        _lastNormalizedMindmapData = null;
        _mindmapDomDirty = true;
        _lastRenderIndex = null;
        _lastHighlightedPdfPage = -1;
        pageViewportCache.clear();
        svgEngine.invalidateLayoutCache();
        stopInteractiveMergeMode();
        stopInteractiveReparentMode();
        closeAllPopovers();
        if (state.annotations?.['mindmap']) {
            getMindMapData();
        }
        const activePage = state.annotations?.['mindmap'] ? getActiveMindMapPage() : null;
        const rawZoom = activePage?.zoom ?? state.annotations?.['mindmap']?.zoom;
        currentZoom = isFiniteNumeric(rawZoom) ? Math.min(2.5, Math.max(0.35, Number(rawZoom))) : 1.0;
        if (isFiniteNumeric(activePage?.panX)) panX = Number(activePage.panX);
        if (isFiniteNumeric(activePage?.panY)) panY = Number(activePage.panY);
        if (isMindmapOpen) {
            renderTree();
        }
    }

    // 页面就绪后初始化
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', setupEventListeners);
    } else {
        setupEventListeners();
    }

    // 导出全局对象
    window.MindMap = {
        toggle: toggleMindmap,
        isOpen: () => isMindmapOpen,
        isAttached: () => isMindmapOpen && isAttachedMode,
        getAttachedMode: () => isAttachedMode,
        setAttachedMode: setAttachedMode,
        getAttachedOffset: getAttachedOffset,
        syncAttachedRailLayout: syncAttachedRailLayout,
        syncHandToolState: updateCanvasCursor,
        getPanelElement: () => getEls().panel,
        render: renderTree,
        commitActiveEdit: commitActiveEdit,
        onAnnotationsLoaded: onAnnotationsLoaded,
        setLoading,
        syncFromHistory: syncFromHistory,
        resetForDocument: resetForDocument,
        locatePage: locatePdfPage,
        center: centerView,
        addMainChain: addMainChain,
        getPages: getMindMapPages,
        getActivePage: getActiveMindMapPage,
        addPage: addMindMapPage,
        switchPage: switchMindMapPage,
        deletePage: deleteMindMapPage,
        renamePage: renameMindMapPage,
        setPagePdfPage: setMindMapPagePdfPage,
        setNodePage: setNodePage,
        showPagePicker: showMindMapPagePickerPopover,
        forkBranch: forkNodeBranch,
        convergeBranches: convergeBranches,
        convergeNodesToNext: convergeNodesToNext,
        toggleConvergeLink: toggleConvergeLink,
        toggleMergeLink: toggleMergeLink,
        fuseNodeInto: fuseNodeInto,
        reparentNode: reparentNode,
        moveNodeStep: moveNodeStep,
        promoteNode: promoteNode,
        demoteNode: demoteNode,
        startInteractiveReparentMode: startInteractiveReparentMode,
        countCollapsedDescendants: countCollapsedDescendants,
        isPlaceholderText: isMindMapPlaceholderText
    };
})();

