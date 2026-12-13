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
        constructor({ purpose = 'formula', engine, change, error, active = () => true,
                      context = null, sidecarTrack = false }) {
            Object.assign(this, { purpose, engine, change, error, active, context, sidecarTrack });
            this.id = ''; this.generation = 0; this.timer = null; this.starting = null;
            this.state = {}; this.pairing = null; this.sidecarDocSeq = 0;
            this.ws = null; this.wsUrl = ''; this.wsRetryTimer = null;
            this.connection = 'lan'; this.switching = false;
            this.connectionKey = 'pdf_reader_phone_connection_' + purpose;
            try {
                const keys = purpose === 'unified'
                    ? [this.connectionKey, 'pdf_reader_phone_connection_whiteboard', 'pdf_reader_phone_connection_formula']
                    : [this.connectionKey];
                if (keys.some(k => localStorage.getItem(k) === 'internet')) this.connection = 'internet';
            } catch (_) {}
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
            if (this.ws) {
                const old = this.ws; this.ws = null;
                try { old.onclose = old.onmessage = old.onerror = null; old.close(); } catch (_) {}
            }
            this.wsUrl = '';
        }
        connectWs(wsUrl, generation = this.generation) {
            if (!wsUrl || typeof WebSocket !== 'function' || generation !== this.generation || !this.id) return;
            if (this.ws && this.wsUrl === wsUrl && this.ws.readyState <= 1) return;
            this.closeWs();
            this.wsUrl = wsUrl;
            let sock;
            try { sock = new WebSocket(wsUrl); } catch (_) { return; }
            this.ws = sock;
            sock.onmessage = ev => {
                if (this.ws !== sock || generation !== this.generation || !this.id) return;
                let msg;
                try { msg = JSON.parse(ev.data); } catch (_) { return; }
                if (msg?.type !== 'state') return;
                if (Number.isFinite(msg.seq) && msg.seq < (this.state.seq ?? -1)) return;
                this.applyState(msg, true);
            };
            sock.onclose = () => {
                if (this.ws !== sock) return;
                this.ws = null;
                if (generation === this.generation && this.id && wsUrl) {
                    this.wsRetryTimer = setTimeout(() => this.connectWs(wsUrl, generation), 2500);
                }
            };
            sock.onerror = () => {};
        }
        applyState(payload, fromWs = false) {
            // sidecarDocs 是一次性增量快照，绝不持久化进 this.state；
            // 否则后续切页或退出映射时会把旧快照反复回放，导致非当前页只剩早先一部分笔迹。
            const { sidecarDocs, ...rest } = payload;
            const prevSidecarSeq = this.sidecarDocSeq;
            const hasDelta = !!(sidecarDocs && typeof sidecarDocs === 'object');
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
            this.pollGeneration = null; this.refreshPending = false; this.failures = 0;
            this.switching = false;
        }
        acceptPairing(info) {
            if (!info || (info.pairingRev ?? 0) < (this.pairing?.pairingRev ?? 0)) return;
            this.pairing = info;
            if (info.connection) this.connection = info.connection;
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
                        connection: this.connection, ...this.extraContext() });
                    if (generation !== this.generation) { api({ action: 'close', session: data.session }).catch(() => {}); return; }
                    this.id = data.session; this.acceptPairing(data);
                    this.change(this.state, this.pairing);
                    this.poll(generation);
                } catch (error) { if (generation === this.generation) this.error(error.message); }
                finally { if (generation === this.generation) this.starting = null; }
            })();
            return this.starting;
        }
        async setConnection(connection, retry = false) {
            if (this.switching || !['lan', 'internet'].includes(connection)) return;
            const generation = this.generation;
            this.connection = connection; this.switching = true;
            try {
                localStorage.setItem(this.connectionKey, connection);
                if (this.purpose === 'unified') {
                    localStorage.setItem('pdf_reader_phone_connection_formula', connection);
                    localStorage.setItem('pdf_reader_phone_connection_whiteboard', connection);
                }
            } catch (_) {}
            this.change(this.state, { connection, status: 'starting', qr: '', urls: [], message: '正在切换连接方式…' });
            try {
                await this.start();
                if (generation !== this.generation || !this.id) return;
                const data = await api({ action: 'connection', session: this.id, engine: this.engine(), connection, retry });
                if (generation !== this.generation) return;
                this.acceptPairing(data.pairing);
            } catch (error) {
                if (generation === this.generation) this.error(error.message);
            } finally {
                if (generation === this.generation) {
                    this.switching = false;
                    this.change(this.state, this.pairing);
                    this.refresh();
                }
            }
        }
        schedule(generation = this.generation) {
            clearTimeout(this.timer); this.timer = null;
            if (generation !== this.generation || !this.id || this.pollGeneration === generation) return;
            const delay = document.hidden || !this.active() ? 30000 : Math.min(30000, 700 * 2 ** Math.min(this.failures, 6));
            this.timer = setTimeout(() => this.poll(generation), delay);
        }
        refresh() {
            if (this.pollGeneration === this.generation) { this.refreshPending = true; return; }
            this.poll(this.generation);
        }
        async poll(generation) {
            if (generation !== this.generation || !this.id) return;
            if (this.pollGeneration === generation) return;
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
                if (!this.switching) {
                    if (data.pairing) this.acceptPairing(data.pairing);
                    else if (!this.ws && !this.wsRetryTimer) this.connectWs(this.pairing?.wsUrl, generation);
                }
                this.applyState(data, false);
            } catch (error) {
                if (generation === this.generation) { this.failures++; this.error(error.message); }
            } finally {
                if (generation === this.generation) {
                    this.pollGeneration = null;
                    if (this.refreshPending) { this.refreshPending = false; this.refresh(); }
                    else this.schedule(generation);
                }
            }
        }
        async action(action, extra = {}) {
            if (!this.id) return this.error('请先扫码连接手机');
            const generation = this.generation;
            try {
                const body = { action, session: this.id, engine: extra.engine ?? this.engine(), ...extra };
                if (this.sidecarTrack) body.sidecarDocSeq = this.sidecarDocSeq;
                const data = await api(body);
                if (generation !== this.generation) return;
                if (Number.isFinite(data.seq) && data.seq < (this.state.seq ?? -1)) {
                    if (this.sidecarTrack && Number.isFinite(data.sidecarDocSeq) && data.sidecarDocSeq > this.sidecarDocSeq) {
                        this.refresh();
                    }
                    return data;
                }
                this.acceptPairing(data.pairing);
                this.applyState(data, false);
                return data;
            } catch (error) { if (generation === this.generation) this.error(error.message); }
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

    function connect({ id, purpose = 'formula', engine = () => '', active = () => false, change, error }) {
        const entry = { id, purpose, engine, active, change, error };
        consumers.set(id, entry);
        const s = () => ensureSharedSession();
        return {
            get id() { return s().id; },
            get state() { return s().state; },
            get pairing() { return s().pairing; },
            get connection() { return s().connection; },
            get switching() { return s().switching; },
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
            setConnection(conn, retry = false) {
                lastActiveConsumerId = id;
                try { localStorage.setItem('pdf_reader_phone_connection_' + purpose, conn); } catch (_) {}
                return s().setConnection(conn, retry);
            },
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
    function renderPairing(session, info, { qr, link, modes, hint, retry, placeholder }) {
        info ||= { connection: session.connection, status: 'starting', urls: [], qr: '', message: '正在生成配对码…' };
        qr.hidden = !info.qr;
        if (info.qr && qr.getAttribute('src') !== info.qr) qr.src = info.qr;
        if (info.urls?.[0]) link.href = info.urls[0];
        else link.removeAttribute('href');
        link.setAttribute('aria-disabled', String(!info.urls?.[0]));
        modes.querySelectorAll('[data-connection]').forEach(button => {
            button.setAttribute('aria-pressed', String(button.dataset.connection === (info.connection || session.connection)));
            button.disabled = session.switching;
        });
        hint.textContent = info.message || '手机与电脑连接同一 Wi-Fi 后扫码';
        hint.dataset.status = info.status || 'ready';
        retry.hidden = info.status !== 'error'; retry.disabled = session.switching;
        if (placeholder) {
            placeholder.hidden = !!info.qr;
            const label = placeholder.querySelector('span');
            if (label) label.textContent = info.status === 'error' ? '连接未就绪' : '生成配对码…';
        }
    }
    const drawStaticCache = new WeakMap();
    const mappedStaticCache = new WeakMap();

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
        const lw = sx === 1 ? baseWidth : Math.max(0.75, baseWidth * sx);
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
            ctx.beginPath();
            ctx.moveTo(pts[0][0] * sx, pts[0][1] * sy);
            for (let i = 1; i < pts.length; i++) {
                ctx.lineTo(pts[i][0] * sx, pts[i][1] * sy);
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

        const radius = lw / 2;
        ctx.beginPath();
        ctx.arc(pts[0][0] * sx, pts[0][1] * sy, radius, 0, Math.PI * 2);
        ctx.fill();
        if (options?.capBothEnds && pts.length > 1) {
            const last = pts[pts.length - 1];
            ctx.beginPath();
            ctx.arc(last[0] * sx, last[1] * sy, radius, 0, Math.PI * 2);
            ctx.fill();
        }
        if (needsStateRestore) ctx.restore();
    }

    function drawSingleBoardStroke(ctx, st) {
        drawStroke(ctx, st, { eraserMode: 'fill', eraserColor: '#ffffff' });
    }

    function draw(canvas, board, whole = false, fitPadding = null) {
        if (!canvas) return;
        board ||= { w: 900, h: 400, strokes: [] };
        const boardW = Math.max(1, Number(board.w) || 900);
        const boardH = Math.max(1, Number(board.h) || 400);
        let frame = { x: 0, y: 0, w: boardW, h: boardH };
        const tightFit = !whole && Number.isFinite(fitPadding);
        let padding = 0;
        const strokes = board.strokes || [];
        if (!whole || board.infinite) {
            let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
            for (let i = 0; i < strokes.length; i++) {
                const st = strokes[i];
                if (st.k === 'eraser') continue;
                const b = getStrokeBBox(st);
                if (!b) continue;
                if (b.left < left) left = b.left;
                if (b.top < top) top = b.top;
                if (b.right > right) right = b.right;
                if (b.bottom > bottom) bottom = b.bottom;
            }
            if (Number.isFinite(left)) {
                const margin = tightFit ? 0 : Math.max(24, Math.max(right - left, bottom - top) * .12);
                const w = tightFit ? Math.max(60, right - left) : Math.max(120, right - left + margin * 2);
                const h = tightFit ? Math.max(40, bottom - top) : Math.max(80, bottom - top + margin * 2);
                frame = { x: (left + right - w) / 2, y: (top + bottom - h) / 2, w, h };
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
        const rawScale = Math.min((r.width - padding * 2) / Math.max(1, frame.w), (r.height - padding * 2) / Math.max(1, frame.h));
        const scale = Math.max(0.01, Math.min(4, Number.isFinite(rawScale) ? rawScale : 1));
        const targetW = Math.round(r.width * dpr), targetH = Math.round(r.height * dpr);
        if (canvas.width !== targetW) canvas.width = targetW;
        if (canvas.height !== targetH) canvas.height = targetH;
        const ctx = canvas.getContext('2d');
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        const tx = (r.width - frame.w * scale) / 2;
        const ty = (r.height - frame.h * scale) / 2;
        const bgOuter = whole && !board.infinite ? '#f1f5f9' : 'white';

        const applyBoardTransform = (targetCtx) => {
            targetCtx.scale(dpr, dpr);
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
            targetCtx.scale(dpr, dpr);
            targetCtx.fillStyle = bgOuter;
            targetCtx.fillRect(0, 0, r.width, r.height);
            targetCtx.translate(tx, ty);
            targetCtx.scale(scale, scale);
            targetCtx.translate(-frame.x, -frame.y);
            targetCtx.fillStyle = 'white';
            targetCtx.fillRect(0, 0, boardW, boardH);
            targetCtx.restore();
        };

        if (strokes.length > 1) {
            const completedCount = strokes.length - 1;
            const geomKey = `${targetW}x${targetH}|${dpr}|${bgOuter}|${board.infinite ? 1 : 0}|${boardW}x${boardH}|${tx.toFixed(2)},${ty.toFixed(2)},${frame.x.toFixed(2)},${frame.y.toFixed(2)},${scale.toFixed(5)}`;
            let prevHash = 2166136261;
            for (let i = 0; i < completedCount - 1; i++) prevHash = hashStrokeStep(prevHash, strokes[i]);
            const fullHash = hashStrokeStep(prevHash, strokes[completedCount - 1]);

            let cache = drawStaticCache.get(canvas);
            if (!cache) {
                cache = { layer: document.createElement('canvas'), geomKey: '', count: 0, hash: 0 };
                drawStaticCache.set(canvas, cache);
            }
            const layer = cache.layer;
            if (layer.width !== targetW) layer.width = targetW;
            if (layer.height !== targetH) layer.height = targetH;
            const lctx = layer.getContext('2d');

            if (cache.geomKey === geomKey && cache.count === completedCount && cache.hash === fullHash) {
                // Static completed strokes unchanged
            } else if (cache.geomKey === geomKey && cache.count === completedCount - 1 && cache.hash === prevHash) {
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
            }

            ctx.clearRect(0, 0, targetW, targetH);
            ctx.drawImage(layer, 0, 0);
            ctx.save();
            applyBoardTransform(ctx);
            drawSingleBoardStroke(ctx, strokes[completedCount]);
            ctx.restore();
            return;
        }

        ctx.clearRect(0, 0, targetW, targetH);
        paintBaseBackground(ctx);
        if (strokes.length === 1) {
            ctx.save();
            applyBoardTransform(ctx);
            drawSingleBoardStroke(ctx, strokes[0]);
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

        const blob = await new Promise((resolve, reject) => {
            canvas.toBlob(b => (b ? resolve(b) : reject(new Error('生成图片数据失败'))), 'image/png');
        });

        if (!navigator.clipboard?.write || !window.ClipboardItem) {
            throw new Error('当前环境不支持直接写入图片到剪贴板');
        }

        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        return { ok: true, width: canvas.width, height: canvas.height };
    }
    function drawSingleMappedStroke(ctx, st, sx, sy, highlightSet, idx) {
        drawStroke(ctx, st, { sx, sy, eraserMode: 'destination-out', highlightSet, index: idx });
    }

    function drawMapped(canvas, board, options = null) {
        if (!canvas) return;
        const r = canvas.getBoundingClientRect();
        if (!r.width || !r.height) return;
        const dpr = devicePixelRatio || 1;
        const targetW = Math.round(r.width * dpr), targetH = Math.round(r.height * dpr);
        if (canvas.width !== targetW) canvas.width = targetW;
        if (canvas.height !== targetH) canvas.height = targetH;
        const ctx = canvas.getContext('2d');
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, targetW, targetH);
        if (!board?.strokes?.length) return;
        const bw = board.w || 1000, bh = board.h || 1414;
        const origin = options?.withPdf ? r.width / 2 : 0;
        const sx = (r.width - origin) / bw, sy = r.height / bh;
        const mapInk = context => context.setTransform(dpr, 0, 0, dpr, origin * dpr, 0);
        const highlightSet = options?.highlightIndices instanceof Set ? options.highlightIndices : null;

        if (!highlightSet && !options?.highlightBounds && board.strokes.length > 1) {
            const strokes = board.strokes;
            const completedCount = strokes.length - 1;
            const geomKey = `${targetW}x${targetH}|${dpr}|${bw}x${bh}|${origin}`;
            let prevHash = 2166136261;
            for (let i = 0; i < completedCount - 1; i++) prevHash = hashStrokeStep(prevHash, strokes[i]);
            const fullHash = hashStrokeStep(prevHash, strokes[completedCount - 1]);

            let cache = mappedStaticCache.get(canvas);
            if (!cache) {
                cache = { layer: document.createElement('canvas'), geomKey: '', count: 0, hash: 0 };
                mappedStaticCache.set(canvas, cache);
            }
            const layer = cache.layer;
            if (layer.width !== targetW) layer.width = targetW;
            if (layer.height !== targetH) layer.height = targetH;
            const lctx = layer.getContext('2d');

            if (cache.geomKey === geomKey && cache.count === completedCount && cache.hash === fullHash) {
                // Static completed strokes unchanged
            } else if (cache.geomKey === geomKey && cache.count === completedCount - 1 && cache.hash === prevHash) {
                lctx.save();
                mapInk(lctx);
                drawSingleMappedStroke(lctx, strokes[completedCount - 1], sx, sy, null, completedCount - 1);
                lctx.restore();
                cache.count = completedCount;
                cache.hash = fullHash;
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
            }

            ctx.drawImage(layer, 0, 0);
            ctx.save();
            mapInk(ctx);
            drawSingleMappedStroke(ctx, strokes[completedCount], sx, sy, null, completedCount);
            ctx.restore();
            return;
        }

        ctx.save();
        mapInk(ctx);
        for (let idx = 0; idx < board.strokes.length; idx++) {
            drawSingleMappedStroke(ctx, board.strokes[idx], sx, sy, highlightSet, idx);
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
    }
    window.PhoneHandwriting = { Session, connect, drawStroke, draw, drawMapped, renderPairing, getStrokeBBox, getContentBounds, renderCroppedCanvas, copyBoardImage, stop };
})();
