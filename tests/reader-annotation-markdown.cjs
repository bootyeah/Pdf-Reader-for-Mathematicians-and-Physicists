// 真实 Edge 端到端测试：批注/文本块/旁侧预览/思维导图/素材库轻量 Markdown（仅加粗、斜体、"- "分点）
// 覆盖：严格语法边界（防误伤与非目标语法禁启）、公式/TikZ 保护、幻影光标、公式内光标、右键精准定位、
//       错别字波浪线、自适应尺寸与缩放、手机草稿镜像样式、Ctrl+B/Ctrl+I 快捷键（批注+导图）。
'use strict';

const path = require('node:path');
const assert = require('node:assert/strict');
const { fixture, startServer, instrument, loadFixture, deps } = require('./reader-performance.cjs');
const { chromium } = require(path.join(deps, 'playwright'));

(async () => {
    const server = await startServer({ 'a.pdf': await fixture('text', 2) });
    let browser;
    try {
        browser = await chromium.launch({
            executablePath: process.env.READER_TEST_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
            headless: true
        });
        const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
        const errors = [];
        page.on('pageerror', err => errors.push('pageerror: ' + String(err)));
        page.on('console', msg => {
            if (msg.type() === 'error') errors.push('console.error: ' + msg.text());
        });

        await page.route('**/api/render-tikz', async route => {
            const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="48"><rect width="120" height="48" fill="#dbeafe"/></svg>';
            await route.fulfill({ contentType: 'text/plain', body: Buffer.from(svg).toString('base64') });
        });

        await page.route('**/api/typo-check', async route => {
            const body = route.request().postDataJSON();
            const t = body.text || '';
            const issues = [];
            const i1 = t.indexOf('变幻律');
            if (i1 !== -1) issues.push({ id: 't1', start: i1, end: i1 + 3, wrong: '变幻律', suggestion: '变换律' });
            const i2 = t.indexOf('exampel');
            if (i2 !== -1) issues.push({ id: 't2', start: i2, end: i2 + 7, wrong: 'exampel', suggestion: 'example' });
            await route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({ ok: true, model: 'test-model', issues })
            });
        });

        await page.goto(`http://127.0.0.1:${server.address().port}/LOCALPdfReader.html`);
        await instrument(page);
        await loadFixture(page, 'a.pdf');

        const pass = msg => console.log('PASS ' + msg);
        const boxSel = '.text-annotation[data-id="md-box"]';

        async function seedBox(text, extra = {}) {
            await page.evaluate(({ text, extra }) => {
                clearTimeout(state.livePreviewTimer);
                els.noteModal.classList.add('hidden');
                state.activeAnnotationId = null;
                state.isEditingNote = false;
                state.originalAnnoSnapshot = null;
                state.annotations[1] = [{
                    id: 'md-box',
                    type: 'text',
                    color: '#1d4ed8',
                    x: 0.08,
                    y: 0.10,
                    fontSizeScale: 1.8,
                    text,
                    ...extra
                }];
                renderAnnotations(1, true);
                state.history.length = 0;
                state.historyIndex = -1;
            }, { text, extra });
            await page.locator(boxSel).scrollIntoViewIfNeeded();
            await page.waitForTimeout(100);
        }

        // 1. 严格语法范围：非目标 Markdown 语法全部不启用，且防误伤与防 XSS
        const nonTarget = [
            '#无空格不是标题',
            '####### 七级井号不是标题',
            '> 引用不要渲染',
            '`行内代码不要渲染`',
            '~~删除线不要渲染~~',
            '1. 有序列表不要渲染',
            '_下划线斜体不要_ 与 x_1 + x_2',
            '[链接不要](https://example.com)',
            '---',
            '乘号 a * b * c 与 2 * 3 = 6 与 ** ** 与 **** 与 \\*转义\\*',
            '<img src=x onerror=alert(1)>'
        ].join('\n');
        await seedBox(nonTarget);
        const strictCheck = await page.evaluate((sel) => {
            const el = document.querySelector(sel);
            return {
                headings: el.querySelectorAll('h1,h2,h3,h4,h5,h6,.md-heading').length,
                quotes: el.querySelectorAll('blockquote').length,
                codes: el.querySelectorAll('code,pre').length,
                dels: el.querySelectorAll('del').length,
                lists: el.querySelectorAll('ul,ol,li,.md-bullet-item').length,
                links: el.querySelectorAll('a').length,
                hrs: el.querySelectorAll('hr').length,
                imgs: el.querySelectorAll('img').length,
                strongs: el.querySelectorAll('strong,.md-bold').length,
                ems: el.querySelectorAll('em,.md-italic').length,
                text: el.textContent
            };
        }, boxSel);
        assert.equal(strictCheck.headings, 0);
        assert.equal(strictCheck.quotes, 0);
        assert.equal(strictCheck.codes, 0);
        assert.equal(strictCheck.dels, 0);
        assert.equal(strictCheck.lists, 0);
        assert.equal(strictCheck.links, 0);
        assert.equal(strictCheck.hrs, 0);
        assert.equal(strictCheck.imgs, 0);
        assert.equal(strictCheck.strongs, 0);
        assert.equal(strictCheck.ems, 0);
        assert.equal(strictCheck.text, nonTarget);
        pass('严格限定仅支持加粗/斜体/"- "/"* "分点/"# "多级标题，其余语法零误触发且防 XSS');

        // 2. 多级标题 / * 与 - 分点 / 加粗 / 斜体 / 粗斜体 / 嵌套 / 围栏 TikZ / 公式保护
        const richText = [
            '# 一级标题 $E=mc^2$',
            '## 二级标题 **重点**',
            '### 三级标题 *斜体*',
            '#### 四级标题',
            '##### 五级标题',
            '###### 六级标题',
            '核心结论：**注意：**中文**加粗**中文与*斜体*以及***粗斜体***',
            '嵌套：**粗中*斜*粗** 和 *斜中**粗**斜* 与 **公式 $x^2 + a*b$ 保护**',
            '- 第一点：**核心要点**，用于验证自动折行时的悬挂缩进效果与颜色继承',
            '  * 星号子分点 1.1：*斜体说明* 与 $\\alpha + \\beta$',
            '    * 三级星号分点 1.1.1',
            '',
            '$$',
            '- a + b',
            '* c + d',
            '$$',
            '```tikz',
            '\\begin{tikzpicture}\\draw (0,0)--(1,1);\\end{tikzpicture}',
            '```',
            '* 裸图分点：\\begin{tikzpicture}\\draw (0,0)--(2,0);\\end{tikzpicture}'
        ].join('\n');
        await seedBox(richText, { width: 0.42 });
        await page.waitForFunction((sel) => {
            const imgs = [...document.querySelectorAll(sel + ' .ignored-by-katex img')];
            return imgs.length === 2 && imgs.every(img => img.complete && img.naturalWidth > 0);
        }, boxSel);

        const richAudit = await page.evaluate((sel) => {
            const el = document.querySelector(sel);
            const headings = [...el.querySelectorAll('.md-heading')];
            const headingSizes = headings.map(h => parseFloat(getComputedStyle(h).fontSize));
            const bullets = [...el.querySelectorAll('.md-bullet-item')];
            const firstBullet = bullets[0];
            const firstMarker = firstBullet.querySelector('.md-bullet-marker').getBoundingClientRect();
            const firstContent = firstBullet.querySelector('.md-bullet-content').getBoundingClientRect();
            const childBullet = bullets[1];
            const childContent = childBullet.querySelector('.md-bullet-content').getBoundingClientRect();
            const strong = el.querySelector('strong.md-bold');
            const em = el.querySelector('em.md-italic');
            const boldMath = [...el.querySelectorAll('strong.md-bold')].find(s => s.querySelector('.katex'));
            return {
                headingLevels: headings.map(h => h.dataset.mdLevel),
                headingSizes,
                h1Color: getComputedStyle(headings[0]).color,
                bulletCount: bullets.length,
                indents: bullets.map(b => b.dataset.mdIndent),
                markerLeftOfContent: firstMarker.left < firstContent.left,
                nestedMoreIndented: childContent.left > firstContent.left + 8,
                strongCount: el.querySelectorAll('strong.md-bold').length,
                emCount: el.querySelectorAll('em.md-italic').length,
                katexCount: el.querySelectorAll('.katex').length,
                hasBoldMath: !!boldMath,
                boldMathHasEm: boldMath ? boldMath.querySelectorAll('em').length : -1,
                strongColor: getComputedStyle(strong).color,
                boxColor: getComputedStyle(el).color,
                strongWeight: Number(getComputedStyle(strong).fontWeight),
                emStyle: getComputedStyle(em).fontStyle,
                tikzImgCount: el.querySelectorAll('.ignored-by-katex img').length,
                hasStrayBackticks: el.textContent.includes('```'),
                emptyLines: el.querySelectorAll('.md-empty-line').length
            };
        }, boxSel);
        assert.deepEqual(richAudit.headingLevels, ['1', '2', '3', '4', '5', '6']);
        for (let i = 0; i < richAudit.headingSizes.length - 1; i++) {
            assert.ok(richAudit.headingSizes[i] > richAudit.headingSizes[i + 1], '多级标题字号应逐级递减: ' + JSON.stringify(richAudit.headingSizes));
        }
        assert.equal(richAudit.h1Color, richAudit.boxColor, '标题应继承批注自定义颜色');
        assert.equal(richAudit.bulletCount, 4, '$$...$$ 内的 "- a + b" / "* c + d" 不应被解析为分点: ' + JSON.stringify(richAudit));
        assert.deepEqual(richAudit.indents, ['0', '1', '2', '0']);
        assert.equal(richAudit.markerLeftOfContent, true);
        assert.equal(richAudit.nestedMoreIndented, true);
        assert.equal(richAudit.katexCount, 4);
        assert.equal(richAudit.hasBoldMath, true);
        assert.equal(richAudit.boldMathHasEm, 0, '数学公式里的 * 绝不能被渲染成斜体');
        assert.equal(richAudit.strongColor, richAudit.boxColor, '加粗文本应继承批注自定义颜色');
        assert.ok(richAudit.strongWeight >= 700);
        assert.equal(richAudit.emStyle, 'italic');
        assert.equal(richAudit.tikzImgCount, 2, '围栏 ```tikz 与裸 TikZ 均应成功渲染');
        assert.equal(richAudit.hasStrayBackticks, false, '围栏 ```tikz 渲染后不应残留反引号');
        assert.equal(richAudit.emptyLines, 1);
        pass('多级标题/"* "与"- "分点/加粗/斜体/围栏与裸 TikZ/公式保护与颜色继承全部正确');

        // 3. 文本框自适应宽度与 50%~200% 缩放不裁切、不漂移
        const autoMd = '总结：**重点结论**\n- 第一条较长分点内容用于验证自动宽度贴合与折行\n  - 缩进子项 *斜体* $x^2+1$';
        await seedBox(autoMd);
        const checkAutofit = () => page.evaluate((sel) => {
            const d = document.querySelector(sel);
            const r = d.getBoundingClientRect();
            const w = parseFloat(d.closest('.page-wrapper').style.width);
            const h = parseFloat(d.closest('.page-wrapper').style.height);
            return {
                overflowW: d.scrollWidth - d.clientWidth,
                overflowH: d.scrollHeight - d.clientHeight,
                ratioW: r.width / w,
                ratioH: r.height / h
            };
        }, boxSel);
        const baseFit = await checkAutofit();
        assert.ok(baseFit.overflowW <= 1 && baseFit.overflowH <= 1, '自适应文本框不应裁切: ' + JSON.stringify(baseFit));
        for (const scale of [0.5, 2, 1]) {
            await page.evaluate(s => updateZoom(s), scale);
            await page.waitForTimeout(550);
            const zFit = await checkAutofit();
            assert.ok(zFit.overflowW <= 1 && zFit.overflowH <= 1, `缩放 ${scale} 裁切: ` + JSON.stringify(zFit));
            assert.ok(Math.abs(zFit.ratioW - baseFit.ratioW) < 0.005);
            assert.ok(Math.abs(zFit.ratioH - baseFit.ratioH) < 0.005);
        }
        pass('含 Markdown 分点/加粗/斜体的文本框自适应贴合且 50%~200% 缩放稳定');

        // 4. 实时编辑：幻影光标、标题、* / - 分点、围栏 TikZ 后文字右键精准定位、公式内红光标
        const cursorMd = [
            '## 标题文字',
            '* **重要**与*斜体*',
            '- 设 **$x_{i+1}^{2}$** 成立',
            '',
            '```tikz',
            '\\begin{tikzpicture}\\draw (0,0)--(1,1);\\end{tikzpicture}',
            '```',
            '尾行 ABCDE'
        ].join('\n');
        await seedBox(cursorMd, { width: 0.45 });
        await page.waitForFunction((sel) => {
            const img = document.querySelector(sel + ' .ignored-by-katex img');
            return img && img.complete && img.naturalWidth > 0;
        }, boxSel);

        async function textPointIn(rootSel, needle, local = 0, side = 0.2) {
            return page.evaluate(({ rootSel, needle, local, side }) => {
                const root = document.querySelector(rootSel);
                const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
                while (walker.nextNode()) {
                    const node = walker.currentNode;
                    if (node.parentElement.closest('.katex, .katex-error, .ignored-by-katex, #phantom-cursor, #latex-preview-phantom, [data-md-ignore="1"]')) continue;
                    const idx = node.data.indexOf(needle);
                    if (idx < 0) continue;
                    const r = document.createRange();
                    r.setStart(node, idx + local);
                    r.setEnd(node, idx + local + 1);
                    const rect = r.getBoundingClientRect();
                    return { x: rect.left + rect.width * side, y: rect.top + rect.height / 2 };
                }
                throw new Error('找不到文字: ' + needle);
            }, { rootSel, needle, local, side });
        }

        async function moveModalAway(y) {
            await page.evaluate((py) => new Promise(resolve => {
                if (!els.noteModal.classList.contains('hidden')) {
                    els.noteModal.style.left = '1060px';
                    els.noteModal.style.top = (py < 500 ? 640 : 30) + 'px';
                }
                requestAnimationFrame(() => requestAnimationFrame(resolve));
            }), y);
        }

        async function rightClickAssert(pt, expectedOffset) {
            await moveModalAway(pt.y);
            await page.mouse.click(pt.x, pt.y, { button: 'right' });
            await page.waitForTimeout(120);
            const got = await page.evaluate(() => ({
                start: els.noteInput.selectionStart,
                end: els.noteInput.selectionEnd,
                editing: state.isEditingNote
            }));
            assert.equal(got.editing, true);
            assert.equal(got.start, expectedOffset, `期望偏移 ${expectedOffset}，实际 ${got.start}（原文：${JSON.stringify(cursorMd)}）`);
            assert.equal(got.end, expectedOffset);
        }

        await rightClickAssert(await textPointIn(boxSel, '标题文字', 2), cursorMd.indexOf('标题文字') + 2);
        await rightClickAssert(await textPointIn(boxSel, '重要', 1), cursorMd.indexOf('重要') + 1);
        await rightClickAssert(await textPointIn(boxSel, '斜体', 1), cursorMd.indexOf('斜体') + 1);
        await rightClickAssert(await textPointIn(boxSel, '成立', 1), cursorMd.indexOf('成立') + 1);
        await rightClickAssert(await textPointIn(boxSel, 'ABCDE', 3), cursorMd.indexOf('ABCDE') + 3);

        // 右键空行定位
        const emptyPt = await page.evaluate((sel) => {
            const r = document.querySelector(sel + ' .md-empty-line').getBoundingClientRect();
            return { x: r.left + 8, y: r.top + r.height / 2 };
        }, boxSel);
        await rightClickAssert(emptyPt, cursorMd.indexOf('\n\n') + 1);

        // 右键粗体分点内的公式下标 i 与上标 2，并验证公式内红光标
        const subPt = await page.evaluate((sel) => {
            const html = document.querySelector(sel + ' .katex .katex-html');
            const tw = document.createTreeWalker(html, NodeFilter.SHOW_TEXT);
            let n;
            while ((n = tw.nextNode())) {
                const idx = n.data.indexOf('i');
                if (idx !== -1) {
                    const r = document.createRange();
                    r.setStart(n, idx); r.setEnd(n, idx + 1);
                    const rect = r.getBoundingClientRect();
                    return { x: rect.left + rect.width * 0.25, y: rect.top + rect.height / 2 };
                }
            }
            return null;
        }, boxSel);
        assert.ok(subPt, '应找到加粗分点内公式的下标 i');
        await rightClickAssert(subPt, cursorMd.indexOf('_{i+1}') + 2);

        // 验证正向公式内红光标在正文块与旁侧预览中均可见且下标低于上标
        async function caretInFormula(offset) {
            await page.evaluate((pos) => {
                els.noteInput.focus();
                els.noteInput.setSelectionRange(pos, pos);
                els.noteInput.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowRight', bubbles: true }));
                if (typeof syncVirtualCursor === 'function') syncVirtualCursor();
            }, offset);
            await page.waitForTimeout(120);
            await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
            return page.evaluate(() => {
                const read = el => el && !el.hidden && getComputedStyle(el).display !== 'none'
                    ? el.getBoundingClientRect().toJSON() : null;
                return {
                    annoOuter: read(document.getElementById('virtual-cursor')),
                    annoInner: read(document.getElementById('virtual-inner-cursor')),
                    sideOuter: read(document.querySelector('.latex-live-preview .latex-preview-cursor')),
                    sideInner: read(document.querySelector('.latex-live-preview .latex-preview-inner-cursor')),
                    strongCount: document.querySelectorAll('.text-annotation[data-id="md-box"] strong.md-bold').length,
                    bulletCount: document.querySelectorAll('.text-annotation[data-id="md-box"] .md-bullet-item').length
                };
            });
        }
        const subCaret = await caretInFormula(cursorMd.indexOf('_{i+1}') + 2);
        const supCaret = await caretInFormula(cursorMd.indexOf('^{2}') + 2);
        assert.ok(subCaret.annoOuter && subCaret.annoInner, '正文加粗分点公式内光标应可见');
        assert.ok(subCaret.sideOuter && subCaret.sideInner, '旁侧预览加粗分点公式内光标应可见');
        assert.ok(subCaret.annoInner.top > supCaret.annoInner.top, '正文公式下标光标应低于上标');
        assert.ok(subCaret.sideInner.top > supCaret.sideInner.top, '旁侧预览公式下标光标应低于上标');
        assert.equal(subCaret.strongCount, 2, '光标进入公式时外层加粗保持完整');
        assert.equal(subCaret.bulletCount, 2, '光标进入公式时外层分点保持完整');

        // 旁侧预览右键反向定位同样精准
        const sidePt = await textPointIn('.latex-live-preview .latex-preview-body', 'ABCDE', 2);
        await page.mouse.click(sidePt.x, sidePt.y, { button: 'right' });
        await page.waitForTimeout(100);
        assert.equal(await page.evaluate(() => els.noteInput.selectionStart), cursorMd.indexOf('ABCDE') + 2);

        // 实时输入 "- " 与换行：幻影光标立即落在分点后、回车后落在下一行
        await page.locator('#note-input').fill('- ');
        await page.waitForTimeout(120);
        const bulletLive = await page.evaluate((sel) => {
            const box = document.querySelector(sel);
            const vc = document.getElementById('virtual-cursor');
            const sideBullet = document.querySelector('.latex-live-preview .md-bullet-item');
            return {
                boxBullets: box.querySelectorAll('.md-bullet-item').length,
                hasSideBullet: !!sideBullet,
                vcVisible: vc && vc.style.display !== 'none',
                vcTop: vc ? vc.getBoundingClientRect().top : -1
            };
        }, boxSel);
        assert.equal(bulletLive.boxBullets, 1);
        assert.equal(bulletLive.hasSideBullet, true);
        assert.equal(bulletLive.vcVisible, true);

        await page.locator('#note-input').fill('- 第一项\n');
        await page.evaluate(() => {
            const len = els.noteInput.value.length;
            els.noteInput.setSelectionRange(len, len);
            els.noteInput.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await page.waitForTimeout(140);
        const afterEnter = await page.evaluate((sel) => {
            const itemRect = document.querySelector(sel + ' .md-bullet-item').getBoundingClientRect();
            const vcRect = document.getElementById('virtual-cursor').getBoundingClientRect();
            return { itemBottom: itemRect.bottom, vcTop: vcRect.top };
        }, boxSel);
        assert.ok(afterEnter.vcTop >= afterEnter.itemBottom - 4, '分点后回车，红光标应落在下一行: ' + JSON.stringify(afterEnter));
        pass('实时幻影光标、分点输入回车、公式内红光标与正文/旁侧右键反向定位全部精准');

        // 5. AI 错别字检查在标题/分点/加粗/斜体文本块与旁侧预览中精准画波浪线
        const typoSrc = '## 经典变幻律\n* **重点** 与 *exampel* 和 $x^2$';
        await page.locator('#note-input').fill(typoSrc);
        await page.waitForTimeout(140);
        await page.locator('#typo-check-btn').click();
        await page.waitForFunction(() => document.querySelectorAll('.text-annotation[data-id="md-box"] .typo-underline').length === 2);
        const typoCheck = await page.evaluate((sel) => {
            const boxMarks = [...document.querySelectorAll(sel + ' .typo-underline')].map(el => ({
                text: el.textContent,
                inHeading: !!el.closest('.md-heading'),
                inEm: !!el.closest('em.md-italic')
            }));
            const sideMarks = [...document.querySelectorAll('.latex-live-preview .typo-underline')].map(el => el.textContent);
            return { boxMarks, sideMarks };
        }, boxSel);
        assert.deepEqual(typoCheck.boxMarks, [
            { text: '变幻律', inHeading: true, inEm: false },
            { text: 'exampel', inHeading: false, inEm: true }
        ]);
        assert.deepEqual(typoCheck.sideMarks, ['变幻律', 'exampel']);
        pass('AI 错别字波浪线精准落在标题与斜体标签内部（正文与旁侧预览同步）');

        // 6. Ctrl+B / Ctrl+I 快捷键全面验证（无选区/切换/去空格/组合粗斜体/多行与分点/不误触速录/原生 Ctrl+Z）
        const noteInput = page.locator('#note-input');
        async function setSel(text, s, e = s) {
            await noteInput.evaluate((ta, { text, s, e }) => {
                ta.focus();
                ta.value = text;
                ta.setSelectionRange(s, e);
                ta.dispatchEvent(new Event('input', { bubbles: true }));
            }, { text, s, e });
        }
        async function readSel() {
            return noteInput.evaluate(ta => ({ v: ta.value, s: ta.selectionStart, e: ta.selectionEnd }));
        }

        // 6a. 无选区插入与二次按键撤销
        await setSel('', 0, 0);
        await page.keyboard.press('Control+b');
        assert.deepEqual(await readSel(), { v: '****', s: 2, e: 2 });
        await page.keyboard.press('Control+b');
        assert.deepEqual(await readSel(), { v: '', s: 0, e: 0 });
        await page.keyboard.press('Control+i');
        assert.deepEqual(await readSel(), { v: '**', s: 1, e: 1 });
        await page.keyboard.press('Control+i');
        assert.deepEqual(await readSel(), { v: '', s: 0, e: 0 });

        // 6b. 选中文本 -> 加粗 -> 叠斜体成粗斜体 -> 去加粗剩斜体 -> 去斜体还原
        await setSel('核心结论', 0, 4);
        await page.keyboard.press('Control+b');
        assert.deepEqual(await readSel(), { v: '**核心结论**', s: 2, e: 6 });
        await page.keyboard.press('Control+i');
        assert.deepEqual(await readSel(), { v: '***核心结论***', s: 3, e: 7 });
        await page.keyboard.press('Control+b');
        assert.deepEqual(await readSel(), { v: '*核心结论*', s: 1, e: 5 });
        await page.keyboard.press('Control+i');
        assert.deepEqual(await readSel(), { v: '核心结论', s: 0, e: 4 });

        // 6c. 选区包含首尾空格时，自动保留空格在标记外
        await setSel('前 重点 后', 1, 5); // " 重点 "
        await page.keyboard.press('Control+b');
        assert.deepEqual(await readSel(), { v: '前 **重点** 后', s: 4, e: 6 });

        // 6d. 多行分点（含 - 与 *）及标题选中加粗再取消（保留前缀）
        const multiLines = '## 章节标题\n- 第一点\n* 第二点';
        await setSel(multiLines, 0, multiLines.length);
        await page.keyboard.press('Control+b');
        assert.equal((await readSel()).v, '## **章节标题**\n- **第一点**\n* **第二点**');
        await page.keyboard.press('Control+b');
        assert.equal((await readSel()).v, multiLines);

        // 6e. 两段独立加粗 "**a** 和 **b**" 不误判为单一加粗拆坏
        const twoBolds = '**a** 和 **b**';
        await setSel(twoBolds, 0, twoBolds.length);
        await page.keyboard.press('Control+b');
        assert.equal((await readSel()).v, '****a** 和 **b****');

        // 6f. 数学公式内按 Ctrl+B 不触发量子速录 ** -> \cdot
        await setSel('$x+y$', 2, 2);
        await page.keyboard.press('Control+b');
        assert.equal((await readSel()).v, '$x****+y$');

        // 6g. 原生 Ctrl+Z 撤销 Ctrl+B
        await setSel('撤销测试', 0, 4);
        await page.keyboard.press('Control+b');
        assert.equal((await readSel()).v, '**撤销测试**');
        await page.keyboard.press('Control+z');
        assert.equal((await readSel()).v, '撤销测试');

        // 保存并关闭批注弹窗
        await page.locator('#save-note-btn').click();
        await page.locator('#close-note-btn').click();
        pass('Ctrl+B / Ctrl+I 快捷键（插入/切换/粗斜体/去空格/多分点/防速录冲突/Ctrl+Z）全部通过');

        // 7. 高亮批注预览弹窗 (#note-preview) 与素材库预览
        await page.evaluate(() => {
            const hl = {
                id: 'hl-md',
                type: 'highlight',
                color: '#fde047',
                rects: [{ x: 0.1, y: 0.5, w: 0.3, h: 0.03 }],
                note: '- **高亮笔记** *斜体* $E=mc^2$'
            };
            state.annotations[1].push(hl);
            openNoteModal(hl, 1, 200, 300, false);
        });
        await page.waitForTimeout(100);
        const notePrevCheck = await page.evaluate(() => ({
            bullets: document.querySelectorAll('#note-preview .md-bullet-item').length,
            strongs: document.querySelectorAll('#note-preview strong.md-bold').length,
            ems: document.querySelectorAll('#note-preview em.md-italic').length,
            katex: document.querySelectorAll('#note-preview .katex').length
        }));
        assert.deepEqual(notePrevCheck, { bullets: 1, strongs: 1, ems: 1, katex: 1 });
        await page.locator('#close-note-btn').click();

        // 素材库渲染
        await page.evaluate(() => {
            state.annotations.snippets = [{ id: 'sn-1', text: '- **素材加粗** *斜体* $a^2$', color: '#111827', timestamp: 'now' }];
            state.sidebarMode = 'snippets';
            renderSnippetsSidebar();
        });
        await page.waitForTimeout(120);
        const snipCheck = await page.evaluate(() => ({
            bullets: document.querySelectorAll('#sidebar-list .md-bullet-item').length,
            strongs: document.querySelectorAll('#sidebar-list strong.md-bold').length,
            ems: document.querySelectorAll('#sidebar-list em.md-italic').length,
            katex: document.querySelectorAll('#sidebar-list .katex').length
        }));
        assert.deepEqual(snipCheck, { bullets: 1, strongs: 1, ems: 1, katex: 1 });
        pass('高亮批注预览弹窗与素材库侧边栏均完整支持 Markdown + KaTeX');

        // 8. 思维导图节点渲染 + 编辑快捷键 Ctrl+B / Ctrl+I + TikZ 混排
        await page.evaluate(() => {
            window.MindMap.toggle(true);
            const root = state.annotations.mindmap.nodes[0];
            root.id = 'mm-md-node';
            root.text = '导图原节点';
            root.children = [];
            window.MindMap.render();
        });
        const card = page.locator('.mm-card[data-id="mm-md-node"]');
        await card.dispatchEvent('dblclick');
        const mmEditor = page.locator('.mm-inline-editor');
        await mmEditor.waitFor();
        await mmEditor.fill('## 定理总结\n* 关键定理\n  - 推论 $x^2$\n```tikz\n\\begin{tikzpicture}\\draw (0,0)--(1,1);\\end{tikzpicture}\n```');
        await mmEditor.evaluate((ta) => {
            const idx = ta.value.indexOf('关键定理');
            ta.focus();
            ta.setSelectionRange(idx, idx + 4);
        });
        await page.keyboard.press('Control+b');
        await mmEditor.evaluate((ta) => {
            const idx = ta.value.indexOf('推论');
            ta.focus();
            ta.setSelectionRange(idx, idx + 2);
        });
        await page.keyboard.press('Control+i');
        const mmDraft = await mmEditor.inputValue();
        assert.ok(mmDraft.includes('* **关键定理**'), '导图 Ctrl+B 生效: ' + mmDraft);
        assert.ok(mmDraft.includes('  - *推论* $x^2$'), '导图 Ctrl+I 生效: ' + mmDraft);
        await page.waitForFunction(() => document.querySelectorAll('.latex-live-preview .md-bullet-item').length === 2);
        await page.keyboard.press('Shift+Enter');
        await page.waitForFunction(() => {
            const img = document.querySelector('.mm-card[data-id="mm-md-node"] .mm-tikz img');
            return img && img.complete && img.naturalWidth > 0;
        });
        const mmCardAudit = await page.evaluate(() => {
            const body = document.querySelector('.mm-card[data-id="mm-md-node"] .mm-card-body');
            return {
                headings: body.querySelectorAll('.md-heading').length,
                bullets: body.querySelectorAll('.md-bullet-item').length,
                strongs: body.querySelectorAll('strong.md-bold').length,
                ems: body.querySelectorAll('em.md-italic').length,
                katex: body.querySelectorAll('.katex').length,
                tikzImgs: body.querySelectorAll('.mm-tikz img').length,
                hasStrayBackticks: body.textContent.includes('```')
            };
        });
        assert.deepEqual(mmCardAudit, { headings: 1, bullets: 2, strongs: 1, ems: 1, katex: 1, tikzImgs: 1, hasStrayBackticks: false });
        await page.evaluate(() => window.MindMap.toggle(false));
        pass('思维导图节点标题/"* "分点/围栏 TikZ/KaTeX 混排及 Ctrl+B/Ctrl+I 快捷键全部通过');

        // 9. AI 对话：有序列表跨段落保持 1./2./3. 编号 + "复制"改名 + 回答/TikZ 拍下按钮自动展开无界草稿并拍入
        await page.route('**/api/chat', async route => {
            const reply = [
                '1. **独立增量性**',
                '',
                '由于一般分布不具备无记忆性，这里有一段解释说明。',
                '',
                '2. **平稳增量性**',
                '',
                '区间 $(s, s+t]$ 一般不同分布。',
                '',
                '3. **总结图示**',
                '',
                '* 第一要点',
                '',
                '```tikz',
                '\\begin{tikzpicture}\\draw[->] (0,0)--(3,0);\\end{tikzpicture}',
                '```'
            ].join('\n');
            const body = 'data: ' + JSON.stringify({ delta: reply }) + '\n\ndata: ' + JSON.stringify({ done: true }) + '\n\n';
            await route.fulfill({ status: 200, contentType: 'text/event-stream', body });
        });
        // 确保测试前无界草稿处于关闭状态
        await page.evaluate(() => {
            if (typeof toggleSidecar === 'function') toggleSidecar(false, true);
            state.annotations[1] = [];
            renderAnnotations(1, true);
        });
        assert.equal(await page.evaluate(() => document.body.classList.contains('show-sidecars')), false);

        await page.click('#deepseek-chat-btn');
        await page.fill('#ds-chat-input', '测试有序列表与拍下');
        await page.click('#ds-chat-send-btn');
        await page.waitForFunction(() => !!document.querySelector('.ds-msg-assistant .ds-tikz-img') && !document.querySelector('#ds-chat-panel.is-streaming'));

        const chatAudit = await page.evaluate(() => {
            const msg = document.querySelector('.ds-msg-assistant');
            const ols = [...msg.querySelectorAll('.ds-content ol')];
            const lis = [...msg.querySelectorAll('.ds-content ol > li')];
            const actionClasses = [...msg.querySelectorAll('.ds-msg-actions > button')].map(b => b.className);
            const copyLabel = msg.querySelector('.ds-message-copy')?.textContent?.trim();
            const tikzBtns = [...msg.querySelectorAll('.ds-tikz-bar > button')].map(b => b.className);
            return {
                olStarts: ols.map(ol => ol.start),
                liValues: lis.map(li => li.value),
                actionClasses,
                copyLabel,
                tikzBtns
            };
        });
        assert.deepEqual(chatAudit.olStarts, [1, 2, 3], '跨段落有序列表编号应保持 1, 2, 3: ' + JSON.stringify(chatAudit));
        assert.deepEqual(chatAudit.liValues, [1, 2, 3]);
        assert.equal(chatAudit.copyLabel, '复制', '按钮文字应改为“复制”');
        assert.equal(chatAudit.actionClasses.length, 4);
        assert.ok(chatAudit.actionClasses[0].includes('ds-message-copy'));
        assert.ok(chatAudit.actionClasses[1].includes('ds-message-stamp'), '拍下按钮应位于复制与修改之间');
        assert.ok(chatAudit.actionClasses[2].includes('ds-msg-edit'));
        assert.ok(chatAudit.actionClasses[3].includes('ds-msg-delete'));
        const stampIdx = chatAudit.tikzBtns.findIndex(c => c.includes('ds-tikz-stamp'));
        const copyIdx = chatAudit.tikzBtns.findIndex(c => c.includes('ds-tikz-copy'));
        assert.ok(stampIdx >= 0 && copyIdx === stampIdx + 1, 'TikZ 拍下按钮应紧邻复制按钮左侧: ' + JSON.stringify(chatAudit.tikzBtns));

        // 点击回答底部拍下按钮：自动展开无界草稿并将完整回答拍入草稿区（x >= 0.98），且围栏 TikZ 直接渲染出图
        await page.locator('.ds-message-stamp').first().click();
        await page.waitForTimeout(200);
        const afterAnswerStamp = await page.evaluate(() => {
            const annos = (state.annotations[1] || []).filter(a => a.type === 'text');
            const box = document.querySelector('.text-annotation.sidecar-only-anno');
            return {
                sidecarOpen: document.body.classList.contains('show-sidecars'),
                count: annos.length,
                x: annos[0]?.x,
                hasBullet: !!box?.querySelector('.md-bullet-item'),
                hasStrong: !!box?.querySelector('strong.md-bold'),
                hasTikzImg: !!box?.querySelector('.ignored-by-katex img'),
                hasStrayBackticks: box ? box.textContent.includes('```') : true,
                btnStamped: document.querySelector('.ds-message-stamp')?.classList.contains('stamped')
            };
        });
        assert.equal(afterAnswerStamp.sidecarOpen, true, '拍下时应自动展开无界草稿本');
        assert.equal(afterAnswerStamp.count, 1);
        assert.ok(afterAnswerStamp.x >= 0.98, '拍入位置应在无界草稿区域: ' + afterAnswerStamp.x);
        assert.equal(afterAnswerStamp.hasBullet, true);
        assert.equal(afterAnswerStamp.hasStrong, true);
        assert.equal(afterAnswerStamp.hasTikzImg, true, '拍入的含 ```tikz 回答应直接命中缓存渲染图形');
        assert.equal(afterAnswerStamp.hasStrayBackticks, false);
        assert.equal(afterAnswerStamp.btnStamped, true);

        // 点击 TikZ 底栏拍下按钮：仅拍入该 TikZ 代码到无界草稿区，且与上一块坐标错开
        await page.locator('.ds-tikz-stamp').first().click();
        await page.waitForTimeout(200);
        const afterTikzStamp = await page.evaluate(() => {
            const annos = (state.annotations[1] || []).filter(a => a.type === 'text');
            const second = annos[1];
            return {
                count: annos.length,
                x: second?.x,
                y: second?.y,
                firstY: annos[0]?.y,
                text: second?.text,
                btnStamped: document.querySelector('.ds-tikz-stamp')?.classList.contains('stamped')
            };
        });
        assert.equal(afterTikzStamp.count, 2);
        assert.ok(afterTikzStamp.x >= 0.98);
        assert.ok(Math.abs(afterTikzStamp.y - afterTikzStamp.firstY) > 0.03, '连续拍下应自动错开位置');
        assert.equal(afterTikzStamp.text, '\\begin{tikzpicture}\\draw[->] (0,0)--(3,0);\\end{tikzpicture}');
        assert.equal(afterTikzStamp.btnStamped, true);
        await page.click('#ds-chat-close-btn');
        pass('AI 对话有序列表编号修复、“复制”改名及回答/TikZ 双拍下自动展开无界草稿全部通过');

        // 10. 无界草稿本手机镜像快照可正常捕获含标题/分点/加粗/斜体的文本块，且像素非空
        await page.evaluate(() => {
            if (typeof toggleSidecar === 'function') toggleSidecar(true, true);
        });
        await seedBox('- **草稿加粗**\n  - *草稿斜体* $x^2$', { x: 1.05, y: 0.12 });
        const snapAudit = await page.evaluate(async () => {
            const url = await window.SidecarHandwriting.captureSnapshot(1, false);
            if (typeof url !== 'string' || !url.startsWith('data:image/')) return { ok: false, dark: 0 };
            const img = await new Promise((resolve, reject) => {
                const im = new Image(); im.onload = () => resolve(im); im.onerror = reject; im.src = url;
            });
            const c = document.createElement('canvas');
            c.width = img.naturalWidth; c.height = img.naturalHeight;
            const ctx = c.getContext('2d');
            ctx.drawImage(img, 0, 0);
            const data = ctx.getImageData(0, 0, c.width, Math.floor(c.height * 0.5)).data;
            let dark = 0;
            for (let i = 0; i < data.length; i += 4) {
                if (data[i] < 160 && data[i + 1] < 160 && data[i + 2] < 220) dark++;
            }
            return { ok: true, dark };
        });
        assert.equal(snapAudit.ok, true);
        assert.ok(snapAudit.dark > 80, '草稿本快照应真实渲染出含 Markdown 的文本像素: ' + JSON.stringify(snapAudit));
        pass('无界草稿本手机镜像快照完整渲染并捕获含 Markdown 的文本块');

        assert.deepEqual(errors, [], '不应有任何运行时错误: ' + JSON.stringify(errors));
        console.log('ALL_ANNOTATION_MARKDOWN_TESTS_PASSED');
    } finally {
        if (browser) await browser.close();
        await new Promise(resolve => server.close(resolve));
    }
})().catch(err => {
    console.error(err);
    process.exitCode = 1;
});
