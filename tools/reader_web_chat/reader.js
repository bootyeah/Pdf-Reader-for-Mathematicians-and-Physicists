// Only a verified PDF Reader Pro page with an active local request can start a job.
(() => {
    if (!/^\/(?:static\/)?(?:index\.html|LOCALPdfReader\.html)?$/i.test(location.pathname)) return;
    const ports = new Map();
    let originVerified = null;

    // Verify from the isolated content-script world that this local server is actually
    // PDF Reader Pro (exposing its 64-hex X-Reader-Root header), blocking arbitrary
    // localhost web apps on other ports from hijacking the extension.
    function verifyReaderOrigin() {
        if (originVerified === true) return Promise.resolve(true);
        if (originVerified && typeof originVerified.then === 'function') return originVerified;
        originVerified = fetch(location.pathname || '/index.html', {
            method: 'HEAD',
            cache: 'no-store',
            credentials: 'same-origin'
        }).then(resp => {
            const root = (resp.headers.get('X-Reader-Root') || '').trim();
            const ok = resp.ok && /^[0-9a-f]{64}$/i.test(root);
            originVerified = ok ? true : null;
            return ok;
        }).catch(() => {
            originVerified = null;
            return false;
        });
        return originVerified;
    }

    function announce() {
        if (!document.getElementById('deepseek-chat-btn')) return;
        verifyReaderOrigin().then(ok => {
            if (!ok) return;
            document.documentElement.dataset.webChatExtension = '1';
            document.documentElement.dataset.webChatVersion = chrome.runtime.getManifest().version;
        });
    }
    document.addEventListener('DOMContentLoaded', announce, { once: true });
    document.addEventListener('reader-web-chat', event => {
        const command = event.detail;
        if (!command) return;
        if (command.op === 'release') {
            if (document.getElementById('deepseek-chat-btn')) {
                verifyReaderOrigin().then(ok => {
                    if (ok) chrome.runtime.sendMessage({op: 'release'}).catch(() => {});
                });
            }
            return;
        }
        if (!/^[0-9a-f]{32}$/.test(command.id)) return;
        const id = command.id;
        if (command.op === 'end') {
            ports.get(id)?.port.disconnect();
            ports.delete(id);
            return;
        }
        const dispatch = () => {
            if (!ports.has(id)) {
                if (command.op !== 'start' || !document.getElementById('deepseek-chat-btn')) return;
                const port = chrome.runtime.connect({name: 'reader-chat'});
                const entry = {port, chain: Promise.resolve()};
                ports.set(id, entry);
                const postReply = async reply => {
                    try {
                        const result = await fetch('/api/web-chat/result', {
                            method: 'POST', headers: {'Content-Type': 'application/json'},
                            body: JSON.stringify({id, ...reply})
                        });
                        if (result.ok) return;
                    } catch (_) { /* the reader server went away */ }
                    if (ports.get(id) === entry) {
                        ports.delete(id);
                        port.disconnect();
                    }
                };
                const answer = reply => {
                    entry.chain = entry.chain.then(() => postReply(reply));
                };
                port.onMessage.addListener(answer);
                port.onDisconnect.addListener(() => {
                    if (ports.delete(id)) answer({error: '网页扩展连接中断，请重新加载阅读器。'});
                });
            }
            // The content script and windows.create use browser display coordinates.
            // A worker has no screen, and Windows may use a different DPI scale.
            const target = ports.get(id)?.port;
            if (!target) return;
            if (command.op === 'start' && command.compact && !command.list) {
                const right = (screen.availLeft || 0) + screen.availWidth;
                const bottom = (screen.availTop || 0) + screen.availHeight;
                target.postMessage({...command, right, bottom, ratio: window.devicePixelRatio});
            } else {
                target.postMessage(command);
            }
        };
        if (originVerified === true) {
            dispatch();
        } else {
            verifyReaderOrigin().then(ok => {
                if (ok) dispatch();
            });
        }
    });
})();
