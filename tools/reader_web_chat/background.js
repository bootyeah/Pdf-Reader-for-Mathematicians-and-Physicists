importScripts('site.js', 'dom.js');

const URLS = {
    'web:gemini': 'https://gemini.google.com/app',
    'web:aistudio': 'https://aistudio.google.com/prompts/new_chat'
};
const WARM_KEY = 'readerWarmChat';
const IDLE_ALARM = 'reader-web-chat-idle';
const IDLE_TTL_MS = 10 * 60 * 1000;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const activeTabIds = new Set();

async function loadWarm() {
    try {
        if (!chrome.storage?.session) return null;
        const data = await chrome.storage.session.get(WARM_KEY);
        return data[WARM_KEY] || null;
    } catch (_) { return null; }
}

async function saveWarm(record) {
    try {
        if (!chrome.storage?.session) return;
        if (record) await chrome.storage.session.set({[WARM_KEY]: record});
        else await chrome.storage.session.remove(WARM_KEY);
    } catch (_) { /* ignore */ }
}

async function closeManagedTab(tabId, popupId) {
    if (!tabId) return;
    try {
        const tab = await chrome.tabs.get(tabId);
        if (popupId && tab.windowId !== popupId) return;
        await chrome.tabs.remove(tabId);
    } catch (_) { /* already closed */ }
}

async function releaseWarm(readerTabId = null) {
    const warm = await loadWarm();
    if (!warm) return;
    if (readerTabId != null && warm.readerTabId !== readerTabId) return;
    if (activeTabIds.has(warm.tabId)) return;
    await saveWarm(null);
    await closeManagedTab(warm.tabId, warm.popupId);
}

chrome.tabs.onRemoved.addListener(async closedId => {
    const warm = await loadWarm();
    if (!warm) return;
    if (closedId === warm.tabId) {
        await saveWarm(null);
    } else if (closedId === warm.readerTabId && !activeTabIds.has(warm.tabId)) {
        await saveWarm(null);
        await closeManagedTab(warm.tabId, warm.popupId);
    }
});

chrome.alarms?.onAlarm?.addListener(async alarm => {
    if (alarm.name !== IDLE_ALARM) return;
    const warm = await loadWarm();
    if (!warm || activeTabIds.has(warm.tabId)) return;
    if (Date.now() - (warm.updatedAt || 0) >= IDLE_TTL_MS - 5000) {
        await saveWarm(null);
        await closeManagedTab(warm.tabId, warm.popupId);
    }
});

