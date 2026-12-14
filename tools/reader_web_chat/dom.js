// Evaluated only in a new chat on the selected Google site. No reader or browser
// credentials are passed here. Keep site-specific markup out of the reader UI.
async function readerChatDOM(site, operation) {
    const studio = site === 'web:aistudio';
    if (location.hostname !== (studio ? 'aistudio.google.com' : 'gemini.google.com')) return {error: '网页地址发生变化。'};
    const all = (root, selector) => Array.from(root.querySelectorAll(selector));
    const visible = el => !!el && !!el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
    const first = (selector, root = document) => all(root, selector).find(visible);
    const label = el => (el?.getAttribute('aria-label') || el?.title || el?.innerText || '').trim();
    const thoughts = 'ms-thought-chunk, ms-thinking, thinking-overlay, model-thoughts, .thoughts, .thought-container, .thinking-content, [data-thought="true"]';
    const ignore = thoughts + ', button, mat-icon, svg, script, style, .cdk-visually-hidden, .sr-only, .actions-container, message-actions, .code-block-decoration, .code-block-header, .code-header, [aria-hidden=true]';

    function turn() {
        const selector = studio
            ? 'ms-chat-turn .chat-turn-container.model, ms-chat-turn .model-prompt-container, ms-chat-turn.model, ms-chat-turn[data-role="model"]'
            : 'model-response';
        const last = all(document, selector).filter(visible).at(-1);
        return studio ? last?.closest('ms-chat-turn') : last;
    }

    // DOM is the live preview and the fallback when a site has no Copy Markdown.
    // Never serialize a whole conversation, button labels, thought panels or both
    // the visual math and its screen-reader duplicate.
    function markdown(node) {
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
            return Array.from(node.childNodes, markdown).join('');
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
            const rows = Array.from(node.rows, row => Array.from(row.cells, cell => markdown(cell).trim().replace(/\|/g, '\\|')));
            if (rows.length) rows.splice(1, 0, rows[0].map(() => '---'));
            return '\n\n' + rows.map(row => '| ' + row.join(' | ') + ' |').join('\n') + '\n\n';
        }
        const inner = Array.from(node.childNodes, markdown).join('');
        if (!inner.trim()) return inner;
        if (/^h[1-6]$/.test(tag)) return '\n\n' + '#'.repeat(+tag[1]) + ' ' + inner.trim() + '\n\n';
        if (tag === 'li') return '\n' + (node.parentElement.localName === 'ol' ? (Array.from(node.parentElement.children).indexOf(node) + 1) + '. ' : '- ') + inner.trim();
        if (tag === 'strong' || tag === 'b') return '**' + inner + '**';
        if (tag === 'em' || tag === 'i') return '*' + inner + '*';
        if (tag === 'code') return node.closest('pre') ? inner : '`' + inner + '`';
        if (tag === 'blockquote') return '\n\n> ' + inner.trim().replace(/\n/g, '\n> ') + '\n\n';
        if (tag === 'a' && /^https?:/.test(node.href)) return '[' + inner + '](' + node.href + ')';
        if (['p', 'ol', 'ul'].includes(tag)) return '\n\n' + inner.trim() + '\n\n';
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
                let text = chunks.map(el => markdown(el).trim()).join('\n\n').trim();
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
    function snapshot() {
        const root = turn();
        const busy = !!stop() || !!root?.matches('[aria-busy="true"],.is-streaming') ||
            !!(root && first('.result-streaming, .streaming-indicator, [data-is-streaming="true"]', root));
        const done = !!copyControl(root) || !!(root && first('message-actions button, .actions-container button.toggle-edit-button, ms-chat-turn-options button', root));
        const ready = !busy && !!first('button[aria-label^="Send message" i], button[aria-label^="发送"], ms-run-button button, button.run-button');
        const alert = first('div.toast.error, mat-snack-bar-container, .error-message, [role=alert]');
        const notice = alert?.innerText || '';
        let error = '';
        if (/permission denied|没有权限|无权访问/i.test(notice)) error = '网页拒绝了本次请求，请在 Edge 中检查登录和访问权限。';
        else if (/quota|limit reached|上限|配额/i.test(notice)) error = '网页模型用量已达上限，请稍后再试或换模型。';
        else if (/failed|error|went wrong|try again|unavailable|出错|失败|重试/i.test(notice)) error = '网页生成失败，请打开对应网站检查。';
        return { text: content(root), busy, done, ready, error, hasTurn: !!root, visible: !document.hidden };
    }

    // Receive this turn's Copy action inside the private, disposable tab. No
    // clipboard-read permission, no OS clipboard fallback, no arbitrary page text.
    async function copyMarkdown() {
        const root = turn();
        if (!root) return '';
        let button = copyControl(root);
        const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
        if (!button && studio) {
            const more = first('ms-chat-turn-options button, .actions-container button[aria-label*="More" i]', root);
            if (!more) return '';
            more.click();
            for (let i = 0; i < 10 && !button; i++) {
                await delay(70);
                button = all(document, '[role=menuitem],.mat-mdc-menu-item').find(el =>
                    visible(el) && /copy (as )?markdown|复制(为)?\s*markdown/i.test(el.innerText));
            }
        }
        if (!button) return '';
        let value = '';
        const clipboard = {
            writeText: async text => { value = String(text); },
            write: async items => {
                for (const item of items) if (item.types.includes('text/plain')) {
                    value = await (await item.getType('text/plain')).text();
                }
            }
        };
        const saved = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
        const command = Object.getOwnPropertyDescriptor(document, 'execCommand');
        try {
            Object.defineProperty(navigator, 'clipboard', { configurable: true, value: clipboard });
            const original = document.execCommand.bind(document);
            document.execCommand = (cmd, ...args) => {
                if (cmd.toLowerCase() !== 'copy') return original(cmd, ...args);
                value = document.activeElement?.value || window.getSelection().toString();
                return true;
            };
            button.click();
            for (let i = 0; i < 12 && !value; i++) await delay(60);
        } catch (_) { return ''; }
        finally {
            if (saved) Object.defineProperty(navigator, 'clipboard', saved);
            else delete navigator.clipboard;
            if (command) Object.defineProperty(document, 'execCommand', command);
            else delete document.execCommand;
        }
        return value;
    }
    if (operation === 'stop') { stop()?.click(); return {}; }
    if (operation === 'copy') return {copied: await copyMarkdown()};
    return snapshot();
}
