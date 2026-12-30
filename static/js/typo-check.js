/* 文本块批注 AI 错别字 / 拼写检查（暂态标注，不写入批注数据与撤销栈）。 */
(() => {
    const modal = els.noteModal;
    const input = els.noteInput;
    const wrap = document.getElementById('typo-check-wrap');
    const checkBtn = document.getElementById('typo-check-btn');
    const clearBtn = document.getElementById('typo-clear-btn');
    const statusEl = document.getElementById('typo-status-msg');
    if (!modal || !input || !wrap || !checkBtn || !clearBtn) return;

    const backdrop = document.createElement('div');
    backdrop.id = 'note-typo-backdrop';
    backdrop.className = 'note-typo-backdrop';
    backdrop.setAttribute('aria-hidden', 'true');
    backdrop.hidden = true;
    const backdropContent = document.createElement('div');
    backdropContent.className = 'note-typo-backdrop-content';
    backdrop.appendChild(backdropContent);
    input.before(backdrop);

    const popover = document.createElement('div');
    popover.id = 'note-typo-popover';
    popover.className = 'note-typo-popover';
    popover.setAttribute('role', 'dialog');
    popover.setAttribute('aria-label', '错别字建议');
    popover.hidden = true;
    document.body.appendChild(popover);

    popover.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); });
    for (const ev of ['pointerdown', 'click', 'dblclick', 'wheel']) {
        popover.addEventListener(ev, (e) => e.stopPropagation());
    }

    let issues = [];
    let lastSyncedText = '';
    let activeTarget = null; // { loadToken, pageNum, annotationId }
    let activePopoverIssueId = null;
    let suppressedCaretPos = null;
    let requestSeq = 0;
    let controller = null;
    let checking = false;
    let flashTimer = 0;
    let statusTimer = 0;
    let layoutRaf = 0;
    let flashMessage = '';
    let flashKind = ''; // 'ok' | 'muted'

    const escapeHtml = (str) => String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');

    function isActiveTextEdit() {
        if (modal.classList.contains('hidden') || !state.isEditingNote || state.activeAnnotationId == null) {
            return false;
        }
        const anno = state.annotations[state.activePageNum]?.find(a => a.id === state.activeAnnotationId);
        return anno?.type === 'text';
    }

    function currentTarget() {
        return {
            loadToken: state.loadToken,
            pageNum: Number(state.activePageNum),
            annotationId: String(state.activeAnnotationId ?? ''),
        };
    }

    function matchesActiveTarget(target) {
        if (!target || !activeTarget) return false;
        return target.loadToken === activeTarget.loadToken
            && Number(target.pageNum) === Number(activeTarget.pageNum)
            && String(target.annotationId) === String(activeTarget.annotationId);
    }

    function setStatus(message = '', isError = false) {
        clearTimeout(statusTimer);
        statusTimer = 0;
        if (!statusEl) return;
        statusEl.textContent = message;
        statusEl.classList.toggle('is-error', Boolean(isError));
        statusEl.hidden = !message;
        if (message) {
            statusTimer = setTimeout(() => {
                if (statusEl.textContent === message) {
                    statusEl.textContent = '';
                    statusEl.hidden = true;
                }
            }, isError ? 4500 : 2500);
        }
    }

    function flashButton(text, kind = 'ok', duration = 1800) {
        clearTimeout(flashTimer);
        flashMessage = text;
        flashKind = kind;
        updateButtonUI();
        flashTimer = setTimeout(() => {
            flashTimer = 0;
            flashMessage = '';
            flashKind = '';
            updateButtonUI();
        }, duration);
    }

    function updateButtonUI() {
        checkBtn.classList.remove('is-checking', 'is-ok', 'has-issues');
        if (checking) {
            checkBtn.classList.add('is-checking');
            checkBtn.innerHTML = '<i class="ph ph-spinner ph-spin text-xs"></i><span>检查中</span>';
            checkBtn.title = '正在检查错别字，点击取消';
            clearBtn.hidden = true;
            return;
        }
        if (flashMessage) {
            if (flashKind === 'ok') checkBtn.classList.add('is-ok');
            checkBtn.textContent = flashMessage;
            checkBtn.title = 'AI 检查错别字与拼写';
            clearBtn.hidden = issues.length === 0;
            return;
        }
        if (issues.length > 0) {
            checkBtn.classList.add('has-issues');
            checkBtn.textContent = `查错(${issues.length})`;
            checkBtn.title = `发现 ${issues.length} 处疑似错别字，点击重新检查`;
            clearBtn.hidden = false;
            return;
        }
        checkBtn.textContent = '查错';
        checkBtn.title = 'AI 检查错别字与拼写';
        clearBtn.hidden = true;
    }

    function hidePopover() {
        activePopoverIssueId = null;
        popover.hidden = true;
        popover.replaceChildren();
        backdropContent.querySelectorAll('.typo-backdrop-mark.is-active').forEach(el => {
            el.classList.remove('is-active');
        });
    }

    function syncBackdropGeometry() {
        if (backdrop.hidden || input.classList.contains('hidden')) return;
        const cs = getComputedStyle(input);
        backdrop.style.left = (input.offsetLeft + input.clientLeft) + 'px';
        backdrop.style.top = (input.offsetTop + input.clientTop) + 'px';
        backdrop.style.width = input.clientWidth + 'px';
        backdrop.style.height = input.clientHeight + 'px';

        const st = backdropContent.style;
        st.width = input.clientWidth + 'px';
        st.fontFamily = cs.fontFamily;
        st.fontSize = cs.fontSize;
        st.fontWeight = cs.fontWeight;
        st.fontStyle = cs.fontStyle;
        st.fontVariant = cs.fontVariant;
        st.lineHeight = cs.lineHeight;
        st.letterSpacing = cs.letterSpacing;
        st.wordSpacing = cs.wordSpacing;
        st.tabSize = cs.tabSize;
        st.textIndent = cs.textIndent;
        st.textAlign = cs.textAlign;
        st.paddingTop = cs.paddingTop;
        st.paddingRight = cs.paddingRight;
        st.paddingBottom = cs.paddingBottom;
        st.paddingLeft = cs.paddingLeft;
        st.transform = `translate3d(${-input.scrollLeft}px, ${-input.scrollTop}px, 0)`;
    }

    function scheduleBackdropGeometry() {
        if (backdrop.hidden || layoutRaf) return;
        layoutRaf = requestAnimationFrame(() => {
            layoutRaf = 0;
            syncBackdropGeometry();
            if (!popover.hidden && activePopoverIssueId) {
                repositionPopover();
            }
        });
    }

    function renderBackdrop() {
        const hasIssues = issues.length > 0 && isActiveTextEdit() && matchesActiveTarget(currentTarget());
        input.classList.toggle('typo-active', hasIssues);
        backdrop.hidden = !hasIssues;
        if (!hasIssues) {
            backdropContent.replaceChildren();
            return;
        }
        const text = input.value;
        let html = '';
        let cursor = 0;
        for (const issue of issues) {
            if (issue.start < cursor || issue.end > text.length || issue.start >= issue.end) continue;
            if (issue.start > cursor) {
                html += escapeHtml(text.slice(cursor, issue.start));
            }
            const activeCls = issue.id === activePopoverIssueId ? ' is-active' : '';
            html += `<mark class="typo-backdrop-mark${activeCls}" data-typo-id="${escapeHtml(issue.id)}">${escapeHtml(text.slice(issue.start, issue.end))}</mark>`;
            cursor = issue.end;
        }
        if (cursor < text.length) {
            html += escapeHtml(text.slice(cursor));
        }
        if (text.endsWith('\n')) html += '\u200b';
        backdropContent.innerHTML = html;
        syncBackdropGeometry();
    }

    function unwrapTypoSpans(root) {
        if (!root || !root.isConnected) return;
        const spans = root.querySelectorAll('span.typo-underline');
        if (!spans.length) return;
        const parents = new Set();
        spans.forEach((span) => {
            const parent = span.parentNode;
            if (!parent) return;
            parents.add(parent);
            while (span.firstChild) {
                parent.insertBefore(span.firstChild, span);
            }
            span.remove();
        });
        parents.forEach((parent) => {
            try { parent.normalize(); } catch (_) {}
        });
    }

    function wrapTextRangeInNode(textNode, localStart, localEnd, issue) {
        if (!textNode || !textNode.parentNode) return;
        const len = textNode.data.length;
        const s = Math.max(0, Math.min(localStart, len));
        const e = Math.max(s, Math.min(localEnd, len));
        if (s >= e) return;

        let targetNode = textNode;
        if (e < len) targetNode.splitText(e);
        if (s > 0) targetNode = targetNode.splitText(s);

        const span = document.createElement('span');
        span.className = 'typo-underline';
        span.dataset.typoId = issue.id;
        span.title = issue.suggestion
            ? `疑似错别字：建议改为「${issue.suggestion}」`
            : '疑似错别字';
        targetNode.parentNode.insertBefore(span, targetNode);
        span.appendChild(targetNode);
    }

    function decorateKatexNode(katexEl, mathIssues) {
        const htmlRoot = katexEl.querySelector('.katex-html') || katexEl;
        for (const issue of mathIssues) {
            if (!issue.wrong) continue;
            const walker = document.createTreeWalker(htmlRoot, NodeFilter.SHOW_TEXT);
            let node;
            while ((node = walker.nextNode())) {
                if (node.parentElement?.closest('.typo-underline')) continue;
                const idx = node.data.indexOf(issue.wrong);
                if (idx !== -1) {
                    wrapTextRangeInNode(node, idx, idx + issue.wrong.length, issue);
                    break;
                }
            }
        }
    }

    function applyTypoUnderlinesToElement(element, source, issueList) {
        if (!element || !element.isConnected) return;
        unwrapTypoSpans(element);
        if (!issueList || !issueList.length || !source || source === '点击编辑文本') return;
        if (element.classList.contains('text-placeholder') || element.classList.contains('is-empty')) return;

        const tikzBlocks = typeof scanTikzBlocks === 'function' ? scanTikzBlocks(source, false) : [];
        const delimiters = [['$$', '$$'], ['$', '$'], ['\\(', '\\)'], ['\\[', '\\]']];
        let offset = 0;
        let aborted = false;
        const textSegments = [];
        const katexSegments = [];

        const visit = (node) => {
            if (aborted) return;
            if (node.nodeType === Node.TEXT_NODE) {
                const len = node.data.length;
                if (source.slice(offset, offset + len) !== node.data) {
                    aborted = true;
                    return;
                }
                textSegments.push({ node, start: offset, end: offset + len });
                offset += len;
                return;
            }
            if (node.nodeType !== Node.ELEMENT_NODE) return;
            if (node.id === 'phantom-cursor' || node.id === 'latex-preview-phantom' || node.dataset?.mdIgnore === '1') return;
            if (node.classList.contains('md-empty-line') || node.classList.contains('md-trailing-empty')) {
                const lineE = Number(node.dataset.mdE ?? node.dataset.mdS);
                if (!Number.isNaN(lineE)) offset = lineE;
                return;
            }
            if (node.classList.contains('md-heading') || node.classList.contains('md-bullet-item')) {
                const cs = Number(node.dataset.mdCs);
                const lineE = Number(node.dataset.mdE);
                if (!Number.isNaN(cs)) offset = cs;
                for (let i = 0; i < node.childNodes.length; i++) {
                    visit(node.childNodes[i]);
                    if (aborted) return;
                }
                if (!Number.isNaN(lineE)) offset = lineE;
                return;
            }
            if (node.classList.contains('md-line') || node.classList.contains('md-bullet-content')) {
                const s = Number(node.dataset.mdS);
                const e = Number(node.dataset.mdE);
                if (!Number.isNaN(s)) offset = s;
                for (let i = 0; i < node.childNodes.length; i++) {
                    visit(node.childNodes[i]);
                    if (aborted) return;
                }
                if (!Number.isNaN(e)) offset = e;
                return;
            }
            if (node.dataset && node.dataset.mdIs !== undefined && node.dataset.mdIe !== undefined) {
                const outerE = Number(node.dataset.mdE);
                const innerS = Number(node.dataset.mdIs);
                if (!Number.isNaN(innerS)) offset = innerS;
                for (let i = 0; i < node.childNodes.length; i++) {
                    visit(node.childNodes[i]);
                    if (aborted) return;
                }
                if (!Number.isNaN(outerE)) offset = outerE;
                return;
            }
            if (node.classList.contains('ignored-by-katex')) {
                const block = tikzBlocks.find(item => item.start === offset);
                if (!block) {
                    aborted = true;
                    return;
                }
                offset = block.end;
                return;
            }
            if (node.classList.contains('katex') || node.classList.contains('katex-error')) {
                const tex = node.querySelector('annotation[encoding="application/x-tex"]')?.textContent ?? node.textContent;
                let delimiter = delimiters.find(([left, right]) => source.startsWith(left + tex + right, offset));
                let spanLength = delimiter ? delimiter[0].length + tex.length + delimiter[1].length : 0;
                if (!delimiter && tex) {
                    delimiter = delimiters.find(([left, right]) => {
                        if (!source.startsWith(left, offset)) return false;
                        const endIdx = source.indexOf(right, offset + left.length);
                        if (endIdx === -1) return false;
                        const inner = source.slice(offset + left.length, endIdx);
                        if (inner.trim() === tex.trim()) {
                            spanLength = (endIdx + right.length) - offset;
                            return true;
                        }
                        return false;
                    });
                }
                if (!delimiter || spanLength <= 0) {
                    aborted = true;
                    return;
                }
                katexSegments.push({ node, start: offset, end: offset + spanLength });
                offset += spanLength;
                return;
            }
            for (let i = 0; i < node.childNodes.length; i++) {
                visit(node.childNodes[i]);
                if (aborted) return;
            }
        };

        visit(element);
        if (aborted) return;

        for (const seg of textSegments) {
            const overlaps = issueList.filter(item => item.start < seg.end && item.end > seg.start);
            if (!overlaps.length) continue;
            // Wrap from right to left so earlier offsets in seg.node stay valid.
            for (let i = overlaps.length - 1; i >= 0; i--) {
                const item = overlaps[i];
                const localStart = Math.max(seg.start, item.start) - seg.start;
                const localEnd = Math.min(seg.end, item.end) - seg.start;
                wrapTextRangeInNode(seg.node, localStart, localEnd, item);
            }
        }

        for (const seg of katexSegments) {
            const mathIssues = issueList.filter(item => item.start >= seg.start && item.end <= seg.end);
            if (mathIssues.length) decorateKatexNode(seg.node, mathIssues);
        }
    }

    function findActiveTextDiv() {
        if (!activeTarget) return null;
        const container = document.getElementById(`annotation-layer-${activeTarget.pageNum}`);
        if (!container) return null;
        const idStr = String(activeTarget.annotationId);
        for (const div of container.querySelectorAll('.text-annotation')) {
            if (div.dataset.id === idStr) return div;
        }
        return null;
    }

    function findActivePreviewBody() {
        return document.querySelector('.latex-live-preview .latex-preview-body');
    }

    function syncAllViews() {
        updateButtonUI();
        renderBackdrop();
        const textDiv = findActiveTextDiv();
        if (textDiv) {
            const source = (typeof textAnnotationSources !== 'undefined' && textAnnotationSources.get(textDiv)) ?? input.value;
            if (issues.length > 0 && source === lastSyncedText) {
                applyTypoUnderlinesToElement(textDiv, source, issues);
            } else {
                unwrapTypoSpans(textDiv);
            }
        }
        const previewBody = findActivePreviewBody();
        if (previewBody) {
            if (issues.length > 0 && input.value === lastSyncedText) {
                applyTypoUnderlinesToElement(previewBody, input.value, issues);
            } else {
                unwrapTypoSpans(previewBody);
            }
        }
    }

    function decorateRendered(element, anno = null, pageNum = null) {
        if (!element || !element.classList?.contains('text-annotation')) return;
        if (!issues.length || !activeTarget || !anno || anno.type !== 'text') {
            unwrapTypoSpans(element);
            return;
        }
        if (String(anno.id) !== String(activeTarget.annotationId)
            || Number(pageNum) !== Number(activeTarget.pageNum)
            || state.loadToken !== activeTarget.loadToken) {
            unwrapTypoSpans(element);
            return;
        }
        const source = (typeof textAnnotationSources !== 'undefined' && textAnnotationSources.get(element))
            ?? String(anno.text || '').replace(/\r\n?/g, '\n');
        if (source !== lastSyncedText) {
            unwrapTypoSpans(element);
            return;
        }
        applyTypoUnderlinesToElement(element, source, issues);
    }

    function decoratePreview(bodyEl, source) {
        if (!bodyEl) return;
        if (!issues.length || !isActiveTextEdit() || !matchesActiveTarget(currentTarget()) || source !== lastSyncedText) {
            unwrapTypoSpans(bodyEl);
            return;
        }
        applyTypoUnderlinesToElement(bodyEl, source, issues);
    }

    function getMarkRect(issueId) {
        const mark = backdropContent.querySelector(`.typo-backdrop-mark[data-typo-id="${CSS.escape(issueId)}"]`);
        if (!mark) return null;
        const rect = mark.getBoundingClientRect();
        const clip = backdrop.getBoundingClientRect();
        if (!rect.width && !rect.height) return null;
        if (rect.bottom <= clip.top + 2 || rect.top >= clip.bottom - 2) return null;
        return rect;
    }

    function placePopoverAtRect(anchorRect) {
        if (!anchorRect) {
            hidePopover();
            return;
        }
        const margin = 8;
        const gap = 6;
        popover.style.left = '0px';
        popover.style.top = '0px';
        popover.hidden = false;
        const popRect = popover.getBoundingClientRect();
        let left = anchorRect.left + (anchorRect.width - popRect.width) / 2;
        left = Math.max(margin, Math.min(left, window.innerWidth - popRect.width - margin));
        let top = anchorRect.top - popRect.height - gap;
        if (top < margin) {
            top = Math.min(window.innerHeight - popRect.height - margin, anchorRect.bottom + gap);
        }
        popover.style.left = Math.round(left) + 'px';
        popover.style.top = Math.round(top) + 'px';
    }

    function repositionPopover() {
        if (!activePopoverIssueId) return;
        const rect = getMarkRect(activePopoverIssueId);
        if (!rect) {
            hidePopover();
            return;
        }
        placePopoverAtRect(rect);
    }

    function showPopoverForIssue(issue, fallbackRect = null) {
        if (!issue) {
            hidePopover();
            return;
        }
        activePopoverIssueId = issue.id;
        backdropContent.querySelectorAll('.typo-backdrop-mark').forEach((el) => {
            el.classList.toggle('is-active', el.dataset.typoId === issue.id);
        });
        popover.replaceChildren();

        const label = document.createElement('span');
        label.className = 'typo-pop-label';
        if (issue.suggestion) {
            label.textContent = `→ ${issue.suggestion}`;
            label.title = `原文「${issue.wrong}」建议改为「${issue.suggestion}」`;
        } else {
            label.textContent = '疑似错别字';
        }
        popover.appendChild(label);

        if (issue.suggestion) {
            const applyBtn = document.createElement('button');
            applyBtn.type = 'button';
            applyBtn.className = 'typo-pop-btn is-apply';
            applyBtn.textContent = '替换';
            applyBtn.onclick = () => applyIssue(issue.id);
            popover.appendChild(applyBtn);
        }

        const ignoreBtn = document.createElement('button');
        ignoreBtn.type = 'button';
        ignoreBtn.className = 'typo-pop-btn is-ignore';
        ignoreBtn.textContent = '忽略';
        ignoreBtn.title = '消去此处下划线，保留原文不变';
        ignoreBtn.onclick = () => ignoreIssue(issue.id);
        popover.appendChild(ignoreBtn);

        syncBackdropGeometry();
        const rect = getMarkRect(issue.id) || fallbackRect;
        placePopoverAtRect(rect);
    }

    function findIssueAtCaret(pos) {
        return issues.find(item => pos >= item.start && pos <= item.end) || null;
    }

    function syncPopoverForCaret(forceShow = false) {
        if (!issues.length || !isActiveTextEdit() || !matchesActiveTarget(currentTarget())) {
            hidePopover();
            return;
        }
        if (input.selectionStart !== input.selectionEnd) {
            hidePopover();
            return;
        }
        const pos = input.selectionStart ?? 0;
        if (!forceShow && suppressedCaretPos === pos) return;
        suppressedCaretPos = null;
        const issue = findIssueAtCaret(pos);
        if (!issue) {
            hidePopover();
            return;
        }
        showPopoverForIssue(issue);
    }

    function focusIssueFromPreview(issueId, anchorRect = null) {
        const issue = issues.find(item => item.id === issueId);
        if (!issue || !isActiveTextEdit()) return;
        suppressedCaretPos = null;
        input.focus({ preventScroll: true });
        input.setSelectionRange(issue.start, issue.start);
        window.scrollTextareaToCaret?.(input, issue.start);
        syncBackdropGeometry();
        showPopoverForIssue(issue, anchorRect);
    }

    function applyIssue(issueId) {
        const issue = issues.find(item => item.id === issueId);
        if (!issue || !issue.suggestion || !isActiveTextEdit()) return;
        if (input.value.slice(issue.start, issue.end) !== issue.wrong) {
            ignoreIssue(issueId);
            return;
        }
        hidePopover();
        suppressedCaretPos = issue.start + issue.suggestion.length;
        input.focus({ preventScroll: true });
        input.setSelectionRange(issue.start, issue.end);
        let replaced = false;
        try {
            replaced = document.execCommand('insertText', false, issue.suggestion);
        } catch (_) {
            replaced = false;
        }
        if (!replaced || input.value.slice(issue.start, issue.start + issue.suggestion.length) !== issue.suggestion) {
            input.setRangeText(issue.suggestion, issue.start, issue.end, 'end');
            input.dispatchEvent(new Event('input', { bubbles: true }));
        }
    }

    function ignoreIssue(issueId) {
        const before = issues.length;
        issues = issues.filter(item => item.id !== issueId);
        suppressedCaretPos = input.selectionStart ?? null;
        hidePopover();
        if (issues.length !== before) {
            syncAllViews();
        }
    }

    function handleInputDiff() {
        if (!issues.length) {
            lastSyncedText = input.value;
            return;
        }
        const prev = lastSyncedText;
        const next = input.value;
        if (prev === next) return;

        let prefix = 0;
        const minLen = Math.min(prev.length, next.length);
        while (prefix < minLen && prev[prefix] === next[prefix]) prefix++;
        let suffix = 0;
        const maxSuffix = minLen - prefix;
        while (suffix < maxSuffix && prev[prev.length - 1 - suffix] === next[next.length - 1 - suffix]) suffix++;

        const oldStart = prefix;
        const oldEnd = prev.length - suffix;
        const delta = next.length - prev.length;
        const updated = [];

        for (const issue of issues) {
            let ns = issue.start;
            let ne = issue.end;

            if (oldEnd <= issue.start) {
                // If user typed right at the start boundary and completed the suggestion, dismiss it.
                if (oldStart === issue.start && oldEnd === issue.start && delta > 0 && issue.suggestion) {
                    const candidate = next.slice(issue.start, issue.end + delta);
                    if (candidate === issue.suggestion) continue;
                }
                ns = issue.start + delta;
                ne = issue.end + delta;
            } else if (oldStart >= issue.end) {
                // If user typed right at the end boundary and completed the suggestion, dismiss it.
                if (oldStart === issue.end && oldEnd === issue.end && delta > 0 && issue.suggestion) {
                    const candidate = next.slice(issue.start, issue.end + delta);
                    if (candidate === issue.suggestion) continue;
                }
            } else {
                // Edit touched or modified this underlined range -> auto-dismiss!
                continue;
            }

            if (ns >= 0 && ne <= next.length && ns < ne && next.slice(ns, ne) === issue.wrong) {
                updated.push({ ...issue, start: ns, end: ne });
            }
        }

        issues = updated;
        lastSyncedText = next;
        if (activePopoverIssueId && !issues.some(item => item.id === activePopoverIssueId)) {
            hidePopover();
        }
        syncAllViews();
    }

    function relocateIssuesOnText(rawIssues, currentText) {
        const claimed = [];
        const resolved = [];
        const overlaps = (s, e) => claimed.some(([rs, re]) => s < re && e > rs);

        for (const item of rawIssues || []) {
            if (!item || typeof item.wrong !== 'string' || !item.wrong) continue;
            let start = Number(item.start);
            let end = Number(item.end);
            if (!(Number.isInteger(start) && Number.isInteger(end)
                && start >= 0 && end <= currentText.length && start < end
                && currentText.slice(start, end) === item.wrong && !overlaps(start, end))) {
                let found = -1;
                let from = 0;
                while ((found = currentText.indexOf(item.wrong, from)) !== -1) {
                    if (!overlaps(found, found + item.wrong.length)) break;
                    from = found + 1;
                }
                if (found === -1) continue;
                start = found;
                end = found + item.wrong.length;
            }
            claimed.push([start, end]);
            resolved.push({
                id: String(item.id || `typo-${resolved.length + 1}`),
                start,
                end,
                wrong: item.wrong,
                suggestion: String(item.suggestion || '').trim(),
            });
        }
        resolved.sort((a, b) => a.start - b.start);
        return resolved;
    }

    function cancelRequest() {
        requestSeq++;
        if (controller) {
            controller.abort();
            controller = null;
        }
        checking = false;
    }

    function clear(keepStatus = false) {
        cancelRequest();
        clearTimeout(flashTimer);
        flashTimer = 0;
        flashMessage = '';
        flashKind = '';
        if (!keepStatus) setStatus('');
        const prevTextDiv = findActiveTextDiv();
        issues = [];
        lastSyncedText = input.value;
        suppressedCaretPos = null;
        hidePopover();
        input.classList.remove('typo-active');
        backdrop.hidden = true;
        backdropContent.replaceChildren();
        if (prevTextDiv) unwrapTypoSpans(prevTextDiv);
        const previewBody = findActivePreviewBody();
        if (previewBody) unwrapTypoSpans(previewBody);
        updateButtonUI();
    }

    function reset() {
        clear(false);
        activeTarget = null;
    }

    function syncMode(isEdit, isTextAnno) {
        const show = Boolean(isEdit && isTextAnno);
        wrap.hidden = !show;
        if (!show) {
            reset();
        } else {
            const target = currentTarget();
            if (!matchesActiveTarget(target)) {
                clear(false);
                activeTarget = target;
            }
            updateButtonUI();
        }
    }

    async function runCheck() {
        if (!isActiveTextEdit()) return;
        if (checking) {
            cancelRequest();
            updateButtonUI();
            return;
        }

        const text = input.value;
        if (!text.trim()) {
            flashButton('文本为空', 'muted', 1500);
            return;
        }

        const target = currentTarget();
        activeTarget = target;
        setStatus('');
        hidePopover();
        clearTimeout(flashTimer);
        flashTimer = 0;
        flashMessage = '';
        flashKind = '';

        const seq = ++requestSeq;
        controller = new AbortController();
        checking = true;
        updateButtonUI();

        try {
            const resp = await fetch('/api/typo-check', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ text }),
                signal: controller.signal,
            });
            let data = null;
            try {
                data = await resp.json();
            } catch (_) {
                throw new Error('错别字检查服务响应异常，请重启阅读器服务后重试');
            }
            if (seq !== requestSeq || !isActiveTextEdit() || !matchesActiveTarget(currentTarget())) {
                return;
            }
            if (!resp.ok || !data?.ok) {
                throw new Error(data?.error || `检查失败 (HTTP ${resp.status})`);
            }

            const currentText = input.value;
            const resolved = relocateIssuesOnText(data.issues || [], currentText);
            issues = resolved;
            lastSyncedText = currentText;
            suppressedCaretPos = null;
            checking = false;
            controller = null;

            syncAllViews();
            if (resolved.length === 0) {
                flashButton('无错字', 'ok', 1800);
            }
        } catch (err) {
            if (err?.name === 'AbortError' || seq !== requestSeq) return;
            checking = false;
            controller = null;
            updateButtonUI();
            setStatus(err?.message || '错别字检查失败', true);
        }
    }

    checkBtn.addEventListener('mousedown', (e) => e.preventDefault());
    checkBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        runCheck();
    });

    clearBtn.addEventListener('mousedown', (e) => e.preventDefault());
    clearBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        clear(false);
        input.focus({ preventScroll: true });
    });

    input.addEventListener('input', () => {
        handleInputDiff();
        scheduleBackdropGeometry();
    });
    input.addEventListener('scroll', () => {
        syncBackdropGeometry();
        if (!popover.hidden && activePopoverIssueId) repositionPopover();
    });
    input.addEventListener('click', () => syncPopoverForCaret(true));
    input.addEventListener('mouseup', () => syncPopoverForCaret(false));
    input.addEventListener('keyup', (e) => {
        if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) {
            syncPopoverForCaret(false);
        }
    });

    window.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && !popover.hidden) {
            suppressedCaretPos = input.selectionStart ?? null;
            hidePopover();
        }
    });

    modal.addEventListener('mousedown', (e) => {
        if (!popover.hidden && e.target !== input && !e.target.closest('#note-typo-popover')) {
            hidePopover();
        }
    });

    window.addEventListener('resize', scheduleBackdropGeometry);
    if (typeof ResizeObserver === 'function') {
        const ro = new ResizeObserver(scheduleBackdropGeometry);
        ro.observe(input);
        ro.observe(modal);
    }
    const mo = new MutationObserver(() => {
        if (modal.classList.contains('hidden')) {
            reset();
            return;
        }
        scheduleBackdropGeometry();
    });
    mo.observe(modal, { attributes: true, attributeFilter: ['class', 'style'] });

    window.TypoChecker = {
        runCheck,
        clear,
        reset,
        syncMode,
        decorateRendered,
        decoratePreview,
        focusIssueFromPreview,
        ignoreIssue,
        applyIssue,
        getIssues: () => issues.map(item => ({ ...item })),
    };
})();