const READER_ENTRY_RE = /^http:\/\/(127\.0\.0\.1|localhost):\d+\/(?:static\/)?(?:index\.html|LOCALPdfReader\.html)?(?:[?#].*)?$/i;

function isAllowedReaderSender(sender) {
    return Boolean(sender && sender.frameId === 0 && READER_ENTRY_RE.test(sender.url || ''));
}

chrome.runtime.onMessage.addListener((msg, sender) => {
    if (!msg || msg.op !== 'release') return;
    if (!isAllowedReaderSender(sender)) return;
    releaseWarm(sender.tab?.id ?? null);
});

chrome.runtime.onConnect.addListener(port => {
    if (port.name !== 'reader-chat' || !isAllowedReaderSender(port.sender)) return;
    let tabId, popupId, site, warmId = '';
    let closed = false, preparing = false, running = false, reused = false, continued = false, committed = false, domInstalled = false;

    const reply = (payload, seq) => {
        if (closed) return;
        port.postMessage(seq === undefined ? payload : {...payload, seq});
    };

    function removed(id) {
        if (id !== tabId || closed) return;
        closed = true;
        activeTabIds.delete(tabId);
        chrome.tabs.onRemoved.removeListener(removed);
        port.postMessage({error: '网页对话窗口已关闭，请重新发送。'});
    }
    chrome.tabs.onRemoved.addListener(removed);

    const execute = async (func, ...args) => {
        const cleanArgs = [site, ...args.map(v => (v === undefined ? null : v))];
        const [entry] = await chrome.scripting.executeScript({
            target: {tabId}, world: 'MAIN', injectImmediately: true, func, args: cleanArgs
        });
        return entry?.result;
    };

    const callDOM = async (op, arg) => {
        if (domInstalled) {
            const res = await execute(readerChatDOMCall, op, arg).catch(() => ({__missing: true}));
            if (res && !res.__missing) return res;
            domInstalled = false;
        }
        if (op === 'watch' || op === 'snapshot') {
            await execute(readerChatDOM, 'install').catch(() => {});
            domInstalled = true;
            const res = await execute(readerChatDOMCall, op, arg).catch(() => ({__missing: true}));
            if (res && !res.__missing) return res;
        }
        return execute(readerChatDOM, op, arg);
    };

    async function close() {
        closed = true;
        chrome.tabs.onRemoved.removeListener(removed);
        if (!tabId) return;
        activeTabIds.delete(tabId);
        if (committed) return;
        try {
            const warm = await loadWarm();
            if (warm && warm.tabId === tabId) await saveWarm(null);
            const tab = await chrome.tabs.get(tabId);
            if (popupId && tab.windowId !== popupId) return;
            const url = tab.pendingUrl || tab.url;
            if (!popupId && url && !url.startsWith(new URL(URLS[site]).origin + '/')) return;
            if (running) await Promise.race([callDOM('stop').catch(() => {}), wait(800)]);
            await chrome.tabs.remove(tabId);
        } catch (_) { /* already closed */ }
    }

    async function waitForOrigin(targetSite, requireFreshNav) {
        const originPrefix = new URL(URLS[targetSite]).origin + '/';
        const deadline = Date.now() + 35000;
        let sawLoading = !requireFreshNav;
        await new Promise((resolve, reject) => {
            let settled = false;
            let pollTimer = null;
            const cleanup = () => {
                chrome.tabs.onUpdated.removeListener(onUpdated);
                if (pollTimer) clearInterval(pollTimer);
            };
            const finish = (err) => {
                if (settled) return;
                settled = true;
                cleanup();
                if (err) reject(err);
                else resolve();
            };
            const checkTab = async () => {
                if (closed) return finish();
                let current;
                try { current = await chrome.tabs.get(tabId); }
                catch (_) { return finish(new Error('网页对话窗口已关闭，请重新发送。')); }
                if (current.status === 'loading') sawLoading = true;
                if (sawLoading && current.url?.startsWith(originPrefix)) {
                    if (!requireFreshNav || current.status === 'complete') return finish();
                    const stale = await chrome.scripting.executeScript({
                        target: {tabId}, world: 'MAIN', injectImmediately: true,
                        func: () => Boolean(window.__readerStaleDoc)
                    }).then(([r]) => !!r?.result).catch(() => true);
                    if (!stale) return finish();
                }
                if (Date.now() > deadline || (current.status === 'complete' && !current.url && Date.now() > deadline - 30000)) {
                    return finish(new Error('需要登录，请点右侧账号图标检查登录状态。'));
                }
            };
            const onUpdated = (updatedId, changeInfo) => {
                if (updatedId !== tabId) return;
                if (changeInfo.status === 'loading') sawLoading = true;
                checkTab();
            };
            chrome.tabs.onUpdated.addListener(onUpdated);
            pollTimer = setInterval(checkTab, 120);
            checkTab();
        });
    }

    async function navigateFresh(targetSite) {
        const originPrefix = new URL(URLS[targetSite]).origin + '/';
        const current = await chrome.tabs.get(tabId);
        const wasSameOrigin = Boolean(current.url?.startsWith(originPrefix));
        domInstalled = false;
        if (wasSameOrigin) {
            await chrome.scripting.executeScript({
                target: {tabId}, world: 'MAIN', injectImmediately: true,
                func: () => { window.__readerStaleDoc = 1; }
            }).catch(() => {});
        }
        if (current.url === URLS[targetSite]) {
            await chrome.tabs.reload(tabId);
        } else {
            await chrome.tabs.update(tabId, {url: URLS[targetSite]});
        }
        await waitForOrigin(targetSite, wasSameOrigin);
    }

    async function prepare(cmd, alreadyLoaded) {
        // Keep the MV3 service worker awake during long editor/model/upload waits (>30s).
        const keepAlive = setInterval(() => {
            try { chrome.runtime.getPlatformInfo(() => {}); } catch (_) {}
        }, 15000);
        try {
            if (!alreadyLoaded) await waitForOrigin(site, false);
            if (closed) return null;
            const {id, seq, op, ...job} = cmd;
            let result;
            try {
                result = await execute(readerPrepareChat, job);
            } catch (err) {
                if (closed || job.continueTurn) throw err;
                result = null;
            }
            if (!result && !closed && !job.continueTurn) {
                await wait(300);
                await waitForOrigin(site, false);
                if (closed) return null;
                result = await execute(readerPrepareChat, job);
            }
            if (!result) throw new Error('网页未就绪，请检查登录状态后重试。');
            if (result.staleSession) return result;
            running = !!result.sent;
            if (running) {
                await execute(readerChatDOM, 'install').catch(() => {});
                domInstalled = true;
            }
            return result;
        } finally {
            clearInterval(keepAlive);
        }
    }

    async function placeholder(cmd) {
        const options = {
            url: chrome.runtime.getURL('window.html') + '#' + cmd.mark,
            type: 'popup', focused: false
        };
        if (!cmd.compact) return chrome.windows.create({...options, width: 1150, height: 740});
        // Edge clamps the minimum window size. Anchor its top-left corner
        // before the first paint, then let the host expand it without focus.
        const create = scale => chrome.windows.create({
            ...options, width: 2, height: 2,
            left: Math.floor(cmd.right / scale) - 2,
            top: Math.floor(cmd.bottom / scale) - 2
        });
        try {
            return await create(1);
        } catch (err) {
            // Some scaled displays validate bounds in a second coordinate
            // space. Retry only a rejected placement, never an opened window.
            if (closed || !/bounds|visible screen space/i.test(err.message)) throw err;
            const zoom = await chrome.tabs.getZoom(port.sender.tab.id).catch(() => 1);
            const scale = cmd.ratio / zoom;
            if (closed || !(scale > 1)) throw err;
            return create(scale);
        }
    }

    port.onDisconnect.addListener(close);
    port.onMessage.addListener(async cmd => {
        if (closed) return;
        const seq = cmd.seq;
        try {
            if (cmd.op === 'start') {
                if (site || !Object.hasOwn(URLS, cmd.site)) return;
                site = cmd.site;
                if (cmd.list) {
                    tabId = (await chrome.tabs.create({
                        url: URLS[site], active: false, windowId: port.sender.tab.windowId
                    })).id;
                    activeTabIds.add(tabId);
                    if (closed) return close();
                    const res = await prepare(cmd, false);
                    if (res) reply(res, seq);
                    return;
                }
                const existing = await loadWarm();
                if (cmd.warmId && existing && existing.warmId === String(cmd.warmId) && !activeTabIds.has(existing.tabId)) {
                    try {
                        const tab = await chrome.tabs.get(existing.tabId);
                        if (tab.windowId === existing.popupId) {
                            popupId = existing.popupId;
                            tabId = existing.tabId;
                            warmId = existing.warmId;
                            reused = true;
                            activeTabIds.add(tabId);
                            const originPrefix = new URL(URLS[site]).origin + '/';
                            continued = Boolean(
                                cmd.expectSession &&
                                existing.sessionId === cmd.expectSession &&
                                existing.site === site &&
                                tab.url?.startsWith(originPrefix)
                            );
                            if (closed) return close();
                            reply({opened: true, compact: !!cmd.compact, reused: true, continued, warmId, watch: true}, seq);
                            return;
                        }
                    } catch (_) {
                        await saveWarm(null);
                    }
                } else if (existing && !activeTabIds.has(existing.tabId)) {
                    // Clean up any orphaned warm window before opening a fresh one.
                    await saveWarm(null);
                    await closeManagedTab(existing.tabId, existing.popupId);
                }

                const popup = await placeholder(cmd);
                popupId = popup.id;
                tabId = popup.tabs[0].id;
                warmId = popupId + ':' + tabId;
                activeTabIds.add(tabId);
                if (closed) return close();
                reply({opened: true, compact: !!cmd.compact, reused: false, continued: false, warmId, watch: true}, seq);
            } else if (cmd.op === 'prepare' && popupId && !preparing && !running) {
                preparing = true;
                try {
                    const tab = await chrome.tabs.get(tabId);
                    if (closed || tab.windowId !== popupId) throw new Error('网页对话窗口已关闭，请重新发送。');
                    const doContinue = Boolean(cmd.continueTurn && reused && continued && !cmd.forceReset);
                    if (doContinue) {
                        const res = await prepare(cmd, true);
                        if (res?.staleSession) {
                            continued = false;
                            reply(res, seq);
                            return;
                        }
                        if (res) reply(res, seq);
                    } else {
                        await navigateFresh(site);
                        const res = await prepare(cmd, true);
                        if (res) reply(res, seq);
                    }
                } finally {
                    preparing = false;
                }
            } else if (running && cmd.op === 'watch') {
                reply(await callDOM('watch', {since: cmd.since, waitMs: cmd.waitMs}), seq);
            } else if (running && ['snapshot', 'copy'].includes(cmd.op)) {
                reply(await callDOM(cmd.op), seq);
            } else if (cmd.op === 'commit' && popupId && tabId && warmId) {
                running = false;
                committed = true;
                activeTabIds.delete(tabId);
                chrome.tabs.onRemoved.removeListener(removed);
                await saveWarm({
                    tabId, popupId,
                    readerTabId: port.sender.tab?.id ?? null,
                    site,
                    sessionId: String(cmd.sessionId || ''),
                    warmId,
                    updatedAt: Date.now()
                });
                chrome.alarms?.create?.(IDLE_ALARM, {delayInMinutes: 10});
                reply({kept: true}, seq);
            } else {
                reply({error: '扩展状态异常，请重新发送。'}, seq);
            }
        } catch (err) {
            const detail = err && typeof err.message === 'string' && /[\u4e00-\u9fa5]/.test(err.message)
                ? err.message
                : '网页没有就绪。请点右侧账号图标检查登录，并允许 Edge 扩展访问该网站。';
            reply({error: detail}, seq);
        }
    });
});
