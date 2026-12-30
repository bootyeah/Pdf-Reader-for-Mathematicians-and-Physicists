// 思维导图与批注共用的旁侧预览；只渲染草稿，不改写批注或撤销记录。
(() => {
    let active = null;

    function open(input, anchor, { onCaretMove = null } = {}) {
        active?.();
        const panel = document.createElement('aside');
        panel.className = 'latex-live-preview';
        panel.setAttribute('aria-label', 'LaTeX 实时预览');
        const viewport = document.createElement('div');
        viewport.className = 'latex-preview-viewport';
        const body = document.createElement('div');
        body.className = 'latex-preview-body';
        const cursor = document.createElement('div');
        cursor.className = 'latex-preview-cursor';
        cursor.setAttribute('aria-hidden', 'true');
        const innerCursor = document.createElement('div');
        innerCursor.className = 'latex-preview-inner-cursor';
        innerCursor.setAttribute('aria-hidden', 'true');
        innerCursor.hidden = true;
        viewport.append(body, cursor, innerCursor);
        panel.append(viewport);
        document.body.appendChild(panel);
        // 预览与所依附的小窗（如文本编辑框）保持同一层级、一起置顶。
        window.FloatingWindowLayers?.attach(panel, anchor);

        // 浏览预览时保持输入焦点，避免导图的 blur 保存和批注的外部点击保存。
        panel.addEventListener('mousedown', e => { e.preventDefault(); e.stopPropagation(); });
        for (const event of ['pointerdown', 'click', 'dblclick', 'wheel']) {
            panel.addEventListener(event, e => e.stopPropagation());
        }
        // 与正文文本块一致：在预览上右键，把输入框光标挪到对应的源码位置。
        panel.addEventListener('contextmenu', e => {
            e.preventDefault();
            e.stopPropagation();
            moveCaretFromPreview(e.clientX, e.clientY);
        });
        body.addEventListener('click', e => {
            const typo = e.target.closest?.('.typo-underline');
            if (typo && typo.dataset.typoId) {
                window.TypoChecker?.focusIssueFromPreview?.(typo.dataset.typoId, typo.getBoundingClientRect());
            }
        });

        function moveCaretFromPreview(clientX, clientY) {
            if (closed || typeof textAnnotationOffsetAtPoint !== 'function') return;
            const source = lastText ?? '';
            let index = textAnnotationOffsetAtPoint(body, source, clientX, clientY);
            // 防抖期间画面可能仍是上一版；按公共前后缀把偏移换算到当前输入。
            const current = input.value;
            if (source !== current) {
                let prefix = 0, suffix = 0;
                while (prefix < source.length && prefix < current.length && source[prefix] === current[prefix]) prefix++;
                while (suffix < source.length - prefix && suffix < current.length - prefix
                    && source[source.length - 1 - suffix] === current[current.length - 1 - suffix]) suffix++;
                if (index >= source.length - suffix) index += current.length - source.length;
                else if (index > prefix) index = Math.min(index, current.length - suffix);
            }
            index = Math.max(0, Math.min(index, current.length));
            input.focus({ preventScroll: true });
            input.setSelectionRange(index, index);
            scrollInputToCaret(index);
            paint();
            onCaretMove?.(index);
        }
        // setSelectionRange 不会自动滚动 textarea；复用公共镜像排版滚动逻辑。
        function scrollInputToCaret(index) {
            window.scrollTextareaToCaret?.(input, index);
        }

        let timer, frame = 0, positioning = false, lastText, lastCursor, lastInjectedHtml = null, lastPosition, closed = false;
        function paint() {
            const index = input.selectionStart ?? 0;
            if (closed || (input.value === lastText && index === lastCursor)) return;
            const nextText = input.value;
            const nextInjectedHtml = injectPhantomCursor(nextText, index, 'latex-preview-phantom');
            const sameText = nextText === lastText && body.childNodes.length > 0;
            const sameDom = sameText && nextInjectedHtml === lastInjectedHtml;
            const relocatedPlain = !sameDom && sameText && Boolean(nextText)
                && typeof window.relocatePlainTextPhantom === 'function'
                && window.relocatePlainTextPhantom(body, nextText, index, 'latex-preview-phantom');
            lastText = nextText;
            lastCursor = index;
            lastInjectedHtml = nextInjectedHtml;
            if (!sameDom && !relocatedPlain) {
                body.classList.toggle('is-empty', !lastText.trim());
                // 独立的幻影节点命名，避免与正文红标的清理、定位相互干扰。
                body.innerHTML = nextInjectedHtml;
                if (!lastText) body.appendChild(document.createTextNode('输入内容后在此预览'));
                renderLatex(body, null, null, { markdownApplied: true });
                window.TypoChecker?.decoratePreview?.(body, lastText);
            }
            followCursor = true;
            if (!positioning) schedulePosition();
        }
        let followCursor = false, lastLayout, lastSyncedKey = '', cursorFrame = 0;
        function syncCursor() {
            const phantom = body.querySelector('#latex-preview-phantom, #latex-preview-phantom-block');
            cursor.hidden = !phantom;
            if (!phantom) {
                innerCursor.hidden = true;
                lastSyncedKey = '';
                return;
            }
            const isBlock = phantom.id === 'latex-preview-phantom-block';
            const kd = isBlock ? phantom.querySelector('.katex-display') : null;
            const kdScrollLeft = kd ? Math.round(kd.scrollLeft) : 0;
            const syncKey = `${lastText?.length ?? 0}:${lastCursor}:${Math.round(body.scrollTop)}:${Math.round(body.scrollLeft)}:${body.scrollHeight}:${kdScrollLeft}:${lastPosition || ''}`;
            if (!followCursor && syncKey === lastSyncedKey && phantom === lastSyncedPhantom) {
                return;
            }
            lastSyncedPhantom = phantom;
            let rect = phantom.getBoundingClientRect();
            let innerRect = isBlock && typeof window.formulaCursorRect === 'function'
                ? window.formulaCursorRect(phantom, lastText, lastCursor)
                : null;
            const visible = body.getBoundingClientRect();
            const layout = Math.round(rect.top - visible.top + body.scrollTop);
            if (layout !== lastLayout) followCursor = true;
            lastLayout = layout;
            if (followCursor) {
                const margin = parseFloat(getComputedStyle(body).paddingTop) + 8;
                const focus = innerRect || rect;
                let scrolled = false;
                if (focus.top < visible.top + margin) {
                    body.scrollTop -= visible.top + margin - focus.top;
                    scrolled = true;
                } else if (focus.top + focus.height > visible.bottom - margin) {
                    body.scrollTop += (focus.top + focus.height) - (visible.bottom - margin);
                    scrolled = true;
                }
                if (innerRect && kd && kd.scrollWidth > kd.clientWidth) {
                    const kr = kd.getBoundingClientRect();
                    if (innerRect.left < kr.left + 8) {
                        kd.scrollLeft -= kr.left + 8 - innerRect.left;
                        scrolled = true;
                    } else if (innerRect.left > kr.right - 8) {
                        kd.scrollLeft += innerRect.left - (kr.right - 8);
                        scrolled = true;
                    }
                }
                if (scrolled) {
                    rect = phantom.getBoundingClientRect();
                    if (isBlock && typeof window.formulaCursorRect === 'function') {
                        innerRect = window.formulaCursorRect(phantom, lastText, lastCursor);
                    }
                }
                followCursor = false;
            }
            const finalKdScrollLeft = kd ? Math.round(kd.scrollLeft) : 0;
            lastSyncedKey = `${lastText?.length ?? 0}:${lastCursor}:${Math.round(body.scrollTop)}:${Math.round(body.scrollLeft)}:${body.scrollHeight}:${finalKdScrollLeft}:${lastPosition || ''}`;
            const origin = viewport.getBoundingClientRect();
            paintVirtualCursor(cursor, rect, !isBlock, origin);
            if (innerRect) {
                innerCursor.hidden = false;
                paintVirtualCursor(innerCursor, innerRect, true, origin, 6);
            } else {
                innerCursor.hidden = true;
            }
        }
        let lastSyncedPhantom = null;
        function update() {
            clearTimeout(timer);
            const hasGraphics = LATEX_CONFIG.environments.some(env => input.value.includes(`\\begin{${env}}`));
            timer = setTimeout(paint, hasGraphics ? 300 : 30);
            schedulePosition();
        }
        function position() {
            frame = 0;
            if (closed) return;
            positioning = true;
            try {
                const rect = anchor.getBoundingClientRect();
                if (!input.isConnected || !rect.width || !rect.height) { close(); return; }
                const gap = 10, margin = 8;
                const toolbarBottom = typeof window.getReaderHeaderHeight === 'function'
                    ? window.getReaderHeaderHeight()
                    : (document.getElementById('main-toolbar')?.getBoundingClientRect().bottom || 56);
                const safeTop = Math.max(margin, Math.ceil(toolbarBottom) + 8);
                const width = Math.min(320, innerWidth - margin * 2);
                const height = Math.min(Math.max(rect.height, 180), 400, Math.max(120, innerHeight - safeTop - margin));
                const sideTop = Math.max(safeTop, Math.min(rect.top, innerHeight - height - margin));
                const offLeft = rect.right <= margin + 12;
                const offRight = rect.left >= innerWidth - margin - 12;
                panel.classList.toggle('is-offscreen-preview', offLeft || offRight);

                let placement = null;
                if (offLeft || offRight) {
                    // 副屏编辑（贴附导图或无界草稿本落在电脑屏幕外）时，预览框稳固锚定在主屏对应侧边缘，绝不被顶部工具栏或侧栏遮挡
                    let left;
                    if (offLeft) {
                        const sidebarEl = document.getElementById('sidebar');
                        const sr = (sidebarEl && !sidebarEl.classList.contains('hidden')) ? sidebarEl.getBoundingClientRect() : null;
                        const minLeft = (sr && sr.width > 20 && sr.right < innerWidth - width - 20)
                            ? Math.ceil(sr.right) + 10
                            : (margin + 4);
                        left = Math.min(minLeft, innerWidth - width - margin);
                    } else {
                        left = Math.max(margin, innerWidth - width - margin - 4);
                    }
                    placement = { left, top: sideTop, maxHeight: height };
                } else {
                    // 优先放在输入框左右两侧；窄视口下左右都放不下时回退到上下空隙，避免遮挡编辑窗本身。
                    const sides = [
                        { left: rect.right + gap, top: sideTop, maxHeight: height },
                        { left: rect.left - width - gap, top: sideTop, maxHeight: height }
                    ];
                    const candidates = sides.filter(p => p.left >= margin && p.left + width <= innerWidth - margin);
                    if (!candidates.length) {
                        const alignedLeft = Math.max(margin, Math.min(rect.left, innerWidth - width - margin));
                        const belowSpace = innerHeight - margin - (rect.bottom + gap);
                        const aboveSpace = (rect.top - gap) - safeTop;
                        const vertical = [];
                        if (belowSpace >= 80) {
                            const h = Math.min(height, belowSpace);
                            vertical.push({ left: alignedLeft, top: rect.bottom + gap, maxHeight: h, space: belowSpace });
                        }
                        if (aboveSpace >= 80) {
                            const h = Math.min(height, aboveSpace);
                            vertical.push({ left: alignedLeft, top: rect.top - gap - h, maxHeight: h, space: aboveSpace });
                        }
                        vertical.sort((a, b) => b.space - a.space);
                        candidates.push(...vertical);
                    }
                    // 两侧都放不下时，贴着空间更大的一侧并夹进视口。
                    const roomRight = innerWidth - rect.right, roomLeft = rect.left;
                    placement = candidates[0] || {
                        left: roomRight >= roomLeft ? innerWidth - width - margin : margin, top: sideTop, maxHeight: height
                    };
                }
                const { left, top, maxHeight } = placement;
                const nextPosition = [left, top, width, maxHeight].map(Math.round).join(',');
                if (nextPosition !== lastPosition) {
                    lastPosition = nextPosition;
                    Object.assign(panel.style, { left: left + 'px', top: top + 'px', width: width + 'px', height: maxHeight + 'px' });
                }
                // 方向键、鼠标选字、Tab 占位和程序设置选区都可能不触发 input。
                if (input.value === lastText && (input.selectionStart ?? 0) !== lastCursor) paint();
                syncCursor();
            } finally {
                positioning = false;
            }
        }
        function schedulePosition() {
            if (closed || frame) return;
            frame = requestAnimationFrame(position);
        }
        function scheduleCursorSync() {
            if (closed || cursorFrame || frame) return;
            cursorFrame = requestAnimationFrame(() => {
                cursorFrame = 0;
                if (!closed) syncCursor();
            });
        }
        const onSelectionChange = () => {
            if (document.activeElement === input) schedulePosition();
        };
        const onWindowScroll = (e) => {
            const t = e && e.target;
            // 预览窗自身滚动（body 纵向滚动或公式块横向滚动）只需轻量同步虚拟光标，无需重算面板定位。
            if (t === body || (t && panel.contains(t))) {
                scheduleCursorSync();
                return;
            }
            if (t && t !== document && t !== window && typeof t.contains === 'function' && !t.contains(anchor)) return;
            schedulePosition();
        };
        const inputSyncEvents = ['keyup', 'mouseup', 'click', 'focus', 'select'];
        const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(schedulePosition) : null;
        const mutationObserver = typeof MutationObserver === 'function' ? new MutationObserver(schedulePosition) : null;
        function close() {
            if (closed) return;
            closed = true;
            clearTimeout(timer);
            if (frame) { cancelAnimationFrame(frame); frame = 0; }
            if (cursorFrame) { cancelAnimationFrame(cursorFrame); cursorFrame = 0; }
            input.removeEventListener('input', update);
            inputSyncEvents.forEach(ev => input.removeEventListener(ev, schedulePosition));
            document.removeEventListener('selectionchange', onSelectionChange);
            window.removeEventListener('resize', schedulePosition);
            window.removeEventListener('scroll', onWindowScroll, true);
            resizeObserver?.disconnect();
            mutationObserver?.disconnect();
            panel.remove();
            if (active === close) active = null;
        }
        input.addEventListener('input', update);
        inputSyncEvents.forEach(ev => input.addEventListener(ev, schedulePosition));
        document.addEventListener('selectionchange', onSelectionChange);
        window.addEventListener('resize', schedulePosition);
        window.addEventListener('scroll', onWindowScroll, { capture: true, passive: true });
        resizeObserver?.observe(anchor);
        if (input !== anchor) resizeObserver?.observe(input);
        mutationObserver?.observe(anchor, { attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
        if (anchor.parentElement && anchor.parentElement !== document.body && anchor.parentElement !== document.documentElement) {
            mutationObserver?.observe(anchor.parentElement, { childList: true });
        }
        const mmPanel = anchor.closest?.('#mindmap-panel');
        if (mmPanel && mmPanel !== anchor) {
            mutationObserver?.observe(mmPanel, { attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
        }
        const mmCanvas = anchor.closest?.('#mindmap-canvas');
        if (mmCanvas && mmCanvas !== anchor) {
            mutationObserver?.observe(mmCanvas, { attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
        }
        active = close;
        paint();
        position();
        return close;
    }

    window.LatexLivePreview = { open };
})();
