        let wheelZoomRafId = 0;
        let pendingWheelZoomSteps = 0;
        let wheelPoint = null;

        const DIRECTIONAL_SNAP_TOOLS = new Set([
            'highlight-block',
            'line',
            'free-parenthesis',
            'arrow',
            'implies',
            'equivalence',
            'brace'
        ]);
        const MULTI_PHASE_DRAWING_TOOLS = new Set([
            'highlight-block',
            'free-parenthesis',
            'brace'
        ]);
        let isCtrlKeyPressed = false;
        let hasDrawingWindowWheelGuard = false;

        function cancelPendingWheelZoom() {
            if (wheelZoomRafId) cancelAnimationFrame(wheelZoomRafId);
            wheelZoomRafId = 0;
            pendingWheelZoomSteps = 0;
            wheelPoint = null;
        }

        function isActiveDirectionalDrawing() {
            return Boolean(
                state.drawingArrow?.isDrawing &&
                DIRECTIONAL_SNAP_TOOLS.has(state.drawingArrow.type)
            );
        }

        function applyDirectionalAxisSnap(startX, startY, currentX, currentY, snapEnabled) {
            if (!snapEnabled) return { x: currentX, y: currentY };
            const dx = currentX - startX;
            const dy = currentY - startY;
            if (Math.abs(dx) >= Math.abs(dy)) {
                return { x: currentX, y: startY };
            }
            return { x: startX, y: currentY };
        }

        function applyStandaloneContainerWheelScroll(e) {
            const container = els.container;
            if (!container) return;
            if (e.deltaX !== 0 && Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
                const hScrollChild = e.target?.closest?.('.katex-display, pre, code');
                if (hScrollChild && hScrollChild.scrollWidth > hScrollChild.clientWidth) {
                    const scalePx = e.deltaMode === 1 ? 34 : (e.deltaMode === 2 ? hScrollChild.clientWidth * 0.85 : 1);
                    hScrollChild.scrollLeft += e.deltaX * scalePx;
                    return;
                }
                const absDelta = Math.abs(e.deltaX);
                if (absDelta < 5) return;
                container.scrollLeft += e.deltaX * 1.5;
                return;
            }
            const scalePxY = e.deltaMode === 1
                ? 34
                : (e.deltaMode === 2 ? (container.clientHeight || window.innerHeight) * 0.85 : 1);
            const scalePxX = e.deltaMode === 1
                ? 34
                : (e.deltaMode === 2 ? (container.clientWidth || window.innerWidth) * 0.85 : 1);
            if (e.shiftKey && !e.deltaX && e.deltaY) {
                container.scrollLeft += e.deltaY * scalePxY;
                return;
            }
            if (e.deltaY) container.scrollTop += e.deltaY * scalePxY;
            if (e.deltaX) container.scrollLeft += e.deltaX * scalePxX;
        }

        function onDrawingWindowWheelGuard(e) {
            if (!isActiveDirectionalDrawing()) {
                detachDrawingWindowWheelGuard();
                return;
            }
            if (!e.ctrlKey || e.defaultPrevented) return;
            e.preventDefault();
            cancelPendingWheelZoom();
            isCtrlKeyPressed = true;
            applyStandaloneContainerWheelScroll(e);
            if (Number.isFinite(state.drawingArrow.lastClientX) && Number.isFinite(state.drawingArrow.lastClientY)) {
                updateActiveDrawingPreview(state.drawingArrow.lastClientX, state.drawingArrow.lastClientY, isCtrlKeyPressed);
            }
        }

        function attachDrawingWindowWheelGuard() {
            if (hasDrawingWindowWheelGuard) return;
            hasDrawingWindowWheelGuard = true;
            window.addEventListener('wheel', onDrawingWindowWheelGuard, { passive: false });
        }

        function detachDrawingWindowWheelGuard() {
            if (!hasDrawingWindowWheelGuard) return;
            hasDrawingWindowWheelGuard = false;
            window.removeEventListener('wheel', onDrawingWindowWheelGuard, { passive: false });
        }

        function computeWheelZoomNextScale(currentScale, stepUnits) {
            if (!stepUnits) return currentScale;
            let next = currentScale;
            const dir = stepUnits > 0 ? 1 : -1;
            let rem = Math.abs(stepUnits);
            while (rem > 1e-6) {
                const frac = Math.min(1, rem);
                // 100% 附近保持 0.10 精确步进，高倍率下按当前比例约 12% 等比缩放（5% 对齐），避免 200%~500% 滚轮缩放极慢。
                const step = (next <= 1.15 && dir > 0) || (next <= 1.25 && dir < 0)
                    ? 0.1
                    : Math.max(0.1, Math.round(next * 0.12 * 20) / 20);
                next = Math.round((next + dir * step * frac) * 1000) / 1000;
                if (next >= 5.0) { next = 5.0; break; }
                if (next <= 0.5) { next = 0.5; break; }
                rem -= frac;
            }
            return next;
        }

        // 仅在主阅读容器上挂载非被动滚轮拦截，彻底释放侧栏、导图、对话等全站面板的合成器原生丝滑滚动
        (els.container || window).addEventListener('wheel', (e) => {
            if (e.ctrlKey) { 
                e.preventDefault(); 
                if (isActiveDirectionalDrawing()) {
                    // 绘制可选方向批注期间按住 Ctrl 仅用于水平/竖直吸附，屏蔽缩放并执行单独滚轮滚动
                    cancelPendingWheelZoom();
                    isCtrlKeyPressed = true;
                    if (e.clientX || e.clientY) {
                        state.drawingArrow.lastClientX = e.clientX;
                        state.drawingArrow.lastClientY = e.clientY;
                    }
                    applyStandaloneContainerWheelScroll(e);
                    if (Number.isFinite(state.drawingArrow.lastClientX) && Number.isFinite(state.drawingArrow.lastClientY)) {
                        updateActiveDrawingPreview(state.drawingArrow.lastClientX, state.drawingArrow.lastClientY, isCtrlKeyPressed);
                    }
                    return;
                }
                if (!e.deltaY) return;
                let units;
                if (e.deltaMode === 1) {
                    units = Math.max(1, Math.min(3, Math.round(Math.abs(e.deltaY) / 3)));
                } else if (e.deltaMode === 2) {
                    units = 2;
                } else {
                    const absY = Math.abs(e.deltaY);
                    units = absY < 50 ? (absY / 100) : Math.max(1, Math.min(3, Math.round(absY / 100)));
                }
                pendingWheelZoomSteps += (e.deltaY > 0 ? -units : units);
                wheelPoint = e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : null;
                if (!wheelZoomRafId) {
                    wheelZoomRafId = requestAnimationFrame(() => {
                        wheelZoomRafId = 0;
                        const steps = pendingWheelZoomSteps;
                        pendingWheelZoomSteps = 0;
                        if (steps) updateZoom(computeWheelZoomNextScale(state.scale, steps), wheelPoint);
                        wheelPoint = null;
                    });
                }
            } else if (e.deltaX !== 0 && Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
                const hScrollChild = e.target?.closest?.('.katex-display, pre, code');
                if (hScrollChild && hScrollChild.scrollWidth > hScrollChild.clientWidth) return;
                // 🌟 【终极极速版】横向滚动
                e.preventDefault();
                
                const absDelta = Math.abs(e.deltaX);
                if (absDelta < 5) return;

                const moveAmount = e.deltaX * 1.5;
                els.container.scrollLeft += moveAmount;
            }
        }, { passive: false });

        function resetActiveDrawingState() {
            document.getElementById('temp-drawing-svg')?.remove();
            state.drawingArrow.isDrawing = false;
            state.drawingArrow.phase = undefined;
            state.drawingArrow.type = undefined;
            state.drawingArrow.pageWrapper = null;
            state.drawingArrow.tempSvgLine = null;
            state.drawingArrow.endX = undefined;
            state.drawingArrow.endY = undefined;
            state.drawingArrow.thickness = undefined;
            state.drawingArrow.depth = undefined;
            state.drawingArrow.finalLocalX = undefined;
            state.drawingArrow.finalLineOffset = undefined;
            state.drawingArrow.lastClientX = undefined;
            state.drawingArrow.lastClientY = undefined;
            detachDrawingWindowWheelGuard();
        }

        function cancelActiveDrawing() {
            if (!state.drawingArrow?.isDrawing) return;
            resetActiveDrawingState();
        }

        function projectFreeParenthesisLocal(drawingArrow, currentX, currentY) {
            const dx = currentX - drawingArrow.startX;
            const dy = currentY - drawingArrow.startY;
            const angleRad = Math.atan2(drawingArrow.endY - drawingArrow.startY, drawingArrow.endX - drawingArrow.startX);
            const localX = dx * Math.cos(angleRad) + dy * Math.sin(angleRad);
            const localY = -dx * Math.sin(angleRad) + dy * Math.cos(angleRad);
            const h = drawingArrow.thickness;
            const yOffset = localY - h / 2;
            return { localX, localY, h, yOffset, lineOffset: yOffset / h };
        }

        function updateActiveDrawingPreview(clientX, clientY, ctrlKey) {
            if (!['arrow', 'brace', 'line', 'rect', 'implies', 'equivalence', 'highlight-block', 'free-parenthesis'].includes(state.currentTool)) return;
            if (!state.drawingArrow.isDrawing || !state.drawingArrow.pageWrapper || !state.drawingArrow.tempSvgLine) return;

            const rect = state.drawingArrow.pageWrapper.getBoundingClientRect();
            state.drawingArrow.lastClientX = clientX;
            state.drawingArrow.lastClientY = clientY;
            let currentX = clientX - rect.left;
            let currentY = clientY - rect.top;

            const sidecarMin = typeof SIDECAR_X_MIN === 'number' ? SIDECAR_X_MIN : 0.98;
            if (currentX > rect.width * sidecarMin && typeof toggleSidecar === 'function') {
                toggleSidecar(true, true);
            }

            // 💡 【阶段一】按住 Ctrl 启用水平/竖直吸附；不按 Ctrl 时所有方向批注均完全自由绘制
            if (DIRECTIONAL_SNAP_TOOLS.has(state.drawingArrow.type) && state.drawingArrow.phase === 1) {
                const snapped = applyDirectionalAxisSnap(
                    state.drawingArrow.startX,
                    state.drawingArrow.startY,
                    currentX,
                    currentY,
                    Boolean(ctrlKey)
                );
                currentX = snapped.x;
                currentY = snapped.y;
            }

            // 🚀 【核心隔离区】：自由高亮块的专属逻辑流 (支持带圆角的旋转矩形)
            if (state.drawingArrow.type === 'highlight-block') {
                window.ExtendedScreen?.notifyPdfLiveChange?.(state.drawingArrow.pageNum);
                if (state.drawingArrow.phase === 1) {
                    state.drawingArrow.endX = currentX;
                    state.drawingArrow.endY = currentY;
                    
                    // 运用三角函数计算两点距离与绝对旋转角度
                    const dx = currentX - state.drawingArrow.startX;
                    const dy = currentY - state.drawingArrow.startY;
                    const length = Math.hypot(dx, dy);
                    const angle = Math.atan2(dy, dx) * (180 / Math.PI);
                    
                    state.drawingArrow.tempSvgLine.setAttribute("width", length);
                    // 将矩形原点锁定在起始处，并旋转
                    state.drawingArrow.tempSvgLine.setAttribute("transform", `translate(${state.drawingArrow.startX}, ${state.drawingArrow.startY}) rotate(${angle})`);
                } else if (state.drawingArrow.phase === 2) {
                    const x1 = state.drawingArrow.startX, y1 = state.drawingArrow.startY;
                    const x2 = state.drawingArrow.endX, y2 = state.drawingArrow.endY;
                    // 点到直线的垂直距离
                    const num = Math.abs((y2 - y1)*currentX - (x2 - x1)*currentY + x2*y1 - y2*x1);
                    const den = Math.hypot(y2 - y1, x2 - x1);
                    const distance = den === 0 ? 0 : num / den;
                    
                    state.drawingArrow.thickness = Math.max(6, distance * 2); 
                    state.drawingArrow.tempSvgLine.setAttribute("height", state.drawingArrow.thickness);
                    // 保持轴线绝对居中
                    state.drawingArrow.tempSvgLine.setAttribute("y", -state.drawingArrow.thickness / 2); 
                }
                return; // 🛑 独立闭环，拦截后续常规图形代码
            }

            // 🚀 【核心隔离区】：任意方向大括号的专属逻辑流 (阶段一定方向与跨度，阶段二定朝向与弧度深度)
            if (state.drawingArrow.type === 'brace') {
                window.ExtendedScreen?.notifyPdfLiveChange?.(state.drawingArrow.pageNum);
                if (state.drawingArrow.phase === 1) {
                    state.drawingArrow.endX = currentX;
                    state.drawingArrow.endY = currentY;
                    state.drawingArrow.tempSvgLine.setAttribute(
                        "d",
                        `M ${state.drawingArrow.startX} ${state.drawingArrow.startY} L ${currentX} ${currentY}`
                    );
                } else if (state.drawingArrow.phase === 2) {
                    const x1 = state.drawingArrow.startX, y1 = state.drawingArrow.startY;
                    const x2 = state.drawingArrow.endX, y2 = state.drawingArrow.endY;
                    const dx = x2 - x1, dy = y2 - y1;
                    const len = Math.hypot(dx, dy);
                    if (len > 0) {
                        const nx = -dy / len;
                        const ny = dx / len;
                        const signedDist = (currentX - x1) * nx + (currentY - y1) * ny;
                        const minDepth = 6 * state.scale;
                        const prevSign = (state.drawingArrow.depth || 0) < 0 ? -1 : 1;
                        const sign = Math.abs(signedDist) < 1e-6 ? prevSign : (signedDist < 0 ? -1 : 1);
                        state.drawingArrow.depth = sign * Math.max(minDepth, Math.abs(signedDist));
                        state.drawingArrow.tempSvgLine.setAttribute(
                            "d",
                            getDirectionalBracePath(x1, y1, x2, y2, state.drawingArrow.depth)
                        );
                    }
                }
                return; // 🛑 独立闭环，拦截后续常规图形代码
            }

            // 🚀 【核心隔离区】：三段式自由跨行括号专属逻辑流
            if (state.drawingArrow.type === 'free-parenthesis') {
                const g = state.drawingArrow.tempSvgLine;
                const leftP = g.querySelector('.fp-left');
                const rightP = g.querySelector('.fp-right');
                const baseL = g.querySelector('.fp-base');
                const assistL = g.querySelector('.fp-assist');
                
                const dx = currentX - state.drawingArrow.startX;
                const dy = currentY - state.drawingArrow.startY;

                if (state.drawingArrow.phase === 1) {
                    // Phase 1: 确定方向轴
                    state.drawingArrow.endX = currentX;
                    state.drawingArrow.endY = currentY;
                    const angle = Math.atan2(dy, dx) * (180 / Math.PI);
                    const length = Math.hypot(dx, dy);
                    
                    g.setAttribute("transform", `translate(${state.drawingArrow.startX}, ${state.drawingArrow.startY}) rotate(${angle})`);
                    baseL.setAttribute("x2", length); baseL.setAttribute("y2", 0);
                } 
                else if (state.drawingArrow.phase === 2) {
                    // Phase 2: 确定高度 (点到直线距离)
                    const x1 = state.drawingArrow.startX, y1 = state.drawingArrow.startY;
                    const x2 = state.drawingArrow.endX, y2 = state.drawingArrow.endY;
                    const num = Math.abs((y2 - y1)*currentX - (x2 - x1)*currentY + x2*y1 - y2*x1);
                    const den = Math.hypot(y2 - y1, x2 - x1);
                    state.drawingArrow.thickness = Math.max(12, den === 0 ? 0 : num / den);
                    
                    const h = state.drawingArrow.thickness;
                    const { tipOffset, ctrlOffset } = getFreeParenthesisMetrics(state.scale);
                    leftP.setAttribute("d", `M ${tipOffset} 0 Q ${-ctrlOffset} ${h/2} ${tipOffset} ${h}`);
                    // 辅助线移到下方暗示行高
                    baseL.setAttribute("y1", h); baseL.setAttribute("y2", h);
                } 
                else if (state.drawingArrow.phase === 3) {
                    // Phase 3: 右括号自由跟随鼠标吸附（不再做阶梯量子划分，自由平滑移动）
                    const { localX, h, yOffset, lineOffset } = projectFreeParenthesisLocal(state.drawingArrow, currentX, currentY);
                    const { tipOffset, ctrlOffset } = getFreeParenthesisMetrics(state.scale);
                    
                    state.drawingArrow.finalLocalX = localX;
                    state.drawingArrow.finalLineOffset = lineOffset;
                    
                    // 右括号：X轴平滑，Y轴自由平滑无阶梯跳跃
                    rightP.setAttribute("d", `M ${localX - tipOffset} ${yOffset} Q ${localX + ctrlOffset} ${yOffset + h/2} ${localX - tipOffset} ${yOffset + h}`);
                    
                    // 视觉连线指示左右括号对应
                    assistL.setAttribute("x1", tipOffset); assistL.setAttribute("y1", h/2);
                    assistL.setAttribute("x2", localX - tipOffset); assistL.setAttribute("y2", yOffset + h/2);
                }
                return; // 🛑 独立闭环，拦截后续常规图形代码
            }

            state.drawingArrow.endX = currentX;
            state.drawingArrow.endY = currentY;

            if (state.drawingArrow.type === 'arrow' || state.drawingArrow.type === 'line') {
                state.drawingArrow.tempSvgLine.setAttribute("x2", currentX);
                state.drawingArrow.tempSvgLine.setAttribute("y2", currentY);
            } else if (state.drawingArrow.type === 'rect') {
                const minX = Math.min(state.drawingArrow.startX, currentX);
                const minY = Math.min(state.drawingArrow.startY, currentY);
                const w = Math.abs(currentX - state.drawingArrow.startX);
                const h = Math.abs(currentY - state.drawingArrow.startY);
                state.drawingArrow.tempSvgLine.setAttribute("x", minX);
                state.drawingArrow.tempSvgLine.setAttribute("y", minY);
                state.drawingArrow.tempSvgLine.setAttribute("width", w);
                state.drawingArrow.tempSvgLine.setAttribute("height", h);
            } else if (['implies', 'equivalence'].includes(state.drawingArrow.type)) {
                state.drawingArrow.tempSvgLine.setAttribute("d", getImpliesPath(state.drawingArrow.startX, state.drawingArrow.startY, currentX, currentY, state.scale, state.drawingArrow.type === 'equivalence'));
            }
        }

        function syncCtrlSnapState(nextPressed) {
            const normalized = Boolean(nextPressed);
            if (isCtrlKeyPressed === normalized) return;
            isCtrlKeyPressed = normalized;
            if (
                state.drawingArrow?.isDrawing &&
                state.drawingArrow.phase === 1 &&
                DIRECTIONAL_SNAP_TOOLS.has(state.drawingArrow.type) &&
                Number.isFinite(state.drawingArrow.lastClientX) &&
                Number.isFinite(state.drawingArrow.lastClientY)
            ) {
                updateActiveDrawingPreview(state.drawingArrow.lastClientX, state.drawingArrow.lastClientY, isCtrlKeyPressed);
            }
        }

        window.addEventListener('keydown', (e) => {
            if (e.key === 'Control' || e.ctrlKey) {
                syncCtrlSnapState(true);
            }
        });
        window.addEventListener('keyup', (e) => {
            if (e.key === 'Control') {
                syncCtrlSnapState(Boolean(e.ctrlKey));
            }
        });
        window.addEventListener('blur', () => {
            syncCtrlSnapState(false);
        });

        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && state.drawingArrow?.isDrawing) {
                cancelActiveDrawing();
            }
        });

        document.addEventListener('mousedown', (e) => {
            if (e.button !== 0) return;
            if (e.target.closest('header') || e.target.closest('#note-modal') || e.target.closest('.mm-offscreen-editor-dock') || e.target.closest('.latex-live-preview')) return;
            isCtrlKeyPressed = Boolean(e.ctrlKey);

            // 🚀 【阶段二/三：多阶段复杂图形拦截器 (自由高亮块 & 自由跨行括号 & 任意方向大括号)】
            if (MULTI_PHASE_DRAWING_TOOLS.has(state.currentTool) && state.drawingArrow.isDrawing && state.drawingArrow.type === state.currentTool) {
                if (!e.target.closest('.page-wrapper') && !e.target.closest('#viewer-container')) return;
                window.blurReaderFocusWithin?.();
                e.preventDefault();
                if (typeof ensureAnnotationLayer === 'function') ensureAnnotationLayer(state.drawingArrow.pageNum);
                const rect = state.drawingArrow.pageWrapper.getBoundingClientRect();
                
                if (state.currentTool === 'highlight-block' && state.drawingArrow.phase === 2) {
                    const targetPage = state.drawingArrow.pageNum;
                    const start = { x: state.drawingArrow.startX / rect.width, y: state.drawingArrow.startY / rect.height };
                    const end = { x: state.drawingArrow.endX / rect.width, y: state.drawingArrow.endY / rect.height };
                    const thickness = state.drawingArrow.thickness / rect.width;
                    document.getElementById('temp-drawing-svg')?.remove();
                    performAction(() => {
                        addAnnotation(targetPage, {
                            id: nextAnnotationId(),
                            type: 'highlight-block',
                            color: state.currentColor,
                            start,
                            end,
                            thickness, // 依据容器宽度计算相对比例
                            note: '', text: '[自由高亮块]', timestamp: new Date().toLocaleString()
                        });
                    }, [targetPage]);
                    if (typeof queuePdfWindowRefresh === 'function') queuePdfWindowRefresh();
                    resetActiveDrawingState();
                    return; // 拦截结束，直接退出
                }

                if (state.currentTool === 'brace' && state.drawingArrow.phase === 2) {
                    const targetPage = state.drawingArrow.pageNum;
                    const start = { x: state.drawingArrow.startX / rect.width, y: state.drawingArrow.startY / rect.height };
                    const end = { x: state.drawingArrow.endX / rect.width, y: state.drawingArrow.endY / rect.height };
                    const finalDepth = Number.isFinite(state.drawingArrow.depth) ? state.drawingArrow.depth : 12 * state.scale;
                    const depth = finalDepth / rect.width;
                    document.getElementById('temp-drawing-svg')?.remove();
                    performAction(() => {
                        addAnnotation(targetPage, {
                            id: nextAnnotationId(),
                            type: 'brace',
                            color: state.currentColor,
                            start,
                            end,
                            depth,
                            note: '', text: '[大括号]', timestamp: new Date().toLocaleString()
                        });
                    }, [targetPage]);
                    if (typeof queuePdfWindowRefresh === 'function') queuePdfWindowRefresh();
                    resetActiveDrawingState();
                    return;
                }

                if (state.currentTool === 'free-parenthesis') {
                    if (state.drawingArrow.phase === 2) {
                        // 阶段2点击：定高完成，进入阶段3（右括号自由跟随吸附）
                        state.drawingArrow.phase = 3;
                        
                        const g = state.drawingArrow.tempSvgLine;
                        if (g) {
                            // 隐藏阶段1/2的基准辅助线，呈现清爽视角
                            const baseL = g.querySelector('.fp-base');
                            if (baseL) baseL.style.display = 'none';

                            const rightP = g.querySelector('.fp-right');
                            const assistL = g.querySelector('.fp-assist');
                            const currentX = e.clientX - rect.left;
                            const currentY = e.clientY - rect.top;
                            const { localX, h, yOffset, lineOffset } = projectFreeParenthesisLocal(state.drawingArrow, currentX, currentY);

                            state.drawingArrow.finalLocalX = localX;
                            state.drawingArrow.finalLineOffset = lineOffset;
                            const { tipOffset, ctrlOffset } = getFreeParenthesisMetrics(state.scale);

                            if (rightP) {
                                rightP.setAttribute("d", `M ${localX - tipOffset} ${yOffset} Q ${localX + ctrlOffset} ${yOffset + h/2} ${localX - tipOffset} ${yOffset + h}`);
                            }
                            if (assistL) {
                                assistL.setAttribute("x1", tipOffset); assistL.setAttribute("y1", h/2);
                                assistL.setAttribute("x2", localX - tipOffset); assistL.setAttribute("y2", yOffset + h/2);
                            }
                        }
                        return; 
                    } else if (state.drawingArrow.phase === 3) {
                        // 阶段3点击：定型并保存
                        const targetPage = state.drawingArrow.pageNum;
                        const currentX = e.clientX - rect.left;
                        const currentY = e.clientY - rect.top;
                        const { localX, lineOffset } = projectFreeParenthesisLocal(state.drawingArrow, currentX, currentY);

                        const finalLocalX = state.drawingArrow.finalLocalX !== undefined ? state.drawingArrow.finalLocalX : localX;
                        const finalLineOffset = state.drawingArrow.finalLineOffset !== undefined ? state.drawingArrow.finalLineOffset : lineOffset;
                        const start = { x: state.drawingArrow.startX / rect.width, y: state.drawingArrow.startY / rect.height };
                        const end = { x: state.drawingArrow.endX / rect.width, y: state.drawingArrow.endY / rect.height };
                        const thickness = state.drawingArrow.thickness / rect.height;

                        document.getElementById('temp-drawing-svg')?.remove();
                        performAction(() => {
                            addAnnotation(targetPage, {
                                id: nextAnnotationId(),
                                type: 'free-parenthesis',
                                color: state.currentColor,
                                start,
                                end,
                                thickness, 
                                localX: finalLocalX / rect.width,
                                lineOffset: finalLineOffset,
                                note: '', text: '[自由括号]', timestamp: new Date().toLocaleString()
                            });
                        }, [targetPage]);
                        if (typeof queuePdfWindowRefresh === 'function') queuePdfWindowRefresh();
                        resetActiveDrawingState();
                        return; 
                    }
                }
            }

            if (['arrow', 'brace', 'line', 'rect', 'implies', 'equivalence', 'highlight-block', 'free-parenthesis'].includes(state.currentTool)) {
                const wrapper = e.target.closest('.page-wrapper');
                if (!wrapper) return;
                // preventDefault 会阻止浏览器失焦，主动释放停留在侧栏/浮窗/导图/输入框里的焦点。
                window.blurReaderFocusWithin?.();
                e.preventDefault();
                // ⚠️ 先用 wrapper 的 client rect 对齐批注层，再取坐标：批注层若还挂着上一次
                // 缩放的临时 transform，拖拽预览就会画进一个被缩放过的坐标系里，表现为
                // "条带不在鼠标下方、松手后又跳回正确位置"。
                if (typeof ensureAnnotationLayer === 'function') ensureAnnotationLayer(wrapper.dataset.pageNum);
                const rect = wrapper.getBoundingClientRect();
                
                // 注入初始状态与 phase 1 标识
                state.drawingArrow = {
                    isDrawing: true,
                    phase: 1, 
                    startX: e.clientX - rect.left,
                    startY: e.clientY - rect.top,
                    pageWrapper: wrapper,
                    pageNum: parseInt(wrapper.dataset.pageNum),
                    tempSvgLine: null
                };
                
                const svgNS = "http://www.w3.org/2000/svg";
                const svg = document.createElementNS(svgNS, "svg");
                svg.setAttribute("class", "vector-svg");
                svg.id = "temp-drawing-svg";
                let shape;
                
                if (state.currentTool === 'arrow' || state.currentTool === 'line') {
                    shape = document.createElementNS(svgNS, "line");
                    shape.setAttribute("x1", state.drawingArrow.startX); shape.setAttribute("y1", state.drawingArrow.startY);
                    shape.setAttribute("x2", state.drawingArrow.startX); shape.setAttribute("y2", state.drawingArrow.startY);
                    shape.setAttribute("stroke", state.currentColor); 
                    shape.setAttribute("stroke-width", "2"); 
                    shape.setAttribute("opacity", "0.5");
                } else if (state.currentTool === 'highlight-block') {
                    shape = document.createElementNS(svgNS, "rect");
                    shape.setAttribute("x", "0");
                    shape.setAttribute("y", "-2");
                    shape.setAttribute("width", "0");
                    shape.setAttribute("height", "4");
                    shape.setAttribute("rx", "4");
                    shape.setAttribute("fill", state.currentColor);
                    shape.setAttribute("stroke", "none");
                    shape.setAttribute("opacity", "0.45");
                    shape.style.mixBlendMode = "multiply";
                } else if (state.currentTool === 'free-parenthesis') {
                    shape = document.createElementNS(svgNS, "g");
                    shape.innerHTML = `
                        <path class="fp-left" fill="none" stroke="${state.currentColor}" stroke-width="2"></path>
                        <path class="fp-right" fill="none" stroke="${state.currentColor}" stroke-width="2"></path>
                        <line class="fp-base" stroke="${state.currentColor}" stroke-dasharray="4 4" stroke-width="1" opacity="0.4"></line>
                        <line class="fp-assist" stroke="${state.currentColor}" stroke-dasharray="2 4" stroke-width="1" opacity="0.2"></line>
                    `;
                } else if (state.currentTool === 'rect') {
                    shape = document.createElementNS(svgNS, "rect");
                    shape.setAttribute("x", state.drawingArrow.startX); shape.setAttribute("y", state.drawingArrow.startY);
                    shape.setAttribute("width", "0"); shape.setAttribute("height", "0");
                    shape.setAttribute("fill", "none");
                    shape.setAttribute("stroke", state.currentColor); 
                    shape.setAttribute("stroke-width", "2"); 
                    shape.setAttribute("opacity", "0.5");
                } else if (['implies', 'equivalence'].includes(state.currentTool)) {
                    shape = document.createElementNS(svgNS, "path");
                    shape.setAttribute("d", getImpliesPath(state.drawingArrow.startX, state.drawingArrow.startY, state.drawingArrow.startX, state.drawingArrow.startY, state.scale, state.currentTool === 'equivalence'));
                    shape.setAttribute("fill", "none");
                    shape.setAttribute("stroke", state.currentColor); 
                    shape.setAttribute("stroke-width", "2"); 
                    shape.setAttribute("opacity", "0.5");
                } else {
                    shape = document.createElementNS(svgNS, "path");
                    shape.setAttribute("d", `M ${state.drawingArrow.startX} ${state.drawingArrow.startY} L ${state.drawingArrow.startX} ${state.drawingArrow.startY}`);
                    shape.setAttribute("fill", "none");
                    shape.setAttribute("stroke", state.currentColor); 
                    shape.setAttribute("stroke-width", "2"); 
                    shape.setAttribute("stroke-linecap", "round");
                    shape.setAttribute("stroke-linejoin", "round");
                    shape.setAttribute("opacity", "0.5");
                }
                
                svg.appendChild(shape);
                wrapper.querySelector('.annotation-layer').appendChild(svg);
                state.drawingArrow.tempSvgLine = shape; 
                state.drawingArrow.type = state.currentTool; 
                state.drawingArrow.lastClientX = e.clientX;
                state.drawingArrow.lastClientY = e.clientY;
                if (DIRECTIONAL_SNAP_TOOLS.has(state.drawingArrow.type)) {
                    attachDrawingWindowWheelGuard();
                }
            }
        });

        document.addEventListener('mousemove', (e) => {
            isCtrlKeyPressed = Boolean(e.ctrlKey);
            if (['arrow', 'brace', 'line', 'rect', 'implies', 'equivalence', 'highlight-block', 'free-parenthesis'].includes(state.currentTool) && state.drawingArrow.isDrawing) {
                updateActiveDrawingPreview(e.clientX, e.clientY, e.ctrlKey);
            }
             
            if (state.draggingBubble && state.draggingBubble.isPressed) {
                const { startX, startY, baseRx, baseRy, ax, ay, el, tail, wrapperW, wrapperH } = state.draggingBubble;
                const dx = e.clientX - startX;
                const dy = e.clientY - startY;
                
                // 拖动阈值判定
                if (!state.draggingBubble.isDragging && Math.hypot(dx, dy) > 5) {
                    state.draggingBubble.isDragging = true;
                    document.body.style.cursor = 'grabbing';
                    el.style.zIndex = 9999;
                }

                if (state.draggingBubble.isDragging) {
                    e.preventDefault();
                    // 转换出新的相对偏移量
                    const newRx = baseRx + (dx / wrapperW);
                    const newRy = baseRy + (dy / wrapperH);
                    
                    const newCx = (ax + newRx) * wrapperW;
                    const newCy = (ay + newRy) * wrapperH;
                    
                    el.style.left = `${newCx}px`;
                    el.style.top = `${newCy}px`;
                    
                    updateBubbleTail(tail, newCx, newCy, ax * wrapperW, ay * wrapperH, state.scale);
                    
                    state.draggingBubble.currentRx = newRx;
                    state.draggingBubble.currentRy = newRy;
                }
                return; 
            }

            if (state.draggingText.isPressed && draggingElement) {
                if (e.buttons !== 1) {
                    if (state.draggingText.isDragging) {
                        if (draggingElement.parentNode === document.body) draggingElement.remove();
                        refreshUI(); 
                    }
                    state.draggingText.isPressed = false;
                    state.draggingText.isDragging = false;
                    draggingElement = null;
                    document.body.style.cursor = '';
                    return;
                }

                const dx = e.clientX - state.draggingText.startX;
                const dy = e.clientY - state.draggingText.startY;
                const dist = Math.hypot(dx, dy);

                if (!state.draggingText.isDragging && dist > 10) {
                    state.draggingText.isDragging = true;
                    const rect = draggingElement.getBoundingClientRect();
                    const scale = textResizeScale(draggingElement);
                    draggingElement.style.position = 'fixed';
                    draggingElement.style.left = rect.left + 'px';
                    draggingElement.style.top = rect.top + 'px';
                    draggingElement.style.width = (rect.width / scale) + 'px';
                    draggingElement.style.transform = scale === 1 ? '' : `scale(${scale})`;
                    draggingElement.style.zIndex = 9999;
                    draggingElement.style.cursor = 'grabbing';
                    draggingElement.classList.add('dragging'); 
                    draggingElement.style.pointerEvents = 'none'; 
                    document.body.appendChild(draggingElement);
                    const startWrapper = document.getElementById(`page-wrapper-${state.draggingText.pageNum}`);
                    state.draggingText.cachedWrapperRight = startWrapper ? startWrapper.getBoundingClientRect().right : Infinity;
                }

                if (state.draggingText.isDragging) {
                    e.preventDefault();
                    draggingElement.style.left = (e.clientX - state.draggingText.offsetX) + 'px';
                    draggingElement.style.top = (e.clientY - state.draggingText.offsetY) + 'px';

                    if (!state.isSidecarOpen && !document.body.classList.contains('show-sidecars') && typeof toggleSidecar === 'function') {
                        const rightEdge = state.draggingText.cachedWrapperRight ?? Infinity;
                        if (e.clientX > rightEdge - 20) toggleSidecar(true, true);
                    }
                }
             }
        });

        els.container.addEventListener('scroll', () => {
            if (state.drawingArrow?.isDrawing && Number.isFinite(state.drawingArrow.lastClientX) && Number.isFinite(state.drawingArrow.lastClientY)) {
                updateActiveDrawingPreview(state.drawingArrow.lastClientX, state.drawingArrow.lastClientY, isCtrlKeyPressed);
            }
        }, { passive: true });
        document.addEventListener('mouseup', (e) => {
            if (state.draggingBubble && state.draggingBubble.isPressed) {
                if (state.draggingBubble.isDragging) {
                    const { anno, pageNum, currentRx, currentRy } = state.draggingBubble;
                    performAction(() => {
                        const targetAnno = state.annotations[pageNum].find(a => a.id === anno.id);
                        if (targetAnno) {
                            targetAnno.bubbleOffset = { x: currentRx, y: currentRy };
                        }
                    }, [pageNum]);
                }
                state.draggingBubble = null;
                document.body.style.cursor = '';
                return;
            }

            if (state.draggingText.isPressed) {
                const { id, pageNum, offsetX, offsetY, isDragging } = state.draggingText;
                
                if (isDragging && draggingElement) {
                    draggingElement.style.display = 'none'; 
                    const hitFn = window.ExtendedCursor?.elementFromPoint || document.elementFromPoint.bind(document);
                    const elemBelow = hitFn(e.clientX, e.clientY);
                    draggingElement.style.display = 'block'; 
                    
                    const targetWrapper = elemBelow ? elemBelow.closest('.page-wrapper') : null;
                    
                    if (targetWrapper) {
                        const targetPageNum = parseInt(targetWrapper.dataset.pageNum);
                        const rect = targetWrapper.getBoundingClientRect();
                        
                        const absLeft = e.clientX - offsetX;
                        const absTop = e.clientY - offsetY;
                        
                        const newX = (absLeft - rect.left) / rect.width;
                        const newY = (absTop - rect.top) / rect.height;

                        performAction(() => {
                            const originalAnno = state.annotations[pageNum].find(a => a.id === id);
                            if (originalAnno) {
                                originalAnno.x = newX;
                                originalAnno.y = newY;
                                if (targetPageNum !== pageNum) {
                                    state.annotations[pageNum] = state.annotations[pageNum].filter(a => a.id !== id);
                                    if (!state.annotations[targetPageNum]) state.annotations[targetPageNum] = [];
                                    state.annotations[targetPageNum].push(originalAnno);
                                    
                                    if (state.isEditingNote && state.activeAnnotationId === id) {
                                        state.activePageNum = targetPageNum;
                                    }
                                }
                            }
                        }, [pageNum, targetPageNum]);
                    } else {
                        refreshUI(); 
                    }
                } 
                
                if (draggingElement && draggingElement.parentNode === document.body) {
                    draggingElement.remove(); 
                }
                state.draggingText.isPressed = false;
                state.draggingText.isDragging = false;
                draggingElement = null;
                document.body.style.cursor = '';
                return;
            }

            // 🚀 【绘图松手核心处理】
            if (e.button !== 0) return;
            isCtrlKeyPressed = Boolean(e.ctrlKey);
            if (['arrow', 'brace', 'line', 'rect', 'implies', 'equivalence', 'highlight-block', 'free-parenthesis'].includes(state.currentTool) && state.drawingArrow.isDrawing) {
                
                // 🛑 拦截 1：阶段一向阶段二跃迁时的安全断口
                if (MULTI_PHASE_DRAWING_TOOLS.has(state.drawingArrow.type) && state.drawingArrow.phase === 1) {
                    const rect = state.drawingArrow.pageWrapper.getBoundingClientRect();
                    let endX = state.drawingArrow.endX;
                    let endY = state.drawingArrow.endY;
                    if (endX === undefined || endY === undefined) {
                        const snapped = applyDirectionalAxisSnap(
                            state.drawingArrow.startX,
                            state.drawingArrow.startY,
                            e.clientX - rect.left,
                            e.clientY - rect.top,
                            Boolean(e.ctrlKey)
                        );
                        endX = snapped.x;
                        endY = snapped.y;
                        state.drawingArrow.endX = endX;
                        state.drawingArrow.endY = endY;
                    }
                    
                    // 防误触：如果原地点击，直接退出
                    if (Math.hypot(endX - state.drawingArrow.startX, endY - state.drawingArrow.startY) < 5) {
                        resetActiveDrawingState();
                    } else {
                        // 🚀 跃迁至阶段二
                        state.drawingArrow.phase = 2; 
                        if (state.drawingArrow.type === 'free-parenthesis') {
                            state.drawingArrow.thickness = 24 * state.scale;
                        } else if (state.drawingArrow.type === 'highlight-block') {
                            state.drawingArrow.thickness = 10;
                        } else if (state.drawingArrow.type === 'brace') {
                            state.drawingArrow.depth = 12 * state.scale;
                            state.drawingArrow.tempSvgLine?.setAttribute(
                                "d",
                                getDirectionalBracePath(
                                    state.drawingArrow.startX,
                                    state.drawingArrow.startY,
                                    endX,
                                    endY,
                                    state.drawingArrow.depth
                                )
                            );
                        }
                    }
                    return; // 强制拦截！不能走到下面的保存逻辑中去
                }

                // 🛑 拦截 2：防止事件穿透！(解决多阶段工具在阶段 2/3 松手消失的问题)
                // 如果多阶段工具处于阶段 2 或 3，松开鼠标时绝对什么都不做！
                // 因为阶段 2 和 3 的跃迁是由按下(mousedown)触发的，不能让随后的松开(mouseup)去销毁图形！
                if (MULTI_PHASE_DRAWING_TOOLS.has(state.drawingArrow.type) && state.drawingArrow.phase > 1) {
                    return; 
                }

                // --- 只有常规的【单阶段图形】(如直线、箭头、普通矩形) 才会走到下面瞬间定型保存 ---
                const rect = state.drawingArrow.pageWrapper.getBoundingClientRect();
                let endX = state.drawingArrow.endX;
                let endY = state.drawingArrow.endY;
                if (endX === undefined || endY === undefined) {
                    const rawEndX = e.clientX - rect.left;
                    const rawEndY = e.clientY - rect.top;
                    if (DIRECTIONAL_SNAP_TOOLS.has(state.drawingArrow.type)) {
                        const snapped = applyDirectionalAxisSnap(
                            state.drawingArrow.startX,
                            state.drawingArrow.startY,
                            rawEndX,
                            rawEndY,
                            Boolean(e.ctrlKey)
                        );
                        endX = snapped.x;
                        endY = snapped.y;
                    } else {
                        endX = rawEndX;
                        endY = rawEndY;
                    }
                }
                const targetPage = state.drawingArrow.pageNum;
                const drawType = state.drawingArrow.type;
                const startX = state.drawingArrow.startX;
                const startY = state.drawingArrow.startY;
                document.getElementById('temp-drawing-svg')?.remove();

                if (Math.hypot(endX - startX, endY - startY) > 5) {
                    
                    let textLabel = '[标注]';
                    if (drawType === 'arrow') textLabel = '[箭头]';
                    if (drawType === 'implies') textLabel = '[推出箭头]';
                    if (drawType === 'equivalence') textLabel = '[等价箭头]';
                    if (drawType === 'brace') textLabel = '[大括号]';
                    if (drawType === 'line') textLabel = '[直线]';
                    if (drawType === 'rect') textLabel = '[矩形框]';

                    performAction(() => {
                        addAnnotation(targetPage, {
                            id: nextAnnotationId(),
                            type: drawType,
                            color: state.currentColor,
                            start: { x: startX / rect.width, y: startY / rect.height },
                            end: { x: endX / rect.width, y: endY / rect.height },
                            note: '', text: textLabel, timestamp: new Date().toLocaleString()
                        });
                    }, [targetPage]);
                }
                
                // 只有常规图形才会在这里结束生命周期
                if (typeof queuePdfWindowRefresh === 'function') queuePdfWindowRefresh();
                resetActiveDrawingState();
                return;
            }

            // ... 以下的点击生成文本/图章/选中高亮 逻辑保持不变 ...
            if (state.currentTool === 'text') {
                const wrapper = e.target.closest('.page-wrapper');
                if (!wrapper) return;
                
                if (e.target.closest('.annotation-layer') && !e.target.classList.contains('annotation-layer')) return;

                const rect = wrapper.getBoundingClientRect();
                const x = (e.clientX - rect.left) / rect.width;
                const y = (e.clientY - rect.top) / rect.height;

                performAction(() => {
                    addAnnotation(parseInt(wrapper.dataset.pageNum), {
                        id: nextAnnotationId(),
                        type: 'text',
                        color: state.currentColor,
                        x: x, y: y,
                        text: '',
                        timestamp: new Date().toLocaleString()
                    });
                }, [Number(wrapper.dataset.pageNum)]);
                
                state.currentTool = 'cursor';
                updateToolButtons();
                return;
            }

            if (MARKER_CONFIG[state.currentTool]) {
                const wrapper = e.target.closest('.page-wrapper');
                if (!wrapper) return;
                if (e.target.closest('.annotation-layer') && !e.target.classList.contains('annotation-layer')) return;

                const conf = MARKER_CONFIG[state.currentTool];
                // 动态读取字典中的专属默认尺寸
                const MARKER_SIZE = conf.defaultSize; 
                const rect = wrapper.getBoundingClientRect();
                const actualPixelSize = MARKER_SIZE * state.scale; 
                
                const x = (e.clientX - rect.left - actualPixelSize / 2) / rect.width;
                const y = (e.clientY - rect.top - actualPixelSize / 2) / rect.height;
                
                performAction(() => {
                    addAnnotation(parseInt(wrapper.dataset.pageNum), {
                        id: nextAnnotationId(),
                        type: state.currentTool,
                        // 📌 颜色跟随取色器：选中图章时已自动同步为该图章默认色，用户可随时自选
                        color: state.currentColor, 
                        x: x, y: y,
                        size: MARKER_SIZE, 
                        note: '', text: conf.label, timestamp: new Date().toLocaleString()
                    });
                }, [Number(wrapper.dataset.pageNum)]);
                
                state.currentTool = 'cursor';
                updateToolButtons();
                return;
            }

            if (['highlight', 'underline', 'parenthesis'].includes(state.currentTool)) {
                const selection = window.getSelection();
                if (selection.isCollapsed) return;
                const wrapper = selection.anchorNode.parentElement?.closest('.page-wrapper');
                if (!wrapper) return;
                createAnnotationFromSelection(selection, parseInt(wrapper.dataset.pageNum), wrapper);
                selection.removeAllRanges();
            }
        });

        function createAnnotationFromSelection(selection, pageNum, wrapperElement) {
            const rawRects = Array.from(selection.getRangeAt(0).getClientRects());
            const wrapperRect = wrapperElement.getBoundingClientRect();
            const filteredRects = rawRects.filter(r => r.width > 1 && r.height > 1);
            if (filteredRects.length === 0) return;

            filteredRects.sort((a, b) => a.top - b.top);
            
            const mergedLines = [];
            let currentLine = null;

            const isSameLine = (rect1, rect2) => {
                const overlapY = Math.min(rect1.bottom, rect2.bottom) - Math.max(rect1.top, rect2.top);
                if (overlapY <= 0) return false;
                const h1 = rect1.bottom - rect1.top;
                const h2 = rect2.bottom - rect2.top;
                return overlapY > Math.min(h1, h2) * 0.4;
            };

            filteredRects.forEach(rect => {
                if (!currentLine) {
                    currentLine = { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right };
                    return;
                }
                if (isSameLine(currentLine, rect)) {
                    currentLine.top = Math.min(currentLine.top, rect.top);
                    currentLine.bottom = Math.max(currentLine.bottom, rect.bottom);
                    currentLine.left = Math.min(currentLine.left, rect.left);
                    currentLine.right = Math.max(currentLine.right, rect.right);
                } else {
                    mergedLines.push(currentLine);
                    currentLine = { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right };
                }
            });
            if (currentLine) mergedLines.push(currentLine);

            const rectsData = mergedLines.map(r => {
                const paddingX = 2;
                const relativeX = (r.left - wrapperRect.left - paddingX) / wrapperRect.width;
                const relativeY = (r.top - wrapperRect.top) / wrapperRect.height;
                const relativeW = (r.right - r.left + (paddingX * 2)) / wrapperRect.width;
                const relativeH = (r.bottom - r.top) / wrapperRect.height;
                return { x: relativeX, y: relativeY, w: relativeW, h: relativeH };
            });

            // ⚠️ 必须按「码点」截断，不能用 substring：substring 按 UTF-16 码元数，
            //    正好切在代理对中间时会留下半个字符（落单的 \ud835），本地 IndexedDB
            //    存得下、看不出问题，但云端保存时要 encode 成 UTF-8，会直接失败：
            //    'utf-8' codec can't encode character '\ud835': surrogates not allowed。
            //    本教材正文里 𝑢/𝑥/𝑡/𝜕 这类数学斜体（U+1D400 段）占 6%，命中概率很高。
            const text = Array.from(selection.toString().trim()).slice(0, 30).join('') + '...';
            performAction(() => {
                addAnnotation(pageNum, {
                    id: nextAnnotationId(),
                    type: state.currentTool,
                    color: state.currentColor,
                    rects: rectsData,
                    note: '', text, timestamp: new Date().toLocaleString()
                });
            }, [pageNum]);
        }

        function addAnnotation(pageNum, anno) {
            anchorArrowAnnotation(anno, Number(pageNum));
            if (!state.annotations[pageNum]) state.annotations[pageNum] = [];
            state.annotations[pageNum].push(anno);
        }

        function clearPageAnnotations(pageNum) {
            if (!state.annotations[pageNum] || state.annotations[pageNum].length === 0) return;
            if (confirm(`确定要清除第 ${pageNum} 页的所有批注吗？`)) {
                performAction(() => { state.annotations[pageNum] = []; }, [pageNum]);
            }
        }

        function updateToolButtons() {
            if (['arrow', 'line', 'rect', 'brace', 'implies', 'equivalence', 'highlight-block', 'free-parenthesis'].includes(state.currentTool)) {
                els.container.classList.add('cursor-crosshair');
            } else {
                els.container.classList.remove('cursor-crosshair');
            }

            els.toolBtns.forEach(btn => {
                const tool = btn.dataset.tool;
                btn.style.color = ''; // 清掉图章按钮的内联颜色，由下方逻辑重新决定
                
                // 这样绝对不会再发生紫色和蓝色同时存在互相打架的情况
                btn.classList.remove(
                    'active', 'bg-blue-50', 'bg-yellow-50', 'bg-red-50', 'bg-purple-50', 'bg-orange-50', 'bg-gray-100',
                    'text-blue-600', 'text-blue-500', 'text-yellow-600', 'text-red-600', 'text-red-500', 'text-purple-600', 'text-orange-500', 'text-gray-950', 'text-gray-800',
                    'border-blue-200', 'border-yellow-200', 'border-red-200', 'border-purple-200', 'border-orange-200', 'border-gray-300',
                    'border-transparent', 'text-gray-500' // 把未选中的灰底也扒掉
                );

                const isActive = 
                    (tool === state.currentTool) || 
                    (tool === 'text' && state.currentTool === 'whiteboard') ||
                    (tool === 'underline' && state.currentTool === 'line') ||
                    (tool === 'arrow' && ['implies', 'equivalence'].includes(state.currentTool)) ||
                    (tool === 'parenthesis' && state.currentTool === 'rect') ||
                    (tool === 'parenthesis' && state.currentTool === 'free-parenthesis') ||
                    (tool === 'highlight' && state.currentTool === 'highlight-block') || 
                    (MARKER_CONFIG[tool] && MARKER_CONFIG[state.currentTool]); 

                if (isActive) {
                    // --- 独立工具高亮 ---
                    if(tool === 'highlight') {
                        if (state.currentTool === 'highlight') {
                            btn.classList.add('active', 'bg-yellow-50', 'text-yellow-600', 'border-yellow-200');
                            btn.title = "文本高亮 (再点切换为自由高亮块 · Z)";
                            btn.innerHTML = `<i class="ph ph-highlighter text-[22px]"></i>`;
                        } else if (state.currentTool === 'highlight-block') {
                            btn.classList.add('active', 'bg-gray-100', 'text-gray-800', 'border-gray-300');
                            btn.title = "自由高亮块 (再点关闭 · Z)";
                            // 使用加粗线段代表宽体高亮块
                            btn.innerHTML = `<svg viewBox="0 0 24 24" class="w-[22px] h-[22px]" stroke="currentColor" stroke-width="7" stroke-linecap="round"><line x1="5" y1="12" x2="19" y2="12"/></svg>`;
                        }
                    }
                    if(tool === 'brace') btn.classList.add('active', 'bg-orange-50', 'text-orange-500', 'border-orange-200');
                    if(tool === 'text') {
                        btn.classList.add('active', 'bg-gray-100', 'text-gray-950', 'border-gray-300');
                        btn.title = state.currentTool === 'whiteboard' ? '手写白板 (再点隐藏，保留连接)' : '添加文本块 (再点打开手写白板)';
                        btn.innerHTML = `<i class="ph ${state.currentTool === 'whiteboard' ? 'ph-chalkboard' : 'ph-text-t'} text-[22px]"></i>`;
                    }

                    // --- 下划线 / 直线 ---
                    if(tool === 'underline') {
                        if (state.currentTool === 'underline') {
                            btn.classList.add('active', 'bg-red-50', 'text-red-600', 'border-red-200');
                            btn.title = "文本下划线 (再点切换为任意直线 · X)";
                            btn.innerHTML = `<i class="ph ph-text-underline text-[22px]"></i>`;
                        } else if (state.currentTool === 'line') {
                            btn.classList.add('active', 'bg-gray-100', 'text-gray-800', 'border-gray-300');
                            btn.title = "任意直线 (再点关闭 · X)";
                            btn.innerHTML = `<svg viewBox="0 0 24 24" class="w-[22px] h-[22px]" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="4" y1="20" x2="20" y2="4"/></svg>`;
                        }
                    }

                    // --- 括号 / 矩形框 / 自由括号 ---
                    if(tool === 'parenthesis') {
                        if (state.currentTool === 'parenthesis') {
                            btn.classList.add('active', 'bg-purple-50', 'text-purple-600', 'border-purple-200');
                            btn.title = "括号标注 (再点切换为矩形框 · C)";
                            btn.innerHTML = `<i class="ph ph-brackets-round text-[22px]"></i>`;
                        } else if (state.currentTool === 'rect') {
                            btn.classList.add('active', 'bg-gray-100', 'text-gray-800', 'border-gray-300');
                            btn.title = "矩形框 (再点切换为自由括号 · C)";
                            btn.innerHTML = `<svg viewBox="0 0 24 24" class="w-[22px] h-[22px]" stroke="currentColor" stroke-width="2.5" fill="none" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/></svg>`;
                        } else if (state.currentTool === 'free-parenthesis') {
                            btn.classList.add('active', 'bg-gray-100', 'text-gray-800', 'border-gray-300');
                            btn.title = "自由跨行括号 (再点关闭 · C)";
                            // 使用带有错位的左右括号图标暗示跨行功能
                            btn.innerHTML = `<svg viewBox="0 0 24 24" class="w-[22px] h-[22px]" stroke="currentColor" stroke-width="2.5" fill="none" stroke-linecap="round"><path d="M 9 4 Q 4 12 9 20 M 15 8 Q 20 16 15 24"/></svg>`;
                        }
                    }

                    // --- 普通箭头 / 推出箭头 / 等价箭头 ---
                    if(tool === 'arrow') {
                        if (state.currentTool === 'arrow') {
                            btn.classList.add('active', 'bg-blue-50', 'text-blue-600', 'border-blue-200');
                            btn.title = "单线箭头 (再点切换为双线推出箭头)";
                            btn.innerHTML = `<i class="ph ph-arrow-up-right text-[22px]"></i>`;
                        } else if (state.currentTool === 'implies') {
                            btn.classList.add('active', 'bg-gray-100', 'text-gray-800', 'border-gray-300');
                            btn.title = "双线推出箭头 (再点切换为等价箭头)";
                            btn.innerHTML = `<svg viewBox="0 0 24 24" class="w-[22px] h-[22px]" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" fill="none"><line x1="4" y1="10" x2="15" y2="10"/><line x1="4" y1="14" x2="15" y2="14"/><polyline points="11,5 20,12 11,19"/></svg>`;
                        }
                    }

                    // 等价箭头沿用推出箭头的图标尺寸。
                    if (tool === 'arrow' && state.currentTool === 'equivalence') {
                        btn.classList.add('active', 'bg-gray-100', 'text-gray-800', 'border-gray-300');
                        btn.title = "等价箭头 (再点关闭)";
                        btn.innerHTML = `<svg viewBox="0 0 24 24" class="w-[22px] h-[22px]" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" fill="none"><path d="M 7 10 H 17 M 7 14 H 17 M 9 5 L 2 12 L 9 19 M 15 5 L 22 12 L 15 19"/></svg>`;
                    }

                    // --- 标记集合引擎 ---
                    if(MARKER_CONFIG[tool]) {
                        if (MARKER_CONFIG[state.currentTool]) {
                            const conf = MARKER_CONFIG[state.currentTool];
                            // 激活态图标实时预览当前所选颜色（未自选时 = 该图章默认色）
                            btn.classList.add('active', 'bg-gray-50', 'border-gray-300');
                            btn.style.color = state.currentColor;
                            btn.title = `放置${conf.label} (悬停选择更多)`;
                            
                            let sizeClass = "w-[22px] h-[22px]"; // 默认大小
                            if (state.currentTool === 'asterisk') sizeClass = "w-[18px] h-[18px]"; // 蓝*变小
                            if (state.currentTool === 'exclamation' || state.currentTool === 'question') sizeClass = "w-[26px] h-[26px]"; // ！和？变大
                            
                            btn.innerHTML = getMarkerSvg(state.currentTool, sizeClass);
                        }
                    }

                } else {
                    if(tool === 'text') {
                        btn.title = '添加文本块 (再次点击打开手写白板)';
                        btn.innerHTML = '<i class="ph ph-text-t text-[22px]"></i>';
                    }
                    if(tool === 'highlight') {
                        btn.title = "高亮 (点击切换 文本/自由块 · Z)";
                        btn.innerHTML = `<i class="ph ph-highlighter text-[22px]"></i>`;
                    }
                    if(tool === 'arrow') {
                        btn.title = "绘制箭头 (点击切换 普通/推出/等价)";
                        btn.innerHTML = `<i class="ph ph-arrow-up-right text-[22px]"></i>`;
                    }
                    if(MARKER_CONFIG[tool]) {
                        const conf = MARKER_CONFIG[tool];
                        btn.title = `放置${conf.label} (悬停选择更多)`;
                        
                        let sizeClass = "w-[22px] h-[22px]";
                        if (tool === 'asterisk') sizeClass = "w-[18px] h-[18px]"; 
                        if (tool === 'exclamation' || tool === 'question') sizeClass = "w-[26px] h-[26px]"; 
                        
                        btn.innerHTML = getMarkerSvg(tool, sizeClass);
                    }
                    if(tool === 'underline') {
                        btn.title = "下划线 (点击切换 下划线/直线 · X)";
                        btn.innerHTML = `<i class="ph ph-text-underline text-[22px]"></i>`;
                    }
                    if(tool === 'parenthesis') {
                        btn.title = "括号标注 (点击切换 括号/矩形框/自由括号 · C)";
                        btn.innerHTML = `<i class="ph ph-brackets-round text-[22px]"></i>`;
                    }
                    
                    // 重新挂上灰色的未选中状态
                    btn.classList.add('border-transparent', 'text-gray-500');
                }
            });
        }

        const TOOL_COLORS = {
            'highlight': '#fde047', 'highlight-block': '#fde047', 'underline': '#f87171', 'line': '#f87171', 'parenthesis': '#f87171', 'free-parenthesis': '#f87171',
            'rect': '#f87171', 'brace': '#f87171', 'arrow': '#f87171', 'implies': '#f87171', 'equivalence': '#f87171', 'text': '#000000',
            'star': '#ef4444', 'asterisk': '#3b82f6', 'exclamation': '#ef4444', 
            'question': '#ef4444', 'check': '#ef4444', 'cross': '#ef4444',
            'triangle': '#ef4444', 'exText': '#ef4444' 
        };

        els.toolBtns.forEach(btn => {
            btn.addEventListener('click', () => {
                cancelActiveDrawing();
                const tool = btn.dataset.tool;
                
                if (MARKER_CONFIG[tool]) {
                    state.currentTool = (state.currentTool === tool) ? 'cursor' : tool;
                }
                else if (tool === 'text') {
                    if (state.currentTool === 'text') {
                        state.currentTool = 'whiteboard'; window.HandwritingWhiteboard?.show();
                    } else if (state.currentTool === 'whiteboard') {
                        state.currentTool = 'cursor'; window.HandwritingWhiteboard?.hide();
                    } else state.currentTool = 'text';
                }
                else if (tool === 'highlight') {
                    if (state.currentTool === 'highlight') state.currentTool = 'highlight-block';
                    else if (state.currentTool === 'highlight-block') state.currentTool = 'cursor';
                    else state.currentTool = 'highlight';
                }
                else if (tool === 'arrow') {
                    if (state.currentTool === 'arrow') state.currentTool = 'implies';
                    else if (state.currentTool === 'implies') state.currentTool = 'equivalence';
                    else if (state.currentTool === 'equivalence') state.currentTool = 'cursor';
                    else state.currentTool = 'arrow';
                }
                else if (tool === 'underline') {
                    if (state.currentTool === 'underline') state.currentTool = 'line';
                    else if (state.currentTool === 'line') state.currentTool = 'cursor';
                    else state.currentTool = 'underline';
                }
                else if (tool === 'parenthesis') {
                    if (state.currentTool === 'parenthesis') state.currentTool = 'rect';
                    else if (state.currentTool === 'rect') state.currentTool = 'free-parenthesis';
                    else if (state.currentTool === 'free-parenthesis') state.currentTool = 'cursor';
                    else state.currentTool = 'parenthesis';
                }
                else {
                    state.currentTool = (state.currentTool === tool) ? 'cursor' : tool;
                }

                if (state.currentTool !== 'cursor') {
                    window.resetPdfHandDrag?.({ disableTool: true });
                    if (TOOL_COLORS[state.currentTool]) {
                        updateColorSelection(TOOL_COLORS[state.currentTool]);
                    }
                }
                updateToolButtons();
                
                if (state.currentTool !== 'cursor' && !state.showAnnotations) {
                    els.toggleVisBtn.click();
                }
            });
        });

        document.querySelectorAll('.marker-select-btn').forEach(selectBtn => {
            selectBtn.addEventListener('click', (e) => {
                e.stopPropagation(); 
                cancelActiveDrawing();
                const selectedType = selectBtn.dataset.type;
                
                state.currentTool = selectedType;
                window.resetPdfHandDrag?.({ disableTool: true });
                // 巧妙替换主按钮的灵魂，使其动态变为刚选中的工具
                document.getElementById('active-marker-btn').dataset.tool = selectedType;
                
                updateColorSelection(MARKER_CONFIG[selectedType].color);
                updateToolButtons();
            });
        });

        const updateColorSelection = (color) => {
            state.currentColor = color;
            els.colorBtns.forEach(btn => {
                if (btn.dataset.color === color) btn.classList.add('selected');
                else btn.classList.remove('selected');
            });
            if (![...els.colorBtns].some(b => b.dataset.color === color)) {
                els.customColorInput.value = color;
                if (els.customColorWrapper) {
                    els.customColorWrapper.style.setProperty('--custom-color', color);
                    els.customColorWrapper.classList.add('selected');
                }
            } else if (els.customColorWrapper) {
                els.customColorWrapper.classList.remove('selected');
            }
            // 图章工具激活时，让工具栏主按钮图标实时预览所选颜色
            if (state.currentTool && MARKER_CONFIG[state.currentTool]) {
                updateToolButtons();
            }
        };

        els.colorBtns.forEach(btn => btn.addEventListener('click', () => updateColorSelection(btn.dataset.color)));
        els.customColorInput.addEventListener('input', (e) => {
            els.colorBtns.forEach(btn => btn.classList.remove('selected'));
            state.currentColor = e.target.value;
            if (els.customColorWrapper) {
                els.customColorWrapper.style.setProperty('--custom-color', e.target.value);
                els.customColorWrapper.classList.add('selected');
            }
            // 自定义取色时同样实时刷新图章按钮预览
            if (state.currentTool && MARKER_CONFIG[state.currentTool]) {
                updateToolButtons();
            }
        });
        
        document.getElementById('zoom-in').addEventListener('click', () => changeZoom(0.2));
        document.getElementById('zoom-out').addEventListener('click', () => changeZoom(-0.2));
        const sliderWrapper = document.getElementById('zoom-slider-wrapper');
        const sliderTrack = document.getElementById('zoom-slider-track');
        const sliderThumb = document.getElementById('zoom-slider-thumb');
        let isSliderDragging = false;
        let lastSliderAnimate = null;

        // 根据 scale 计算滑块的物理 top 百分比 (3.0在0%，1.0在100%)
        function updateSliderUI(scale, animate = true) {
            if (!sliderThumb) return;
            if (lastSliderAnimate !== animate) {
                lastSliderAnimate = animate;
                if (animate) sliderThumb.classList.add('transition-all', 'duration-200');
                else sliderThumb.classList.remove('transition-all', 'duration-200');
            }
            
            let clampedScale = Math.min(Math.max(scale, 1.0), 3.0);
            let ratio = (3.0 - clampedScale) / 2.0; // 转换为 0.0 到 1.0
            sliderThumb.style.top = `${ratio * 100}%`;
        }

        // 拖动中：关闭动画，实时跟手
        const handleSliderMove = (e) => {
            if (!isSliderDragging) return;
            const rect = sliderTrack.getBoundingClientRect();
            let ratio = (e.clientY - rect.top) / rect.height;
            if (ratio < 0) ratio = 0;
            if (ratio > 1) ratio = 1;
            
            if (lastSliderAnimate !== false) {
                lastSliderAnimate = false;
                sliderThumb.classList.remove('transition-all', 'duration-200');
            }
            sliderThumb.style.top = `${ratio * 100}%`;
        };

        // 松手时：计算就近点并吸附
        const handleSliderEnd = (e) => {
            if (!isSliderDragging) return;
            isSliderDragging = false;
            document.removeEventListener('mousemove', handleSliderMove);
            document.removeEventListener('mouseup', handleSliderEnd);
            
            const rect = sliderTrack.getBoundingClientRect();
            let ratio = (e.clientY - rect.top) / rect.height;
            
            // 磁性吸附逻辑：根据松手位置划分为 3 个区间
            if (ratio < 0.25) ratio = 0;       // 靠上吸附 -> 300%
            else if (ratio > 0.75) ratio = 1;  // 靠下吸附 -> 100%
            else ratio = 0.5;                  // 居中吸附 -> 200%

            const targetScale = 3.0 - (ratio * 2.0);
            updateZoom(targetScale); // 触发全局缩放，updateZoom内部会重新绑定动画
        };

        // 鼠标按下触发
        sliderWrapper.addEventListener('mousedown', (e) => {
            if(e.button !== 0) return; // 只响应左键
            e.preventDefault();
            isSliderDragging = true;
            document.addEventListener('mousemove', handleSliderMove);
            document.addEventListener('mouseup', handleSliderEnd);
            handleSliderMove(e); // 让滑块瞬间跳到点击位置
        });

        // =========================================================================
        // 🚀 核心视界侦测引擎 (Viewport Radar Engine)
        // =========================================================================
        let scrollRadarFrameId = null;
        let lastHudScrollTop = -1;
        let lastHudViewportHeight = -1;

        function updateHUDAndOutline() {
            if (state.pageDimensions.length === 0 || !state.pdfDoc) return;

            const container = els.container;
            const viewportHeight = container.clientHeight;
            const centerY = container.scrollTop + (viewportHeight / 2);
            const currentPhysicalPage = pdfPageAtOffset(centerY - els.pagesContainer.offsetTop);

            if (currentPhysicalPage !== state.currentPhysicalPage) {
                state.currentPhysicalPage = currentPhysicalPage;

                // 2. 更新 HUD UI
                let logicalPage = currentPhysicalPage - state.pageOffset;
                // 如果逻辑页码 <= 0，显示物理罗马数字或者干脆显示负数。这里简单处理为：如果偏移前，加前缀
                els.hudCurrent.textContent = logicalPage > 0 ? logicalPage : `前 ${Math.abs(logicalPage - 1)}`;
                
                const physicalTotal = state.pdfDoc.numPages;
                if (state.pageOffset > 0) {
                    els.hudTotal.textContent = physicalTotal - state.pageOffset;
                    els.hudPhysicalNumber.textContent = physicalTotal;
                    els.hudPhysicalTotal.classList.remove('hidden');
                } else {
                    els.hudTotal.textContent = physicalTotal;
                    els.hudPhysicalTotal.classList.add('hidden');
                }

                // 3. 高亮当前章节，目录打开时将条目保持在可视区。
                updateCurrentOutline(true);
                window.PageAutoGrid?.updateHudButton?.();
                window.SidecarHandwriting?.onCurrentPageChanged?.(currentPhysicalPage);
            }
        }

        // 绑定容器的 Scroll 事件（使用 rAF 节流，横向拖动直接短路，保证绝对 60fps 不掉帧）
        els.container.addEventListener('scroll', () => {
            const top = els.container.scrollTop;
            const ch = els.container.clientHeight;
            if (top === lastHudScrollTop && ch === lastHudViewportHeight) return;
            lastHudScrollTop = top;
            lastHudViewportHeight = ch;
            if (!scrollRadarFrameId) {
                scrollRadarFrameId = requestAnimationFrame(() => {
                    scrollRadarFrameId = null;
                    updateHUDAndOutline();
                });
            }
        }, { passive: true });

        // HUD 偏移控制逻辑
        els.setOffsetBtn.addEventListener('click', () => {
            state.pageOffset = state.currentPhysicalPage - 1; // 设当前页为 1
            // 丝滑切换按钮
            els.setOffsetBtn.classList.add('hidden');
            els.setOffsetBtn.classList.remove('flex');
            els.resetOffsetBtn.classList.remove('hidden');
            els.resetOffsetBtn.classList.add('flex');
            
            state.currentPhysicalPage = -1; // 强制打断缓存，触发下一帧的数值刷新
            updateHUDAndOutline();

            if (!state.annotations['settings']) state.annotations['settings'] = {};
            state.annotations['settings'].pageOffset = state.pageOffset;
            updateSaveStatus(true);
            saveAnnotationsToStorage();
        });

        els.resetOffsetBtn.addEventListener('click', () => {
            state.pageOffset = 0;
            // 丝滑切换按钮
            els.resetOffsetBtn.classList.add('hidden');
            els.resetOffsetBtn.classList.remove('flex');
            els.setOffsetBtn.classList.remove('hidden');
            els.setOffsetBtn.classList.add('flex');
            
            state.currentPhysicalPage = -1; 
            updateHUDAndOutline();

            if (!state.annotations['settings']) state.annotations['settings'] = {};
            state.annotations['settings'].pageOffset = 0;
            updateSaveStatus(true);
            saveAnnotationsToStorage();
        });

        const ZOOM_END_SETTLE_MS = 260;
        let zoomSettleAt = 0;
        let deferredAnnoSettleFrame = 0;
        let deferredAnnoSettleGen = 0;

        function cancelDeferredAnnoSettle() {
            deferredAnnoSettleGen++;
            if (deferredAnnoSettleFrame) {
                cancelAnimationFrame(deferredAnnoSettleFrame);
                deferredAnnoSettleFrame = 0;
            }
        }

        function finishZoomSettle(zoomLoadToken) {
            if (state.loadToken !== zoomLoadToken || !state.isZooming) return;
            // 抓手松开时由 resumePdfWorkAfterHandDrag 唤醒，不在拖动中轮询。
            if (isHandDragBusy()) return;
            const settleMetrics = {
                scrollTop: els.container.scrollTop,
                offsetTop: els.pagesContainer.offsetTop,
                clientHeight: els.container.clientHeight
            };
            state.isZooming = false;
            els.pagesContainer.classList.remove('pdf-interacting');
            refreshPdfRenderWindow(true, settleMetrics);

            // 优先同步重建当前视口页及跨页箭头页的批注；离屏页按每帧 1 页错峰重建，避免长任务掉帧
            const viewTop = settleMetrics.scrollTop - settleMetrics.offsetTop;
            const viewBottom = viewTop + settleMetrics.clientHeight;
            const offscreenPages = [];
            for (const pageNum of annotationPages) {
                const dim = state.pageDimensions[pageNum - 1];
                const top = dim ? pdfPageTop(pageNum) : 0;
                const height = dim ? dim.height * state.scale : 0;
                const visible = dim && (top + height > viewTop && top < viewBottom);
                if (visible || crossPageArrows.has(pageNum)) {
                    renderAnnotations(pageNum);
                } else {
                    offscreenPages.push(pageNum);
                }
            }
            cancelDeferredAnnoSettle();
            if (offscreenPages.length > 0) {
                const settleGen = deferredAnnoSettleGen;
                const step = () => {
                    deferredAnnoSettleFrame = 0;
                    if (settleGen !== deferredAnnoSettleGen || state.loadToken !== zoomLoadToken || state.isZooming) return;
                    if (typeof isHandDragBusy === 'function' && isHandDragBusy()) {
                        setTimeout(() => {
                            if (settleGen === deferredAnnoSettleGen && state.loadToken === zoomLoadToken && !state.isZooming) {
                                deferredAnnoSettleFrame = requestAnimationFrame(step);
                            }
                        }, 140);
                        return;
                    }
                    const nextPage = offscreenPages.shift();
                    if (nextPage !== undefined && annotationPages.has(nextPage) && pageWrappers.has(nextPage)) {
                        renderAnnotations(nextPage);
                    }
                    if (offscreenPages.length > 0) {
                        deferredAnnoSettleFrame = requestAnimationFrame(step);
                    }
                };
                deferredAnnoSettleFrame = requestAnimationFrame(step);
            }
            window.SidecarHandwriting?.onZoomSettled?.();
        }

        function settleZoomNowIfReady() {
            if (!state.isZooming) return;
            clearTimeout(state.zoomEndTimer);
            const zoomLoadToken = state.loadToken;
            const delay = Math.max(16, zoomSettleAt - performance.now());
            state.zoomEndTimer = setTimeout(() => finishZoomSettle(zoomLoadToken), delay);
        }
        window.settleZoomNowIfReady = settleZoomNowIfReady;

        function updateZoom(newScale, point = null) {
            if (!state.pdfDoc || state.pageDimensions.length === 0) return;
            if (newScale > 5.0) newScale = 5.0; 
            if (newScale < 0.5) newScale = 0.5;
            if (state.scale === newScale) return; 

            if (state.isEditingNote) {
                document.getElementById('save-note-btn').click();
            }

            cancelDeferredAnnoSettle();

            // 1. 写入任何 DOM 之前一次性读取布局指标，消除缩放帧内强制同步回流
            const container = els.container;
            const viewportHeight = container.clientHeight;
            const prevScrollTop = container.scrollTop;
            const prevScrollLeft = container.scrollLeft;
            const pagesOffsetTop = els.pagesContainer.offsetTop;
            const pagesClientWidth = els.pagesContainer.clientWidth;

            const rect = container.getBoundingClientRect();
            const anchorX = point ? point.x - rect.left - container.clientLeft : container.clientWidth / 2;
            const anchorY = point ? point.y - rect.top - container.clientTop : viewportHeight / 2;
            const pagesLeft = els.pagesContainer.getBoundingClientRect().left - rect.left - container.clientLeft + prevScrollLeft;
            const centerY = prevScrollTop + anchorY;
            const offset = centerY - pagesOffsetTop;
            const centerPageNum = pdfPageAtOffset(offset);
            const pageTopY = pdfPageTop(centerPageNum);
            const dim = state.pageDimensions[centerPageNum - 1];
            const centerRatioX = (prevScrollLeft + anchorX - pagesLeft - pdfPageLeft(centerPageNum)) / (dim.width * state.scale);
            // 只缩放纸面坐标。页间距始终为固定 CSS 像素，锚点落在空隙时也保持原距离。
            const localY = offset - pageTopY;
            const pageY = Math.max(0, Math.min(dim.height, localY / state.scale));
            const gapOffset = localY - pageY * state.scale;

            state.isZooming = true;
            if (getSelection()?.isCollapsed) els.pagesContainer.classList.add('pdf-interacting');
            clearTimeout(state.zoomEndTimer);
            beginPdfZoom();

            state.scale = newScale;
            els.zoomLevel.textContent = Math.round(state.scale * 100) + '%';
            if (typeof updateSliderUI === 'function') updateSliderUI(state.scale, false);

            // 只更新 DOM 骨架尺寸（下方 refreshPdfRenderWindow 会统一刷新跨页箭头）
            generatePageSkeletons(false, true, pagesClientWidth);
            lastHudScrollTop = -1;
            lastHudViewportHeight = -1;
            
            // 保持视口中心。若滚轮和抓手同帧发生，使用浏览器实际限幅后的位移
            // 修正两个方向的拖动原点，避免下一次 mousemove 跳回旧位置。
            container.scrollTop = pagesOffsetTop + pdfPageTop(centerPageNum) + pageY * newScale + gapOffset - anchorY;
            container.scrollLeft = pagesLeft + pdfPageLeft(centerPageNum) + dim.width * newScale * centerRatioX - anchorX;
            const scrollTop = container.scrollTop;
            if (state.handDrag?.isDragging) {
                state.handDrag.scrollTop += scrollTop - prevScrollTop;
                state.handDrag.scrollLeft += container.scrollLeft - prevScrollLeft;
            }

            // 同一位置的 scroll 通知无需再排一次窗口刷新。
            lastPdfScrollTop = scrollTop;
            lastPdfViewportHeight = viewportHeight;
            refreshPdfRenderWindow(false, { scrollTop, offsetTop: pagesOffsetTop, clientHeight: viewportHeight });
            window.ExtendedScreen?.onZoomChanged?.();

            // 从最后一帧结束计时，仅收尾时调度一次可见页重绘。
            zoomSettleAt = performance.now() + ZOOM_END_SETTLE_MS;
            const zoomLoadToken = state.loadToken;
            state.zoomEndTimer = setTimeout(() => finishZoomSettle(zoomLoadToken), ZOOM_END_SETTLE_MS);
        }

        function changeZoom(delta, point) { updateZoom(Math.round((state.scale + delta) * 1000) / 1000, point); }

        let toolbarTransitionTimer = 0;
        let lastPageHudToolbarHeight = -1;
        const TOOLBAR_SCALE_STORAGE_KEY = 'pdf_reader_toolbar_scale_v2';
        const TOOLBAR_SCALE_STEPS = [0.84, 0.92, 1, 1.08, 1.16, 1.24, 1.32];
        const TOOLBAR_DEFAULT_SCALE_IDX = 4; // 默认尺寸为 1.16（原版默认下连按两下 + 的尺寸）
        const TOOLBAR_DEFAULT_SCALE = TOOLBAR_SCALE_STEPS[TOOLBAR_DEFAULT_SCALE_IDX];
        let toolbarScaleIdx = TOOLBAR_DEFAULT_SCALE_IDX;

        function getToolbarScale() {
            return TOOLBAR_SCALE_STEPS[toolbarScaleIdx] || TOOLBAR_DEFAULT_SCALE;
        }

        function computeExpandedToolbarHeight() {
            const header = document.getElementById('main-toolbar');
            const s = getToolbarScale();
            if (header && header.classList.contains('toolbar-wrap-3')) {
                return header.offsetHeight || Math.round(48 + 114 * s);
            }
            if (header && header.classList.contains('toolbar-wrap-2')) {
                return Math.round(37 + 78 * s);
            }
            return Math.round(26 + 42 * s);
        }

        function syncPageHudOffset() {
            const hud = els.pageHud;
            if (!hud) return;
            const h = document.body.classList.contains('toolbar-collapsed') ? 12 : computeExpandedToolbarHeight();
            if (h !== lastPageHudToolbarHeight) {
                lastPageHudToolbarHeight = h;
                hud.style.setProperty('--toolbar-height', `${h}px`);
            }
        }

        function syncToolbarResponsiveMode() {
            const header = document.getElementById('main-toolbar');
            if (!header) return;
            const vw = window.innerWidth || document.documentElement.clientWidth || 1440;
            const s = getToolbarScale();
            const singleRowThreshold = Math.ceil(54 + 980 * s);
            const twoRowThreshold = Math.ceil(52 + 576 * s);
            const wrap2 = vw < singleRowThreshold;
            const wrap3 = vw < twoRowThreshold;
            header.classList.toggle('toolbar-wrap-2', wrap2);
            header.classList.toggle('toolbar-wrap-3', wrap3);
            if (!wrap3) {
                const targetH = wrap2 ? Math.round(37 + 78 * s) : Math.round(26 + 42 * s);
                header.style.setProperty('--toolbar-expanded-h', `${targetH}px`);
            } else {
                header.style.removeProperty('--toolbar-expanded-h');
            }
        }

        function applyToolbarScale(nextIdx, persist = true) {
            const clamped = Math.max(0, Math.min(TOOLBAR_SCALE_STEPS.length - 1, nextIdx));
            toolbarScaleIdx = clamped;
            const scale = getToolbarScale();
            const isDefault = clamped === TOOLBAR_DEFAULT_SCALE_IDX;
            const pct = Math.round((scale / TOOLBAR_DEFAULT_SCALE) * 100);
            const header = document.getElementById('main-toolbar');
            if (header) {
                header.style.setProperty('--tb-scale', String(scale));
            }
            const downBtn = document.getElementById('toolbar-scale-down');
            const upBtn = document.getElementById('toolbar-scale-up');
            const suffix = isDefault ? `${pct}% · 默认` : `${pct}% · 右键恢复默认`;
            if (downBtn) {
                downBtn.classList.toggle('is-default', isDefault);
                downBtn.classList.toggle('is-limit', clamped <= 0);
                downBtn.title = `缩小工具栏按钮 (当前 ${suffix})`;
            }
            if (upBtn) {
                upBtn.classList.toggle('is-default', isDefault);
                upBtn.classList.toggle('is-limit', clamped >= TOOLBAR_SCALE_STEPS.length - 1);
                upBtn.title = `放大工具栏按钮 (当前 ${suffix})`;
            }
            if (persist) {
                try { localStorage.setItem(TOOLBAR_SCALE_STORAGE_KEY, String(scale)); } catch (_) {}
            }
            syncToolbarResponsiveMode();
            syncPageHudOffset();
            scheduleToolbarLayoutSync();
        }

        function setPageHudHidden(hidden) {
            const next = Boolean(hidden);
            state.pageHudHidden = next;
            document.body.classList.toggle('page-hud-hidden', next);
            if (next && els.pageHud && els.pageHud.contains(document.activeElement)) {
                document.activeElement.blur?.();
            }
        }

        function toggleToolbarCollapsed(force) {
            state.toolbarCollapsed = typeof force === 'boolean' ? force : !state.toolbarCollapsed;
            if (!state.toolbarCollapsed && state.pageHudHidden) {
                setPageHudHidden(false);
            }
            if (state.toolbarCollapsed) {
                window.blurReaderFocusWithin?.(document.getElementById('main-toolbar'));
            }
            state.toolbarTransitioning = true;
            document.body.classList.toggle('toolbar-collapsed', state.toolbarCollapsed);
            if (els.toggleToolbarBtn) {
                const icon = els.toggleToolbarBtn.querySelector('i');
                if (icon) {
                    icon.className = state.toolbarCollapsed ? 'ph ph-caret-down text-[14px]' : 'ph ph-caret-up text-[14px]';
                }
                const label = state.toolbarCollapsed ? '展开工具栏' : '隐藏工具栏';
                els.toggleToolbarBtn.title = label;
                els.toggleToolbarBtn.setAttribute('aria-label', label);
                els.toggleToolbarBtn.setAttribute('aria-expanded', String(!state.toolbarCollapsed));
            }
            syncPageHudOffset();
            if (els.emptyState && !els.emptyState.classList.contains('hidden')) {
                updateEmptyStateGuideArrow();
            }
            // 在 180ms 平滑折叠过渡期间静默全部 PDF ResizeObserver 与全局 resize 重排，过渡结束后一次性同步
            clearTimeout(toolbarTransitionTimer);
            toolbarTransitionTimer = setTimeout(() => {
                toolbarTransitionTimer = 0;
                state.toolbarTransitioning = false;
                if (els.emptyState && !els.emptyState.classList.contains('hidden')) {
                    updateEmptyStateGuideArrow();
                }
                window.dispatchEvent(new Event('resize'));
                if (state.pdfDoc && state.pageDimensions.length) {
                    layoutPdfWindow();
                    refreshPdfRenderWindow(true);
                    lastHudScrollTop = -1;
                    lastHudViewportHeight = -1;
                    updateHUDAndOutline();
                }
            }, 200);
        }

        function handleMinusCollapseShortcut() {
            const toolbarOnly = els.minusCollapseToggle?.getAttribute('aria-pressed') === 'true';
            if (toolbarOnly) {
                if (state.pageHudHidden) setPageHudHidden(false);
                toggleToolbarCollapsed();
                return;
            }
            if (!state.toolbarCollapsed) {
                setPageHudHidden(false);
                toggleToolbarCollapsed(true);
            } else if (!state.pageHudHidden) {
                setPageHudHidden(true);
            } else {
                setPageHudHidden(false);
                toggleToolbarCollapsed(false);
            }
        }

        if (els.toggleToolbarBtn) {
            els.toggleToolbarBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                toggleToolbarCollapsed();
            });
        }

        if (els.minusCollapseToggle) {
            els.minusCollapseToggle.addEventListener('click', (e) => {
                e.stopPropagation();
                const toolbarOnly = els.minusCollapseToggle.getAttribute('aria-pressed') !== 'true';
                els.minusCollapseToggle.setAttribute('aria-pressed', String(toolbarOnly));
                els.minusCollapseToggle.title = toolbarOnly
                    ? '- 键：折叠/展开工具栏；点击松开后按 - 键依次折叠工具栏、收起页码浮窗、全部恢复'
                    : '- 键：三段循环（折叠工具栏 → 收起页码浮窗 → 全部恢复）；点击按下后仅折叠工具栏';
                if (toolbarOnly && state.pageHudHidden) {
                    setPageHudHidden(false);
                }
                if (e.detail > 0) els.minusCollapseToggle.blur();
            });
        }

        const toolbarScaleDownBtn = document.getElementById('toolbar-scale-down');
        const toolbarScaleUpBtn = document.getElementById('toolbar-scale-up');
        if (toolbarScaleDownBtn) {
            toolbarScaleDownBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                applyToolbarScale(toolbarScaleIdx - 1, true);
            });
            toolbarScaleDownBtn.addEventListener('contextmenu', (e) => {
                e.preventDefault();
                e.stopPropagation();
                applyToolbarScale(TOOLBAR_DEFAULT_SCALE_IDX, true);
            });
        }
        if (toolbarScaleUpBtn) {
            toolbarScaleUpBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                applyToolbarScale(toolbarScaleIdx + 1, true);
            });
            toolbarScaleUpBtn.addEventListener('contextmenu', (e) => {
                e.preventDefault();
                e.stopPropagation();
                applyToolbarScale(TOOLBAR_DEFAULT_SCALE_IDX, true);
            });
        }

        // 同步动态顶栏高度（仅作用于 #page-hud）与启示页简约引导箭头位置
        function updateEmptyStateGuideArrow() {
            const emptyState = els.emptyState;
            const svg = document.getElementById('empty-state-guide-svg');
            const cardEl = document.getElementById('empty-state-card');
            const openBtn = els.openBtn;
            if (!emptyState || !svg || !cardEl || !openBtn) return;

            if (emptyState.classList.contains('hidden') || document.body.classList.contains('toolbar-collapsed')) {
                svg.style.opacity = '0';
                return;
            }

            const box = emptyState.getBoundingClientRect();
            const card = cardEl.getBoundingClientRect();
            const btn = openBtn.getBoundingClientRect();
            if (box.width < 140 || box.height < 140 || btn.width < 4 || btn.height < 4) {
                svg.style.opacity = '0';
                return;
            }

            const x0 = (card.left + card.width / 2) - box.left;
            const y0 = (card.bottom - box.top) + 12;
            const xTarget = Math.max(20, Math.min(box.width - 20, (btn.left + btn.width / 2) - box.left));
            const yEnd = Math.max(12, Math.min(card.top - box.top - 12, 16));

            const availBottom = box.height - y0 - 18;
            const dx = xTarget - x0;
            const absDx = Math.abs(dx);
            if (availBottom < 12 || absDx < 24) {
                svg.style.opacity = '0';
                return;
            }

            const drop = availBottom < 24
                ? Math.max(12, availBottom)
                : Math.min(44, Math.max(26, availBottom * 0.22));
            const yTurn = y0 + drop;
            if (yTurn - yEnd < 28) {
                svg.style.opacity = '0';
                return;
            }

            const dir = dx >= 0 ? 1 : -1;
            const r = Math.min(26, absDx * 0.3, drop * 0.72, (yTurn - yEnd) * 0.25);
            const sweep = dir > 0 ? 0 : 1;

            const pathEl = document.getElementById('empty-state-guide-path');
            const arrowEl = document.getElementById('empty-state-guide-arrow');
            const dotEl = document.getElementById('empty-state-guide-dot');
            const gradEl = document.getElementById('empty-guide-grad');

            svg.setAttribute('viewBox', `0 0 ${box.width.toFixed(1)} ${box.height.toFixed(1)}`);
            if (gradEl) {
                gradEl.setAttribute('gradientUnits', 'userSpaceOnUse');
                gradEl.setAttribute('x1', x0.toFixed(1));
                gradEl.setAttribute('y1', y0.toFixed(1));
                gradEl.setAttribute('x2', xTarget.toFixed(1));
                gradEl.setAttribute('y2', yEnd.toFixed(1));
            }
            if (dotEl) {
                dotEl.setAttribute('cx', x0.toFixed(1));
                dotEl.setAttribute('cy', y0.toFixed(1));
            }
            if (pathEl) {
                const d = [
                    `M ${x0.toFixed(1)} ${y0.toFixed(1)}`,
                    `L ${x0.toFixed(1)} ${(yTurn - r).toFixed(1)}`,
                    `A ${r.toFixed(1)} ${r.toFixed(1)} 0 0 ${sweep} ${(x0 + dir * r).toFixed(1)} ${yTurn.toFixed(1)}`,
                    `L ${(xTarget - dir * r).toFixed(1)} ${yTurn.toFixed(1)}`,
                    `A ${r.toFixed(1)} ${r.toFixed(1)} 0 0 ${sweep} ${xTarget.toFixed(1)} ${(yTurn - r).toFixed(1)}`,
                    `L ${xTarget.toFixed(1)} ${(yEnd + 1).toFixed(1)}`
                ].join(' ');
                pathEl.setAttribute('d', d);
            }
            if (arrowEl) {
                const headW = 5.5;
                const headH = 7;
                arrowEl.setAttribute(
                    'd',
                    `M ${(xTarget - headW).toFixed(1)} ${(yEnd + headH).toFixed(1)} L ${xTarget.toFixed(1)} ${yEnd.toFixed(1)} L ${(xTarget + headW).toFixed(1)} ${(yEnd + headH).toFixed(1)}`
                );
            }
            svg.style.opacity = '1';
        }

        let toolbarLayoutRaf = 0;
        function scheduleToolbarLayoutSync() {
            if (toolbarLayoutRaf) return;
            toolbarLayoutRaf = requestAnimationFrame(() => {
                toolbarLayoutRaf = 0;
                syncToolbarResponsiveMode();
                syncPageHudOffset();
                if (els.emptyState && !els.emptyState.classList.contains('hidden')) {
                    updateEmptyStateGuideArrow();
                }
            });
        }
        window.updateEmptyStateGuideArrow = updateEmptyStateGuideArrow;
        window.applyToolbarScale = applyToolbarScale;

        // 恢复已保存的工具栏缩放比例（默认 100%）
        (function initToolbarScale() {
            let savedScale = NaN;
            try { savedScale = parseFloat(localStorage.getItem(TOOLBAR_SCALE_STORAGE_KEY)); } catch (_) {}
            let idx = TOOLBAR_DEFAULT_SCALE_IDX;
            if (Number.isFinite(savedScale)) {
                let bestDist = Infinity;
                TOOLBAR_SCALE_STEPS.forEach((step, i) => {
                    const dist = Math.abs(step - savedScale);
                    if (dist < bestDist) { bestDist = dist; idx = i; }
                });
            }
            applyToolbarScale(idx, false);
        })();

        window.addEventListener('resize', scheduleToolbarLayoutSync);
        window.addEventListener('load', scheduleToolbarLayoutSync);
        if (typeof ResizeObserver === 'function') {
            // 仅在启示页可见时监听容器尺寸；打开 PDF 后不再挂任何顶栏/容器 ResizeObserver，确保 180ms 折叠过渡期间零回调开销
            let emptyStateRo = null;
            const syncEmptyStateObserver = () => {
                const visible = els.emptyState && !els.emptyState.classList.contains('hidden');
                if (visible && !emptyStateRo) {
                    emptyStateRo = new ResizeObserver(scheduleToolbarLayoutSync);
                    if (els.container) emptyStateRo.observe(els.container);
                    const emptyCardEl = document.getElementById('empty-state-card');
                    if (emptyCardEl) emptyStateRo.observe(emptyCardEl);
                } else if (!visible && emptyStateRo) {
                    emptyStateRo.disconnect();
                    emptyStateRo = null;
                }
            };
            syncEmptyStateObserver();
            if (els.emptyState && typeof MutationObserver === 'function') {
                new MutationObserver(() => {
                    syncEmptyStateObserver();
                    scheduleToolbarLayoutSync();
                }).observe(els.emptyState, {
                    attributes: true,
                    attributeFilter: ['class']
                });
            }
        }
        if (els.sidebar) {
            els.sidebar.addEventListener('transitionend', () => {
                if (els.emptyState && !els.emptyState.classList.contains('hidden')) {
                    scheduleToolbarLayoutSync();
                }
            });
        }
        scheduleToolbarLayoutSync();

        document.addEventListener('keydown', (e) => {
            if (e.defaultPrevented || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
            if (window.isReaderModalOrOverlayBlockingKeys?.()) return;
            if (window.isReaderTypingEvent?.(e)) return;
            if (e.code === 'Minus' || ((e.key === '-' || e.key === '_') && e.code !== 'NumpadSubtract')) {
                e.preventDefault();
                handleMinusCollapseShortcut();
            }
        });

