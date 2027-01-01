// PDF 位图调度在 pdf-renderer.js；这里保留链接跳转、批注与公式渲染。
// PDF 位图调度在 pdf-renderer.js；这里保留链接跳转、悬浮预览、批注与公式渲染。
        const SUPERSCRIPT_CHAR_MAP = {
            '⁰': '0', '¹': '1', '²': '2', '³': '3', '⁴': '4',
            '⁵': '5', '⁶': '6', '⁷': '7', '⁸': '8', '⁹': '9',
            'ᵃ': 'a', 'ᵇ': 'b', 'ᶜ': 'c', 'ᵈ': 'd', 'ᵉ': 'e',
            'ᶠ': 'f', 'ᵍ': 'g', 'ʰ': 'h', 'ⁱ': 'i', 'ʲ': 'j',
            'ᵏ': 'k', 'ˡ': 'l', 'ᵐ': 'm', 'ⁿ': 'n', 'ᵒ': 'o',
            'ᵖ': 'p', 'ʳ': 'r', 'ˢ': 's', 'ᵗ': 't', 'ᵘ': 'u',
            'ᵛ': 'v', 'ʷ': 'w', 'ˣ': 'x', 'ʸ': 'y', 'ᶻ': 'z',
            '∗': '*'
        };

        function normalizeFootnoteChars(str) {
            return String(str || '').replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹ᵃᵇᶜᵈᵉᶠᵍʰⁱʲᵏˡᵐⁿᵒᵖʳˢᵗᵘᵛʷˣʸᶻ∗]/g, ch => SUPERSCRIPT_CHAR_MAP[ch] || ch);
        }

        async function extractPageTextLines(pdfDoc, pageNum, page, baseViewport) {
            try {
                const content = await getPdfTextContent(pdfDoc, pageNum, page);
                if (!content || !Array.isArray(content.items) || !content.items.length) return [];
                const runs = [];
                for (const item of content.items) {
                    const str = String(item.str || '');
                    if (!str.trim() || !Array.isArray(item.transform)) continue;
                    const [a, b, c, d, e, f] = item.transform;
                    const fontH = Math.max(7, Math.min(32, Math.abs(item.height) || Math.hypot(c, d) || Math.hypot(a, b) || 10));
                    const [x0, yBase] = baseViewport.convertToViewportPoint(e, f);
                    const [x1] = baseViewport.convertToViewportPoint(e + (item.width || 0), f);
                    const left = Math.min(x0, x1);
                    const right = Math.max(x0, x1, left + fontH * 0.4);
                    runs.push({
                        str,
                        left,
                        right,
                        yBase,
                        top: yBase - fontH * 0.88,
                        bottom: yBase + fontH * 0.28,
                        fontH
                    });
                }
                if (!runs.length) return [];
                runs.sort((p, q) => p.yBase - q.yBase || p.left - q.left);
                const lines = [];
                for (const run of runs) {
                    const last = lines[lines.length - 1];
                    if (last && Math.abs(run.yBase - last.yBase) <= Math.max(4, Math.min(last.fontH, run.fontH) * 0.48)) {
                        last.items.push(run);
                        last.left = Math.min(last.left, run.left);
                        last.right = Math.max(last.right, run.right);
                        last.top = Math.min(last.top, run.top);
                        last.bottom = Math.max(last.bottom, run.bottom);
                        last.fontH = Math.max(last.fontH, run.fontH);
                    } else {
                        lines.push({
                            items: [run],
                            left: run.left,
                            right: run.right,
                            top: run.top,
                            bottom: run.bottom,
                            yBase: run.yBase,
                            fontH: run.fontH
                        });
                    }
                }
                for (const line of lines) {
                    line.items.sort((p, q) => p.left - q.left);
                    line.text = line.items.map(r => r.str).join('');
                }
                return lines;
            } catch (_) {
                return [];
            }
        }

        async function extractSourceLinkMarker(pdfDoc, sourceInfo) {
            if (!sourceInfo || !Array.isArray(sourceInfo.rect) || sourceInfo.rect.length < 4) return '';
            let page = null;
            try {
                page = await pdfDoc.getPage(sourceInfo.pageNum);
                const content = await getPdfTextContent(pdfDoc, sourceInfo.pageNum, page);
                if (!content || !Array.isArray(content.items)) return '';
                const [rx1, ry1, rx2, ry2] = sourceInfo.rect;
                const minX = Math.min(rx1, rx2) - 3;
                const maxX = Math.max(rx1, rx2) + 3;
                const minY = Math.min(ry1, ry2) - 3;
                const maxY = Math.max(ry1, ry2) + 3;
                const hits = [];
                for (const item of content.items) {
                    const str = String(item.str || '').trim();
                    if (!str || !Array.isArray(item.transform)) continue;
                    const [, , c, d, e, f] = item.transform;
                    const h = Math.abs(item.height) || Math.hypot(c, d) || 8;
                    const w = Math.abs(item.width) || (str.length * h * 0.5);
                    if (e + w >= minX && e <= maxX && f + h >= minY && f - h * 0.3 <= maxY) {
                        hits.push({ str, e });
                    }
                }
                hits.sort((a, b) => a.e - b.e);
                const joined = normalizeFootnoteChars(hits.map(h => h.str).join('').trim());
                if (!joined) return '';
                const m = /(\[\d+\]|\(\d+\)|\d+|[*†‡§¶]+|[a-zA-Z])\s*$/.exec(joined);
                const token = m ? m[1] : joined;
                return token.replace(/^[\[(]+|[\]).,:;]+$/g, '').trim();
            } catch (_) {
                return '';
            } finally {
                if (page && typeof window.cleanupPdfPageSafely === 'function') {
                    window.cleanupPdfPageSafely(pdfDoc, sourceInfo.pageNum, page);
                }
            }
        }

        function isLikelyPageFooterLine(line, pageHeight) {
            if (line.yBase < pageHeight * 0.86) return false;
            const t = line.text.trim();
            return t.length > 0 && t.length <= 10 && /^[-–—\s\dIivVxX]+$/.test(t);
        }

        async function inferFootnotePosition(pdfDoc, sourceInfo, targetPageNum, targetPage, baseViewport) {
            const lines = await extractPageTextLines(pdfDoc, targetPageNum, targetPage, baseViewport);
            if (!lines.length) return null;
            const marker = await extractSourceLinkMarker(pdfDoc, sourceInfo);
            let sourceVy = null;
            if (sourceInfo && sourceInfo.pageNum === targetPageNum && Array.isArray(sourceInfo.rect)) {
                const [, vy1] = baseViewport.convertToViewportPoint(sourceInfo.rect[0], sourceInfo.rect[1]);
                const [, vy2] = baseViewport.convertToViewportPoint(sourceInfo.rect[2], sourceInfo.rect[3]);
                sourceVy = Math.min(vy1, vy2);
            }
            const lowerLines = lines.filter(line => {
                if (line.yBase < baseViewport.height * 0.42) return false;
                if (sourceVy !== null && Math.abs(line.yBase - sourceVy) < 10) return false;
                if (isLikelyPageFooterLine(line, baseViewport.height)) return false;
                return true;
            });
            if (marker) {
                const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                const startRe = new RegExp(`^[\\[\\(\\s]*${escaped}(?:[\\]\\)\\.\\s]|$|(?!\\d))`);
                for (const line of lowerLines) {
                    const normLine = normalizeFootnoteChars(line.text.trim());
                    const firstItemNorm = normalizeFootnoteChars(line.items[0]?.str?.trim() || '').replace(/^[\[(]+|[\]).]+$/g, '');
                    if (firstItemNorm === marker || startRe.test(normLine)) {
                        return { vx: line.left, vy: line.top };
                    }
                }
            }
            // 同页跳转且原 dest 缺少精确 Y 时，自动定位到页面底部的注脚段落起始行
            if (sourceInfo && sourceInfo.pageNum === targetPageNum) {
                const bottomCandidates = lowerLines.filter(l => l.yBase >= baseViewport.height * 0.62);
                if (bottomCandidates.length) {
                    let best = bottomCandidates[0];
                    for (let i = 1; i < bottomCandidates.length; i++) {
                        const gap = bottomCandidates[i].top - bottomCandidates[i - 1].bottom;
                        if (gap >= 10) {
                            best = bottomCandidates[i];
                            break;
                        }
                    }
                    return { vx: best.left, vy: best.top };
                }
            }
            return null;
        }

        async function resolvePdfDestinationDetails(pdfDoc, dest, sourceInfo = null) {
            const explicitDest = typeof dest === 'string' ? await pdfDoc.getDestination(dest) : dest;
            if (!Array.isArray(explicitDest) || !explicitDest.length) return null;
            const ref = explicitDest[0];
            const pageIndex = Number.isInteger(ref) ? ref : (ref && typeof ref === 'object' ? await pdfDoc.getPageIndex(ref) : null);
            if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= pdfDoc.numPages) return null;
            const pageNum = pageIndex + 1;
            const page = await pdfDoc.getPage(pageNum);
            const baseViewport = page.getViewport({ scale: 1 });

            const zoomType = explicitDest[1]?.name || explicitDest[1];
            let rawLeft = null, rawTop = null;
            if (zoomType === 'XYZ') {
                if (typeof explicitDest[2] === 'number' && Number.isFinite(explicitDest[2])) rawLeft = explicitDest[2];
                if (typeof explicitDest[3] === 'number' && Number.isFinite(explicitDest[3])) rawTop = explicitDest[3];
            } else if (zoomType === 'FitH' || zoomType === 'FitBH') {
                if (typeof explicitDest[2] === 'number' && Number.isFinite(explicitDest[2])) rawTop = explicitDest[2];
            } else if (zoomType === 'FitR') {
                if (typeof explicitDest[2] === 'number' && Number.isFinite(explicitDest[2])) rawLeft = explicitDest[2];
                if (typeof explicitDest[5] === 'number' && Number.isFinite(explicitDest[5])) rawTop = explicitDest[5];
            } else if (zoomType === 'FitV' || zoomType === 'FitBV') {
                if (typeof explicitDest[2] === 'number' && Number.isFinite(explicitDest[2])) rawLeft = explicitDest[2];
            }

            let vx = null, vy = null;
            if (rawLeft !== null || rawTop !== null) {
                const pt = baseViewport.convertToViewportPoint(rawLeft ?? 0, rawTop ?? 0);
                if (rawLeft !== null) vx = pt[0];
                if (rawTop !== null) vy = pt[1];
            }

            let isExactY = vy !== null && vy > 24 && vy < baseViewport.height - 4;
            if (!isExactY && sourceInfo) {
                const inferred = await inferFootnotePosition(pdfDoc, sourceInfo, pageNum, page, baseViewport);
                if (inferred) {
                    vx = inferred.vx;
                    vy = inferred.vy;
                    isExactY = true;
                }
            }

            return { pageIndex, pageNum, page, baseViewport, vx, vy, isExactY };
        }

        async function computeDestinationCropBox(pdfDoc, details) {
            const { pageNum, page, baseViewport, vx, vy, isExactY } = details;
            const lines = await extractPageTextLines(pdfDoc, pageNum, page, baseViewport);

            let cropX = baseViewport.width * 0.06;
            let cropW = baseViewport.width * 0.88;
            if (lines.length) {
                const bodyLines = lines.filter(l => !isLikelyPageFooterLine(l, baseViewport.height));
                const refLines = bodyLines.length ? bodyLines : lines;
                const minX = Math.min(...refLines.map(l => l.left));
                const maxX = Math.max(...refLines.map(l => l.right));
                if (vx !== null && vx > baseViewport.width * 0.46 && vx < maxX - 40) {
                    cropX = Math.max(0, vx - 14);
                    cropW = Math.min(baseViewport.width - cropX, Math.max(180, maxX - cropX + 14));
                } else {
                    cropX = Math.max(0, minX - 14);
                    const rightEdge = Math.min(baseViewport.width, maxX + 14);
                    cropW = Math.max(200, rightEdge - cropX);
                }
            }

            const targetY = isExactY && Number.isFinite(vy) ? vy : 28;
            let startIdx = -1;
            for (let i = 0; i < lines.length; i++) {
                if (lines[i].bottom >= targetY - 6 && lines[i].top <= targetY + 28) {
                    startIdx = i;
                    break;
                }
            }

            let cropY;
            let cropBottom;
            const minCropH = 38;
            const maxCropH = 142;

            if (startIdx !== -1) {
                const startLine = lines[startIdx];
                cropY = Math.max(0, Math.min(targetY, startLine.top) - 10);
                let endBottom = startLine.bottom;
                let prevLine = startLine;
                for (let i = startIdx + 1; i < lines.length; i++) {
                    const line = lines[i];
                    if (line.bottom - cropY > maxCropH) break;
                    const gap = line.top - prevLine.bottom;
                    if (isLikelyPageFooterLine(line, baseViewport.height) && gap > 8) break;
                    if (gap > 18 && endBottom - startLine.top >= 12) break;
                    endBottom = line.bottom;
                    prevLine = line;
                }
                cropBottom = Math.min(baseViewport.height, Math.max(cropY + minCropH, endBottom + 10));
            } else {
                cropY = Math.max(0, targetY - 14);
                cropBottom = Math.min(baseViewport.height, cropY + 96);
            }

            if (cropBottom - cropY < minCropH) {
                cropBottom = Math.min(baseViewport.height, cropY + minCropH);
                cropY = Math.max(0, cropBottom - minCropH);
            }
            const cropH = Math.max(28, cropBottom - cropY);
            return { cropX, cropY, cropW, cropH };
        }

        // 极简悬浮预览浮窗控制（仅显示裁剪后的预览画布，无任何多余文字）
        const LINK_PREVIEW_SHOW_DELAY = 130;
        const LINK_PREVIEW_HIDE_DELAY = 90;
        let linkPreviewPopover = null;
        let linkPreviewCanvas = null;
        let linkPreviewShowTimer = 0;
        let linkPreviewHideTimer = 0;
        let linkPreviewRenderToken = 0;
        let activePreviewAnchor = null;

        function ensureLinkPreviewPopover() {
            if (linkPreviewPopover && linkPreviewPopover.isConnected) return linkPreviewPopover;
            linkPreviewPopover = document.createElement('div');
            linkPreviewPopover.className = 'pdf-link-preview-popover';
            linkPreviewPopover.hidden = true;
            linkPreviewCanvas = document.createElement('canvas');
            linkPreviewPopover.appendChild(linkPreviewCanvas);
            linkPreviewPopover.addEventListener('mouseenter', () => {
                clearTimeout(linkPreviewHideTimer);
            });
            linkPreviewPopover.addEventListener('mouseleave', () => {
                scheduleHideLinkPreview();
            });
            linkPreviewPopover.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                const current = activePreviewAnchor;
                hideLinkPreview(true);
                if (current) navigateToDestination(current.dest, current.sourceInfo);
            });
            document.body.appendChild(linkPreviewPopover);
            return linkPreviewPopover;
        }

        function hideLinkPreview(immediate = false) {
            clearTimeout(linkPreviewShowTimer);
            clearTimeout(linkPreviewHideTimer);
            linkPreviewRenderToken++;
            activePreviewAnchor = null;
            if (!linkPreviewPopover) return;
            linkPreviewPopover.classList.remove('is-visible');
            if (immediate) {
                linkPreviewPopover.hidden = true;
            } else {
                linkPreviewHideTimer = setTimeout(() => {
                    if (linkPreviewPopover && !linkPreviewPopover.classList.contains('is-visible')) {
                        linkPreviewPopover.hidden = true;
                    }
                }, 120);
            }
        }

        function scheduleHideLinkPreview() {
            clearTimeout(linkPreviewShowTimer);
            clearTimeout(linkPreviewHideTimer);
            linkPreviewHideTimer = setTimeout(() => hideLinkPreview(false), LINK_PREVIEW_HIDE_DELAY);
        }

        function positionLinkPreviewPopover(anchorEl, displayW, displayH) {
            if (!linkPreviewPopover || !anchorEl || !anchorEl.isConnected) return;
            const rect = anchorEl.getBoundingClientRect();
            const boxW = Math.min(displayW + 14, window.innerWidth - 24);
            const boxH = Math.min(displayH + 14, window.innerHeight - 32);

            let left = rect.left + rect.width / 2 - boxW / 2;
            left = Math.max(12, Math.min(left, window.innerWidth - boxW - 12));

            const gap = 8;
            const spaceAbove = rect.top - 12;
            const spaceBelow = window.innerHeight - rect.bottom - 12;
            let top;
            if (spaceAbove >= boxH + gap || spaceAbove >= spaceBelow) {
                top = Math.max(12, rect.top - boxH - gap);
            } else {
                top = Math.min(window.innerHeight - boxH - 12, rect.bottom + gap);
            }

            linkPreviewPopover.style.left = Math.round(left) + 'px';
            linkPreviewPopover.style.top = Math.round(top) + 'px';
        }

        async function showLinkPreviewForAnchor(anchorEl, dest, sourceInfo) {
            const pdfDoc = state.pdfDoc;
            const loadToken = state.loadToken;
            if (!pdfDoc || !anchorEl || !anchorEl.isConnected) return;
            const token = ++linkPreviewRenderToken;
            const isStale = () => token !== linkPreviewRenderToken || state.pdfDoc !== pdfDoc || state.loadToken !== loadToken || !anchorEl.isConnected;
            let details = null;

            try {
                details = await resolvePdfDestinationDetails(pdfDoc, dest, sourceInfo);
                if (!details || isStale()) return;
                const crop = await computeDestinationCropBox(pdfDoc, details);
                if (!crop || isStale()) return;

                const { pageNum, page, baseViewport } = details;
                const { cropX, cropY, cropW, cropH } = crop;

                const maxDisplayW = Math.min(840, window.innerWidth - 36);
                const maxDisplayH = Math.min(372, window.innerHeight - 44);
                let displayScale = Math.min(2.1, Math.max(1.72, (state.scale || 1.25) * 1.425));
                if (cropW * displayScale > maxDisplayW) displayScale = maxDisplayW / cropW;
                if (cropH * displayScale > maxDisplayH) displayScale = Math.min(displayScale, maxDisplayH / cropH);

                const displayW = Math.max(180, Math.round(cropW * displayScale));
                const displayH = Math.max(48, Math.round(cropH * displayScale));
                const dpr = Math.max(window.devicePixelRatio || 1, 2);

                const popover = ensureLinkPreviewPopover();
                const canvas = linkPreviewCanvas;
                canvas.width = Math.round(displayW * dpr);
                canvas.height = Math.round(displayH * dpr);
                canvas.style.width = displayW + 'px';
                canvas.style.height = displayH + 'px';
                const ctx = canvas.getContext('2d');
                ctx.fillStyle = '#ffffff';
                ctx.fillRect(0, 0, canvas.width, canvas.height);

                // 优先从当前已渲染的页面高清 Canvas 直接抠图，零延迟响应
                const liveCanvas = document.getElementById(`canvas-${pageNum}`) ||
                    (typeof cachedPdfPages !== 'undefined' && cachedPdfPages.get(pageNum)?.wrapper?.querySelector('canvas'));
                const renderedScale = typeof renderedPageScales !== 'undefined' ? renderedPageScales.get(pageNum) : 0;

                if (liveCanvas && liveCanvas.width > 0 && liveCanvas.height > 0 && renderedScale >= 0.85) {
                    const sxRatio = liveCanvas.width / baseViewport.width;
                    const syRatio = liveCanvas.height / baseViewport.height;
                    ctx.drawImage(
                        liveCanvas,
                        cropX * sxRatio,
                        cropY * syRatio,
                        cropW * sxRatio,
                        cropH * syRatio,
                        0,
                        0,
                        canvas.width,
                        canvas.height
                    );
                } else {
                    const viewport = page.getViewport({ scale: displayScale });
                    const renderTask = page.render({
                        canvasContext: ctx,
                        viewport,
                        transform: [dpr, 0, 0, dpr, -cropX * displayScale * dpr, -cropY * displayScale * dpr]
                    });
                    await renderTask.promise;
                    if (isStale()) return;
                }

                activePreviewAnchor = { anchorEl, dest, sourceInfo };
                popover.hidden = false;
                positionLinkPreviewPopover(anchorEl, displayW, displayH);
                requestAnimationFrame(() => {
                    if (!isStale() && linkPreviewPopover) {
                        linkPreviewPopover.classList.add('is-visible');
                    }
                });
            } catch (error) {
                if (!isStale()) console.warn('PDF 链接悬浮预览失败:', error);
            } finally {
                if (details?.page && typeof window.cleanupPdfPageSafely === 'function') {
                    window.cleanupPdfPageSafely(pdfDoc, details.pageNum, details.page);
                }
            }
        }

        function bindInternalLinkPreview(element, dest, sourceInfo) {
            element.addEventListener('mouseenter', () => {
                clearTimeout(linkPreviewHideTimer);
                clearTimeout(linkPreviewShowTimer);
                linkPreviewShowTimer = setTimeout(() => {
                    showLinkPreviewForAnchor(element, dest, sourceInfo);
                }, LINK_PREVIEW_SHOW_DELAY);
            });
            element.addEventListener('mouseleave', () => {
                scheduleHideLinkPreview();
            });
        }

        els.container?.addEventListener('scroll', () => {
            if (linkPreviewPopover && !linkPreviewPopover.hidden) hideLinkPreview(true);
        }, { passive: true });
        window.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && linkPreviewPopover && !linkPreviewPopover.hidden) hideLinkPreview(true);
        });

        async function navigateToDestination(dest, sourceInfo = null) {
            const pdfDoc = state.pdfDoc;
            const loadToken = state.loadToken;
            if (!pdfDoc) return;
            const isStale = () => state.pdfDoc !== pdfDoc || state.loadToken !== loadToken;
            let details = null;
            try {
                const pageIndex = await resolvePdfDestinationPage(pdfDoc, dest);
                if (pageIndex === null) return;
                if (isStale()) return;
                const pageNum = pageIndex + 1;

                recordJumpPosition();
                scrollPdfPageIntoView(pageNum);
                details = await resolvePdfDestinationDetails(pdfDoc, dest, sourceInfo);
                if (details && details.isExactY && Number.isFinite(details.vy) && !isStale()) {
                    const pageTop = pdfPageTop(pageNum);
                    const pageHeight = (state.pageDimensions[pageNum - 1]?.height || details.baseViewport.height) * state.scale;
                    const pageStartScroll = els.pagesContainer.offsetTop + pageTop;
                    const pageEndScroll = pageStartScroll + Math.max(0, pageHeight - els.container.clientHeight + 36);
                    const targetY = pageStartScroll + details.vy * state.scale;
                    els.container.scrollTop = Math.max(pageStartScroll, Math.min(pageEndScroll, targetY - els.container.clientHeight * 0.35));
                    refreshPdfRenderWindow(true);
                }
            } catch (error) {
                if (!isStale()) console.warn('PDF 内部跳转失败:', error);
            } finally {
                if (details?.page && typeof window.cleanupPdfPageSafely === 'function') {
                    window.cleanupPdfPageSafely(pdfDoc, details.pageNum, details.page);
                }
            }
        }

        // 全局拖拽元素引用
        let draggingElement = null;

        // ==============================================================================
        // ⚠️ 外部配置声明 (External Configuration Declaration)
        // ==============================================================================
        // 下列三大全局配置常量已抽离至同级目录的 `config.js` 文件中，以精简核心代码体积：
        // 
        // 1. LATEX_CONFIG   : 全局 LaTeX / TikZ 扩展宏包与环境配置中心
        // 2. LATEX_SNIPPETS : 量子速录引擎 (Snippet Engine) 的 LaTeX 快捷键字典
        // 3. MARKER_CONFIG  : 全局图章/标记 (Markers) 的矢量 SVG 核心库与尺寸配置
        // 
        // 注：这些变量会在 HTML 头部通过 config.js 脚本标签优先注入为全局变量。
        // ==============================================================================

        function getMarkerSvg(type, customClass) {
            const m = MARKER_CONFIG[type];
            if (!m) return '';
            return `<svg viewBox="${m.viewBox}" class="${customClass}" fill="${m.fill}" stroke="${m.stroke}" stroke-width="${m.strokeWidth}">${m.inner}</svg>`;
        }
        // ==============================================================================
        // 🧩 TikZ 公共渲染层
        // ------------------------------------------------------------------------------
        // 批注文本框（renderTikzToImg）与 DeepSeek 对话面板（chat.js）共用这一层：
        //   · buildStandaloneTex() : 把一段 TikZ 片段补成可独立编译的完整文档
        //   · scanTikzBlocks()     : 在任意文本里找出 TikZ 环境（含流式输出里未闭合的尾巴）
        //   · requestTikzSvg()     : 编译 + 按内容缓存，同一段代码全应用只编译一次
        // scanTikzBlocks / requestTikzSvg 都不依赖 DOM，chat.js 拿它们直接做 Markdown 级渲染。
        // ==============================================================================
        const TIKZ_CACHE_LIMIT = 200;         // 最多缓存多少张矢量图（LRU 淘汰，每张几十 KB 量级）
        const TIKZ_CACHE = new Map();         // key -> {status, dataUrl, error, retryable, forceRefresh, settleHandlers, consumers}
        const TIKZ_MAX_CONCURRENT_FETCH = 3;  // 前端最多并发 3 个请求：即使 2 个新图在编译，第 3 个槽也能秒取后端磁盘缓存
        const TIKZ_AUTO_RETRY_DELAYS = [400, 1000]; // 瞬时失败（超时/断连/引擎临时忙）自动退避重试
        let tikzActiveFetches = 0;
        let tikzBoxSeq = 0;
        const tikzFetchQueue = [];

        function tikzEnvPattern() {
            const envs = (typeof LATEX_CONFIG !== 'undefined' && LATEX_CONFIG.environments && LATEX_CONFIG.environments.length)
                ? LATEX_CONFIG.environments
                : ['tikzpicture'];
            return envs.join('|');
        }

        // 直接使用源码作为键，避免短哈希碰撞把另一张图当作当前图。
        function tikzCacheKey(tex) { return tex; }

        // 把 TikZ 片段补成完整文档。
        // opts.extractBody !== false 时（对话面板用）：只取 document 正文，导言区一律换成下面这套
        // 「预装齐全」的宏包与库 —— 模型经常少写 \usepackage / \usetikzlibrary，直接编译必然失败。
        // 批注文本框走 extractBody:false，完全保留用户自己写的文档结构（老行为不变）。
        function buildStandaloneTex(tikzCode, opts) {
            const options = opts || {};
            let body = String(tikzCode == null ? '' : tikzCode).trim();
            if (!body) return '';

            if (options.extractBody) {
                const doc = /\\begin\{document\}([\s\S]*?)\\end\{document\}/.exec(body);
                if (doc) {
                    body = doc[1].trim();
                } else if (!/\\begin\{/.test(body)) {
                    // 只有零散前言、根本没有环境体：把前言也去掉，剩下什么送什么
                    body = body.replace(/\\documentclass(\[[^\]]*\])?\{[^}]*\}/g, '')
                               .replace(/\\usepackage(\[[^\]]*\])?\{[^}]*\}/g, '')
                               .trim();
                }
            }
            if (!body) return '';
            // TikZ 节点锚点括号内误输入空格由后端 app/services/tikz_compiler.py:normalize_tikz_anchors 统一清洗，避免前后端重复扫描。


            // 已经是完整文档（批注里用户自己写的），原样交给引擎
            if (body.includes('\\documentclass')) return body;

            const packagesStr = (typeof LATEX_CONFIG !== 'undefined') ? LATEX_CONFIG.packages.join('\n') : '\\usepackage{tikz}';
            const tikzLibraries = (typeof LATEX_CONFIG !== 'undefined' && LATEX_CONFIG.tikzLibraries) || [];
            const pgfplotsLibraries = (typeof LATEX_CONFIG !== 'undefined' && LATEX_CONFIG.pgfplotsLibraries) || [];
            const tikzLibsStr = tikzLibraries.length > 0 ? `\\usetikzlibrary{${tikzLibraries.join(',')}}` : '';
            const pgfLibsStr = pgfplotsLibraries.length > 0 ? `\\usepgfplotslibrary{${pgfplotsLibraries.join(',')}}` : '';

            // 🌟 智能中文嗅探：注释里的中文不算数，正文有中文才挂 ctex
            const codeWithoutComments = body.replace(/(^|[^\\])%.*/g, '$1');
            const hasChinese = /[\u4e00-\u9fa5]/.test(codeWithoutComments);
            const ctexPackage = hasChinese ? '\\usepackage[UTF8]{ctex}\n' : '';

            return `\\documentclass[border=4pt, tikz]{standalone}\n${ctexPackage}${packagesStr}\n${tikzLibsStr}\n${pgfLibsStr}\n\\begin{document}\n${body}\n\\end{document}`;
        }

        const TIKZ_FENCE_LANG_RE = /^(?:tikz|latex|tex|tikzpicture)?$/i;

        // 判断围栏体内除单个 TikZ 环境外是否仅含空白、注释或常见 LaTeX 导言/文档外壳
        function isCleanTikzFenceExterior(text) {
            if (!text) return true;
            const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
            for (let i = 0; i < lines.length; i++) {
                const trimmed = lines[i].trim();
                if (!trimmed || trimmed.startsWith('%')) continue;
                if (/^\\(?:documentclass|usepackage|usetikzlibrary|usepgfplotslibrary|pgfplotsset|tikzset)(?:\[[^\]]*\])?\{[^}]*\}\s*(?:%.*)?$/.test(trimmed)) continue;
                if (/^\\(?:begin|end)\{document\}\s*(?:%.*)?$/.test(trimmed)) continue;
                return false;
            }
            return true;
        }

        function scanBareTikzBlocks(src, allowIncomplete, envPattern) {
            const blocks = [];
            const openRe = new RegExp('\\\\begin\\{(' + envPattern + ')\\}', 'g');
            let m;
            while ((m = openRe.exec(src)) !== null) {
                const env = m[1];
                const close = new RegExp('\\\\end\\{' + env + '\\}').exec(src.slice(m.index));
                if (close) {
                    const end = m.index + close.index + close[0].length;
                    blocks.push({ start: m.index, end: end, env: env, code: src.slice(m.index, end), complete: true });
                    openRe.lastIndex = end;
                } else {
                    // 没闭合：只有「看起来真的在写图」才算半截图形。
                    // 光是正文里提一句「用 \begin{tikzpicture} 开头」不该被当成图形吞掉。
                    if (allowIncomplete && tikzLooksLikeBody(src.slice(m.index))) {
                        blocks.push({ start: m.index, end: src.length, env: env, code: src.slice(m.index), complete: false });
                    }
                    break;
                }
            }
            return blocks;
        }

        // 在一段文本（或 HTML）里找出所有 TikZ 块：兼容裸写 \begin{tikzpicture}...\end{tikzpicture}
        // 与 AI 对话常见的 ```tikz / ```latex / ``` 围栏包裹；返回 [{start, end, env, code, complete, fenced?}]。
        function scanTikzBlocks(text, allowIncomplete, opts) {
            const src = String(text == null ? '' : text);
            const htmlMode = Boolean(opts && opts.htmlMode);
            const envPattern = tikzEnvPattern();
            const hasFenceHint = src.indexOf('```') !== -1 || src.indexOf('~~~') !== -1;
            if (!hasFenceHint) {
                return scanBareTikzBlocks(src, allowIncomplete, envPattern);
            }

            // 逐个识别围栏块（绝不跨围栏闭合行匹配），命中有效 TikZ 围栏时用整个围栏区间替换，其余段走裸块扫描。
            const blocks = [];
            const len = src.length;
            let cursor = 0;

            const pushBareRange = (rangeStart, rangeEnd) => {
                if (rangeStart >= rangeEnd) return;
                const sub = scanBareTikzBlocks(src.slice(rangeStart, rangeEnd), allowIncomplete, envPattern);
                for (let k = 0; k < sub.length; k++) {
                    blocks.push({
                        start: rangeStart + sub[k].start,
                        end: rangeStart + sub[k].end,
                        env: sub[k].env,
                        code: sub[k].code,
                        complete: sub[k].complete
                    });
                }
            };

            const fenceOpenRe = htmlMode
                ? /(?:^|\r?\n|>)([ \t]*)(```|~~~)[ \t]*([^\r\n<]*)[ \t]*\r?\n/g
                : /(?:^|\r?\n)([ \t]*)(```|~~~)[ \t]*([^\r\n]*)[ \t]*\r?\n/g;

            let fm;
            while ((fm = fenceOpenRe.exec(src)) !== null) {
                const fullPrefix = fm[0];
                let fenceStart = fm.index;
                if (fullPrefix.startsWith('\r\n')) fenceStart += 2;
                else if (fullPrefix.startsWith('\n') || (htmlMode && fullPrefix.startsWith('>'))) fenceStart += 1;
                if (fenceStart < cursor) continue;

                const marker = fm[2];
                const lang = (fm[3] || '').trim();
                const bodyStart = fm.index + fullPrefix.length;

                // 寻找紧随其后的第一个闭合围栏行
                const closeRe = htmlMode
                    ? new RegExp('(?:^|\\r?\\n)[ \\t]*' + marker + '[ \\t]*(?=$|\\r?\\n|<)', 'g')
                    : new RegExp('(?:^|\\r?\\n)[ \\t]*' + marker + '[ \\t]*(?=$|\\r?\\n)', 'g');
                closeRe.lastIndex = bodyStart;
                const cm = closeRe.exec(src);
                if (!cm) continue;

                const bodyEnd = cm.index;
                const fenceEnd = cm.index + cm[0].length;
                if (!TIKZ_FENCE_LANG_RE.test(lang)) {
                    // 非 TikZ 语言围栏（如 ```js），原样跳过以免误解析其中的示例文本
                    pushBareRange(cursor, fenceStart);
                    cursor = fenceEnd;
                    fenceOpenRe.lastIndex = fenceEnd;
                    continue;
                }

                const bodyRaw = src.slice(bodyStart, bodyEnd);
                const innerBlocks = scanBareTikzBlocks(bodyRaw, false, envPattern);
                if (innerBlocks.length === 1) {
                    const b = innerBlocks[0];
                    const beforeClean = isCleanTikzFenceExterior(bodyRaw.slice(0, b.start));
                    const afterClean = isCleanTikzFenceExterior(bodyRaw.slice(b.end));
                    if (beforeClean && afterClean) {
                        pushBareRange(cursor, fenceStart);
                        blocks.push({
                            start: fenceStart,
                            end: fenceEnd,
                            env: b.env,
                            code: b.code,
                            complete: true,
                            fenced: true
                        });
                        cursor = fenceEnd;
                        fenceOpenRe.lastIndex = fenceEnd;
                    }
                }
            }

            pushBareRange(cursor, len);
            return blocks;
        }

        // 半截代码是否像图形正文：\begin 之后还有别的命令，或者已经换过行
        function tikzLooksLikeBody(code) {
            const inner = String(code).replace(/^\s*\\begin\{[^}]*\}(\s*\[[^\]]*\])?/, '');
            return /\\[A-Za-z]+/.test(inner) || inner.indexOf('\n') !== -1;
        }

        function trimTikzCache() {
            if (TIKZ_CACHE.size <= TIKZ_CACHE_LIMIT) return;
            for (const [key, entry] of TIKZ_CACHE) {
                if (TIKZ_CACHE.size <= TIKZ_CACHE_LIMIT) break;
                if (entry.status === 'pending') continue;      // 正在编译的不能丢
                TIKZ_CACHE.delete(key);
            }
        }

        function touchTikzCache(key, entry) {
            if (!entry || TIKZ_CACHE.get(key) !== entry) return;
            TIKZ_CACHE.delete(key);
            TIKZ_CACHE.set(key, entry);
        }

        function clearFailedTikzCache() {
            for (const [key, entry] of TIKZ_CACHE) {
                if (entry && entry.status === 'error') {
                    TIKZ_CACHE.delete(key);
                }
            }
        }

        function invalidateTikzCacheEntry(key, expectedEntry) {
            if (!key) return;
            const current = TIKZ_CACHE.get(key);
            if (!expectedEntry || current === expectedEntry) {
                TIKZ_CACHE.delete(key);
            }
        }

        function hasConnectedTikzConsumer(entry) {
            if (!entry || !entry.consumers || entry.consumers.size === 0) return true;
            for (const el of entry.consumers) {
                if (el && el.isConnected) return true;
            }
            return false;
        }

        function takeNextTikzTask() {
            if (tikzFetchQueue.length === 0) return null;
            // 1. 用户手动点击「刷新」的紧急任务最优先
            let idx = tikzFetchQueue.findIndex(function (t) { return t.urgent; });
            // 2. 其次优先编译当前仍在 DOM 中的可见图，避免翻页/恢复上次页码时被离屏旧页阻塞
            if (idx === -1) {
                idx = tikzFetchQueue.findIndex(function (t) { return hasConnectedTikzConsumer(t.entry); });
            }
            if (idx === -1) idx = 0;
            return tikzFetchQueue.splice(idx, 1)[0];
        }

        function settleTikzEntry(entry) {
            const handlers = entry.settleHandlers.slice();
            entry.settleHandlers.length = 0;
            if (entry.consumers) entry.consumers.clear();
            handlers.forEach(function (fn) {
                try { fn(entry); } catch (err) { console.warn(err); }
            });
        }

        function pumpTikzFetchQueue() {
            while (tikzActiveFetches < TIKZ_MAX_CONCURRENT_FETCH && tikzFetchQueue.length > 0) {
                const task = takeNextTikzTask();
                if (!task) break;
                const entry = task.entry;
                if (entry.status !== 'pending') continue;
                tikzActiveFetches++;
                const fetchInit = { method: 'POST', body: task.tex };
                if (task.forceRefresh) {
                    fetchInit.headers = { 'X-Tikz-Refresh': '1' };
                }
                let scheduledRetry = false;
                fetch('/api/render-tikz', fetchInit)
                    .then(function (response) {
                        if (response.ok) {
                            return response.text().then(function (base64) {
                                const trimmed = String(base64 || '').trim();
                                if (!trimmed) {
                                    const emptyErr = new Error('后端返回了空的 SVG 数据');
                                    emptyErr.retryable = true;
                                    throw emptyErr;
                                }
                                if (!/^[A-Za-z0-9+/=\s]+$/.test(trimmed)) {
                                    const badErr = new Error('后端返回了非法的 SVG 编码数据');
                                    badErr.retryable = false;
                                    throw badErr;
                                }
                                return trimmed.replace(/\s+/g, '');
                            });
                        }
                        const retryHeader = response.headers ? response.headers.get('X-Tikz-Retryable') : null;
                        const retryableStatus = response.status === 408 || response.status === 429
                            || response.status === 502 || response.status === 503 || response.status === 504;
                        return response.text().then(function (detail) {
                            const err = new Error((detail || '').trim() || ('编译失败（HTTP ' + response.status + '）'));
                            err.retryable = retryHeader === '1' || retryableStatus;
                            throw err;
                        });
                    })
                    .then(function (base64) {
                        entry.status = 'done';
                        entry.dataUrl = 'data:image/svg+xml;base64,' + base64;
                        entry.error = '';
                        entry.retryable = false;
                    })
                    .catch(function (e) {
                        // 网络抖动 / 连接复用断开（TypeError）与后端标记的瞬时异常，自动退避重试，避免打开 PDF 时误报失败
                        const isNetworkErr = !e || (e.retryable === undefined && e.name === 'TypeError');
                        const retryable = Boolean((e && e.retryable) || isNetworkErr);
                        const attempt = task.attempt || 0;
                        if (retryable && attempt < TIKZ_AUTO_RETRY_DELAYS.length && TIKZ_CACHE.get(entry.key) === entry) {
                            scheduledRetry = true;
                            const delay = TIKZ_AUTO_RETRY_DELAYS[attempt];
                            setTimeout(function () {
                                if (entry.status !== 'pending' || TIKZ_CACHE.get(entry.key) !== entry) return;
                                tikzFetchQueue.push({
                                    tex: task.tex,
                                    entry: entry,
                                    forceRefresh: task.forceRefresh,
                                    urgent: task.urgent,
                                    attempt: attempt + 1
                                });
                                pumpTikzFetchQueue();
                            }, delay);
                            return;
                        }
                        entry.status = 'error';
                        entry.error = (e && e.message) || String(e);
                        entry.retryable = retryable;
                        console.error('Local TikZ Render Error:', e);
                    })
                    .then(function () {
                        tikzActiveFetches = Math.max(0, tikzActiveFetches - 1);
                        pumpTikzFetchQueue();
                        if (!scheduledRetry) {
                            settleTikzEntry(entry);
                        }
                    });
            }
        }

        // 编译一段 TikZ（带按内容 LRU 缓存 + 进行中请求合并 + 可见优先排队 + 瞬时自动重试）。
        // 返回 entry：{status:'pending'|'done'|'error', dataUrl, error, retryable, key}；
        // onSettle 只在这次编译真正出结果时回调一次（重复传入同一个函数会被忽略）。
        // opts.forceRefresh=true 时清除旧的失败/过期缓存，强迫重新编译（无需修改源码加空格）。
        function requestTikzSvg(tikzCode, opts, onSettle) {
            const options = opts || {};
            const tex = buildStandaloneTex(tikzCode, options);
            if (!tex) return { status: 'error', error: '空的 TikZ 代码', retryable: false, key: '' };

            const key = tikzCacheKey(tex);
            const forceRefresh = Boolean(options.forceRefresh);
            const urgent = options.priority === 'urgent' || forceRefresh;
            const consumerEl = options.consumerEl || null;
            let entry = TIKZ_CACHE.get(key);

            if (forceRefresh && entry && !(entry.status === 'pending' && entry.forceRefresh)) {
                TIKZ_CACHE.delete(key);
                entry = null;
            }

            if (!entry) {
                entry = {
                    key: key,
                    status: 'pending',
                    dataUrl: '',
                    error: '',
                    retryable: false,
                    forceRefresh: forceRefresh,
                    settleHandlers: [],
                    consumers: new Set()
                };
                if (consumerEl) entry.consumers.add(consumerEl);
                TIKZ_CACHE.set(key, entry);
                trimTikzCache();
                tikzFetchQueue.push({
                    tex: tex,
                    entry: entry,
                    forceRefresh: forceRefresh,
                    urgent: urgent,
                    attempt: 0
                });
                pumpTikzFetchQueue();
            } else {
                touchTikzCache(key, entry);
                if (consumerEl && entry.consumers && entry.status === 'pending') {
                    entry.consumers.add(consumerEl);
                }
            }
            if (onSettle && entry.status === 'pending' && entry.settleHandlers.indexOf(onSettle) === -1) {
                entry.settleHandlers.push(onSettle);
            }
            return entry;
        }

        function retryTikzSvg(tikzCode, opts, onSettle) {
            return requestTikzSvg(tikzCode, Object.assign({}, opts || {}, {
                forceRefresh: true,
                priority: 'urgent'
            }), onSettle);
        }

        // 供 chat.js / mindmap.js / document.js 使用（统一从这个出口取能力）
        window.TikzRender = {
            buildStandaloneTex: buildStandaloneTex,
            scanTikzBlocks: scanTikzBlocks,
            requestTikzSvg: requestTikzSvg,
            retryTikzSvg: retryTikzSvg,
            clearFailedCache: clearFailedTikzCache,
            envPattern: tikzEnvPattern
        };

        function getTikzBoxScale(containerNode, opts) {
            if (opts && Number.isFinite(opts.graphicScale) && opts.graphicScale > 0) return opts.graphicScale;
            const raw = containerNode && containerNode.dataset ? Number(containerNode.dataset.graphicScale) : NaN;
            if (Number.isFinite(raw) && raw > 0) return raw;
            const textAnno = containerNode && containerNode.closest ? containerNode.closest('.text-annotation') : null;
            const scale = textAnno ? textResizeDataMap.get(textAnno)?.scale : 1;
            return (Number.isFinite(scale) && scale > 0) ? scale : 1;
        }

        function setTikzBoxPending(containerNode, graphicScale) {
            containerNode.classList.remove('tikz-render-failed');
            containerNode.style.display = 'flex';
            containerNode.style.justifyContent = 'center';
            containerNode.style.alignItems = 'center';
            containerNode.style.minHeight = `${40 * graphicScale}px`;
            containerNode.style.background = 'rgba(0,0,0,0.02)';
            containerNode.style.borderRadius = `${4 * graphicScale}px`;
            containerNode.style.border = `${graphicScale}px dashed #cbd5e1`;
            containerNode.style.padding = '';
            containerNode.innerHTML = `<span class="animate-pulse text-blue-500 font-bold" style="font-size: ${12 * graphicScale}px;">[ 渲染图形中... ]</span>`;
        }

        function renderTikzBoxError(containerNode, errorMessage, graphicScale, onRetry) {
            const detail = String(errorMessage || '').trim();
            const shortReason = (detail && detail.length <= 42 && !detail.includes('\n')) ? detail : '';
            const labelText = shortReason
                ? `[ 图形渲染失败：${shortReason} ]`
                : '[ 图形渲染失败，请检查 LaTeX 语法或本地引擎日志 ]';

            containerNode.classList.add('tikz-render-failed');
            containerNode.style.display = 'flex';
            containerNode.style.justifyContent = 'center';
            containerNode.style.alignItems = 'center';
            containerNode.style.minHeight = `${40 * graphicScale}px`;
            containerNode.style.background = 'rgba(254, 242, 242, 0.92)';
            containerNode.style.borderRadius = `${6 * graphicScale}px`;
            containerNode.style.border = `${graphicScale}px dashed #fca5a5`;
            containerNode.style.padding = `${6 * graphicScale}px ${8 * graphicScale}px`;

            const wrap = document.createElement('div');
            wrap.className = 'tikz-error-wrap';
            wrap.style.gap = `${6 * graphicScale}px`;
            wrap.style.fontSize = `${12 * graphicScale}px`;

            const textSpan = document.createElement('span');
            textSpan.className = 'tikz-error-text text-red-600 font-bold';
            textSpan.textContent = labelText;
            if (detail) textSpan.title = detail;

            const retryBtn = document.createElement('button');
            retryBtn.type = 'button';
            retryBtn.className = 'tikz-retry-btn';
            retryBtn.title = '重新渲染该 TikZ 图形';
            retryBtn.setAttribute('aria-label', '刷新重新渲染 TikZ 图形');
            retryBtn.style.fontSize = `${11 * graphicScale}px`;
            retryBtn.style.padding = `${2 * graphicScale}px ${7 * graphicScale}px`;
            retryBtn.style.gap = `${3 * graphicScale}px`;
            retryBtn.style.borderRadius = `${4 * graphicScale}px`;
            retryBtn.innerHTML = '<i class="ph ph-arrows-clockwise" aria-hidden="true"></i><span>刷新</span>';

            const stopBubble = (ev) => {
                ev.stopPropagation();
                ev.preventDefault();
            };
            retryBtn.addEventListener('mousedown', stopBubble);
            retryBtn.addEventListener('pointerdown', (ev) => ev.stopPropagation());
            retryBtn.addEventListener('dblclick', stopBubble);
            retryBtn.addEventListener('click', (ev) => {
                ev.stopPropagation();
                ev.preventDefault();
                if (typeof onRetry === 'function') onRetry();
            });

            wrap.appendChild(textSpan);
            wrap.appendChild(retryBtn);
            containerNode.replaceChildren(wrap);
        }

        async function renderTikzToImg(tikzCode, containerNode, anno, pageNum, opts = null) {
            if (!containerNode) return;
            const options = opts || {};
            const graphicScale = getTikzBoxScale(containerNode, options);
            const loadToken = state.loadToken;
            const request = {};
            tikzNodeRequests.set(containerNode, request);
            const source = anno?.text ?? anno?.note;
            const isCurrent = () => state.loadToken === loadToken &&
                tikzNodeRequests.get(containerNode) === request &&
                (!anno || (state.annotations[pageNum]?.includes(anno) && (anno.text ?? anno.note) === source));

            const showFailure = (errMsg) => {
                if (!isCurrent()) return;
                renderTikzBoxError(containerNode, errMsg, graphicScale, () => {
                    if (!isCurrent()) return;
                    setTikzBoxPending(containerNode, graphicScale);
                    renderTikzToImg(tikzCode, containerNode, anno, pageNum, {
                        forceRefresh: true,
                        graphicScale: graphicScale
                    });
                });
            };

            if (options.forceRefresh) {
                setTikzBoxPending(containerNode, graphicScale);
            }

            try {
                const reqOpts = {
                    extractBody: false,
                    forceRefresh: Boolean(options.forceRefresh),
                    priority: options.forceRefresh ? 'urgent' : 'normal',
                    consumerEl: containerNode
                };
                const entry = requestTikzSvg(tikzCode, reqOpts);
                if (entry.status === 'error') throw new Error(entry.error || '编译失败');
                const imgSrc = entry.status === 'done' ? entry.dataUrl : await new Promise(function (resolve, reject) {
                    entry.settleHandlers.push(function (settled) {
                        if (settled.status === 'done') resolve(settled.dataUrl);
                        else reject(new Error(settled.error || '编译失败'));
                    });
                });
                if (!isCurrent()) return;

                if (anno) {
                    delete anno.tikzBase64;
                    delete anno.tikzSource;
                }

                const img = document.createElement('img');
                img.style.pointerEvents = 'none';
                img.onload = () => {
                    if (!isCurrent()) return;
                    entry.imgH = img.naturalHeight;
                    containerNode.classList.remove('tikz-render-failed');
                    containerNode.innerHTML = '';
                    img.style.height = (img.naturalHeight / 8) + 'em';
                    img.style.width = 'auto';
                    img.style.maxWidth = 'none';
                    img.style.display = 'block';
                    img.style.margin = '0 auto';

                    containerNode.style.display = 'block';
                    containerNode.style.minHeight = '0';
                    containerNode.style.border = 'none';
                    containerNode.style.background = 'transparent';
                    containerNode.style.padding = '';
                    containerNode.appendChild(img);

                    if (anno) {
                        const prevH = anno.imgH;
                        anno.imgH = img.naturalHeight;
                        if (prevH !== img.naturalHeight) {
                            if (window._tikzHeightSaveTimer) clearTimeout(window._tikzHeightSaveTimer);
                            window._tikzHeightSaveTimer = setTimeout(() => {
                                window._tikzHeightSaveTimer = null;
                                saveAnnotationsToStorage();
                            }, 300);
                        }
                    }
                    if (pageNum) {
                        window.SidecarHandwriting?.notifyAnnotationsChanged?.(pageNum);
                    }
                };
                img.onerror = () => {
                    invalidateTikzCacheEntry(entry.key, entry);
                    showFailure('图形解码失败，请点击刷新重试');
                };
                img.src = imgSrc;
            } catch (e) {
                if (!isCurrent()) return;
                console.error('Local TikZ Render Error:', e);
                showFailure((e && e.message) || '请检查 LaTeX 语法或本地引擎日志');
            }
        }
        async function resolvePdfDestinationPage(pdfDoc, dest) {
            const explicitDest = typeof dest === 'string' ? await pdfDoc.getDestination(dest) : dest;
            if (!Array.isArray(explicitDest) || !explicitDest.length) return null;
            const ref = explicitDest[0];
            const index = Number.isInteger(ref) ? ref : await pdfDoc.getPageIndex(ref);
            return Number.isInteger(index) && index >= 0 && index < pdfDoc.numPages ? index : null;
        }
        const tikzNodeRequests = new WeakMap();

        // 保留当前画面对应的源码；输入防抖尚未完成时，它可能与输入框内容不同。
        const textAnnotationSources = new WeakMap();
        // 每次重绘文本块自增：编辑框光标据此判断画面上的幻影节点是否已被重绘抹掉。
        let textAnnotationRenderVersion = 0;

        // 没有手动宽高时，由浏览器按实际排版持续贴合内容（也覆盖公式和异步图片）。
        function applyTextAnnotationSize(div, anno, w, h) {
            const autoSize = !anno.width && !anno.height;
            div.style.width = autoSize ? 'max-content' : (anno.width ? (anno.width * w) + 'px' : '');
            div.style.height = anno.height ? (anno.height * h) + 'px' : '';
            div.style.minWidth = autoSize ? 'min-content' : '';
            // 普通长文本在本页/草稿页的剩余宽度内换行；不可折行的公式、图形保留完整宽度。
            const rightEdge = Math.max(1, Math.floor(anno.x) + 1);
            div.style.maxWidth = autoSize ? Math.max(0, (rightEdge - anno.x) * w) + 'px' : '';
            div.style.overflowWrap = autoSize ? 'anywhere' : '';
        }

        function resetTextAnnotationSize(anno, div = null) {
            delete anno.width;
            delete anno.height;
            const data = div && textResizeDataMap.get(div);
            if (data) applyTextAnnotationSize(div, anno, data.w, data.h);
        }

        // 全局共享 KaTeX 公式 HTML LRU 缓存（供批注、旁侧预览、思维导图、AI 对话复用）
        const SHARED_KATEX_CACHE_LIMIT = 1600;
        const SHARED_KATEX_HTML_CACHE = new Map();
        const DEFAULT_KATEX_DELIMITERS = [
            { left: '$$', right: '$$', display: true },
            { left: '$', right: '$', display: false },
            { left: '\\(', right: '\\)', display: false },
            { left: '\\[', right: '\\]', display: true }
        ];
        const DEFAULT_KATEX_IGNORED_TAGS = new Set(['script', 'noscript', 'style', 'textarea', 'pre', 'code', 'option']);

        function renderCachedKatexHtml(tex, displayMode) {
            const src = String(tex == null ? '' : tex);
            const key = (displayMode ? 'D:' : 'I:') + src;
            const cached = SHARED_KATEX_HTML_CACHE.get(key);
            if (cached !== undefined) {
                SHARED_KATEX_HTML_CACHE.delete(key);
                SHARED_KATEX_HTML_CACHE.set(key, cached);
                return cached;
            }
            if (typeof window.katex === 'undefined' || typeof window.katex.renderToString !== 'function') {
                return '';
            }
            const html = window.katex.renderToString(src, {
                displayMode: Boolean(displayMode),
                throwOnError: false,
                strict: false
            });
            if (SHARED_KATEX_HTML_CACHE.size >= SHARED_KATEX_CACHE_LIMIT) {
                SHARED_KATEX_HTML_CACHE.delete(SHARED_KATEX_HTML_CACHE.keys().next().value);
            }
            SHARED_KATEX_HTML_CACHE.set(key, html);
            return html;
        }

        function findKatexClosingDelimiter(delimiter, text, startIndex) {
            let index = startIndex;
            let braceLevel = 0;
            const delimLength = delimiter.length;
            while (index < text.length) {
                const ch = text[index];
                if (braceLevel <= 0 && text.slice(index, index + delimLength) === delimiter) {
                    return index;
                }
                if (ch === '\\') {
                    index++;
                } else if (ch === '{') {
                    braceLevel++;
                } else if (ch === '}') {
                    braceLevel--;
                }
                index++;
            }
            return -1;
        }

        function splitTextByKatexDelimiters(text, delimiters) {
            const segments = [];
            const leftPattern = new RegExp('(' + delimiters.map(d => d.left.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&')).join('|') + ')');
            let remaining = text;
            let pos;
            while ((pos = remaining.search(leftPattern)) !== -1) {
                if (pos > 0) {
                    segments.push({ type: 'text', data: remaining.slice(0, pos) });
                    remaining = remaining.slice(pos);
                }
                const delimIdx = delimiters.findIndex(d => remaining.startsWith(d.left));
                if (delimIdx === -1) break;
                const delim = delimiters[delimIdx];
                const endIdx = findKatexClosingDelimiter(delim.right, remaining, delim.left.length);
                if (endIdx === -1) break;
                const rawData = remaining.slice(0, endIdx + delim.right.length);
                const mathData = /^\\begin\{/.test(rawData) ? rawData : remaining.slice(delim.left.length, endIdx);
                segments.push({ type: 'math', data: mathData, rawData, display: Boolean(delim.display) });
                remaining = remaining.slice(endIdx + delim.right.length);
            }
            if (remaining !== '') {
                segments.push({ type: 'text', data: remaining });
            }
            return segments;
        }

        function renderMathInElementCached(element, opts) {
            if (!element) return;
            const options = opts || {};
            if (typeof window.katex === 'undefined' || typeof window.katex.renderToString !== 'function'
                || options.throwOnError === true || typeof options.preProcess === 'function'
                || (options.macros && Object.keys(options.macros).length > 0)) {
                if (typeof window.renderMathInElement === 'function') {
                    window.renderMathInElement(element, options);
                }
                return;
            }
            const delimiters = options.delimiters || DEFAULT_KATEX_DELIMITERS;
            const ignoredTags = options.ignoredTags
                ? new Set(options.ignoredTags.map(t => String(t).toLowerCase()))
                : DEFAULT_KATEX_IGNORED_TAGS;
            const ignoredClasses = Array.isArray(options.ignoredClasses) ? options.ignoredClasses : [];

            const walkNode = (parent) => {
                for (let i = 0; i < parent.childNodes.length; i++) {
                    const child = parent.childNodes[i];
                    if (child.nodeType === Node.TEXT_NODE) {
                        let combined = child.textContent;
                        let sibling = child.nextSibling;
                        let extraCount = 0;
                        while (sibling && sibling.nodeType === Node.TEXT_NODE) {
                            combined += sibling.textContent;
                            sibling = sibling.nextSibling;
                            extraCount++;
                        }
                        if (!combined || (!combined.includes('$') && !combined.includes('\\'))) {
                            i += extraCount;
                            continue;
                        }
                        const segments = splitTextByKatexDelimiters(combined, delimiters);
                        if (segments.length === 1 && segments[0].type === 'text') {
                            i += extraCount;
                            continue;
                        }
                        const fragment = document.createDocumentFragment();
                        for (let s = 0; s < segments.length; s++) {
                            const seg = segments[s];
                            if (seg.type === 'text') {
                                fragment.appendChild(document.createTextNode(seg.data));
                            } else {
                                const html = renderCachedKatexHtml(seg.data, seg.display);
                                if (html) {
                                    const span = document.createElement('span');
                                    span.innerHTML = html;
                                    fragment.appendChild(span);
                                } else {
                                    fragment.appendChild(document.createTextNode(seg.rawData));
                                }
                            }
                        }
                        for (let k = 0; k < extraCount; k++) {
                            if (child.nextSibling) child.nextSibling.remove();
                        }
                        const addedCount = fragment.childNodes.length;
                        parent.replaceChild(fragment, child);
                        i += addedCount - 1;
                    } else if (child.nodeType === Node.ELEMENT_NODE) {
                        if (ignoredTags.has(child.nodeName.toLowerCase())) continue;
                        if (ignoredClasses.length > 0 && ignoredClasses.some(cls => child.classList.contains(cls))) continue;
                        walkNode(child);
                    }
                }
            };
            walkNode(element);
        }

        window.renderCachedKatexHtml = renderCachedKatexHtml;
        window.renderMathInElementCached = renderMathInElementCached;

        function renderLatex(element, anno = null, pageNum = null, opts = null) {
            if (element.classList.contains('text-annotation')) {
                textAnnotationSources.set(element, (anno?.text || '').replace(/\r\n?/g, '\n'));
                textAnnotationRenderVersion++;
            }
            if (!opts?.markdownApplied
                && !element.classList.contains('text-placeholder')
                && !element.classList.contains('is-empty')
                && window.AnnotationMarkdown) {
                const rawSource = element.textContent || '';
                if (window.AnnotationMarkdown.mayHaveMarkdownSyntax(rawSource)) {
                    const mdRes = window.AnnotationMarkdown.renderSourceToHtmlResult(rawSource, { includeSourceMap: true });
                    if (mdRes.hasMarkdown) {
                        element.innerHTML = mdRes.html;
                    }
                }
            }
            const graphicScale = textResizeDataMap.get(element)?.scale || 1;
            const currentHtml = element.innerHTML;
            const tikzBlocks = currentHtml.includes('\\begin{')
                ? scanTikzBlocks(currentHtml, false, { htmlMode: true })
                : [];
            if (tikzBlocks.length > 0) {
                let replacedHtml = '';
                let htmlCursor = 0;
                for (let bIdx = 0; bIdx < tikzBlocks.length; bIdx++) {
                    const block = tikzBlocks[bIdx];
                    replacedHtml += currentHtml.slice(htmlCursor, block.start);
                    const cleanTikz = block.code.replace(/<br\s*\/?>/gi, '\n')
                                           .replace(/&lt;/g, '<')
                                           .replace(/&gt;/g, '>')
                                           .replace(/&amp;/g, '&')
                                           .replace(/&quot;/g, '"')
                                           .replace(/&#0?39;/g, "'")
                                           .replace(/&nbsp;/g, ' ');
                    const cachedAnno = tikzBlocks.length === 1 ? anno : null;
                    const cacheKey = tikzCacheKey(buildStandaloneTex(cleanTikz, { extractBody: false }));
                    const cachedEntry = TIKZ_CACHE.get(cacheKey);
                    if (cachedEntry && cachedEntry.status === 'done') {
                        touchTikzCache(cacheKey, cachedEntry);
                    }
                    const cachedSrc = cachedEntry?.status === 'done' ? cachedEntry.dataUrl : '';
                    const cachedHeight = cachedEntry?.imgH;
                    if (cachedSrc) {
                        const h = cachedHeight ? (cachedHeight / 8) + 'em' : 'auto';
                        // 🌟 压平为一行，彻底消灭渲染图片时的换行空白！
                        replacedHtml += `<div class="ignored-by-katex" style="margin: ${8 * graphicScale}px 0;"><img src="${cachedSrc}" ${cachedHeight ? '' : 'data-tikz-auto-height'} style="height: ${h}; width: auto; max-width: none; display: block; margin: 0 auto; pointer-events: none;"></div>`;
                    } else {
                        const id = 'tikz-' + (++tikzBoxSeq);
                        setTimeout(() => {
                            const targetBox = element.querySelector('#' + id);
                            renderTikzToImg(cleanTikz, targetBox, cachedAnno, pageNum, { graphicScale });
                        }, 20);
                        // 🌟 占位提示符同样压平为一行
                        replacedHtml += `<div id="${id}" class="ignored-by-katex" data-graphic-scale="${graphicScale}" style="margin: ${8 * graphicScale}px 0; text-align: center; min-height: ${40 * graphicScale}px; display: flex; justify-content: center; align-items: center; background: rgba(0,0,0,0.02); border-radius: ${4 * graphicScale}px; border: ${graphicScale}px dashed #cbd5e1;"><span class="animate-pulse text-blue-500 font-bold" style="font-size: ${12 * graphicScale}px;">[ 渲染图形中... ]</span></div>`;
                    }
                    htmlCursor = block.end;
                }
                replacedHtml += currentHtml.slice(htmlCursor);
                element.innerHTML = replacedHtml;
                // 缓存可能先由对话或导图生成，尚无文本块的自然高度记录。
                for (const img of element.querySelectorAll('img[data-tikz-auto-height]')) {
                    const setHeight = () => { img.style.height = (img.naturalHeight / 8) + 'em'; };
                    img.removeAttribute('data-tikz-auto-height');
                    if (img.complete && img.naturalHeight) setHeight();
                    else img.addEventListener('load', setHeight, { once: true });
                }
            }

            if (window.renderMathInElementCached || window.renderMathInElement) {
                try {
                    (window.renderMathInElementCached || window.renderMathInElement)(element, { 
                        delimiters: DEFAULT_KATEX_DELIMITERS,
                        throwOnError: false, strict: false, ignoredClasses: ["ignored-by-katex"]
                    });
                } catch(e) { console.warn("KaTeX render error", e); }
            }
            window.TypoChecker?.decorateRendered?.(element, anno, pageNum);
        }

        // ==============================================================================
        // 📐 文本框右下角缩放手势（取代浏览器原生拖拉角，因此界面上不再有"两道杠"）
        // 唯一真源：anno.width / anno.height 存的是"页面相对比例"。
        // 手势期间的临时像素只用于跟手，松手时立刻换算成比例写回批注数据；
        // 渲染时又只用比例 × 页面尺寸还原。因此页面缩放（重排或临时 transform）
        // 只会改变文本框在屏幕上的显示比例，绝不会改写它本身的宽高。
        // ==============================================================================
        const TEXT_RESIZE_ZONE = 16;      // 右下角感应区，单位是屏幕像素，与缩放无关
        const TEXT_RESIZE_NW_ZONE = 8;    // 左上角感应区（8px 紧凑热区，避免遮挡框内点击编辑与居中拖拽）
        const TEXT_RESIZE_MIN_W = 24;     // 最小宽度（画布像素，正常缩放下等同屏幕像素）
        const TEXT_RESIZE_MIN_H = 18;     // 最小高度
        const TEXT_RESIZE_MIN_CONTENT = 8;   // 最小值之上再留给正文的余量
        let textResizeGesture = null;
        let suppressTextClickUntil = 0;   // 刚缩放完的那一次 click 不该被当成"点击编辑"

        function getTextResizeCorner(div, e) {
            const rect = div.getBoundingClientRect();
            if (e.clientX > rect.right - TEXT_RESIZE_ZONE && e.clientY > rect.bottom - TEXT_RESIZE_ZONE) return 'se';
            if (e.clientX < rect.left + TEXT_RESIZE_NW_ZONE && e.clientY < rect.top + TEXT_RESIZE_NW_ZONE) return 'nw';
            return null;
        }

        function isTextResizeCorner(div, e) {
            return getTextResizeCorner(div, e) !== null;
        }

        // 能拖到的最小尺寸：绝不能小于自身内边距之和。
        // 否则 width/height 会被浏览器按 padding 撑回去，"屏幕上的尺寸"与"存下来的比例"
        // 就对不上了（缩放重排后文本框会突然变个大小）。内边距随页面缩放，所以用计算值现算。
        function textResizeMinimum(div) {
            const cs = getComputedStyle(div);
            const padW = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
            const padH = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
            const data = textResizeDataMap.get(div);
            const zoom = data ? state.scale / data.scale : 1;
            return {
                width: Math.max(TEXT_RESIZE_MIN_W / zoom, padW + TEXT_RESIZE_MIN_CONTENT / zoom),
                height: Math.max(TEXT_RESIZE_MIN_H / zoom, padH + TEXT_RESIZE_MIN_CONTENT / zoom / 2)
            };
        }

        // 文本保留初次排版，并与批注层的临时缩放叠加；手势按总视觉比例换算。
        function textResizeScale(div) {
            const layer = div.closest('.annotation-layer');
            const transformScale = node => {
                const matched = node && /matrix\(([^)]+)\)/.exec(getComputedStyle(node).transform);
                return matched ? Number(matched[1].split(',')[0]) || 1 : 1;
            };
            const scale = transformScale(div) * transformScale(layer);
            const wrapper = div.closest('.page-wrapper');
            if (!wrapper) return scale;
            const layoutW = parseFloat(wrapper.style.width);
            const visualW = wrapper.getBoundingClientRect().width;
            if (!(layoutW > 0) || !(visualW > 0)) return scale;
            return scale * visualW / layoutW;
        }

        function beginTextResize(e, div, anno, pageNum, w, h, corner = 'se') {
            const scale = textResizeScale(div);
            const rect = div.getBoundingClientRect();
            const startW = rect.width / scale;
            const startH = rect.height / scale;
            const startXInW = anno.x * w;
            const startYInH = anno.y * h;
            const wrapper = div.closest('.page-wrapper');
            const view = wrapper?._annotationView;
            const currentLayerW = (view && view.width) || (wrapper && parseFloat(wrapper.style.width)) || w;
            const currentLayerH = (view && view.height) || (wrapper && parseFloat(wrapper.style.height)) || h;
            textResizeGesture = {
                anno: anno, div: div, pageNum: pageNum, w: w, h: h, scale: scale,
                corner: corner === 'nw' ? 'nw' : 'se',
                startX: e.clientX, startY: e.clientY,
                startW: startW, startH: startH, width: startW, height: startH,
                startXInW: startXInW, startYInH: startYInH,
                nextXInW: startXInW, nextYInH: startYInH,
                anchorRight: startXInW + startW, anchorBottom: startYInH + startH,
                posZoomX: currentLayerW / w, posZoomY: currentLayerH / h,
                minimum: textResizeMinimum(div),
                moved: false
            };
            state.resizingText = textResizeGesture;
            div.classList.remove('resize-hover');
            document.body.style.cursor = 'nwse-resize';
            document.addEventListener('mousemove', onTextResizeMove);
            document.addEventListener('mouseup', onTextResizeEnd);
        }

        function onTextResizeMove(e) {
            const g = textResizeGesture;
            if (!g) return;
            if (e.buttons !== 1) { finishTextResize(); return; }   // 松开事件丢失时兜底收尾
            const dx = (e.clientX - g.startX) / g.scale;
            const dy = (e.clientY - g.startY) / g.scale;
            if (!g.moved && Math.abs(dx) < 3 && Math.abs(dy) < 3) return;   // 抖动容差
            g.moved = true;
            e.preventDefault();
            // 下限既保证"看得见"（24/18 屏幕像素），也不会小于内边距，避免尺寸被浏览器撑回去
            if (g.corner === 'nw') {
                g.nextXInW = Math.max(0, Math.min(g.anchorRight - g.minimum.width, g.startXInW + dx));
                g.nextYInH = Math.max(0, Math.min(g.anchorBottom - g.minimum.height, g.startYInH + dy));
                g.width = Math.max(g.minimum.width, g.anchorRight - g.nextXInW);
                g.height = Math.max(g.minimum.height, g.anchorBottom - g.nextYInH);
                g.div.style.left = (g.nextXInW * g.posZoomX) + 'px';
                g.div.style.top = (g.nextYInH * g.posZoomY) + 'px';
            } else {
                g.width = Math.max(g.minimum.width, g.startW + dx);
                g.height = Math.max(g.minimum.height, g.startH + dy);
            }
            g.div.style.minWidth = '';
            g.div.style.maxWidth = '';
            g.div.style.overflowWrap = '';
            g.div.style.width = g.width + 'px';
            g.div.style.height = g.height + 'px';
        }

        function onTextResizeEnd() { finishTextResize(); }

        function finishTextResize() {
            const g = textResizeGesture;
            if (!g) return;
            textResizeGesture = null;
            state.resizingText = null;
            document.removeEventListener('mousemove', onTextResizeMove);
            document.removeEventListener('mouseup', onTextResizeEnd);
            document.body.style.cursor = '';
            if (!g.moved) return;   // 角落里的普通点击：尺寸没变，不写数据
            // 缩到下限时指针会留在框内，松手产生的那次 click 不能再去开编辑弹窗。
            suppressTextClickUntil = performance.now() + 200;
            // 手势期间批注可能已被撤销/重做替换成新对象，此时放弃写入，别污染新状态。
            if (!state.annotations[g.pageNum]?.includes(g.anno)) return;
            const { anno, pageNum, w, h, width, height, corner, nextXInW, nextYInH } = g;
            performAction(() => {
                if (corner === 'nw') {
                    anno.x = nextXInW / w;
                    anno.y = nextYInH / h;
                }
                anno.width = width / w;
                anno.height = height / h;
            }, [pageNum]);
        }

        function scaleAnnotationLayer(pageNum) {
            const wrapper = pageWrappers.get(Number(pageNum));
            const view = wrapper?._annotationView;
            if (!view) return;
            // 只在缩放手势进行中做"整体临时变换"。手势结束后 wrapper 尺寸还会被
            // drawPdfPage / layoutPdfWindow 改写，此时再挂上缩放矩阵就会留下一个
            // 和陈旧 view 配套的残留 transform：批注会按旧比例显示、点击热区错位，
            // 新画的图形也会因为落在被缩放的坐标系里而偏离鼠标。这种情况一律交给
            // renderAnnotations 按当前尺寸重建。
            if (!state.isZooming) {
                // 目标页尺寸/居中位置改变时，起点页上的箭头也需要重新定位。
                if (crossPageArrows.has(Number(pageNum))) renderAnnotations(pageNum);
                return;
            }
            view._pdZooming = true;
            const layer = wrapper.querySelector(`#annotation-layer-${pageNum}`);
            const sx = parseFloat(wrapper.style.width) / view.width;
            const sy = parseFloat(wrapper.style.height) / view.height;
            setPdfStyle(layer, 'transform', sx === 1 && sy === 1 ? '' : `scale(${sx}, ${sy})`);
            if (!crossPageArrows.has(Number(pageNum))) return;
            // 普通批注继续整体缩放；跨页箭头按当前页面布局换算回临时层坐标，
            // 使固定页间距在手势期间也保持 24px，而非等手势结束才跳回原位。
            for (const entry of view.entries.values()) {
                const anno = entry.anno;
                if (!isCrossPageArrow(anno, Number(pageNum))) continue;
                const signature = annotationRenderSignature(anno, Number(pageNum), view.width, view.height, state.scale);
                if (entry.signature === signature) continue;
                const fragment = document.createDocumentFragment();
                appendAnnotationNodes(anno, Number(pageNum), fragment, view.width, view.height, view.scale, state.scale);
                const nodes = [...fragment.childNodes];
                layer.insertBefore(fragment, entry.nodes.find(node => node.parentNode === layer) || null);
                for (const node of entry.nodes) node.remove();
                entry.nodes = nodes;
                entry.signature = annotationRenderSignature(anno, Number(pageNum), view.width, view.height, state.scale);
            }
        }

        function annotationRenderSignature(anno, pageNum, w, h, layoutScale) {
            // 异步图形的缓存元数据不改变文本内容，不能因此销毁已完成的 DOM。
            if (anno.type === 'text') {
                const { tikzBase64, tikzSource, imgH, ...content } = anno;
                return JSON.stringify(content);
            }
            return isArrowAnnotation(anno) ? JSON.stringify([anno, arrowGeometry(anno, pageNum, w, h, layoutScale)]) : JSON.stringify(anno);
        }

        // 页面的批注几何以「页面 wrapper 的 client rect」为唯一坐标轴：批注节点按当前
        // wrapper 尺寸绘制。批注层一旦还挂着上一次缩放的临时 transform，两者就不再是
        // 同一个坐标系——批注按旧比例显示、点击热区错位，落进来的新图形（拖拽预览、
        // 选择、图章）也会偏离鼠标。任何手势开始前都先用这里对齐一次。
        function ensureAnnotationLayer(pageNum) {
            const wrapper = pageWrappers.get(Number(pageNum));
            if (!wrapper) return null;
            const layer = wrapper.querySelector(`#annotation-layer-${pageNum}`);
            if (!layer) return null;
            const view = wrapper._annotationView;
            const w = parseFloat(wrapper.style.width), h = parseFloat(wrapper.style.height);
            if (view && view.entries.size && (view._pdZooming || view.width !== w || view.height !== h || view.scale !== state.scale)) {
                // 将批注层对齐当前尺寸，文本继续复用原排版；绘图坐标轴与 wrapper 一致。
                renderAnnotations(Number(pageNum), true);
            } else if (layer.style.transform) {
                // 空批注层（还没有任何节点）直接清掉残留矩阵即可，无需重建。
                setPdfStyle(layer, 'transform', '');
                if (view) view._pdZooming = false;
            }
            return layer;
        }

        function renderAnnotations(pageNum, force = false) {
            pageNum = Number(pageNum);
            const wrapper = pageWrappers.get(pageNum);
            if (!wrapper) return;
            const container = wrapper.querySelector(`#annotation-layer-${pageNum}`);
            const list = state.annotations[pageNum] || [];
            let view = wrapper._annotationView;
            if (state.isZooming && view && !force) { scaleAnnotationLayer(pageNum); return; }
            const w = parseFloat(wrapper.style.width), h = parseFloat(wrapper.style.height);
            if (!view) view = wrapper._annotationView = { entries: new Map() };
            if (view.width !== w || view.height !== h || view.scale !== state.scale || view._pdZooming) {
                // 缩放仅变换文本的现有排版；公式、已加载图片和进行中的图形都保留原节点。
                // 其它批注继续按当前页面尺寸绘制，保持绘图手势的坐标系不变。
                const retainedNodes = new Set();
                for (const [id, entry] of view.entries) {
                    const data = entry.anno.type === 'text' && textResizeDataMap.get(entry.nodes[0]);
                    if (data && Math.abs(data.w / data.scale - w / state.scale) < 0.01 &&
                        Math.abs(data.h / data.scale - h / state.scale) < 0.01) {
                        for (const node of entry.nodes) retainedNodes.add(node);
                    } else {
                        view.entries.delete(id);
                    }
                }
                for (const node of [...container.childNodes]) {
                    if (!retainedNodes.has(node)) {
                        node.remove();
                    }
                }
                Object.assign(view, { width: w, height: h, scale: state.scale, _pdZooming: false });
                container.style.setProperty('--annotation-page-width', w + 'px');
                container.style.setProperty('--annotation-page-height', h + 'px');
                container.style.transform = '';
            }
            const ids = new Set(list.map(anno => anno.id));
            const remove = entry => {
                for (const node of entry.nodes) {
                    node.remove();
                }
            };
            for (const [id, entry] of view.entries) if (!ids.has(id)) { remove(entry); view.entries.delete(id); }
            let cursor = container.firstChild;
            for (const anno of list) {
                let entry = view.entries.get(anno.id);
                const signature = annotationRenderSignature(anno, pageNum, w, h, state.scale);
                if (!entry || entry.anno !== anno || entry.signature !== signature || entry.nodes.some(node => node.parentNode !== container)) {
                    if (entry) { while (cursor && entry.nodes.includes(cursor)) cursor = cursor.nextSibling; remove(entry); }
                    const fragment = document.createDocumentFragment();
                    appendAnnotationNodes(anno, pageNum, fragment, w, h, state.scale);
                    const finalSignature = isArrowAnnotation(anno)
                        ? annotationRenderSignature(anno, pageNum, w, h, state.scale)
                        : signature;
                    entry = { anno, signature: finalSignature, nodes: [...fragment.childNodes] };
                    view.entries.set(anno.id, entry);
                }
                if (anno.type === 'text') {
                    const div = entry.nodes[0];
                    const data = textResizeDataMap.get(div);
                    const zoom = state.scale / data.scale;
                    setPdfStyle(div, 'left', (anno.x * w) + 'px');
                    setPdfStyle(div, 'top', (anno.y * h) + 'px');
                    setPdfStyle(div, 'transformOrigin', '0 0');
                    setPdfStyle(div, 'transform', zoom === 1 ? '' : `scale(${zoom})`);
                }
                for (const node of entry.nodes) {
                    if (node !== cursor) container.insertBefore(node, cursor);
                    cursor = node.nextSibling;
                }
            }
            if (list.length) annotationPages.add(pageNum); else annotationPages.delete(pageNum);
            const annoContentKey = `${state.loadToken}|${list.length}|` + list.map(a =>
                `${a.id}:${a.type}:${a.x ?? ''}:${a.y ?? ''}:${a.width ?? ''}:${a.height ?? ''}:${a.fontSizeScale ?? ''}:${a.size ?? ''}:${a.color ?? ''}:${a.imgH ?? ''}:${a.bubbleOffset?.x ?? ''},${a.bubbleOffset?.y ?? ''}:${a.start?.x ?? ''},${a.start?.y ?? ''},${a.end?.x ?? ''},${a.end?.y ?? ''}:${a.angle ?? ''}:${a.thickness ?? ''}:${a.depth ?? ''}:${a.text ?? ''}\x1f${a.note ?? ''}`
            ).join('\x1e');
            if (view.lastSidecarAnnoKey !== annoContentKey) {
                view.lastSidecarAnnoKey = annoContentKey;
                window.SidecarHandwriting?.notifyAnnotationsChanged?.(pageNum);
            }
        }

        function appendAnnotationNodes(anno, pageNum, container, w, h, currentScale, layoutScale = currentScale) {
                const color = anno.color || '#fde047';
                const arrow = isArrowAnnotation(anno) ? arrowGeometry(anno, pageNum, w, h, layoutScale) : null;

                const sidecarMin = typeof SIDECAR_X_MIN === 'number' ? SIDECAR_X_MIN : 0.98;
                let isSidecarOnly = false;
                // 1. 文本块与标记
                if (anno.type === 'text' || MARKER_CONFIG[anno.type]) {
                    if (anno.x >= sidecarMin) isSidecarOnly = true;
                } 
                // 2. 矢量线条 (箭头、直线、括号、推出符号)
                else if (anno.start && anno.end) {
                    if (Math.min(anno.start.x, anno.end.x) >= sidecarMin) isSidecarOnly = true;
                } 
                // 3. 数组型批注 (高亮、下划线、括号)
                else if (anno.rects && anno.rects.length > 0) {
                    let minX = Infinity;
                    if (Array.isArray(anno.rects)) anno.rects.forEach(r => { if (r.x < minX) minX = r.x; });
                    if (minX >= sidecarMin) isSidecarOnly = true;
                }
                
                if (anno.type === 'text') {
                    const div = document.createElement('div');
                    div.className = `text-annotation compact-prose ${isSidecarOnly ? 'sidecar-only-anno' : ''}`;
                    div.dataset.id = anno.id; 
                    div.style.left = (anno.x * w) + 'px';
                    div.style.top = (anno.y * h) + 'px';
                    div.style.color = color;
                    
                    const tScale = anno.fontSizeScale || 1;
                    div.style.fontSize = `${8 * currentScale * tScale}px`;
                    div.style.padding = `${4 * currentScale}px ${8 * currentScale}px`;
                    div.style.borderRadius = `${6 * currentScale}px`;

                    applyTextAnnotationSize(div, anno, w, h);

                    textResizeDataMap.set(div, { anno, w, h, scale: currentScale, isFirstResize: true });

                    const isPlaceholder = !anno.text || anno.text === '点击编辑文本';
                    if (isPlaceholder) {
                        div.textContent = '点击编辑文本';
                        div.style.color = '#9ca3af';
                        div.classList.add('text-placeholder');
                    } else {
                        div.textContent = anno.text;
                        div.style.color = color;
                        div.classList.remove('text-placeholder');
                    }

                    div.addEventListener('mousedown', (e) => {
                        if (e.target?.closest?.('.tikz-retry-btn')) return;
                        if (e.button === 2) {
                            e.preventDefault();
                            e.stopPropagation();
                            return;
                        }
                        if (e.button !== 0) return; 
                        // 左上角 / 右下角：进入缩放手势（浏览器原生拖拉角已隐藏，这里完全自管）
                        const resizeCorner = getTextResizeCorner(div, e);
                        if (resizeCorner) {
                            e.stopPropagation();
                            e.preventDefault();
                            beginTextResize(e, div, anno, pageNum, w, h, resizeCorner);
                            return; 
                        }
                        const rect = div.getBoundingClientRect();
                        e.stopPropagation();
                        state.draggingText = {
                            isDragging: false,      
                            isPressed: true,        
                            id: anno.id,
                            pageNum: pageNum,
                            startX: e.clientX,      
                            startY: e.clientY,
                            offsetX: e.clientX - rect.left,
                            offsetY: e.clientY - rect.top,
                        };
                        draggingElement = div; 
                    });

                    // 只在右下角给出缩放指针提示，不显示任何图形
                    div.addEventListener('mousemove', (e) => {
                        div.classList.toggle('resize-hover', !e.target?.closest?.('.tikz-retry-btn') && isTextResizeCorner(div, e));
                    });
                    div.addEventListener('mouseleave', () => div.classList.remove('resize-hover'));

                    div.addEventListener('contextmenu', (e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        moveNoteCursorFromPreview(div, anno.id, pageNum, e.clientX, e.clientY);
                    });

                    div.addEventListener('click', (e) => {
                        if (e.target?.closest?.('.tikz-retry-btn')) {
                            e.stopPropagation();
                            return;
                        }
                        // 缩放收尾或右下角区域：都不算"点击编辑"
                        if (performance.now() < suppressTextClickUntil || isTextResizeCorner(div, e)) {
                            e.stopPropagation();
                            return; 
                        }
                        e.stopPropagation();
                        els.modalTitle.textContent = "编辑文本块";
                        const rawText = (anno.text === '点击编辑文本') ? '' : (anno.text || '');
                        openNoteModal({ ...anno, note: rawText }, pageNum, e.clientX, e.clientY, true);
                    });

                    container.appendChild(div);
                    renderLatex(div, anno, pageNum);
                    return; 
                }

                const hasNote = anno.note && anno.note.trim().length > 0;
                if (hasNote && anno.type !== 'text') { 
                    let ax, ay;
                    
                    if (MARKER_CONFIG[anno.type]) {
                        const markerSize = anno.size || MARKER_CONFIG[anno.type].defaultSize || 8;
                        const actualPixelSize = markerSize * currentScale;
                        ax = anno.x + (actualPixelSize / w); 
                        ay = anno.y + ((actualPixelSize / 2) / h);
                    }
                    else if (anno.type === 'free-parenthesis') {
                        // 锚点 = 右括号的中心：局部坐标 (localX, lineOffset*th + th/2) 经旋转平移换算回页面坐标
                        const th = anno.thickness * h;
                        const lx = anno.localX * w;
                        if (!(th > 0) || !(lx > 0)) {
                            ax = arrow ? arrow.end.x / w : anno.end.x; ay = arrow ? arrow.end.y / h : anno.end.y; // 兜底：旧数据缺字段时退回终点
                        } else {
                            const yOff = (anno.lineOffset || 0) * th;
                            const sx = arrow ? arrow.start.x : anno.start.x * w, sy = arrow ? arrow.start.y : anno.start.y * h, ex = arrow ? arrow.end.x : anno.end.x * w, ey = arrow ? arrow.end.y : anno.end.y * h;
                            const ang = Math.atan2(ey - sy, ex - sx);
                            const cosA = Math.cos(ang), sinA = Math.sin(ang);
                            const absX = sx + lx * cosA - (yOff + th / 2) * sinA;
                            const absY = sy + lx * sinA + (yOff + th / 2) * cosA;
                            ax = absX / w;
                            ay = absY / h;
                        }
                    }
                    else if (anno.type === 'brace' && Number.isFinite(anno.depth)) {
                        const sx = arrow ? arrow.start.x : anno.start.x * w;
                        const sy = arrow ? arrow.start.y : anno.start.y * h;
                        const ex = arrow ? arrow.end.x : anno.end.x * w;
                        const ey = arrow ? arrow.end.y : anno.end.y * h;
                        const geom = getDirectionalBraceGeometry(sx, sy, ex, ey, anno.depth * w);
                        ax = geom.peak.x / w;
                        ay = geom.peak.y / h;
                    }
                    else if (['arrow', 'brace', 'line', 'rect', 'implies', 'equivalence', 'highlight-block'].includes(anno.type)) { 
                        ax = arrow ? arrow.end.x / w : anno.end.x;
                        ay = arrow ? arrow.end.y / h : anno.end.y;
                    }
                    else if (anno.type === 'parenthesis') { 
                        const lastRect = anno.rects[anno.rects.length - 1]; 
                        ax = lastRect.x + lastRect.w; 
                        ay = lastRect.y + (lastRect.h / 2); 
                    }
                    else { 
                        if (anno.rects && anno.rects.length > 0) { 
                            const r = anno.rects[anno.rects.length - 1]; 
                            ax = r.x + r.w; 
                            ay = r.y + (r.h / 2); 
                        } 
                    }

                    if (ax !== undefined) {
                        const bubbleOffset = anno.bubbleOffset || { x: 0, y: 0 };
                        
                        const cx = (ax + bubbleOffset.x) * w;
                        const cy = (ay + bubbleOffset.y) * h;
                        const absAx = ax * w;
                        const absAy = ay * h;

                        const indicator = document.createElement('div');
                        indicator.className = `absolute z-30 cursor-pointer pointer-events-auto group ${isSidecarOnly ? 'sidecar-only-anno' : ''}`;
                        indicator.style.width = "16px";
                        indicator.style.height = "16px";
                        indicator.style.left = `${cx}px`; 
                        indicator.style.top = `${cy}px`;
                        indicator.style.transform = `translate(-50%, -50%) scale(${currentScale * 0.7})`;
                        indicator.style.transformOrigin = "center center";

                        indicator.innerHTML = `
                            <svg class="absolute pointer-events-none transition-transform duration-100 group-hover:scale-110" style="top: -42px; left: -42px; width: 100px; height: 100px; overflow: visible; filter: drop-shadow(0 2px 4px rgba(0,0,0,0.15)); transform-origin: 50px 50px;" viewBox="-50 -50 100 100">
                                <path class="bubble-tail" fill="white" stroke="#e5e7eb" stroke-width="1" d=""></path>
                                <circle cx="0" cy="0" r="6" fill="white" stroke="#e5e7eb" stroke-width="1"></circle>
                                <circle cx="0" cy="0" r="5" fill="#3b82f6"></circle>
                                <line x1="-2" y1="-1.5" x2="2" y2="-1.5" stroke="white" stroke-width="1" stroke-linecap="round"></line>
                                <line x1="-2" y1="1.5" x2="0" y2="1.5" stroke="white" stroke-width="1" stroke-linecap="round"></line>
                            </svg>
                        `;
                        
                        const tailPath = indicator.querySelector('.bubble-tail');
                        updateBubbleTail(tailPath, cx, cy, absAx, absAy, currentScale);

                        indicator.addEventListener('mousedown', (e) => {
                            if (e.button !== 0) return;
                            e.stopPropagation(); e.preventDefault();
                            state.draggingBubble = {
                                isPressed: true, isDragging: false,
                                anno: anno, pageNum: pageNum,
                                startX: e.clientX, startY: e.clientY,
                                baseRx: anno.bubbleOffset?.x ?? 0,
                                baseRy: anno.bubbleOffset?.y ?? 0,
                                ax: ax, ay: ay,
                                el: indicator, tail: tailPath,
                                wrapperW: w, wrapperH: h
                            };
                        });

                        indicator.addEventListener('click', (e) => { 
                            if (state.draggingBubble && state.draggingBubble.isDragging) return;
                            e.stopPropagation(); 
                            els.modalTitle.textContent = "笔记"; 
                            openNoteModal(anno, parseInt(pageNum), e.clientX, e.clientY); 
                        });
                        
                        container.appendChild(indicator);
                    }
                }

                if (MARKER_CONFIG[anno.type]) {
                    const div = document.createElement('div');
                    div.className = `absolute cursor-pointer group pointer-events-auto select-none ${isSidecarOnly ? 'sidecar-only-anno' : ''}`;
                    const markerSize = anno.size || MARKER_CONFIG[anno.type].defaultSize || 8; 

                    div.style.left = (anno.x * w) + 'px';
                    div.style.top = (anno.y * h) + 'px';
                    div.style.width = `${markerSize * currentScale}px`;
                    div.style.height = `${markerSize * currentScale}px`;
                    div.style.color = anno.color || MARKER_CONFIG[anno.type].color; 
                    div.style.zIndex = '35';

                    div.innerHTML = getMarkerSvg(anno.type, "drop-shadow-sm group-hover:scale-110 transition-transform w-full h-full transform-origin-center");

                    div.addEventListener('mousedown', (e) => {
                        if (e.button !== 0) return; 
                        e.stopPropagation(); e.preventDefault(); 
                        const rect = div.getBoundingClientRect();
                        state.draggingText = {
                            isDragging: false, isPressed: true, id: anno.id, pageNum: pageNum,
                            startX: e.clientX, startY: e.clientY, offsetX: e.clientX - rect.left, offsetY: e.clientY - rect.top,
                        };
                        draggingElement = div; 
                    });

                    div.addEventListener('click', (e) => {
                        e.stopPropagation(); els.modalTitle.textContent = "标记"; openNoteModal(anno, pageNum, e.clientX, e.clientY); 
                    });

                    container.appendChild(div);
                    return; 
                }

                if (['arrow', 'parenthesis', 'brace', 'line', 'rect', 'implies', 'equivalence', 'highlight-block', 'free-parenthesis'].includes(anno.type)) {
                    const svgNS = "http://www.w3.org/2000/svg";
                    const svg = document.createElementNS(svgNS, "svg");
                    svg.setAttribute("class", `vector-svg ${isSidecarOnly ? 'sidecar-only-anno' : ''}`);
                    svg.style.zIndex = 20;

                    const strokeWidth = 1.2 * currentScale;

                    if (anno.type === 'arrow') {
                        const { x: x1, y: y1 } = arrow.start;
                        const { x: x2, y: y2 } = arrow.end;
                        const angle = Math.atan2(y2 - y1, x2 - x1); 
                        const headLen = 6 * currentScale; 
                        const arrowBaseOffset = headLen * Math.cos(Math.PI / 6);
                        const dist = Math.hypot(x2 - x1, y2 - y1);
                        let lineEndX = x2, lineEndY = y2;
                        
                        if (dist > arrowBaseOffset) {
                            lineEndX = x2 - arrowBaseOffset * Math.cos(angle);
                            lineEndY = y2 - arrowBaseOffset * Math.sin(angle);
                        }

                        const line = document.createElementNS(svgNS, "line");
                        line.setAttribute("x1", x1); line.setAttribute("y1", y1); 
                        line.setAttribute("x2", lineEndX); line.setAttribute("y2", lineEndY); 
                        line.setAttribute("stroke", color); 
                        line.setAttribute("stroke-width", strokeWidth);
                        line.setAttribute("class", "vector-path");
                        line.setAttribute("opacity", "0.7"); 
                        
                        const hx1 = x2 - headLen * Math.cos(angle - Math.PI / 6); 
                        const hy1 = y2 - headLen * Math.sin(angle - Math.PI / 6);
                        const hx2 = x2 - headLen * Math.cos(angle + Math.PI / 6); 
                        const hy2 = y2 - headLen * Math.sin(angle + Math.PI / 6);
                        
                        const head = document.createElementNS(svgNS, "polygon");
                        head.setAttribute("points", `${x2},${y2} ${hx1},${hy1} ${hx2},${hy2}`);
                        head.setAttribute("class", "arrow-head"); 
                        head.setAttribute("fill", color); 
                        head.setAttribute("opacity", "0.7"); 
                        
                        const openArrowNote = (e) => { e.stopPropagation(); els.modalTitle.textContent = "箭头"; openNoteModal(anno, pageNum, e.clientX, e.clientY); };
                        line.addEventListener('click', openArrowNote);
                        head.addEventListener('click', openArrowNote);
                        svg.appendChild(line); svg.appendChild(head);

                    }
                    else if (anno.type === 'highlight-block') {
                        const rect = document.createElementNS(svgNS, "rect");
                        const x1 = arrow ? arrow.start.x : anno.start.x * w;
                        const y1 = arrow ? arrow.start.y : anno.start.y * h;
                        const x2 = arrow ? arrow.end.x : anno.end.x * w;
                        const y2 = arrow ? arrow.end.y : anno.end.y * h;
                        
                        const dx = x2 - x1;
                        const dy = y2 - y1;
                        const length = Math.hypot(dx, dy);
                        // 弧度转角度
                        const angle = Math.atan2(dy, dx) * (180 / Math.PI);
                        const thickness = anno.thickness * w;

                        rect.setAttribute("x", "0"); 
                        rect.setAttribute("y", -thickness / 2); 
                        rect.setAttribute("width", length); 
                        rect.setAttribute("height", thickness); 
                        rect.setAttribute("rx", 4 * currentScale); 
                        
                        // 运用几何平移与旋转矩阵
                        rect.setAttribute("transform", `translate(${x1}, ${y1}) rotate(${angle})`);
                        
                        rect.setAttribute("fill", color); 
                        rect.setAttribute("stroke", "none"); 
                        rect.setAttribute("opacity", "0.45");
                        rect.style.mixBlendMode = "multiply"; 
                        
                        rect.setAttribute("class", `cursor-pointer group ${isSidecarOnly ? 'sidecar-only-anno' : ''}`);
                        rect.style.pointerEvents = "all"; 
                        
                        // 绑定点击弹窗事件
                        rect.addEventListener('click', (e) => { 
                            e.stopPropagation(); 
                            els.modalTitle.textContent = "自由高亮块"; 
                            openNoteModal(anno, pageNum, e.clientX, e.clientY); 
                        });
                        svg.appendChild(rect);
                    } else if (anno.type === 'free-parenthesis') {
                        const g = document.createElementNS(svgNS, "g");
                        const startX = arrow ? arrow.start.x : anno.start.x * w;
                        const startY = arrow ? arrow.start.y : anno.start.y * h;
                        const endX = arrow ? arrow.end.x : anno.end.x * w;
                        const endY = arrow ? arrow.end.y : anno.end.y * h;
                        
                        const angle = Math.atan2(endY - startY, endX - startX) * (180 / Math.PI);
                        const thickness = anno.thickness * h;
                        const localX = anno.localX * w;
                        const yOffset = anno.lineOffset * thickness;
                        const { tipOffset, ctrlOffset, minHitWidth } = getFreeParenthesisMetrics(currentScale);

                        g.setAttribute("transform", `translate(${startX}, ${startY}) rotate(${angle})`);
                        g.setAttribute("class", `cursor-pointer group ${isSidecarOnly ? 'sidecar-only-anno' : ''}`);
                        
                        const leftPath = document.createElementNS(svgNS, "path");
                        leftPath.setAttribute("d", `M ${tipOffset} 0 Q ${-ctrlOffset} ${thickness/2} ${tipOffset} ${thickness}`);
                        leftPath.setAttribute("fill", "none");
                        leftPath.setAttribute("stroke", color);
                        leftPath.setAttribute("stroke-width", strokeWidth);

                        const rightPath = document.createElementNS(svgNS, "path");
                        rightPath.setAttribute("d", `M ${localX - tipOffset} ${yOffset} Q ${localX + ctrlOffset} ${yOffset + thickness/2} ${localX - tipOffset} ${yOffset + thickness}`);
                        rightPath.setAttribute("fill", "none");
                        rightPath.setAttribute("stroke", color);
                        rightPath.setAttribute("stroke-width", strokeWidth);
                        
                        // 增加一个透明底板，方便用户点击中间的空白区域唤出弹窗
                        const hitBox = document.createElementNS(svgNS, "rect");
                        const minX = Math.min(0, localX);
                        const maxX = Math.max(0, localX);
                        const minY = Math.min(0, yOffset);
                        const maxY = Math.max(thickness, yOffset + thickness);
                        hitBox.setAttribute("x", minX);
                        hitBox.setAttribute("y", minY);
                        hitBox.setAttribute("width", Math.max(minHitWidth, maxX - minX));
                        hitBox.setAttribute("height", Math.max(thickness, maxY - minY));
                        hitBox.setAttribute("fill", "transparent");
                        hitBox.style.pointerEvents = "all";

                        g.appendChild(hitBox);
                        g.appendChild(leftPath);
                        g.appendChild(rightPath);

                        g.addEventListener('click', (e) => { 
                            e.stopPropagation(); 
                            els.modalTitle.textContent = "自由括号"; 
                            openNoteModal(anno, pageNum, e.clientX, e.clientY); 
                        });
                        svg.appendChild(g);
                    }
                    else if (anno.type === 'parenthesis') {
                        if (anno.rects.length === 0) return;
                        const firstRect = anno.rects[0]; const lastRect = anno.rects[anno.rects.length - 1];
                        const curve = 2 * currentScale; const padding = 4 * currentScale;
                        const lX = firstRect.x * w - padding; const lY = firstRect.y * h; const lH = firstRect.h * h;
                        const leftPath = document.createElementNS(svgNS, "path");
                        const dLeft = `M ${lX + curve} ${lY} Q ${lX - curve} ${lY + lH/2} ${lX + curve} ${lY + lH}`;
                        leftPath.setAttribute("d", dLeft); leftPath.setAttribute("stroke", color); leftPath.setAttribute("fill", "none"); 
                        leftPath.setAttribute("stroke-width", strokeWidth);
                        leftPath.setAttribute("class", "vector-path");
                        
                        const rX = (lastRect.x + lastRect.w) * w + padding; const rY = lastRect.y * h; const rH = lastRect.h * h;
                        const rightPath = document.createElementNS(svgNS, "path");
                        const dRight = `M ${rX - curve} ${rY} Q ${rX + curve} ${rY + rH/2} ${rX - curve} ${rY + rH}`;
                        rightPath.setAttribute("d", dRight); rightPath.setAttribute("stroke", color); rightPath.setAttribute("fill", "none"); 
                        rightPath.setAttribute("stroke-width", strokeWidth);
                        rightPath.setAttribute("class", "vector-path");

                        leftPath.addEventListener('click', (e) => { e.stopPropagation(); els.modalTitle.textContent = "括号"; openNoteModal(anno, pageNum, e.clientX, e.clientY); });
                        rightPath.addEventListener('click', (e) => { e.stopPropagation(); els.modalTitle.textContent = "括号"; openNoteModal(anno, pageNum, e.clientX, e.clientY); });
                        svg.appendChild(leftPath); svg.appendChild(rightPath);
                    } else if (anno.type === 'brace') {
                        const { x: x1, y: y1 } = arrow ? arrow.start : { x: anno.start.x * w, y: anno.start.y * h };
                        const { x: x2, y: y2 } = arrow ? arrow.end : { x: anno.end.x * w, y: anno.end.y * h };
                        const path = document.createElementNS(svgNS, "path");
                        path.setAttribute("d", Number.isFinite(anno.depth)
                            ? getDirectionalBracePath(x1, y1, x2, y2, anno.depth * w)
                            : getBracePath(x1, y1, x2, y2));
                        path.setAttribute("stroke", color); 
                        path.setAttribute("fill", "none"); 
                        path.setAttribute("stroke-width", strokeWidth);
                        path.setAttribute("class", "vector-path");
                        
                        path.addEventListener('click', (e) => { e.stopPropagation(); els.modalTitle.textContent = "大括号"; openNoteModal(anno, pageNum, e.clientX, e.clientY); });
                        svg.appendChild(path);
                    } else if (anno.type === 'line') {
                        const line = document.createElementNS(svgNS, "line");
                        line.setAttribute("x1", arrow ? arrow.start.x : anno.start.x * w); line.setAttribute("y1", arrow ? arrow.start.y : anno.start.y * h); 
                        line.setAttribute("x2", arrow ? arrow.end.x : anno.end.x * w); line.setAttribute("y2", arrow ? arrow.end.y : anno.end.y * h); 
                        line.setAttribute("stroke", color); 
                        line.setAttribute("stroke-width", strokeWidth);
                        line.setAttribute("class", "vector-path");
                        
                        line.addEventListener('click', (e) => { e.stopPropagation(); els.modalTitle.textContent = "直线"; openNoteModal(anno, pageNum, e.clientX, e.clientY); });
                        svg.appendChild(line);
                    } else if (anno.type === 'rect') {
                        const { x: x1, y: y1 } = arrow ? arrow.start : { x: anno.start.x * w, y: anno.start.y * h };
                        const { x: x2, y: y2 } = arrow ? arrow.end : { x: anno.end.x * w, y: anno.end.y * h };
                        const minX = Math.min(x1, x2), minY = Math.min(y1, y2);
                        const rw = Math.abs(x1 - x2), rh = Math.abs(y1 - y2);

                        const rect = document.createElementNS(svgNS, "rect");
                        rect.setAttribute("x", minX); rect.setAttribute("y", minY);
                        rect.setAttribute("width", rw); rect.setAttribute("height", rh);
                        rect.setAttribute("stroke", color);
                        rect.setAttribute("fill", "none");
                        rect.setAttribute("stroke-width", strokeWidth);
                        rect.setAttribute("class", "vector-path");
                        rect.setAttribute("rx", 4 * currentScale);

                        rect.addEventListener('click', (e) => { e.stopPropagation(); els.modalTitle.textContent = "矩形框"; openNoteModal(anno, pageNum, e.clientX, e.clientY); });
                        svg.appendChild(rect);
                    } else if (['implies', 'equivalence'].includes(anno.type)) {
                        const { x: x1, y: y1 } = arrow.start;
                        const { x: x2, y: y2 } = arrow.end;
                        
                        const path = document.createElementNS(svgNS, "path");
                        path.setAttribute("d", getImpliesPath(x1, y1, x2, y2, currentScale, anno.type === 'equivalence'));
                        path.setAttribute("stroke", color); 
                        path.setAttribute("fill", "none"); 
                        path.setAttribute("stroke-width", strokeWidth);
                        path.setAttribute("class", "vector-path");
                        
                        path.addEventListener('click', (e) => { e.stopPropagation(); els.modalTitle.textContent = anno.type === "equivalence" ? "等价箭头" : "推出箭头"; openNoteModal(anno, pageNum, e.clientX, e.clientY); });
                        svg.appendChild(path);
                    }
                    container.appendChild(svg);

                } else {
                    if (Array.isArray(anno.rects)) anno.rects.forEach(r => {
                        const el = document.createElement('div');
                        el.className = (anno.type === 'highlight' ? 'highlight-rect' : 'underline-rect') + (isSidecarOnly ? ' sidecar-only-anno' : '');
                        el.style.left = (r.x * w) + 'px'; el.style.top = (r.y * h) + 'px';
                        el.style.width = (r.w * w) + 'px'; el.style.height = (r.h * h) + 'px';
                        if (anno.type === 'highlight') el.style.backgroundColor = color;
                        else if (anno.type === 'underline') {
                            el.style.borderBottomColor = color;
                            el.style.borderBottomWidth = `${2 * currentScale}px`; 
                        }
                        el.addEventListener('click', (e) => { e.stopPropagation(); els.modalTitle.textContent = "批注"; openNoteModal(anno, pageNum, e.clientX, e.clientY); });
                        container.appendChild(el);
                    });
                }
        }

        const fullscreenDropdownWrapper = document.getElementById('fullscreen-dropdown-wrapper');
        const fullscreenWindowListEl = document.getElementById('fullscreen-window-list');
        let _fullscreenWindows = [];
        let _hasReaderPinnedWindows = false;
        let _fullscreenWindowListSignature = '';
        let _fullscreenPinMonitorTimer = null;
        let _fullscreenFocusRetryTimer = null;
        let _fullscreenSyncSeq = 0;
        let _fullscreenPollInFlight = false;
        const FULLSCREEN_PIN_POLL_MS = 600;

        function stopFullscreenPinMonitor() {
            if (_fullscreenPinMonitorTimer !== null) {
                clearInterval(_fullscreenPinMonitorTimer);
                _fullscreenPinMonitorTimer = null;
            }
            if (_fullscreenFocusRetryTimer !== null) {
                clearTimeout(_fullscreenFocusRetryTimer);
                _fullscreenFocusRetryTimer = null;
            }
        }

        function syncFullscreenPinMonitor() {
            if (_hasReaderPinnedWindows) {
                if (_fullscreenPinMonitorTimer === null) {
                    _fullscreenPinMonitorTimer = setInterval(() => {
                        if (!_hasReaderPinnedWindows) {
                            stopFullscreenPinMonitor();
                            return;
                        }
                        if (document.hidden) return;
                        refreshFullscreenWindows({ isPoll: true });
                    }, FULLSCREEN_PIN_POLL_MS);
                }
            } else {
                stopFullscreenPinMonitor();
            }
        }

        function renderFullscreenWindowList(windows) {
            _fullscreenWindows = Array.isArray(windows) ? windows : [];
            const anyPinned = _fullscreenWindows.some(w => !!(w && w.pinned));
            _hasReaderPinnedWindows = _fullscreenWindows.some(w => w && (w.pinned_here ?? w.pinned_by_reader));
            if (els.fullscreenBtn) {
                els.fullscreenBtn.classList.toggle('text-blue-600', anyPinned);
                els.fullscreenBtn.classList.toggle('text-gray-600', !anyPinned);
            }
            syncFullscreenPinMonitor();
            if (!fullscreenWindowListEl) return _fullscreenWindows;
            const nextSignature = JSON.stringify(_fullscreenWindows.map(w => w ? [w.hwnd, w.title || '', w.app || '', !!w.pinned] : null));
            if (nextSignature === _fullscreenWindowListSignature && fullscreenWindowListEl.childElementCount > 0) {
                return _fullscreenWindows;
            }
            _fullscreenWindowListSignature = nextSignature;
            fullscreenWindowListEl.innerHTML = '';
            if (_fullscreenWindows.length === 0) {
                const emptyEl = document.createElement('div');
                emptyEl.className = 'fullscreen-window-empty px-2.5 py-2 text-center text-[11px] text-gray-400 select-none';
                emptyEl.textContent = '暂无其他窗口';
                fullscreenWindowListEl.appendChild(emptyEl);
                return _fullscreenWindows;
            }
            _fullscreenWindows.forEach(win => {
                if (!win || win.hwnd == null) return;
                const pinned = !!win.pinned;
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'fullscreen-window-item group/win w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-left text-xs transition-colors '
                    + (pinned ? 'is-pinned bg-blue-50 text-blue-600 font-medium' : 'text-gray-600 hover:bg-gray-100 hover:text-gray-900');
                btn.dataset.hwnd = String(win.hwnd);
                btn.dataset.pinned = pinned ? 'true' : 'false';
                const label = String(win.title || win.app || '未命名窗口');
                btn.title = label + (pinned ? '（已置顶 · 点击取消置顶并退回后台）' : '（点击唤起并置顶）');

                const icon = document.createElement('i');
                icon.className = (pinned
                    ? 'ph-fill ph-push-pin text-blue-600'
                    : 'ph ph-app-window text-gray-400 group-hover/win:text-blue-500') + ' text-[14px] shrink-0 transition-colors';

                const span = document.createElement('span');
                span.className = 'fullscreen-window-title flex-1 min-w-0 truncate';
                span.textContent = label;

                btn.appendChild(icon);
                btn.appendChild(span);
                btn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    toggleFullscreenWindow(win.hwnd);
                });
                fullscreenWindowListEl.appendChild(btn);
            });
            return _fullscreenWindows;
        }

        async function refreshFullscreenWindows(options = {}) {
            const isPoll = !!(options && options.isPoll);
            if (isPoll && _fullscreenPollInFlight) return _fullscreenWindows;
            const seq = ++_fullscreenSyncSeq;
            if (isPoll) _fullscreenPollInFlight = true;
            try {
                const resp = await fetch('/api/windows', { cache: 'no-store',
                    headers: { 'X-Reader-Window': window.readerWindowId || '' } });
                if (!resp.ok) return _fullscreenWindows;
                const data = await resp.json();
                if (seq !== _fullscreenSyncSeq) return _fullscreenWindows;
                if (data && Array.isArray(data.windows)) {
                    return renderFullscreenWindowList(data.windows);
                }
            } catch (_) {
            } finally {
                if (isPoll) _fullscreenPollInFlight = false;
            }
            return _fullscreenWindows;
        }

        async function toggleFullscreenWindow(hwnd, action = 'toggle') {
            const seq = ++_fullscreenSyncSeq;
            try {
                const resp = await fetch('/api/windows', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ action, hwnd, owner: window.readerWindowId })
                });
                const data = await resp.json().catch(() => null);
                if (seq !== _fullscreenSyncSeq) return data;
                if (data && Array.isArray(data.windows)) {
                    renderFullscreenWindowList(data.windows);
                } else {
                    await refreshFullscreenWindows();
                }
                return data;
            } catch (_) {
                return null;
            }
        }

        async function unpinAllFullscreenWindows() {
            const shouldNotify = _hasReaderPinnedWindows;
            const seq = ++_fullscreenSyncSeq;
            _hasReaderPinnedWindows = false;
            stopFullscreenPinMonitor();
            if (els.fullscreenBtn) {
                els.fullscreenBtn.classList.remove('text-blue-600');
                els.fullscreenBtn.classList.add('text-gray-600');
            }
            if (!shouldNotify) return null;
            try {
                const resp = await fetch('/api/windows', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ action: 'unpin_all', owner: window.readerWindowId }),
                    keepalive: true
                });
                const data = await resp.json().catch(() => null);
                if (seq === _fullscreenSyncSeq && data && Array.isArray(data.windows)) {
                    renderFullscreenWindowList(data.windows);
                }
                return data;
            } catch (_) {
                return null;
            }
        }

        function triggerPinnedWindowRecheck() {
            if (!_hasReaderPinnedWindows || document.hidden) return;
            refreshFullscreenWindows();
            if (_fullscreenFocusRetryTimer !== null) clearTimeout(_fullscreenFocusRetryTimer);
            _fullscreenFocusRetryTimer = setTimeout(() => {
                _fullscreenFocusRetryTimer = null;
                if (_hasReaderPinnedWindows && !document.hidden) {
                    refreshFullscreenWindows({ isPoll: true });
                }
            }, 250);
        }

        window.FullscreenWindowSwitcher = {
            refresh: refreshFullscreenWindows,
            toggle: toggleFullscreenWindow,
            unpinAll: unpinAllFullscreenWindows,
            renderList: renderFullscreenWindowList
        };

        fullscreenDropdownWrapper?.addEventListener('mouseenter', () => {
            fullscreenDropdownWrapper.classList.remove('dropdown-dismissed');
            refreshFullscreenWindows();
        });
        fullscreenDropdownWrapper?.addEventListener('mouseleave', () => {
            fullscreenDropdownWrapper.classList.remove('dropdown-dismissed');
        });
        window.addEventListener('focus', triggerPinnedWindowRecheck);
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden) triggerPinnedWindowRecheck();
        });

        els.fullscreenBtn.addEventListener('click', () => {
            fullscreenDropdownWrapper?.classList.add('dropdown-dismissed');
            if (!document.fullscreenElement) document.documentElement.requestFullscreen().catch(err => console.error(err));
            else if (document.exitFullscreen) document.exitFullscreen();
        });

        document.addEventListener('fullscreenchange', () => {
            if (!document.fullscreenElement) {
                unpinAllFullscreenWindows();
            }
        });

        window.addEventListener('pagehide', () => {
            stopFullscreenPinMonitor();
            if (_hasReaderPinnedWindows) {
                try {
                    navigator.sendBeacon?.('/api/windows', new Blob([JSON.stringify({ action: 'unpin_all', owner: window.readerWindowId })], { type: 'application/json' }));
                } catch (_) {}
            }
        });
        const backquoteFullscreenToggle = document.getElementById('backquote-fullscreen-toggle');
        backquoteFullscreenToggle?.addEventListener('click', (e) => {
            const enterOnly = backquoteFullscreenToggle.getAttribute('aria-pressed') !== 'true';
            backquoteFullscreenToggle.setAttribute('aria-pressed', String(enterOnly));
            backquoteFullscreenToggle.title = enterOnly
                ? '· 键：仅进入全屏；点击松开后在全屏下按 · 键可退出全屏'
                : '· 键：进入/退出全屏；点击按下后仅进入全屏';
            if (e.detail > 0) backquoteFullscreenToggle.blur();
        });

        // Esc 下方的反引号/波浪号物理键（数字 1 左侧 · 键）：默认松开时进入/退出全屏；按下切换钮后仅进入全屏。
        window.addEventListener('keydown', e => {
            if (e.code !== 'Backquote' || e.repeat || e.defaultPrevented ||
                e.ctrlKey || e.metaKey || e.altKey) return;
            if (window.isReaderModalOrOverlayBlockingKeys?.()) return;
            if (window.isReaderTypingEvent?.(e)) return;
            const enterOnly = backquoteFullscreenToggle?.getAttribute('aria-pressed') === 'true';
            if (document.fullscreenElement) {
                if (enterOnly) return;
                e.preventDefault();
                if (document.exitFullscreen) Promise.resolve(document.exitFullscreen()).catch(err => console.error(err));
                return;
            }
            e.preventDefault();
            document.documentElement.requestFullscreen().catch(err => console.error(err));
        });

