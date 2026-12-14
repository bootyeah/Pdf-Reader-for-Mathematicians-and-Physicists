// Evaluated only in a managed tab on the selected Google site. No reader or browser
// credentials are passed here. Keep site-specific markup out of the reader UI.
async function readerChatDOM(site, operation, arg) {
    const studio = site === 'web:aistudio';
    if (location.hostname !== (studio ? 'aistudio.google.com' : 'gemini.google.com')) return {error: '网页地址发生变化。'};
    const all = (root, selector) => Array.from(root.querySelectorAll(selector));
    const visible = el => !!el && !!el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
    const first = (selector, root = document) => all(root, selector).find(visible);
    const label = el => (el?.getAttribute('aria-label') || el?.title || el?.innerText || '').trim();
    const thoughts = 'ms-thought-chunk, ms-thinking, thinking-overlay, model-thoughts, .thoughts, .thought-container, .thinking-content, [data-thought="true"]';
    const ignore = thoughts + ', button, mat-icon, svg, script, style, .cdk-visually-hidden, .sr-only, .actions-container, message-actions, .code-block-decoration, .code-block-header, .code-header, [aria-hidden=true]';

    function modelTurns() {
        const selector = studio
            ? 'ms-chat-turn .chat-turn-container.model, ms-chat-turn .model-prompt-container, ms-chat-turn.model, ms-chat-turn[data-role="model"]'
            : 'model-response';
        const nodes = all(document, selector).filter(visible);
        if (!studio) return nodes;
        const unique = [];
        const seen = new Set();
        for (const el of nodes) {
            const host = el.closest('ms-chat-turn');
            if (host && !seen.has(host)) {
                seen.add(host);
                unique.push(host);
            }
        }
        return unique;
    }

    function turn() {
        const state = window.__readerChatTurn;
        const prev = state && state.site === site ? state.prevTurns : null;
        const turns = modelTurns();
        if (prev) return turns.filter(el => !prev.has(el)).at(-1) || null;
        return turns.at(-1) || null;
    }

    // DOM is the live preview and the fallback when a site has no Copy Markdown.
    // Never serialize a whole conversation, button labels, thought panels or both
    // the visual math and its screen-reader duplicate.
    function markdown(node, depth = 0) {
        if (node.nodeType === 3) return node.nodeValue;
        if (node.nodeType !== 1 || node.matches(ignore)) return '';
        const tag = node.localName;
        if (tag === 'br') return '\n';
        if (node.matches('.katex, .katex-display, .math-inline, .math-block, [data-math], math')) {
            const tex = node.getAttribute('data-math') || node.querySelector('annotation[encoding="application/x-tex"]')?.textContent;
            const sep = node.matches('.katex-display, .math-block, [display="block"]') ? '$$' : '$';
            if (tex) return sep + tex.trim() + sep;
        }
        if (tag === 'pre' && node.querySelector('math, .katex, .math-inline, .math-block')) {
            return Array.from(node.childNodes, child => markdown(child, depth)).join('');
        }
        if (tag === 'pre') {
            const code = node.querySelector('code') || node;
            const text = code.textContent.replace(/\n+$/, '');
            let lang = code.getAttribute('data-code-language') || (code.className.match(/language-([\w+-]+)/) || [])[1] || '';
            if (lang === 'unset') lang = '';
            if (/\\begin\{(tikzpicture|tikzcd|circuitikz|axis|forest)\}/.test(text)) lang = 'tikz';
            return '\n\n```' + lang + '\n' + text + '\n```\n\n';
        }
        if (tag === 'table') {
            const rows = Array.from(node.rows, row => Array.from(row.cells, cell =>
                markdown(cell, depth).trim().replace(/\s*\n+\s*/g, ' ').replace(/\|/g, '\\|')));
            if (rows.length) rows.splice(1, 0, rows[0].map(() => '---'));
            return '\n\n' + rows.map(row => '| ' + row.join(' | ') + ' |').join('\n') + '\n\n';
        }
        const nextDepth = (tag === 'ul' || tag === 'ol') ? depth + 1 : depth;
        const inner = Array.from(node.childNodes, child => markdown(child, nextDepth)).join('');
        if (!inner.trim()) return inner;
        if (/^h[1-6]$/.test(tag)) return '\n\n' + '#'.repeat(+tag[1]) + ' ' + inner.trim() + '\n\n';
        if (tag === 'li') {
            const indent = '  '.repeat(Math.max(0, depth - 1));
            const marker = node.parentElement?.localName === 'ol'
                ? (Array.from(node.parentElement.children).indexOf(node) + 1) + '. '
                : '- ';
            return '\n' + indent + marker + inner.trim();
        }
        if (tag === 'strong' || tag === 'b') return '**' + inner + '**';
        if (tag === 'em' || tag === 'i') return '*' + inner + '*';
        if (tag === 'code') return node.closest('pre') ? inner : '`' + inner + '`';
        if (tag === 'blockquote') return '\n\n> ' + inner.trim().replace(/\n/g, '\n> ') + '\n\n';
        if (tag === 'a' && /^https?:/.test(node.href)) return '[' + inner + '](' + node.href + ')';
        if (tag === 'p') return '\n\n' + inner.trim() + '\n\n';
        if (tag === 'ol' || tag === 'ul') return depth === 0 ? '\n\n' + inner.trim() + '\n\n' : inner;
        return inner;
    }

    function content(root) {
        if (!root) return '';
        const selectors = studio
            ? ['ms-text-chunk', '.markdown-content', '.turn-content']
            : ['message-content', '.markdown-main-panel', '.model-response-text'];
        for (const selector of selectors) {
            const chunks = all(root, selector).filter(el => (visible(el) || getComputedStyle(el).display === 'contents') && !el.closest(thoughts));
            if (chunks.length) {
                let text = chunks.map(el => markdown(el, 0).trim()).join('\n\n').trim();
                if (studio) text = text.replace(/^(?:Model|模型)\s+\d{1,2}:\d{2}(?:\s*[AP]M)?\s*/i, '')
                    .replace(/^(?:正在生成代码|Generating code|Tikz)\s*\n+(?=```)/gmi, '');
                return text;
            }
        }
        return '';
    }

    function stop() {
        const run = first('ms-run-button button');
        if (run && (/^(stop|停止)/i.test(label(run)) || run.querySelector('[data-mat-icon-name="stop"]'))) return run;
        return first('button[aria-label^="Stop response" i],button[aria-label^="Stop generating" i], button[aria-label^="停止回答"],button[aria-label^="停止生成"],button.stop-button,ms-run-button button[aria-label^="Stop" i],ms-run-button button[aria-label^="停止"]');
    }
    function copyControl(root) {
        if (!root) return null;
        return all(root, 'copy-button button, message-actions button, .actions-container button, button[aria-label*="Copy" i],button[aria-label*="复制"]')
            .find(el => visible(el) && !el.closest(thoughts + ', pre, code-block, ms-code-block') &&
                /^(copy( response| answer| markdown| as markdown| text)?|复制(回答|回复|内容|为 ?markdown| ?markdown)?)$/i.test(label(el)));
    }
    function detectAlert(hasText, done) {
        const alert = first('div.toast.error, mat-snack-bar-container, .error-message, [role=alert]');
        const notice = (alert?.innerText || '').trim();
        if (!notice) return '';
        const prevAlert = window.__readerChatTurn?.prevAlert || '';
        if (prevAlert && notice === prevAlert) return '';
        // Do not abort a completed response because of a post-generation copy toast.
        if (hasText && done && /copy|复制|clipboard|剪贴板/i.test(notice)) return '';
        if (/permission denied|没有权限|无权访问/i.test(notice)) return '网页拒绝了本次请求，请在 Edge 中检查登录和访问权限。';
        if (/quota|limit reached|上限|配额/i.test(notice)) return '网页模型用量已达上限，请稍后再试或换模型。';
        if (/failed|error|went wrong|try again|unavailable|出错|失败|重试/i.test(notice)) return '网页生成失败，请打开对应网站检查。';
        return '';
    }
    function snapshot(skipText = false, cachedText = '') {
        const root = turn();
        const busy = !!stop() || !!root?.matches('[aria-busy="true"],.is-streaming') ||
            !!(root && first('.result-streaming, .streaming-indicator, [data-is-streaming="true"]', root));
        const done = !!copyControl(root) || !!(root && first('message-actions button, .actions-container button.toggle-edit-button, ms-chat-turn-options button', root));
        const ready = !busy && !!first('button[aria-label^="Send message" i], button[aria-label^="发送"], ms-run-button button, button.run-button');
        const text = skipText ? cachedText : content(root);
        const thinking = !!(root && first(thoughts, root)) && (!text || busy);
        const error = detectAlert(!!text, done);
        return { text, busy, done, ready, thinking, error, hasTurn: !!root, visible: !document.hidden };
    }

    // Receive this turn's Copy action inside the private, managed tab. No
    // clipboard-read permission, no OS clipboard fallback, no arbitrary page text.
    async function copyMarkdown() {
        const root = turn();
        if (!root) return '';
        let button = copyControl(root);
        const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
        const findMenuCopy = () => all(document, '[role=menuitem],.mat-mdc-menu-item').find(el =>
            visible(el) && /copy (as )?markdown|复制(为)?\s*markdown/i.test(el.innerText));
        let openedMenu = false;
        if (!button && studio) {
            button = findMenuCopy();
            if (!button) {
                const more = first('ms-chat-turn-options button, .actions-container button[aria-label*="More" i]', root);
                if (!more) return '';
                more.click();
                openedMenu = true;
                for (let i = 0; i < 14 && !button; i++) {
                    await delay(35);
                    button = findMenuCopy();
                }
            }
        }
        if (!button) {
            if (openedMenu) {
                document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));
                first('.cdk-overlay-backdrop')?.click();
            }
            return '';
        }
        let value = '';
        const clipboard = {
            writeText: async text => { value = String(text); },
            write: async items => {
                for (const item of items) if (item.types.includes('text/plain')) {
                    value = await (await item.getType('text/plain')).text();
                }
            }
        };
        const onCopy = event => {
            if (!value && event.clipboardData) {
                const data = event.clipboardData.getData('text/plain');
                if (data) value = data;
            }
        };
        const saved = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
        const command = Object.getOwnPropertyDescriptor(document, 'execCommand');
        try {
            Object.defineProperty(navigator, 'clipboard', { configurable: true, value: clipboard });
            document.addEventListener('copy', onCopy, true);
            const original = document.execCommand.bind(document);
            document.execCommand = (cmd, ...args) => {
                if (cmd.toLowerCase() !== 'copy') return original(cmd, ...args);
                const selected = document.activeElement?.value || window.getSelection()?.toString() || '';
                if (selected) {
                    value = selected;
                    return true;
                }
                // Let synthetic copy listeners run if no textarea/selection held the text.
                const fakeData = { setData: (type, data) => { if (type === 'text/plain') value = String(data); } };
                document.dispatchEvent(Object.assign(new Event('copy', {bubbles: true, cancelable: true}), {clipboardData: fakeData}));
                return !!value;
            };
            button.click();
            for (let i = 0; i < 16 && !value; i++) await delay(35);
        } catch (_) { return ''; }
        finally {
            document.removeEventListener('copy', onCopy, true);
            if (saved) Object.defineProperty(navigator, 'clipboard', saved);
            else delete navigator.clipboard;
            if (command) Object.defineProperty(document, 'execCommand', command);
            else delete document.execCommand;
        }
        return value;
    }

    function install() {
        const old = window.__readerChatApi;
        if (old && old.site === site) {
            old.resetTurn();
            return {installed: true};
        }
        old?.dispose?.();
        let version = 1;
        let dirty = true;
        let lastText = '';
        let waiters = [];
        let coalesceTimer = null;

        const flushWaiters = () => {
            coalesceTimer = null;
            const list = waiters;
            waiters = [];
            for (const fn of list) fn();
        };
        const bump = () => {
            version += 1;
            dirty = true;
            if (waiters.length && !coalesceTimer) {
                coalesceTimer = setTimeout(flushWaiters, 75);
            }
        };
        const observer = new MutationObserver(bump);
        if (document.body) {
            observer.observe(document.body, {
                childList: true, subtree: true, characterData: true,
                attributes: true, attributeFilter: ['aria-busy', 'aria-label', 'disabled', 'aria-disabled', 'class', 'hidden', 'style']
            });
        }
        const onVis = () => bump();
        document.addEventListener('visibilitychange', onVis);

        const api = {
            site,
            resetTurn() {
                dirty = true;
                lastText = '';
                version += 1;
            },
            dispose() {
                observer.disconnect();
                document.removeEventListener('visibilitychange', onVis);
                if (coalesceTimer) clearTimeout(coalesceTimer);
                flushWaiters();
            },
            snapshot() {
                dirty = false;
                const snap = snapshot(false);
                lastText = snap.text;
                return {...snap, version, unchanged: false};
            },
            async watch(opts) {
                const since = typeof opts?.since === 'number' ? opts.since : -1;
                const waitMs = Math.min(1000, Math.max(50, Number(opts?.waitMs) || 300));
                if (since === version && !dirty) {
                    await new Promise(resolve => {
                        const timer = setTimeout(() => {
                            waiters = waiters.filter(fn => fn !== done);
                            resolve();
                        }, waitMs);
                        const done = () => { clearTimeout(timer); resolve(); };
                        waiters.push(done);
                    });
                }
                const hadMutation = dirty || since < 0;
                dirty = false;
                if (!hadMutation) {
                    const light = snapshot(true, lastText);
                    return {
                        unchanged: true, version,
                        busy: light.busy, done: light.done, ready: light.ready,
                        thinking: light.thinking, error: light.error,
                        hasTurn: light.hasTurn, visible: light.visible
                    };
                }
                const snap = snapshot(false);
                if (since >= 0 && snap.text === lastText) {
                    return {
                        unchanged: true, version,
                        busy: snap.busy, done: snap.done, ready: snap.ready,
                        thinking: snap.thinking, error: snap.error,
                        hasTurn: snap.hasTurn, visible: snap.visible
                    };
                }
                lastText = snap.text;
                return {...snap, version, unchanged: false};
            },
            async copy() { return {copied: await copyMarkdown()}; },
            stop() { stop()?.click(); return {}; }
        };
        Object.defineProperty(window, '__readerChatApi', {configurable: true, value: api});
        return {installed: true};
    }

    if (operation === 'install') return install();
    if (operation === 'watch') {
        install();
        return window.__readerChatApi.watch(arg);
    }
    if (operation === 'stop') { stop()?.click(); return {}; }
    if (operation === 'copy') return {copied: await copyMarkdown()};
    return snapshot(false);
}

// Tiny dispatcher invoked via executeScript once dom.js is installed in the tab.
function readerChatDOMCall(site, operation, arg) {
    const api = window.__readerChatApi;
    if (!api || api.site !== site) return {__missing: true};
    if (operation === 'watch') return api.watch(arg);
    if (operation === 'snapshot') return api.snapshot();
    if (operation === 'copy') return api.copy();
    if (operation === 'stop') return api.stop();
    return {__missing: true};
}
