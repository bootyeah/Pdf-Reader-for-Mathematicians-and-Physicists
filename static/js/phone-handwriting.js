/* 手机会话属于阅读器页面；收起/后台低频保活，恢复显示时立即同步。 */
(() => {
    async function api(body) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 12000);
        try {
            const response = await fetch('/api/formula/phone', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body), signal: controller.signal
            });
            const data = await response.json();
            if (!response.ok || !data.ok) throw new Error(data.error || '手机同步失败');
            return data;
        } catch (error) {
            if (error.name === 'AbortError') throw new Error('手机同步超时，正在自动重试');
            throw error;
        } finally { clearTimeout(timer); }
    }
    const sessions = new Set();
    class Session {
        constructor({ purpose = 'formula', engine, change, live = null, error, active = () => true,
                      context = null, sidecarTrack = false }) {
            Object.assign(this, { purpose, engine, change, live, error, active, context, sidecarTrack });
            this.id = ''; this.generation = 0; this.timer = null; this.starting = null;
            this.state = {}; this.pairing = null; this.sidecarDocSeq = 0;
            this.liveStrokes = new Map();
            this.clientCommittedUpdates = new Map();
            this.ws = null; this.wsUrl = ''; this.wsRetryTimer = null;
            this.wsPingTimer = null; this.wsConnectTimer = null; this.wsRetryAttempt = 0;
            this.pollGeneration = null; this.refreshPending = false; this.failures = 0;
            this._lifecycleBound = false;
            this._onResume = () => {
                if (!this.id) return;
                // 沿用配对地址，立即恢复同步，无需等待下一次后台轮询。
                this.connectWs(this.pairing?.wsUrl);
                this.refresh();
            };
            this._onPageShow = e => { if (e.persisted) this._onResume(); };
            this._onVisibilityChange = () => {
                if (!this.id) return;
                if (!document.hidden) this._onResume();
                else this.schedule();
            };
            this._onPageHide = e => {
                if (!e.persisted && this.id) navigator.sendBeacon('/api/formula/phone',
                    new Blob([JSON.stringify({ action: 'close', session: this.id })], { type: 'application/json' }));
            };
            this._bindLifecycle();
        }
        _bindLifecycle() {
            if (this._lifecycleBound) return;
            sessions.add(this);
            this._lifecycleBound = true;
            document.addEventListener('visibilitychange', this._onVisibilityChange);
            window.addEventListener('pagehide', this._onPageHide);
            window.addEventListener('pageshow', this._onPageShow);
            window.addEventListener('online', this._onResume);
        }
        _unbindLifecycle() {
            if (!this._lifecycleBound) return;
            sessions.delete(this);
            this._lifecycleBound = false;
            document.removeEventListener('visibilitychange', this._onVisibilityChange);
            window.removeEventListener('pagehide', this._onPageHide);
            window.removeEventListener('pageshow', this._onPageShow);
            window.removeEventListener('online', this._onResume);
        }
        closeWs() {
            clearTimeout(this.wsRetryTimer); this.wsRetryTimer = null;
            clearInterval(this.wsPingTimer); this.wsPingTimer = null;
            clearTimeout(this.wsConnectTimer); this.wsConnectTimer = null;
            if (this.ws) {
                const old = this.ws; this.ws = null;
                try { old.onopen = old.onclose = old.onmessage = old.onerror = null; old.close(); } catch (_) {}
            }
            this.wsUrl = '';
            if (this.liveStrokes.size > 0) {
                this.liveStrokes.clear();
                this._emitLive({ all: true });
            }
        }
        _emitLive(info) {
            if (typeof this.live === 'function') {
                try { this.live(info || { all: true }); } catch (err) { console.error(err); }
            }
        }
        _pruneStaleLive(now = Date.now()) {
            let changed = false;
            for (const [k, entry] of this.liveStrokes) {
                if (now - entry.updatedAt > 30000) {
                    this.liveStrokes.delete(k);
                    changed = true;
                }
            }
            while (this.liveStrokes.size > 32) {
                const oldestKey = this.liveStrokes.keys().next().value;
                this.liveStrokes.delete(oldestKey);
                changed = true;
            }
            return changed;
        }
        _clearLiveByFilter({ pageId = '', scene = '', sidecarPage = 0, client = '', committedOnly = false, maxUpdateId = null } = {}) {
            let removed = false;
            for (const [k, entry] of this.liveStrokes) {
                if (client && entry.client !== client) continue;
                const effUid = entry.commitUpdateId !== null ? entry.commitUpdateId : (entry.updateId ?? null);
                const coveredByUid = maxUpdateId !== null && effUid !== null && effUid <= maxUpdateId;
                if (committedOnly && !entry.committed && !coveredByUid) continue;
                if (maxUpdateId !== null && effUid !== null && effUid > maxUpdateId) continue;
                let match = true;
                if (pageId) {
                    match = (!entry.pageId || entry.pageId === pageId);
                } else if (scene === 'sidecar' && sidecarPage > 0) {
                    match = (entry.scene === 'sidecar' && entry.sidecarPage === sidecarPage);
                } else if (scene === 'board') {
                    match = (entry.scene !== 'sidecar');
                }
                if (match) {
                    this.liveStrokes.delete(k);
                    removed = true;
                }
            }
            return removed;
        }
        clearLocalLiveStrokes(filter = {}) {
            if (this._clearLiveByFilter(filter)) {
                this._emitLive(filter.pageId || filter.sidecarPage || filter.scene ? filter : { all: true });
            }
        }
        getLiveStrokes(filter = {}) {
            if (!this.liveStrokes.size) return [];
            this._pruneStaleLive();
            if (!this.liveStrokes.size) return [];
            const wantScene = filter?.scene || '';
            const wantSidecarPage = Number(filter?.sidecarPage) || 0;
            const wantPageId = filter?.pageId || '';
            const out = [];
            for (const entry of this.liveStrokes.values()) {
                if (!entry.p?.length) continue;
                if (wantScene === 'sidecar') {
                    if (entry.scene !== 'sidecar' || entry.sidecarPage !== wantSidecarPage) continue;
                } else if (wantScene === 'board') {
                    if (entry.scene === 'sidecar') continue;
                    if (wantPageId && entry.pageId && entry.pageId !== wantPageId) continue;
                }
                out.push(entry);
            }
            return out;
        }
        applyLive(msg) {
            if (!msg || this.state.mode === 'pc') return;
            const op = msg.op;
            const client = String(msg.client || '');
            const id = msg.id !== undefined && msg.id !== null ? String(msg.id) : '';
            const rawPid = typeof msg.pageId === 'string' ? msg.pageId : '';
            let scene = msg.scene === 'sidecar' || rawPid.startsWith('sidecar:') ? 'sidecar' : (msg.scene === 'board' ? 'board' : (this.state.scene || 'board'));
            let sidecarPage = Number(msg.sidecarPage) || 0;
            if (rawPid.startsWith('sidecar:')) {
                scene = 'sidecar';
                sidecarPage = Number(rawPid.split(':')[1]) || sidecarPage;
            }
            const pageId = rawPid || (scene === 'sidecar' && sidecarPage > 0 ? `sidecar:${sidecarPage}` : '');
            const info = { scene, sidecarPage, pageId };

            if (op === 'clear_page') {
                if (this._clearLiveByFilter({ pageId, scene, sidecarPage, client })) {
                    this._emitLive(info);
                }
                return;
            }
            if (!id) return;
            const key = `${client}:${id}`;
            if (op === 'cancel') {
                const prev = this.liveStrokes.get(key);
                if (this.liveStrokes.delete(key)) {
                    this._emitLive(prev ? { scene: prev.scene, sidecarPage: prev.sidecarPage, pageId: prev.pageId } : info);
                }
                return;
            }
            const now = Date.now();
            if (op === 'start') {
                if (!Array.isArray(msg.p) || !msg.p.length) return;
                this.liveStrokes.set(key, {
                    key, id, client, pageId, scene, sidecarPage,
                    docSize: Array.isArray(msg.docSize) && msg.docSize.length >= 2 ? [Number(msg.docSize[0]) || 1000, Number(msg.docSize[1]) || 700] : null,
                    k: msg.k === 'eraser' ? 'eraser' : 'pen',
                    c: typeof msg.c === 'string' && msg.c ? msg.c : '#111111',
                    w: Number(msg.w) || 3,
                    p: msg.p.map(pt => [pt[0], pt[1]]),
                    updateId: Number.isInteger(msg.updateId) ? msg.updateId : null,
                    committed: false,
                    commitUpdateId: null,
                    updatedAt: now
                });
                this._pruneStaleLive(now);
                this._emitLive(info);
                return;
            }
            if (op === 'pts') {
                const entry = this.liveStrokes.get(key);
                if (!entry || !Array.isArray(msg.p) || !msg.p.length) return;
                for (let i = 0; i < msg.p.length; i++) {
                    const pt = msg.p[i];
                    if (Array.isArray(pt) && pt.length >= 2) entry.p.push([pt[0], pt[1]]);
                }
                entry._bbox = null;
                entry.updatedAt = now;
                this._emitLive({ scene: entry.scene, sidecarPage: entry.sidecarPage, pageId: entry.pageId });
                return;
            }
            if (op === 'commit') {
                const updateId = Number.isInteger(msg.updateId) ? msg.updateId : null;
                const lastUid = client ? this.clientCommittedUpdates.get(client) : undefined;
                if (updateId !== null && Number.isInteger(lastUid) && updateId <= lastUid) {
                    const prev = this.liveStrokes.get(key);
                    if (this.liveStrokes.delete(key)) {
                        this._emitLive(prev ? { scene: prev.scene, sidecarPage: prev.sidecarPage, pageId: prev.pageId } : info);
                    }
                    return;
                }
                let entry = this.liveStrokes.get(key);
                if (!entry && Array.isArray(msg.p) && msg.p.length) {
                    entry = {
                        key, id, client, pageId, scene, sidecarPage,
                        docSize: Array.isArray(msg.docSize) && msg.docSize.length >= 2 ? [Number(msg.docSize[0]) || 1000, Number(msg.docSize[1]) || 700] : null,
                        k: msg.k === 'eraser' ? 'eraser' : 'pen',
                        c: typeof msg.c === 'string' && msg.c ? msg.c : '#111111',
                        w: Number(msg.w) || 3,
                        p: [],
                        updateId,
                        committed: true,
                        commitUpdateId: updateId,
                        updatedAt: now
                    };
                    this.liveStrokes.set(key, entry);
                }
                if (!entry) return;
                if (Array.isArray(msg.p) && msg.p.length) {
                    for (let i = 0; i < msg.p.length; i++) {
                        const pt = msg.p[i];
                        if (Array.isArray(pt) && pt.length >= 2) entry.p.push([pt[0], pt[1]]);
                    }
                    entry._bbox = null;
                }
                entry.committed = true;
                entry.commitUpdateId = updateId;
                entry.updatedAt = now;
                this._emitLive({ scene: entry.scene, sidecarPage: entry.sidecarPage, pageId: entry.pageId });
            }
        }
        connectWs(wsUrl, generation = this.generation) {
            if (!wsUrl || typeof WebSocket !== 'function' || generation !== this.generation || !this.id) return;
            if (this.ws && this.wsUrl === wsUrl && this.ws.readyState <= 1) return;
            this.closeWs();
            this.wsUrl = wsUrl;
            let sock;
            try { sock = new WebSocket(wsUrl); } catch (_) { return; }
            this.ws = sock;
            this.wsConnectTimer = setTimeout(() => {
                this.wsConnectTimer = null;
                if (this.ws === sock && sock.readyState === WebSocket.CONNECTING) {
                    try { sock.close(); } catch (_) {}
                }
            }, 6000);
            sock.onopen = () => {
                if (this.ws !== sock || generation !== this.generation || !this.id) return;
                clearTimeout(this.wsConnectTimer); this.wsConnectTimer = null;
                this.wsRetryAttempt = 0;
                clearInterval(this.wsPingTimer);
                this.wsPingTimer = setInterval(() => {
                    if (this.ws !== sock || sock.readyState !== WebSocket.OPEN) return;
                    try { sock.send(JSON.stringify({ type: 'ping', t: Date.now() })); } catch (_) {}
                }, 10000);
            };
            sock.onmessage = ev => {
                if (this.ws !== sock || generation !== this.generation || !this.id) return;
                let msg;
                try { msg = JSON.parse(ev.data); } catch (_) { return; }
                if (msg?.type === 'pong') return;
                if (msg?.type === 'live') {
                    this.applyLive(msg);
                    return;
                }
                if (msg?.type !== 'state') return;
                if (Number.isFinite(msg.seq) && msg.seq < (this.state.seq ?? -1)) return;
                this.applyState(msg, true);
            };
            sock.onclose = () => {
                if (this.ws !== sock) return;
                clearTimeout(this.wsConnectTimer); this.wsConnectTimer = null;
                clearInterval(this.wsPingTimer); this.wsPingTimer = null;
                this.ws = null;
                if (this.liveStrokes.size > 0) {
                    this.liveStrokes.clear();
                    this._emitLive({ all: true });
                }
                if (generation === this.generation && this.id && wsUrl) {
                    const delay = Math.min(12000, 1200 * (2 ** Math.min(this.wsRetryAttempt, 4)));
                    this.wsRetryAttempt++;
                    this.wsRetryTimer = setTimeout(() => this.connectWs(wsUrl, generation), delay);
                }
            };
            sock.onerror = () => {};
        }
        applyState(payload, fromWs = false) {
            // sidecarDocs 与实时笔迹控制字段都是一次性增量元数据，绝不持久化进 this.state；
            // 否则后续切页或退出映射时会把旧快照反复回放，导致非当前页只剩早先一部分笔迹。
            const {
                sidecarDocs,
                liveStrokes: initLiveStrokes,
                committedClient,
                committedUpdateId,
                committedPageId,
                liveClearedPage,
                ...rest
            } = payload;
            const prevRev = this.state.rev ?? -1;
            const prevClearedSeq = this.state.clearedSeq ?? 0;
            const prevSidecarSeq = this.sidecarDocSeq;
            const hasDelta = !!(sidecarDocs && typeof sidecarDocs === 'object');
            let liveDirty = false;
            if (payload.mode === 'pc' && this.liveStrokes.size > 0) {
                this.liveStrokes.clear();
                liveDirty = true;
            }
            if (payload.cleared || (Number.isFinite(payload.clearedSeq) && payload.clearedSeq > prevClearedSeq)) {
                const pid = payload.pageId || (payload.scene === 'sidecar' && payload.sidecarPage > 0 ? `sidecar:${payload.sidecarPage}` : '');
                if (this._clearLiveByFilter({ pageId: pid, scene: payload.scene || '', sidecarPage: payload.sidecarPage || 0 })) {
                    liveDirty = true;
                }
            }
            if (typeof liveClearedPage === 'string') {
                const scPage = liveClearedPage.startsWith('sidecar:') ? Number(liveClearedPage.split(':')[1]) || 0 : 0;
                if (this._clearLiveByFilter({ pageId: liveClearedPage, scene: scPage > 0 ? 'sidecar' : 'board', sidecarPage: scPage })) {
                    liveDirty = true;
                }
            }
            if (typeof committedClient === 'string' && committedClient && Number.isInteger(committedUpdateId)) {
                const prevUid = this.clientCommittedUpdates.get(committedClient) ?? -1;
                if (committedUpdateId > prevUid) this.clientCommittedUpdates.set(committedClient, committedUpdateId);
                const cPid = typeof committedPageId === 'string' ? committedPageId : '';
                if (this._clearLiveByFilter({
                    client: committedClient,
                    pageId: cPid,
                    committedOnly: true,
                    maxUpdateId: committedUpdateId
                })) {
                    liveDirty = true;
                }
            } else if (payload.doc && Number.isFinite(payload.rev) && payload.rev > prevRev) {
                const pid = (typeof committedPageId === 'string' && committedPageId)
                    || payload.pageId
                    || (payload.scene === 'sidecar' && payload.sidecarPage > 0 ? `sidecar:${payload.sidecarPage}` : '');
                if (this._clearLiveByFilter({
                    pageId: pid,
                    scene: payload.scene || '',
                    sidecarPage: payload.sidecarPage || 0,
                    committedOnly: true
                })) {
                    liveDirty = true;
                }
            }
            if (hasDelta) {
                for (const pStr of Object.keys(sidecarDocs)) {
                    const p = Number(pStr);
                    if (Number.isInteger(p) && p > 0) {
                        if (this._clearLiveByFilter({ pageId: `sidecar:${p}`, scene: 'sidecar', sidecarPage: p, committedOnly: true })) {
                            liveDirty = true;
                        }
                    }
                }
            }
            if (Array.isArray(initLiveStrokes) && initLiveStrokes.length) {
                const now = Date.now();
                for (const st of initLiveStrokes) {
                    if (!st || !st.id || !Array.isArray(st.p) || !st.p.length) continue;
                    const client = String(st.client || '');
                    const key = `${client}:${st.id}`;
                    this.liveStrokes.set(key, {
                        key,
                        id: String(st.id),
                        client,
                        pageId: String(st.pageId || ''),
                        scene: st.scene === 'sidecar' ? 'sidecar' : 'board',
                        sidecarPage: Number(st.sidecarPage) || 0,
                        docSize: Array.isArray(st.docSize) ? st.docSize.slice(0, 2) : null,
                        k: st.k === 'eraser' ? 'eraser' : 'pen',
                        c: typeof st.c === 'string' && st.c ? st.c : '#111111',
                        w: Number(st.w) || 3,
                        p: st.p.map(pt => [pt[0], pt[1]]),
                        updateId: Number.isInteger(st.updateId) ? st.updateId : null,
                        committed: !!st.committed,
                        commitUpdateId: Number.isInteger(st.commitUpdateId) ? st.commitUpdateId : null,
                        updatedAt: now
                    });
                    liveDirty = true;
                }
            }
            if (Number.isFinite(payload.sidecarDocSeq)) {
                if (!fromWs || hasDelta) {
                    this.sidecarDocSeq = Math.max(this.sidecarDocSeq, payload.sidecarDocSeq);
                } else {
                    const wsCoversActive = payload.sidecarDocSeq === prevSidecarSeq + 1
                        && payload.scene === 'sidecar'
                        && Number.isInteger(payload.sidecarPage) && payload.sidecarPage > 0
                        && payload.sidecarDocPage === payload.sidecarPage
                        && !!payload.doc
                        && (!payload.pageId || payload.pageId === `sidecar:${payload.sidecarPage}`);
                    if (wsCoversActive) {
                        this.sidecarDocSeq = Math.max(this.sidecarDocSeq, payload.sidecarDocSeq);
                    }
                }
            }
            this.state = { ...this.state, ...rest };
            this.change(hasDelta ? { ...this.state, sidecarDocs } : this.state, this.pairing);
            if (liveDirty) this._emitLive({ all: true });
            if (fromWs && this.sidecarTrack && Number.isFinite(payload.sidecarDocSeq) && payload.sidecarDocSeq > this.sidecarDocSeq) {
                this.refresh();
            }
        }
        close() {
            ++this.generation; clearTimeout(this.timer); this.timer = null;
            this.closeWs();
            this._unbindLifecycle();
            if (this.id) api({ action: 'close', session: this.id }).catch(() => {});
            this.id = ''; this.state = {}; this.pairing = null; this.starting = null;
            this.sidecarDocSeq = 0;
            this.liveStrokes.clear();
            this.clientCommittedUpdates.clear();
            this.pollGeneration = null; this.refreshPending = false; this.failures = 0;
        }
        acceptPairing(info) {
            if (!info || (info.pairingRev ?? 0) < (this.pairing?.pairingRev ?? 0)) return;
            this.pairing = info;
            if (info.wsUrl) this.connectWs(info.wsUrl, this.generation);
        }
        extraContext() {
            if (typeof this.context !== 'function') return {};
            const ctx = this.context();
            const out = {};
            if (ctx?.activePurpose) out.activePurpose = ctx.activePurpose;
            if (ctx?.activeTarget) out.activeTarget = ctx.activeTarget;
            return out;
        }
        async start(replace = false) {
            if (replace) this.close();
            this._bindLifecycle();
            if (this.id) { this.change(this.state, this.pairing); this.refresh(); return; }
            if (this.starting) return this.starting;
            const generation = this.generation;
            this.starting = (async () => {
                try {
                    const data = await api({ action: 'start', engine: this.engine(), purpose: this.purpose,
                        ...this.extraContext() });
                    if (generation !== this.generation) { api({ action: 'close', session: data.session }).catch(() => {}); return; }
                    this.id = data.session; this.acceptPairing(data);
                    this.change(this.state, this.pairing);
                    this.poll(generation);
                } catch (error) { if (generation === this.generation) this.error(error.message); }
                finally { if (generation === this.generation) this.starting = null; }
            })();
            return this.starting;
        }
        schedule(generation = this.generation) {
            clearTimeout(this.timer); this.timer = null;
            if (generation !== this.generation || !this.id || this.pollGeneration === generation) return;
            const pairingPending = !this.pairing || this.pairing.status !== 'ready';
            const wsHealthy = this.ws && this.ws.readyState === WebSocket.OPEN && !pairingPending;
            const baseDelay = wsHealthy ? 2500 : 700;
            const delay = (!pairingPending && (document.hidden || !this.active())) ? 30000 : Math.min(30000, baseDelay * 2 ** Math.min(this.failures, 6));
            this.timer = setTimeout(() => this.poll(generation), delay);
        }
        refresh() {
            if (this.pollGeneration === this.generation) { this.refreshPending = true; return; }
            this.poll(this.generation, true);
        }
        async poll(generation, force = false) {
            if (generation !== this.generation || !this.id) return;
            if (this.pollGeneration === generation) return;
            if (!force && !this.refreshPending && typeof state !== 'undefined' && (state.isZooming || window.isHandDragBusy?.())) {
                clearTimeout(this.timer);
                this.timer = setTimeout(() => this.poll(generation, false), 160);
                return;
            }
            clearTimeout(this.timer); this.timer = null; this.pollGeneration = generation;
            try {
                const payload = { action: 'state', session: this.id, engine: this.engine(), rev: this.state.rev,
                    pairingRev: this.pairing?.pairingRev, ...this.extraContext() };
                if (this.sidecarTrack) payload.sidecarDocSeq = this.sidecarDocSeq;
                const data = await api(payload);
                if (generation !== this.generation) return;
                this.failures = 0;
                if (Number.isFinite(data.seq) && data.seq < (this.state.seq ?? -1)) {
                    if (this.sidecarTrack && Number.isFinite(data.sidecarDocSeq) && data.sidecarDocSeq > this.sidecarDocSeq) {
                        this.refreshPending = true;
                    }
                    return;
                }
                if (data.pairing) this.acceptPairing(data.pairing);
                else if (!this.ws && !this.wsRetryTimer) this.connectWs(this.pairing?.wsUrl, generation);
                this.applyState(data, false);
            } catch (error) {
                if (generation === this.generation) {
                    const msg = String(error?.message || '');
                    if (msg.includes('手机连接已结束')) {
                        this.closeWs();
                        clearTimeout(this.timer); this.timer = null;
                        this.id = '';
                        this.state = { ...this.state, online: false, onlineCount: 0, devices: [] };
                        this.pairing = null;
                        this.change(this.state, this.pairing);
                        this.error(msg);
                        return;
                    }
                    this.failures++;
                    this.error(msg);
                }
            } finally {
                if (generation === this.generation) {
                    this.pollGeneration = null;
                    if (this.refreshPending) { this.refreshPending = false; this.refresh(); }
                    else this.schedule(generation);
                }
            }
        }
        isWsOpen() {
            return !!(this.ws && this.ws.readyState === WebSocket.OPEN);
        }
        sendWsJson(payload) {
            if (!this.isWsOpen()) return false;
            try {
                // 允许小体积光标/控制 JSON 在单帧二进制图像排队（≤512KB）期间继续走本地 WS，避免误溢出到 HTTP POST
                if (this.ws.bufferedAmount > 786432) return false;
                this.ws.send(JSON.stringify(payload));
                return true;
            } catch (_) {
                return false;
            }
        }
        sendWsBinary(buffer) {
            if (!this.isWsOpen()) return false;
            try {
                if (this.ws.bufferedAmount > 524288) return false;
                this.ws.send(buffer);
                return true;
            } catch (_) {
                return false;
            }
        }
        async action(action, extra = {}) {
            if (!this.id) return this.error('请先扫码连接手机');
            const generation = this.generation;
            try {
                const lightweight = (action === 'pc_cursor' || action === 'identify_device');
                const body = { action, session: this.id, engine: extra.engine ?? this.engine(), ...extra };
                if (!lightweight) {
                    if (this.state.rev !== undefined && body.rev === undefined) body.rev = this.state.rev;
                    if (this.pairing?.pairingRev !== undefined && body.pairingRev === undefined) body.pairingRev = this.pairing.pairingRev;
                    if (this.sidecarTrack) body.sidecarDocSeq = this.sidecarDocSeq;
                }
                const data = await api(body);
                if (generation !== this.generation || lightweight) return data;
                if (Number.isFinite(data.seq) && data.seq < (this.state.seq ?? -1)) {
                    if (this.sidecarTrack && Number.isFinite(data.sidecarDocSeq) && data.sidecarDocSeq > this.sidecarDocSeq) {
                        this.refresh();
                    }
                    return data;
                }
                this.acceptPairing(data.pairing);
                this.applyState(data, false);
                return data;
            } catch (error) { if (generation === this.generation && action !== 'pc_cursor') this.error(error.message); }
        }
    }

    // 统一手写会话中枢：公式编辑框、独立手写白板、无界草稿本共享同一个扫码连接与画板。
    const consumers = new Map();
    let sharedSession = null;
    let lastActiveConsumerId = 'whiteboard';

    function pickActiveConsumer() {
        for (const id of ['formula', 'sidecar', 'whiteboard']) {
            const c = consumers.get(id);
            if (c?.active?.()) return c;
        }
        return consumers.get(lastActiveConsumerId) || consumers.values().next().value || null;
    }

    function resolveEventTarget(explicitTarget, scene) {
        if (explicitTarget && consumers.has(explicitTarget)) return explicitTarget;
        if (scene === 'sidecar' && consumers.has('sidecar')) return 'sidecar';
        return pickActiveConsumer()?.id || lastActiveConsumerId;
    }

    function ensureSharedSession() {
        if (sharedSession) return sharedSession;
        sharedSession = new Session({
            purpose: 'unified',
            sidecarTrack: true,
            engine: () => pickActiveConsumer()?.engine?.() || '',
            active: () => {
                for (const c of consumers.values()) if (c.active?.()) return true;
                return false;
            },
            context: () => {
                const c = pickActiveConsumer();
                return c ? { activePurpose: c.purpose, activeTarget: c.id } : {};
            },
            change: (state, pairing) => {
                const recognizingOwner = state?.recognizing
                    ? resolveEventTarget(state.recognizingTarget, state.scene)
                    : '';
                const errorOwner = state?.error
                    ? resolveEventTarget(state.errorTarget, state.scene)
                    : '';
                const resultOwner = state?.result?.latex
                    ? resolveEventTarget(state.result.target, state.scene)
                    : '';
                for (const c of consumers.values()) {
                    try {
                        const scoped = {
                            ...state,
                            isMyRecognizing: recognizingOwner === c.id,
                            myError: errorOwner === c.id ? state.error : '',
                            myResult: resultOwner === c.id ? state.result : null
                        };
                        c.change?.(scoped, pairing);
                    } catch (err) { console.error(err); }
                }
            },
            live: info => {
                for (const c of consumers.values()) {
                    try { c.live?.(info); } catch (err) { console.error(err); }
                }
            },
            error: message => {
                const activeConsumers = [...consumers.values()].filter(c => c.active?.());
                const targets = activeConsumers.length ? activeConsumers : [pickActiveConsumer()].filter(Boolean);
                for (const c of targets) {
                    try { c.error?.(message); } catch (err) { console.error(err); }
                }
            }
        });
        return sharedSession;
    }

    function connect({ id, purpose = 'formula', engine = () => '', active = () => false, change, live = null, error }) {
        const entry = { id, purpose, engine, active, change, live, error };
        consumers.set(id, entry);
        const s = () => ensureSharedSession();
        return {
            get id() { return s().id; },
            get state() { return s().state; },
            get pairing() { return s().pairing; },
            getLiveStrokes(filter) { return s().getLiveStrokes(filter); },
            clearLocalLiveStrokes(filter) { return s().clearLocalLiveStrokes(filter); },
            isWsOpen() { return s().isWsOpen(); },
            sendWsJson(payload) { return s().sendWsJson(payload); },
            sendWsBinary(buffer) { return s().sendWsBinary(buffer); },
            async start(replace = false) {
                lastActiveConsumerId = id;
                const inst = s();
                if (!replace && inst.id) {
                    entry.change?.(inst.state, inst.pairing);
                    inst.refresh();
                    return;
                }
                return inst.start(replace);
            },
            schedule() { s().schedule(); },
            refresh() { lastActiveConsumerId = id; s().refresh(); },
            action(act, extra = {}) {
                lastActiveConsumerId = id;
                const inst = s();
                if (act === 'recognize') {
                    return inst.action('recognize', { purpose, target: id, engine: engine(), ...extra });
                }
                return inst.action(act, { engine: engine(), ...extra });
            }
        };
    }
    const pairingRenderCache = new WeakMap();
    function renderPairing(session, info, { qr, link, hint, placeholder }) {
        info ||= { status: 'starting', urls: [], qr: '', message: '正在生成配对码…' };
        const qrSrc = info.qr || '';
        const url = info.urls?.[0] || '';
        const status = info.status || 'ready';
        const message = info.message || '手机与电脑连接同一 Wi-Fi 后扫码';
        const prev = qr ? pairingRenderCache.get(qr) : null;
        if (prev && prev.qrSrc === qrSrc && prev.url === url && prev.status === status && prev.message === message) {
            return;
        }
        if (qr) pairingRenderCache.set(qr, { qrSrc, url, status, message });
        if (qr && qr.hidden !== !qrSrc) qr.hidden = !qrSrc;
        if (qr && qrSrc && qr.getAttribute('src') !== qrSrc) qr.src = qrSrc;
        if (link) {
            if (url) {
                if (link.getAttribute('href') !== url) link.href = url;
            } else if (link.hasAttribute('href')) {
                link.removeAttribute('href');
            }
            const disabledStr = String(!url);
            if (link.getAttribute('aria-disabled') !== disabledStr) link.setAttribute('aria-disabled', disabledStr);
        }
        if (hint) {
            if (hint.textContent !== message) hint.textContent = message;
            if (hint.dataset.status !== status) hint.dataset.status = status;
        }
        if (placeholder) {
            const phHidden = !!qrSrc;
            if (placeholder.hidden !== phHidden) placeholder.hidden = phHidden;
            const label = placeholder.querySelector('span');
            if (label) {
                const nextText = status === 'error' ? '连接未就绪' : '生成配对码…';
                if (label.textContent !== nextText) label.textContent = nextText;
            }
        }
    }
    // 严格限制每张手写预览/草稿笔迹画布的 GPU 纹理体积，并限制全局离线静态缓存层数量（LRU），
    // 防止高倍率缩放或长时连续手写耗尽显存并触发浏览器 GPU 进程重启（黑屏闪动 + 画布清空）。
    const INK_MAX_SIDE = 3072;
    const INK_MAX_BYTES = 16 * 1024 * 1024;
    const INK_SPREAD_MAX_BYTES = 20 * 1024 * 1024;
    const MAX_STATIC_CACHE_LAYERS = 2;
    const drawStaticCache = new WeakMap();
    const mappedStaticCache = new WeakMap();
    const mappedLiveOnlyState = new WeakMap();
    const staticCacheLru = new Set();
    let staticCacheGeneration = 1;

    function computeBoundedCanvasSize(cssW, cssH, dpr, maxSide = INK_MAX_SIDE, maxBytes = INK_MAX_BYTES) {
        if (!(cssW > 0 && cssH > 0) || !Number.isFinite(cssW * cssH)) return null;
        const safeDpr = Math.max(1, Number(dpr) || 1);
        const idealW = cssW * safeDpr;
        const idealH = cssH * safeDpr;
        let ratio = 1;
        const maxDim = Math.max(idealW, idealH);
        if (maxDim > maxSide) ratio = Math.min(ratio, maxSide / maxDim);
        const idealBytes = idealW * idealH * 4;
        if (idealBytes > maxBytes) ratio = Math.min(ratio, Math.sqrt(maxBytes / idealBytes));
        const w = Math.max(1, Math.round(idealW * ratio));
        const h = Math.max(1, Math.round(idealH * ratio));
        return { w, h, scaleX: w / cssW, scaleY: h / cssH };
    }

    function clearStaticCacheEntry(cache) {
        if (!cache) return;
        staticCacheLru.delete(cache);
        if (cache.layer) {
            if (cache.layer.width !== 0) cache.layer.width = 0;
            if (cache.layer.height !== 0) cache.layer.height = 0;
        }
        cache.geomKey = '';
        cache.count = 0;
        cache.hash = 0;
        cache.canvasSynced = false;
        cache.prevDynamicRect = null;
        cache.gen = 0;
    }

    function touchStaticCache(cache) {
        staticCacheLru.delete(cache);
        staticCacheLru.add(cache);
        while (staticCacheLru.size > MAX_STATIC_CACHE_LAYERS) {
            const oldest = staticCacheLru.values().next().value;
            if (oldest === cache) break;
            clearStaticCacheEntry(oldest);
        }
    }

    function releaseCanvasCache(canvas) {
        if (!canvas) return;
        clearStaticCacheEntry(mappedStaticCache.get(canvas));
        clearStaticCacheEntry(drawStaticCache.get(canvas));
        mappedLiveOnlyState.delete(canvas);
    }

    function invalidateAllCaches() {
        staticCacheGeneration++;
        for (const cache of [...staticCacheLru]) {
            clearStaticCacheEntry(cache);
        }
        staticCacheLru.clear();
    }

    function computeStrokesPxRect(list, originPx, worldToPxX, worldToPxY, targetW, targetH) {
        if (!Array.isArray(list) || !list.length) return null;
        let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
        for (let i = 0; i < list.length; i++) {
            const st = list[i];
            const b = getStrokeBBox(st);
            if (!b) continue;
            const lw = Math.max(0.35, (Number(st.w) || 3) * worldToPxX);
            const padX = Math.max(8, Math.ceil(lw * 0.75 + 6));
            const padY = Math.max(8, Math.ceil(Math.max(0.35, (Number(st.w) || 3) * worldToPxY) * 0.75 + 6));
            const x0 = originPx + b.left * worldToPxX - padX;
            const y0 = b.top * worldToPxY - padY;
            const x1 = originPx + b.right * worldToPxX + padX;
            const y1 = b.bottom * worldToPxY + padY;
            if (x0 < left) left = x0;
            if (y0 < top) top = y0;
            if (x1 > right) right = x1;
            if (y1 > bottom) bottom = y1;
        }
        if (!Number.isFinite(left)) return null;
        const cx0 = Math.max(0, Math.floor(left));
        const cy0 = Math.max(0, Math.floor(top));
        const cx1 = Math.min(targetW, Math.ceil(right));
        const cy1 = Math.min(targetH, Math.ceil(bottom));
        if (cx1 <= cx0 || cy1 <= cy0) return null;
        return { x: cx0, y: cy0, w: cx1 - cx0, h: cy1 - cy0 };
    }

    function unionPxRects(a, b) {
        if (!a) return b;
        if (!b) return a;
        const x0 = Math.min(a.x, b.x);
        const y0 = Math.min(a.y, b.y);
        const x1 = Math.max(a.x + a.w, b.x + b.w);
        const y1 = Math.max(a.y + a.h, b.y + b.h);
        return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    }

    function getStrokeBBox(st) {
        const pts = st?.p;
        if (!Array.isArray(pts) || !pts.length) return null;
        const len = pts.length;
        const w = Number(st.w) || 3;
        const p0 = pts[0], pLast = pts[len - 1];
        const cached = st._bbox;
        if (cached && cached.len === len && cached.w === w
            && cached.x0 === p0[0] && cached.y0 === p0[1]
            && cached.x1 === pLast[0] && cached.y1 === pLast[1]) {
            return cached;
        }
        const radius = Math.max(0.5, w / 2);
        let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
        for (let i = 0; i < len; i++) {
            const x = pts[i][0], y = pts[i][1];
            if (x - radius < left) left = x - radius;
            if (y - radius < top) top = y - radius;
            if (x + radius > right) right = x + radius;
            if (y + radius > bottom) bottom = y + radius;
        }
        const box = { left, top, right, bottom, len, w, x0: p0[0], y0: p0[1], x1: pLast[0], y1: pLast[1] };
        st._bbox = box;
        return box;
    }

    function hashStrokeStep(h, st) {
        const b = getStrokeBBox(st);
        let v = h >>> 0;
        const mix = (n) => {
            v ^= (n | 0);
            v = Math.imul(v, 16777619) >>> 0;
        };
        if (!b) {
            mix(0);
            return v;
        }
        mix(b.len);
        mix(Math.round(b.w * 100));
        mix(Math.round(b.x0 * 10));
        mix(Math.round(b.y0 * 10));
        mix(Math.round(b.x1 * 10));
        mix(Math.round(b.y1 * 10));
        mix(st.k === 'eraser' ? 1 : 2);
        const c = st.c || '';
        for (let i = 0; i < c.length; i++) mix(c.charCodeAt(i));
        return v;
    }

    // 统一 Canvas 2D 笔迹绘制原语（白板、公式框本地画板、裁剪导出与草稿本透明叠加共用）
    function drawStroke(ctx, st, options = null) {
        const pts = st?.p;
        if (!Array.isArray(pts) || !pts.length) return;
        const sx = options?.sx ?? 1;
        const sy = options?.sy ?? 1;
        const isEraser = st.k === 'eraser';
        const eraserMode = options?.eraserMode || 'fill';
        const highlightSet = options?.highlightSet || null;
        const idx = options?.index ?? -1;
        const isHighlighted = highlightSet ? highlightSet.has(idx) : false;
        const baseWidth = Number(st.w) || 3;
        const lw = sx === 1 ? baseWidth : Math.max(0.35, baseWidth * sx);
        const color = isEraser
            ? (eraserMode === 'destination-out' ? '#000000' : (options?.eraserColor || '#ffffff'))
            : (st.c || options?.defaultColor || '#172033');

        const needsStateRestore = eraserMode === 'destination-out' || !!highlightSet;
        if (needsStateRestore) ctx.save();
        if (isEraser && eraserMode === 'destination-out') {
            ctx.globalCompositeOperation = 'destination-out';
        } else if (highlightSet && !isHighlighted && !isEraser) {
            ctx.globalAlpha = 0.28;
        }
        ctx.lineCap = ctx.lineJoin = 'round';

        const trace = () => {
            const xs = [pts[0][0] * sx];
            const ys = [pts[0][1] * sy];
            let lastX = xs[0], lastY = ys[0];
            for (let i = 1; i < pts.length; i++) {
                const px = pts[i][0] * sx, py = pts[i][1] * sy;
                const ddx = px - lastX, ddy = py - lastY;
                if (ddx * ddx + ddy * ddy < 0.0025) continue;
                xs.push(px);
                ys.push(py);
                lastX = px;
                lastY = py;
            }
            const len = xs.length;
            if (len < 2) return;
            ctx.beginPath();
            ctx.moveTo(xs[0], ys[0]);
            if (len === 2) {
                ctx.lineTo(xs[1], ys[1]);
            } else {
                ctx.lineTo((xs[0] + xs[1]) * 0.5, (ys[0] + ys[1]) * 0.5);
                for (let i = 1; i < len - 1; i++) {
                    const cx = xs[i], cy = ys[i];
                    const nx = xs[i + 1], ny = ys[i + 1];
                    ctx.quadraticCurveTo(cx, cy, (cx + nx) * 0.5, (cy + ny) * 0.5);
                }
                ctx.lineTo(xs[len - 1], ys[len - 1]);
            }
            ctx.stroke();
        };

        if (highlightSet && isHighlighted && !isEraser) {
            ctx.strokeStyle = 'rgba(79, 70, 229, 0.28)';
            ctx.lineWidth = lw + 4;
            trace();
        }
        ctx.strokeStyle = ctx.fillStyle = color;
        ctx.lineWidth = lw;
        trace();

        const dimmed = Boolean(highlightSet && !isHighlighted && !isEraser);
        const radius = lw / 2;
        if (!dimmed || pts.length === 1) {
            ctx.beginPath();
            ctx.arc(pts[0][0] * sx, pts[0][1] * sy, radius, 0, Math.PI * 2);
            ctx.fill();
            if (pts.length > 1) {
                const last = pts[pts.length - 1];
                ctx.beginPath();
                ctx.arc(last[0] * sx, last[1] * sy, radius, 0, Math.PI * 2);
                ctx.fill();
            }
        }
        if (needsStateRestore) ctx.restore();
    }

    function drawSingleBoardStroke(ctx, st) {
        drawStroke(ctx, st, { eraserMode: 'fill', eraserColor: '#ffffff' });
    }

    const liveFitFrameCache = new WeakMap();
    const strokeArrayHashCache = new WeakMap();
    const boardViewportMap = new WeakMap();

    function clientToBoardPoint(canvas, clientX, clientY) {
        if (!canvas || !canvas.isConnected) return null;
        const r = canvas.getBoundingClientRect();
        if (!r.width || !r.height) return null;
        if (clientX < r.left || clientX > r.right || clientY < r.top || clientY > r.bottom) return null;
        const vp = boardViewportMap.get(canvas);
        if (!vp || !(vp.scale > 0)) {
            return {
                x: Math.round(((clientX - r.left) / r.width) * 900 * 10) / 10,
                y: Math.round(((clientY - r.top) / r.height) * 400 * 10) / 10
            };
        }
        const lx = clientX - r.left;
        const ly = clientY - r.top;
        return {
            x: Math.round((((lx - vp.tx) / vp.scale) + vp.frameX) * 10) / 10,
            y: Math.round((((ly - vp.ty) / vp.scale) + vp.frameY) * 10) / 10
        };
    }

    function computeStrokeArrayHashes(strokes, completedCount) {
        if (completedCount <= 0) return { prevHash: 2166136261, fullHash: 2166136261 };
        const firstStroke = strokes[0];
        const lastStroke = strokes[completedCount - 1];
        const lastPts = lastStroke?.p;
        const lastPtsLen = lastPts?.length || 0;
        const lastPt = lastPtsLen > 0 ? lastPts[lastPtsLen - 1] : null;
        const lastPtX = lastPt ? lastPt[0] : 0;
        const lastPtY = lastPt ? lastPt[1] : 0;
        const cached = strokeArrayHashCache.get(strokes);
        if (cached && cached.count === completedCount && cached.firstStroke === firstStroke
            && cached.lastStroke === lastStroke && cached.lastPtsLen === lastPtsLen
            && cached.lastPtX === lastPtX && cached.lastPtY === lastPtY) {
            return cached;
        }
        let prevHash = 2166136261;
        if (cached && cached.count === completedCount - 1 && cached.firstStroke === firstStroke
            && strokes[completedCount - 2] === cached.lastStroke) {
            prevHash = cached.fullHash;
        } else {
            for (let i = 0; i < completedCount - 1; i++) prevHash = hashStrokeStep(prevHash, strokes[i]);
        }
        const fullHash = hashStrokeStep(prevHash, lastStroke);
        const entry = { count: completedCount, prevHash, fullHash, firstStroke, lastStroke, lastPtsLen, lastPtX, lastPtY };
        strokeArrayHashCache.set(strokes, entry);
        return entry;
    }

    function draw(canvas, board, whole = false, fitPadding = null, liveStrokes = null) {
        if (!canvas) return;
        const liveList = Array.isArray(liveStrokes) && liveStrokes.length ? liveStrokes : null;
        if (!board && liveList) {
            const sz = liveList[0]?.docSize;
            board = { w: sz?.[0] || 900, h: sz?.[1] || 400, infinite: true, strokes: [] };
        }
        board ||= { w: 900, h: 400, strokes: [] };
        const boardW = Math.max(1, Number(board.w) || 900);
        const boardH = Math.max(1, Number(board.h) || 400);
        let frame = { x: 0, y: 0, w: boardW, h: boardH };
        const tightFit = !whole && Number.isFinite(fitPadding);
        let padding = 0;
        const strokes = board.strokes || [];
        if (!whole || board.infinite) {
            let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
            const scanList = list => {
                for (let i = 0; i < list.length; i++) {
                    const st = list[i];
                    if (st.k === 'eraser') continue;
                    const b = getStrokeBBox(st);
                    if (!b) continue;
                    if (b.left < left) left = b.left;
                    if (b.top < top) top = b.top;
                    if (b.right > right) right = b.right;
                    if (b.bottom > bottom) bottom = b.bottom;
                }
            };
            scanList(strokes);
            if (liveList) scanList(liveList);
            if (Number.isFinite(left)) {
                const cachedFit = (liveList && !whole && !tightFit) ? liveFitFrameCache.get(canvas) : null;
                if (cachedFit && cachedFit.strokesRef === strokes && cachedFit.strokesLen === strokes.length
                    && left >= cachedFit.frame.x && top >= cachedFit.frame.y
                    && right <= cachedFit.frame.x + cachedFit.frame.w
                    && bottom <= cachedFit.frame.y + cachedFit.frame.h) {
                    // Reuse padded auto-fit frame during active live strokes so offscreen static cache stays 100% hot.
                    frame = cachedFit.frame;
                } else {
                    const baseSpan = Math.max(right - left, bottom - top);
                    const margin = tightFit ? 0 : Math.max(liveList ? 64 : 24, baseSpan * (liveList ? 0.28 : 0.12));
                    const w = tightFit ? Math.max(60, right - left) : Math.max(120, right - left + margin * 2);
                    const h = tightFit ? Math.max(40, bottom - top) : Math.max(80, bottom - top + margin * 2);
                    frame = { x: (left + right - w) / 2, y: (top + bottom - h) / 2, w, h };
                    if (liveList && !whole && !tightFit) {
                        liveFitFrameCache.set(canvas, { frame, strokesRef: strokes, strokesLen: strokes.length });
                    } else if (!liveList) {
                        liveFitFrameCache.delete(canvas);
                    }
                }
                if (tightFit) padding = Math.max(0, fitPadding);
                if (whole && board.infinite) {
                    const x = Math.min(0, frame.x), y = Math.min(0, frame.y);
                    frame = { x, y, w: Math.max(boardW, frame.x + frame.w) - x,
                        h: Math.max(boardH, frame.y + frame.h) - y };
                }
            }
        }
        const r = canvas.getBoundingClientRect(); if (!r.width || !r.height) return;
        // Tight-fit padding is measured in CSS pixels so it stays small at every zoom level.
        padding = Math.min(padding, Math.min(r.width, r.height) / 4);
        const dpr = devicePixelRatio || 1;
        const sized = computeBoundedCanvasSize(r.width, r.height, dpr, INK_MAX_SIDE, INK_MAX_BYTES);
        if (!sized) return;
        const rawScale = Math.min((r.width - padding * 2) / Math.max(1, frame.w), (r.height - padding * 2) / Math.max(1, frame.h));
        const scale = Math.max(0.01, Math.min(4, Number.isFinite(rawScale) ? rawScale : 1));
        const targetW = sized.w, targetH = sized.h;
        const scaleX = sized.scaleX, scaleY = sized.scaleY;
        if (canvas.width !== targetW) canvas.width = targetW;
        if (canvas.height !== targetH) canvas.height = targetH;
        const ctx = canvas.getContext('2d');
        if (!ctx || ctx.isContextLost?.()) {
            clearStaticCacheEntry(drawStaticCache.get(canvas));
            return;
        }
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        const tx = (r.width - frame.w * scale) / 2;
        const ty = (r.height - frame.h * scale) / 2;
        boardViewportMap.set(canvas, { tx, ty, scale, frameX: frame.x, frameY: frame.y, cssW: r.width, cssH: r.height });
        const bgOuter = whole && !board.infinite ? '#f1f5f9' : 'white';

        const applyBoardTransform = (targetCtx) => {
            targetCtx.scale(scaleX, scaleY);
            targetCtx.translate(tx, ty);
            targetCtx.scale(scale, scale);
            targetCtx.translate(-frame.x, -frame.y);
            if (!board.infinite) {
                targetCtx.beginPath();
                targetCtx.rect(0, 0, boardW, boardH);
                targetCtx.clip();
            }
        };

        const paintBaseBackground = (targetCtx) => {
            targetCtx.save();
            targetCtx.scale(scaleX, scaleY);
            targetCtx.fillStyle = bgOuter;
            targetCtx.fillRect(0, 0, r.width, r.height);
            targetCtx.translate(tx, ty);
            targetCtx.scale(scale, scale);
            targetCtx.translate(-frame.x, -frame.y);
            targetCtx.fillStyle = 'white';
            targetCtx.fillRect(0, 0, boardW, boardH);
            targetCtx.restore();
        };

        const useStaticCache = liveList ? (strokes.length > 0) : (strokes.length > 1);
        if (useStaticCache) {
            const completedCount = liveList ? strokes.length : (strokes.length - 1);
            const geomKey = `${targetW}x${targetH}|${scaleX.toFixed(4)}x${scaleY.toFixed(4)}|${bgOuter}|${board.infinite ? 1 : 0}|${boardW}x${boardH}|${tx.toFixed(2)},${ty.toFixed(2)},${frame.x.toFixed(2)},${frame.y.toFixed(2)},${scale.toFixed(5)}`;
            const { prevHash, fullHash } = computeStrokeArrayHashes(strokes, completedCount);

            let cache = drawStaticCache.get(canvas);
            if (!cache) {
                cache = { layer: document.createElement('canvas'), geomKey: '', count: 0, hash: 0, gen: 0 };
                drawStaticCache.set(canvas, cache);
            }
            const layer = cache.layer;
            const layerRealloc = layer.width !== targetW || layer.height !== targetH || cache.gen !== staticCacheGeneration;
            if (layer.width !== targetW) layer.width = targetW;
            if (layer.height !== targetH) layer.height = targetH;
            const lctx = layer.getContext('2d');
            if (!lctx || lctx.isContextLost?.()) {
                clearStaticCacheEntry(cache);
                return;
            }
            touchStaticCache(cache);

            if (!layerRealloc && cache.geomKey === geomKey && cache.count === completedCount && cache.hash === fullHash) {
                // Static completed strokes unchanged
            } else if (!layerRealloc && cache.geomKey === geomKey && cache.count === completedCount - 1 && cache.hash === prevHash) {
                lctx.save();
                lctx.setTransform(1, 0, 0, 1, 0, 0);
                applyBoardTransform(lctx);
                drawSingleBoardStroke(lctx, strokes[completedCount - 1]);
                lctx.restore();
                cache.count = completedCount;
                cache.hash = fullHash;
            } else {
                lctx.setTransform(1, 0, 0, 1, 0, 0);
                lctx.clearRect(0, 0, targetW, targetH);
                paintBaseBackground(lctx);
                lctx.save();
                applyBoardTransform(lctx);
                for (let i = 0; i < completedCount; i++) drawSingleBoardStroke(lctx, strokes[i]);
                lctx.restore();
                cache.geomKey = geomKey;
                cache.count = completedCount;
                cache.hash = fullHash;
                cache.gen = staticCacheGeneration;
            }

            ctx.clearRect(0, 0, targetW, targetH);
            ctx.drawImage(layer, 0, 0);
            ctx.save();
            applyBoardTransform(ctx);
            if (liveList) {
                for (let i = 0; i < liveList.length; i++) drawSingleBoardStroke(ctx, liveList[i]);
            } else {
                drawSingleBoardStroke(ctx, strokes[completedCount]);
            }
            ctx.restore();
            return;
        }

        if (drawStaticCache.has(canvas)) clearStaticCacheEntry(drawStaticCache.get(canvas));
        ctx.clearRect(0, 0, targetW, targetH);
        paintBaseBackground(ctx);
        if (strokes.length === 1 || liveList) {
            ctx.save();
            applyBoardTransform(ctx);
            for (let i = 0; i < strokes.length; i++) drawSingleBoardStroke(ctx, strokes[i]);
            if (liveList) {
                for (let i = 0; i < liveList.length; i++) drawSingleBoardStroke(ctx, liveList[i]);
            }
            ctx.restore();
        }
    }
    function getContentBounds(board) {
        let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
        let hasContent = false;
        for (const st of board?.strokes || []) {
            if (st.k === 'eraser') continue;
            const b = getStrokeBBox(st);
            if (!b) continue;
            if (b.left < left) left = b.left;
            if (b.top < top) top = b.top;
            if (b.right > right) right = b.right;
            if (b.bottom > bottom) bottom = b.bottom;
            hasContent = true;
        }
        if (!hasContent || !Number.isFinite(left)) return null;
        return { left, top, right, bottom, width: right - left, height: bottom - top };
    }
    function renderCroppedCanvas(board, options = {}) {
        board ||= { w: 900, h: 400, strokes: [] };
        const bounds = getContentBounds(board);
        if (!bounds) return null;

        const contentW = bounds.width;
        const contentH = bounds.height;
        const padding = Number.isFinite(options.padding)
            ? Math.max(0, options.padding)
            : Math.max(16, Math.min(36, Math.max(contentW, contentH) * 0.04));

        const cropX = bounds.left - padding;
        const cropY = bounds.top - padding;
        const cropW = contentW + padding * 2;
        const cropH = contentH + padding * 2;

        const maxDim = Math.max(cropW, cropH);
        const minTargetDim = options.minTargetDim ?? 600;
        const maxTargetDim = options.maxTargetDim ?? 2400;
        let scale = options.scale ?? 2.0;

        if (maxDim * scale < minTargetDim) {
            scale = minTargetDim / maxDim;
        } else if (maxDim * scale > maxTargetDim) {
            scale = maxTargetDim / maxDim;
        }
        scale = Math.max(1.0, Math.min(6.0, scale));

        const outW = Math.max(1, Math.round(cropW * scale));
        const outH = Math.max(1, Math.round(cropH * scale));

        const canvas = document.createElement('canvas');
        canvas.width = outW;
        canvas.height = outH;
        const ctx = canvas.getContext('2d');
        if (!ctx) return null;

        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, outW, outH);

        ctx.save();
        ctx.scale(scale, scale);
        ctx.translate(-cropX, -cropY);

        for (const st of board.strokes || []) {
            drawStroke(ctx, st, { eraserMode: 'fill', eraserColor: '#ffffff', capBothEnds: true });
        }
        ctx.restore();
        return canvas;
    }
    async function copyBoardImage(board, options = {}) {
        const canvas = renderCroppedCanvas(board, options);
        if (!canvas) return { ok: false, empty: true, error: '画板暂无手写笔迹可复制' };
        const width = canvas.width;
        const height = canvas.height;
        try {
            const blob = await new Promise((resolve, reject) => {
                canvas.toBlob(b => (b ? resolve(b) : reject(new Error('生成图片数据失败'))), 'image/png');
            });

            if (!navigator.clipboard?.write || !window.ClipboardItem) {
                throw new Error('当前环境不支持直接写入图片到剪贴板');
            }

            await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
            return { ok: true, width, height };
        } finally {
            canvas.width = 0;
            canvas.height = 0;
        }
    }
    function drawSingleMappedStroke(ctx, st, sx, sy, highlightSet, idx) {
        drawStroke(ctx, st, { sx, sy, eraserMode: 'destination-out', highlightSet, index: idx });
    }

    function drawMapped(canvas, board, options = null) {
        if (!canvas) return;
        const strokes = board?.strokes || [];
        const liveList = Array.isArray(options?.liveStrokes) && options.liveStrokes.length ? options.liveStrokes : null;
        if (!strokes.length && !liveList) {
            releaseCanvasCache(canvas);
            if (canvas.width !== 0) canvas.width = 0;
            if (canvas.height !== 0) canvas.height = 0;
            return;
        }

        let cssW, cssH, targetW, targetH, scaleX, scaleY;
        if (options?.preserveSize && canvas.width > 0 && canvas.height > 0) {
            // 缩放手势进行中收到实时笔迹：复用现有位图尺寸与 GPU 纹理，零布局读取、零纹理重建。
            targetW = canvas.width;
            targetH = canvas.height;
            cssW = targetW;
            cssH = targetH;
            scaleX = 1;
            scaleY = 1;
        } else {
            const r = canvas.getBoundingClientRect();
            if (!r.width || !r.height) return;
            cssW = r.width;
            cssH = r.height;
            const dpr = devicePixelRatio || 1;
            const maxBytes = options?.withPdf ? INK_SPREAD_MAX_BYTES : INK_MAX_BYTES;
            const sized = computeBoundedCanvasSize(cssW, cssH, dpr, INK_MAX_SIDE, maxBytes);
            if (!sized) return;
            targetW = sized.w;
            targetH = sized.h;
            scaleX = sized.scaleX;
            scaleY = sized.scaleY;
        }

        const resized = canvas.width !== targetW || canvas.height !== targetH;
        if (canvas.width !== targetW) canvas.width = targetW;
        if (canvas.height !== targetH) canvas.height = targetH;
        const ctx = canvas.getContext('2d');
        if (!ctx || ctx.isContextLost?.()) {
            releaseCanvasCache(canvas);
            return;
        }
        ctx.setTransform(1, 0, 0, 1, 0, 0);

        const bw = board?.w || liveList?.[0]?.docSize?.[0] || 1000;
        const bh = board?.h || liveList?.[0]?.docSize?.[1] || 1414;
        const origin = options?.withPdf ? cssW / 2 : 0;
        const sx = (cssW - origin) / bw, sy = cssH / bh;
        const originPx = origin * scaleX;
        const worldToPxX = sx * scaleX;
        const worldToPxY = sy * scaleY;
        const mapInk = context => context.setTransform(scaleX, 0, 0, scaleY, originPx, 0);
        const highlightSet = options?.highlightIndices instanceof Set ? options.highlightIndices : null;

        const useStaticCache = !highlightSet && !options?.highlightBounds && (liveList ? strokes.length > 0 : strokes.length > 1);
        if (useStaticCache) {
            mappedLiveOnlyState.delete(canvas);
            const completedCount = liveList ? strokes.length : (strokes.length - 1);
            const geomKey = `${targetW}x${targetH}|${options?.withPdf ? 1 : 0}|${bw}x${bh}`;
            const { prevHash, fullHash } = computeStrokeArrayHashes(strokes, completedCount);

            let cache = mappedStaticCache.get(canvas);
            if (!cache) {
                cache = { layer: document.createElement('canvas'), geomKey: '', count: 0, hash: 0, gen: 0, canvasSynced: false, prevDynamicRect: null };
                mappedStaticCache.set(canvas, cache);
            }
            const layer = cache.layer;
            const layerRealloc = layer.width !== targetW || layer.height !== targetH || cache.gen !== staticCacheGeneration;
            if (layer.width !== targetW) layer.width = targetW;
            if (layer.height !== targetH) layer.height = targetH;
            const lctx = layer.getContext('2d');
            if (!lctx || lctx.isContextLost?.()) {
                clearStaticCacheEntry(cache);
                return;
            }
            touchStaticCache(cache);

            let staticUnchanged = false;
            if (!layerRealloc && cache.geomKey === geomKey && cache.count === completedCount && cache.hash === fullHash) {
                staticUnchanged = true;
            } else if (!layerRealloc && cache.geomKey === geomKey && cache.count === completedCount - 1 && cache.hash === prevHash) {
                lctx.save();
                mapInk(lctx);
                drawSingleMappedStroke(lctx, strokes[completedCount - 1], sx, sy, null, completedCount - 1);
                lctx.restore();
                cache.count = completedCount;
                cache.hash = fullHash;
                cache.canvasSynced = false;
            } else {
                lctx.setTransform(1, 0, 0, 1, 0, 0);
                lctx.clearRect(0, 0, targetW, targetH);
                lctx.save();
                mapInk(lctx);
                for (let idx = 0; idx < completedCount; idx++) {
                    drawSingleMappedStroke(lctx, strokes[idx], sx, sy, null, idx);
                }
                lctx.restore();
                cache.geomKey = geomKey;
                cache.count = completedCount;
                cache.hash = fullHash;
                cache.gen = staticCacheGeneration;
                cache.canvasSynced = false;
                cache.prevDynamicRect = null;
            }

            const dynamicList = liveList ? liveList : [strokes[completedCount]];
            const currRect = computeStrokesPxRect(dynamicList, originPx, worldToPxX, worldToPxY, targetW, targetH);

            // 实时笔迹高频增量更新：仅重绘脏矩形区域，避免 60fps 全画布大纹理拷贝打满 GPU 带宽。
            if (!resized && staticUnchanged && cache.canvasSynced && cache.gen === staticCacheGeneration) {
                const dirty = unionPxRects(cache.prevDynamicRect, currRect);
                if (!dirty) return;
                if (dirty.w * dirty.h < targetW * targetH * 0.55) {
                    ctx.save();
                    ctx.beginPath();
                    ctx.rect(dirty.x, dirty.y, dirty.w, dirty.h);
                    ctx.clip();
                    ctx.clearRect(dirty.x, dirty.y, dirty.w, dirty.h);
                    ctx.drawImage(layer, dirty.x, dirty.y, dirty.w, dirty.h, dirty.x, dirty.y, dirty.w, dirty.h);
                    mapInk(ctx);
                    for (let i = 0; i < dynamicList.length; i++) {
                        drawSingleMappedStroke(ctx, dynamicList[i], sx, sy, null, completedCount + i);
                    }
                    ctx.restore();
                    cache.prevDynamicRect = currRect;
                    return;
                }
            }

            ctx.clearRect(0, 0, targetW, targetH);
            ctx.drawImage(layer, 0, 0);
            ctx.save();
            mapInk(ctx);
            for (let i = 0; i < dynamicList.length; i++) {
                drawSingleMappedStroke(ctx, dynamicList[i], sx, sy, null, completedCount + i);
            }
            ctx.restore();
            cache.canvasSynced = true;
            cache.gen = staticCacheGeneration;
            cache.prevDynamicRect = currRect;
            return;
        }

        const existingCache = mappedStaticCache.get(canvas);
        if (existingCache) existingCache.canvasSynced = false;

        // 空白页首笔实时书写同样走脏矩形局部清除，避免每帧清空整张画布。
        if (!highlightSet && !options?.highlightBounds && strokes.length === 0 && liveList) {
            const liveKey = `${targetW}x${targetH}|${options?.withPdf ? 1 : 0}|${bw}x${bh}`;
            const prevState = mappedLiveOnlyState.get(canvas);
            const currRect = computeStrokesPxRect(liveList, originPx, worldToPxX, worldToPxY, targetW, targetH);
            if (!resized && prevState && prevState.gen === staticCacheGeneration && prevState.geomKey === liveKey) {
                const dirty = unionPxRects(prevState.prevRect, currRect);
                if (!dirty) return;
                if (dirty.w * dirty.h < targetW * targetH * 0.55) {
                    ctx.save();
                    ctx.beginPath();
                    ctx.rect(dirty.x, dirty.y, dirty.w, dirty.h);
                    ctx.clip();
                    ctx.clearRect(dirty.x, dirty.y, dirty.w, dirty.h);
                    mapInk(ctx);
                    for (let i = 0; i < liveList.length; i++) {
                        drawSingleMappedStroke(ctx, liveList[i], sx, sy, null, i);
                    }
                    ctx.restore();
                    prevState.prevRect = currRect;
                    return;
                }
            }
            ctx.clearRect(0, 0, targetW, targetH);
            ctx.save();
            mapInk(ctx);
            for (let i = 0; i < liveList.length; i++) {
                drawSingleMappedStroke(ctx, liveList[i], sx, sy, null, i);
            }
            ctx.restore();
            mappedLiveOnlyState.set(canvas, { gen: staticCacheGeneration, geomKey: liveKey, prevRect: currRect });
            return;
        }

        mappedLiveOnlyState.delete(canvas);
        ctx.clearRect(0, 0, targetW, targetH);
        ctx.save();
        mapInk(ctx);
        for (let idx = 0; idx < strokes.length; idx++) {
            drawSingleMappedStroke(ctx, strokes[idx], sx, sy, highlightSet, idx);
        }
        if (liveList) {
            for (let i = 0; i < liveList.length; i++) {
                drawSingleMappedStroke(ctx, liveList[i], sx, sy, null, strokes.length + i);
            }
        }
        if (options?.highlightBounds) {
            const b = options.highlightBounds;
            const pad = 4;
            const x = b.left * sx - pad;
            const y = b.top * sy - pad;
            const w = Math.max(8, (b.right - b.left) * sx + pad * 2);
            const h = Math.max(8, (b.bottom - b.top) * sy + pad * 2);
            ctx.save();
            ctx.strokeStyle = 'rgba(79, 70, 229, 0.72)';
            ctx.fillStyle = 'rgba(79, 70, 229, 0.05)';
            ctx.lineWidth = 1.5;
            ctx.setLineDash([5, 4]);
            ctx.fillRect(x, y, w, h);
            ctx.strokeRect(x, y, w, h);
            ctx.restore();
        }
        ctx.restore();
    }
    function stop() {
        for (const s of sessions) s.close();
        invalidateAllCaches();
    }
    window.PhoneHandwriting = { Session, connect, drawStroke, draw, drawMapped, clientToBoardPoint, renderPairing, getStrokeBBox, getContentBounds, renderCroppedCanvas, copyBoardImage, releaseCanvasCache, invalidateAllCaches, stop };
})();
