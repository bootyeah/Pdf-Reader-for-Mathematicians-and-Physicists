import os
import re
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


class TestOutlineCollapseUI(unittest.TestCase):
    def test_static_outline_markup_and_styles(self):
        index_html = (ROOT / "static/index.html").read_text(encoding="utf-8")
        panel_match = re.search(
            r'<div id="outline-panel".*?<!-- 目录列表容器 -->',
            index_html,
            re.S,
        )
        self.assertIsNotNone(panel_match, "#outline-panel header block must exist in static/index.html")
        header_html = panel_match.group(0)

        self.assertIn('id="outline-locate-current-page"', header_html)
        self.assertIn('id="outline-toggle-all-btn"', header_html)
        self.assertIn('id="close-outline-btn"', header_html)
        self.assertLess(
            header_html.index("目录"),
            header_html.index('id="outline-toggle-all-btn"'),
            "#outline-toggle-all-btn must be placed to the right of 目录",
        )

        style_css = (ROOT / "static/css/style.css").read_text(encoding="utf-8")
        for selector in (
            ".outline-toggle-all-btn",
            ".outline-branch-toggle",
            ".outline-branch-caret",
            ".outline-branch-spacer",
            ".outline-branch-children",
            ".outline-branch.is-collapsed.has-active-descendant > .outline-item",
            "body.eye-protection-mode .outline-toggle-all-btn:hover",
        ):
            self.assertIn(selector, style_css)

        outline_js = (ROOT / "static/js/outline-search.js").read_text(encoding="utf-8")
        self.assertRegex(
            outline_js,
            r"        const locateCurrentOutlineButton[\s\S]*?(?=        // 2\. 状态开关)",
            "Preserve legacy cache-regression slice boundary in outline-search.js",
        )

    def _find_edge(self) -> Path:
        for candidate in (
            Path(r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"),
            Path(r"C:\Program Files\Microsoft\Edge\Application\msedge.exe"),
        ):
            if candidate.exists():
                return candidate
        self.skipTest("Microsoft Edge not found for headless browser verification")

    def _run_edge_script(self, html_source: str, script_body: str, expected_title: str):
        edge_path = self._find_edge()
        base_tag = f'<base href="{(ROOT / "static").as_uri()}/">'
        patched_html = html_source.replace("<head>", "<head>" + base_tag, 1).replace(
            "</body>", script_body + "</body>", 1
        )
        with tempfile.NamedTemporaryFile(suffix=".html", delete=False, mode="w", encoding="utf-8") as f:
            f.write(patched_html)
            temp_path = f.name

        try:
            cmd = [
                str(edge_path),
                "--headless=new",
                "--disable-gpu",
                "--window-size=1440,920",
                "--virtual-time-budget=4000",
                "--dump-dom",
                temp_path,
            ]
            res = subprocess.run(cmd, capture_output=True, timeout=25)
            stdout = res.stdout.decode("utf-8", errors="replace")
            m = re.search(r"<title>(.*?)</title>", stdout, re.S)
            self.assertIsNotNone(m, "Headless browser did not produce a <title>")
            self.assertEqual(m.group(1), expected_title)
        finally:
            try:
                os.unlink(temp_path)
            except OSError:
                pass

    def test_outline_collapse_runtime_behavior(self):
        index_html = (ROOT / "static/index.html").read_text(encoding="utf-8")
        test_script = r"""
<script>
window.addEventListener('load', () => {
    setTimeout(async () => {
        try {
            function assert(cond, msg) {
                if (!cond) throw new Error(msg);
            }

            const panel = document.getElementById('outline-panel');
            const toggleAllBtn = document.getElementById('outline-toggle-all-btn');
            const locateBtn = document.getElementById('outline-locate-current-page');
            const content = document.getElementById('outline-content');
            assert(panel && toggleAllBtn && locateBtn && content, 'Required outline elements must exist');

            // Mock a minimal pdfDoc with destinations so outline page mapping works deterministically
            const destToPage = {
                ch0: 0,
                sec01: 1,
                sec01a: 1,
                sec01b: 2,
                sec02: 3,
                sec02a: 4,
                ch1: 9,
                sec11: 10,
                ref: 19,
                app1: 24,
            };
            const navigatedDests = [];
            state.loadToken = 1;
            state.pdfDoc = {
                numPages: 30,
                getDestination: async (name) => [destToPage[name] ?? 0, { name: 'Fit' }],
                getPageIndex: async (ref) => Number(ref) || 0,
            };
            state.pageDimensions = Array.from({ length: 30 }, () => ({ width: 600, height: 800 }));
            window.navigateToDestination = (dest) => { navigatedDests.push(dest); };

            const sampleOutline = [
                {
                    title: '第0章 概述',
                    dest: 'ch0',
                    items: [
                        {
                            title: '课程信息',
                            dest: 'sec01',
                            items: [
                                { title: '教师与课程安排', dest: 'sec01a', items: [] },
                                { title: '教材与参考书目', dest: 'sec01b', items: [] },
                            ],
                        },
                        {
                            title: '概率论发展简介',
                            dest: 'sec02',
                            items: [
                                { title: '17 世纪的概率论', dest: 'sec02a', items: [] },
                            ],
                        },
                    ],
                },
                {
                    title: '第1章 随机事件',
                    dest: 'ch1',
                    items: [
                        { title: '1.1 随机试验', dest: 'sec11', items: [] },
                    ],
                },
                {
                    title: '参考文献',
                    dest: 'ref',
                    items: [],
                },
                {
                    title: '附录（无目标页）',
                    dest: null,
                    items: [
                        { title: '附录 A 常用分布', dest: 'app1', items: [] },
                    ],
                },
            ];

            await renderOutline(sampleOutline, content, 0, state.pdfDoc, state.loadToken);
            // Let async outline destination batch finish
            await new Promise(resolve => setTimeout(resolve, 60));

            // Open outline panel without CSS transition delay
            panel.style.transition = 'none';
            els.outlineTriggerBtn.classList.remove('hidden');
            toggleOutline(true);
            void panel.offsetHeight;

            // 1. Toggle-all button visible and located to the right of "目录"
            assert(!toggleAllBtn.classList.contains('hidden'), 'Toggle-all button must be visible for multi-level outline');
            assert(toggleAllBtn.dataset.state === 'collapsed', 'Initial toggle-all state must be collapsed');
            assert(toggleAllBtn.getAttribute('aria-expanded') === 'false', 'Initial aria-expanded must be false');
            assert(toggleAllBtn.title === '全部展开', 'Initial title must be 全部展开');
            assert(toggleAllBtn.querySelector('i.ph-caret-double-down') !== null, 'Collapsed state should show double-down caret');

            const headerSpan = toggleAllBtn.parentElement;
            const locateRect = locateBtn.getBoundingClientRect();
            const toggleAllRect = toggleAllBtn.getBoundingClientRect();
            const closeRect = document.getElementById('close-outline-btn').getBoundingClientRect();
            assert(toggleAllRect.width > 0 && toggleAllRect.height > 0, 'Toggle-all button must have visible box');
            assert(toggleAllRect.left > locateRect.right, 'Toggle-all button must sit to the right of locate button and 目录');
            assert(toggleAllRect.right < closeRect.left, 'Toggle-all button must stay left of close button');
            assert(headerSpan.textContent.includes('目录'), 'Header title must still include 目录');

            // 2. Default collapsed: only top-level items visible, NO sub-level fold buttons
            const branches = Array.from(content.querySelectorAll(':scope > ul > li.outline-branch'));
            assert(branches.length === 3, `Expected 3 collapsible top-level branches, got ${branches.length}`);
            const allToggleBtns = content.querySelectorAll('.outline-branch-toggle');
            assert(allToggleBtns.length === 3, `Only top-level branches may have toggle buttons, got ${allToggleBtns.length}`);

            const findItemByTitle = (title) => Array.from(content.querySelectorAll('.outline-item'))
                .find(el => el.textContent.trim() === title);

            const ch0Item = findItemByTitle('第0章 概述');
            const sec01Item = findItemByTitle('课程信息');
            const sec01aItem = findItemByTitle('教师与课程安排');
            const sec02aItem = findItemByTitle('17 世纪的概率论');
            const ch1Item = findItemByTitle('第1章 随机事件');
            const sec11Item = findItemByTitle('1.1 随机试验');
            const refItem = findItemByTitle('参考文献');
            const appItem = findItemByTitle('附录（无目标页）');
            const app1Item = findItemByTitle('附录 A 常用分布');
            assert(ch0Item && sec01Item && sec01aItem && sec02aItem && ch1Item && sec11Item && refItem && appItem && app1Item,
                'All outline items must exist in DOM with exact textContent');

            // Verify exact textContent without icon noise (important for reader-data-integrity.cjs)
            assert(ch0Item.textContent === '第0章 概述', `Unexpected ch0 textContent: ${JSON.stringify(ch0Item.textContent)}`);
            assert(sec01Item.textContent === '课程信息', `Unexpected sec01 textContent: ${JSON.stringify(sec01Item.textContent)}`);

            // Verify default collapsed visibility
            assert(ch0Item.getBoundingClientRect().height > 0, 'Top-level 第0章 must be visible');
            assert(ch1Item.getBoundingClientRect().height > 0, 'Top-level 第1章 must be visible');
            assert(refItem.getBoundingClientRect().height > 0, 'Top-level leaf 参考文献 must be visible');
            assert(sec01Item.getBoundingClientRect().height === 0, 'Level-1 课程信息 must be hidden by default');
            assert(sec01aItem.getBoundingClientRect().height === 0, 'Level-2 教师与课程安排 must be hidden by default');
            assert(sec11Item.getBoundingClientRect().height === 0, 'Level-1 1.1 随机试验 must be hidden by default');

            // Verify leaf top-level title aligns horizontally with collapsible top-level title
            const ch0TextLeft = ch0Item.querySelector('span.truncate').getBoundingClientRect().left;
            const refTextLeft = refItem.querySelector('span.truncate').getBoundingClientRect().left;
            assert(Math.abs(ch0TextLeft - refTextLeft) <= 1,
                `Leaf top-level title should align with collapsible title: ch0=${ch0TextLeft}, ref=${refTextLeft}`);

            // 3. Individual toggle expands all deeper levels of 第0章 without affecting 第1章 or closing panel
            const ch0Toggle = ch0Item.querySelector('.outline-branch-toggle');
            ch0Toggle.click();
            assert(state.isOutlineOpen === true, 'Clicking branch toggle must NOT close outline panel');
            assert(navigatedDests.length === 0, 'Clicking branch toggle must NOT navigate');
            assert(ch0Toggle.getAttribute('aria-expanded') === 'true', 'ch0 toggle aria-expanded must become true');
            assert(sec01Item.getBoundingClientRect().height > 0, 'Level-1 课程信息 must be visible after expanding 第0章');
            assert(sec01aItem.getBoundingClientRect().height > 0, 'Level-2 教师与课程安排 must also be visible immediately');
            assert(sec02aItem.getBoundingClientRect().height > 0, 'Level-2 17 世纪的概率论 must be visible immediately');
            assert(sec11Item.getBoundingClientRect().height === 0, 'Other top-level branch 第1章 must remain collapsed');
            assert(toggleAllBtn.dataset.state === 'collapsed', 'Partially expanded state keeps toggle-all as collapsed/全部展开');

            // Toggle 第0章 back to collapsed
            ch0Toggle.click();
            assert(ch0Toggle.getAttribute('aria-expanded') === 'false', 'ch0 toggle aria-expanded must return to false');
            assert(sec01Item.getBoundingClientRect().height === 0, 'Level-1 课程信息 must hide again');
            assert(sec01aItem.getBoundingClientRect().height === 0, 'Level-2 教师与课程安排 must hide again');

            // 4. Clicking a destination-less top-level branch title toggles it without closing
            appItem.click();
            assert(state.isOutlineOpen === true, 'Clicking dest-less branch title must keep panel open');
            assert(app1Item.getBoundingClientRect().height > 0, 'Clicking dest-less branch title must expand its children');
            appItem.click();
            assert(app1Item.getBoundingClientRect().height === 0, 'Second click on dest-less branch title collapses it');

            // 5. Clicking a top-level item WITH dest navigates and closes panel
            ch1Item.click();
            assert(navigatedDests.length === 1 && navigatedDests[0] === 'ch1', 'Clicking chapter title should navigate to its dest');
            assert(state.isOutlineOpen === false, 'Navigating from chapter title should close outline panel');
            assert(sec11Item.getBoundingClientRect().height === 0, 'Navigating should not expand collapsed chapter');

            // Re-open panel for toggle-all tests
            toggleOutline(true);
            void panel.offsetHeight;

            // 6. Toggle-all button expands all, then collapses all
            toggleAllBtn.click();
            assert(toggleAllBtn.dataset.state === 'expanded', 'Toggle-all should switch to expanded');
            assert(toggleAllBtn.getAttribute('aria-expanded') === 'true', 'Toggle-all aria-expanded should be true');
            assert(toggleAllBtn.title === '全部收起', 'Toggle-all title should be 全部收起');
            assert(toggleAllBtn.querySelector('i.ph-caret-double-up') !== null, 'Expanded state should show double-up caret');
            assert(sec01aItem.getBoundingClientRect().height > 0, 'All descendants of 第0章 visible after expand all');
            assert(sec11Item.getBoundingClientRect().height > 0, 'All descendants of 第1章 visible after expand all');
            assert(app1Item.getBoundingClientRect().height > 0, 'All descendants of 附录 visible after expand all');

            // Collapsing one branch flips toggle-all back to 全部展开
            ch0Toggle.click();
            assert(toggleAllBtn.dataset.state === 'collapsed', 'Collapsing one branch must switch toggle-all back to collapsed');
            // Re-expanding that last branch flips toggle-all back to 全部收起
            ch0Toggle.click();
            assert(toggleAllBtn.dataset.state === 'expanded', 'Manually expanding all branches must sync toggle-all to expanded');

            // Click toggle-all to collapse all
            toggleAllBtn.click();
            assert(toggleAllBtn.dataset.state === 'collapsed', 'Toggle-all click collapses everything');
            assert(sec01aItem.getBoundingClientRect().height === 0, '第0章 descendants hidden after collapse all');
            assert(sec11Item.getBoundingClientRect().height === 0, '第1章 descendants hidden after collapse all');
            assert(app1Item.getBoundingClientRect().height === 0, '附录 descendants hidden after collapse all');

            // 7. Active ancestor highlighting while collapsed & auto-expand on locate-current-page
            ch0Item.style.transition = 'none';
            state.currentPhysicalPage = 5; // maps to sec02a ('17 世纪的概率论', page 5)
            updateCurrentOutline(true);
            void ch0Item.offsetHeight;
            assert(document.querySelector('.active-outline') === sec02aItem, 'Exact level-2 item must receive .active-outline');
            assert(sec02aItem.getBoundingClientRect().height === 0, 'Passive updateCurrentOutline must NOT auto-expand collapsed chapter');
            assert(branches[0].classList.contains('has-active-descendant'), 'Collapsed parent branch must have .has-active-descendant');
            const collapsedBorder = getComputedStyle(ch0Item).borderLeftColor;
            assert(collapsedBorder === 'rgb(34, 197, 94)', `Collapsed active ancestor should show green border, got ${collapsedBorder}`);

            // Clicking locate-current-page should expand 第0章 to reveal sec02a
            const origUpdateHud = window.updateHUDAndOutline;
            window.updateHUDAndOutline = () => { state.currentPhysicalPage = 5; };
            locateBtn.click();
            window.updateHUDAndOutline = origUpdateHud;
            void ch0Item.offsetHeight;
            assert(ch0Toggle.getAttribute('aria-expanded') === 'true', 'Locate current page must expand the active collapsed chapter');
            assert(sec02aItem.getBoundingClientRect().height > 0, 'Active level-2 item must become visible after locate click');
            assert(sec11Item.getBoundingClientRect().height === 0, 'Non-active chapters must stay collapsed after locate click');
            assert(getComputedStyle(ch0Item).borderLeftWidth === '0px', 'Expanded ancestor row should yield highlight to active child');

            // 8. Eye-protection mode styling check
            document.body.classList.add('eye-protection-mode');
            assert(getComputedStyle(panel).backgroundColor !== 'rgba(0, 0, 0, 0)', 'Panel background remains opaque in eye-protection mode');
            assert(toggleAllBtn.getBoundingClientRect().width > 0, 'Toggle-all button stays visible in eye-protection mode');
            document.body.classList.remove('eye-protection-mode');

            // 9. Flat single-level outline hides toggle-all button and has no branch toggles or spacers
            await renderOutline([
                { title: '封面', dest: 'ch0', items: [] },
                { title: '正文', dest: 'ch1', items: [] },
            ], content, 0, state.pdfDoc, state.loadToken);
            assert(toggleAllBtn.classList.contains('hidden'), 'Flat outline must hide toggle-all button');
            assert(content.querySelectorAll('.outline-branch-toggle').length === 0, 'Flat outline must not render branch toggles');
            assert(content.querySelectorAll('.outline-branch-spacer').length === 0, 'Flat outline must not render spacers');

            // 10. Resetting outline clears branches and hides button
            await renderOutline(sampleOutline, content, 0, state.pdfDoc, state.loadToken);
            assert(!toggleAllBtn.classList.contains('hidden'), 'Multi-level outline restores toggle-all button');
            resetOutlineBranches();
            assert(toggleAllBtn.classList.contains('hidden'), 'resetOutlineBranches must hide toggle-all button');

            document.title = 'OUTLINE_COLLAPSE_OK';
        } catch (err) {
            document.title = 'OUTLINE_COLLAPSE_ERR: ' + (err && err.stack ? err.stack : err);
        }
    }, 100);
});
</script>
"""
        self._run_edge_script(index_html, test_script, "OUTLINE_COLLAPSE_OK")

    def test_legacy_cached_html_without_new_outline_buttons_still_works(self):
        index_html = (ROOT / "static/index.html").read_text(encoding="utf-8")
        legacy_html = re.sub(
            r'<button\s+id="outline-locate-current-page"[\s\S]*?</button>',
            "",
            index_html,
        )
        legacy_html = re.sub(
            r'<button\s+id="outline-toggle-all-btn"[\s\S]*?</button>',
            "",
            legacy_html,
        )
        self.assertNotIn('id="outline-toggle-all-btn"', legacy_html)

        test_script = r"""
<script>
const bootErrors = [];
window.addEventListener('error', (e) => bootErrors.push(e.message));
window.addEventListener('load', () => {
    setTimeout(async () => {
        try {
            if (bootErrors.length) throw new Error('Boot errors: ' + bootErrors.join('; '));
            state.loadToken = 1;
            state.pdfDoc = {
                numPages: 5,
                getDestination: async () => [0, { name: 'Fit' }],
                getPageIndex: async () => 0,
            };
            await renderOutline([
                { title: 'Chapter 1', dest: 'c1', items: [{ title: 'Section 1.1', dest: 's1', items: [] }] },
            ], els.outlineContent, 0, state.pdfDoc, state.loadToken);
            const toggleBtn = els.outlineContent.querySelector('.outline-branch-toggle');
            if (!toggleBtn) throw new Error('Branch toggle button should still render on legacy HTML');
            toggleBtn.click();
            if (toggleBtn.getAttribute('aria-expanded') !== 'true') {
                throw new Error('Branch toggle should still expand on legacy HTML');
            }
            document.title = 'LEGACY_OUTLINE_OK';
        } catch (err) {
            document.title = 'LEGACY_OUTLINE_ERR: ' + (err && err.stack ? err.stack : err);
        }
    }, 100);
});
</script>
"""
        self._run_edge_script(legacy_html, test_script, "LEGACY_OUTLINE_OK")


if __name__ == "__main__":
    unittest.main()
