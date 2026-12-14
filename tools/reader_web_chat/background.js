importScripts('site.js', 'dom.js');

const URLS = {
    'web:gemini': 'https://gemini.google.com/app',
    'web:aistudio': 'https://aistudio.google.com/prompts/new_chat'
};
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

chrome.runtime.onConnect.addListener(port => {
    if (port.name !== 'reader-chat' || port.sender.frameId !== 0 ||
        !/^http:\/\/(127\.0\.0\.1|localhost):\d+\//.test(port.sender.url)) return;
    let tabId, popupId, site, closed = false, preparing = false, running = false;
    function removed(id) {
        if (id !== tabId || closed) return;
        closed = true;
        chrome.tabs.onRemoved.removeListener(removed);
        port.postMessage({error: '网页对话窗口已关闭，请重新发送。'});
    }
    chrome.tabs.onRemoved.addListener(removed);
    const execute = async (func, ...args) => {
        const [entry] = await chrome.scripting.executeScript({
            target: {tabId}, world: 'MAIN', func, args: [site, ...args]
        });
        return entry.result;
    };
    async function close() {
        closed = true;
        chrome.tabs.onRemoved.removeListener(removed);
        if (!tabId) return;
        try {
            const tab = await chrome.tabs.get(tabId);
            if (popupId && tab.windowId !== popupId) return;
            const url = tab.pendingUrl || tab.url;
            if (!popupId && url && !url.startsWith(new URL(URLS[site]).origin + '/')) return;
            if (running) await Promise.race([execute(readerChatDOM, 'stop').catch(() => {}), wait(800)]);
            await chrome.tabs.remove(tabId);
        } catch (_) { /* already closed */ }
    }
    async function prepare(cmd) {
        const deadline = Date.now() + 35000;
        while (!closed) {
            const current = await chrome.tabs.get(tabId);
            if (current.status === 'complete' && current.url?.startsWith(new URL(URLS[site]).origin + '/')) break;
            if (Date.now() > deadline || (current.status === 'complete' && !current.url && Date.now() > deadline - 30000)) throw new Error('需要登录');
            await wait(250);
        }
        if (closed) return;
        const {id, op, ...job} = cmd;
        const result = await execute(readerPrepareChat, job);
        if (!result) throw new Error('网页未就绪');
        running = !!result.sent;
        if (!closed) port.postMessage(result);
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
        try {
            if (cmd.op === 'start') {
                if (site || !Object.hasOwn(URLS, cmd.site)) return;
                site = cmd.site;
                if (cmd.list) {
                    tabId = (await chrome.tabs.create({
                        url: URLS[site], active: false, windowId: port.sender.tab.windowId
                    })).id;
                    if (closed) return close();
                    await prepare(cmd);
                } else {
                    const popup = await placeholder(cmd);
                    popupId = popup.id;
                    tabId = popup.tabs[0].id;
                    if (closed) return close();
                    port.postMessage({opened: true, compact: !!cmd.compact});
                }
            } else if (cmd.op === 'prepare' && popupId && !preparing && !running) {
                preparing = true;
                const tab = await chrome.tabs.get(tabId);
                if (closed || tab.windowId !== popupId) throw new Error();
                await chrome.tabs.update(tabId, {url: URLS[site]});
                await prepare(cmd);
                preparing = false;
            } else if (running && ['snapshot', 'copy'].includes(cmd.op)) {
                port.postMessage(await execute(readerChatDOM, cmd.op));
            }
        } catch (_) {
            if (!closed) port.postMessage({error: '网页没有就绪。请点右侧账号图标检查登录，并允许 Edge 扩展访问该网站。'});
        }
    });
});
