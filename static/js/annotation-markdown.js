/**
 * annotation-markdown.js - 批注 / 文本块 / 旁侧预览 / 思维导图轻量 Markdown 引擎
 *
 * 仅支持以下语法（刻意不引入引用、代码块、表格、链接、删除线、下划线强调等，
 * 避免与数学下标/普通手写笔记冲突）：
 *   1. 加粗：**...**
 *   2. 斜体：*...*（以及组合 ***...*** 与相互嵌套）
 *   3. 无序分点：行首可选缩进 + "- " 或 "* "
 *   4. 多级标题：行首 "#" ~ "######" + 空格
 *   5. 兼容 AI 输出的 ```tikz ... ``` 围栏包裹 TikZ 环境（由 TikzRender.scanTikzBlocks 统一识别保护）
 *
 * 特性：
 *   - 先保护 TikZ 环境与 KaTeX 数学公式（$$/$/\(/\[），公式/图形内绝不做 Markdown 解析
 *   - 可选注入幻影光标（兼容公式红框 + 普通文本红线，确保编辑态任意偏移均有唯一光标）
 *   - 附带 data-md-* 源码偏移映射，供 katex-cursor-mapper 与 typo-check 精确反向对齐
 *   - 提供 Ctrl+B（加粗）/ Ctrl+I（斜体）共享快捷键处理器（支持选中/未选中/切换/多行与分点/标题行）
 */
