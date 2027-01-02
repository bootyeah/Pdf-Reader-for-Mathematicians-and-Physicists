/* 副屏跨屏鼠标与实时镜像引擎：
 * 1. 当移动设备连接时，提供跨屏鼠标入口，基于 Pointer Lock 让桌面鼠标丝滑移出电脑屏幕边缘
 *    进入移动副屏（右侧无界草稿本 / 左侧贴附式思维导图 / PDF 正文，双向皆可）；
 * 2. 屏幕外操作通过统一坐标命中与原生事件派发，与拖动屏幕过去直接操作 100% 一致；
 * 3. 实时同步桌面光标（60fps WS 直推）与附屏实时画面（二进制 WS 帧 + HTTP 兜底）。
 */
(() => {
    const AXMF_MAGIC = [65, 88, 77, 70]; // "AXMF"
    const KIND_MINDMAP = 1;
    const KIND_SIDECAR = 2;

    const CURSOR_SHAPES = {
        default: { hx: 4, hy: 2.5, svg: '<svg viewBox="0 0 24 24"><path d="M4 2.5 L4 19.5 L8.6 15.1 L11.7 21.5 L14.1 20.3 L11 14 L17.3 14 Z" fill="#111827" stroke="#ffffff" stroke-width="1.7" stroke-linejoin="round"/></svg>' },
        pointer: { hx: 8, hy: 2, svg: '<svg viewBox="0 0 24 24"><path d="M8.5 2.5 C9.6 2.5 10.3 3.2 10.3 4.3 V10.2 C10.8 9.8 11.4 9.6 12 9.8 C12.7 10 13.1 10.4 13.3 10.9 C13.9 10.5 14.7 10.5 15.3 10.9 C15.8 11.2 16.1 11.7 16.2 12.2 C16.9 11.9 17.8 12.2 18.2 12.9 C18.5 13.5 18.5 14.3 18.4 15.5 C18.2 17.9 17.1 20.4 15.5 21.5 H9.4 C8.2 21.5 7.2 20.8 6.6 19.7 L4.1 15.1 C3.6 14.2 3.9 13.1 4.7 12.6 C5.4 12.2 6.3 12.4 6.8 13.1 L7.2 13.7 V4.3 C7.2 3.2 7.7 2.5 8.5 2.5 Z" fill="#ffffff" stroke="#111827" stroke-width="1.6" stroke-linejoin="round"/></svg>' },
        text: { hx: 11, hy: 12, svg: '<svg viewBox="0 0 24 24"><path d="M8 4 H16 M12 4 V20 M8 20 H16" fill="none" stroke="#ffffff" stroke-width="3.6" stroke-linecap="round"/><path d="M8 4 H16 M12 4 V20 M8 20 H16" fill="none" stroke="#111827" stroke-width="1.7" stroke-linecap="round"/></svg>' },
        crosshair: { hx: 12, hy: 12, svg: '<svg viewBox="0 0 24 24"><path d="M12 3 V21 M3 12 H21" fill="none" stroke="#ffffff" stroke-width="3.4" stroke-linecap="round"/><path d="M12 3 V21 M3 12 H21" fill="none" stroke="#111827" stroke-width="1.6" stroke-linecap="round"/></svg>' },
        grab: { hx: 11, hy: 11, svg: '<svg viewBox="0 0 24 24"><path d="M7 11 V5.5 a1.2 1.2 0 0 1 2.4 0 V10 V4.5 a1.2 1.2 0 0 1 2.4 0 V10 V5.2 a1.2 1.2 0 0 1 2.4 0 V10.5 V7.2 a1.2 1.2 0 0 1 2.4 0 V14.5 C16.6 18.2 14.4 20.5 11.2 20.5 C8.4 20.5 6.4 18.9 5.3 16.4 L3.8 13.1 a1.3 1.3 0 0 1 2.2 -1.3 L7 13.2 Z" fill="#ffffff" stroke="#111827" stroke-width="1.6" stroke-linejoin="round"/></svg>' },
        grabbing: { hx: 11, hy: 11, svg: '<svg viewBox="0 0 24 24"><path d="M6.5 11.2 V8.6 a1.2 1.2 0 0 1 2.4 0 V10.5 V7.8 a1.2 1.2 0 0 1 2.4 0 V10.5 V8.2 a1.2 1.2 0 0 1 2.4 0 V10.8 V9.2 a1.2 1.2 0 0 1 2.4 0 V14.6 C16.1 18 14.1 20 11 20 C8.4 20 6.5 18.6 5.6 16.2 L4.6 13.6 a1.2 1.2 0 0 1 1.9 -1.4 Z" fill="#ffffff" stroke="#111827" stroke-width="1.6" stroke-linejoin="round"/></svg>' },
        move: { hx: 12, hy: 12, svg: '<svg viewBox="0 0 24 24"><path d="M12 2 L15 5.5 H13 V10.5 H18.5 V8.5 L22 12 L18.5 15.5 V13.5 H13 V18.5 H15 L12 22 L9 18.5 H11 V13.5 H5.5 V15.5 L2 12 L5.5 8.5 V10.5 H11 V5.5 H9 Z" fill="#111827" stroke="#ffffff" stroke-width="1.3" stroke-linejoin="round"/></svg>' },
        'col-resize': { hx: 12, hy: 12, svg: '<svg viewBox="0 0 24 24"><path d="M12 4 V20 M8 8 L3.5 12 L8 16 M16 8 L20.5 12 L16 16" fill="none" stroke="#ffffff" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/><path d="M12 4 V20 M8 8 L3.5 12 L8 16 M16 8 L20.5 12 L16 16" fill="none" stroke="#111827" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>' },
        'nwse-resize': { hx: 12, hy: 12, svg: '<svg viewBox="0 0 24 24"><path d="M5 5 L19 19 M5 11 V5 H11 M19 13 V19 H13" fill="none" stroke="#ffffff" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/><path d="M5 5 L19 19 M5 11 V5 H11 M19 13 V19 H13" fill="none" stroke="#111827" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>' }
    };

    const syntheticEvents = new WeakSet();
    let phone = null;
    let phoneOnline = false;
    let serverScene = 'board';
    let extendedScene = 'board';
    let extendedTargetId = '';
    let connectedDevices = [];
    let anyOnMindmap = false;
    let anyOnSidecar = false;
    let handledMirrorReqSeq = 0;

    function isMultiDevice() {
        return connectedDevices.length >= 2;
    }

    // 副屏镜像状态
    let viewPref = 'auto'; // auto | mindmap | sidecar | board | formula
    let mirrorScene = '';  // '' | 'mindmap'
    let mirrorSwitchGen = 0;
    let sceneEpoch = 0;
    let mirrorSwitchingKind = '';
    let returnViewAfterFormula = '';
    let manualSwitchSinceYield = false;
    let mirrorFrameSeq = 0;
    let mindmapCaptureTimer = 0;
    let mindmapCapturing = false;
    let mindmapDirtyWhileBusy = false;
    let mindmapDirtyForceHttp = false;
    let mindmapDirtyEpoch = -1;
    let pdfLiveTimer = 0;
    let pdfLiveCapturing = false;
    let pdfLiveDirtyPage = 0;
    let pdfLiveDirtyEpoch = -1;
    let lastAvailableKey = '';
    let lastAutoSwitchAt = 0;
    let settlePushTimer = 0;

    // 贴附导图配对浮层
    let mmPairPop = null;

    // 跨屏虚拟光标状态
    let extendedActive = false;
    let pointerLocked = false;
    let pendingLockRequest = false;
    let pendingLockTimer = 0;
    let virtualOnlyMode = false; // 仅用于无头浏览器自动化测试注入
    let lockAcquiredAt = 0;
    let vx = 400;
    let vy = 300;
    let pendingRawDx = 0;
    let pendingRawDy = 0;
    let pendingRawMods = {};
    let pendingMoveRaf = 0;
    let pendingMoveNeedEffects = false;
    let lastMoveAt = 0;
    let lastMoveMag = 0;
    let lastClientX = 400;
    let lastClientY = 300;
    let prevNormalX = null;
    let prevNormalY = null;
    let lastNormalMoveAt = 0;
    let calibDpr = window.devicePixelRatio || 1;
    let calibSamples = [];
    let movementScale = 1.0;

    let virtualButtons = 0;
    let activePointerTarget = null;
    let activePointerId = 9001;
    let hoveredEl = null;
    let hoverClassEls = [];
    let hoverTooltipEl = null;
    let hoverTooltipTimer = 0;
    let hoverTooltipSource = null;
    let activeTextSelection = false;
    let activeInputSelection = null; // { el, anchor }
    let activeRangeInput = null;
    let downInfo = null;
    let lastClickInfo = null;
    let pcCursorEl = null;
    let pcCursorLastShape = '';
    let lastEffectiveCursor = 'default';
    let cachedCursorTarget = null;
    let cachedCursorHandKey = '';
    let cachedCursorShape = 'default';
    let cachedBounds = null;
    let cachedBoundsAt = 0;
    let cachedTextareaMirror = null;

    let cursorSendRaf = 0;
    let lastCursorSentKey = '';
    let lastCursorAttemptAt = 0;
    let lastCursorHttpAt = 0;
    let cursorHttpInFlight = false;
    let cursorClientSeq = 0;
    let lastOffscreenState = false;
    let edgeDwellSide = '';
    let edgeDwellSince = 0;
    let isComposingIme = false;
    let extToastEl = null;
    let extToastTimer = 0;

    function showExtToast(message, durationMs = 2400) {
        if (!message) return;
        if (!extToastEl || !extToastEl.isConnected) {
            extToastEl = document.createElement('div');
            extToastEl.id = 'extended-action-toast';
            extToastEl.setAttribute('role', 'status');
            extToastEl.style.cssText = [
                'position:fixed',
                'left:50%',
                'bottom:22px',
                'transform:translateX(-50%)',
                'z-index:2147483646',
                'padding:6px 14px',
                'border-radius:999px',
                'background:rgba(15,23,42,0.88)',
                'color:#f8fafc',
                'font-size:12px',
                'line-height:1.4',
                'box-shadow:0 8px 24px rgba(15,23,42,0.24)',
                'pointer-events:none',
                'white-space:nowrap',
                'transition:opacity 0.16s ease'
            ].join(';');
            document.body.appendChild(extToastEl);
        }
        extToastEl.textContent = message;
        extToastEl.hidden = false;
        extToastEl.style.opacity = '1';
        clearTimeout(extToastTimer);
        extToastTimer = setTimeout(() => {
            extToastTimer = 0;
            if (extToastEl) {
                extToastEl.style.opacity = '0';
                setTimeout(() => { if (extToastEl && extToastEl.style.opacity === '0') extToastEl.hidden = true; }, 180);
            }
        }, durationMs);
    }

    const CALIB_STORAGE_KEY = 'reader_ext_cursor_scale_v1';
    function getDprKey(dpr = window.devicePixelRatio || 1) {
        return (Math.round(dpr * 100) / 100).toFixed(2);
    }
    function loadSavedMovementScale() {
        try {
            const raw = sessionStorage.getItem(CALIB_STORAGE_KEY);
            if (!raw) return;
            const map = JSON.parse(raw);
            const saved = Number(map?.[getDprKey(window.devicePixelRatio || 1)]);
            if (Number.isFinite(saved) && saved >= 0.25 && saved <= 2.5) {
                movementScale = saved;
            }
        } catch (_) {}
    }
    function saveMovementScale(scale) {
        try {
            const raw = sessionStorage.getItem(CALIB_STORAGE_KEY);
            const map = raw ? JSON.parse(raw) : {};
            map[getDprKey(window.devicePixelRatio || 1)] = Math.round(scale * 10000) / 10000;
            sessionStorage.setItem(CALIB_STORAGE_KEY, JSON.stringify(map));
        } catch (_) {}
    }
    loadSavedMovementScale();

    // 缓存导图镜像所需的样式与字体（按需懒加载一次，永不重复请求）
    let mirrorCssPromise = null;
    let phosphorCssPromise = null;

    function blobToDataUrl(blob) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ''));
            reader.onerror = () => reject(reader.error || new Error('read failed'));
            reader.readAsDataURL(blob);
        });
    }

    function loadImage(src) {
        return new Promise((resolve, reject) => {
            const img = new Image();
            img.onload = () => resolve(img);
            img.onerror = err => reject(err);
            img.src = src;
        });
    }

    async function loadSvgMarkupImage(svgMarkup) {
        if (typeof Blob === 'function' && typeof FileReader === 'function') {
            try {
                const dataUrl = await blobToDataUrl(new Blob([svgMarkup], { type: 'image/svg+xml;charset=utf-8' }));
                if (dataUrl) return await loadImage(dataUrl);
            } catch (_) {}
        }
        return loadImage('data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgMarkup));
    }

    function getEmbeddedPhosphorCss() {
        if (phosphorCssPromise) return phosphorCssPromise;
        phosphorCssPromise = (async () => {
            const sources = [
                './lib/phosphor/regular/style.css',
                './lib/phosphor/fill/style.css'
            ];
            const chunks = await Promise.all(sources.map(async relCss => {
                try {
                    const cssUrl = new URL(relCss, window.location.href).href;
                    const resp = await fetch(cssUrl);
                    if (!resp.ok) return '';
                    let css = await resp.text();
                    // 仅保留 woff2 字体源并转为 data URL，确保 foreignObject 完全离线无污染
                    css = css.replace(/url\((['"]?)[^)'"]+\.(?:woff|ttf|svg)(?:#[^)'"]*)?\1\)\s*format\([^)]+\)\s*,?/gi, '');
                    const matches = [...css.matchAll(/url\((['"]?)([^)'"]+\.woff2)\1\)/gi)];
                    for (const m of matches) {
                        try {
                            const fUrl = new URL(m[2], cssUrl).href;
                            const fResp = await fetch(fUrl);
                            if (!fResp.ok) continue;
                            const dataUrl = await blobToDataUrl(await fResp.blob());
                            if (dataUrl) css = css.split(m[2]).join(dataUrl);
                        } catch (_) {}
                    }
                    return css;
                } catch (_) {
                    return '';
                }
            }));
            return chunks.join('\n');
        })();
        return phosphorCssPromise;
    }

    function getMindmapMirrorCss() {
        if (mirrorCssPromise) return mirrorCssPromise;
        mirrorCssPromise = (async () => {
            try {
                const [styleResp, twResp] = await Promise.all([
                    fetch(new URL('./css/style.css', window.location.href).href),
                    fetch(new URL('./css/tailwind.min.css', window.location.href).href)
                ]);
                const styleText = styleResp.ok ? await styleResp.text() : '';
                const twText = twResp.ok ? await twResp.text() : '';
                // 抽取 style.css 顶部变量段 + 思维导图完整段落 + 贴附式思维导图专用段落（补全 .mm-attached 样式）
                const rootVarMatch = styleText.match(/:root\s*\{[\s\S]*?\}\s*body\.eye-protection-mode\s*\{[\s\S]*?\}/);
                const rootVars = rootVarMatch ? rootVarMatch[0] : '';
                const mmStart = styleText.indexOf('#mindmap-panel');
                const mmEnd = styleText.indexOf('/* --- 无界草稿本手机手写映射');
                const mmCss = (mmStart >= 0)
                    ? styleText.slice(mmStart, mmEnd > mmStart ? mmEnd : styleText.length)
                    : styleText;
                const attachedStart = styleText.indexOf('.mindmap-attached-rail');
                const attachedEnd = styleText.indexOf('.split-wings-control');
                const attachedCss = (attachedStart >= 0)
                    ? styleText.slice(attachedStart, attachedEnd > attachedStart ? attachedEnd : styleText.length)
                    : '';
                const extraHoverCss = `
                    .mm-card.ext-hover { border-color: #93c5fd !important; box-shadow: 0 3px 10px -2px rgba(37,99,235,0.12) !important; }
                    .mm-tool-btn.ext-hover { background: #ffffff !important; color: #1e293b !important; }
                    .mm-dock-btn.ext-hover { background: #f1f5f9 !important; color: #0f172a !important; }
                    .mm-page-tab.ext-hover { background: #f8fafc !important; }
                    .mm-connect-row.ext-hover { background: #eff6ff !important; }
                    .mm-inline-mirror-editor { white-space: pre-wrap; word-break: break-word; min-height: 28px; padding: 4px 6px; border-radius: 6px; border: 1.5px solid #3b82f6; background: #ffffff; color: #0f172a; font-size: 12.5px; line-height: 1.45; box-shadow: 0 0 0 2px rgba(59,130,246,0.18); }
                    .mm-mirror-caret { display: inline-block; width: 1.5px; height: 1.15em; background: #2563eb; vertical-align: text-bottom; margin-left: 0.5px; }
                `;
                return `${twText}\n${rootVars}\n${mmCss}\n${attachedCss}\n${window.AnnotationMarkdown?.EMBEDDED_CSS || ''}\n${extraHoverCss}`;
            } catch (_) {
                return '';
            }
        })();
        return mirrorCssPromise;
    }

    function normalizeCursorName(raw) {
        if (!raw || raw === 'auto') return 'default';
        if (raw === 'ew-resize' || raw === 'e-resize' || raw === 'w-resize') return 'col-resize';
        if (raw === 'se-resize' || raw === 'nw-resize') return 'nwse-resize';
        if (CURSOR_SHAPES[raw]) return raw;
        return 'default';
    }

    function currentActivePdfPage() {
        if (typeof state === 'undefined' || !state.pdfDoc) return 0;
        const scPage = window.SidecarHandwriting?.getActivePage?.();
        if (scPage > 0 && window.SidecarHandwriting?.isActive?.()) return scPage;
        const p = Number(state.currentPhysicalPage);
        if (Number.isInteger(p) && p >= 1 && p <= state.pdfDoc.numPages) return p;
        return 1;
    }

    function isMindmapAttachedOpen() {
        return Boolean(window.MindMap?.isAttached?.());
    }

    function isSidecarVisible() {
        return Boolean(document.body.classList.contains('show-sidecars') && typeof state !== 'undefined' && state.pdfDoc);
    }

    function isFormulaPhoneOpen() {
        return Boolean(window.FormulaInput?.isPhoneActive?.());
    }

    function isWhiteboardOpen() {
        return Boolean(window.HandwritingWhiteboard?.isOpen?.());
    }

    function getAvailableViews() {
        const list = [];
        if (isMindmapAttachedOpen()) list.push('mindmap');
        if (isSidecarVisible()) list.push('sidecar');
        if (list.length > 0) {
            if (isFormulaPhoneOpen()) list.push('formula');
            list.push('board');
        } else if (isFormulaPhoneOpen() && isWhiteboardOpen()) {
            list.push('formula', 'board');
        }
        return list;
    }

    function cancelPendingMirrorCaptures() {
        clearTimeout(mindmapCaptureTimer);
        mindmapCaptureTimer = 0;
        clearTimeout(pdfLiveTimer);
        pdfLiveTimer = 0;
        clearTimeout(settlePushTimer);
        settlePushTimer = 0;
        mindmapDirtyWhileBusy = false;
        mindmapDirtyForceHttp = false;
        mindmapDirtyEpoch = -1;
        pdfLiveDirtyPage = 0;
        pdfLiveDirtyEpoch = -1;
    }

    function packBinaryFrame(kindCode, flags, seq, w, h, page, imgBytes) {
        const out = new Uint8Array(16 + imgBytes.byteLength);
        out[0] = AXMF_MAGIC[0];
        out[1] = AXMF_MAGIC[1];
        out[2] = AXMF_MAGIC[2];
        out[3] = AXMF_MAGIC[3];
        out[4] = kindCode & 0xff;
        out[5] = flags & 0xff;
        const dv = new DataView(out.buffer);
        dv.setUint32(6, seq >>> 0, false);
        dv.setUint16(10, Math.max(0, Math.min(65535, Math.round(w))), false);
        dv.setUint16(12, Math.max(0, Math.min(65535, Math.round(h))), false);
        dv.setUint16(14, Math.max(0, Math.min(65535, Math.round(page || 0))), false);
        out.set(imgBytes, 16);
        return out.buffer;
    }

    // ---------- 贴附式思维导图实时截帧 ----------
    async function captureMindmapBlob(options = {}) {
        const panel = window.MindMap?.getPanelElement?.() || document.getElementById('mindmap-panel');
        if (!panel || panel.classList.contains('hidden')) return null;
        const rect = panel.getBoundingClientRect();
        const cssW = Math.round(rect.width || panel.offsetWidth || 0);
        const cssH = Math.round(rect.height || panel.offsetHeight || 0);
        if (cssW < 80 || cssH < 80) return null;

        const [baseCss, phosphorCss] = await Promise.all([
            getMindmapMirrorCss(),
            getEmbeddedPhosphorCss()
        ]);
        const hasKatex = Boolean(panel.querySelector('.katex'));
        const katexCss = hasKatex ? (await window.SidecarHandwriting?.getEmbeddedKatexCss?.() || '') : '';

        const clone = panel.cloneNode(true);
        clone.classList.remove('hidden');
        clone.style.position = 'relative';
        clone.style.top = '0';
        clone.style.left = '0';
        clone.style.width = `${cssW}px`;
        clone.style.height = `${cssH}px`;
        clone.style.maxHeight = 'none';
        clone.style.margin = '0';
        clone.style.boxShadow = 'none';
        clone.style.borderRadius = '0';
        // 移除不需要展示在副屏上的配对浮层
        clone.querySelector('#mm-phone-pairing-pop')?.remove();

        // 同步实时输入框与内联编辑区内容 + 活动光标
        const origInputs = panel.querySelectorAll('input, textarea');
        const cloneInputs = clone.querySelectorAll('input, textarea');
        const activeEl = document.activeElement;
        for (let i = 0; i < origInputs.length && i < cloneInputs.length; i++) {
            const orig = origInputs[i];
            const cl = cloneInputs[i];
            if (orig.tagName === 'TEXTAREA') {
                const val = orig.value || '';
                if (orig === activeEl) {
                    const pos = typeof orig.selectionStart === 'number' ? orig.selectionStart : val.length;
                    const div = document.createElement('div');
                    div.className = 'mm-inline-mirror-editor';
                    div.appendChild(document.createTextNode(val.slice(0, pos)));
                    const caret = document.createElement('span');
                    caret.className = 'mm-mirror-caret';
                    div.appendChild(caret);
                    div.appendChild(document.createTextNode(val.slice(pos)));
                    cl.replaceWith(div);
                } else {
                    cl.textContent = val;
                }
            } else if (orig.type === 'checkbox' || orig.type === 'radio') {
                if (orig.checked) cl.setAttribute('checked', 'checked');
                else cl.removeAttribute('checked');
            } else {
                cl.setAttribute('value', orig.value || '');
            }
        }
        // 同步内部可滚动区域（如连接列表、节点横向公式）的滚动偏移，防止截帧滚回顶部
        const origScrolls = panel.querySelectorAll('.mm-connect-list, .mm-card-body, .mm-page-tabs');
        const cloneScrolls = clone.querySelectorAll('.mm-connect-list, .mm-card-body, .mm-page-tabs');
        for (let i = 0; i < origScrolls.length && i < cloneScrolls.length; i++) {
            const os = origScrolls[i];
            const csEl = cloneScrolls[i];
            if (os.scrollTop || os.scrollLeft) {
                const wrap = document.createElement('div');
                wrap.style.transform = `translate(${-os.scrollLeft}px, ${-os.scrollTop}px)`;
                while (csEl.firstChild) wrap.appendChild(csEl.firstChild);
                csEl.appendChild(wrap);
            }
        }
        // 移除非 data: 外部图片避免污染 canvas
        clone.querySelectorAll('img').forEach(img => {
            const src = img.getAttribute('src') || '';
            if (src && !src.startsWith('data:')) img.remove();
        });

        const bodyWrap = document.createElement('body');
        bodyWrap.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml');
        bodyWrap.className = document.body.className;
        bodyWrap.style.cssText = `margin:0;padding:0;width:${cssW}px;height:${cssH}px;overflow:hidden;background:transparent;`;
        const styleNode = document.createElement('style');
        styleNode.textContent = `${phosphorCss}\n${katexCss}\n${baseCss}`;
        bodyWrap.appendChild(styleNode);
        bodyWrap.appendChild(clone);

        const dprCap = Math.min(1.5, window.devicePixelRatio || 1);
        const maxSide = 1500;
        let snapW = Math.round(cssW * dprCap);
        let snapH = Math.round(cssH * dprCap);
        if (Math.max(snapW, snapH) > maxSide) {
            const r = maxSide / Math.max(snapW, snapH);
            snapW = Math.max(120, Math.round(snapW * r));
            snapH = Math.max(120, Math.round(snapH * r));
        }

        const svgMarkup = `<svg xmlns="http://www.w3.org/2000/svg" width="${snapW}" height="${snapH}" viewBox="0 0 ${cssW} ${cssH}" preserveAspectRatio="none"><foreignObject x="0" y="0" width="${cssW}" height="${cssH}">${new XMLSerializer().serializeToString(bodyWrap)}</foreignObject></svg>`;
        const canvas = document.createElement('canvas');
        canvas.width = snapW;
        canvas.height = snapH;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
            canvas.width = canvas.height = 0;
            return null;
        }
        try {
            const img = await loadSvgMarkupImage(svgMarkup);
            ctx.drawImage(img, 0, 0, snapW, snapH);
            const quality = options.quality || 0.8;
            let blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/webp', quality));
            if (!blob || blob.type !== 'image/webp') {
                blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
            }
            if (!blob) return null;
            return { blob, cssW, cssH, ctype: blob.type || 'image/webp' };
        } catch (err) {
            console.warn('思维导图副屏截帧失败:', err);
            return null;
        } finally {
            canvas.width = canvas.height = 0;
        }
    }

    async function pushMindmapFrame({ forceHttp = false, expectedEpoch = null, targetClient = '', targetScope = '' } = {}) {
        if (!phoneOnline || !phone?.id || !isMindmapAttachedOpen()) return;
        const myEpoch = expectedEpoch ?? sceneEpoch;
        if (myEpoch !== sceneEpoch) return;
        const mindmapActiveOnAny = (mirrorScene === 'mindmap' || serverScene === 'mindmap' || anyOnMindmap);
        if (!mindmapActiveOnAny && !forceHttp) return;
        if (mindmapCapturing) {
            mindmapDirtyWhileBusy = true;
            if (forceHttp) mindmapDirtyForceHttp = true;
            mindmapDirtyEpoch = myEpoch;
            return;
        }
        mindmapCapturing = true;
        try {
            const cap = await captureMindmapBlob();
            if (!cap || !phoneOnline || !phone?.id || myEpoch !== sceneEpoch) return;
            if (!forceHttp && !anyOnMindmap && mirrorScene !== 'mindmap' && serverScene !== 'mindmap') return;
            const available = getAvailableViews();
            const isPng = cap.ctype === 'image/png';
            const shouldSwitchScene = forceHttp || (!anyOnMindmap && serverScene !== 'mindmap') || !phone.isWsOpen();
            if (shouldSwitchScene) {
                const dataUrl = await blobToDataUrl(cap.blob);
                if (myEpoch !== sceneEpoch || !phoneOnline || !phone?.id) return;
                mirrorScene = 'mindmap';
                const payload = {
                    active: true,
                    kind: 'mindmap',
                    width: cap.cssW,
                    height: cap.cssH,
                    frameImage: dataUrl,
                    available
                };
                if (targetClient) payload.targetClient = targetClient;
                if (targetScope) payload.targetScope = targetScope;
                await phone.action('mirror_sync', payload);
            } else {
                const arr = new Uint8Array(await cap.blob.arrayBuffer());
                if (myEpoch !== sceneEpoch || !phoneOnline || !phone?.id || (!anyOnMindmap && serverScene !== 'mindmap')) return;
                const buf = packBinaryFrame(KIND_MINDMAP, isPng ? 2 : 0, ++mirrorFrameSeq, cap.cssW, cap.cssH, 0, arr);
                if (!phone.sendWsBinary(buf)) {
                    const dataUrl = await blobToDataUrl(cap.blob);
                    if (myEpoch !== sceneEpoch || !phoneOnline || !phone?.id) return;
                    const payload = {
                        active: true,
                        kind: 'mindmap',
                        width: cap.cssW,
                        height: cap.cssH,
                        frameImage: dataUrl,
                        available
                    };
                    if (targetClient) payload.targetClient = targetClient;
                    if (targetScope) payload.targetScope = targetScope;
                    await phone.action('mirror_sync', payload);
                }
            }
        } finally {
            mindmapCapturing = false;
            if (mindmapDirtyWhileBusy && mindmapDirtyEpoch === sceneEpoch) {
                const nextForce = mindmapDirtyForceHttp;
                const nextEpoch = mindmapDirtyEpoch;
                mindmapDirtyWhileBusy = false;
                mindmapDirtyForceHttp = false;
                mindmapDirtyEpoch = -1;
                if (nextForce) pushMindmapFrame({ forceHttp: true, expectedEpoch: nextEpoch });
                else scheduleMindmapPush(55);
            } else {
                mindmapDirtyWhileBusy = false;
                mindmapDirtyForceHttp = false;
                mindmapDirtyEpoch = -1;
            }
        }
    }

    function scheduleMindmapPush(delayMs = 55) {
        if (!phoneOnline || !isMindmapAttachedOpen()) return;
        if (mirrorScene !== 'mindmap' && serverScene !== 'mindmap' && !anyOnMindmap) return;
        if (mirrorSwitchingKind && mirrorSwitchingKind !== 'mindmap' && !anyOnMindmap) return;
        if (mindmapCaptureTimer) return;
        const myEpoch = sceneEpoch;
        mindmapCaptureTimer = setTimeout(() => {
            mindmapCaptureTimer = 0;
            if (myEpoch === sceneEpoch) pushMindmapFrame({ expectedEpoch: myEpoch });
        }, delayMs);
    }

    async function pushSidecarLiveFrame(pageNum, { expectedEpoch = null } = {}) {
        if (!phoneOnline || !phone?.id || typeof state === 'undefined' || !state.pdfDoc) return;
        if (state.handDrag?.isDragging || state.isZooming) return;
        const myEpoch = expectedEpoch ?? sceneEpoch;
        if (myEpoch !== sceneEpoch) return;
        const sidecarLiveOk = anyOnSidecar || (serverScene === 'sidecar' && !mirrorScene && !mirrorSwitchingKind);
        if (!sidecarLiveOk) return;
        if (!window.SidecarHandwriting?.isActive?.()) return;
        const targetPage = Math.max(1, Math.min(state.pdfDoc.numPages, Number(pageNum) || currentActivePdfPage() || 1));
        if (pdfLiveCapturing) {
            pdfLiveDirtyPage = targetPage;
            pdfLiveDirtyEpoch = myEpoch;
            return;
        }
        pdfLiveCapturing = true;
        try {
            const scPage = window.SidecarHandwriting.getActivePage?.() || targetPage;
            const withPdf = Boolean(window.SidecarHandwriting.getWithPdf?.());
            const cap = await window.SidecarHandwriting?.captureSnapshot?.(scPage, withPdf, {
                asBlob: true, quality: 0.75, maxPaperW: 1000
            });
            if (!cap || !phoneOnline || !phone?.id || !phone.isWsOpen() || myEpoch !== sceneEpoch || (!anyOnSidecar && serverScene !== 'sidecar')) return;
            const isPng = cap.ctype === 'image/png';
            const flags = (withPdf ? 1 : 0) | (isPng ? 2 : 0);
            const arr = new Uint8Array(await cap.blob.arrayBuffer());
            if (myEpoch !== sceneEpoch || (!anyOnSidecar && serverScene !== 'sidecar')) return;
            const buf = packBinaryFrame(KIND_SIDECAR, flags, ++mirrorFrameSeq, cap.width, cap.height, scPage, arr);
            phone.sendWsBinary(buf);
        } finally {
            pdfLiveCapturing = false;
            if (pdfLiveDirtyPage > 0 && pdfLiveDirtyEpoch === sceneEpoch && (anyOnSidecar || serverScene === 'sidecar') && !state.handDrag?.isDragging) {
                const next = pdfLiveDirtyPage;
                pdfLiveDirtyPage = 0;
                pdfLiveDirtyEpoch = -1;
                scheduleSidecarLivePush(next, 75);
            } else {
                pdfLiveDirtyPage = 0;
                pdfLiveDirtyEpoch = -1;
            }
        }
    }

    function scheduleSidecarLivePush(pageNum, delayMs = 75) {
        if (!phoneOnline || !extendedActive || (!anyOnSidecar && serverScene !== 'sidecar')) return;
        if (typeof state !== 'undefined' && (state.handDrag?.isDragging || state.isZooming)) return;
        if (!isMultiDevice() && (mirrorSwitchingKind || mirrorScene)) return;
        if (pdfLiveTimer) return;
        const myEpoch = sceneEpoch;
        pdfLiveTimer = setTimeout(() => {
            pdfLiveTimer = 0;
            if (myEpoch === sceneEpoch) pushSidecarLiveFrame(pageNum, { expectedEpoch: myEpoch });
        }, delayMs);
    }

    async function switchMobileView(targetView, { userInitiated = false, fromBoardYield = false, targetClient = '', targetScope = '' } = {}) {
        if (!phoneOnline || !phone?.id) return;
        const multi = isMultiDevice();
        const isExtClientTarget = !targetClient || targetClient === extendedTargetId;
        if (userInitiated && isExtClientTarget) {
            manualSwitchSinceYield = true;
            returnViewAfterFormula = '';
            if (['auto', 'mindmap', 'sidecar', 'board', 'formula'].includes(targetView)) {
                viewPref = targetView;
            }
        }
        const avail = getAvailableViews();
        let resolved = targetView === 'auto' ? resolveAutoView() : targetView;
        if (resolved === 'mindmap' && !isMindmapAttachedOpen()) resolved = avail[0] || 'board';
        if (resolved === 'sidecar' && !isSidecarVisible()) resolved = avail[0] || 'board';
        if (resolved === 'formula' && !isFormulaPhoneOpen()) resolved = 'board';

        const myEpoch = ++sceneEpoch;
        const mySwitchGen = ++mirrorSwitchGen;
        cancelPendingMirrorCaptures();

        const effTargetClient = targetClient || (multi && !targetScope ? extendedTargetId : '');
        const effTargetScope = targetScope || (multi && !effTargetClient ? 'extended' : '');

        if (resolved === 'mindmap') {
            // 多设备下切跨屏设备到导图时，绝不挂起另一台正在使用草稿本的手写设备！
            if (!multi) {
                window.SidecarHandwriting?.suspendForOtherScene?.();
            }
            mirrorScene = 'mindmap';
            mirrorSwitchingKind = 'mindmap';
            updateExtendedUI();
            try {
                await pushMindmapFrame({
                    forceHttp: true,
                    expectedEpoch: myEpoch,
                    targetClient: effTargetClient,
                    targetScope: effTargetScope
                });
            } finally {
                if (mirrorSwitchGen === mySwitchGen) mirrorSwitchingKind = '';
            }
        } else if (resolved === 'sidecar') {
            if (!multi || !anyOnMindmap) mirrorScene = '';
            mirrorSwitchingKind = '';
            const p = currentActivePdfPage() || 1;
            updateExtendedUI();
            if (window.SidecarHandwriting) {
                await window.SidecarHandwriting.activate(p, {
                    fromExtended: true,
                    targetClient: effTargetClient,
                    targetScope: effTargetScope,
                    expectedEpoch: myEpoch
                });
            }
            if (myEpoch === sceneEpoch) syncAvailableToServer(true);
        } else if (resolved === 'board' || resolved === 'formula' || !resolved) {
            if (!multi) {
                window.SidecarHandwriting?.suspendForOtherScene?.();
                mirrorScene = '';
            }
            mirrorSwitchingKind = 'board';
            const reqPurpose = resolved === 'formula'
                ? 'formula'
                : (fromBoardYield ? 'whiteboard' : (isFormulaPhoneOpen() && !isWhiteboardOpen() ? 'formula' : 'whiteboard'));
            updateExtendedUI();
            try {
                const payload = {
                    active: false,
                    purpose: reqPurpose,
                    available: avail
                };
                if (fromBoardYield && multi) {
                    payload.targetScope = 'non_extended';
                } else if (effTargetClient) {
                    payload.targetClient = effTargetClient;
                } else if (effTargetScope) {
                    payload.targetScope = effTargetScope;
                }
                await phone.action('mirror_sync', payload);
            } finally {
                if (mirrorSwitchGen === mySwitchGen) mirrorSwitchingKind = '';
            }
        }
        updateExtendedUI();
    }

    function resolveAutoView() {
        const multi = isMultiDevice();
        if (!multi && isFormulaPhoneOpen()) return 'formula';
        if (!multi && isWhiteboardOpen()) return 'board';
        const curExtScene = multi ? extendedScene : serverScene;
        if (curExtScene === 'sidecar' && isSidecarVisible()) return 'sidecar';
        if (curExtScene === 'mindmap' && isMindmapAttachedOpen()) return 'mindmap';
        if (window.SidecarHandwriting?.isActive?.() && isSidecarVisible()) return 'sidecar';
        if (isSidecarVisible() && !isMindmapAttachedOpen()) return 'sidecar';
        if (isMindmapAttachedOpen()) return 'mindmap';
        if (isSidecarVisible()) return 'sidecar';
        return 'board';
    }

    function isNonSidecarScene() {
        if (isMultiDevice() && anyOnSidecar) return false;
        if (mirrorScene === 'mindmap') return true;
        if (mirrorSwitchingKind === 'mindmap' || mirrorSwitchingKind === 'board') return true;
        if (serverScene === 'mindmap') return true;
        if (serverScene === 'board' && (viewPref === 'board' || viewPref === 'formula' || isFormulaPhoneOpen() || isWhiteboardOpen())) return true;
        return false;
    }

    function yieldToBoard(purpose = 'whiteboard') {
        if (isMultiDevice()) {
            // 多设备下打开公式框或独立白板：保持跨屏目标设备画面不动，只把非跨屏设备自动切去手写！
            if (!phoneOnline || !phone?.id) {
                updateExtendedUI();
                return;
            }
            switchMobileView(purpose === 'formula' ? 'formula' : 'board', {
                userInitiated: false,
                fromBoardYield: true,
                targetScope: 'non_extended'
            });
            return;
        }
        if (purpose === 'formula') {
            const cur = mirrorScene || (serverScene === 'mindmap' || serverScene === 'sidecar' ? serverScene : '');
            if (cur && !returnViewAfterFormula) returnViewAfterFormula = cur;
            manualSwitchSinceYield = false;
        } else {
            returnViewAfterFormula = '';
        }
        if (!phoneOnline || !phone?.id) {
            sceneEpoch++;
            mirrorScene = '';
            mirrorSwitchingKind = '';
            cancelPendingMirrorCaptures();
            updateExtendedUI();
            return;
        }
        switchMobileView(purpose === 'formula' ? 'formula' : 'board', { userInitiated: false, fromBoardYield: true });
    }

    function notifyBoardClosed(purpose = 'whiteboard') {
        if (isMultiDevice()) {
            syncAvailableToServer(true);
            updateExtendedUI();
            return;
        }
        const restoreTarget = (purpose === 'formula' && returnViewAfterFormula && !manualSwitchSinceYield && !isWhiteboardOpen())
            ? returnViewAfterFormula
            : '';
        if (purpose === 'formula') {
            returnViewAfterFormula = '';
            manualSwitchSinceYield = false;
        }
        if (restoreTarget && phoneOnline && phone?.id) {
            switchMobileView(restoreTarget, { userInitiated: false });
            return;
        }
        syncAvailableToServer(true);
        updateExtendedUI();
    }

    function onSidecarExplicitActivate(userExplicit = true) {
        if (isMultiDevice() && anyOnMindmap) {
            // 多设备下有设备仍在看导图时，激活草稿本不清空导图镜像流
            returnViewAfterFormula = '';
            updateExtendedUI();
            return;
        }
        if (userExplicit) sceneEpoch++;
        mirrorScene = '';
        mirrorSwitchingKind = '';
        returnViewAfterFormula = '';
        manualSwitchSinceYield = true;
        cancelPendingMirrorCaptures();
        if (userExplicit) viewPref = 'sidecar';
        updateExtendedUI();
    }

    function syncAvailableToServer(force = false) {
        if (!phone?.id || !phoneOnline) return;
        const avail = getAvailableViews();
        const key = `${avail.join(',')}|${extendedActive ? 1 : 0}|${viewPref}`;
        if (!force && key === lastAvailableKey) return;
        lastAvailableKey = key;
        phone.action('extended_state', {
            active: extendedActive,
            view: viewPref,
            available: avail
        });
    }

    // ---------- 通用屏幕外 DOM 命中检测 ----------
    function isBoxVisible(el) {
        if (!el || el.nodeType !== 1) return false;
        if (el.hidden || el.id === 'extended-virtual-cursor') return false;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false;
        return cs;
    }

    function hitTestSubtree(root, x, y) {
        const cs = isBoxVisible(root);
        if (!cs) return null;
        const rect = root.getBoundingClientRect();
        const clips = cs.overflow === 'hidden' || cs.overflow === 'auto' || cs.overflow === 'scroll' || cs.overflow === 'clip'
            || cs.overflowX === 'hidden' || cs.overflowX === 'auto' || cs.overflowX === 'scroll' || cs.overflowX === 'clip'
            || cs.overflowY === 'hidden' || cs.overflowY === 'auto' || cs.overflowY === 'scroll' || cs.overflowY === 'clip';
        const inside = (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom);
        if (clips && !inside) return null;

        const children = root.children;
        if (children && children.length > 0) {
            // 仅当子元素有显式 z-index 时按层叠序遍历，否则直接按逆 DOM 序（零分配快路径）
            let hasZ = false;
            const list = [];
            for (let i = 0; i < children.length; i++) {
                const ch = children[i];
                if (ch.hidden || ch.id === 'extended-virtual-cursor') continue;
                const zRaw = ch.style?.zIndex;
                const z = (zRaw && zRaw !== 'auto') ? (parseInt(zRaw, 10) || 0) : 0;
                if (z !== 0) hasZ = true;
                list.push({ el: ch, z, idx: i });
            }
            if (hasZ) {
                list.sort((a, b) => (b.z - a.z) || (b.idx - a.idx));
            } else {
                list.reverse();
            }
            for (let i = 0; i < list.length; i++) {
                const hit = hitTestSubtree(list[i].el, x, y);
                if (hit) return hit;
            }
        }
        if (inside && cs.pointerEvents !== 'none') return root;
        return null;
    }

    function elementFromExtendedPoint(x, y) {
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        if (x >= 0 && x < vw && y >= 0 && y < vh) {
            const nativeHit = document.elementFromPoint(x, y);
            if (nativeHit) return nativeHit;
        }

        // 1. 优先命中贴附式思维导图面板（当光标移出左边界进入附屏导图时）
        if (isMindmapAttachedOpen()) {
            const mmPanel = window.MindMap?.getPanelElement?.() || document.getElementById('mindmap-panel');
            if (mmPanel && !mmPanel.classList.contains('hidden')) {
                const r = mmPanel.getBoundingClientRect();
                if (x >= r.left - 4 && x <= r.right + 4 && y >= r.top && y <= r.bottom) {
                    // 按精确视觉层级顺序检测：调宽把手 -> 底部操作台 -> 顶部工具栏 -> 主视口
                    for (const sel of ['#mindmap-resizer', '#mm-command-dock', '#mindmap-toolbar', '#mindmap-viewport']) {
                        const sub = mmPanel.querySelector(sel);
                        if (!sub) continue;
                        const hit = hitTestSubtree(sub, x, y);
                        if (hit) return hit;
                    }
                    return mmPanel;
                }
            }
        }

        // 2. 命中已挂载 PDF 页面及其右侧无界草稿本扩展区
        const showSidecar = document.body.classList.contains('show-sidecars');
        const wrappers = document.querySelectorAll('#pages-container .page-wrapper');
        for (const wrapper of wrappers) {
            const wr = wrapper.getBoundingClientRect();
            const extRight = showSidecar ? (wr.right + wr.width) : wr.right;
            if (x < wr.left || x > extRight || y < wr.top || y > wr.bottom) continue;

            // 层叠顺序（由高到低）：草稿手写工具/框选层 -> 批注层 -> 链接层 -> 文本层 -> 草稿底纸 -> 页面容器
            const layerSelectors = [
                '.sidecar-hw-layer',
                '.annotation-layer',
                '.link-layer',
                '.pdf-text-viewport',
                '.sidecar-bg'
            ];
            for (const sel of layerSelectors) {
                const layer = wrapper.querySelector(sel);
                if (!layer) continue;
                const hit = hitTestSubtree(layer, x, y);
                if (hit) return hit;
            }
            return wrapper;
        }

        // 3. 兜底返回主阅读器容器
        return document.getElementById('viewer-container') || document.body;
    }

    // ---------- 文本光标定位（兼容屏幕内与屏幕外 PDF 文本划选高亮） ----------
    function caretPointAt(target, x, y) {
        if (x >= 0 && x < window.innerWidth && y >= 0 && y < window.innerHeight) {
            if (typeof document.caretRangeFromPoint === 'function') {
                const r = document.caretRangeFromPoint(x, y);
                if (r?.startContainer) return { node: r.startContainer, offset: r.startOffset };
            }
            if (typeof document.caretPositionFromPoint === 'function') {
                const pos = document.caretPositionFromPoint(x, y);
                if (pos?.offsetNode) return { node: pos.offsetNode, offset: pos.offset };
            }
        }
        // 屏幕外二分定位文本节点内最接近 (x, y) 的字符偏移（严格限定在可划选正文容器内，不误遍历按钮标签）
        const textScope = target?.closest?.('.textLayer span, .textLayer, #ds-chat-panel .ds-msg-body, #dict-panel, #note-preview, .text-annotation')
            || target?.querySelector?.('.textLayer')
            || null;
        if (!textScope) return null;
        const walker = document.createTreeWalker(textScope, NodeFilter.SHOW_TEXT);
        let bestNode = null;
        let bestDist = Infinity;
        let n;
        const range = document.createRange();
        while ((n = walker.nextNode())) {
            if (!n.nodeValue) continue;
            range.selectNodeContents(n);
            const r = range.getBoundingClientRect();
            if (r.width <= 0 && r.height <= 0) continue;
            const dx = x < r.left ? (r.left - x) : (x > r.right ? x - r.right : 0);
            const dy = y < r.top ? (r.top - y) : (y > r.bottom ? y - r.bottom : 0);
            const d = dx * dx + dy * dy * 4;
            if (d < bestDist) {
                bestDist = d;
                bestNode = n;
                if (d === 0) break;
            }
        }
        if (!bestNode) return null;
        const len = bestNode.nodeValue.length;
        let lo = 0, hi = len;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            range.setStart(bestNode, mid);
            range.setEnd(bestNode, Math.min(len, mid + 1));
            const cr = range.getBoundingClientRect();
            if (x < (cr.left + cr.right) / 2) hi = mid;
            else lo = mid + 1;
        }
        return { node: bestNode, offset: Math.max(0, Math.min(len, lo)) };
    }

    // ---------- 输入框内点击定位光标与拖拽选字（Pointer Lock 合成事件补偿） ----------
    function isSelectableTextInput(el) {
        if (!el || el.nodeType !== 1 || el.disabled) return false;
        if (el.tagName === 'TEXTAREA') return true;
        if (el.tagName === 'INPUT') {
            const t = (el.type || 'text').toLowerCase();
            return ['text', 'search', 'url', 'tel', 'password'].includes(t);
        }
        return false;
    }

    function textareaOffsetAtPoint(el, clientX, clientY) {
        const value = String(el.value || '');
        const len = value.length;
        if (!len) return 0;
        const rect = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        const isTextarea = el.tagName === 'TEXTAREA';
        const borderLeft = parseFloat(cs.borderLeftWidth) || 0;
        const borderTop = parseFloat(cs.borderTopWidth) || 0;
        if (!cachedTextareaMirror || !cachedTextareaMirror.isConnected) {
            cachedTextareaMirror = document.createElement('div');
            cachedTextareaMirror.setAttribute('aria-hidden', 'true');
            document.body.appendChild(cachedTextareaMirror);
        }
        const mirror = cachedTextareaMirror;
        mirror.style.cssText = [
            'position:fixed',
            'visibility:hidden',
            'pointer-events:none',
            'box-sizing:border-box',
            'overflow:hidden',
            'margin:0',
            'border:0',
            `left:${rect.left + borderLeft - el.scrollLeft}px`,
            `top:${rect.top + borderTop - el.scrollTop}px`,
            `width:${el.clientWidth}px`,
            isTextarea ? 'white-space:pre-wrap;overflow-wrap:break-word;word-break:break-word;' : 'white-space:pre;'
        ].join(';');
        for (const prop of [
            'font', 'fontFamily', 'fontSize', 'fontWeight', 'fontStyle',
            'lineHeight', 'letterSpacing', 'wordSpacing', 'textIndent', 'tabSize',
            'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'direction'
        ]) {
            mirror.style[prop] = cs[prop];
        }
        const textNode = document.createTextNode(value + '\u200b');
        mirror.replaceChildren(textNode);
        try {
            const range = document.createRange();
            const rectAt = i => {
                range.setStart(textNode, i);
                range.setEnd(textNode, Math.min(len + 1, i + 1));
                const r = range.getBoundingClientRect();
                if (r.height > 0 || r.width > 0) return r;
                const rects = range.getClientRects();
                return rects[0] || r;
            };
            let lo = 0, hi = len;
            while (lo < hi) {
                const mid = (lo + hi) >> 1;
                const r = rectAt(mid);
                if (r.bottom < clientY) lo = mid + 1;
                else hi = mid;
            }
            const targetLineY = rectAt(Math.min(lo, len)).top;
            let start = lo;
            while (start > 0 && lo - start < 400) {
                const r = rectAt(start - 1);
                if (r.bottom < targetLineY - 2 && r.top < clientY - 2) break;
                start--;
            }
            let end = lo;
            while (end < len && end - lo < 400) {
                const r = rectAt(end);
                if (r.top > Math.max(clientY, targetLineY) + Math.max(16, r.height * 1.2)) break;
                end++;
            }
            let bestIdx = len;
            let bestScore = Infinity;
            for (let i = start; i <= end; i++) {
                const r = rectAt(i);
                const dy = clientY < r.top ? (r.top - clientY) : (clientY > r.bottom ? (clientY - r.bottom) : 0);
                const leftDist = Math.abs(clientX - r.left);
                const leftScore = dy * dy * 25 + leftDist * leftDist;
                if (leftScore < bestScore) {
                    bestScore = leftScore;
                    bestIdx = i;
                }
                if (i < len && value[i] !== '\n' && r.width > 0) {
                    const rightDist = Math.abs(clientX - r.right);
                    const rightScore = dy * dy * 25 + rightDist * rightDist;
                    if (rightScore < bestScore) {
                        bestScore = rightScore;
                        bestIdx = i + 1;
                    }
                }
            }
            return Math.max(0, Math.min(len, bestIdx));
        } finally {
            mirror.textContent = '';
        }
    }

    function selectWordAtOffset(el, idx) {
        const val = String(el.value || '');
        if (!val.length) return;
        const isWord = ch => /[\w\u4e00-\u9fff]/.test(ch);
        let pos = Math.max(0, Math.min(idx, val.length - 1));
        if (!isWord(val[pos]) && pos > 0 && isWord(val[pos - 1])) pos--;
        if (!isWord(val[pos])) {
            el.setSelectionRange(pos, Math.min(val.length, pos + 1));
            return;
        }
        let s = pos, e = pos + 1;
        while (s > 0 && isWord(val[s - 1])) s--;
        while (e < val.length && isWord(val[e])) e++;
        el.setSelectionRange(s, e);
    }

    // ---------- 计算扩展虚拟空间边界（带轻量缓存，避免每帧 mousemove 触发布局回流） ----------
    function invalidateBoundsCache() {
        cachedBounds = null;
        cachedBoundsAt = 0;
    }

    function computeVirtualBounds() {
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        let minX = 0, maxX = vw, minY = 0, maxY = vh;
        let mmRect = null;
        let pdfRect = null;
        let scPdfRect = null;

        if (isMindmapAttachedOpen()) {
            const mmPanel = window.MindMap?.getPanelElement?.() || document.getElementById('mindmap-panel');
            if (mmPanel && !mmPanel.classList.contains('hidden')) {
                const r = mmPanel.getBoundingClientRect();
                if (r.width > 0 && r.height > 0) {
                    mmRect = r;
                    minX = Math.min(minX, r.left);
                    maxX = Math.max(maxX, r.right);
                }
            }
        }

        const showSidecar = document.body.classList.contains('show-sidecars');
        const pageNum = currentActivePdfPage();
        const scPage = window.SidecarHandwriting?.getActivePage?.() || pageNum;
        const wrappers = document.querySelectorAll('#pages-container .page-wrapper');
        for (const wrapper of wrappers) {
            const wr = wrapper.getBoundingClientRect();
            if (!(wr.width > 0 && wr.height > 0)) continue;
            const pNum = Number(wrapper.dataset.pageNum) || 0;
            if (pNum === pageNum || !pdfRect) pdfRect = wr;
            if (pNum === scPage) scPdfRect = wr;
            // 仅把当前视口附近已挂载页面的横向范围计入虚拟边界，兼容混合横竖页 PDF
            if (wr.bottom >= -200 && wr.top <= vh + 200) {
                minX = Math.min(minX, wr.left);
                maxX = Math.max(maxX, showSidecar ? (wr.right + wr.width) : wr.right);
            }
        }
        if (pdfRect) {
            minX = Math.min(minX, pdfRect.left);
            maxX = Math.max(maxX, showSidecar ? (pdfRect.right + pdfRect.width) : pdfRect.right);
        }

        return { vw, vh, minX, maxX, minY, maxY, mmRect, pdfRect, scPdfRect, pageNum, scPage };
    }

    function getCachedVirtualBounds(force = false) {
        const now = performance.now();
        if (!force && cachedBounds && (now - cachedBoundsAt) < 120) {
            return cachedBounds;
        }
        cachedBounds = computeVirtualBounds();
        cachedBoundsAt = now;
        return cachedBounds;
    }

    function clampVirtualPosition(nextX, nextY, useCache = false) {
        const b = useCache ? getCachedVirtualBounds(false) : getCachedVirtualBounds(true);
        const cx = Math.max(b.minX, Math.min(b.maxX, nextX));
        let yMin = 0, yMax = b.vh;
        if (cx < 0 || cx >= b.vw) {
            // 离屏时严格夹紧在对应离屏目标的真实垂直区间内，杜绝工具栏顶部双端不可见死区
            if (b.mmRect && cx >= b.mmRect.left - 4 && cx <= b.mmRect.right + 4) {
                yMin = b.mmRect.top;
                yMax = b.mmRect.bottom;
            } else if (b.scPdfRect || b.pdfRect) {
                const pr = b.scPdfRect || b.pdfRect;
                yMin = pr.top;
                yMax = pr.bottom;
            }
        }
        const cy = Math.max(yMin, Math.min(yMax, nextY));
        return { x: cx, y: cy, bounds: b };
    }

    // ---------- PC 端虚拟光标渲染 ----------
    function ensurePcCursorEl() {
        if (pcCursorEl && pcCursorEl.isConnected) return pcCursorEl;
        pcCursorEl = document.createElement('div');
        pcCursorEl.id = 'extended-virtual-cursor';
        pcCursorEl.setAttribute('aria-hidden', 'true');
        pcCursorEl.hidden = true;
        document.body.appendChild(pcCursorEl);
        return pcCursorEl;
    }

    function computeEffectiveCursor(target, allowCache = false) {
        const dragging = typeof state !== 'undefined' && Boolean(state.handDrag?.isDragging);
        if (dragging) return 'grabbing';
        const handTool = typeof state !== 'undefined' && Boolean(state.isHandToolActive || state.handDrag?.isSpaceDown);
        const handKey = handTool ? '1' : '0';
        const dynamicTarget = Boolean(target?.classList?.contains?.('text-annotation') || target?.closest?.('.text-annotation'));
        if (allowCache && !dynamicTarget && target === cachedCursorTarget && handKey === cachedCursorHandKey) {
            return cachedCursorShape;
        }
        let shape = 'default';
        if (handTool && target?.closest?.('#viewer-container') && !target.closest('#page-hud') && !target.closest('#mindmap-toolbar')) {
            shape = 'grab';
        } else if (target && target.nodeType === 1) {
            const raw = getComputedStyle(target).cursor || 'default';
            shape = normalizeCursorName(raw);
        }
        cachedCursorTarget = target;
        cachedCursorHandKey = handKey;
        cachedCursorShape = shape;
        return shape;
    }

    function renderPcVirtualCursor(cursorName) {
        const el = ensurePcCursorEl();
        if (!extendedActive) {
            if (!el.hidden) el.hidden = true;
            return;
        }
        const shapeKey = normalizeCursorName(cursorName);
        const shape = CURSOR_SHAPES[shapeKey] || CURSOR_SHAPES.default;
        if (pcCursorLastShape !== shapeKey) {
            pcCursorLastShape = shapeKey;
            el.innerHTML = shape.svg;
        }
        const onPcScreen = (vx >= -24 && vx <= window.innerWidth + 24 && vy >= -24 && vy <= window.innerHeight + 24);
        if (el.hidden !== !onPcScreen) el.hidden = !onPcScreen;
        if (onPcScreen) {
            // 对齐物理像素网格，消除 125%/150% HiDPI 缩放下的亚像素发虚与漂浮感
            const dpr = window.devicePixelRatio || 1;
            const px = Math.round((vx - shape.hx) * dpr) / dpr;
            const py = Math.round((vy - shape.hy) * dpr) / dpr;
            el.style.transform = `translate3d(${px}px, ${py}px, 0)`;
        }
    }

    // ---------- 映射 (vx, vy) 至移动副屏世界坐标并 60fps 推送 ----------
    function mapPointToTarget(px, py, targetKind, ctx) {
        if (targetKind === 'mindmap' && ctx.mmRect) {
            return [Math.round((px - ctx.mmRect.left) * 10) / 10, Math.round((py - ctx.mmRect.top) * 10) / 10];
        }
        if (targetKind === 'sidecar' && ctx.wr) {
            return [
                Math.round((((px - ctx.wr.left) / ctx.wr.width - 1) * ctx.worldW) * 10) / 10,
                Math.round((((py - ctx.wr.top) / ctx.wr.height) * ctx.worldH) * 10) / 10
            ];
        }
        return null;
    }

    function buildMobileDragOverlay(targetKind, ctx) {
        const down = virtualButtons !== 0;
        if (typeof state !== 'undefined' && state.handDrag?.isDragging) return null;
        // 1. 正在画矢量标注（区分箭头/直线/矩形/大括号/自由高亮，避免全部画成箭头）
        if (targetKind === 'sidecar' && typeof state !== 'undefined' && state.drawingArrow?.isDrawing && state.drawingArrow.pageWrapper) {
            const ar = state.drawingArrow.pageWrapper.getBoundingClientRect();
            const startClientX = ar.left + (state.drawingArrow.startX || 0);
            const startClientY = ar.top + (state.drawingArrow.startY || 0);
            const sp = mapPointToTarget(startClientX, startClientY, targetKind, ctx);
            if (sp) {
                const rawTool = String(state.currentTool || state.drawingArrow.type || 'arrow');
                const kind = rawTool.includes('rect')
                    ? 'rect'
                    : (rawTool.includes('brace') || rawTool.includes('parenthesis'))
                        ? 'brace'
                        : rawTool.includes('highlight')
                            ? 'highlight'
                            : rawTool.includes('line')
                                ? 'line'
                                : 'arrow';
                return { kind, sx: sp[0], sy: sp[1], color: state.currentColor || '#2563eb' };
            }
        }
        // 2. 正在拖动文本批注块
        if (targetKind === 'sidecar' && typeof state !== 'undefined' && state.draggingText?.isDragging) {
            const dragEl = document.querySelector('.text-annotation.dragging');
            if (dragEl && downInfo) {
                const dr = dragEl.getBoundingClientRect();
                const p0 = mapPointToTarget(dr.left, dr.top, targetKind, ctx);
                const p1 = mapPointToTarget(dr.right, dr.bottom, targetKind, ctx);
                const sp = mapPointToTarget(downInfo.x, downInfo.y, targetKind, ctx);
                if (p0 && p1 && sp) {
                    return {
                        kind: 'box',
                        sx: sp[0],
                        sy: sp[1],
                        box: [p0[0], p0[1], Math.max(8, Math.round((p1[0] - p0[0]) * 10) / 10), Math.max(8, Math.round((p1[1] - p0[1]) * 10) / 10)]
                    };
                }
            }
        }
        if (!down || !downInfo) return null;
        // 3. 文本层划选高亮
        if (activeTextSelection) {
            const sp = mapPointToTarget(downInfo.x, downInfo.y, targetKind, ctx);
            if (sp) return { kind: 'select', sx: sp[0], sy: sp[1] };
        }
        // 4. 通用拖拽（导图画布平移、拖动滑块/调宽条等）
        if (Math.hypot(vx - downInfo.x, vy - downInfo.y) >= 6) {
            const sp = mapPointToTarget(downInfo.x, downInfo.y, targetKind, ctx);
            if (sp) {
                return { kind: targetKind === 'mindmap' ? 'pan' : 'generic', sx: sp[0], sy: sp[1] };
            }
        }
        return null;
    }

    function getActiveDownButton() {
        if (virtualButtons & 1) return 0;
        if (virtualButtons & 2) return 2;
        if (virtualButtons & 4) return 1;
        return 0;
    }

    function computeMobileCursorPayload(cursorName) {
        if (!extendedActive || !phoneOnline) {
            return { visible: false, target: '', x: 0, y: 0, cursor: 'default', down: false, button: 0, drag: null, page: 0 };
        }
        const b = getCachedVirtualBounds(false);
        const down = virtualButtons !== 0;
        const button = down ? getActiveDownButton() : 0;
        const multi = isMultiDevice();
        const curExtScene = multi ? extendedScene : serverScene;

        // 1. 自动模式下，仅当光标在有效垂直范围内移出左/右边缘并停留 >=100ms（或正在拖拽）才自动切屏，防划过滚动条误触
        if (viewPref === 'auto' && (multi || (!isFormulaPhoneOpen() && !isWhiteboardOpen())) && !(typeof state !== 'undefined' && state.handDrag?.isDragging)) {
            const now = performance.now();
            let wantSide = '';
            if (vx < 0 && b.mmRect && vx >= b.mmRect.left && vx <= b.mmRect.right
                && vy >= b.mmRect.top && vy <= b.mmRect.bottom && curExtScene !== 'mindmap') {
                wantSide = 'mindmap';
            } else if (vx >= b.vw && (b.scPdfRect || b.pdfRect) && document.body.classList.contains('show-sidecars')) {
                const pr = b.scPdfRect || b.pdfRect;
                if (vx > pr.right && vx <= pr.right + pr.width && vy >= pr.top && vy <= pr.bottom && curExtScene !== 'sidecar') {
                    wantSide = 'sidecar';
                }
            }
            if (!wantSide) {
                edgeDwellSide = '';
                edgeDwellSince = 0;
            } else {
                if (edgeDwellSide !== wantSide) {
                    edgeDwellSide = wantSide;
                    edgeDwellSince = now;
                }
                const dwellReady = down || virtualOnlyMode || (now - edgeDwellSince >= 100);
                if (dwellReady && now - lastAutoSwitchAt > 450) {
                    lastAutoSwitchAt = now;
                    edgeDwellSide = '';
                    edgeDwellSince = 0;
                    switchMobileView(wantSide, { targetClient: extendedTargetId, targetScope: 'extended' });
                }
            }
        } else {
            edgeDwellSide = '';
            edgeDwellSince = 0;
        }

        // 2. 按跨屏目标设备当前展示的场景计算精确世界坐标 + 拖拽叠加元数据
        if (curExtScene === 'mindmap' || (!multi && mirrorScene === 'mindmap')) {
            if (b.mmRect && b.mmRect.width > 0 && b.mmRect.height > 0) {
                const mx = vx - b.mmRect.left;
                const my = vy - b.mmRect.top;
                const inside = mx >= -6 && mx <= b.mmRect.width + 6 && my >= -6 && my <= b.mmRect.height + 6;
                const drag = inside ? buildMobileDragOverlay('mindmap', { mmRect: b.mmRect }) : null;
                return {
                    visible: inside,
                    target: 'mindmap',
                    x: Math.round(mx * 10) / 10,
                    y: Math.round(my * 10) / 10,
                    cursor: cursorName,
                    down,
                    button,
                    drag,
                    page: 0
                };
            }
        }

        if (curExtScene === 'sidecar') {
            const scPage = b.scPage || b.pageNum;
            const wr = b.scPdfRect || (scPage === b.pageNum ? b.pdfRect : null);
            if (wr && wr.width > 0 && wr.height > 0) {
                const dim = state.pageDimensions?.[scPage - 1] || { width: 595, height: 842 };
                const worldW = 1000;
                const worldH = Math.max(200, Math.min(4000, Math.round(worldW * (dim.height / Math.max(1, dim.width)))));
                const wx = ((vx - wr.left) / wr.width - 1) * worldW;
                const wy = ((vy - wr.top) / wr.height) * worldH;
                const withPdf = Boolean(window.SidecarHandwriting?.getWithPdf?.());
                const minWx = withPdf ? (-worldW - 15) : -15;
                const inside = wx >= minWx && wx <= worldW + 15 && wy >= -15 && wy <= worldH + 15;
                const drag = inside ? buildMobileDragOverlay('sidecar', { wr, worldW, worldH }) : null;
                return {
                    visible: inside,
                    target: 'sidecar',
                    x: Math.round(wx * 10) / 10,
                    y: Math.round(wy * 10) / 10,
                    cursor: cursorName,
                    down,
                    button,
                    drag,
                    page: scPage
                };
            }
        }

        // 3. 白板 / 公式场景：悬停在桌面独立白板或公式手机画板预览区时，将光标精确联动指示到移动端对应世界坐标
        if (curExtScene === 'board' && typeof window.PhoneHandwriting?.clientToBoardPoint === 'function') {
            const wbPanel = document.getElementById('handwriting-whiteboard');
            const wbPairing = document.getElementById('whiteboard-pairing');
            const wbPad = document.getElementById('whiteboard-pad');
            if (wbPanel && !wbPanel.hidden && !wbPanel.classList.contains('collapsed') && wbPairing?.hidden && wbPad) {
                const pt = window.PhoneHandwriting.clientToBoardPoint(wbPad, vx, vy);
                if (pt) {
                    return {
                        visible: true,
                        target: 'board',
                        x: pt.x,
                        y: pt.y,
                        cursor: cursorName,
                        down,
                        button,
                        drag: null,
                        page: 0
                    };
                }
            }
            const fPanel = document.getElementById('formula-input-panel');
            const fPairing = document.getElementById('formula-phone-pairing');
            const fPad = document.getElementById('formula-phone-pad');
            if (fPanel && !fPanel.hidden && fPairing?.hidden && fPad) {
                const pt = window.PhoneHandwriting.clientToBoardPoint(fPad, vx, vy);
                if (pt) {
                    return {
                        visible: true,
                        target: 'board',
                        x: pt.x,
                        y: pt.y,
                        cursor: cursorName,
                        down,
                        button,
                        drag: null,
                        page: 0
                    };
                }
            }
        }

        return { visible: false, target: '', x: 0, y: 0, cursor: cursorName, down, button, drag: null, page: 0 };
    }

    function sendCursorNow(force = false) {
        if (!phone?.id) return;
        const now = performance.now();
        lastCursorAttemptAt = now;
        const payload = computeMobileCursorPayload(lastEffectiveCursor);
        const dragKey = payload.drag
            ? `${payload.drag.kind}:${payload.drag.sx},${payload.drag.sy}:${payload.drag.box ? payload.drag.box.join(',') : ''}`
            : '';
        const key = payload.visible
            ? `${payload.target}|${payload.page}|${payload.x}|${payload.y}|${payload.cursor}|${payload.down ? 1 : 0}|${payload.button}|${dragKey}`
            : 'hidden';
        if (!force && key === lastCursorSentKey) return;
        lastCursorSentKey = key;
        const clientSeq = ++cursorClientSeq;
        const msg = { type: 'pc_cursor', clientSeq, ...payload };
        if (phone.sendWsJson(msg)) {
            return;
        }
        // HTTP 兜底（单飞限频 120ms，关键显隐/按键变更立即发，避免并发风暴与乱序倒跳）
        if ((force || now - lastCursorHttpAt >= 120) && (!cursorHttpInFlight || force)) {
            lastCursorHttpAt = now;
            cursorHttpInFlight = true;
            Promise.resolve(phone.action('pc_cursor', { cursor: { clientSeq, ...payload } })).finally(() => {
                cursorHttpInFlight = false;
            });
        }
    }

    function scheduleCursorSend(immediate = false) {
        if (immediate) {
            if (cursorSendRaf) { cancelAnimationFrame(cursorSendRaf); cursorSendRaf = 0; }
            sendCursorNow(false);
            return;
        }
        if (cursorSendRaf) return;
        cursorSendRaf = requestAnimationFrame(() => {
            cursorSendRaf = 0;
            sendCursorNow(false);
        });
    }

    // ---------- 虚拟悬停、工具栏悬停提示与合成事件派发 ----------
    const EXT_HOVER_MATCH = [
        'button', 'a', '[role="button"]', '.group', '.split-wings-control',
        '.tool-btn', '.color-btn', '#custom-color-wrapper', '#zoom-slider-wrapper',
        '.quick-folder-btn', '.marker-select-btn', '.sidebar-item', '.outline-item',
        '.mm-card', '.mm-tool-btn', '.mm-dock-btn', '.mm-page-tab', '.mm-connect-row',
        '.sidecar-hw-dock', '.sidecar-hw-trigger'
    ].join(', ');

    function hideHoverTooltip() {
        clearTimeout(hoverTooltipTimer);
        hoverTooltipTimer = 0;
        hoverTooltipSource = null;
        if (hoverTooltipEl) hoverTooltipEl.hidden = true;
    }

    function scheduleHoverTooltip(target) {
        clearTimeout(hoverTooltipTimer);
        hoverTooltipTimer = 0;
        if (!extendedActive || virtualButtons !== 0 || vx < 0 || vx >= window.innerWidth || vy < 0 || vy >= window.innerHeight) {
            hideHoverTooltip();
            return;
        }
        const tipEl = target?.closest?.('[title]');
        const text = tipEl?.getAttribute?.('title')?.trim() || '';
        if (!text || !tipEl.closest?.('#main-toolbar, #sidebar, #page-hud, #mindmap-toolbar, #mm-command-dock, #sidecar-hw-dock')) {
            hideHoverTooltip();
            return;
        }
        if (tipEl === hoverTooltipSource && hoverTooltipEl && !hoverTooltipEl.hidden) return;
        if (hoverTooltipEl) hoverTooltipEl.hidden = true;
        hoverTooltipSource = tipEl;
        hoverTooltipTimer = setTimeout(() => {
            hoverTooltipTimer = 0;
            if (!extendedActive || virtualButtons !== 0 || hoverTooltipSource !== tipEl || !tipEl.isConnected) return;
            if (!hoverTooltipEl) {
                hoverTooltipEl = document.createElement('div');
                hoverTooltipEl.id = 'extended-hover-tooltip';
                hoverTooltipEl.setAttribute('role', 'tooltip');
                hoverTooltipEl.hidden = true;
                document.body.appendChild(hoverTooltipEl);
            }
            hoverTooltipEl.textContent = text;
            hoverTooltipEl.hidden = false;
            const tr = tipEl.getBoundingClientRect();
            const tw = hoverTooltipEl.offsetWidth || 120;
            const th = hoverTooltipEl.offsetHeight || 24;
            const left = Math.max(8, Math.min(window.innerWidth - tw - 8, tr.left + tr.width / 2 - tw / 2));
            const below = tr.bottom + 8;
            const top = (below + th <= window.innerHeight - 8) ? below : Math.max(8, tr.top - th - 8);
            hoverTooltipEl.style.transform = `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0)`;
        }, 420);
    }

    function clearVirtualHover() {
        hideHoverTooltip();
        for (const el of hoverClassEls) el.classList?.remove('ext-hover');
        hoverClassEls = [];
        hoveredEl = null;
    }

    function updateVirtualHover(nextTarget, mods) {
        if (nextTarget === hoveredEl) return;
        const prev = hoveredEl;
        hoveredEl = nextTarget;

        // 更新 .ext-hover 供顶部工具栏、侧栏、导图与下拉菜单完整还原悬停反馈
        const nextHoverChain = [];
        let cur = nextTarget;
        while (cur && cur.nodeType === 1 && cur !== document.documentElement) {
            if (cur.matches?.(EXT_HOVER_MATCH)) {
                nextHoverChain.push(cur);
            }
            cur = cur.parentElement;
        }
        const nextSet = new Set(nextHoverChain);
        for (const el of hoverClassEls) {
            if (!nextSet.has(el)) el.classList?.remove('ext-hover');
        }
        for (const el of nextHoverChain) el.classList?.add('ext-hover');
        hoverClassEls = nextHoverChain;
        scheduleHoverTooltip(nextTarget);

        const baseInit = {
            bubbles: true, cancelable: true, view: window,
            clientX: vx, clientY: vy, screenX: vx, screenY: vy,
            buttons: virtualButtons, ...mods
        };
        if (prev && prev.isConnected) {
            const outEvt = new MouseEvent('mouseout', { ...baseInit, relatedTarget: nextTarget || null });
            syntheticEvents.add(outEvt);
            prev.dispatchEvent(outEvt);

            // 按 DOM 祖先链触发不冒泡的 mouseleave
            let p = prev;
            while (p && p.nodeType === 1 && (!nextTarget || !p.contains(nextTarget))) {
                const leaveEvt = new MouseEvent('mouseleave', { ...baseInit, bubbles: false, cancelable: false, relatedTarget: nextTarget || null });
                syntheticEvents.add(leaveEvt);
                p.dispatchEvent(leaveEvt);
                p = p.parentElement;
            }
        }
        if (nextTarget && nextTarget.isConnected) {
            const overEvt = new MouseEvent('mouseover', { ...baseInit, relatedTarget: prev || null });
            syntheticEvents.add(overEvt);
            nextTarget.dispatchEvent(overEvt);

            const entered = [];
            let p = nextTarget;
            while (p && p.nodeType === 1 && (!prev || !p.contains(prev))) {
                entered.push(p);
                p = p.parentElement;
            }
            for (let i = entered.length - 1; i >= 0; i--) {
                const enterEvt = new MouseEvent('mouseenter', { ...baseInit, bubbles: false, cancelable: false, relatedTarget: prev || null });
                syntheticEvents.add(enterEvt);
                entered[i].dispatchEvent(enterEvt);
            }
        }

        // 仅当悬停的导图交互节点/按钮确实变化时刷新附屏画面，避免在卡片内文字间移动反复截帧引发闪动
        if (anyOnMindmap || serverScene === 'mindmap') {
            const mmInteractiveSel = '.mm-card, .mm-tool-btn, .mm-dock-btn, .mm-page-tab, .mm-connect-row';
            const prevMM = prev?.closest?.(mmInteractiveSel) || null;
            const nextMM = nextTarget?.closest?.(mmInteractiveSel) || null;
            if (prevMM !== nextMM) {
                scheduleMindmapPush(110);
            }
        }
    }

    function dispatchSynthetic(target, Ctor, type, init) {
        if (!target || typeof target.dispatchEvent !== 'function') return null;
        const evt = new Ctor(type, init);
        syntheticEvents.add(evt);
        target.dispatchEvent(evt);
        return evt;
    }

    function extractMods(e) {
        return {
            ctrlKey: !!e.ctrlKey,
            shiftKey: !!e.shiftKey,
            altKey: !!e.altKey,
            metaKey: !!e.metaKey
        };
    }

    // 防止在副屏点击/输入屏幕外元素时，浏览器原生 RevealSelection 强行把主屏滚走
    let offscreenScrollGuardUntil = 0;
    let offscreenGuardLeft = 0;
    let offscreenGuardTop = 0;

    function isEditableNode(el) {
        if (!el || el.nodeType !== 1) return false;
        const tag = el.tagName;
        return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable || Boolean(el.closest?.('[contenteditable="true"]'));
    }

    function isElementOffscreenInViewer(el) {
        if (!el || el.nodeType !== 1 || !isEditableNode(el)) return false;
        const viewer = document.getElementById('viewer-container');
        if (!viewer || !viewer.contains(el)) return false;
        const r = el.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) return false;
        const vr = viewer.getBoundingClientRect();
        // 仅当可编辑框本身位于主屏可视区外（中心点或整框落在主屏外）才锁滚动，避免 500% 缩放下误锁主屏导致页面抖动
        const cx = (r.left + r.right) / 2;
        const cy = (r.top + r.bottom) / 2;
        return cx < vr.left + 4 || cx > vr.right - 4 || cy < vr.top + 4 || cy > vr.bottom - 4
            || r.right <= vr.left + 4 || r.left >= vr.right - 4;
    }

    function armOffscreenViewerScrollGuard(durationMs = 260) {
        if (!extendedActive) return;
        const viewer = document.getElementById('viewer-container');
        if (!viewer || state.handDrag?.isDragging) return;
        cancelVirtualSmoothScroll(viewer);
        const now = performance.now();
        if (now >= offscreenScrollGuardUntil) {
            offscreenGuardLeft = viewer.scrollLeft;
            offscreenGuardTop = viewer.scrollTop;
        }
        offscreenScrollGuardUntil = Math.max(offscreenScrollGuardUntil, now + durationMs);
    }

    function restoreGuardedViewerScrollIfNeeded() {
        if (!extendedActive || performance.now() >= offscreenScrollGuardUntil) return;
        if (state.handDrag?.isDragging) {
            offscreenScrollGuardUntil = 0;
            return;
        }
        const viewer = document.getElementById('viewer-container');
        if (!viewer) return;
        if (viewer.scrollLeft !== offscreenGuardLeft) viewer.scrollLeft = offscreenGuardLeft;
        if (viewer.scrollTop !== offscreenGuardTop) viewer.scrollTop = offscreenGuardTop;
    }

    function focusEditableTarget(target) {
        const focusable = target?.closest?.('input, textarea, select, [contenteditable="true"], [tabindex]');
        if (focusable && typeof focusable.focus === 'function') {
            if (isElementOffscreenInViewer(focusable)) armOffscreenViewerScrollGuard(220);
            if (document.activeElement !== focusable) {
                focusable.focus({ preventScroll: true });
            }
            restoreGuardedViewerScrollIfNeeded();
            return;
        }
        const ae = document.activeElement;
        if (ae && ae !== document.body && typeof ae.blur === 'function' && !ae.contains(target)) {
            ae.blur();
        }
    }

    // ---------- 跨屏鼠标原生级丝滑滚轮引擎（临界阻尼弹簧，对齐 Chromium/Edge Windows Impulse 手感） ----------
    const VIRTUAL_SCROLL_OMEGA = 36;          // 自然角频率 (rad/s)：单格 ~175ms 落定，首帧即动、连续叠加零顿挫、无过冲
    const VIRTUAL_SCROLL_POS_EPS = 0.45;      // 位置收敛阈值 (px)
    const VIRTUAL_SCROLL_VEL_EPS = 12;        // 速度收敛阈值 (px/s)
    const virtualSmoothScrolls = new Map();   // Element -> 平滑滚动状态
    let postWheelHoverTimer = 0;
    let postWheelHoverMods = {};
    let lastFineWheelAt = 0;
    let fineWheelStreamUntil = 0;

    function prefersReducedMotion() {
        return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
    }

    function isContinuousFineWheel(deltaMode, dx, dy, now) {
        if (deltaMode !== 0) {
            lastFineWheelAt = 0;
            fineWheelStreamUntil = 0;
            return false;
        }
        const maxAbs = Math.max(Math.abs(dx), Math.abs(dy));
        if (now < fineWheelStreamUntil && (now - lastFineWheelAt) <= 45) {
            lastFineWheelAt = now;
            fineWheelStreamUntil = now + 80;
            return true;
        }
        // 识别高精度触控板连续像素流（<32ms 高频且 <28px 细粒度）；标准鼠标滚轮（含 1 行 ≈ 33.3px 及 100/120px）恒走平滑曲线
        if (maxAbs > 0 && maxAbs < 28) {
            const dt = now - lastFineWheelAt;
            lastFineWheelAt = now;
            if (dt > 0 && dt < 32) {
                fineWheelStreamUntil = now + 80;
                return true;
            }
            return false;
        }
        lastFineWheelAt = 0;
        fineWheelStreamUntil = 0;
        return false;
    }

    function cancelVirtualSmoothScroll(el) {
        const st = virtualSmoothScrolls.get(el);
        if (!st) return;
        if (st.rafId) cancelAnimationFrame(st.rafId);
        virtualSmoothScrolls.delete(el);
    }

    function cancelAllVirtualSmoothScrolls() {
        clearTimeout(postWheelHoverTimer);
        postWheelHoverTimer = 0;
        lastFineWheelAt = 0;
        fineWheelStreamUntil = 0;
        for (const st of virtualSmoothScrolls.values()) {
            if (st.rafId) cancelAnimationFrame(st.rafId);
        }
        virtualSmoothScrolls.clear();
    }

    function refreshHoverAfterWheel(mods) {
        clearTimeout(postWheelHoverTimer);
        postWheelHoverTimer = 0;
        if (!extendedActive) return;
        invalidateBoundsCache();
        const nextHover = elementFromExtendedPoint(vx, vy);
        updateVirtualHover(nextHover, mods || postWheelHoverMods);
        const nextCursor = computeEffectiveCursor(nextHover, false);
        if (nextCursor !== lastEffectiveCursor) {
            lastEffectiveCursor = nextCursor;
            renderPcVirtualCursor(lastEffectiveCursor);
        }
        scheduleCursorSend(false);
    }

    function schedulePostWheelHoverRefresh(mods, delayMs = 95) {
        postWheelHoverMods = mods || {};
        clearTimeout(postWheelHoverTimer);
        postWheelHoverTimer = setTimeout(() => {
            postWheelHoverTimer = 0;
            // 平滑动画尚在进行时留待落定帧统一刷新，避免动画中途触发 elementFromPoint 强制回流
            if (virtualSmoothScrolls.size > 0) return;
            refreshHoverAfterWheel(postWheelHoverMods);
        }, delayMs);
    }

    function findScrollableAncestor(target, axis, delta) {
        if (!delta) return null;
        const isY = axis === 'y';
        let cur = target;
        while (cur && cur.nodeType === 1) {
            const cs = getComputedStyle(cur);
            const overflow = isY ? cs.overflowY : cs.overflowX;
            if (overflow === 'auto' || overflow === 'scroll' || overflow === 'overlay') {
                const maxScroll = isY
                    ? Math.max(0, cur.scrollHeight - cur.clientHeight)
                    : Math.max(0, cur.scrollWidth - cur.clientWidth);
                if (maxScroll > 1) {
                    const st = virtualSmoothScrolls.get(cur);
                    const effPos = st && (isY ? st.activeY : st.activeX)
                        ? (isY ? st.targetY : st.targetX)
                        : (isY ? cur.scrollTop : cur.scrollLeft);
                    const canMove = delta > 0 ? (effPos < maxScroll - 1) : (effPos > 0.5);
                    if (canMove) return cur;
                    const overscroll = isY ? cs.overscrollBehaviorY : cs.overscrollBehaviorX;
                    if (overscroll === 'contain' || overscroll === 'none') return null;
                }
            }
            cur = cur.parentElement;
        }
        return null;
    }

    function scaleWheelDeltaForElement(el, rawDelta, deltaMode, isY) {
        if (!rawDelta) return 0;
        if (deltaMode === 1) return rawDelta * (100 / 3);
        if (deltaMode === 2) {
            const pageSpan = isY
                ? (el?.clientHeight || window.innerHeight || 800)
                : (el?.clientWidth || window.innerWidth || 1000);
            return rawDelta * pageSpan * 0.85;
        }
        return rawDelta;
    }

    function advanceSmoothAxis(pos, target, vel, dt, maxScroll) {
        const clampedTarget = Math.max(0, Math.min(maxScroll, target));
        const d = pos - clampedTarget;
        const w = VIRTUAL_SCROLL_OMEGA;
        const decay = Math.exp(-w * dt);
        const c2 = vel + w * d;
        let nextPos = clampedTarget + (d + c2 * dt) * decay;
        let nextVel = (vel - w * c2 * dt) * decay;
        let done = false;

        if (nextPos <= 0) {
            nextPos = 0;
            nextVel = 0;
            if (clampedTarget <= 0) done = true;
        } else if (nextPos >= maxScroll) {
            nextPos = maxScroll;
            nextVel = 0;
            if (clampedTarget >= maxScroll) done = true;
        }
        if (!done && Math.abs(nextPos - clampedTarget) < VIRTUAL_SCROLL_POS_EPS && Math.abs(nextVel) < VIRTUAL_SCROLL_VEL_EPS) {
            nextPos = clampedTarget;
            nextVel = 0;
            done = true;
        }
        return { pos: nextPos, target: clampedTarget, vel: nextVel, done };
    }

    function stepVirtualSmoothScroll(el) {
        const st = virtualSmoothScrolls.get(el);
        if (!st) return;
        st.rafId = 0;
        if (!el.isConnected || !extendedActive) {
            virtualSmoothScrolls.delete(el);
            return;
        }
        const now = performance.now();
        const dt = Math.max(0.004, Math.min(0.05, (now - st.lastTime) / 1000));
        st.lastTime = now;

        // 集中读取当前滚动偏移与边界后再写入，杜绝读写交错强制回流
        const actualY = el.scrollTop;
        const actualX = el.scrollLeft;
        const maxY = st.activeY ? Math.max(0, el.scrollHeight - el.clientHeight) : 0;
        const maxX = st.activeX ? Math.max(0, el.scrollWidth - el.clientWidth) : 0;

        // 若外部操作改变了滚动位置（缩放锚定、抓手拖拽、目录跳转、键盘翻页等），立即让出控制权绝不回弹
        if (st.activeY && Math.abs(actualY - st.lastWrittenY) > 2.0) {
            st.activeY = false;
            st.velY = 0;
        }
        if (st.activeX && Math.abs(actualX - st.lastWrittenX) > 2.0) {
            st.activeX = false;
            st.velX = 0;
        }

        let writeY = null;
        let writeX = null;
        if (st.activeY) {
            const r = advanceSmoothAxis(st.posY, st.targetY, st.velY, dt, maxY);
            st.posY = r.pos;
            st.targetY = r.target;
            st.velY = r.vel;
            st.lastWrittenY = r.pos;
            writeY = r.pos;
            if (r.done) st.activeY = false;
        }
        if (st.activeX) {
            const r = advanceSmoothAxis(st.posX, st.targetX, st.velX, dt, maxX);
            st.posX = r.pos;
            st.targetX = r.target;
            st.velX = r.vel;
            st.lastWrittenX = r.pos;
            writeX = r.pos;
            if (r.done) st.activeX = false;
        }

        if (writeY !== null) el.scrollTop = writeY;
        if (writeX !== null) el.scrollLeft = writeX;

        if (st.activeY || st.activeX) {
            st.rafId = requestAnimationFrame(() => stepVirtualSmoothScroll(el));
        } else {
            const mods = st.mods;
            virtualSmoothScrolls.delete(el);
            if (el.closest?.('#mindmap-panel') && phoneOnline && (anyOnMindmap || serverScene === 'mindmap' || mirrorScene === 'mindmap')) {
                scheduleMindmapPush(35);
            }
            if (virtualSmoothScrolls.size === 0) {
                refreshHoverAfterWheel(mods);
            }
        }
    }

    function applyAxisWheelInput(el, axis, pxDelta, direct, now, mods) {
        if (!el || !pxDelta) return false;
        const isY = axis === 'y';
        const maxScroll = isY
            ? Math.max(0, el.scrollHeight - el.clientHeight)
            : Math.max(0, el.scrollWidth - el.clientWidth);
        if (maxScroll <= 1) return false;

        if (direct) {
            const st = virtualSmoothScrolls.get(el);
            let basePos = isY ? el.scrollTop : el.scrollLeft;
            if (st && (isY ? st.activeY : st.activeX)) {
                const pos = isY ? st.posY : st.posX;
                const tgt = isY ? st.targetY : st.targetX;
                basePos = Math.abs(tgt - pos) <= 28 ? tgt : pos;
            }
            const nextPos = Math.max(0, Math.min(maxScroll, basePos + pxDelta));
            if (st) {
                if (isY) { st.activeY = false; st.velY = 0; }
                else { st.activeX = false; st.velX = 0; }
                if (!st.activeX && !st.activeY) cancelVirtualSmoothScroll(el);
            }
            if (Math.abs(nextPos - basePos) < 0.01) return false;
            if (isY) el.scrollTop = nextPos;
            else el.scrollLeft = nextPos;
            return true;
        }

        let st = virtualSmoothScrolls.get(el);
        if (!st) {
            st = {
                posX: el.scrollLeft, targetX: el.scrollLeft, velX: 0, lastWrittenX: el.scrollLeft, activeX: false,
                posY: el.scrollTop, targetY: el.scrollTop, velY: 0, lastWrittenY: el.scrollTop, activeY: false,
                lastTime: now, rafId: 0, mods: mods || {}
            };
            virtualSmoothScrolls.set(el, st);
        } else {
            st.mods = mods || {};
        }

        if (isY) {
            const curTop = el.scrollTop;
            if (!st.activeY || Math.abs(curTop - st.lastWrittenY) > 2.0) {
                st.posY = curTop;
                st.targetY = curTop;
                st.velY = 0;
                st.lastWrittenY = curTop;
            }
            const remaining = st.targetY - st.posY;
            if ((remaining !== 0 && Math.sign(pxDelta) !== Math.sign(remaining))
                || (st.velY !== 0 && Math.sign(pxDelta) !== Math.sign(st.velY))) {
                // 反向滚轮立即切断原方向余量，瞬时响应无拖拽感
                st.targetY = Math.max(0, Math.min(maxScroll, st.posY + pxDelta));
                st.velY = 0;
            } else {
                st.targetY = Math.max(0, Math.min(maxScroll, st.targetY + pxDelta));
            }
            if (Math.abs(st.targetY - st.posY) < 0.25) {
                if (!st.activeX && !st.activeY) virtualSmoothScrolls.delete(el);
                return false;
            }
            st.activeY = true;
        } else {
            const curLeft = el.scrollLeft;
            if (!st.activeX || Math.abs(curLeft - st.lastWrittenX) > 2.0) {
                st.posX = curLeft;
                st.targetX = curLeft;
                st.velX = 0;
                st.lastWrittenX = curLeft;
            }
            const remaining = st.targetX - st.posX;
            if ((remaining !== 0 && Math.sign(pxDelta) !== Math.sign(remaining))
                || (st.velX !== 0 && Math.sign(pxDelta) !== Math.sign(st.velX))) {
                st.targetX = Math.max(0, Math.min(maxScroll, st.posX + pxDelta));
                st.velX = 0;
            } else {
                st.targetX = Math.max(0, Math.min(maxScroll, st.targetX + pxDelta));
            }
            if (Math.abs(st.targetX - st.posX) < 0.25) {
                if (!st.activeX && !st.activeY) virtualSmoothScrolls.delete(el);
                return false;
            }
            st.activeX = true;
        }

        if (!st.rafId) {
            // 为首次启动提供自然帧前导基准，确保首个 rAF 立即平滑起动、零延迟感
            st.lastTime = now - 8;
            st.rafId = requestAnimationFrame(() => stepVirtualSmoothScroll(el));
        }
        return true;
    }

    function enqueueVirtualSmoothScroll(target, effDx, effDy, deltaMode, mods) {
        const now = performance.now();
        const direct = prefersReducedMotion() || isContinuousFineWheel(deltaMode, effDx, effDy, now);
        let scrolled = false;
        if (effDy) {
            const elY = findScrollableAncestor(target, 'y', effDy);
            if (elY) {
                const pxY = scaleWheelDeltaForElement(elY, effDy, deltaMode, true);
                if (applyAxisWheelInput(elY, 'y', pxY, direct, now, mods)) scrolled = true;
            }
        }
        if (effDx) {
            const elX = findScrollableAncestor(target, 'x', effDx);
            if (elX) {
                const pxX = scaleWheelDeltaForElement(elX, effDx, deltaMode, false);
                if (applyAxisWheelInput(elX, 'x', pxX, direct, now, mods)) scrolled = true;
            }
        }
        return scrolled;
    }

    function maybeTriggerMirrorRefreshForTarget(target, isDrag) {
        if (!phoneOnline) return;
        // PDF 抓手拖拽期间不截帧、不编码，彻底消除空格拖屏掉帧与卡顿
        if (typeof state !== 'undefined' && state.handDrag?.isDragging) return;
        if (target?.closest?.('#mindmap-panel') || anyOnMindmap || serverScene === 'mindmap') {
            scheduleMindmapPush(isDrag ? 55 : 35);
        }
        if (target?.closest?.('.page-wrapper, #viewer-container')) {
            const p = Number(target.closest('.page-wrapper')?.dataset.pageNum) || currentActivePdfPage();
            if ((anyOnSidecar || serverScene === 'sidecar') && (activeTextSelection || state.drawingArrow?.isDrawing || state.draggingText?.isPressed || !isDrag)) {
                scheduleSidecarLivePush(p, isDrag ? 85 : 50);
            }
        }
    }

    function processVirtualMoveEffects(mods = {}, rawDx = 0, rawDy = 0) {
        // 抓手拖拽零开销快路径：跳过 elementFromPoint、hover 样式重算、getComputedStyle 与草稿截帧，保证 120fps 零卡顿
        if (typeof state !== 'undefined' && state.handDrag?.isDragging) {
            hideHoverTooltip();
            const viewerEl = document.getElementById('viewer-container') || document.body;
            dispatchSynthetic(viewerEl, MouseEvent, 'mousemove', {
                bubbles: true, cancelable: true, view: window,
                clientX: vx, clientY: vy, screenX: vx, screenY: vy,
                movementX: rawDx, movementY: rawDy,
                buttons: virtualButtons, ...mods
            });
            lastEffectiveCursor = 'grabbing';
            renderPcVirtualCursor('grabbing');
            sendCursorNow(false);
            return viewerEl;
        }

        const target = elementFromExtendedPoint(vx, vy);
        // 在修改 .ext-hover 类名之前读取光标样式（且同目标命中缓存），避免每帧触发同步样式重算
        const nextCursor = computeEffectiveCursor(target, true);
        updateVirtualHover(target, mods);

        const moveInit = {
            bubbles: true, cancelable: true, view: window,
            clientX: vx, clientY: vy, screenX: vx, screenY: vy,
            movementX: rawDx, movementY: rawDy,
            buttons: virtualButtons, ...mods
        };
        const pTarget = (virtualButtons !== 0 && activePointerTarget?.isConnected) ? activePointerTarget : target;
        if (typeof PointerEvent === 'function') {
            dispatchSynthetic(pTarget, PointerEvent, 'pointermove', {
                ...moveInit, pointerId: activePointerId, pointerType: 'mouse', isPrimary: true
            });
        }
        dispatchSynthetic(target, MouseEvent, 'mousemove', moveInit);

        // 支持在主屏/副屏的 <input type="range"> 上直接拖拽滑块
        if (activeRangeInput && (virtualButtons & 1) && activeRangeInput.isConnected) {
            updateRangeInputAtPoint(activeRangeInput, vx, false);
        }

        // 支持在主屏/副屏的 <textarea>/<input> 编辑框内直接拖拽划选文字
        if (activeInputSelection && (virtualButtons & 1) && activeInputSelection.el?.isConnected) {
            const el = activeInputSelection.el;
            const idx = textareaOffsetAtPoint(el, vx, vy);
            const anchor = activeInputSelection.anchor;
            try {
                el.setSelectionRange(
                    Math.min(anchor, idx),
                    Math.max(anchor, idx),
                    idx < anchor ? 'backward' : 'forward'
                );
            } catch (_) {}
        }

        // 支持在屏幕内或副屏 PDF 文本层上直接拖拽选字高亮
        if (activeTextSelection && (virtualButtons & 1)) {
            const cp = caretPointAt(target, vx, vy);
            if (cp) {
                try { window.getSelection?.()?.extend(cp.node, cp.offset); } catch (_) {}
            }
        }

        // 若是文本块缩放角等动态 cursor 元素，mousemove 触发 resize-hover 后再复核一次
        const finalCursor = (target?.classList?.contains?.('text-annotation') || target?.closest?.('.text-annotation'))
            ? computeEffectiveCursor(target, false)
            : nextCursor;
        lastEffectiveCursor = finalCursor;
        renderPcVirtualCursor(lastEffectiveCursor);
        // 直接推送当前帧副屏光标，彻底消除 rAF 套 rAF 的 +16.7ms 额外延迟
        sendCursorNow(false);

        const nowOffscreen = (vx < 0 || vx >= window.innerWidth || vy < 0 || vy >= window.innerHeight);
        if (nowOffscreen !== lastOffscreenState) {
            lastOffscreenState = nowOffscreen;
            updateExtendedBadge();
        }
        if (virtualButtons !== 0 || activeTextSelection || state.drawingArrow?.isDrawing) {
            maybeTriggerMirrorRefreshForTarget(target, true);
        }
        return target;
    }

    function processVirtualMove(nextX, nextY, mods = {}, rawDx = 0, rawDy = 0) {
        const clamped = clampVirtualPosition(nextX, nextY, false);
        vx = clamped.x;
        vy = clamped.y;
        renderPcVirtualCursor(lastEffectiveCursor);
        return processVirtualMoveEffects(mods, rawDx, rawDy);
    }

    function flushPendingRawMove() {
        if (pendingMoveRaf) {
            cancelAnimationFrame(pendingMoveRaf);
            pendingMoveRaf = 0;
        }
        if (!pendingMoveNeedEffects && pendingRawDx === 0 && pendingRawDy === 0) return;
        const dx = pendingRawDx;
        const dy = pendingRawDy;
        const mods = pendingRawMods;
        pendingRawDx = 0;
        pendingRawDy = 0;
        pendingMoveNeedEffects = false;
        processVirtualMoveEffects(mods, dx, dy);
    }

    function isNativePopupControl(target) {
        if (!target || target.nodeType !== 1) return false;
        if (target.closest?.('select')) return true;
        const inputEl = target.closest?.('input');
        if (inputEl) {
            const t = (inputEl.type || '').toLowerCase();
            if (t === 'color' || t === 'file') return true;
        }
        const label = target.closest?.('label');
        if (label) {
            const ctrl = label.control || (label.htmlFor ? document.getElementById(label.htmlFor) : null);
            if (ctrl && ctrl.tagName === 'INPUT' && ['color', 'file'].includes((ctrl.type || '').toLowerCase())) return true;
        }
        if (target.closest?.('#custom-color-wrapper, #open-btn, #cp-open-btn, #formula-upload, #video-open-btn')) {
            return true;
        }
        return false;
    }

    function updateRangeInputAtPoint(el, clientX, emitChange) {
        const r = el.getBoundingClientRect();
        if (!(r.width > 0)) return;
        const min = el.min !== '' ? Number(el.min) : 0;
        const max = el.max !== '' ? Number(el.max) : 100;
        const step = el.step && el.step !== 'any' ? Number(el.step) : 0;
        const ratio = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
        let val = min + ratio * (max - min);
        if (step > 0) val = Math.round((val - min) / step) * step + min;
        val = Math.max(min, Math.min(max, val));
        const nextStr = String(Math.round(val * 10000) / 10000);
        if (el.value !== nextStr) {
            el.value = nextStr;
            el.dispatchEvent(new Event('input', { bubbles: true }));
        }
        if (emitChange) el.dispatchEvent(new Event('change', { bubbles: true }));
    }

    function selectWordAtPoint(target, x, y) {
        const cp = caretPointAt(target, x, y);
        if (!cp || cp.node.nodeType !== 3) return;
        const val = String(cp.node.nodeValue || '');
        if (!val.length) return;
        const isWord = ch => /[\w\u4e00-\u9fff]/.test(ch);
        let pos = Math.max(0, Math.min(cp.offset, val.length - 1));
        if (!isWord(val[pos]) && pos > 0 && isWord(val[pos - 1])) pos--;
        let s = pos, e = pos + 1;
        if (isWord(val[pos])) {
            while (s > 0 && isWord(val[s - 1])) s--;
            while (e < val.length && isWord(val[e])) e++;
        }
        try {
            const range = document.createRange();
            range.setStart(cp.node, s);
            range.setEnd(cp.node, e);
            const sel = window.getSelection?.();
            sel?.removeAllRanges?.();
            sel?.addRange?.(range);
        } catch (_) {}
    }

    function processVirtualDown(button, buttonsMask, mods = {}) {
        flushPendingRawMove();
        cancelAllVirtualSmoothScrolls();
        invalidateBoundsCache();
        hideHoverTooltip();
        virtualButtons = buttonsMask || (virtualButtons | (button === 0 ? 1 : button === 2 ? 2 : button === 1 ? 4 : 0));
        const target = elementFromExtendedPoint(vx, vy);

        // 点击原生颜色选择器 / 文件选择器 / 下拉菜单时自动退出跨屏锁定，让系统弹窗正常弹出
        if (button === 0 && pointerLocked && !virtualOnlyMode && isNativePopupControl(target)) {
            exitExtendedMode();
            showExtToast('已临时退出跨屏以打开系统弹窗 · 操作完可按 Ctrl+M 重新进入', 2800);
            return target;
        }

        const offscreen = vx < 0 || vx >= window.innerWidth || vy < 0 || vy >= window.innerHeight;
        if (offscreen && target?.closest?.('#viewer-container')) armOffscreenViewerScrollGuard(220);
        else offscreenScrollGuardUntil = 0;
        activePointerTarget = target;
        downInfo = { button, x: vx, y: vy, target, time: performance.now(), moved: false };
        activeTextSelection = false;
        activeInputSelection = null;
        activeRangeInput = null;

        const init = {
            bubbles: true, cancelable: true, view: window,
            clientX: vx, clientY: vy, screenX: vx, screenY: vy,
            button, buttons: virtualButtons, detail: 1, ...mods
        };
        if (typeof PointerEvent === 'function') {
            dispatchSynthetic(target, PointerEvent, 'pointerdown', {
                ...init, pointerId: activePointerId, pointerType: 'mouse', isPrimary: true
            });
        }
        const mdEvt = dispatchSynthetic(target, MouseEvent, 'mousedown', init);

        if (button === 0 && mdEvt && !mdEvt.defaultPrevented) {
            focusEditableTarget(target);
            if (target?.tagName === 'INPUT' && (target.type || '').toLowerCase() === 'range' && !target.disabled) {
                activeRangeInput = target;
                updateRangeInputAtPoint(target, vx, false);
            } else if (isSelectableTextInput(target)) {
                // 跨屏鼠标模式下点击 <textarea>/<input> 精准落位光标并支持拖拽选字
                const idx = textareaOffsetAtPoint(target, vx, vy);
                try {
                    if (mods.shiftKey && typeof target.selectionStart === 'number') {
                        const anchor = target.selectionDirection === 'backward' ? target.selectionEnd : target.selectionStart;
                        target.setSelectionRange(Math.min(anchor, idx), Math.max(anchor, idx), idx < anchor ? 'backward' : 'forward');
                        activeInputSelection = { el: target, anchor };
                    } else {
                        target.setSelectionRange(idx, idx);
                        activeInputSelection = { el: target, anchor: idx };
                    }
                    target.dispatchEvent(new Event('select', { bubbles: true }));
                } catch (_) {}
            } else {
                // 命中 PDF 文本层或 AI 对话/查词/批注正文且非抓手/矢量绘制模式时，开启原生文字拖选
                const inSelectableProse = Boolean(
                    target?.closest?.('.textLayer')
                    || target?.closest?.('#ds-chat-panel .ds-msg-body, #dict-panel, #note-preview')
                );
                const handActive = Boolean(typeof state !== 'undefined' && (state.isHandToolActive || state.handDrag?.isSpaceDown));
                if (inSelectableProse && !handActive && !state.drawingArrow?.isDrawing) {
                    const cp = caretPointAt(target, vx, vy);
                    if (cp) {
                        try {
                            window.getSelection?.()?.collapse(cp.node, cp.offset);
                            activeTextSelection = true;
                        } catch (_) {}
                    }
                }
            }
        }

        lastEffectiveCursor = computeEffectiveCursor(target, false);
        renderPcVirtualCursor(lastEffectiveCursor);
        scheduleCursorSend(true);
        maybeTriggerMirrorRefreshForTarget(target, false);
        return target;
    }

    function processVirtualUp(button, buttonsMask, mods = {}, { cancelOnly = false } = {}) {
        flushPendingRawMove();
        invalidateBoundsCache();
        const bit = button === 0 ? 1 : button === 2 ? 2 : button === 1 ? 4 : button === 3 ? 8 : button === 4 ? 16 : 0;
        virtualButtons = typeof buttonsMask === 'number' ? buttonsMask : (virtualButtons & ~bit);
        const target = elementFromExtendedPoint(vx, vy);
        const pTarget = activePointerTarget?.isConnected ? activePointerTarget : target;
        const prevDown = downInfo;
        const prevInputSel = activeInputSelection;
        const prevRange = activeRangeInput;
        activePointerTarget = null;
        downInfo = null;
        const wasSelecting = activeTextSelection;
        activeTextSelection = false;
        activeInputSelection = null;
        activeRangeInput = null;

        const init = {
            bubbles: true, cancelable: true, view: window,
            clientX: vx, clientY: vy, screenX: vx, screenY: vy,
            button, buttons: virtualButtons, detail: 1, ...mods
        };
        if (cancelOnly) {
            if (typeof PointerEvent === 'function') {
                dispatchSynthetic(pTarget, PointerEvent, 'pointercancel', {
                    ...init, pointerId: activePointerId, pointerType: 'mouse', isPrimary: true
                });
            }
            dispatchSynthetic(target, MouseEvent, 'mouseup', init);
            return target;
        }
        if (typeof PointerEvent === 'function') {
            dispatchSynthetic(pTarget, PointerEvent, 'pointerup', {
                ...init, pointerId: activePointerId, pointerType: 'mouse', isPrimary: true
            });
        }
        dispatchSynthetic(target, MouseEvent, 'mouseup', init);

        if (prevRange?.isConnected) {
            updateRangeInputAtPoint(prevRange, vx, true);
        }
        if (prevInputSel?.el?.isConnected) {
            try { prevInputSel.el.dispatchEvent(new Event('select', { bubbles: true })); } catch (_) {}
        }

        const movedDist = prevDown ? Math.hypot(vx - prevDown.x, vy - prevDown.y) : 999;
        if (prevDown && prevDown.button === button && movedDist < 7) {
            const offscreen = vx < 0 || vx >= window.innerWidth || vy < 0 || vy >= window.innerHeight;
            if (offscreen && target?.closest?.('#viewer-container')) armOffscreenViewerScrollGuard(260);
            if (button === 0) {
                const now = performance.now();
                const isDbl = Boolean(
                    lastClickInfo &&
                    now - lastClickInfo.time < 360 &&
                    Math.hypot(vx - lastClickInfo.x, vy - lastClickInfo.y) < 7
                );
                dispatchSynthetic(target, MouseEvent, 'click', { ...init, detail: isDbl ? 2 : 1 });
                if (isDbl) {
                    if (isSelectableTextInput(target)) {
                        const idx = textareaOffsetAtPoint(target, vx, vy);
                        try {
                            selectWordAtOffset(target, idx);
                            target.dispatchEvent(new Event('select', { bubbles: true }));
                        } catch (_) {}
                    } else if (target?.closest?.('.textLayer')) {
                        selectWordAtPoint(target, vx, vy);
                    }
                    dispatchSynthetic(target, MouseEvent, 'dblclick', { ...init, detail: 2 });
                    lastClickInfo = null;
                } else {
                    lastClickInfo = { x: vx, y: vy, time: now };
                }
            } else if (button === 1) {
                dispatchSynthetic(target, MouseEvent, 'auxclick', { ...init, detail: 1 });
            } else if (button === 2) {
                dispatchSynthetic(target, MouseEvent, 'contextmenu', init);
            }
            restoreGuardedViewerScrollIfNeeded();
        }

        lastEffectiveCursor = computeEffectiveCursor(target, false);
        renderPcVirtualCursor(lastEffectiveCursor);
        scheduleCursorSend(true);
        if (wasSelecting || movedDist >= 2 || button === 0 || button === 2) {
            maybeTriggerMirrorRefreshForTarget(target, false);
            // 落定补帧：让点击后的菜单展开、选中环、拖放结束状态稳定呈现到移动副屏
            clearTimeout(settlePushTimer);
            const settleEpoch = sceneEpoch;
            settlePushTimer = setTimeout(() => {
                settlePushTimer = 0;
                if (settleEpoch !== sceneEpoch || !phoneOnline) return;
                if (anyOnMindmap || serverScene === 'mindmap') pushMindmapFrame({ expectedEpoch: settleEpoch });
                if ((anyOnSidecar || serverScene === 'sidecar') && extendedActive) {
                    pushSidecarLiveFrame(currentActivePdfPage(), { expectedEpoch: settleEpoch });
                }
            }, 125);
        }
        return target;
    }

    function processVirtualWheel(deltaX, deltaY, deltaZ, deltaMode, mods = {}) {
        flushPendingRawMove();
        hideHoverTooltip();
        offscreenScrollGuardUntil = 0;
        if (mods.ctrlKey || mods.metaKey) {
            cancelAllVirtualSmoothScrolls();
        }
        const target = elementFromExtendedPoint(vx, vy);
        const wEvt = dispatchSynthetic(target, WheelEvent, 'wheel', {
            bubbles: true, cancelable: true, view: window,
            clientX: vx, clientY: vy, screenX: vx, screenY: vy,
            deltaX, deltaY, deltaZ: deltaZ || 0, deltaMode: deltaMode || 0,
            buttons: virtualButtons, ...mods
        });
        let didScroll = false;
        if (wEvt && !wEvt.defaultPrevented) {
            const effDx = (mods.shiftKey && !deltaX && deltaY) ? deltaY : deltaX;
            const effDy = (mods.shiftKey && !deltaX && deltaY) ? 0 : deltaY;
            didScroll = enqueueVirtualSmoothScroll(target, effDx, effDy, deltaMode || 0, mods);
        }
        if (didScroll) {
            // 平滑滚动期间避免每格滚轮重复触发 elementFromPoint 回流与 .ext-hover 抖动，待滚动落定后统一刷新
            schedulePostWheelHoverRefresh(mods);
        } else {
            invalidateBoundsCache();
            const nextHover = elementFromExtendedPoint(vx, vy);
            updateVirtualHover(nextHover, mods);
            scheduleCursorSend(false);
        }
        // 仅在真正改变副屏画面时触发镜像推帧：
        // 1) 光标在导图内平移/缩放/滚动时刷新导图副屏；
        // 2) 仅在 PDF/草稿处于划选文本、画矢量或拖文本块期间才刷新草稿实时帧，普通滚轮上下翻页绝不触发全页截图编码！
        if (phoneOnline && !(typeof state !== 'undefined' && state.handDrag?.isDragging)) {
            if (target?.closest?.('#mindmap-panel') && (anyOnMindmap || serverScene === 'mindmap' || mirrorScene === 'mindmap')) {
                scheduleMindmapPush(55);
            } else if (target?.closest?.('.page-wrapper, #viewer-container')
                && (anyOnSidecar || serverScene === 'sidecar')
                && (activeTextSelection || state.drawingArrow?.isDrawing || state.draggingText?.isPressed)) {
                const p = Number(target.closest('.page-wrapper')?.dataset.pageNum) || currentActivePdfPage();
                scheduleSidecarLivePush(p, 85);
            }
        }
        return target;
    }

    // ---------- Pointer Lock 接管与双轴累积自动 DPI 校准 ----------
    function resetNormalTracking(clearSamples = false) {
        prevNormalX = null;
        prevNormalY = null;
        lastNormalMoveAt = 0;
        if (clearSamples) {
            calibSamples = [];
            calibDpr = window.devicePixelRatio || 1;
            movementScale = 1.0;
            loadSavedMovementScale();
        }
    }

    function calibrateMovementScale(e) {
        const now = performance.now();
        const dpr = window.devicePixelRatio || 1;
        if (Math.abs(dpr - calibDpr) > 0.02) {
            resetNormalTracking(true);
        }
        if (prevNormalX !== null && prevNormalY !== null && (now - lastNormalMoveAt) <= 120) {
            // 排除贴近视口边缘被操作系统截断的坐标样本，避免污染 DPI 速度校准
            const nearEdge = (
                e.clientX <= 2 || e.clientX >= window.innerWidth - 2 ||
                e.clientY <= 2 || e.clientY >= window.innerHeight - 2 ||
                prevNormalX <= 2 || prevNormalX >= window.innerWidth - 2 ||
                prevNormalY <= 2 || prevNormalY >= window.innerHeight - 2
            );
            const dcx = nearEdge ? 0 : (e.clientX - prevNormalX);
            const dcy = nearEdge ? 0 : (e.clientY - prevNormalY);
            const mx = e.movementX || 0;
            const my = e.movementY || 0;
            // 兼容小幅慢移与纯纵向移动，按双轴累积比值精确还原 1:1 Windows 原生鼠标速度
            if (Math.abs(dcx) <= 240 && Math.abs(dcy) <= 240 && Math.abs(mx) <= 480 && Math.abs(my) <= 480) {
                let cDelta = 0, mDelta = 0;
                if (dcx !== 0 && mx !== 0 && Math.sign(dcx) === Math.sign(mx)) {
                    cDelta += Math.abs(dcx);
                    mDelta += Math.abs(mx);
                }
                if (dcy !== 0 && my !== 0 && Math.sign(dcy) === Math.sign(my)) {
                    cDelta += Math.abs(dcy);
                    mDelta += Math.abs(my);
                }
                if (cDelta >= 1 && mDelta >= 1) {
                    const instantRatio = mDelta / cDelta;
                    if (instantRatio >= 0.35 && instantRatio <= 4.5) {
                        calibSamples.push({ c: cDelta, m: mDelta });
                        if (calibSamples.length > 32) calibSamples.shift();
                        let sumC = 0, sumM = 0;
                        for (let i = 0; i < calibSamples.length; i++) {
                            sumC += calibSamples[i].c;
                            sumM += calibSamples[i].m;
                        }
                        if (sumC >= 4) {
                            const ratio = sumM / sumC;
                            let nextScale = null;
                            if (dpr > 1.05 && Math.abs(ratio - dpr) <= dpr * 0.08) {
                                nextScale = 1 / dpr;
                            } else if (Math.abs(ratio - 1.0) <= 0.08) {
                                nextScale = 1.0;
                            } else if (sumC >= 12) {
                                nextScale = 1 / ratio;
                            }
                            if (nextScale !== null) {
                                movementScale = Math.max(0.25, Math.min(2.5, nextScale));
                                saveMovementScale(movementScale);
                            }
                        }
                    }
                }
            }
        }
        prevNormalX = e.clientX;
        prevNormalY = e.clientY;
        lastNormalMoveAt = now;
        lastClientX = e.clientX;
        lastClientY = e.clientY;
    }

    function isLockIntercepting() {
        return extendedActive && (pointerLocked || virtualOnlyMode);
    }

    // 挂载到 foundation.js 预注册在 window 捕获链首位的最高优先级闸门，
    // 保证所有原生冻结坐标事件在到达 extras.js / mindmap.js / annotate.js 之前即被独占拦截！
    function handleExtendedGateEvent(e) {
        if (syntheticEvents.has(e)) return;
        const type = e.type;
        if (!isLockIntercepting()) {
            if (e.isTrusted) {
                if (type === 'mousemove') calibrateMovementScale(e);
                else if (type === 'mousedown') { lastClientX = e.clientX; lastClientY = e.clientY; }
            }
            return;
        }
        if (!e.isTrusted) return;
        e.preventDefault();
        e.stopImmediatePropagation();

        if (type === 'mousemove') {
            const now = performance.now();
            const dx = (e.movementX || 0) * movementScale;
            const dy = (e.movementY || 0) * movementScale;
            // 过滤 Windows Chromium 初次进入 Pointer Lock 或偶发中心重置导致的异常瞬移尖峰
            if (now - lockAcquiredAt < 90 && (Math.abs(dx) > 380 || Math.abs(dy) > 380)) {
                return;
            }
            const mag = Math.hypot(dx, dy);
            const spikeLimit = Math.max(680, window.innerWidth * 0.65);
            if (mag > spikeLimit && lastMoveMag < 60 && (now - lastMoveAt) < 40) {
                return;
            }
            if (dx === 0 && dy === 0) return;
            lastMoveAt = now;
            lastMoveMag = mag;

            // 立即同步更新虚拟坐标与 PC 光标 GPU 图层变换（零 rAF 排队延迟，手感紧跟物理鼠标）
            const clamped = clampVirtualPosition(vx + dx, vy + dy, true);
            vx = clamped.x;
            vy = clamped.y;
            renderPcVirtualCursor(lastEffectiveCursor);

            // 副屏光标直接推送（>=8ms 限频，最高 ~120Hz；基于尝试时间限频，WS 断开时不再 1000Hz 死循环）
            if (phoneOnline && (now - lastCursorAttemptAt >= 8)) {
                sendCursorNow(false);
            }

            // 仅将命中检测、悬停反馈与合成事件合并到帧回调，不拖慢光标位姿呈现
            pendingRawDx += dx;
            pendingRawDy += dy;
            pendingRawMods = extractMods(e);
            pendingMoveNeedEffects = true;
            if (!pendingMoveRaf) {
                pendingMoveRaf = requestAnimationFrame(flushPendingRawMove);
            }
            return;
        }
        if (type === 'mousedown') {
            processVirtualDown(e.button, e.buttons, extractMods(e));
            return;
        }
        if (type === 'mouseup') {
            processVirtualUp(e.button, e.buttons, extractMods(e));
            return;
        }
        if (type === 'wheel') {
            processVirtualWheel(e.deltaX, e.deltaY, e.deltaZ, e.deltaMode, extractMods(e));
        }
    }

    if (Object.prototype.hasOwnProperty.call(window, '__extendedCursorGate')) {
        window.__extendedCursorGate = handleExtendedGateEvent;
    } else {
        for (const evtType of ['mousemove', 'mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu', 'pointerdown', 'pointermove', 'pointerup', 'wheel']) {
            window.addEventListener(evtType, handleExtendedGateEvent, { capture: true, passive: false });
        }
    }

    document.addEventListener('mouseleave', () => resetNormalTracking(false));
    window.addEventListener('resize', () => {
        invalidateBoundsCache();
        if (Math.abs((window.devicePixelRatio || 1) - calibDpr) > 0.02) {
            resetNormalTracking(true);
        }
    });

    document.addEventListener('pointerlockchange', () => {
        const lockedNow = Boolean(document.pointerLockElement === document.documentElement || document.pointerLockElement === document.body);
        pointerLocked = lockedNow;
        resetNormalTracking(false);
        if (lockedNow) {
            pendingLockRequest = false;
            clearTimeout(pendingLockTimer);
            pendingLockTimer = 0;
            lockAcquiredAt = performance.now();
            lastMoveAt = 0;
            lastMoveMag = 0;
            invalidateBoundsCache();
            if (!extendedActive) {
                extendedActive = true;
                activateExtendedVisuals();
            }
        } else if (extendedActive && !virtualOnlyMode) {
            exitExtendedMode({ fromUnlock: true });
        }
    });

    document.addEventListener('pointerlockerror', () => {
        if (pendingLockRequest) {
            pendingLockRequest = false;
            clearTimeout(pendingLockTimer);
            pendingLockTimer = 0;
            showExtToast('暂时无法开启跨屏锁定（若刚按过 Esc 请稍等片刻再按 Ctrl+M）');
        }
        if (!virtualOnlyMode && extendedActive && !pointerLocked) {
            exitExtendedMode({ fromUnlock: true });
        }
    });

    window.addEventListener('blur', () => {
        resetNormalTracking(false);
        if (extendedActive && !virtualOnlyMode) exitExtendedMode();
    });

    document.addEventListener('visibilitychange', () => {
        if (document.hidden && extendedActive && !virtualOnlyMode) {
            exitExtendedMode();
        }
    });

    document.addEventListener('fullscreenchange', () => {
        invalidateBoundsCache();
        if (extendedActive && !virtualOnlyMode && !document.pointerLockElement) {
            exitExtendedMode({ fromUnlock: true });
        }
    });

    window.addEventListener('pagehide', () => {
        if (extendedActive && !virtualOnlyMode) {
            exitExtendedMode();
        }
    });

    // 全局 Ctrl+M 快捷开关跨屏鼠标（折叠工具栏或窄窗口下同样可用），并在键盘翻页时主动让出平滑滚轮控制权
    window.addEventListener('keydown', e => {
        if (extendedActive && virtualSmoothScrolls.size > 0 && !isEditableNode(e.target)
            && (e.key === 'PageUp' || e.key === 'PageDown' || e.key === 'Home' || e.key === 'End'
                || e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === ' ')) {
            cancelAllVirtualSmoothScrolls();
        }
        if (e.repeat) return;
        if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.code === 'KeyM' || e.key === 'm' || e.key === 'M')) {
            if (!phoneOnline && !extendedActive) return;
            e.preventDefault();
            e.stopImmediatePropagation();
            toggleExtendedMode();
        }
    }, true);

    document.addEventListener('compositionstart', () => { isComposingIme = true; }, true);
    document.addEventListener('compositionend', e => {
        isComposingIme = false;
        if (!phoneOnline) return;
        const t = e.target;
        if (t?.nodeType === 1 && (anyOnMindmap || serverScene === 'mindmap' || mirrorScene === 'mindmap') && t.closest?.('#mindmap-panel, .mm-offscreen-editor-dock')) {
            scheduleMindmapPush(65);
        }
    }, true);

    // 滚动阅读器时同步重算虚拟光标映射，并在副屏输入期间拦截浏览器原生 RevealSelection 强行跳屏
    document.getElementById('viewer-container')?.addEventListener('scroll', () => {
        invalidateBoundsCache();
        if (extendedActive) {
            restoreGuardedViewerScrollIfNeeded();
            scheduleCursorSend(false);
        }
    }, { passive: true });

    for (const guardEvt of ['keydown', 'beforeinput', 'input', 'compositionstart', 'compositionupdate', 'focusin']) {
        document.addEventListener(guardEvt, e => {
            if (!extendedActive) return;
            const el = (e.target && e.target.nodeType === 1) ? e.target : document.activeElement;
            if (isElementOffscreenInViewer(el)) {
                armOffscreenViewerScrollGuard(320);
                restoreGuardedViewerScrollIfNeeded();
                queueMicrotask(restoreGuardedViewerScrollIfNeeded);
                requestAnimationFrame(restoreGuardedViewerScrollIfNeeded);
            }
        }, true);
    }
    document.addEventListener('selectionchange', () => {
        if (extendedActive) restoreGuardedViewerScrollIfNeeded();
    });

    function activateExtendedVisuals() {
        document.body.classList.add('extended-cursor-active');
        invalidateBoundsCache();
        cachedCursorTarget = null;
        vx = Math.max(0, Math.min(window.innerWidth - 1, lastClientX || window.innerWidth / 2));
        vy = Math.max(0, Math.min(window.innerHeight - 1, lastClientY || window.innerHeight / 2));
        const target = elementFromExtendedPoint(vx, vy);
        lastEffectiveCursor = computeEffectiveCursor(target, false);
        renderPcVirtualCursor(lastEffectiveCursor);
        updateExtendedUI();
        syncAvailableToServer(true);
        scheduleCursorSend(true);

        // 若跨屏目标设备当前停留在自由白板（且单设备未在使用公式/白板，或多设备模式下），自动切换至对应附屏内容
        const curExtScene = isMultiDevice() ? extendedScene : serverScene;
        if (phoneOnline && curExtScene === 'board' && (isMultiDevice() || (!isFormulaPhoneOpen() && !isWhiteboardOpen()))) {
            const autoTarget = viewPref === 'auto' ? resolveAutoView() : viewPref;
            if (autoTarget && autoTarget !== 'board' && autoTarget !== 'formula') {
                switchMobileView(autoTarget, { targetClient: extendedTargetId, targetScope: 'extended' });
            }
        } else if (phoneOnline && (anyOnMindmap || curExtScene === 'mindmap')) {
            scheduleMindmapPush(30);
        }
    }

    function enterExtendedMode(options = {}) {
        if (!phoneOnline && !options.forceVirtual) return false;
        if (extendedActive) return true;
        virtualOnlyMode = !!options.forceVirtual;
        lastCursorSentKey = '';
        lastOffscreenState = false;
        edgeDwellSide = '';
        edgeDwellSince = 0;

        if (virtualOnlyMode) {
            extendedActive = true;
            lockAcquiredAt = performance.now();
            activateExtendedVisuals();
            return true;
        }

        const lockEl = document.documentElement;
        if (typeof lockEl.requestPointerLock !== 'function') {
            return false;
        }
        if (pendingLockRequest) return true;
        pendingLockRequest = true;
        clearTimeout(pendingLockTimer);
        pendingLockTimer = setTimeout(() => {
            pendingLockTimer = 0;
            if (pendingLockRequest && !pointerLocked) {
                pendingLockRequest = false;
                if (!extendedActive) {
                    showExtToast('暂时无法开启跨屏锁定（若刚按过 Esc 请稍等片刻再按 Ctrl+M）');
                }
            }
        }, 1200);

        const onReject = () => {
            if (pendingLockRequest && !pointerLocked) {
                pendingLockRequest = false;
                clearTimeout(pendingLockTimer);
                pendingLockTimer = 0;
                showExtToast('暂时无法开启跨屏锁定（若刚按过 Esc 请稍等片刻再按 Ctrl+M）');
            }
        };
        try {
            const res = lockEl.requestPointerLock({ unadjustedMovement: false });
            if (res && typeof res.catch === 'function') {
                res.catch(err => {
                    if (err && err.name === 'TypeError') {
                        try {
                            const fallback = lockEl.requestPointerLock();
                            if (fallback && typeof fallback.catch === 'function') fallback.catch(onReject);
                        } catch (_) {
                            onReject();
                        }
                    } else {
                        onReject();
                    }
                });
            }
        } catch (err) {
            if (err && err.name === 'TypeError') {
                try {
                    const fallback = lockEl.requestPointerLock();
                    if (fallback && typeof fallback.catch === 'function') fallback.catch(onReject);
                } catch (_) {
                    onReject();
                    return false;
                }
            } else {
                onReject();
                return false;
            }
        }
        return true;
    }

    function exitExtendedMode(options = {}) {
        pendingLockRequest = false;
        clearTimeout(pendingLockTimer);
        pendingLockTimer = 0;
        if (!extendedActive && !pointerLocked) return;
        if (pendingMoveRaf) { cancelAnimationFrame(pendingMoveRaf); pendingMoveRaf = 0; }
        cancelAllVirtualSmoothScrolls();
        pendingRawDx = 0;
        pendingRawDy = 0;
        pendingMoveNeedEffects = false;
        activeInputSelection = null;
        activeRangeInput = null;
        cachedCursorTarget = null;
        edgeDwellSide = '';
        edgeDwellSince = 0;
        invalidateBoundsCache();
        // 退出时以 pointercancel 取消未松开的虚拟按键，防止按住按键按 Esc/切窗时误触 click 或右键菜单
        if (virtualButtons & 1) processVirtualUp(0, virtualButtons & ~1, {}, { cancelOnly: true });
        if (virtualButtons & 2) processVirtualUp(2, virtualButtons & ~2, {}, { cancelOnly: true });
        if (virtualButtons & 4) processVirtualUp(1, virtualButtons & ~4, {}, { cancelOnly: true });
        if (virtualButtons & 8) processVirtualUp(3, virtualButtons & ~8, {}, { cancelOnly: true });
        if (virtualButtons & 16) processVirtualUp(4, 0, {}, { cancelOnly: true });
        virtualButtons = 0;
        activePointerTarget = null;
        downInfo = null;
        activeTextSelection = false;
        extendedActive = false;
        virtualOnlyMode = false;
        lastOffscreenState = false;
        document.body.classList.remove('extended-cursor-active');
        clearVirtualHover();
        if (pcCursorEl) pcCursorEl.hidden = true;
        if (!options.fromUnlock && document.pointerLockElement && typeof document.exitPointerLock === 'function') {
            try { document.exitPointerLock(); } catch (_) {}
        }
        pointerLocked = false;
        sendCursorNow(true);
        syncAvailableToServer(true);
        updateExtendedUI();
    }

    function toggleExtendedMode(force = null) {
        const next = force !== null ? !!force : !extendedActive;
        if (next) return enterExtendedMode();
        exitExtendedMode();
        return false;
    }

    // ---------- 贴附导图内快捷扫码配对浮层（无需先打开无界草稿本也能连移动设备） ----------
    function ensureMindmapPairingPopover() {
        if (mmPairPop && mmPairPop.isConnected) return mmPairPop;
        const mmPanel = window.MindMap?.getPanelElement?.() || document.getElementById('mindmap-panel');
        if (!mmPanel) return null;
        mmPairPop = document.createElement('div');
        mmPairPop.id = 'mm-phone-pairing-pop';
        mmPairPop.className = 'mm-phone-pairing-pop sidecar-hw-popover sidecar-hw-pairing';
        mmPairPop.hidden = true;
        mmPairPop.innerHTML = `
            <div class="mm-phone-pop-head">
                <span class="mm-phone-pop-title"><i class="ph ph-device-mobile"></i><span>连接移动副屏</span></span>
                <button type="button" id="mm-phone-pop-close" class="mm-tray-close" aria-label="关闭配对码"><i class="ph ph-x"></i></button>
            </div>
            <div class="sidecar-hw-qr-box">
                <img id="mm-phone-qr" alt="思维导图副屏配对二维码" hidden>
                <div id="mm-phone-qr-placeholder" class="sidecar-hw-qr-loading"><i class="ph ph-spinner ph-spin"></i><span>生成配对码…</span></div>
            </div>
            <div id="mm-phone-hint" class="phone-connection-hint" role="status">手机或 iPad 连接同一 Wi-Fi 扫码即可作为左侧导图副屏</div>
            <div class="sidecar-hw-pair-links">
                <a id="mm-phone-url" target="_blank" rel="noopener noreferrer">直接打开副屏页</a>
                <button type="button" id="mm-phone-reconnect" class="sidecar-hw-sub-btn"><i class="ph ph-arrows-clockwise"></i><span>重新配对</span></button>
            </div>
        `;
        for (const evt of ['mousedown', 'mouseup', 'click', 'dblclick', 'pointerdown', 'contextmenu']) {
            mmPairPop.addEventListener(evt, e => e.stopPropagation());
        }
        mmPairPop.querySelector('#mm-phone-pop-close').onclick = () => { mmPairPop.hidden = true; };
        mmPairPop.querySelector('#mm-phone-url').onclick = e => {
            if (!e.currentTarget.getAttribute('href')) e.preventDefault();
        };
        mmPairPop.querySelector('#mm-phone-reconnect').onclick = async () => {
            await ensurePhone().start(true);
            if (isMindmapAttachedOpen()) await pushMindmapFrame({ forceHttp: true });
        };
        mmPanel.appendChild(mmPairPop);
        return mmPairPop;
    }

    async function toggleMindmapPairingPopover() {
        const pop = ensureMindmapPairingPopover();
        if (!pop) return;
        const willShow = pop.hidden;
        pop.hidden = !willShow;
        if (willShow) {
            const p = ensurePhone();
            await p.start();
            renderMindmapPairing(p.pairing);
            if (phoneOnline && isMindmapAttachedOpen()) {
                switchMobileView('mindmap');
            }
        }
    }

    function renderMindmapPairing(pairing) {
        if (!mmPairPop || mmPairPop.hidden || !phone) return;
        window.PhoneHandwriting?.renderPairing?.(phone, pairing, {
            qr: mmPairPop.querySelector('#mm-phone-qr'),
            link: mmPairPop.querySelector('#mm-phone-url'),
            hint: mmPairPop.querySelector('#mm-phone-hint'),
            placeholder: mmPairPop.querySelector('#mm-phone-qr-placeholder')
        });
    }

    // ---------- UI 同步 ----------
    function sceneShortLabel(sc, purpose) {
        if (sc === 'mindmap') return '导图';
        if (sc === 'sidecar') return '草稿';
        return purpose === 'formula' ? '公式' : '白板';
    }

    function actualMobileSceneLabel() {
        const sc = isMultiDevice() ? extendedScene : serverScene;
        if (sc === 'mindmap') return '思维导图';
        if (sc === 'sidecar') return '无界草稿本';
        return (isFormulaPhoneOpen() && !isWhiteboardOpen()) ? '公式手写' : '手写白板';
    }

    function activeExtendedDeviceLabel() {
        if (!isMultiDevice()) return '';
        const target = connectedDevices.find(d => d.id === extendedTargetId) || connectedDevices.find(d => d.isExtendedTarget);
        return target?.label || target?.name || '';
    }

    function updateExtendedBadge() {
        const statusEl = document.getElementById('extended-cursor-status');
        if (!statusEl) return;
        if (!phoneOnline) {
            statusEl.textContent = '未连接移动设备';
            return;
        }
        const devName = activeExtendedDeviceLabel();
        const devPrefix = devName ? `${devName}:` : '副屏:';
        if (extendedActive) {
            statusEl.textContent = lastOffscreenState
                ? `光标在${devName || '副屏'}(${actualMobileSceneLabel()}) · Esc 退出`
                : `跨屏已开 · ${devPrefix}${actualMobileSceneLabel()} · Esc 退出`;
        } else {
            statusEl.textContent = `${devPrefix}${actualMobileSceneLabel()} · 点击开启跨屏`;
        }
    }

    let lastDevicesRenderKey = '';
    function renderExtendedDevicesList() {
        const card = document.querySelector('#extended-cursor-dropdown .extended-cursor-card');
        const section = document.getElementById('extended-devices-section');
        const listEl = document.getElementById('extended-devices-list');
        const countEl = document.getElementById('extended-device-count');
        const multi = phoneOnline && isMultiDevice();

        if (countEl) {
            countEl.hidden = !multi;
            if (multi) countEl.textContent = String(connectedDevices.length);
        }
        if (card) card.classList.toggle('has-multi-devices', multi);
        if (!section || !listEl) return;
        section.hidden = !multi;
        if (!multi) {
            if (lastDevicesRenderKey) {
                lastDevicesRenderKey = '';
                listEl.replaceChildren();
            }
            return;
        }

        const avail = getAvailableViews();
        const renderKey = connectedDevices.map(d =>
            `${d.id}|${d.label}|${d.scene}|${d.purpose}|${d.id === extendedTargetId ? 1 : 0}`
        ).join(';') + '::' + avail.join(',');
        if (renderKey === lastDevicesRenderKey) return;
        lastDevicesRenderKey = renderKey;

        const frag = document.createDocumentFragment();
        const cycleViews = [];
        if (avail.includes('sidecar')) cycleViews.push('sidecar');
        if (avail.includes('mindmap')) cycleViews.push('mindmap');
        cycleViews.push('board');

        for (const dev of connectedDevices) {
            const isTarget = dev.id === extendedTargetId || (dev.isExtendedTarget && !extendedTargetId);
            const row = document.createElement('div');
            row.className = 'extended-device-row' + (isTarget ? ' is-target' : '');
            row.dataset.clientId = dev.id;
            row.setAttribute('role', 'listitem');

            const targetBtn = document.createElement('button');
            targetBtn.type = 'button';
            targetBtn.className = 'extended-device-target-btn';
            targetBtn.title = isTarget
                ? `${dev.label} 当前绑定为跨屏鼠标目标`
                : `点击将跨屏鼠标绑定到 ${dev.label}（原设备切为手写）`;
            targetBtn.setAttribute('aria-pressed', String(isTarget));
            const radio = document.createElement('span');
            radio.className = 'extended-device-radio';
            const nameSpan = document.createElement('span');
            nameSpan.className = 'extended-device-name';
            nameSpan.textContent = dev.label || dev.name || '设备';
            const roleSpan = document.createElement('span');
            roleSpan.className = 'extended-device-role' + (isTarget ? '' : ' is-writer');
            roleSpan.textContent = isTarget ? '跨屏' : '手写';
            targetBtn.append(radio, nameSpan, roleSpan);
            targetBtn.onclick = e => {
                e.stopPropagation();
                if (dev.id && dev.id !== extendedTargetId) {
                    setExtendedTargetDevice(dev.id);
                }
            };

            const sceneBtn = document.createElement('button');
            sceneBtn.type = 'button';
            sceneBtn.className = 'extended-device-scene-btn';
            sceneBtn.textContent = sceneShortLabel(dev.scene, dev.purpose);
            sceneBtn.title = `切换 ${dev.label} 的显示页面（当前：${sceneShortLabel(dev.scene, dev.purpose)}）`;
            sceneBtn.onclick = e => {
                e.stopPropagation();
                const idx = cycleViews.indexOf(dev.scene);
                const nextView = cycleViews[(idx + 1) % cycleViews.length] || 'board';
                switchMobileView(nextView, { userInitiated: dev.id === extendedTargetId, targetClient: dev.id });
            };

            const pingBtn = document.createElement('button');
            pingBtn.type = 'button';
            pingBtn.className = 'extended-device-ping-btn';
            pingBtn.title = `闪烁提示 ${dev.label} 屏幕以辨认设备`;
            pingBtn.setAttribute('aria-label', `识别 ${dev.label}`);
            pingBtn.innerHTML = '<i class="ph ph-sparkle"></i>';
            pingBtn.onclick = e => {
                e.stopPropagation();
                phone?.action?.('identify_device', { targetClient: dev.id });
            };

            row.append(targetBtn, sceneBtn, pingBtn);
            frag.appendChild(row);
        }
        listEl.replaceChildren(frag);
    }

    async function setExtendedTargetDevice(clientId) {
        if (!phone?.id || !clientId) return false;
        const prevTarget = extendedTargetId;
        extendedTargetId = clientId;
        lastCursorSentKey = '';
        const res = await phone.action('set_extended_target', { targetClient: clientId });
        if (!res) {
            extendedTargetId = prevTarget;
            updateExtendedUI();
            return false;
        }
        if (extendedActive) scheduleCursorSend(true);
        updateExtendedUI();
        return true;
    }

    function updateExtendedUI() {
        const wrapper = document.getElementById('extended-cursor-wrapper');
        const btn = document.getElementById('extended-cursor-btn');
        if (wrapper) wrapper.hidden = !phoneOnline;
        const devLabel = activeExtendedDeviceLabel();
        if (btn) {
            btn.classList.toggle('text-blue-600', extendedActive);
            btn.classList.toggle('bg-blue-50', extendedActive);
            btn.classList.toggle('text-gray-600', !extendedActive);
            btn.classList.toggle('is-active', extendedActive);
            btn.setAttribute('aria-pressed', String(extendedActive));
            const targetHint = devLabel ? `目标：${devLabel} · ` : '';
            btn.title = extendedActive
                ? `副屏跨屏鼠标已开启（${targetHint}当前副屏：${actualMobileSceneLabel()} · Ctrl+M 或 Esc 退出）`
                : `副屏跨屏鼠标（${targetHint}当前副屏：${actualMobileSceneLabel()} · 点击或 Ctrl+M 开启）`;
        }

        const mmPhoneBtn = document.getElementById('mindmap-phone-btn');
        if (mmPhoneBtn) {
            const mmActive = phoneOnline && (anyOnMindmap || serverScene === 'mindmap');
            mmPhoneBtn.dataset.online = String(phoneOnline);
            mmPhoneBtn.classList.toggle('is-online', phoneOnline);
            mmPhoneBtn.classList.toggle('is-active', mmActive);
            mmPhoneBtn.title = phoneOnline
                ? (mmActive ? '移动副屏正在显示思维导图（点击查看配对码）' : '移动设备已连接，点击将思维导图投屏到移动副屏')
                : '扫码连接手机 / iPad 作为左侧思维导图副屏';
        }

        const avail = new Set(getAvailableViews());
        const formulaActive = isFormulaPhoneOpen();
        const curExtScene = isMultiDevice() ? extendedScene : serverScene;
        const actualScene = curExtScene === 'mindmap' ? 'mindmap' : (curExtScene === 'sidecar' ? 'sidecar' : 'board');
        document.querySelectorAll('#extended-cursor-dropdown [data-ext-view]').forEach(item => {
            const v = item.dataset.extView;
            if (v === 'auto') {
                item.disabled = !phoneOnline;
                const isAuto = (viewPref === 'auto');
                item.classList.toggle('is-active', isAuto);
                item.setAttribute('aria-pressed', String(isAuto));
                return;
            }
            if (v === 'board') {
                item.textContent = (!isMultiDevice() && formulaActive && !isWhiteboardOpen()) ? '公式' : '白板';
                item.disabled = !phoneOnline;
                const isSel = phoneOnline && actualScene === 'board';
                item.classList.toggle('is-active', isSel);
                item.setAttribute('aria-pressed', String(isSel));
                return;
            }
            const enabled = phoneOnline && avail.has(v);
            item.disabled = !enabled;
            // 模式按钮严格反映跨屏目标设备当前真实展示的场景，绝不出现“电脑显示导图但手机还在草稿/白板”的错位
            const isSel = phoneOnline && actualScene === v;
            item.classList.toggle('is-active', isSel);
            item.setAttribute('aria-pressed', String(isSel));
        });

        renderExtendedDevicesList();
        updateExtendedBadge();
        window.SidecarHandwriting?.updateExtendUi?.();
    }

    // ---------- 连接统一 PhoneHandwriting 会话 ----------
    function ensurePhone() {
        if (phone) return phone;
        phone = window.PhoneHandwriting.connect({
            id: 'extended',
            purpose: 'whiteboard',
            engine: () => '',
            active: () => extendedActive || mirrorScene === 'mindmap' || anyOnMindmap || Boolean(mmPairPop && !mmPairPop.hidden),
            change: (data, pairing) => {
                const wasOnline = phoneOnline;
                const prevTargetId = extendedTargetId;
                phoneOnline = !!data.online;
                if (Array.isArray(data.devices)) {
                    connectedDevices = data.devices;
                }
                if (typeof data.extendedTarget === 'string') {
                    extendedTargetId = data.extendedTarget;
                }
                if (typeof data.anyOnMindmap === 'boolean') {
                    anyOnMindmap = data.anyOnMindmap;
                }
                if (typeof data.anyOnSidecar === 'boolean') {
                    anyOnSidecar = data.anyOnSidecar;
                }
                if (typeof data.scene === 'string') {
                    serverScene = data.scene;
                }
                if (typeof data.extendedScene === 'string') {
                    extendedScene = data.extendedScene;
                } else if (typeof data.scene === 'string') {
                    extendedScene = data.scene;
                }
                const pendingMirrorSwitch = Boolean(mirrorSwitchingKind || mindmapDirtyForceHttp);
                if (!anyOnMindmap && serverScene !== 'mindmap' && !pendingMirrorSwitch) {
                    mirrorScene = '';
                }
                if (extendedActive && !virtualOnlyMode) {
                    const targetChangedUnexpectedly = Boolean(prevTargetId && extendedTargetId !== prevTargetId);
                    if (!phoneOnline || targetChangedUnexpectedly) {
                        exitExtendedMode();
                        if (targetChangedUnexpectedly && phoneOnline) {
                            showExtToast('原跨屏目标设备已断开，已安全退出跨屏锁定');
                        }
                    }
                }
                if (phoneOnline && !wasOnline) {
                    if (mmPairPop) mmPairPop.hidden = true;
                    syncAvailableToServer(true);
                    // 若贴附式导图已展开且未在草稿/公式/白板书写，自动把贴附导图投到移动副屏
                    if (isMindmapAttachedOpen() && !window.SidecarHandwriting?.isActive?.()
                        && !isFormulaPhoneOpen() && !isWhiteboardOpen() && serverScene === 'board') {
                        switchMobileView('mindmap');
                    }
                }
                // 响应移动副屏顶栏区域切换按钮（多设备下仅切换发起请求的那个设备）
                if (phoneOnline && Number.isInteger(data.mirrorViewReqSeq) &&
                    data.mirrorViewReqSeq !== handledMirrorReqSeq && data.mirrorViewRequest) {
                    handledMirrorReqSeq = data.mirrorViewReqSeq;
                    const reqClient = isMultiDevice() ? (data.mirrorViewRequestClient || '') : '';
                    switchMobileView(data.mirrorViewRequest, {
                        userInitiated: !reqClient || reqClient === extendedTargetId,
                        targetClient: reqClient
                    });
                }
                renderMindmapPairing(pairing);
                updateExtendedUI();
            },
            error: () => {}
        });
        return phone;
    }

    // ---------- 绑定界面入口 ----------
    function initBindings() {
        const btn = document.getElementById('extended-cursor-btn');
        if (btn) {
            btn.addEventListener('click', e => {
                e.stopPropagation();
                toggleExtendedMode();
            });
        }
        document.querySelectorAll('#extended-cursor-dropdown [data-ext-view]').forEach(item => {
            item.addEventListener('click', e => {
                e.stopPropagation();
                let v = item.dataset.extView;
                if (!v || item.disabled) return;
                if (v === 'board' && !isMultiDevice() && isFormulaPhoneOpen() && !isWhiteboardOpen()) v = 'formula';
                switchMobileView(v, {
                    userInitiated: true,
                    targetClient: isMultiDevice() ? extendedTargetId : '',
                    targetScope: isMultiDevice() ? 'extended' : ''
                });
            });
        });
        const mmPhoneBtn = document.getElementById('mindmap-phone-btn');
        if (mmPhoneBtn) {
            mmPhoneBtn.addEventListener('click', e => {
                e.stopPropagation();
                const extSc = isMultiDevice() ? extendedScene : serverScene;
                if (phoneOnline && extSc !== 'mindmap') {
                    switchMobileView('mindmap', {
                        userInitiated: true,
                        targetClient: isMultiDevice() ? extendedTargetId : '',
                        targetScope: isMultiDevice() ? 'extended' : ''
                    });
                } else {
                    toggleMindmapPairingPopover();
                }
            });
            mmPhoneBtn.addEventListener('contextmenu', e => {
                e.preventDefault();
                e.stopPropagation();
                toggleMindmapPairingPopover();
            });
        }
        // 监听护眼 / 隐藏批注，保持导图副屏同步更新
        for (const id of ['eye-protection-btn', 'toggle-visibility-btn']) {
            document.getElementById(id)?.addEventListener('click', () => {
                if (anyOnMindmap || serverScene === 'mindmap') scheduleMindmapPush(60);
            });
        }
        // 在电脑键盘实时输入或移动编辑光标时，将变化同步流式推送到移动副屏（中文输入法拼写态防抖消闪烁）
        const handleLiveTypingSync = e => {
            if (!phoneOnline) return;
            if (isComposingIme || e.isComposing) return;
            const t = e.target;
            if (!t || t.nodeType !== 1) return;
            if ((anyOnMindmap || serverScene === 'mindmap' || mirrorScene === 'mindmap') && t.closest?.('#mindmap-panel, .mm-offscreen-editor-dock')) {
                scheduleMindmapPush(65);
            } else if ((anyOnSidecar || serverScene === 'sidecar') && extendedActive && t.closest?.('.page-wrapper, #note-modal')) {
                const p = Number(t.closest('.page-wrapper')?.dataset.pageNum)
                    || (typeof state !== 'undefined' ? Number(state.activePageNum) : 0)
                    || currentActivePdfPage();
                scheduleSidecarLivePush(p, 85);
            }
        };
        document.addEventListener('input', handleLiveTypingSync, true);
        document.addEventListener('keyup', e => {
            if (!phoneOnline) return;
            if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'Home' || e.key === 'End') {
                handleLiveTypingSync(e);
            }
        }, true);

        if (window.PhoneHandwriting?.connect) {
            ensurePhone();
        }
        updateExtendedUI();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initBindings);
    } else {
        initBindings();
    }

    // 导出全局接口
    window.ExtendedCursor = {
        toggle: toggleExtendedMode,
        enter: enterExtendedMode,
        exit: exitExtendedMode,
        isActive: () => extendedActive,
        isLockIntercepting,
        isHovering: el => Boolean(extendedActive && el && hoveredEl && (el === hoveredEl || el.contains?.(hoveredEl))),
        elementFromPoint: elementFromExtendedPoint,
        setTargetDevice: setExtendedTargetDevice,
        getState: () => ({
            active: extendedActive,
            pointerLocked,
            virtualOnlyMode,
            vx,
            vy,
            cursor: lastEffectiveCursor,
            movementScale,
            phoneOnline,
            serverScene,
            extendedScene,
            extendedTargetId,
            devices: connectedDevices.slice(),
            viewPref,
            offscreen: vx < 0 || vx >= window.innerWidth || vy < 0 || vy >= window.innerHeight
        }),
        // 供端到端自动化测试稳定驱动同一套生产逻辑
        _testSetOnline: (online, scene) => {
            phoneOnline = !!online;
            if (typeof scene === 'string') {
                serverScene = scene;
                extendedScene = scene;
            }
            updateExtendedUI();
        },
        _testEnter: (startX, startY) => {
            if (typeof startX === 'number') lastClientX = startX;
            if (typeof startY === 'number') lastClientY = startY;
            return enterExtendedMode({ forceVirtual: true });
        },
        _testMoveTo: (x, y, mods = {}) => processVirtualMove(x, y, mods, x - vx, y - vy),
        _testDown: (button = 0, mods = {}) => processVirtualDown(button, button === 0 ? 1 : button === 2 ? 2 : 4, mods),
        _testUp: (button = 0, mods = {}) => processVirtualUp(button, 0, mods),
        _testWheel: (dx, dy, mods = {}, deltaMode = 0) => processVirtualWheel(dx, dy, 0, deltaMode, mods)
    };

    window.ExtendedScreen = {
        getSceneEpoch: () => sceneEpoch,
        onZoomChanged: () => {
            cancelAllVirtualSmoothScrolls();
            invalidateBoundsCache();
            if (extendedActive) {
                scheduleCursorSend(false);
            }
        },
        resetForDocument: () => {
            cancelAllVirtualSmoothScrolls();
            if (extendedActive && !virtualOnlyMode) exitExtendedMode();
            sceneEpoch++;
            cancelPendingMirrorCaptures();
            invalidateBoundsCache();
            mirrorScene = '';
            mirrorSwitchingKind = '';
            lastAvailableKey = '';
            if (mmPairPop) mmPairPop.hidden = true;
            if (phoneOnline && (anyOnMindmap || serverScene === 'mindmap' || anyOnSidecar || serverScene === 'sidecar')) {
                switchMobileView('board', { targetScope: isMultiDevice() ? 'all' : '' });
            }
            updateExtendedUI();
        },
        onMindmapLayoutChange: () => {
            invalidateBoundsCache();
            updateExtendedUI();
            if (!phoneOnline) return;
            syncAvailableToServer(true);
            if (isMindmapAttachedOpen()) {
                if (anyOnMindmap || serverScene === 'mindmap') {
                    scheduleMindmapPush(60);
                } else if (viewPref === 'auto' && serverScene === 'board'
                    && !window.SidecarHandwriting?.isActive?.()
                    && !isFormulaPhoneOpen() && !isWhiteboardOpen()) {
                    switchMobileView('mindmap');
                }
            } else if (anyOnMindmap || serverScene === 'mindmap' || mirrorScene === 'mindmap') {
                switchMobileView(isSidecarVisible() ? 'sidecar' : 'board', {
                    targetScope: isMultiDevice() ? 'all' : ''
                });
            }
        },
        notifyMindmapChanged: () => {
            if (!phoneOnline || !isMindmapAttachedOpen()) return;
            if (anyOnMindmap || serverScene === 'mindmap' || mirrorScene === 'mindmap') {
                scheduleMindmapPush(55);
            }
        },
        notifyPdfLiveChange: pageNum => {
            if (!phoneOnline) return;
            if ((anyOnSidecar || serverScene === 'sidecar') && extendedActive && !(typeof state !== 'undefined' && state.handDrag?.isDragging)) {
                scheduleSidecarLivePush(pageNum || currentActivePdfPage(), 75);
            }
        },
        yieldToBoard,
        notifyBoardClosed,
        isNonSidecarScene,
        onSidecarExplicitActivate,
        isMultiDevice,
        setTargetDevice: setExtendedTargetDevice,
        setViewPref: (v, opts = {}) => switchMobileView(v, { userInitiated: true, ...opts }),
        getViewPref: () => viewPref,
        openMindmapPairing: toggleMindmapPairingPopover,
        getState: () => ({
            phoneOnline,
            serverScene,
            extendedScene,
            extendedTargetId,
            devices: connectedDevices.slice(),
            anyOnMindmap,
            anyOnSidecar,
            mirrorScene,
            viewPref,
            available: getAvailableViews()
        })
    };
})();
