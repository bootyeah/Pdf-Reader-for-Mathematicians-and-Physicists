/**
 * mindmap-dock.js - 思维导图底部统一命令栏与内联抽屉面板渲染器
 *
 * 负责导图页设置、数学理论角色选择、页码关联、连接/合流/融合、顺序与挂载抽屉，
 * 以及多选态/单选态/空闲态上下文工具条。
 */
(() => {
    window.createMindMapDock = function createMindMapDock(ctx) {
        const { MATH_TAGS, DOCK_TAG_TRAY_LABELS } = ctx;
        const {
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
        } = ctx.helpers;
        const actions = ctx.actions;

        function renderDockTray(data, activePage, options = {}) {
            const els = ctx.getEls();
            const tray = els.dockTray;
            if (!tray) return;

            const st = ctx.getState();
            let { activeDockTray, activeSheetTargetId, dockConnectMode } = st;
            const {
                selectedNodeId,
                selectedNodeIds,
                mergingSourceNodeId,
                mergingSourceNodeIds,
                reparentingSourceNodeId,
                lastRenderIndex
            } = st;

            if (!activeDockTray) {
                tray.hidden = true;
                tray.replaceChildren();
                return;
            }

            const prevReparentQuery = tray.querySelector('#mm-reparent-search')?.value || '';
            const prevConnectQuery = tray.querySelector('#mm-connect-search')?.value || '';
            const curReadingPage = (state.currentPhysicalPage && state.currentPhysicalPage > 0) ? state.currentPhysicalPage : 1;

            if (activeDockTray === 'sheet') {
                const pages = getMindMapPages(data);
                const targetPage = pages.find(p => p && p.id === (activeSheetTargetId || data.activePageId)) || activePage;
                if (!targetPage) {
                    ctx.setState({ activeDockTray: null });
                    tray.hidden = true;
                    tray.replaceChildren();
                    return;
                }
                tray.hidden = false;
                const curAssignedPage = targetPage.page || '';
                tray.innerHTML = `
                    <div class="mm-tray-head">
                        <span class="mm-tray-title" title="${escapeMindMapText(targetPage.title || '当前导图页')}">
                            <i class="ph ph-bookmark-simple"></i>
                            <span>导图页设置 · ${escapeMindMapText(targetPage.title || '当前页')}</span>
                        </span>
                        <button type="button" id="mm-pop-close" class="mm-tray-close" aria-label="关闭导图页设置"><i class="ph ph-x"></i></button>
                    </div>
                    <div class="mm-tray-row">
                        <button type="button" id="mm-pop-bind-cur" class="mm-tray-btn ${targetPage.page === curReadingPage ? 'is-active' : ''}">
                            <i class="ph ph-book-open-text"></i>
                            <span>当前阅读页 (P.${curReadingPage})</span>
                        </button>
                        ${targetPage.page ? `<button type="button" id="mm-pop-locate" class="mm-tray-btn" title="跳转到 PDF 第 ${targetPage.page} 页"><i class="ph ph-arrow-square-out"></i><span>定位 P.${targetPage.page}</span></button>` : ''}
                    </div>
                    <div class="mm-tray-row">
                        <input type="number" id="mm-pop-input" class="mm-tray-input" min="1" max="9999" value="${curAssignedPage}" placeholder="关联 PDF 页码…" aria-label="导图页关联 PDF 页码">
                        <button type="button" id="mm-pop-clear" class="mm-tray-btn is-danger">清除</button>
                        <button type="button" id="mm-pop-ok" class="mm-tray-btn is-primary">确定</button>
                    </div>
                    <div class="mm-tray-divider"></div>
                    <div class="mm-tray-row">
                        <input type="text" id="mm-sheet-rename-input" class="mm-tray-input" value="${escapeMindMapText(targetPage.title || '')}" placeholder="导图页名称" aria-label="导图页名称">
                        <button type="button" id="mm-sheet-rename-ok" class="mm-tray-btn">改名</button>
                        <button type="button" id="mm-sheet-add-after" class="mm-tray-btn" title="在右侧新建导图页 (Alt+T)"><i class="ph ph-plus"></i><span>新页</span></button>
                        <button type="button" id="mm-sheet-delete" class="mm-tray-btn is-danger" title="${pages.length > 1 ? '删除此导图页' : '清空重置此导图页'}" aria-label="${pages.length > 1 ? '删除此导图页' : '清空重置此导图页'}"><i class="ph ph-trash"></i></button>
                    </div>
                `;

                const input = tray.querySelector('#mm-pop-input');
                const renameInput = tray.querySelector('#mm-sheet-rename-input');
                const applySheetPdf = (nextPage) => {
                    actions.setMindMapPagePdfPage(targetPage.id, nextPage);
                    actions.closeDockTray();
                };

                tray.querySelector('#mm-pop-ok').onclick = () => {
                    const val = input.value.trim();
                    applySheetPdf(val ? parseInt(val, 10) : null);
                };
                tray.querySelector('#mm-pop-bind-cur').onclick = () => applySheetPdf(curReadingPage);
                tray.querySelector('#mm-pop-clear').onclick = () => applySheetPdf(null);
                const locateBtn = tray.querySelector('#mm-pop-locate');
                if (locateBtn) {
                    locateBtn.onclick = () => {
                        if (data.activePageId !== targetPage.id) {
                            actions.switchMindMapPage(targetPage.id, { locatePdf: true });
                        } else if (targetPage.page) {
                            actions.locatePdfPage(targetPage.page);
                        }
                        actions.closeDockTray();
                    };
                }
                const commitSheetRename = () => {
                    const nextTitle = renameInput.value.trim();
                    if (nextTitle && nextTitle !== targetPage.title) {
                        actions.renameMindMapPage(targetPage.id, nextTitle);
                    }
                    actions.closeDockTray();
                };
                tray.querySelector('#mm-sheet-rename-ok').onclick = commitSheetRename;
                tray.querySelector('#mm-sheet-add-after').onclick = () => {
                    actions.closeDockTray({ silentDock: true });
                    actions.addMindMapPage({ insertAfterId: targetPage.id });
                };
                tray.querySelector('#mm-sheet-delete').onclick = () => {
                    actions.closeDockTray({ silentDock: true });
                    actions.deleteMindMapPage(targetPage.id);
                };
                tray.querySelector('#mm-pop-close').onclick = () => actions.closeDockTray();

                input.onkeydown = (e) => {
                    e.stopPropagation();
                    if (e.key === 'Enter') {
                        e.preventDefault();
                        const val = input.value.trim();
                        applySheetPdf(val ? parseInt(val, 10) : null);
                    } else if (e.key === 'Escape') {
                        e.preventDefault();
                        actions.closeDockTray();
                    }
                };
                renameInput.onkeydown = (e) => {
                    e.stopPropagation();
                    if (e.isComposing || e.keyCode === 229) return;
                    if (e.key === 'Enter') {
                        e.preventDefault();
                        commitSheetRename();
                    } else if (e.key === 'Escape') {
                        e.preventDefault();
                        actions.closeDockTray();
                    }
                };
                if (options.focusTrayInput) {
                    input.focus({ preventScroll: true });
                    input.select();
                }
                return;
            }

            const leadId = mergingSourceNodeId || reparentingSourceNodeId || selectedNodeId || [...selectedNodeIds][0] || null;
            const idx = (lastRenderIndex && lastRenderIndex.dataRef === data) ? lastRenderIndex : null;
            const node = leadId ? (idx?.nodeMap.get(leadId) || findNodeInTree(data, leadId)) : null;
            if (!node) {
                ctx.setState({ activeDockTray: null });
                tray.hidden = true;
                tray.replaceChildren();
                return;
            }

            if (activeDockTray === 'tag') {
                tray.hidden = false;
                tray.innerHTML = `
                    <div class="mm-tray-head">
                        <span class="mm-tray-title"><i class="ph ph-tag"></i><span>${DOCK_TAG_TRAY_LABELS.title}</span></span>
                        <div class="mm-tray-head-right">
                            <button type="button" id="mm-tag-clear" class="mm-tray-link-danger">${DOCK_TAG_TRAY_LABELS.clear}</button>
                            <button type="button" id="mm-pop-close" class="mm-tray-close" aria-label="关闭角色面板"><i class="ph ph-x"></i></button>
                        </div>
                    </div>
                    <div class="mm-tray-tag-grid">
                        ${Object.entries(MATH_TAGS).map(([k, t]) => `
                            <button type="button" class="mm-tag-pick-btn mm-tag-${k} ${node.tag === k ? 'is-active' : ''}" data-key="${k}">
                                <i class="ph ${t.icon}"></i><span>${t.label}</span>
                            </button>
                        `).join('')}
                    </div>
                `;
                tray.querySelectorAll('.mm-tag-pick-btn').forEach(btn => {
                    btn.onclick = () => {
                        const k = btn.dataset.key;
                        actions.closeDockTray({ silentDock: true });
                        actions.setNodeTag(node.id, k);
                    };
                });
                tray.querySelector('#mm-tag-clear').onclick = () => {
                    actions.closeDockTray({ silentDock: true });
                    actions.setNodeTag(node.id, null);
                };
                tray.querySelector('#mm-pop-close').onclick = () => {
                    actions.closeDockTray();
                    actions.refocusSelectedCard();
                };
                return;
            }

            if (activeDockTray === 'page') {
                tray.hidden = false;
                const rawPage = Number(node.page);
                const safeNodePage = Number.isInteger(rawPage) && rawPage > 0 ? rawPage : null;
                const curAssignedPage = safeNodePage || '';
                const safeCurReading = Number.isInteger(Number(curReadingPage)) && Number(curReadingPage) > 0 ? Number(curReadingPage) : 1;
                tray.innerHTML = `
                    <div class="mm-tray-head">
                        <span class="mm-tray-title"><i class="ph ph-bookmark-simple"></i><span>设置关联页码</span></span>
                        <button type="button" id="mm-pop-close" class="mm-tray-close" aria-label="关闭页码面板"><i class="ph ph-x"></i></button>
                    </div>
                    <div class="mm-tray-row">
                        <button type="button" id="mm-pop-bind-cur" class="mm-tray-btn ${safeNodePage === safeCurReading ? 'is-active' : ''}">
                            <i class="ph ph-book-open-text"></i>
                            <span>当前阅读页 (P.${safeCurReading})</span>
                        </button>
                        ${safeNodePage ? `<button type="button" id="mm-pop-locate" class="mm-tray-btn" title="定位到 PDF 第 ${safeNodePage} 页"><i class="ph ph-arrow-square-out"></i><span>定位 P.${safeNodePage}</span></button>` : ''}
                    </div>
                    <div class="mm-tray-row">
                        <input type="number" id="mm-pop-input" class="mm-tray-input" min="1" max="9999" value="${curAssignedPage}" placeholder="输入 PDF 页码…" aria-label="PDF 页码">
                        <button type="button" id="mm-pop-clear" class="mm-tray-btn is-danger">清除</button>
                        <button type="button" id="mm-pop-ok" class="mm-tray-btn is-primary">确定</button>
                    </div>
                `;
                const input = tray.querySelector('#mm-pop-input');
                const applyNodePdf = (nextPage) => {
                    actions.closeDockTray({ silentDock: true });
                    actions.setNodePage(node.id, nextPage);
                    actions.refocusSelectedCard();
                };
                tray.querySelector('#mm-pop-ok').onclick = () => {
                    const val = input.value.trim();
                    applyNodePdf(val ? parseInt(val, 10) : null);
                };
                tray.querySelector('#mm-pop-bind-cur').onclick = () => applyNodePdf(curReadingPage);
                tray.querySelector('#mm-pop-clear').onclick = () => applyNodePdf(null);
                const locateBtn = tray.querySelector('#mm-pop-locate');
                if (locateBtn) {
                    locateBtn.onclick = () => {
                        if (node.page) actions.locatePdfPage(node.page);
                    };
                }
                tray.querySelector('#mm-pop-close').onclick = () => {
                    actions.closeDockTray();
                    actions.refocusSelectedCard();
                };
                input.onkeydown = (e) => {
                    e.stopPropagation();
                    if (e.key === 'Enter') {
                        e.preventDefault();
                        const val = input.value.trim();
                        applyNodePdf(val ? parseInt(val, 10) : null);
                    } else if (e.key === 'Escape') {
                        e.preventDefault();
                        actions.closeDockTray();
                        actions.refocusSelectedCard();
                    }
                };
                if (options.focusTrayInput) {
                    input.focus({ preventScroll: true });
                    input.select();
                }
                return;
            }

            if (activeDockTray === 'connect') {
                tray.hidden = false;
                const res = findParentAndList(data, node.id);
                const candidates = getReparentCandidates(data, node.id, true);
                const initialSources = (mergingSourceNodeIds && mergingSourceNodeIds.length > 0)
                    ? mergingSourceNodeIds
                    : (selectedNodeIds.has(node.id) ? [...selectedNodeIds] : [node.id]);
                const sources = new Set(initialSources);
                sources.add(node.id);
                const canConvergeFork = (idx ? idx.verticalSpineIds.has(node.id) : isVerticalSpineNode(data, node.id))
                    && (node.branches?.length || res?.containerType === 'fork-track');
                let mode = dockConnectMode || (sources.size > 1 ? 'converge' : 'link');

                tray.innerHTML = `
                    <div class="mm-tray-head">
                        <span class="mm-tray-title">
                            <i class="ph ph-git-merge"></i>
                            <span>连接节点${sources.size > 1 ? ` · ${sources.size} 项` : ''}</span>
                        </span>
                        <button type="button" id="mm-pop-close" class="mm-tray-close" aria-label="关闭连接面板"><i class="ph ph-x"></i></button>
                    </div>
                    ${canConvergeFork ? '<button type="button" id="mm-pop-converge-fork" class="mm-connect-secondary"><i class="ph ph-arrows-merge"></i><span>合流当前并行分支</span></button>' : ''}
                    <div class="mm-pop-tabs" role="tablist" aria-label="连接方式">
                        <button type="button" role="tab" data-mode="link" class="mm-pop-tab ${mode === 'link' ? 'is-active' : ''}" aria-selected="${mode === 'link'}">连线</button>
                        <button type="button" role="tab" data-mode="converge" class="mm-pop-tab ${mode === 'converge' ? 'is-active' : ''}" aria-selected="${mode === 'converge'}">合流</button>
                        <button type="button" role="tab" data-mode="fuse" class="mm-pop-tab ${mode === 'fuse' ? 'is-active' : ''}" aria-selected="${mode === 'fuse'}">融合</button>
                    </div>
                    <div class="mm-pop-search-wrap">
                        <div class="mm-pop-search-field">
                            <i class="ph ph-magnifying-glass mm-pop-search-icon"></i>
                            <input id="mm-connect-search" class="mm-pop-search-input" type="search" placeholder="搜索节点…" aria-label="搜索节点">
                        </div>
                        <button type="button" id="mm-pop-pick-canvas" class="mm-pop-canvas-btn ${mergingSourceNodeId ? 'is-active' : ''}" title="在画布上直接点击目标节点连线 (快捷键 M)">
                            <i class="ph ph-cursor-click"></i>
                            <span>${mergingSourceNodeId ? '点选中' : '点选'}</span>
                        </button>
                    </div>
                    ${mergingSourceNodeId ? '<div id="mm-merge-target-hint" class="mm-tray-hint is-live" role="status">点击画布目标建立连线 · 再点解除 · Esc 取消</div>' : ''}
                    <div id="mm-merge-cand-list" class="mm-connect-list custom-scrollbar"></div>
                    <button type="button" id="mm-pop-converge-next" class="mm-connect-primary"></button>
                    <div id="mm-connect-existing" style="display:none;"></div>
                `;

                const list = tray.querySelector('#mm-merge-cand-list');
                const search = tray.querySelector('#mm-connect-search');
                const primary = tray.querySelector('#mm-pop-converge-next');
                const canvasPickBtn = tray.querySelector('#mm-pop-pick-canvas');
                if (prevConnectQuery) search.value = prevConnectQuery;

                function renderCandidates() {
                    canvasPickBtn.style.display = mode === 'link' ? 'inline-flex' : 'none';
                    primary.hidden = mode !== 'converge';
                    primary.textContent = `合流为新阶段 · ${sources.size} 项`;

                    list.replaceChildren();
                    const choices = mode === 'converge'
                        ? [{ id: node.id, text: node.text || '当前节点', current: true }, ...candidates]
                        : candidates;
                    const query = search.value.trim().toLocaleLowerCase();
                    choices.filter(c => String(c.text).toLocaleLowerCase().includes(query)).forEach(cand => {
                        const row = document.createElement(mode === 'converge' ? 'label' : 'button');
                        row.className = 'mm-connect-row';
                        if (mode === 'converge') {
                            const checkbox = document.createElement('input');
                            checkbox.type = 'checkbox';
                            checkbox.checked = sources.has(cand.id);
                            checkbox.disabled = !!cand.current;
                            checkbox.onchange = () => {
                                if (checkbox.checked) sources.add(cand.id); else sources.delete(cand.id);
                                primary.textContent = `合流为新阶段 · ${sources.size} 项`;
                            };
                            row.appendChild(checkbox);
                        } else {
                            row.type = 'button';
                            const linked = node.mergeTo?.includes(cand.id);
                            row.title = mode === 'fuse' ? '将当前节点内容并入此节点' : linked ? '解除此连线' : '连线到此节点';
                            row.onclick = () => {
                                const activeSources = [...sources];
                                actions.closeDockTray({ silentDock: true });
                                if (mode === 'fuse') {
                                    actions.fuseNodeInto(node.id, cand.id);
                                } else if (activeSources.length > 1) {
                                    actions.toggleMergeLinks(activeSources, cand.id);
                                } else {
                                    actions.toggleMergeLink(node.id, cand.id);
                                }
                            };
                        }
                        const text = document.createElement('span');
                        text.textContent = cand.text || '未命名节点';
                        text.title = text.textContent;
                        const context = document.createElement('small');
                        context.textContent = cand.current ? '当前' : `主链 ${toRoman(cand.chainIdx)}`;
                        row.append(text, context);

                        if (mode === 'link') {
                            const linked = node.mergeTo?.includes(cand.id);
                            const actionBadge = document.createElement('span');
                            if (linked) {
                                actionBadge.className = 'mm-pop-linked-tag';
                                actionBadge.innerHTML = '<i class="ph ph-check"></i><span>已连</span>';
                            } else {
                                actionBadge.className = 'mm-pop-link-action';
                                actionBadge.textContent = '连接';
                            }
                            row.appendChild(actionBadge);
                        } else if (mode === 'converge' && !cand.current) {
                            const intoBtn = document.createElement('button');
                            intoBtn.type = 'button';
                            intoBtn.className = 'mm-pop-link-action';
                            intoBtn.title = '实线合流汇入此已有节点';
                            intoBtn.textContent = '汇入';
                            intoBtn.onclick = (ev) => {
                                ev.preventDefault();
                                ev.stopPropagation();
                                const activeSources = [...sources];
                                actions.closeDockTray({ silentDock: true });
                                actions.convergeNodesToNext(activeSources, cand.id);
                            };
                            row.appendChild(intoBtn);
                        } else if (mode === 'fuse') {
                            const actionBadge = document.createElement('span');
                            actionBadge.className = 'mm-pop-link-action';
                            actionBadge.style.background = '#fef3c7';
                            actionBadge.style.color = '#d97706';
                            actionBadge.textContent = '并入';
                            row.appendChild(actionBadge);
                        }

                        list.appendChild(row);
                    });
                    if (!list.children.length) list.innerHTML = '<p class="mm-pop-empty-text">无匹配节点</p>';
                }

                tray.querySelectorAll('[data-mode]').forEach(tab => {
                    tab.onclick = () => {
                        mode = tab.dataset.mode;
                        ctx.setState({ dockConnectMode: mode });
                        if (mode !== 'link' && ctx.getState().mergingSourceNodeId) {
                            actions.stopInteractiveMergeMode({ keepTray: true, silentDock: true });
                            canvasPickBtn.classList.remove('is-active');
                            const hintEl = tray.querySelector('#mm-merge-target-hint');
                            if (hintEl) hintEl.remove();
                        }
                        tray.querySelectorAll('[data-mode]').forEach(t => {
                            const active = (t === tab);
                            t.setAttribute('aria-selected', String(active));
                            t.classList.toggle('is-active', active);
                        });
                        renderCandidates();
                    };
                });
                search.oninput = renderCandidates;
                search.onkeydown = (e) => {
                    e.stopPropagation();
                    if (e.key === 'Escape') {
                        e.preventDefault();
                        actions.closeDockTray();
                        actions.refocusSelectedCard();
                    }
                };
                primary.onclick = () => {
                    const activeSources = [...sources];
                    actions.closeDockTray({ silentDock: true });
                    actions.convergeNodesToNext(activeSources);
                };
                canvasPickBtn.onclick = (e) => {
                    e.stopPropagation();
                    if (ctx.getState().mergingSourceNodeId) {
                        actions.stopInteractiveMergeMode({ keepTray: true });
                    } else {
                        actions.startInteractiveMergeMode([...sources]);
                    }
                };
                const forkBtn = tray.querySelector('#mm-pop-converge-fork');
                if (forkBtn) {
                    forkBtn.onclick = () => {
                        actions.closeDockTray({ silentDock: true });
                        actions.convergeBranches(node.id, { forceFork: true });
                    };
                }

                const links = [];
                getIncomingMergeSources(data, node.id).forEach(src => links.push({
                    source: src.id, target: node.id, solid: src.convergeTo?.includes(node.id), text: `← ${src.text || '节点'}`
                }));
                [['convergeTo', true], ['mergeTo', false]].forEach(([key, solid]) => {
                    (node[key] || []).forEach(id => {
                        const target = idx?.nodeMap.get(id) || findNodeInTree(data, id);
                        if (target) links.push({ source: node.id, target: id, solid, text: `→ ${target.text || '节点'}` });
                    });
                });
                if (links.length) {
                    const bar = document.createElement('div');
                    bar.className = 'mm-pop-links-bar';
                    bar.innerHTML = '<span class="mm-pop-links-label">已连:</span>';
                    links.forEach(link => {
                        const chip = document.createElement('span');
                        chip.className = 'mm-pop-chip';
                        chip.title = `${link.solid ? '合流' : '引用'}：${link.text}`;
                        const name = document.createElement('span');
                        name.textContent = link.text.replace(/^[←→]\s*/, '');
                        const del = document.createElement('button');
                        del.type = 'button';
                        del.setAttribute('aria-label', `解除连接：${link.text}`);
                        del.innerHTML = '×';
                        del.onclick = (e) => {
                            e.stopPropagation();
                            actions.closeDockTray({ silentDock: true });
                            if (link.solid) actions.toggleConvergeLink(link.source, link.target);
                            else actions.toggleMergeLink(link.source, link.target);
                        };
                        chip.append(name, del);
                        bar.appendChild(chip);
                    });
                    const existingWrap = tray.querySelector('#mm-connect-existing');
                    existingWrap.style.display = 'block';
                    existingWrap.replaceChildren(bar);
                }
                tray.querySelector('#mm-pop-close').onclick = () => {
                    actions.closeDockTray();
                    actions.refocusSelectedCard();
                };
                renderCandidates();
                return;
            }

            if (activeDockTray === 'move') {
                tray.hidden = false;
                const res = findParentAndList(data, node.id);
                const chains = getAllMainChains(data);
                const isChainRoot = Boolean(res && res.containerType === 'chains');
                const canReparent = !(isChainRoot && chains.length <= 1);
                const canUp = canMoveNodeStep(data, node.id, -1);
                const canDown = canMoveNodeStep(data, node.id, 1);
                const canPromote = canPromoteNode(data, node.id);
                const canDemote = canDemoteNode(data, node.id);
                const hasSub = (node.children && node.children.length > 0) || (node.branches && node.branches.length > 0);
                const candidates = canReparent ? getReparentCandidates(data, node.id) : [];

                tray.innerHTML = `
                    <div class="mm-tray-head">
                        <span class="mm-tray-title"><i class="ph ph-arrows-out-cardinal"></i><span>顺序与层级挂载</span></span>
                        <div class="mm-tray-head-right">
                            ${hasSub ? `<button type="button" id="mm-move-toggle-fold" class="mm-tray-btn" style="height:21px;padding:0 6px;font-size:10.5px;">${isChainRoot ? '折叠/展开子支' : (node.collapsed ? '展开下属' : '折叠下属')}</button>` : ''}
                            <button type="button" id="mm-pop-close" class="mm-tray-close" aria-label="关闭移动面板"><i class="ph ph-x"></i></button>
                        </div>
                    </div>
                    <div class="mm-tray-move-grid">
                        <button type="button" id="mm-move-up" class="mm-tray-btn" ${canUp ? '' : 'disabled'} title="同级上移 / 前移 (Alt+↑)"><i class="ph ph-arrow-up"></i><span>上移</span></button>
                        <button type="button" id="mm-move-down" class="mm-tray-btn" ${canDown ? '' : 'disabled'} title="同级下移 / 后移 (Alt+↓)"><i class="ph ph-arrow-down"></i><span>下移</span></button>
                        <button type="button" id="mm-move-promote" class="mm-tray-btn" ${canPromote ? '' : 'disabled'} title="提升一层级 (Alt+←)"><i class="ph ph-arrow-left"></i><span>升级</span></button>
                        <button type="button" id="mm-move-demote" class="mm-tray-btn" ${canDemote ? '' : 'disabled'} title="挂载为上一同级的子节点 (Alt+→)"><i class="ph ph-arrow-right"></i><span>降级</span></button>
                    </div>
                    ${canReparent ? `
                        <div class="mm-tray-divider"></div>
                        <div class="mm-pop-search-wrap">
                            <div class="mm-pop-search-field">
                                <i class="ph ph-magnifying-glass mm-pop-search-icon"></i>
                                <input id="mm-reparent-search" class="mm-pop-search-input" type="search" placeholder="搜索新父节点…" aria-label="搜索新父节点">
                            </div>
                            <button type="button" id="mm-reparent-pick-canvas" class="mm-pop-canvas-btn ${reparentingSourceNodeId === node.id ? 'is-active' : ''}" title="在画布上直接点击新父节点 (快捷键 R)">
                                <i class="ph ph-cursor-click"></i>
                                <span>${reparentingSourceNodeId === node.id ? '点选中' : '点选'}</span>
                            </button>
                        </div>
                        ${reparentingSourceNodeId === node.id ? '<div id="mm-reparent-target-hint" class="mm-tray-hint is-live" role="status">直接点击画布上的新父节点完成挂载 · Esc 取消</div>' : ''}
                        <div id="mm-reparent-list" class="mm-connect-list custom-scrollbar"></div>
                    ` : ''}
                `;

                tray.querySelector('#mm-move-up').onclick = () => actions.moveNodeStep(node.id, -1);
                tray.querySelector('#mm-move-down').onclick = () => actions.moveNodeStep(node.id, 1);
                tray.querySelector('#mm-move-promote').onclick = () => actions.promoteNode(node.id);
                tray.querySelector('#mm-move-demote').onclick = () => actions.demoteNode(node.id);
                const foldBtn = tray.querySelector('#mm-move-toggle-fold');
                if (foldBtn) {
                    foldBtn.onclick = () => actions.toggleNodeCollapse(node.id);
                }
                tray.querySelector('#mm-pop-close').onclick = () => {
                    actions.closeDockTray();
                    actions.refocusSelectedCard();
                };

                if (canReparent) {
                    const listEl = tray.querySelector('#mm-reparent-list');
                    const searchInput = tray.querySelector('#mm-reparent-search');
                    const canvasBtn = tray.querySelector('#mm-reparent-pick-canvas');
                    const currentParentId = res && res.parent ? res.parent.id : null;
                    if (prevReparentQuery) searchInput.value = prevReparentQuery;

                    const renderReparentList = () => {
                        listEl.replaceChildren();
                        const q = searchInput.value.trim().toLocaleLowerCase();
                        const filtered = candidates.filter(c => String(c.text || '').toLocaleLowerCase().includes(q));
                        filtered.forEach(cand => {
                            const isCurParent = (cand.id === currentParentId);
                            const btn = document.createElement('button');
                            btn.type = 'button';
                            btn.className = 'mm-connect-row';
                            btn.style.paddingLeft = `${Math.min(cand.depth, 4) * 10 + 6}px`;
                            btn.innerHTML = `
                                <i class="ph ${cand.depth === 0 ? 'ph-compass' : 'ph-arrow-elbow-down-right'} text-gray-400 text-xs shrink-0"></i>
                                <span class="truncate">${escapeMindMapText(cand.text)}</span>
                                ${isCurParent ? '<small style="color:#2563eb;background:#eff6ff;">当前父级</small>' : `<small>主链 ${toRoman(cand.chainIdx)}</small>`}
                            `;
                            btn.onclick = () => {
                                actions.closeDockTray({ silentDock: true });
                                actions.reparentNode(node.id, cand.id);
                            };
                            listEl.appendChild(btn);
                        });
                        if (!listEl.children.length) {
                            listEl.innerHTML = '<p class="mm-pop-empty-text">无匹配节点</p>';
                        }
                    };

                    searchInput.oninput = renderReparentList;
                    searchInput.onkeydown = (e) => {
                        e.stopPropagation();
                        if (e.key === 'Escape') {
                            e.preventDefault();
                            actions.closeDockTray();
                            actions.refocusSelectedCard();
                        }
                    };
                    canvasBtn.onclick = (ev) => {
                        ev.stopPropagation();
                        if (ctx.getState().reparentingSourceNodeId === node.id) {
                            actions.stopInteractiveReparentMode({ keepTray: true });
                        } else {
                            actions.startInteractiveReparentMode(node.id);
                        }
                    };
                    renderReparentList();
                }
            }
        }

        function renderCommandDock(options = {}) {
            const els = ctx.getEls();
            if (!els.dock || !els.dockBar) return;

            const data = peekMindMapData();
            const activePage = getActiveMindMapPage(data);
            const chains = getAllMainChains(data);
            const st = ctx.getState();
            let { activeDockTray } = st;
            const {
                selectedNodeId,
                selectedNodeIds,
                mergingSourceNodeId,
                reparentingSourceNodeId,
                lastRenderIndex
            } = st;
            const count = selectedNodeIds.size;

            els.dock.classList.toggle('is-idle', count === 0 && activeDockTray !== 'sheet');

            // 1. 多节点选中态：聚焦批量合流与批量连线
            if (count > 1) {
                if (activeDockTray && activeDockTray !== 'connect') {
                    activeDockTray = null;
                    ctx.setState({ activeDockTray: null, activeSheetTargetId: null });
                }
                els.dockBar.innerHTML = `
                    <span class="mm-dock-sel-badge">已选 ${count} 项</span>
                    <button type="button" id="mm-dock-multi-converge" class="mm-dock-btn mm-dock-pill mm-dock-primary" title="将所选节点实线合流至新阶段节点 (Enter)">
                        <i class="ph ph-arrows-merge"></i><span>合流新节点</span>
                    </button>
                    <button type="button" id="mm-dock-multi-connect" class="mm-dock-btn mm-dock-pill ${(activeDockTray === 'connect' || mergingSourceNodeId) ? 'is-active' : ''}" title="连线或合流至已有目标节点 (M)">
                        <i class="ph ph-git-merge"></i><span>连线目标</span>
                    </button>
                    <button type="button" id="mm-dock-multi-clear" class="mm-dock-btn" title="取消多选 (Esc)" aria-label="取消多选">
                        <i class="ph ph-x"></i>
                    </button>
                `;
                els.dockBar.querySelector('#mm-dock-multi-converge').onclick = () => {
                    actions.closeDockTray({ silentDock: true });
                    actions.convergeNodesToNext([...selectedNodeIds]);
                };
                els.dockBar.querySelector('#mm-dock-multi-connect').onclick = () => {
                    actions.toggleDockTray('connect', null, { mode: 'link' });
                };
                els.dockBar.querySelector('#mm-dock-multi-clear').onclick = () => {
                    actions.closeDockTray({ silentDock: true });
                    actions.selectNode(null, false);
                };
                renderDockTray(data, activePage, options);
                return;
            }

            // 2. 单节点选中态：纯图标紧凑上下文操作栏
            const singleId = selectedNodeId || (count === 1 ? [...selectedNodeIds][0] : null);
            const dockIdx = (lastRenderIndex && lastRenderIndex.dataRef === data) ? lastRenderIndex : null;
            const node = singleId ? (dockIdx?.nodeMap.get(singleId) || findNodeInTree(data, singleId)) : null;
            if (node) {
                const res = findParentAndList(data, node.id);
                const isChainRoot = Boolean(res && res.containerType === 'chains');
                const isPrimaryRoot = Boolean(data.root && data.root.id === node.id && chains.length <= 1);
                const isVerticalMain = dockIdx ? dockIdx.verticalSpineIds.has(node.id) : isVerticalSpineNode(data, node.id);
                const hasForkTracks = Array.isArray(node.branches) && node.branches.some(t => Array.isArray(t) && t.length > 0);
                const forkOwner = hasForkTracks ? node : (res?.containerType === 'fork-track' ? res.parent : null);
                let needsForkConverge = false;
                if (isVerticalMain && forkOwner) {
                    const ownerIsRoot = chains.some(c => c && c.id === forkOwner.id);
                    const ownerRes = ownerIsRoot ? null : findParentAndList(data, forkOwner.id);
                    const ownerHasDownstream = ownerIsRoot
                        ? Boolean(!forkOwner.collapsed && Array.isArray(forkOwner.children) && forkOwner.children.length > 0)
                        : Boolean(ownerRes && ownerRes.list && ownerRes.index < ownerRes.list.length - 1);
                    needsForkConverge = forkOwner.forkConverge === false || !ownerHasDownstream;
                }
                const hasTag = Boolean(node.tag && MATH_TAGS[node.tag]);
                const hasPage = Boolean(node.page && node.page > 0);
                const incomingCount = dockIdx ? (dockIdx.incomingMergeCount.get(node.id) || 0) : getIncomingMergeSources(data, node.id).length;
                const hasLinks = Boolean(
                    (Array.isArray(node.mergeTo) && node.mergeTo.length > 0) ||
                    (Array.isArray(node.convergeTo) && node.convergeTo.length > 0) ||
                    incomingCount > 0
                );

                const downTitle = isChainRoot
                    ? '向下推进主链阶段 (Enter)'
                    : (isVerticalMain ? '向下推进下一阶段 (Enter)' : '向下添加同级节点 (Enter)');
                const rightTitle = isChainRoot
                    ? '在右侧新建并列主链 (Tab)'
                    : '向右展开子分支 (Tab)';
                const tagTitle = hasTag
                    ? `数学角色：${MATH_TAGS[node.tag].label}（点击更改）`
                    : `标记${DOCK_TAG_TRAY_LABELS.title}`;
                const pageTitle = hasPage
                    ? `已关联 P.${node.page}（左键修改 · 右键切换当前页 P）`
                    : '关联 PDF 页码（左键设置 · 右键绑定当前页 P）';
                const delTitle = isPrimaryRoot
                    ? '清空重置导图 (Del)'
                    : (isChainRoot ? '删除整条主链 (Del)' : '删除节点 (Del)');

                els.dockBar.innerHTML = `
                    <button type="button" id="mm-dock-add-down" class="mm-dock-btn" title="${downTitle}" aria-label="${downTitle}">
                        <i class="ph ph-rows-plus-bottom"></i>
                    </button>
                    <button type="button" id="mm-dock-add-right" class="mm-dock-btn" title="${rightTitle}" aria-label="${rightTitle}">
                        <i class="ph ph-columns-plus-right"></i>
                    </button>
                    ${isVerticalMain ? `
                        <button type="button" id="mm-dock-fork" class="mm-dock-btn" title="向下拆分并行推演 (Shift+Enter)" aria-label="向下拆分并行推演">
                            <i class="ph ph-git-fork"></i>
                        </button>
                    ` : ''}
                    ${needsForkConverge ? `
                        <button type="button" id="mm-dock-converge-fork" class="mm-dock-btn" title="合流并行分支至下游主节点" aria-label="合流并行分支为主节点">
                            <i class="ph ph-arrows-merge"></i>
                        </button>
                    ` : ''}
                    <span class="mm-dock-sep" aria-hidden="true"></span>
                    <button type="button" id="mm-dock-edit" class="mm-dock-btn" title="编辑内容与公式 (双击 / F2)" aria-label="编辑节点">
                        <i class="ph ph-pencil-simple"></i>
                    </button>
                    <button type="button" id="mm-dock-tag" class="mm-dock-btn ${activeDockTray === 'tag' ? 'is-active' : ''} ${hasTag ? 'has-value' : ''}" title="${tagTitle}" aria-label="${DOCK_TAG_TRAY_LABELS.title}">
                        <i class="ph ph-tag"></i>
                    </button>
                    <button type="button" id="mm-dock-page" class="mm-dock-btn ${activeDockTray === 'page' ? 'is-active' : ''} ${hasPage ? 'has-value' : ''}" title="${pageTitle}" aria-label="关联页码">
                        <i class="ph ph-bookmark-simple"></i>
                    </button>
                    <span class="mm-dock-sep" aria-hidden="true"></span>
                    <button type="button" id="mm-dock-connect" class="mm-dock-btn ${(activeDockTray === 'connect' || mergingSourceNodeId) ? 'is-active' : ''} ${hasLinks ? 'has-value' : ''}" title="连接节点：连线、合流与内容融合 (M)" aria-label="连接节点">
                        <i class="ph ph-git-merge"></i>
                    </button>
                    <button type="button" id="mm-dock-move" class="mm-dock-btn ${(activeDockTray === 'move' || reparentingSourceNodeId) ? 'is-active' : ''}" title="调整顺序、升降级与挂载父节点 (Alt+方向键 / R)" aria-label="顺序与挂载">
                        <i class="ph ph-arrows-out-cardinal"></i>
                    </button>
                    <span class="mm-dock-sep" aria-hidden="true"></span>
                    <button type="button" id="mm-dock-delete" class="mm-dock-btn mm-dock-danger" title="${delTitle}" aria-label="${delTitle}">
                        <i class="ph ph-trash"></i>
                    </button>
                `;

                els.dockBar.querySelector('#mm-dock-add-down').onclick = () => {
                    actions.closeDockTray({ silentDock: true });
                    if (isChainRoot) actions.addChildNode(node.id);
                    else actions.addSiblingNode(node.id);
                };
                els.dockBar.querySelector('#mm-dock-add-right').onclick = () => {
                    actions.closeDockTray({ silentDock: true });
                    if (isChainRoot) actions.addMainChain(null, node.id);
                    else actions.addChildNode(node.id);
                };
                const forkBtn = els.dockBar.querySelector('#mm-dock-fork');
                if (forkBtn) {
                    forkBtn.onclick = () => {
                        actions.closeDockTray({ silentDock: true });
                        actions.forkNodeBranch(node.id);
                    };
                }
                const convForkBtn = els.dockBar.querySelector('#mm-dock-converge-fork');
                if (convForkBtn) {
                    convForkBtn.onclick = () => {
                        actions.closeDockTray({ silentDock: true });
                        actions.convergeBranches(node.id, { forceFork: true });
                    };
                }
                els.dockBar.querySelector('#mm-dock-edit').onclick = () => {
                    actions.closeDockTray({ silentDock: true });
                    actions.startEditingNode(node.id);
                };
                els.dockBar.querySelector('#mm-dock-tag').onclick = () => actions.toggleDockTray('tag');
                const pageBtn = els.dockBar.querySelector('#mm-dock-page');
                pageBtn.onclick = () => actions.toggleDockTray('page');
                pageBtn.oncontextmenu = (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    actions.closeDockTray({ silentDock: true });
                    const curPage = (state.currentPhysicalPage && state.currentPhysicalPage > 0) ? state.currentPhysicalPage : 1;
                    actions.setNodePage(node.id, node.page === curPage ? null : curPage);
                };
                els.dockBar.querySelector('#mm-dock-connect').onclick = () => actions.toggleDockTray('connect');
                els.dockBar.querySelector('#mm-dock-move').onclick = () => actions.toggleDockTray('move');
                els.dockBar.querySelector('#mm-dock-delete').onclick = () => {
                    actions.closeDockTray({ silentDock: true });
                    actions.deleteNode(node.id);
                };

                renderDockTray(data, activePage, options);
                return;
            }

            // 3. 画布空闲态：安静轻量的全局快捷胶囊
            if (activeDockTray && activeDockTray !== 'sheet') {
                activeDockTray = null;
                ctx.setState({ activeDockTray: null });
            }
            els.dockBar.innerHTML = `
                <button type="button" id="mm-dock-add-chain" class="mm-dock-btn mm-dock-pill" title="新建一条并列主链 (Alt+N)">
                    <i class="ph ph-plus"></i><span>主链</span>
                </button>
                <span class="mm-dock-sep" aria-hidden="true"></span>
                <button type="button" id="mm-dock-sheet-btn" class="mm-dock-btn mm-dock-pill ${activeDockTray === 'sheet' ? 'is-active' : ''} ${activePage?.page ? 'has-value' : ''}" title="导图页设置与关联页码 (左键设置 · 右键绑定当前页 P)">
                    <i class="ph ph-bookmark-simple"></i><span>${activePage?.page ? `P.${activePage.page}` : '本页'}</span>
                </button>
                <button type="button" id="mm-dock-fit-btn" class="mm-dock-btn" title="自适应全图视野 (Ctrl+0)" aria-label="自适应全图视野">
                    <i class="ph ph-corners-out"></i>
                </button>
                <button type="button" id="mm-dock-expand-btn" class="mm-dock-btn" title="展开 / 折叠所有子分支" aria-label="展开或折叠所有子分支">
                    <i class="ph ph-arrows-in-line-vertical"></i>
                </button>
            `;
            els.dockBar.querySelector('#mm-dock-add-chain').onclick = () => {
                actions.closeDockTray({ silentDock: true });
                actions.addMainChain();
            };
            const sheetBtn = els.dockBar.querySelector('#mm-dock-sheet-btn');
            sheetBtn.onclick = () => actions.toggleDockTray('sheet', activePage?.id);
            sheetBtn.oncontextmenu = (e) => {
                e.preventDefault();
                e.stopPropagation();
                if (!activePage) return;
                actions.closeDockTray({ silentDock: true });
                const curPage = (state.currentPhysicalPage && state.currentPhysicalPage > 0) ? state.currentPhysicalPage : 1;
                actions.setMindMapPagePdfPage(activePage.id, activePage.page === curPage ? null : curPage);
            };
            els.dockBar.querySelector('#mm-dock-fit-btn').onclick = () => actions.centerView(true, true);
            els.dockBar.querySelector('#mm-dock-expand-btn').onclick = () => actions.toggleAllNodes(null);

            renderDockTray(data, activePage, options);
        }

        return {
            renderDockTray,
            renderCommandDock
        };
    };
})();
