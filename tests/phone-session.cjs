// Deterministic phone lifecycle checks: no model calls, files, or real timers.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

(async () => {
    let now = 0, timerId = 0, active = true, fail = false, latex = '', held = null;
    const timers = new Map(), events = new Map(), calls = [], changes = [], errors = [];
    const target = {
        addEventListener(name, fn) { events.set(name, fn); },
        removeEventListener(name, fn) { if (events.get(name) === fn) events.delete(name); }
    };
    const document = { hidden: false, ...target };
    const window = { ...target };
    const storage = new Map();
    const sockets = [], beacons = [];
    class TestSocket {
        constructor(url) { this.url = url; this.readyState = 1; sockets.push(this); }
        send() {}
        close() { this.readyState = 3; this.onclose?.(); }
    }
    TestSocket.CONNECTING = 0;
    TestSocket.OPEN = 1;
    TestSocket.CLOSED = 3;
    let serverPairing = { status: 'ready', urls: ['http://192.168.1.5:8765/?t=test'], qr: 'test',
        wsUrl: 'ws://127.0.0.1/monitor', pairingRev: 1 };
    const context = vm.createContext({ document, window, AbortController, Blob, WebSocket: TestSocket,
        navigator: { sendBeacon(url, body) { beacons.push(body); } },
        localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
        setTimeout(fn, delay) { const id = ++timerId; timers.set(id, { fn, due: now + delay }); return id; },
        clearTimeout(id) { timers.delete(id); },
        setInterval() { return ++timerId; },
        clearInterval() {},
        async fetch(url, options) {
            const body = JSON.parse(options.body); calls.push(body);
            const pairing = { ...serverPairing };
            if (body.action === 'state' && held) { const wait = held; held = null; await wait; }
            if (body.action === 'state' && fail) throw new Error('test offline');
            return { ok: true, json: async () => body.action === 'start'
                ? { ok: true, session: 'keep-pairing', ...serverPairing }
                : { ok: true, pairing, rev: calls.length, result: latex ? { latex } : null } };
        }
    });
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../static/js/phone-handwriting.js'), 'utf8'), context);
    const session = new window.PhoneHandwriting.Session({ engine: () => '', active: () => active,
        change: state => changes.push(state), error: message => errors.push(message) });
    const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
    const advance = async ms => {
        const target = now + ms;
        while (true) {
            const next = [...timers].filter(([, t]) => t.due <= target).sort((a, b) => a[1].due - b[1].due)[0];
            if (!next) break;
            now = next[1].due; timers.delete(next[0]); next[1].fn(); await flush();
        }
        now = target; await flush();
    };
    const stateCalls = () => calls.filter(c => c.action === 'state').length;
    await session.start(); await flush();
    assert.equal(stateCalls(), 1);
    await advance(7500); assert.equal(stateCalls(), 4, 'Visible panel syncs promptly when WS is open');
    active = false; session.schedule();
    const inactiveCount = stateCalls();
    await advance(29999); assert.equal(stateCalls(), inactiveCount, 'Collapsed panel does not poll rapidly');
    await advance(1); assert.equal(stateCalls(), inactiveCount + 1, 'Pairing receives a low-frequency heartbeat');
    active = true; document.hidden = true; events.get('visibilitychange')();
    const hiddenCount = stateCalls();
    await advance(29999); assert.equal(stateCalls(), hiddenCount);
    await advance(1); assert.equal(stateCalls(), hiddenCount + 1);
    document.hidden = false; latex = '$new$'; events.get('visibilitychange')(); await flush();
    assert.equal(changes.at(-1).result.latex, '$new$', 'Returning to the page immediately fetches current results');
    active = false; session.schedule(); latex = '$while-hidden$'; active = true;
    await session.start(); await flush();
    assert.equal(changes.at(-1).result.latex, '$while-hidden$');
    assert.equal(calls.filter(c => c.action === 'start').length, 1, 'Reopening preserves pairing');

    let release;
    held = new Promise(resolve => { release = resolve; });
    const beforeRace = stateCalls();
    session.refresh(); await flush(); session.refresh(); session.refresh();
    assert.equal(stateCalls(), beforeRace + 1, 'Overlapping refreshes share the in-flight poll');
    release(); await flush();
    assert.equal(stateCalls(), beforeRace + 2, 'At most one follow-up poll is queued');
    await advance(2500); assert.equal(stateCalls(), beforeRace + 3, 'Only one polling loop survives');

    fail = true; session.refresh(); await flush();
    const failedCount = stateCalls();
    await advance(4999); assert.equal(stateCalls(), failedCount, 'Failed queries back off');
    await advance(1); assert.equal(stateCalls(), failedCount + 1);
    assert.equal(errors.length, 2);
    fail = false; session.refresh(); await flush();
    const recoveredCount = stateCalls(); await advance(2500);
    assert.equal(stateCalls(), recoveredCount + 1, 'Recovery restores normal sync');
    document.hidden = true;
    events.get('visibilitychange')();
    await advance(2 * 3600 * 1000);
    events.get('pagehide')({ persisted: true });
    assert.equal(beacons.length, 0);
    sockets.at(-1).close();
    latex = '$resumed$';
    events.get('online')();
    await flush();
    assert.equal(sockets.length, 2, 'Network recovery restores the monitor immediately');
    assert.equal(sockets[1].url, sockets[0].url);
    assert.equal(changes.at(-1).result.latex, '$resumed$');
    document.hidden = false;
    events.get('pageshow')({ persisted: true });
    await flush();
    await advance(3000);
    assert.equal(sockets.length, 2, 'No duplicate socket after a pending retry or page restore');
    assert.equal(calls.filter(c => c.action === 'start').length, 1);
    assert.ok(calls.every(c => c.action !== 'close' && (c.action === 'start' || c.session === 'keep-pairing')));
    console.log('PASS Two hours hidden, network recovery and page restoration keep the same pairing');
    session.close(); await flush(); const closedCount = stateCalls(); await advance(60000);
    assert.equal(stateCalls(), closedCount, 'Closing stops future polls');
    assert.equal(events.size, 0, 'Disconnect releases pagehide and visibility listeners');
    console.log('PASS Phone sessions preserve pairing, slow inactive polling, resume immediately, merge refreshes, and back off failures');
    const reopened = new window.PhoneHandwriting.Session({ engine: () => '', change() {}, error() {} });
    await reopened.start();
    reopened.close(); await flush();
    const closedGeneration = reopened.generation;
    window.PhoneHandwriting.stop();
    assert.equal(reopened.generation, closedGeneration, 'Disconnected sessions are removed from the live set');
    await reopened.start();
    window.PhoneHandwriting.stop();
    assert.equal(reopened.id, '', 'A restarted session is tracked again');
    assert.equal(events.size, 0, 'Reopening and closing must not leave duplicate listeners');
    console.log('PASS LAN-only session lifecycle is clean and leak-free');
})().catch(error => { console.error(error); process.exitCode = 1; });