(() => {
    'use strict';

    const EMBEDDED_CSS = [
        '.md-bold{font-weight:700;}',
        '.md-italic{font-style:italic;}',
        '.md-line{display:block;margin:0;padding:0;}',
        '.md-trailing-empty{display:block;min-height:0;line-height:0;margin:0;padding:0;}',
        '.md-trailing-empty.md-has-cursor{line-height:inherit;}',
        '.md-heading{display:block;font-weight:700;line-height:1.38;margin:0.28em 0 0.12em;padding:0;}',
        '.md-heading:first-child{margin-top:0;}',
        '.md-heading:last-child{margin-bottom:0;}',
        '.md-h1{font-size:1.45em;line-height:1.32;}',
        '.md-h2{font-size:1.28em;line-height:1.35;}',
        '.md-h3{font-size:1.15em;line-height:1.38;}',
        '.md-h4{font-size:1.06em;line-height:1.42;}',
        '.md-h5{font-size:1.0em;line-height:1.45;}',
        '.md-h6{font-size:0.94em;line-height:1.45;opacity:0.85;}',
        '.md-bullet-item{display:block;position:relative;margin:0;padding-left:1.2em;}',
        '.md-bullet-item[data-md-indent="1"]{padding-left:2.35em;}',
        '.md-bullet-item[data-md-indent="2"]{padding-left:3.5em;}',
        '.md-bullet-item[data-md-indent="3"]{padding-left:4.65em;}',
        '.md-bullet-marker{position:absolute;left:0;top:0;width:1.2em;text-align:center;user-select:none;pointer-events:none;}',
        '.md-bullet-item[data-md-indent="1"]>.md-bullet-marker{left:1.15em;}',
        '.md-bullet-item[data-md-indent="2"]>.md-bullet-marker{left:2.3em;}',
        '.md-bullet-item[data-md-indent="3"]>.md-bullet-marker{left:3.45em;}',
        '.md-bullet-marker::before{content:"\\2022";font-weight:700;opacity:0.82;}',
        '.md-bullet-item[data-md-indent="1"]>.md-bullet-marker::before{content:"\\25E6";font-weight:600;}',
        '.md-bullet-item[data-md-indent="2"]>.md-bullet-marker::before{content:"\\25AA";font-size:0.78em;}',
        '.md-bullet-item[data-md-indent="3"]>.md-bullet-marker::before{content:"\\25AA";font-size:0.78em;opacity:0.65;}',
        '.md-bullet-content{display:block;min-width:0;}'
    ].join('');

    function escapeHtml(str) {
        return String(str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
    }

    function normalizeSource(text) {
        return String(text == null ? '' : text).replace(/\r\n?/g, '\n');
    }

    function isWhitespaceChar(ch) {
        return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v' || ch === '\u00a0';
    }

    function countPrecedingBackslashes(str, index) {
        let count = 0;
        let i = index - 1;
        while (i >= 0 && str[i] === '\\') {
            count++;
            i--;
        }
        return count;
    }

    function scanTikzProtectedBlocks(src) {
        if (!src || src.indexOf('\\begin{') === -1) return [];
        if (window.TikzRender && typeof window.TikzRender.scanTikzBlocks === 'function') {
            return window.TikzRender.scanTikzBlocks(src, false).map(b => ({
                type: 'tikz',
                start: b.start,
                end: b.end,
                code: b.code,
                env: b.env
            }));
        }
        const envs = (typeof LATEX_CONFIG !== 'undefined' && Array.isArray(LATEX_CONFIG.environments) && LATEX_CONFIG.environments.length)
            ? LATEX_CONFIG.environments.join('|')
            : 'tikzpicture';
        const re = new RegExp('\\\\begin\\{(' + envs + ')\\}[\\s\\S]*?\\\\end\\{\\1\\}', 'g');
        const blocks = [];
        let m;
        while ((m = re.exec(src)) !== null) {
            blocks.push({
                type: 'tikz',
                start: m.index,
                end: re.lastIndex,
                code: m[0],
                env: m[1]
            });
        }
        return blocks;
    }

    function findClosingMathDelimiter(delimiter, src, startIndex, limit, allowNewline) {
        let i = startIndex;
        let braceLevel = 0;
        let fallbackIdx = -1;
        const dLen = delimiter.length;
        while (i < limit) {
            const ch = src[i];
            if (!allowNewline && ch === '\n') break;
            if (i + dLen <= limit && src.slice(i, i + dLen) === delimiter) {
                if (braceLevel <= 0) return i;
                if (fallbackIdx === -1) fallbackIdx = i;
            }
            if (ch === '\\') {
                i += 2;
                continue;
            }
            if (ch === '{') braceLevel++;
            else if (ch === '}' && braceLevel > 0) braceLevel--;
            i++;
        }
        return fallbackIdx;
    }

    // 扫描源文本中所有需要保护的 TikZ 与数学公式区间（按 start 升序、互不重叠）。
    function scanProtectedSpans(src) {
        const tikzBlocks = scanTikzProtectedBlocks(src);
        const hasMathHint = src.indexOf('$') !== -1 || src.indexOf('\\(') !== -1 || src.indexOf('\\[') !== -1;
        if (!hasMathHint) return tikzBlocks;

        const spans = [];
        let tikzIdx = 0;
        let i = 0;
        const len = src.length;

        while (i < len) {
            if (tikzIdx < tikzBlocks.length && i >= tikzBlocks[tikzIdx].start) {
                const tb = tikzBlocks[tikzIdx++];
                spans.push(tb);
                i = tb.end;
                continue;
            }
            const limit = tikzIdx < tikzBlocks.length ? tikzBlocks[tikzIdx].start : len;
            const ch = src[i];

            if (ch === '$') {
                if ((countPrecedingBackslashes(src, i) & 1) === 1) {
                    i++;
                    continue;
                }
                if (i + 1 < limit && src[i + 1] === '$') {
                    const endIdx = findClosingMathDelimiter('$$', src, i + 2, limit, true);
                    if (endIdx !== -1) {
                        spans.push({ type: 'math', start: i, end: endIdx + 2, display: true });
                        i = endIdx + 2;
                        continue;
                    }
                    // 仅有空行内公式 "$$"（如速录 mk 刚展开）时，按行内数学区间保护
                    spans.push({ type: 'math', start: i, end: i + 2, display: false });
                    i += 2;
                    continue;
                }
                const endIdx = findClosingMathDelimiter('$', src, i + 1, limit, false);
                if (endIdx !== -1) {
                    spans.push({ type: 'math', start: i, end: endIdx + 1, display: false });
                    i = endIdx + 1;
                    continue;
                }
                i++;
                continue;
            }

            if (ch === '\\' && i + 1 < limit) {
                const next = src[i + 1];
                if (next === '(' && (countPrecedingBackslashes(src, i) & 1) === 0) {
                    const endIdx = findClosingMathDelimiter('\\)', src, i + 2, limit, true);
                    if (endIdx !== -1) {
                        spans.push({ type: 'math', start: i, end: endIdx + 2, display: false });
                        i = endIdx + 2;
                        continue;
                    }
                } else if (next === '[' && (countPrecedingBackslashes(src, i) & 1) === 0) {
                    const endIdx = findClosingMathDelimiter('\\]', src, i + 2, limit, true);
                    if (endIdx !== -1) {
                        spans.push({ type: 'math', start: i, end: endIdx + 2, display: true });
                        i = endIdx + 2;
                        continue;
                    }
                }
            }
            i++;
        }

        while (tikzIdx < tikzBlocks.length) {
            spans.push(tikzBlocks[tikzIdx++]);
        }
        return spans;
    }

    // 快速判断是否存在潜在的加粗/斜体/"- "/"* "分点/"# "标题字符（避免纯文本走解析器）
    function mayHaveMarkdownSyntax(text) {
        if (!text) return false;
        const src = String(text);
        if (src.indexOf('*') !== -1) return true;
        if (src.indexOf('- ') !== -1) return true;
        if (src.indexOf('#') !== -1) return true;
        return false;
    }

    // 将源文本切分为逻辑行：多行 TikZ / 多行公式块不被拆断，行号仅在受保护块外的 \n 切分。
    function splitLogicalLines(src, spans) {
        const lines = [];
        const len = src.length;
        let lineStart = 0;
        let spanIdx = 0;
        let lineSpans = [];
        let i = 0;

        while (i < len) {
            while (spanIdx < spans.length && spans[spanIdx].end <= i) spanIdx++;
            if (spanIdx < spans.length && i === spans[spanIdx].start) {
                const sp = spans[spanIdx++];
                lineSpans.push(sp);
                i = sp.end;
                continue;
            }
            if (src[i] === '\n') {
                lines.push({ start: lineStart, end: i, spans: lineSpans, hasNewline: true });
                lineStart = i + 1;
                lineSpans = [];
            }
            i++;
        }
        lines.push({ start: lineStart, end: len, spans: lineSpans, hasNewline: false });
        return lines;
    }

    // 检测单行是否以可选缩进 + "- " 或 "* " 开头（且该前缀未落在受保护块内）
    function matchBulletPrefix(src, line) {
        const start = line.start;
        const end = line.end;
        const firstProtected = line.spans.length > 0 ? line.spans[0].start : end;
        const limit = Math.min(end, firstProtected);
        let i = start;
        let indentCols = 0;
        while (i < limit) {
            const ch = src[i];
            if (ch === ' ') {
                indentCols += 1;
                i++;
            } else if (ch === '\t') {
                indentCols += 2;
                i++;
            } else {
                break;
            }
        }
        if (i + 1 < limit && (src[i] === '-' || src[i] === '*') && src[i + 1] === ' ') {
            return {
                indent: Math.min(3, Math.floor(indentCols / 2)),
                markerStart: i,
                contentStart: i + 2
            };
        }
        return null;
    }

    // 检测单行是否以 1~6 个 "#" + 空格开头（多级标题，且未落在受保护块内）
    function matchHeadingPrefix(src, line) {
        const start = line.start;
        const end = line.end;
        const firstProtected = line.spans.length > 0 ? line.spans[0].start : end;
        const limit = Math.min(end, firstProtected);
        let i = start;
        while (i < limit && i - start < 3 && src[i] === ' ') i++;
        const hashStart = i;
        while (i < limit && src[i] === '#') i++;
        const level = i - hashStart;
        if (level >= 1 && level <= 6 && i < limit && src[i] === ' ') {
            return {
                level,
                markerStart: hashStart,
                contentStart: i + 1
            };
        }
        return null;
    }

    // 在单行内容区间 [segStart, segEnd) 内解析 **加粗** / *斜体* / ***粗斜体***，
    // 返回按嵌套结构组织好的节点数组：{ type: 'text'|'math'|'tikz'|'strong'|'em', start, end, ... }
    function parseInlineRange(src, segStart, segEnd, lineSpans) {
        const spans = [];
        for (let k = 0; k < lineSpans.length; k++) {
            const sp = lineSpans[k];
            if (sp.start >= segStart && sp.end <= segEnd) spans.push(sp);
        }

        // 先构造扁平原子序列（text / math / tikz），并在 text 中提取所有未转义的 * 连续段
        const delims = [];
        let spIdx = 0;
        let pos = segStart;

        const charAtIsNonSpace = (idx) => {
            if (idx < segStart || idx >= segEnd) return false;
            // 若紧邻受保护块（如 **$x^2$**），受保护块视为非空白内容
            for (let s = 0; s < spans.length; s++) {
                if (idx >= spans[s].start && idx < spans[s].end) return true;
            }
            return !isWhitespaceChar(src[idx]);
        };

        while (pos < segEnd) {
            if (spIdx < spans.length && pos === spans[spIdx].start) {
                pos = spans[spIdx].end;
                spIdx++;
                continue;
            }
            const nextLimit = spIdx < spans.length ? spans[spIdx].start : segEnd;
            if (src[pos] === '*') {
                if ((countPrecedingBackslashes(src, pos) & 1) === 1) {
                    pos++;
                    continue;
                }
                const runStart = pos;
                while (pos < nextLimit && src[pos] === '*') pos++;
                const count = pos - runStart;
                const canOpen = charAtIsNonSpace(pos);
                const canClose = charAtIsNonSpace(runStart - 1);
                if (canOpen || canClose) {
                    delims.push({
                        start: runStart,
                        end: pos,
                        count,
                        origCount: count,
                        canOpen,
                        canClose
                    });
                }
                continue;
            }
            pos++;
        }

        // Mini CommonMark 分隔符栈配对（严格保证嵌套合法、线性时间无回溯）
        const pairs = []; // { kind: 'strong'|'em', openStart, openEnd, closeStart, closeEnd }
        const active = new Array(delims.length).fill(true);

        for (let ci = 0; ci < delims.length; ci++) {
            const closer = delims[ci];
            if (!active[ci] || !closer.canClose || closer.count <= 0) continue;

            while (closer.count > 0) {
                let matchedOi = -1;
                for (let oi = ci - 1; oi >= 0; oi--) {
                    const opener = delims[oi];
                    if (!active[oi] || !opener.canOpen || opener.count <= 0) continue;
                    // CommonMark Rule of 3：避免 **a** 与 *** 跨组错配
                    if ((opener.canOpen && opener.canClose) || (closer.canOpen && closer.canClose)) {
                        if ((opener.origCount + closer.origCount) % 3 === 0
                            && !(opener.origCount % 3 === 0 && closer.origCount % 3 === 0)) {
                            continue;
                        }
                    }
                    // 内容区间必须非空（不能匹配 ****）
                    if (opener.end < closer.start) {
                        matchedOi = oi;
                        break;
                    }
                }
                if (matchedOi === -1) break;

                const opener = delims[matchedOi];
                const useTwo = opener.count >= 2 && closer.count >= 2;
                const take = useTwo ? 2 : 1;

                // 从内向外消耗：opener 取右侧 take 个 *，closer 取左侧 take 个 *
                const openEnd = opener.end;
                const openStart = opener.end - take;
                const closeStart = closer.start;
                const closeEnd = closer.start + take;

                opener.end -= take;
                opener.count -= take;
                closer.start += take;
                closer.count -= take;

                // 清掉夹在已闭合配对内部但未闭合的孤立分隔符，保证 HTML 严格嵌套
                for (let mid = matchedOi + 1; mid < ci; mid++) {
                    active[mid] = false;
                }

                pairs.push({
                    kind: useTwo ? 'strong' : 'em',
                    openStart,
                    openEnd,
                    closeStart,
                    closeEnd
                });
            }
        }

        if (pairs.length === 0) {
            return { nodes: buildLeafNodes(src, segStart, segEnd, spans), hasInlineMd: false };
        }

        // 将所有配对按 outerStart 升序、范围更宽者优先排序，构建严格嵌套 AST
        pairs.sort((a, b) => (a.openStart - b.openStart) || (b.closeEnd - a.closeEnd));

        function buildTree(rangeStart, rangeEnd, pairList) {
            const out = [];
            let cursor = rangeStart;
            let idx = 0;

            while (idx < pairList.length) {
                const p = pairList[idx];
                if (p.openStart > cursor) {
                    out.push(...buildLeafNodes(src, cursor, p.openStart, spans));
                }
                // 收集完全落在 [p.openEnd, p.closeStart] 内部的子配对
                const innerPairs = [];
                idx++;
                while (idx < pairList.length && pairList[idx].closeEnd <= p.closeStart) {
                    innerPairs.push(pairList[idx]);
                    idx++;
                }
                out.push({
                    type: p.kind,
                    start: p.openStart,
                    end: p.closeEnd,
                    innerStart: p.openEnd,
                    innerEnd: p.closeStart,
                    children: buildTree(p.openEnd, p.closeStart, innerPairs)
                });
                cursor = p.closeEnd;
            }

            if (cursor < rangeEnd) {
                out.push(...buildLeafNodes(src, cursor, rangeEnd, spans));
            }
            return out;
        }

        return { nodes: buildTree(segStart, segEnd, pairs), hasInlineMd: true };
    }

    function buildLeafNodes(src, start, end, spans) {
        if (start >= end) return [];
        const nodes = [];
        let cursor = start;
        for (let i = 0; i < spans.length; i++) {
            const sp = spans[i];
            if (sp.end <= start) continue;
            if (sp.start >= end) break;
            if (sp.start > cursor) {
                nodes.push({ type: 'text', start: cursor, end: sp.start });
            }
            nodes.push({
                type: sp.type,
                start: sp.start,
                end: sp.end,
                display: !!sp.display,
                code: sp.code,
                env: sp.env
            });
            cursor = sp.end;
        }
        if (cursor < end) {
            nodes.push({ type: 'text', start: cursor, end: end });
        }
        return nodes;
    }

    function parseDocument(src) {
        const spans = scanProtectedSpans(src);
        const lines = splitLogicalLines(src, spans);
        let hasBullets = false;
        let hasHeadings = false;
        let hasInlineMd = false;

        const parsedLines = lines.map((line) => {
            const heading = matchHeadingPrefix(src, line);
            const bullet = heading ? null : matchBulletPrefix(src, line);
            if (heading) hasHeadings = true;
            if (bullet) hasBullets = true;
            const contentStart = heading
                ? heading.contentStart
                : (bullet ? bullet.contentStart : line.start);
            const inline = parseInlineRange(src, contentStart, line.end, line.spans);
            if (inline.hasInlineMd) hasInlineMd = true;
            return {
                start: line.start,
                end: line.end,
                hasNewline: line.hasNewline,
                heading,
                bullet,
                contentStart,
                nodes: inline.nodes
            };
        });

        const hasBlocks = hasBullets || hasHeadings;
        return {
            src,
            spans,
            lines: parsedLines,
            hasBullets,
            hasHeadings,
            hasBlocks,
            hasInlineMd,
            hasMarkdown: hasBlocks || hasInlineMd
        };
    }

    function hasMarkdownSyntax(text) {
        if (!mayHaveMarkdownSyntax(text)) return false;
        return parseDocument(normalizeSource(text)).hasMarkdown;
    }

    function phantomCaretHtml(idPrefix) {
        return `<span id="${idPrefix}" style="display:inline-block;width:0px;height:1em;vertical-align:middle;">&#8203;</span>`;
    }

    function phantomMathWrapHtml(rawMath, isDisplay, idPrefix) {
        const escaped = escapeHtml(rawMath);
        if (isDisplay) {
            return `<div id="${idPrefix}-block" style="display:block; text-align:center; width:100%; transition: all 0.2s;">${escaped}</div>`;
        }
        return `<span id="${idPrefix}-block" style="display:inline-block; transition: all 0.2s;">${escaped}</span>`;
    }

    /**
     * 将源码渲染为带可选源码偏移映射与幻影光标的 HTML。
     * @param {string} rawText
     * @param {object} [options]
     * @param {number|null} [options.cursorIndex=null] - 传入非负整数时注入幻影光标
     * @param {string} [options.cursorIdPrefix='phantom-cursor']
     * @param {boolean} [options.includeSourceMap=true]
     * @param {(block: {start:number,end:number,code:string,env:string}, idx:number) => string} [options.renderTikz]
     * @returns {{ html: string, hasMarkdown: boolean, hasBullets: boolean, hasInlineMd: boolean }}
     */
    function renderSourceToHtmlResult(rawText, options = {}) {
        const src = normalizeSource(rawText);
        const hasCursor = typeof options.cursorIndex === 'number' && Number.isFinite(options.cursorIndex);
        const idPrefix = options.cursorIdPrefix || 'phantom-cursor';
        const includeMap = options.includeSourceMap !== false;
        const renderTikz = typeof options.renderTikz === 'function' ? options.renderTikz : null;

        if (src.length === 0) {
            return {
                html: hasCursor ? phantomCaretHtml(idPrefix) : '',
                hasMarkdown: false,
                hasBullets: false,
                hasInlineMd: false
            };
        }

        const cursorIndex = hasCursor
            ? Math.max(0, Math.min(Math.floor(options.cursorIndex), src.length))
            : -1;

        const doc = parseDocument(src);

        // 光标落在 TikZ 块内部时不注入任何幻影节点，但仍正常渲染 Markdown + 公式
        const cursorInTikz = hasCursor && doc.spans.some(
            sp => sp.type === 'tikz' && cursorIndex >= sp.start && cursorIndex <= sp.end
        );
        const effectiveCursor = cursorInTikz ? -1 : cursorIndex;

        let cursorEmitted = false;
        let tikzIndex = 0;

        function emitCaretOnce() {
            if (cursorEmitted || effectiveCursor < 0) return '';
            cursorEmitted = true;
            return phantomCaretHtml(idPrefix);
        }

        function renderNodes(nodes, rangeStart, rangeEnd) {
            let html = '';

            if (nodes.length === 0) {
                if (effectiveCursor >= rangeStart && effectiveCursor <= rangeEnd) {
                    html += emitCaretOnce();
                }
                return html;
            }

            // 若光标落在第一个子节点之前（例如 "- " 分点前缀或行首）
            if (effectiveCursor >= rangeStart && effectiveCursor < nodes[0].start) {
                html += emitCaretOnce();
            }

            for (let i = 0; i < nodes.length; i++) {
                const node = nodes[i];
                if (node.type === 'text') {
                    if (!cursorEmitted && effectiveCursor >= node.start && effectiveCursor <= node.end) {
                        const splitAt = effectiveCursor;
                        html += escapeHtml(src.slice(node.start, splitAt));
                        html += emitCaretOnce();
                        html += escapeHtml(src.slice(splitAt, node.end));
                    } else {
                        html += escapeHtml(src.slice(node.start, node.end));
                    }
                } else if (node.type === 'math') {
                    const rawMath = src.slice(node.start, node.end);
                    if (!cursorEmitted && effectiveCursor >= node.start && effectiveCursor <= node.end) {
                        cursorEmitted = true;
                        html += phantomMathWrapHtml(rawMath, node.display, idPrefix);
                    } else {
                        html += escapeHtml(rawMath);
                    }
                } else if (node.type === 'tikz') {
                    const idx = tikzIndex++;
                    if (renderTikz) {
                        html += renderTikz({
                            start: node.start,
                            end: node.end,
                            code: node.code,
                            env: node.env
                        }, idx);
                    } else {
                        html += escapeHtml(src.slice(node.start, node.end));
                    }
                } else if (node.type === 'strong' || node.type === 'em') {
                    // 光标恰好在起始分隔符外侧（如 |**abc**）：放在标签之前
                    if (!cursorEmitted && effectiveCursor === node.start) {
                        html += emitCaretOnce();
                    }
                    const tag = node.type === 'strong' ? 'strong' : 'em';
                    const cls = node.type === 'strong' ? 'md-bold' : 'md-italic';
                    const mapAttrs = includeMap
                        ? ` data-md-s="${node.start}" data-md-e="${node.end}" data-md-is="${node.innerStart}" data-md-ie="${node.innerEnd}"`
                        : '';
                    let innerHtml = '';
                    // 光标落在起始分隔符内部（如 *|*abc**）：放在标签内部最前面
                    if (!cursorEmitted && effectiveCursor > node.start && effectiveCursor < node.innerStart) {
                        innerHtml += emitCaretOnce();
                    }
                    innerHtml += renderNodes(node.children, node.innerStart, node.innerEnd);
                    // 光标落在闭合分隔符内部（如 **abc*|*）：放在标签内部最后面
                    if (!cursorEmitted && effectiveCursor > node.innerEnd && effectiveCursor < node.end) {
                        innerHtml += emitCaretOnce();
                    }
                    html += `<${tag} class="${cls}"${mapAttrs}>${innerHtml}</${tag}>`;
                    // 光标恰好在闭合分隔符外侧且后面没有紧邻文本节点（如行尾 **abc**|）：放在标签之后
                    const nextNode = nodes[i + 1];
                    const nextConsumesBoundary = nextNode && (nextNode.type === 'text' || nextNode.type === 'math');
                    if (!cursorEmitted && effectiveCursor === node.end && !nextConsumesBoundary) {
                        html += emitCaretOnce();
                    }
                }
            }

            if (!cursorEmitted && effectiveCursor >= rangeStart && effectiveCursor <= rangeEnd) {
                html += emitCaretOnce();
            }
            return html;
        }

        let html = '';
        if (!doc.hasBlocks) {
            // 无块级语法（分点/标题）时：绝不包裹 <div class="md-line">，保持纯行内 + \n，与原有 pre-wrap 100% 像素一致
            for (let li = 0; li < doc.lines.length; li++) {
                const line = doc.lines[li];
                html += renderNodes(line.nodes, line.start, line.end);
                if (line.hasNewline) {
                    html += '\n';
                }
            }
        } else {
            // 存在分点或标题时：每行使用块级 .md-heading / .md-bullet-item / .md-line，杜绝 pre-wrap 换行叠加导致的双倍空行
            const lastIdx = doc.lines.length - 1;
            for (let li = 0; li < doc.lines.length; li++) {
                const line = doc.lines[li];
                const lineHasCursor = effectiveCursor >= line.start && effectiveCursor <= line.end;

                if (line.heading) {
                    const level = line.heading.level;
                    const mapAttrs = includeMap
                        ? ` data-md-s="${line.start}" data-md-e="${line.end}" data-md-cs="${line.contentStart}"`
                        : '';
                    let contentHtml = '';
                    if (lineHasCursor && effectiveCursor < line.contentStart) {
                        contentHtml += emitCaretOnce();
                    }
                    contentHtml += renderNodes(line.nodes, line.contentStart, line.end);
                    if (!contentHtml) {
                        contentHtml = '<span data-md-ignore="1">&#8203;</span>';
                    }
                    html += `<div class="md-heading md-h${level}" data-md-level="${level}"${mapAttrs}>${contentHtml}</div>`;
                } else if (line.bullet) {
                    const indent = line.bullet.indent;
                    const mapAttrs = includeMap
                        ? ` data-md-s="${line.start}" data-md-e="${line.end}" data-md-cs="${line.contentStart}"`
                        : '';
                    const contentMap = includeMap
                        ? ` data-md-s="${line.contentStart}" data-md-e="${line.end}"`
                        : '';
                    let contentHtml = '';
                    // 光标落在 "- " / "* " 前缀区间内时，置于分点正文最左侧
                    if (lineHasCursor && effectiveCursor < line.contentStart) {
                        contentHtml += emitCaretOnce();
                    }
                    contentHtml += renderNodes(line.nodes, line.contentStart, line.end);
                    // 空分点（如刚输入 "- " 或 "* " 且非编辑态）补零宽占位以维持 1 行高度，且标记 data-md-ignore 避免干扰映射
                    if (!contentHtml) {
                        contentHtml = '<span data-md-ignore="1">&#8203;</span>';
                    }
                    html += `<div class="md-bullet-item" data-md-indent="${indent}"${mapAttrs}>`
                        + `<span class="md-bullet-marker" data-md-ignore="1" aria-hidden="true"></span>`
                        + `<span class="md-bullet-content"${contentMap}>${contentHtml}</span>`
                        + `</div>`;
                } else if (line.start === line.end) {
                    const mapAttrs = includeMap
                        ? ` data-md-s="${line.start}" data-md-e="${line.end}"`
                        : '';
                    const isTrailing = li === lastIdx;
                    if (lineHasCursor) {
                        const cls = isTrailing
                            ? 'md-line md-trailing-empty md-has-cursor'
                            : 'md-line md-empty-line md-has-cursor';
                        html += `<div class="${cls}"${mapAttrs}>${emitCaretOnce()}</div>`;
                    } else if (isTrailing) {
                        html += `<div class="md-line md-trailing-empty"${mapAttrs}></div>`;
                    } else {
                        html += `<div class="md-line md-empty-line"${mapAttrs}><span data-md-ignore="1">&#8203;</span></div>`;
                    }
                } else {
                    const mapAttrs = includeMap
                        ? ` data-md-s="${line.start}" data-md-e="${line.end}"`
                        : '';
                    const innerHtml = renderNodes(line.nodes, line.start, line.end);
                    html += `<div class="md-line"${mapAttrs}>${innerHtml}</div>`;
                }
            }
        }

        return {
            html,
            hasMarkdown: doc.hasMarkdown,
            hasBullets: doc.hasBullets,
            hasHeadings: doc.hasHeadings,
            hasInlineMd: doc.hasInlineMd
        };
    }

    function renderSourceToHtml(rawText, options) {
        return renderSourceToHtmlResult(rawText, options).html;
    }

    // =========================================================================
    // 快捷键格式化（Ctrl+B 加粗 / Ctrl+I 斜体）
    // 支持：无选区插入/撤销空标记、单行智能切换（兼容粗斜体 ***）、
    //       自动剥离选区首尾空格、多行与 "- " 分点行逐行包裹、保留浏览器 Ctrl+Z 撤销栈
    // =========================================================================

    function countStarsBefore(str, idx) {
        let n = 0;
        let i = idx - 1;
        while (i >= 0 && str[i] === '*') {
            // 若最左侧星号被反斜杠转义，则该星号不计入
            if ((countPrecedingBackslashes(str, i) & 1) === 1) break;
            n++;
            i--;
        }
        return n;
    }

    function countStarsAfter(str, idx) {
        let n = 0;
        let i = idx;
        while (i < str.length && str[i] === '*') {
            n++;
            i++;
        }
        return n;
    }

    function hasInnerPairWrappingWhole(text, marker) {
        const mLen = marker.length;
        if (text.length <= mLen * 2) return false;
        if (!text.startsWith(marker) || !text.endsWith(marker)) return false;

        // 统计首尾连续星号数，判断该层标记是否真正包裹了整段选区
        let lead = 0;
        while (lead < text.length && text[lead] === '*') lead++;
        let trail = 0;
        while (trail < text.length && text[text.length - 1 - trail] === '*') trail++;
        if (lead + trail >= text.length) return false;
        const matchedStars = Math.min(lead, trail);
        const hasMark = mLen === 2 ? matchedStars >= 2 : (matchedStars % 2 === 1);
        if (!hasMark) return false;

        // 防止 "**a** 和 **b**" 被误判为单一加粗包裹（同时保护数学公式内的 *）
        const innerSpans = scanProtectedSpans(text);
        const parsed = parseInlineRange(text, 0, text.length, innerSpans);
        if (parsed.nodes.length !== 1) return false;
        const root = parsed.nodes[0];
        if (mLen === 2) {
            if (root.type === 'strong' && root.start === 0 && root.end === text.length) return true;
            if (root.type === 'em' && root.start === 0 && root.end === text.length
                && root.children.length === 1 && root.children[0].type === 'strong') return true;
            return false;
        }
        if (root.type === 'em' && root.start === 0 && root.end === text.length) return true;
        if (root.type === 'strong' && root.start === 0 && root.end === text.length
            && root.children.length === 1 && root.children[0].type === 'em') return true;
        return false;
    }

    const LINE_PREFIX_RE = /^([ \t]*[-*] | {0,3}#{1,6} )([\s\S]*)$/;

    function toggleSingleLineSegment(segment, marker, forceWrap) {
        const mLen = marker.length;
        const prefixMatch = LINE_PREFIX_RE.exec(segment);
        const linePrefix = prefixMatch ? prefixMatch[1] : '';
        const body = prefixMatch ? prefixMatch[2] : segment;

        const leadWsMatch = /^([ \t]*)/.exec(body);
        const trailWsMatch = /([ \t]*)$/.exec(body);
        const leadWs = leadWsMatch ? leadWsMatch[1] : '';
        const trailWs = trailWsMatch ? trailWsMatch[1] : '';
        const core = body.slice(leadWs.length, body.length - trailWs.length);
        if (!core) return segment;

        if (!forceWrap && hasInnerPairWrappingWhole(core, marker)) {
            return linePrefix + leadWs + core.slice(mLen, core.length - mLen) + trailWs;
        }
        if (forceWrap === false) {
            return segment;
        }
        return linePrefix + leadWs + marker + core + marker + trailWs;
    }

    function replaceTextareaRange(textarea, replaceStart, replaceEnd, replacement, nextSelStart, nextSelEnd) {
        textarea.focus({ preventScroll: true });
        textarea.setSelectionRange(replaceStart, replaceEnd);
        textarea._suppressNextSnippetInput = true;
        let usedExec = false;
        try {
            if (typeof document.execCommand === 'function') {
                const before = textarea.value;
                usedExec = document.execCommand('insertText', false, replacement);
                if (usedExec && textarea.value === before && replacement !== before.slice(replaceStart, replaceEnd)) {
                    usedExec = false;
                }
            }
        } catch (_) {
            usedExec = false;
        }
        if (!usedExec) {
            textarea.setRangeText(replacement, replaceStart, replaceEnd, 'end');
            textarea.dispatchEvent(new Event('input', { bubbles: true }));
        }
        textarea._suppressNextSnippetInput = false;
        textarea.setSelectionRange(nextSelStart, nextSelEnd);
    }

    function applyFormatShortcut(textarea, kind) {
        if (!textarea || textarea.readOnly || textarea.disabled) return false;
        const marker = kind === 'bold' ? '**' : '*';
        const mLen = marker.length;
        const val = textarea.value;
        const selStart = textarea.selectionStart ?? 0;
        const selEnd = textarea.selectionEnd ?? selStart;

        // 1. 无选区：若光标恰在空标记正中（**|** / *|* / ***|***），按对应快捷键撤销；否则插入成对标记
        if (selStart === selEnd) {
            const leftStars = countStarsBefore(val, selStart);
            const rightStars = countStarsAfter(val, selStart);
            const pairedStars = Math.min(leftStars, rightStars);
            const canUnwrapEmpty = mLen === 2 ? pairedStars >= 2 : (pairedStars % 2 === 1);
            if (canUnwrapEmpty) {
                replaceTextareaRange(
                    textarea,
                    selStart - mLen,
                    selStart + mLen,
                    '',
                    selStart - mLen,
                    selStart - mLen
                );
                return true;
            }
            replaceTextareaRange(
                textarea,
                selStart,
                selStart,
                marker + marker,
                selStart + mLen,
                selStart + mLen
            );
            return true;
        }

        const selected = val.slice(selStart, selEnd);

        // 2. 多行选区：按行独立切换（分点行/标题行自动保留前缀，空行跳过）
        if (selected.includes('\n')) {
            const parts = selected.split('\n');
            const nonEmptyBodies = parts.map((line) => {
                const pm = LINE_PREFIX_RE.exec(line);
                const content = (pm ? pm[2] : line).trim();
                return content;
            }).filter(Boolean);
            if (nonEmptyBodies.length === 0) return false;

            const allAlreadyWrapped = nonEmptyBodies.every(c => hasInnerPairWrappingWhole(c, marker));
            const nextText = parts
                .map(line => toggleSingleLineSegment(line, marker, !allAlreadyWrapped))
                .join('\n');
            replaceTextareaRange(textarea, selStart, selEnd, nextText, selStart, selStart + nextText.length);
            return true;
        }

        // 3. 单行选区：先分离分点/标题前缀与首尾空白，避免产生 "** text **" 导致语法失效
        const prefixMatch = LINE_PREFIX_RE.exec(selected);
        const prefixLen = prefixMatch ? prefixMatch[1].length : 0;
        const body = prefixMatch ? prefixMatch[2] : selected;
        const leadWsLen = (/^([ \t]*)/.exec(body)?.[1] || '').length;
        const trailWsLen = (/([ \t]*)$/.exec(body)?.[1] || '').length;

        const coreStart = selStart + prefixLen + leadWsLen;
        const coreEnd = selEnd - trailWsLen;
        if (coreStart >= coreEnd) {
            // 选区仅包含空白或 "- "：在选区末尾插入空标记对
            replaceTextareaRange(textarea, selEnd, selEnd, marker + marker, selEnd + mLen, selEnd + mLen);
            return true;
        }

        const core = val.slice(coreStart, coreEnd);

        // 3a. 选区外侧紧贴成对标记（例如选中 **hello** 中的 hello）
        const leftStars = countStarsBefore(val, coreStart);
        const rightStars = countStarsAfter(val, coreEnd);
        const outerStars = Math.min(leftStars, rightStars);
        const hasOuter = mLen === 2 ? outerStars >= 2 : (outerStars % 2 === 1);
        if (hasOuter) {
            replaceTextareaRange(
                textarea,
                coreStart - mLen,
                coreEnd + mLen,
                core,
                coreStart - mLen,
                coreEnd - mLen
            );
            return true;
        }

        // 3b. 选区本身起止即包含整段标记（例如选中了整个 **hello**）
        if (hasInnerPairWrappingWhole(core, marker)) {
            const unwrapped = core.slice(mLen, core.length - mLen);
            replaceTextareaRange(
                textarea,
                coreStart,
                coreEnd,
                unwrapped,
                coreStart,
                coreStart + unwrapped.length
            );
            return true;
        }

        // 3c. 正常包裹 core，并让选区停留在原正文上，方便紧接着再按另一个快捷键组合粗斜体
        replaceTextareaRange(
            textarea,
            coreStart,
            coreEnd,
            marker + core + marker,
            coreStart + mLen,
            coreEnd + mLen
        );
        return true;
    }

    function bindFormatShortcuts(textarea, options = {}) {
        if (!textarea || textarea._mdFormatShortcutsBound) return;
        textarea._mdFormatShortcutsBound = true;
        const onAfterFormat = typeof options.onAfterFormat === 'function' ? options.onAfterFormat : null;

        textarea.addEventListener('keydown', (e) => {
            if (e.isComposing || e.keyCode === 229) return;
            if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
            const matchKey = window.matchReaderKey
                ? (code, ch) => window.matchReaderKey(e, code, ch)
                : (code, ch) => e.code === code || String(e.key || '').toLowerCase() === ch;

            let kind = null;
            if (matchKey('KeyB', 'b')) kind = 'bold';
            else if (matchKey('KeyI', 'i')) kind = 'italic';
            if (!kind) return;

            e.preventDefault();
            e.stopPropagation();
            if (applyFormatShortcut(textarea, kind) && onAfterFormat) {
                onAfterFormat(kind);
            }
        });
    }

    window.AnnotationMarkdown = {
        EMBEDDED_CSS,
        normalizeSource,
        mayHaveMarkdownSyntax,
        hasMarkdownSyntax,
        scanProtectedSpans,
        parseDocument,
        renderSourceToHtml,
        renderSourceToHtmlResult,
        applyFormatShortcut,
        bindFormatShortcuts
    };
})();
