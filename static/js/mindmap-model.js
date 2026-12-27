/**
 * mindmap-model.js - 思维导图纯数据规范化、版本迁移与图遍历算法
 *
 * 与 DOM/面板状态完全解耦，供 mindmap.js / mindmap-svg.js / mindmap-dock.js 共享。
 */
(() => {
    const ROMAN_NUMS = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X'];

    function toRoman(num) {
        return ROMAN_NUMS[num] || String(num + 1);
    }

    function escapeMindMapText(text) {
        return String(text).replace(/[&<>"']/g, char => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
        }[char]));
    }

    const MINDMAP_PLACEHOLDER_TEXTS = new Set([
        '新节点', '新建子节点', '新建同级', '进一步子节点', '推演结论', '未命名节点',
        '主逻辑分支 1', '主逻辑分支 2', '论证细节 / 辅助引理', '汇合定理 / 综合结论',
        '并行支线 1', '并行支线 2', '核心主题 / 总定理体系', '§1 核心概念与起点'
    ]);

    function isMindMapPlaceholderText(text) {
        if (!text) return true;
        return MINDMAP_PLACEHOLDER_TEXTS.has(text) ||
            /^§\d+\s+主干推演阶段/.test(text) ||
            /^并行分支\s+[A-Z]$/.test(text) ||
            /^主链\s+[IVX\d]+：/.test(text);
    }

    function createDefaultRootNode(customText = null, fileName = '') {
        const now = Date.now();
        const rand = Math.random().toString(36).slice(2, 6);
        return {
            id: 'mm_root_' + now + '_' + rand,
            text: customText || (fileName ? fileName.replace(/\.pdf$/i, '') : '主链 I：核心理论脉络'),
            page: null,
            collapsed: false,
            mergeTo: [],
            children: [],
            branches: []
        };
    }

    function isFiniteNumeric(v) {
        return v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
    }

    function createDefaultMindMapPage(index = 0, options = {}, fileName = '') {
        const now = Date.now();
        const rand = Math.random().toString(36).slice(2, 6);
        const pageNum = index + 1;
        const defaultRootTitle = index === 0
            ? (fileName ? fileName.replace(/\.pdf$/i, '') : '主链 I：核心理论脉络')
            : `第 ${pageNum} 页：核心理论脉络`;
        const rootNode = options.root || createDefaultRootNode(options.rootText || defaultRootTitle, fileName);
        const nodes = Array.isArray(options.nodes) && options.nodes.length > 0 ? options.nodes : [rootNode];
        const pdfPage = (options.page && Number(options.page) > 0) ? parseInt(options.page, 10) : null;
        return {
            id: options.id || ('mm_page_' + now + '_' + rand),
            title: (typeof options.title === 'string' && options.title.trim()) ? options.title.trim() : `第 ${pageNum} 页`,
            page: pdfPage,
            zoom: isFiniteNumeric(options.zoom) ? Number(options.zoom) : 1.0,
            panX: isFiniteNumeric(options.panX) ? Number(options.panX) : null,
            panY: isFiniteNumeric(options.panY) ? Number(options.panY) : null,
            root: nodes[0],
            nodes: nodes
        };
    }

    function createDefaultMindMapData(fileName = '') {
        const firstPage = createDefaultMindMapPage(0, {}, fileName);
        return {
            version: 4,
            activePageId: firstPage.id,
            pages: [firstPage],
            page: firstPage.page,
            zoom: firstPage.zoom,
            root: firstPage.root,
            nodes: firstPage.nodes
        };
    }

    // 将旧版非主干节点的横向并行分支 (branches / convergeChildren) 一次性规范化迁移至统一的 children + convergeTo 模型
    function migrateLegacyLateralNode(node) {
        if (!node || typeof node !== 'object') return node;
        if (Array.isArray(node.children)) {
            node.children.forEach(ch => migrateLegacyLateralNode(ch));
        }
        const tracks = Array.isArray(node.branches)
            ? node.branches.filter(t => Array.isArray(t) && t.length > 0)
            : [];
        const convList = Array.isArray(node.convergeChildren)
            ? node.convergeChildren.filter(Boolean)
            : [];
        if (!tracks.length && !convList.length) {
            if ('convergeChildren' in node) delete node.convergeChildren;
            return node;
        }
        if (!Array.isArray(node.children)) node.children = [];
        const trackTails = [];
        for (const track of tracks) {
            let prevTail = null;
            for (let i = 0; i < track.length; i++) {
                const step = track[i];
                if (!step) continue;
                const stepTail = migrateLegacyLateralNode(step);
                if (i === 0) {
                    if (!node.children.some(c => c && c.id === step.id)) node.children.push(step);
                } else if (prevTail) {
                    if (!Array.isArray(prevTail.children)) prevTail.children = [];
                    if (!prevTail.children.some(c => c && c.id === step.id)) prevTail.children.push(step);
                }
                prevTail = stepTail || step;
            }
            if (prevTail) trackTails.push(prevTail);
        }
        let effectiveTail = trackTails.length === 1 ? trackTails[0] : node;
        if (convList.length > 0) {
            let convTail = null;
            for (let i = 0; i < convList.length; i++) {
                const cNode = convList[i];
                const tail = migrateLegacyLateralNode(cNode);
                if (i > 0 && convTail) {
                    if (!Array.isArray(convTail.children)) convTail.children = [];
                    if (!convTail.children.some(c => c && c.id === cNode.id)) convTail.children.push(cNode);
                }
                convTail = tail || cNode;
            }
            const convHead = convList[0];
            if (trackTails.length > 0 && node.forkConverge !== false) {
                const leadTail = trackTails[0];
                if (!Array.isArray(leadTail.children)) leadTail.children = [];
                if (!leadTail.children.some(c => c && c.id === convHead.id)) leadTail.children.push(convHead);
                for (let t = 1; t < trackTails.length; t++) {
                    const otherTail = trackTails[t];
                    if (otherTail.id === convHead.id) continue;
                    if (!Array.isArray(otherTail.convergeTo)) otherTail.convergeTo = [];
                    if (!otherTail.convergeTo.includes(convHead.id)) otherTail.convergeTo.push(convHead.id);
                }
            } else if (!node.children.some(c => c && c.id === convHead.id)) {
                node.children.push(convHead);
            }
            effectiveTail = convTail || convHead;
        }
        node.branches = [];
        delete node.convergeChildren;
        delete node.forkConverge;
        return effectiveTail;
    }

    function migrateLegacySpineNode(node, isChainRoot) {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node.convergeChildren) && node.convergeChildren.length > 0) {
            if (!Array.isArray(node.children)) node.children = [];
            node.convergeChildren.forEach(c => {
                if (c && !node.children.some(ex => ex && ex.id === c.id)) node.children.push(c);
            });
        }
        if ('convergeChildren' in node) delete node.convergeChildren;
        if (Array.isArray(node.branches)) {
            node.branches.forEach(track => {
                if (Array.isArray(track)) track.forEach(bn => migrateLegacySpineNode(bn, false));
            });
        }
        if (Array.isArray(node.children)) {
            node.children.forEach(ch => {
                if (isChainRoot) migrateLegacySpineNode(ch, false);
                else migrateLegacyLateralNode(ch);
            });
        }
    }

    // 已完成一次规范化迁移的容器缓存，避免对已升级至 v4 的页重复整树遍历
    const _migratedContainers = new WeakSet();

    function normalizeChainNodes(container, options = {}) {
        if (!container || typeof container !== 'object') return;
        const fileName = options.fileName || '';
        const forceMigrate = options.forceMigrate === true;
        if (!Array.isArray(container.nodes) || container.nodes.length === 0) {
            container.nodes = container.root ? [container.root] : [createDefaultRootNode(null, fileName)];
        }
        // JSON 快照会将 root 与 nodes[0] 反序列化为两个对象。
        // 用持久化 ID 恢复别名，不能用对象引用判断是否是另一条主链。
        if (container.root && !container.nodes.some(node => node && node.id === container.root.id)) {
            container.nodes.unshift(container.root);
        }
        const seen = new Set();
        const uniqueNodes = container.nodes.filter(node => {
            if (!node || seen.has(node.id)) return false;
            seen.add(node.id);
            return true;
        });
        // 查找/移动节点会持有 nodes 列表引用；正常读取不能替换该数组。
        if (uniqueNodes.length !== container.nodes.length) container.nodes = uniqueNodes;
        if (container.nodes.length === 0) {
            container.nodes.push(createDefaultRootNode(null, fileName));
        }
        if (forceMigrate || !_migratedContainers.has(container)) {
            container.nodes.forEach(chainRoot => migrateLegacySpineNode(chainRoot, true));
            _migratedContainers.add(container);
        }
        container.root = container.nodes[0];
    }

    function getAllMainChains(data) {
        if (!data) return [];
        if (Array.isArray(data.nodes) && data.nodes.length > 0) return data.nodes;
        return data.root ? [data.root] : [];
    }

    function findNodeInSingleRoot(node, id) {
        if (!node) return null;
        if (node.id === id) return node;
        if (Array.isArray(node.branches)) {
            for (const track of node.branches) {
                if (Array.isArray(track)) {
                    for (const bNode of track) {
                        const found = findNodeInSingleRoot(bNode, id);
                        if (found) return found;
                    }
                }
            }
        }
        if (Array.isArray(node.children)) {
            for (const child of node.children) {
                const found = findNodeInSingleRoot(child, id);
                if (found) return found;
            }
        }
        return null;
    }

    function findNodeInTree(rootOrData, id, fallbackData = null) {
        if (!id) return null;
        if (rootOrData && Array.isArray(rootOrData.nodes)) {
            for (const chainRoot of rootOrData.nodes) {
                const found = findNodeInSingleRoot(chainRoot, id);
                if (found) return found;
            }
            return null;
        }
        const primaryRoot = (rootOrData && rootOrData.root) ? rootOrData.root : rootOrData;
        const foundInPrimary = findNodeInSingleRoot(primaryRoot, id);
        if (foundInPrimary) return foundInPrimary;

        if (fallbackData && Array.isArray(fallbackData.nodes)) {
            for (const chainRoot of fallbackData.nodes) {
                if (chainRoot === primaryRoot) continue;
                const found = findNodeInSingleRoot(chainRoot, id);
                if (found) return found;
            }
        }
        return null;
    }

    function findParentAndListInNode(curr, id, parent = null) {
        if (!curr) return null;
        if (curr.id === id) {
            return {
                parent,
                list: parent ? parent.children : null,
                index: parent && parent.children ? parent.children.indexOf(curr) : 0,
                node: curr,
                containerType: parent ? 'children' : 'root'
            };
        }
        if (Array.isArray(curr.branches)) {
            for (let tIdx = 0; tIdx < curr.branches.length; tIdx++) {
                const track = curr.branches[tIdx];
                if (!Array.isArray(track)) continue;
                for (let sIdx = 0; sIdx < track.length; sIdx++) {
                    if (track[sIdx].id === id) {
                        return {
                            parent: curr,
                            list: track,
                            index: sIdx,
                            trackIndex: tIdx,
                            branchesList: curr.branches,
                            isForkTrack: true,
                            node: track[sIdx],
                            containerType: 'fork-track'
                        };
                    }
                    const subRes = findParentAndListInNode(track[sIdx], id, curr);
                    if (subRes) return subRes;
                }
            }
        }
        if (Array.isArray(curr.children)) {
            for (let i = 0; i < curr.children.length; i++) {
                if (curr.children[i].id === id) {
                    return {
                        parent: curr,
                        list: curr.children,
                        index: i,
                        node: curr.children[i],
                        containerType: 'children'
                    };
                }
                const res = findParentAndListInNode(curr.children[i], id, curr);
                if (res) return res;
            }
        }
        return null;
    }

    function findParentAndList(rootOrData, id, parent = null, fallbackData = null) {
        if (!id) return null;
        const data = (rootOrData && Array.isArray(rootOrData.nodes)) ? rootOrData : fallbackData;
        const chains = getAllMainChains(data);
        const primaryRoot = (rootOrData && !Array.isArray(rootOrData.nodes) && !rootOrData.root)
            ? rootOrData
            : (chains[0] || null);

        for (let cIdx = 0; cIdx < chains.length; cIdx++) {
            if (chains[cIdx] && chains[cIdx].id === id) {
                return {
                    parent: null,
                    list: data.nodes,
                    index: cIdx,
                    chainIndex: cIdx,
                    node: chains[cIdx],
                    containerType: 'chains'
                };
            }
        }

        if (primaryRoot) {
            const primaryRes = findParentAndListInNode(primaryRoot, id, parent);
            if (primaryRes) return primaryRes;
        }

        for (let cIdx = 0; cIdx < chains.length; cIdx++) {
            if (chains[cIdx] === primaryRoot) continue;
            const res = findParentAndListInNode(chains[cIdx], id, null);
            if (res) {
                res.chainIndex = cIdx;
                return res;
            }
        }
        return null;
    }

    function isVerticalSpineNode(data, nodeId) {
        if (!nodeId || !data) return false;
        const chains = getAllMainChains(data);
        if (chains.some(c => c && c.id === nodeId)) return true;
        const res = findParentAndList(data, nodeId, null, data);
        if (!res || !res.parent) return false;
        if (res.containerType === 'children' && chains.some(c => c && c.id === res.parent.id)) {
            return true;
        }
        if (res.containerType === 'fork-track') {
            return isVerticalSpineNode(data, res.parent.id);
        }
        return false;
    }

    function countNodesInSingle(node) {
        if (!node) return 0;
        let c = 1;
        if (Array.isArray(node.branches)) {
            for (const track of node.branches) {
                if (Array.isArray(track)) {
                    for (const bNode of track) c += countNodesInSingle(bNode);
                }
            }
        }
        if (Array.isArray(node.children)) {
            for (const ch of node.children) c += countNodesInSingle(ch);
        }
        return c;
    }

    function countNodes(rootOrData, fallbackData = null) {
        if (!rootOrData) return 0;
        if (Array.isArray(rootOrData.nodes)) {
            return rootOrData.nodes.reduce((sum, ch) => sum + countNodesInSingle(ch), 0);
        }
        if (rootOrData.root) {
            return countNodesInSingle(rootOrData.root);
        }
        if (fallbackData && rootOrData === fallbackData.root && Array.isArray(fallbackData.nodes) && fallbackData.nodes.length > 1) {
            return fallbackData.nodes.reduce((sum, ch) => sum + countNodesInSingle(ch), 0);
        }
        return countNodesInSingle(rootOrData);
    }

    function walkAllNodes(data, callback) {
        const chains = getAllMainChains(data);
        const visit = (node, depth = 0, chainIdx = 0) => {
            if (!node) return;
            callback(node, depth, chainIdx);
            if (Array.isArray(node.branches)) {
                node.branches.forEach(track => {
                    if (Array.isArray(track)) {
                        track.forEach(bNode => visit(bNode, depth + 1, chainIdx));
                    }
                });
            }
            if (Array.isArray(node.children)) {
                node.children.forEach(ch => visit(ch, depth + 1, chainIdx));
            }
        };
        chains.forEach((chainRoot, cIdx) => visit(chainRoot, 0, cIdx));
    }

    function getIncomingMergeSources(data, targetNodeId, renderIndex = null) {
        if (renderIndex && renderIndex.dataRef === data) {
            return renderIndex.incomingMergeSources.get(targetNodeId) || [];
        }
        const sources = [];
        walkAllNodes(data, (n) => {
            if ((Array.isArray(n.mergeTo) && n.mergeTo.includes(targetNodeId)) ||
                (Array.isArray(n.convergeTo) && n.convergeTo.includes(targetNodeId))) {
                sources.push(n);
            }
        });
        return sources;
    }

    function buildRenderIndex(data) {
        const chains = getAllMainChains(data);
        const nodeMap = new Map();
        const incomingMergeCount = new Map();
        const incomingMergeSources = new Map();
        const incomingSolidCount = new Map();
        const verticalSpineIds = new Set();
        const moveStepFlags = new Map();
        let total = 0;

        function visit(node, isVerticalSpine, listInfo) {
            if (!node) return;
            total++;
            nodeMap.set(node.id, node);
            if (isVerticalSpine) verticalSpineIds.add(node.id);

            if (listInfo) {
                const { index, length, isForkTrack, trackIndex, trackCount } = listInfo;
                const canUp = index > 0 || (isForkTrack && trackCount > 1 && trackIndex > 0);
                const canDown = index + 1 < length || (isForkTrack && trackCount > 1 && trackIndex + 1 < trackCount);
                moveStepFlags.set(node.id, { canUp, canDown });
            }

            if ((Array.isArray(node.mergeTo) && node.mergeTo.length) ||
                (Array.isArray(node.convergeTo) && node.convergeTo.length)) {
                const seenTargets = new Set();
                if (Array.isArray(node.mergeTo)) {
                    for (let i = 0; i < node.mergeTo.length; i++) seenTargets.add(node.mergeTo[i]);
                }
                if (Array.isArray(node.convergeTo)) {
                    for (let i = 0; i < node.convergeTo.length; i++) {
                        const tId = node.convergeTo[i];
                        seenTargets.add(tId);
                        incomingSolidCount.set(tId, (incomingSolidCount.get(tId) || 0) + 1);
                    }
                }
                seenTargets.forEach(tId => {
                    incomingMergeCount.set(tId, (incomingMergeCount.get(tId) || 0) + 1);
                    let list = incomingMergeSources.get(tId);
                    if (!list) { list = []; incomingMergeSources.set(tId, list); }
                    list.push(node);
                });
            }

            if (Array.isArray(node.branches)) {
                const trackCount = node.branches.length;
                for (let tIdx = 0; tIdx < trackCount; tIdx++) {
                    const track = node.branches[tIdx];
                    if (!Array.isArray(track)) continue;
                    const tLen = track.length;
                    for (let sIdx = 0; sIdx < tLen; sIdx++) {
                        visit(track[sIdx], isVerticalSpine, {
                            index: sIdx,
                            length: tLen,
                            isForkTrack: true,
                            trackIndex: tIdx,
                            trackCount
                        });
                    }
                }
            }

            if (Array.isArray(node.children) && node.children.length) {
                const chLen = node.children.length;
                const childIsSpine = Boolean(listInfo && listInfo.isChainRoot);
                for (let i = 0; i < chLen; i++) {
                    const ch = node.children[i];
                    if (ch) incomingSolidCount.set(ch.id, (incomingSolidCount.get(ch.id) || 0) + 1);
                    visit(ch, childIsSpine, {
                        index: i,
                        length: chLen,
                        isForkTrack: false,
                        trackIndex: 0,
                        trackCount: 0
                    });
                }
            }
        }

        for (let cIdx = 0; cIdx < chains.length; cIdx++) {
            const chainRoot = chains[cIdx];
            if (chainRoot) {
                visit(chainRoot, true, {
                    index: cIdx,
                    length: chains.length,
                    isForkTrack: false,
                    trackIndex: 0,
                    trackCount: 0,
                    isChainRoot: true
                });
            }
        }

        return { dataRef: data, total, nodeMap, incomingMergeCount, incomingMergeSources, incomingSolidCount, verticalSpineIds, moveStepFlags };
    }

    function isNodeInSubtree(parent, searchId) {
        if (!parent) return false;
        if (parent.id === searchId) return true;
        if (Array.isArray(parent.branches)) {
            for (const track of parent.branches) {
                if (Array.isArray(track)) {
                    for (const bNode of track) {
                        if (isNodeInSubtree(bNode, searchId)) return true;
                    }
                }
            }
        }
        if (Array.isArray(parent.children)) {
            for (const ch of parent.children) {
                if (isNodeInSubtree(ch, searchId)) return true;
            }
        }
        return false;
    }

    function collectSubtreeIds(rootNode, outSet) {
        if (!rootNode || !outSet) return;
        const stack = [rootNode];
        while (stack.length) {
            const cur = stack.pop();
            if (!cur || !cur.id || outSet.has(cur.id)) continue;
            outSet.add(cur.id);
            if (Array.isArray(cur.branches)) {
                for (const track of cur.branches) {
                    if (Array.isArray(track)) {
                        for (const bNode of track) stack.push(bNode);
                    }
                }
            }
            if (Array.isArray(cur.children)) {
                for (const ch of cur.children) stack.push(ch);
            }
        }
    }

    function getReparentCandidates(data, targetNodeId, includeSelfDescendants = false) {
        const candidates = [];
        if (!data || !targetNodeId) return candidates;
        const targetNode = findNodeInTree(data, targetNodeId, data);
        if (!targetNode) return candidates;
        const excludedIds = new Set();
        if (!includeSelfDescendants) collectSubtreeIds(targetNode, excludedIds);
        excludedIds.add(targetNodeId);

        walkAllNodes(data, (node, depth, chainIdx) => {
            if (excludedIds.has(node.id)) return;
            candidates.push({
                id: node.id,
                text: node.text || (depth === 0 ? `主链 ${toRoman(chainIdx)}` : '未命名节点'),
                depth: depth,
                chainIdx: chainIdx
            });
        });
        return candidates;
    }

    // 检测新增 sourceId -> targetId 实线边（合流或挂载父子边）是否会在树结构 + 已有 convergeTo 中构成有向环
    function wouldCreateConvergeCycle(data, sourceId, targetId) {
        if (!sourceId || !targetId) return false;
        if (sourceId === targetId) return true;
        const adj = new Map();
        const addEdge = (u, v) => {
            if (!u || !v) return;
            let set = adj.get(u);
            if (!set) { set = new Set(); adj.set(u, set); }
            set.add(v);
        };
        walkAllNodes(data, (n) => {
            (n.children || []).forEach(ch => addEdge(n.id, ch?.id));
            (n.branches || []).forEach(track => {
                if (Array.isArray(track)) track.forEach(bn => addEdge(n.id, bn?.id));
            });
            (n.convergeTo || []).forEach(cid => addEdge(n.id, cid));
        });
        const visited = new Set([targetId]);
        const queue = [targetId];
        while (queue.length > 0) {
            const cur = queue.shift();
            if (cur === sourceId) return true;
            const nexts = adj.get(cur);
            if (!nexts) continue;
            for (const nxt of nexts) {
                if (nxt === sourceId) return true;
                if (!visited.has(nxt)) {
                    visited.add(nxt);
                    queue.push(nxt);
                }
            }
        }
        return false;
    }

    window.MindMapModel = {
        ROMAN_NUMS,
        toRoman,
        escapeMindMapText,
        MINDMAP_PLACEHOLDER_TEXTS,
        isMindMapPlaceholderText,
        createDefaultRootNode,
        createDefaultMindMapPage,
        createDefaultMindMapData,
        migrateLegacyLateralNode,
        migrateLegacySpineNode,
        normalizeChainNodes,
        getAllMainChains,
        findNodeInSingleRoot,
        findNodeInTree,
        findParentAndListInNode,
        findParentAndList,
        isVerticalSpineNode,
        countNodesInSingle,
        countNodes,
        walkAllNodes,
        getIncomingMergeSources,
        buildRenderIndex,
        isNodeInSubtree,
        collectSubtreeIds,
        getReparentCandidates,
        wouldCreateConvergeCycle
    };
})();
