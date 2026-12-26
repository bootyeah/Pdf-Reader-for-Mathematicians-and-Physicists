// Runs in the managed tab on the selected Google site. The caller supplies data,
// never selectors, script text or destinations.
async function readerPrepareChat(site, job) {
    const studio = site === 'web:aistudio';
    const host = studio ? 'aistudio.google.com' : 'gemini.google.com';
    if (document.readyState === 'loading') {
        await new Promise(resolve => document.addEventListener('DOMContentLoaded', resolve, {once: true}));
    }
    const visible = el => el && el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
    const find = (sel, root = document) => Array.from(root.querySelectorAll(sel)).filter(visible);
    const first = (sel, root) => find(sel, root)[0];
    const enabled = el => el && !el.matches(':disabled,[aria-disabled=true],.disabled');
    const lines = el => (el?.innerText || '').split('\n').map(s => s.trim()).filter(Boolean);
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    function check(condition, message) {
        if (!condition) throw new Error(message);
    }
    async function until(read, message, timeout = 7000, step = 50) {
        const limit = Date.now() + timeout;
        do {
            const value = read();
            if (value) return value;
            await sleep(step);
        } while (Date.now() < limit);
        throw new Error(message);
    }
    const editorSelector = studio
        ? 'ms-prompt-box textarea,ms-prompt-input-wrapper textarea,textarea[aria-label="Enter a prompt"]'
        : 'div.ql-editor[contenteditable=true], rich-textarea [contenteditable=true]';
    const picker = studio ? 'ms-model-selector button' : '[data-test-id="bard-mode-menu-button"]';
    const levelSelector = 'mat-select[aria-label*="Thinking" i],mat-select[aria-label*="思考"]';
    const gemChoices = '[data-test-id^="bard-mode-option-"]';
    const selected = el => el?.matches('[aria-checked=true],.selected,.mdc-list-item--selected');
    const errorModel = '网页没有确认所选模型，请点同步后重新选择。';
    const errorLevel = '此模型未提供所选思考强度，请换档或使用默认思考。';

    function modelTurnNodes() {
        const selector = studio
            ? 'ms-chat-turn .chat-turn-container.model, ms-chat-turn .model-prompt-container, ms-chat-turn.model, ms-chat-turn[data-role="model"]'
            : 'model-response';
        const nodes = find(selector);
        if (!studio) return nodes;
        return Array.from(new Set(nodes.map(el => el.closest('ms-chat-turn')).filter(Boolean)));
    }

    function markTurnBaseline() {
        const alertEl = first('div.toast.error, mat-snack-bar-container, .error-message, [role=alert]');
        Object.defineProperty(window, '__readerChatTurn', {
            configurable: true,
            value: {
                site,
                prevTurns: new WeakSet(modelTurnNodes()),
                prevAlert: (alertEl?.innerText || '').trim(),
            }
        });
    }

    function pickerMatches(modelName) {
        const btn = first(picker);
        if (!btn) return false;
        const parts = lines(btn);
        if (studio) return parts.includes(modelName);
        const target = modelName.toLowerCase();
        return parts.some(s => s.toLowerCase() === target);
    }

    async function closeStudioCarousel(choice) {
        const sel = 'ms-model-carousel-row .content-button';
        if (!first(sel)) return;
        const closeBtn = first('ms-model-carousel button[aria-label*="close" i],ms-model-carousel button[aria-label*="关闭"],mat-dialog-container button[aria-label*="close" i]');
        if (closeBtn) closeBtn.click();
        else if (choice && visible(choice)) choice.click();
        else document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));
        await until(() => !first(sel), '', 1500).catch(() => {});
    }

    async function models() {
        const selector = studio ? 'ms-model-carousel-row .content-button' : gemChoices;
        const menuOpen = () => !!first(studio ? 'ms-model-carousel' : '[role="menu"], .mat-mdc-menu-panel');
        let lastClick = 0;
        let clicks = 0;
        if (!first(selector)) {
            first(picker)?.click();
            lastClick = Date.now();
            clicks = 1;
        }
        await until(() => {
            const item = first(selector);
            if (item) return item;
            if (!menuOpen() && clicks < 3 && Date.now() - lastClick >= 1500) {
                const btn = first(picker);
                if (enabled(btn)) {
                    btn.click();
                    lastClick = Date.now();
                    clicks += 1;
                }
            }
            return null;
        }, '未能读取网页模型，请检查登录。', 15000);
        if (studio) {
            const tab = find('ms-model-carousel button').find(el => el.innerText.trim() === 'Gemini');
            if (tab && !tab.matches('[aria-selected="true"], .mdc-tab--active, .selected')) {
                tab.click();
                await sleep(120);
                await until(() => first(selector), '未能读取网页模型，请检查登录。', 7000);
            }
        }
        const result = new Map();
        for (const el of find(selector)) {
            if (!enabled(el)) continue;
            const parts = lines(el);
            let name;
            if (studio) {
                name = parts.find(s => /^gemini-[\w.-]+$/i.test(s));
                if (!name || /tts|audio|image|banana|live|robotics|embedding|computer-use|transcribe|decision/i.test(name)
                    || parts.some(s => /^(paid|付费)$/i.test(s))) continue;
            } else {
                const key = el.getAttribute('data-test-id');
                if (key.endsWith('option-') || /upsell/i.test(key)) continue;
                name = parts.find(s => /^(Gemini\s*)?\d+(\.\d+)?\s+\w+/i.test(s)) || parts[0];
            }
            if (name && name.length <= 100) result.set(name, el);
        }
        check(result.size, '未找到可用模型，请先登录网站。');
        return result;
    }

    async function gemLevels() {
        if (!first(gemChoices)) first(picker).click();
        const parent = await until(() => find('gem-menu-item[aria-haspopup=true], [role=menuitem][aria-haspopup=menu]')
            .find(el => /thinking|思考|推理/i.test(el.innerText)), errorLevel);
        const selector = 'gem-menu-item[role=menuitemradio]:not([data-test-id^="bard-mode-option-"])';
        if (!first(selector)) {
            parent.dispatchEvent(new MouseEvent('mouseenter', {view: window}));
            parent.dispatchEvent(new MouseEvent('mouseover', {bubbles: true, view: window}));
            await until(() => first(selector), '', 450, 40).catch(() => {});
            if (!first(selector)) parent.click();
        }
        await until(() => first(selector), errorLevel);
        return find(selector);
    }

    async function configure() {
        if (job.model && !pickerMatches(job.model)) {
            const choice = (await models()).get(job.model);
            check(choice, errorModel);
            if (!selected(choice)) {
                choice.click();
                if (studio) {
                    await until(() => pickerMatches(job.model), errorModel);
                } else {
                    await until(() => pickerMatches(job.model) || !first(gemChoices), '', 1500, 40).catch(() => {});
                    if (!pickerMatches(job.model)) {
                        check(selected((await models()).get(job.model)), errorModel);
                    }
                }
            } else if (studio) {
                await closeStudioCarousel(choice);
                await until(() => first(picker), errorModel);
            }
        }
        if (job.level) {
            const names = {
                minimal: ['minimal', '极低', '最低'], low: ['low', '低'], medium: ['medium', '中', '中等'],
                high: ['high', '高'], xhigh: ['extra high', 'very high', '超高', '极高']
            }[job.level];
            const matches = el => el && names.includes(lines(el)[0]?.toLowerCase());
            if (studio) {
                const levelEl = await until(() => first(levelSelector), errorLevel, 12000);
                if (!matches(levelEl)) {
                    levelEl.click();
                    const value = await until(() => find('mat-option').find(matches), errorLevel);
                    check(enabled(value), errorLevel);
                    value.click();
                    await until(() => matches(first(levelSelector)), errorLevel);
                }
            } else {
                const value = (await gemLevels()).find(matches);
                check(enabled(value), errorLevel);
                if (!selected(value)) {
                    value.click();
                    await until(() => selected(value) || !first(gemChoices), '', 1500, 40).catch(() => {});
                    if (!selected(value)) {
                        check(selected((await gemLevels()).find(matches)), errorLevel);
                    }
                }
            }
        }
        if (!studio && first(gemChoices)) {
            first(picker).click();
            await until(() => !first(gemChoices), '无法关闭模型列表，请重新选择模型。');
        }
    }

    const compact = s => s.replace(/[\s\u00ad\u200b\u200c\u200d\ufeff]/g, '');
    const valueOf = el => compact(el.value || el.innerText || '');
    function fill(el, text) {
        el.focus();
        if (el.isContentEditable) {
            try {
                const sel = window.getSelection();
                const range = document.createRange();
                range.selectNodeContents(el);
                range.collapse(false);
                sel.removeAllRanges();
                sel.addRange(range);
            } catch (_) { /* best effort selection inside unfocused popup */ }
            document.execCommand('insertText', false, text);
            if (valueOf(el) !== compact(text)) {
                try {
                    const sel = window.getSelection();
                    const range = document.createRange();
                    range.selectNodeContents(el);
                    sel.removeAllRanges();
                    sel.addRange(range);
                    const dt = new DataTransfer();
                    dt.setData('text/plain', text);
                    el.dispatchEvent(new ClipboardEvent('paste', {bubbles: true, cancelable: true, clipboardData: dt}));
                } catch (_) { /* fallback below */ }
            }
        } else {
            el.value = text;
            el.dispatchEvent(new InputEvent('input', {bubbles: true, inputType: 'insertText', data: text}));
            el.dispatchEvent(new Event('change', {bubbles: true}));
        }
        check(valueOf(el) === compact(text), '网页未接收完整提问，已取消发送。');
    }

    async function upload(files) {
        const target = document.querySelector(studio
            ? 'input.file-input[type=file],ms-prompt-box input[type=file]' : 'input[type=file][accept*="image"]');
        check(target, '网页没有可用的图片上传控件。');
        const data = new DataTransfer();
        for (const file of files) {
            const bin = atob(file.data);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            data.items.add(new File([bytes], file.name, {type: file.mimeType}));
        }
        const imgSelector = studio ? 'ms-prompt-media ms-prompt-image img.loaded-image' : 'gem-media-attachment img,upload-preview img';
        const beforeCount = find(imgSelector).filter(img => img.complete && img.naturalWidth).length;
        target.files = data.files;
        target.dispatchEvent(new Event('change', {bubbles: true}));
        const uploadRoots = studio
            ? 'ms-prompt-box, ms-prompt-media, ms-prompt-input-wrapper'
            : 'input-container, .input-area, gem-media-attachment, upload-preview, rich-textarea';
        const uploadBusy = () => {
            const roots = find(uploadRoots);
            if (!roots.length) return !!first('mat-progress-spinner,mat-spinner,[role=progressbar],.uploading');
            return roots.some(root => !!first('mat-progress-spinner,mat-spinner,[role=progressbar],.uploading', root));
        };
        await until(() => find(imgSelector).filter(img => img.complete && img.naturalWidth).length >= beforeCount + files.length &&
            !uploadBusy(),
        '网页未确认所有图片上传成功，已取消发送，请减少选页或检查上传权限。', 90000, 80);
    }

    try {
        check(location.hostname === host, '请先登录网站。');
        if (job.continueTurn) {
            const editor = await until(() => first(editorSelector), '', 4000).catch(() => null);
            const runBtn = studio ? first('ms-run-button button') : null;
            const runLabel = (runBtn?.getAttribute('aria-label') || runBtn?.title || runBtn?.innerText || '').trim();
            const studioBusy = !!(runBtn && (/^(stop|停止)/i.test(runLabel) || runBtn.querySelector('[data-mat-icon-name="stop"]')));
            const stopBtn = studioBusy || first('button[aria-label^="Stop response" i],button[aria-label^="Stop generating" i],button[aria-label^="停止回答"],button[aria-label^="停止生成"],button.stop-button');
            if (!editor || !modelTurnNodes().length || valueOf(editor) || stopBtn) {
                return {staleSession: true};
            }
            if (job.files.length) await upload(job.files);
            const liveEditor = await until(() => first(editorSelector), '', 3000).catch(() => null);
            if (!liveEditor || valueOf(liveEditor)) return {staleSession: true};
            fill(liveEditor, job.text);
            const send = await until(() => {
                const button = first(studio ? 'ms-run-button button,button.run-button'
                    : 'button[aria-label^="Send message" i],button[aria-label="发送"],button[aria-label^="发送消息"],button.send-button');
                return enabled(button) && button;
            }, '网页发送按钮不可用，请检查登录状态和图片上传情况。', 20000);
            check(location.hostname === host && liveEditor.isConnected && valueOf(liveEditor) === compact(job.text),
                '网页输入内容已改变，已取消发送。');
            markTurnBaseline();
            send.click();
            return {sent: true, continued: true};
        }

        const initialEditor = await until(() => first(editorSelector), '未找到输入框，请点右侧账号图标检查登录或首次使用提示。', 35000);
        let toggledRunSettings = false;
        const pickerWaitStart = Date.now();
        await until(() => {
            const btn = first(picker);
            if (enabled(btn)) return btn;
            if (studio && !toggledRunSettings) {
                const openBtn = first('button[aria-label*="Open run settings" i],button[aria-label*="Toggle run settings" i][aria-expanded="false"],button[aria-label*="Toggle run settings" i][aria-pressed="false"]');
                if (enabled(openBtn)) {
                    toggledRunSettings = true;
                    openBtn.click();
                } else if (Date.now() - pickerWaitStart >= 1500) {
                    const toggleBtn = first('button[aria-label*="Toggle run settings" i]');
                    if (enabled(toggleBtn) && toggleBtn.getAttribute('aria-expanded') !== 'true' && toggleBtn.getAttribute('aria-pressed') !== 'true') {
                        toggledRunSettings = true;
                        toggleBtn.click();
                    }
                }
            }
            return null;
        }, '未找到模型菜单，请检查网页是否已登录。', 45000);
        if (job.list) return {models: [...(await models()).keys()]};
        check(!first('model-response, ms-chat-turn .chat-turn-container.model, gem-media-attachment img, ms-prompt-media img')
            && !valueOf(initialEditor), '网站恢复了之前的草稿，请先在网页处理草稿再发送。');
        await configure();
        let text = job.text;
        if (job.prompt) {
            const system = studio && first('button[aria-label="System instructions" i],button[aria-label="系统指令"]');
            if (system) {
                system.click();
                const selector = 'textarea[aria-label="System instructions" i],textarea[aria-label="系统指令"]';
                const box = await until(() => first(selector), '系统指令窗口未打开。');
                fill(box, job.prompt);
                const close = first('button[aria-label*="close" i],button[aria-label*="关闭"]', box.closest('[role=dialog],mat-dialog-container') || document);
                check(close, '系统指令窗口无法关闭。');
                close.click();
                await until(() => !first(selector), '系统指令设置未完成。');
            } else {
                text = job.prompt + '\n\n' + text;
            }
        }
        if (job.files.length) await upload(job.files);
        // Changing models or finishing an upload can replace the editor.
        const editor = await until(() => first(editorSelector), '网页输入框已关闭，请重新发送。');
        check(!valueOf(editor), '输入框中已有其他内容，已取消发送。');
        fill(editor, text);
        const send = await until(() => {
            const button = first(studio ? 'ms-run-button button,button.run-button'
                : 'button[aria-label^="Send message" i],button[aria-label="发送"],button[aria-label^="发送消息"],button.send-button');
            return enabled(button) && button;
        }, '网页发送按钮不可用，请检查登录状态和图片上传情况。', 20000);
        check(location.hostname === host && editor.isConnected && valueOf(editor) === compact(text),
            '网页输入内容已改变，已取消发送。');
        markTurnBaseline();
        send.click();
        return {sent: true};
    } catch (err) {
        return {error: err instanceof TypeError ? '网页控件已改变，请检查网页并重试。' : err.message};
    }
}
