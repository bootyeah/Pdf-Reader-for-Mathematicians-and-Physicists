/**
 * mindmap-svg.js - 思维导图分层合流排版与 SVG 贝塞尔流线连接引擎
 *
 * 负责横向合流拓扑排布、主干/并行分支/合流实线与自由合并虚线避障路由、
 * 动态鼠标跟随预览路径以及连线高亮提升。
 */
(() => {
    window.createMindMapSvgEngine = function createMindMapSvgEngine(ctx) {
        // 仅用于视图排版，不写入批注；撤销、保存仍沿用原始树与连线模型。
        let convergenceLayouts = [];
        let _svgLayoutCache = null;
        let svgUpdateRaf = 0;

        function invalidateLayoutCache() {
            _svgLayoutCache = null;
        }

        function resetConvergenceLayouts() {
            convergenceLayouts = [];
            _svgLayoutCache = null;
            if (svgUpdateRaf) {
                cancelAnimationFrame(svgUpdateRaf);
                svgUpdateRaf = 0;
            }
        }

        function prepareConvergenceLayouts(data, renderIndex = null) {
            convergenceLayouts = [];
            const treeRoot = ctx.getEls().treeRoot;
            if (!treeRoot) return;
            const rows = [...treeRoot.querySelectorAll('.mm-lateral-column')];
            const lastIdx = ctx.getLastRenderIndex();
            let nodes = renderIndex?.nodeMap || (lastIdx?.dataRef === data ? lastIdx.nodeMap : null);
            if (!nodes) {
                nodes = new Map();
                ctx.walkAllNodes(data, node => nodes.set(node.id, node));
            }
            for (const row of rows) {
                if (!row.isConnected || row.closest('.mm-convergence-layout') || row.querySelector('.has-fork')) continue;
                const branches = [...row.querySelectorAll('.mm-tree-branch')];
                const entries = new Map(branches.map((branch, order) => [branch.dataset.id, {
                    id: branch.dataset.id, branch, order, parents: new Set(), next: new Set(), rank: 0
                }]));
                let shared = false;
                const connect = (source, target) => {
                    if (!entries.has(target) || source.id === target) return;
                    source.next.add(target);
                    entries.get(target).parents.add(source.id);
                };
                entries.forEach(entry => {
                    const node = nodes.get(entry.id);
                    if (!node) return;
                    if (!node.collapsed) (node.children || []).forEach(child => connect(entry, child.id));
                    (node.convergeTo || []).forEach(id => {
                        if (entries.has(id)) { connect(entry, id); shared = true; }
                    });
                });
                if (!shared) continue;
                const indegree = new Map([...entries].map(([id, entry]) => [id, entry.parents.size]));
                const ordered = [...entries.values()].filter(entry => !entry.parents.size);
                for (let i = 0; i < ordered.length; i++) {
                    const entry = ordered[i];
                    entry.next.forEach(id => {
                        const next = entries.get(id);
                        next.rank = Math.max(next.rank, entry.rank + 1);
                        indegree.set(id, indegree.get(id) - 1);
                        if (!indegree.get(id)) ordered.push(next);
                    });
                }
                if (ordered.length !== entries.size) continue;
                branches.forEach(branch => branch.remove());
                row.replaceChildren();
                row.classList.add('mm-convergence-layout');
                ordered.forEach(entry => {
                    entry.branch.querySelectorAll(':scope > .mm-children-row').forEach(el => el.remove());
                    row.appendChild(entry.branch);
                });
                convergenceLayouts.push({ row, entries, ordered });
            }
            positionConvergenceLayouts();
        }

        function positionConvergenceLayouts() {
            if (!convergenceLayouts.length) return;
            const activeLayouts = [];
            // Phase 1: 批量读取所有合流分支的卡片尺寸，避免多组布局间读写交替引发强制同步回流
            for (const layout of convergenceLayouts) {
                if (!layout.row.isConnected) continue;
                const columns = [];
                layout.ordered.forEach(entry => {
                    const card = entry.branch.querySelector(':scope > .mm-card-wrapper');
                    entry.width = card.offsetWidth;
                    entry.height = card.offsetHeight;
                    (columns[entry.rank] ||= []).push(entry);
                });
                activeLayouts.push({ row: layout.row, entries: layout.entries, ordered: layout.ordered, columns });
            }
            // Phase 2: 纯数值计算 + 批量样式写入
            for (const { row, entries, ordered, columns } of activeLayouts) {
                for (let r = columns.length - 1; r >= 0; r--) {
                    const col = columns[r] || [];
                    col.forEach(entry => {
                        const exclChildren = [...entry.next]
                            .map(id => entries.get(id))
                            .filter(ch => ch && ch.parents.size === 1);
                        if (exclChildren.length > 1) {
                            const chSpan = exclChildren.reduce((s, ch) => s + (ch.spanHeight || ch.height), 0)
                                + (exclChildren.length - 1) * 32;
                            entry.spanHeight = Math.max(entry.height, chSpan);
                        } else {
                            entry.spanHeight = entry.height;
                        }
                    });
                }
                let x = 0;
                columns.forEach(column => {
                    column.forEach(entry => {
                        entry.x = x;
                        const parents = [...entry.parents].map(id => entries.get(id));
                        entry.cy = parents.length
                            ? parents.reduce((sum, p) => sum + p.cy, 0) / parents.length
                            : 0;
                    });
                    column.sort((a, b) => a.cy - b.cy || a.order - b.order);
                    const desiredCenter = column.reduce((sum, e) => sum + e.cy, 0) / column.length;
                    let bottom = -Infinity;
                    column.forEach(entry => {
                        const halfSpan = (entry.spanHeight || entry.height) / 2;
                        entry.cy = Math.max(entry.cy, bottom + 32 + halfSpan);
                        bottom = entry.cy + halfSpan;
                    });
                    const shift = desiredCenter - column.reduce((sum, e) => sum + e.cy, 0) / column.length;
                    column.forEach(entry => { entry.cy += shift; });
                    x += Math.max(...column.map(entry => entry.width)) + 64;
                });
                const top = Math.min(...ordered.map(entry => entry.cy - entry.height / 2));
                const bottom = Math.max(...ordered.map(entry => entry.cy + entry.height / 2));
                ordered.forEach(entry => {
                    entry.branch.style.left = `${entry.x}px`;
                    entry.branch.style.top = `${entry.cy - entry.height / 2 - top}px`;
                });
                row.style.width = `${x - 64}px`;
                row.style.height = `${bottom - top}px`;
            }
        }

        function scheduleSvgConnectionsUpdate() {
            if (svgUpdateRaf) return;
            svgUpdateRaf = requestAnimationFrame(() => {
                svgUpdateRaf = 0;
                updateSvgConnections();
            });
        }

        function highlightConnections(nodeId) {
            const { selectedNodeIds } = ctx.getSelection();
            const paths = document.querySelectorAll('.mm-connector-path, .mm-connector-spine, .mm-connector-merge, .mm-connector-converge');
            const touchesSelection = path => nodeId &&
                (selectedNodeIds.has(path.dataset.parentId) || selectedNodeIds.has(path.dataset.childId));
            const activeConvergences = new Set([...paths]
                .filter(path => path.dataset.convergenceId && touchesSelection(path))
                .map(path => path.dataset.convergenceId));
            const activePaths = [];
            paths.forEach(p => {
                const active = !!(touchesSelection(p) || activeConvergences.has(p.dataset.convergenceId));
                p.classList.toggle('highlighted', active);
                const marker = p.classList.contains('mm-connector-merge') ? 'mm-merge-arrow' : 'mm-spine-arrow';
                p.setAttribute('marker-end', `url(#${marker}${active ? '-active' : ''})`);
                if (active) activePaths.push(p);
            });
            if (activePaths.length > 0) {
                const svg = document.getElementById('mindmap-svg-canvas');
                const firstPreview = svg?.querySelector('.mm-connector-merge-preview, .mm-connector-reparent-preview');
                activePaths.forEach(p => {
                    if (svg && p.parentNode === svg) {
                        if (firstPreview) svg.insertBefore(p, firstPreview);
                        else svg.appendChild(p);
                    }
                });
            }
        }

        function updateSvgConnections(options = {}) {
            if (svgUpdateRaf) {
                cancelAnimationFrame(svgUpdateRaf);
                svgUpdateRaf = 0;
            }
            const els = ctx.getEls();
            if (!els.canvas || !els.treeRoot) return;
            if (!options.skipConvergencePosition) {
                positionConvergenceLayouts();
            }

            let svg = els.svgCanvas || document.getElementById('mindmap-svg-canvas');
            if (!svg) {
                svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
                svg.id = 'mindmap-svg-canvas';
                svg.setAttribute('class', 'pointer-events-none absolute inset-0 overflow-visible');
                svg.style.zIndex = '1';
                svg.style.width = '100%';
                svg.style.height = '100%';
                els.canvas.insertBefore(svg, els.treeRoot);
            }

            svg.innerHTML = `<defs>${[
                ['mm-spine-arrow', 'var(--mm-flow-color)'], ['mm-spine-arrow-active', 'var(--mm-flow-active-color)'],
                ['mm-merge-arrow', '#818cf8'], ['mm-merge-arrow-active', '#4f46e5'],
                ['mm-reparent-arrow-active', '#d97706']
            ].map(([id, color]) => `<marker id="${id}" viewBox="0 0 10 10" refX="7.5" refY="5"
                markerWidth="8" markerHeight="8" markerUnits="userSpaceOnUse" orient="auto">
                <path d="M 1.5 1.5 C 5.5 2, 7.5 3.5, 7.5 5 C 7.5 6.5, 5.5 8, 1.5 8.5" fill="none" stroke="${color}"
                    stroke-width="${id.endsWith('-active') ? '1.8' : '1.5'}" stroke-linecap="round" />
            </marker>`).join('')}</defs>`;

            const data = options.data || ctx.getMindMapData();
            const chains = ctx.getAllMainChains(data);
            if (!chains || chains.length === 0) {
                _svgLayoutCache = null;
                return;
            }

            const canvasRect = els.canvas.getBoundingClientRect();
            const zoom = ctx.getZoom() || 1.0;
            if (zoom <= 0) return;

            const { selectedNodeId, selectedNodeIds } = ctx.getSelection();

            const cards = new Map();
            els.treeRoot.querySelectorAll('.mm-card').forEach(card => cards.set(card.dataset.id, card));
            const rects = new Map();
            function getCardEl(id) { return cards.get(id); }
            function bounds(el) {
                const r = el.getBoundingClientRect();
                return {
                    left: (r.left - canvasRect.left) / zoom,
                    right: (r.right - canvasRect.left) / zoom,
                    top: (r.top - canvasRect.top) / zoom,
                    bottom: (r.bottom - canvasRect.top) / zoom,
                    cx: (r.left + r.width / 2 - canvasRect.left) / zoom,
                    cy: (r.top + r.height / 2 - canvasRect.top) / zoom
                };
            }
            function cardBounds(id) {
                if (!rects.has(id) && cards.has(id)) rects.set(id, bounds(cards.get(id)));
                return rects.get(id);
            }
            function forkRow(id) {
                return getCardEl(id)?.closest('.mm-tree-branch')?.querySelector(':scope > .mm-fork-branches-row');
            }

            const lastIdx = ctx.getLastRenderIndex();
            const activeRenderIndex = options.renderIndex || (lastIdx && lastIdx.dataRef === data ? lastIdx : null);
            let incomingCountMap = activeRenderIndex?.incomingSolidCount || null;
            if (!incomingCountMap) {
                incomingCountMap = new Map();
                ctx.walkAllNodes(data, n => {
                    (n.children || []).forEach(c => incomingCountMap.set(c.id, (incomingCountMap.get(c.id) || 0) + 1));
                    (n.convergeTo || []).forEach(tId => incomingCountMap.set(tId, (incomingCountMap.get(tId) || 0) + 1));
                });
            }

            const usedVerticalLanes = [];
            function allocateVerticalLane(baseX, y1, y2, fromId, toId, minX = -Infinity, maxX = Infinity) {
                const minY = Math.min(y1, y2);
                const maxY = Math.max(y1, y2);
                if (maxY - minY < 2) return baseX;
                const isSharedTarget = (incomingCountMap.get(toId) || 0) > 1;
                const groupKey = isSharedTarget ? `in:${toId}` : `out:${fromId}`;

                const existingSameGroup = usedVerticalLanes.find(l =>
                    l.groupKey === groupKey && Math.abs(l.baseX - baseX) <= 8
                );
                if (existingSameGroup) {
                    existingSameGroup.minY = Math.min(existingSameGroup.minY, minY);
                    existingSameGroup.maxY = Math.max(existingSameGroup.maxY, maxY);
                    return existingSameGroup.x;
                }

                let candidateX = baseX;
                const offsets = [0, -8, 7, -15, 13, -22];
                for (const off of offsets) {
                    const testX = Math.max(minX, Math.min(maxX, baseX + off));
                    const conflict = usedVerticalLanes.some(l =>
                        l.groupKey !== groupKey &&
                        Math.abs(l.x - testX) < 5.5 &&
                        Math.min(l.maxY, maxY) > Math.max(l.minY, minY) - 4
                    );
                    if (!conflict) {
                        candidateX = testX;
                        break;
                    }
                }
                usedVerticalLanes.push({ baseX, x: candidateX, minY, maxY, groupKey });
                return candidateX;
            }

            const allCardBounds = [];
            cards.forEach((_, id) => {
                const b = cardBounds(id);
                if (b) allCardBounds.push({ id, ...b });
            });

            function routeHitsObstacles(pts, fromId, toId) {
                return window.MindMapRouter.routeHitsObstacles(allCardBounds, pts, fromId, toId);
            }
            function roundedRoute(points) {
                return window.MindMapRouter.roundedRoute(points);
            }

            const solidSegments = [];
            const solidEndpoints = [];
            const solidEndpointsByNode = new Map();
            const placedMergeRoutes = [];
            const pathFrag = document.createDocumentFragment();
            const solidPaths = [];
            const convergenceTargets = new Set();

            function pushSolidEndpoint(nodeId, x, y) {
                const ep = { nodeId, x, y };
                solidEndpoints.push(ep);
                let list = solidEndpointsByNode.get(nodeId);
                if (!list) {
                    list = [];
                    solidEndpointsByNode.set(nodeId, list);
                }
                list.push(ep);
            }

            function recordSolidRoute(fromId, toId, pts) {
                if (!Array.isArray(pts) || pts.length < 2) return;
                const first = pts[0];
                const last = pts[pts.length - 1];
                pushSolidEndpoint(fromId, first[0], first[1]);
                pushSolidEndpoint(toId, last[0], last[1]);
                for (let i = 0; i < pts.length - 1; i++) {
                    const x1 = pts[i][0], y1 = pts[i][1];
                    const x2 = pts[i + 1][0], y2 = pts[i + 1][1];
                    const len = Math.hypot(x2 - x1, y2 - y1);
                    if (len >= 1) {
                        solidSegments.push({
                            x1, y1, x2, y2, len,
                            minX: x1 < x2 ? x1 : x2,
                            maxX: x1 > x2 ? x1 : x2,
                            minY: y1 < y2 ? y1 : y2,
                            maxY: y1 > y2 ? y1 : y2,
                            ux: (x2 - x1) / len,
                            uy: (y2 - y1) / len,
                            fromId, toId
                        });
                    }
                }
            }

            function detourHorizontalObstacles(points, f, t, lane, fromId, toId) {
                const obstacles = routeHitsObstacles(points, fromId, toId);
                if (!obstacles.length) return points;
                const startX = f.right + 2;
                const exitX = Math.min(f.right + 18, lane);
                const entryX = Math.min(lane, t.left - 14);
                const minObsTop = Math.min(...obstacles.map(o => o.top));
                const maxObsBottom = Math.max(...obstacles.map(o => o.bottom));
                const corridorAbove = minObsTop - 16;
                const corridorBelow = maxObsBottom + 16;
                const midY = Math.abs(f.cy - corridorAbove) + Math.abs(t.cy - corridorAbove) <=
                             Math.abs(f.cy - corridorBelow) + Math.abs(t.cy - corridorBelow)
                    ? corridorAbove
                    : corridorBelow;
                const detourPts = [
                    [startX, f.cy],
                    [exitX, f.cy],
                    [exitX, midY],
                    [entryX, midY],
                    [entryX, t.cy],
                    [t.left - 5, t.cy]
                ];
                return routeHitsObstacles(detourPts, fromId, toId).length < obstacles.length ? detourPts : points;
            }

            function appendFlow(fromId, toId, axis, lane = null, detail = false) {
                const f = cardBounds(fromId), t = cardBounds(toId);
                if (!f || !t) return;
                let points;
                if (axis === 'vertical') {
                    const y = lane ?? (t.top - 20);
                    points = [[f.cx, f.bottom + 2], [f.cx, y], [t.cx, y], [t.cx, t.top - 5]];
                } else {
                    const start = f.right + 2;
                    const inConvLayout = Boolean(getCardEl(toId)?.closest('.mm-convergence-layout'));
                    const baseX = inConvLayout ? t.left - 28 : (lane ?? (t.left - 20));
                    const x = allocateVerticalLane(baseX, f.cy, t.cy, fromId, toId, start + 10, t.left - 12);
                    points = [[start, f.cy], [x, f.cy], [x, t.cy], [t.left - 5, t.cy]];
                    if (inConvLayout && t.left > f.right + 10) {
                        points = detourHorizontalObstacles(points, f, t, x, fromId, toId);
                    }
                }
                recordSolidRoute(fromId, toId, points);
                const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
                path.setAttribute('d', roundedRoute(points));
                path.setAttribute('class', detail ? 'mm-connector-path' : 'mm-connector-spine');
                path.setAttribute('marker-end', 'url(#mm-spine-arrow)');
                path.dataset.parentId = fromId;
                path.dataset.childId = toId;
                solidPaths.push(path);
                pathFrag.appendChild(path);
            }

            function tracksOf(node) {
                return (node.branches || []).filter(track => Array.isArray(track) && track.length);
            }

            function drawLateralConnections(node) {
                if (!node || node.collapsed) return;
                const children = node.children || [];
                const first = children.length && cardBounds(children[0].id);
                children.forEach(child => {
                    appendFlow(node.id, child.id, 'horizontal', first ? first.left - 20 : null, true);
                    drawLateralConnections(child);
                });
            }

            function drawSpineSequence(sequence, upstreamId = null, downstreamId = null, entryLane = null, exitLane = null) {
                if (!Array.isArray(sequence) || !sequence.length) return;
                if (upstreamId) appendFlow(upstreamId, sequence[0].id, 'vertical', entryLane);
                sequence.forEach((node, i) => {
                    drawLateralConnections(node);
                    const nextId = sequence[i + 1]?.id || downstreamId;
                    const lane = sequence[i + 1] ? null : exitLane;
                    const tracks = tracksOf(node);
                    if (tracks.length) {
                        const row = forkRow(node.id);
                        const r = row && bounds(row);
                        const converge = node.forkConverge !== false && nextId;
                        tracks.forEach(track => drawSpineSequence(track, node.id, converge ? nextId : null,
                            r ? r.top - 20 : null, lane ?? (r ? r.bottom + 20 : null)));
                        if (!converge && nextId) appendFlow(node.id, nextId, 'vertical', lane);
                    } else if (nextId) appendFlow(node.id, nextId, 'vertical', lane);
                });
            }

            chains.forEach(root => {
                const sequence = !root.collapsed ? (root.children || []) : [];
                const tracks = tracksOf(root);
                if (tracks.length) {
                    const row = forkRow(root.id);
                    const r = row && bounds(row);
                    const target = root.forkConverge !== false ? sequence[0]?.id : null;
                    tracks.forEach(track => drawSpineSequence(track, root.id, target,
                        r ? r.top - 20 : null, r ? r.bottom + 20 : null));
                    drawSpineSequence(sequence, target ? null : root.id);
                } else drawSpineSequence(sequence, root.id);
            });

            function drawSolidConvergeLinks(fromCard, toCard, fromId, toId, preview = false) {
                if (!fromCard || !toCard) return;
                const f = cardBounds(fromId);
                const t = cardBounds(toId);
                if (!f || !t) return;

                let points;
                const startX = f.right + 2;

                if (t.left > f.right + 10) {
                    const inConvLayout = Boolean(toCard.closest('.mm-convergence-layout'));
                    const baseLane = inConvLayout ? t.left - 28 : t.left - 20;
                    const lane = allocateVerticalLane(baseLane, f.cy, t.cy, fromId, toId, f.right + 10, t.left - 12);
                    points = detourHorizontalObstacles([[startX, f.cy], [lane, f.cy], [lane, t.cy], [t.left - 5, t.cy]], f, t, lane, fromId, toId);
                } else if (Math.abs(t.cx - f.cx) < 50) {
                    const baseLane = Math.max(f.right, t.right) + 24;
                    const lane = allocateVerticalLane(baseLane, f.cy, t.cy, fromId, toId, Math.max(f.right, t.right) + 12, Infinity);
                    points = [[startX, f.cy], [lane, f.cy], [lane, t.cy], [t.right + 5, t.cy]];
                } else if (t.right < f.left) {
                    const baseLane = Math.min(f.left, t.left) - 20;
                    const lane = allocateVerticalLane(baseLane, f.cy, t.cy, fromId, toId, -Infinity, Math.min(f.left, t.left) - 12);
                    points = [[f.left - 2, f.cy], [lane, f.cy], [lane, t.cy], [t.left - 5, t.cy]];
                } else {
                    const lane = (f.cx < t.cx) ? t.left - 20 : t.right + 20;
                    points = [[startX, f.cy], [lane, f.cy], [lane, t.cy], [t.left - 5, t.cy]];
                }

                if (!preview) recordSolidRoute(fromId, toId, points);
                const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
                path.setAttribute('d', roundedRoute(points));
                const isHighlighted = (selectedNodeId === fromId || selectedNodeId === toId || selectedNodeIds.has(fromId) || selectedNodeIds.has(toId));
                path.setAttribute('class', preview ? 'mm-connector-converge-preview' : `mm-connector-converge${isHighlighted ? ' highlighted' : ''}`);
                path.setAttribute('marker-end', 'url(#mm-spine-arrow)');
                path.dataset.parentId = fromId;
                path.dataset.childId = toId;
                if (!preview) {
                    convergenceTargets.add(toId);
                    solidPaths.push(path);
                }
                pathFrag.appendChild(path);
            }

            ctx.walkAllNodes(data, (node) => {
                if (!Array.isArray(node.convergeTo) || node.convergeTo.length === 0) return;
                const fromCard = getCardEl(node.id);
                if (!fromCard) return;
                node.convergeTo.forEach(targetId => {
                    const toCard = getCardEl(targetId);
                    if (toCard) {
                        drawSolidConvergeLinks(fromCard, toCard, node.id, targetId);
                    }
                });
            });

            const routerCtx = {
                allCardBounds,
                solidEndpoints,
                solidEndpointsByNode,
                solidSegments,
                placedMergeRoutes
            };
            const getMergeCardPort = (rect, side, isTarget, shift = 0) =>
                window.MindMapRouter.getMergeCardPort(rect, side, isTarget, shift);
            const scoreMergeCandidate = (cand, fromId, toId, bestScore = Infinity) =>
                window.MindMapRouter.scoreMergeCandidate(cand, fromId, toId, routerCtx, bestScore);

            function drawCustomMergeLinks(fromCard, toCard, fromId, toId, preview = false, targetContainer = pathFrag) {
                if (!fromCard || !toCard) return;
                const f = cardBounds(fromId) || bounds(fromCard);
                const t = cardBounds(toId) || bounds(toCard);
                if (!f || !t) return;

                const curSel = ctx.getSelection();
                const dx = t.cx - f.cx;
                const dy = t.cy - f.cy;
                const signX = dx >= 0 ? 1 : -1;
                const signY = dy >= 0 ? 1 : -1;
                const sameCol = Math.min(f.right, t.right) > Math.max(f.left, t.left) - 18;
                const sameRow = Math.min(f.bottom, t.bottom) > Math.max(f.top, t.top) - 18;
                const hFrom = dx >= 0 ? 'right' : 'left';
                const hTo = dx >= 0 ? 'left' : 'right';
                const vFrom = dy >= 0 ? 'bottom' : 'top';
                const vTo = dy >= 0 ? 'top' : 'bottom';

                const candidates = [];

                if (sameCol || Math.abs(dx) < 180) {
                    for (const bulge of [28, 46, 68]) {
                        for (const shiftMag of [0, 10]) {
                            const p1R = getMergeCardPort(f, 'right', false, signY * shiftMag);
                            const p2R = getMergeCardPort(t, 'right', true, -signY * shiftMag);
                            const laneR = Math.max(f.right, t.right) + bulge;
                            candidates.push({
                                p1: p1R,
                                cp1: { x: laneR, y: p1R.y },
                                cp2: { x: laneR, y: p2R.y },
                                p2: p2R,
                                basePenalty: (sameCol ? 8 : 30) + bulge * 0.22 + shiftMag * 0.2
                            });

                            const p1L = getMergeCardPort(f, 'left', false, signY * shiftMag);
                            const p2L = getMergeCardPort(t, 'left', true, -signY * shiftMag);
                            const laneL = Math.min(f.left, t.left) - bulge;
                            candidates.push({
                                p1: p1L,
                                cp1: { x: laneL, y: p1L.y },
                                cp2: { x: laneL, y: p2L.y },
                                p2: p2L,
                                basePenalty: (sameCol ? 8 : 30) + bulge * 0.22 + shiftMag * 0.2
                            });
                        }
                    }
                }

                if (sameRow || !sameCol) {
                    const fQuarter = Math.round((f.right - f.left) * 0.28);
                    const tQuarter = Math.round((t.right - t.left) * 0.28);
                    for (const bulge of [26, 44, 66]) {
                        for (const useQuarter of [false, true]) {
                            const sF = useQuarter ? signX * fQuarter : 0;
                            const sT = useQuarter ? -signX * tQuarter : 0;
                            const p1T = getMergeCardPort(f, 'top', false, sF);
                            const p2T = getMergeCardPort(t, 'top', true, sT);
                            const laneT = Math.min(f.top, t.top) - bulge;
                            candidates.push({
                                p1: p1T,
                                cp1: { x: p1T.x, y: laneT },
                                cp2: { x: p2T.x, y: laneT },
                                p2: p2T,
                                basePenalty: (sameRow ? 10 : 24) + bulge * 0.22 + (useQuarter ? 0 : 4)
                            });

                            const p1B = getMergeCardPort(f, 'bottom', false, sF);
                            const p2B = getMergeCardPort(t, 'bottom', true, sT);
                            const laneB = Math.max(f.bottom, t.bottom) + bulge;
                            candidates.push({
                                p1: p1B,
                                cp1: { x: p1B.x, y: laneB },
                                cp2: { x: p2B.x, y: laneB },
                                p2: p2B,
                                basePenalty: (sameRow ? 10 : 24) + bulge * 0.22 + (useQuarter ? 0 : 4)
                            });
                        }
                    }
                }

                if (!sameCol) {
                    const hGap = Math.max(16, Math.abs(dx) - ((f.right - f.left) + (t.right - t.left)) / 2);
                    const camberScale = Math.min(1, Math.max(0.45, hGap / 90));
                    for (const shift of [0, -10, 10]) {
                        for (const rawCamber of [0, -32, 32, -54, 54]) {
                            const camber = Math.round(rawCamber * camberScale);
                            const p1 = getMergeCardPort(f, hFrom, false, shift);
                            const p2 = getMergeCardPort(t, hTo, true, shift);
                            const spanX = Math.max(24, Math.min(90, Math.abs(p2.x - p1.x) * 0.45));
                            candidates.push({
                                p1,
                                cp1: { x: p1.x + p1.nx * spanX, y: p1.y + camber },
                                cp2: { x: p2.x + p2.nx * spanX, y: p2.y + camber * 0.35 },
                                p2,
                                basePenalty: 6 + Math.abs(shift) * 0.35 + Math.abs(rawCamber) * 0.16
                            });
                        }
                    }
                }

                if (!sameRow) {
                    const fShift = Math.round((f.right - f.left) * 0.24);
                    const tShift = Math.round((t.right - t.left) * 0.24);
                    const vGap = Math.max(12, Math.abs(dy) - ((f.bottom - f.top) + (t.bottom - t.top)) / 2);
                    const camberScale = Math.min(1, Math.max(0.3, vGap / 70));
                    for (const dir of [0, 1, -1]) {
                        for (const rawCamberX of [0, 26, -26, 46, -46]) {
                            const camberX = Math.round(rawCamberX * camberScale);
                            const p1 = getMergeCardPort(f, vFrom, false, dir * fShift);
                            const p2 = getMergeCardPort(t, vTo, true, dir * tShift);
                            const spanY = Math.max(12, Math.min(80, Math.abs(p2.y - p1.y) * 0.45));
                            candidates.push({
                                p1,
                                cp1: { x: p1.x + dx * 0.12 + camberX, y: p1.y + p1.ny * spanY },
                                cp2: { x: p2.x - dx * 0.12 + camberX * 0.35, y: p2.y + p2.ny * spanY },
                                p2,
                                basePenalty: 8 + Math.abs(dir) * 4 + Math.abs(rawCamberX) * 0.16
                            });
                        }
                    }
                }

                if (!sameCol && !sameRow) {
                    const fQuarter = Math.round((f.right - f.left) * 0.24);
                    const tQuarter = Math.round((t.right - t.left) * 0.24);
                    for (const s1 of [0, signX * fQuarter]) {
                        for (const s2 of [0, -signY * 9]) {
                            const p1 = getMergeCardPort(f, vFrom, false, s1);
                            const p2 = getMergeCardPort(t, hTo, true, s2);
                            candidates.push({
                                p1,
                                cp1: { x: p1.x, y: p1.y + p1.ny * Math.max(26, Math.abs(p2.y - p1.y) * 0.52) },
                                cp2: { x: p2.x + p2.nx * Math.max(30, Math.abs(p2.x - p1.x) * 0.52), y: p2.y },
                                p2,
                                basePenalty: 11 + (s1 ? 1 : 3) + Math.abs(s2) * 0.15
                            });
                        }
                    }
                    for (const s1 of [0, signY * 9]) {
                        for (const s2 of [0, -signX * tQuarter]) {
                            const p1 = getMergeCardPort(f, hFrom, false, s1);
                            const p2 = getMergeCardPort(t, vTo, true, s2);
                            candidates.push({
                                p1,
                                cp1: { x: p1.x + p1.nx * Math.max(30, Math.abs(p2.x - p1.x) * 0.52), y: p1.y },
                                cp2: { x: p2.x, y: p2.y + p2.ny * Math.max(26, Math.abs(p2.y - p1.y) * 0.52) },
                                p2,
                                basePenalty: 11 + Math.abs(s1) * 0.15 + (s2 ? 1 : 3)
                            });
                        }
                    }
                }

                let best = candidates[0];
                let bestScore = Infinity;
                for (const cand of candidates) {
                    const sc = scoreMergeCandidate(cand, fromId, toId, bestScore);
                    if (sc < bestScore) {
                        bestScore = sc;
                        best = cand;
                    }
                }

                if (!preview && best && best.pts) {
                    placedMergeRoutes.push({
                        p1: best.p1,
                        p2: best.p2,
                        pts: best.pts,
                        minX: best.minX,
                        maxX: best.maxX,
                        minY: best.minY,
                        maxY: best.maxY
                    });
                }

                const { p1, cp1, cp2, p2 } = best;
                const d = `M ${p1.x.toFixed(1)} ${p1.y.toFixed(1)} C ${cp1.x.toFixed(1)} ${cp1.y.toFixed(1)}, ${cp2.x.toFixed(1)} ${cp2.y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
                const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
                path.setAttribute('d', d);

                const isHighlighted = (curSel.selectedNodeId === fromId || curSel.selectedNodeId === toId || curSel.selectedNodeIds.has(fromId) || curSel.selectedNodeIds.has(toId));
                path.setAttribute('class', preview ? 'mm-connector-merge-preview' : `mm-connector-merge ${isHighlighted ? 'highlighted' : ''}`);
                path.setAttribute('marker-end', isHighlighted || preview ? 'url(#mm-merge-arrow-active)' : 'url(#mm-merge-arrow)');
                path.dataset.parentId = fromId;
                path.dataset.childId = toId;
                targetContainer.appendChild(path);
            }

            ctx.walkAllNodes(data, (node) => {
                if (!Array.isArray(node.mergeTo) || node.mergeTo.length === 0) return;
                const fromCard = getCardEl(node.id);
                if (!fromCard) return;
                node.mergeTo.forEach(targetId => {
                    const toCard = getCardEl(targetId);
                    if (toCard) {
                        drawCustomMergeLinks(fromCard, toCard, node.id, targetId);
                    }
                });
            });

            if (convergenceTargets.size > 0) {
                for (let i = 0; i < solidPaths.length; i++) {
                    const path = solidPaths[i];
                    if (convergenceTargets.has(path.dataset.childId)) {
                        path.classList.add('mm-connector-converge');
                        path.dataset.convergenceId = path.dataset.childId;
                    }
                }
            }
            svg.appendChild(pathFrag);
            if (selectedNodeId || selectedNodeIds.size > 0) {
                highlightConnections(selectedNodeId);
            }

            _svgLayoutCache = {
                svg,
                cards,
                cardBounds,
                solidEndpointsByNode,
                drawCustomMergeLinks
            };

            updateInteractivePreviewPaths(canvasRect, zoom);
        }

        function updateInteractivePreviewPaths(providedCanvasRect = null, providedZoom = null) {
            const els = ctx.getEls();
            const svg = els.svgCanvas || document.getElementById('mindmap-svg-canvas');
            if (!svg || !els.canvas) return;
            const interaction = ctx.getInteraction();
            const {
                mergingSourceNodeId,
                mergingSourceNodeIds,
                mergingTargetNodeId,
                mergeMouseX,
                mergeMouseY,
                reparentingSourceNodeId,
                reparentingTargetNodeId,
                reparentMouseX,
                reparentMouseY
            } = interaction;

            const activeSourceIds = (mergingSourceNodeIds && mergingSourceNodeIds.length > 0)
                ? mergingSourceNodeIds
                : (mergingSourceNodeId ? [mergingSourceNodeId] : []);
            const hasReparent = Boolean(reparentingSourceNodeId);

            if (activeSourceIds.length === 0 && !hasReparent) {
                svg.querySelectorAll('.mm-connector-merge-preview, .mm-connector-reparent-preview').forEach(p => p.remove());
                return;
            }
            if (!_svgLayoutCache || _svgLayoutCache.svg !== svg || !svg.isConnected) {
                updateSvgConnections();
                return;
            }

            const { cards, cardBounds, solidEndpointsByNode, drawCustomMergeLinks } = _svgLayoutCache;
            const canvasRect = providedCanvasRect || els.canvas.getBoundingClientRect();
            const zoom = providedZoom || ctx.getZoom() || 1.0;
            if (zoom <= 0) return;

            svg.querySelectorAll('.mm-connector-merge-preview, .mm-connector-reparent-preview').forEach(p => p.remove());
            const previewFrag = document.createDocumentFragment();
            const getMergeCardPort = (rect, side, isTarget, shift = 0) =>
                window.MindMapRouter.getMergeCardPort(rect, side, isTarget, shift);

            if (activeSourceIds.length > 0) {
                const targetCard = mergingTargetNodeId ? cards.get(mergingTargetNodeId) : null;
                if (mergingTargetNodeId && targetCard) {
                    activeSourceIds.forEach(srcId => {
                        const srcCard = cards.get(srcId);
                        if (srcCard) {
                            drawCustomMergeLinks(srcCard, targetCard, srcId, mergingTargetNodeId, true, previewFrag);
                        }
                    });
                } else if (mergeMouseX && mergeMouseY) {
                    activeSourceIds.forEach(srcId => {
                        const sB = cardBounds(srcId);
                        if (sB) {
                            const endX = (mergeMouseX - canvasRect.left) / zoom;
                            const endY = (mergeMouseY - canvasRect.top) / zoom;
                            const dx = endX - sB.cx;
                            const dy = endY - sB.cy;
                            const side = Math.abs(dx) > Math.abs(dy)
                                ? (dx >= 0 ? 'right' : 'left')
                                : (dy >= 0 ? 'bottom' : 'top');
                            let p1 = getMergeCardPort(sB, side, false, 0);
                            const srcEps = solidEndpointsByNode.get(srcId);
                            const portBusy = Boolean(srcEps && srcEps.some(ep => Math.hypot(p1.x - ep.x, p1.y - ep.y) < 9));
                            if (portBusy) {
                                const shiftDir = (side === 'left' || side === 'right') ? (dy >= 0 ? 10 : -10) : (dx >= 0 ? 14 : -14);
                                p1 = getMergeCardPort(sB, side, false, shiftDir);
                            }

                            const dist = Math.max(28, Math.hypot(endX - p1.x, endY - p1.y) * 0.42);
                            const cp1x = p1.x + p1.nx * dist + (p1.ny !== 0 ? (endX - p1.x) * 0.18 : 0);
                            const cp1y = p1.y + p1.ny * dist + (p1.nx !== 0 ? (endY - p1.y) * 0.18 : 0);
                            const cp2x = endX - (endX - p1.x) * 0.25;
                            const cp2y = endY - (endY - p1.y) * 0.25;

                            const previewPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
                            previewPath.setAttribute('d', `M ${p1.x.toFixed(1)} ${p1.y.toFixed(1)} C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${endX.toFixed(1)} ${endY.toFixed(1)}`);
                            previewPath.setAttribute('class', 'mm-connector-merge-preview');
                            previewPath.setAttribute('marker-end', 'url(#mm-merge-arrow-active)');
                            previewFrag.appendChild(previewPath);
                        }
                    });
                }
            }

            if (hasReparent && cards.has(reparentingSourceNodeId)) {
                const childB = cardBounds(reparentingSourceNodeId);
                if (childB) {
                    let startX = null, startY = null;
                    if (reparentingTargetNodeId && cards.has(reparentingTargetNodeId)) {
                        const pB = cardBounds(reparentingTargetNodeId);
                        if (pB) {
                            startX = pB.right + 2;
                            startY = pB.cy;
                        }
                    } else if (reparentMouseX && reparentMouseY) {
                        startX = (reparentMouseX - canvasRect.left) / zoom;
                        startY = (reparentMouseY - canvasRect.top) / zoom;
                    }
                    if (startX !== null && startY !== null) {
                        const endX = childB.left - 5;
                        const endY = childB.cy;
                        const dx = endX - startX;
                        const spanX = Math.max(28, Math.abs(dx) * 0.42);
                        const previewPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
                        previewPath.setAttribute('d', `M ${startX.toFixed(1)} ${startY.toFixed(1)} C ${(startX + spanX).toFixed(1)} ${startY.toFixed(1)}, ${(endX - spanX).toFixed(1)} ${endY.toFixed(1)}, ${endX.toFixed(1)} ${endY.toFixed(1)}`);
                        previewPath.setAttribute('class', 'mm-connector-reparent-preview');
                        previewPath.setAttribute('marker-end', 'url(#mm-reparent-arrow-active)');
                        previewFrag.appendChild(previewPath);
                    }
                }
            }

            if (previewFrag.childNodes.length > 0) {
                svg.appendChild(previewFrag);
            }
        }

        return {
            prepareConvergenceLayouts,
            positionConvergenceLayouts,
            scheduleSvgConnectionsUpdate,
            updateSvgConnections,
            updateInteractivePreviewPaths,
            highlightConnections,
            invalidateLayoutCache,
            resetConvergenceLayouts
        };
    };
})();
