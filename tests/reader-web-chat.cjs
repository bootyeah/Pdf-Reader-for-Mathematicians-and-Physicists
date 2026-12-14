// Real reader UI, scripted extension + SSE, no website or user account access.
const assert = require('node:assert/strict');
const path = require('node:path');
const { startServer, deps, resultsDir } = require('./reader-performance.cjs');
const { chromium } = require(path.join(deps, 'playwright'));

(async () => {
    const server = await startServer({});
    let browser;
    try {
        browser = await chromium.launch({executablePath: process.env.READER_TEST_BROWSER ||
            'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true});
        const page = await browser.newPage({viewport: {width: 1280, height: 860}});
        const errors = [], requests = [];
        page.on('pageerror', e => errors.push(e.message));
        await page.route('**/api/ai-config', route => route.fulfill({json: {
            model: 'local-api', models: ['second-api'], thinking: 'disabled', revision: '1',
            web_chat: [{id: 'web:gemini', label: 'Gemini 网页版'}, {id: 'web:aistudio', label: 'Google AI Studio'}]
        }}));
        await page.route('**/api/web-chat', route => {
            const site = route.request().postDataJSON().model;
            const models = site === 'web:gemini' ? ['自动', '4 Neon'] : ['gemini-3.8-flash'];
            return route.fulfill({contentType: 'text/event-stream', body: 'data: ' + JSON.stringify({web_models: models, done: true}) + '\n\n'});
        });
        await page.route('**/api/render-tikz', route => route.fulfill({
            body: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="120" height="30"><path d="M0 0L120 30" stroke="blue"/></svg>').toString('base64')
        }));
        await page.exposeFunction('recordWebRequest', body => { requests.push(body); });
        await page.addInitScript(() => {
            document.addEventListener('DOMContentLoaded', () => {
                document.documentElement.dataset.webChatExtension = '1';
                document.documentElement.dataset.webChatVersion = '1.4.0';
            });
            const native = window.fetch.bind(window);
            window.calls = [];
            window.bridgeEvents = [];
            document.addEventListener('reader-web-chat', event => {
                window.calls.push(event.detail.op);
                window.bridgeEvents.push(event.detail);
            });
            window.fetch = (input, init) => {
                if (input === '/api/web-chat' && window.pauseSync) {
                    return new Promise((resolve, reject) => {
                        init.signal.addEventListener('abort', () => {
                            window.cancelCount = (window.cancelCount || 0) + 1;
                            reject(new DOMException('Sync cancelled', 'AbortError'));
                        });
                    });
                }
                if (input !== '/api/chat') return native(input, init);
                window.recordWebRequest(JSON.parse(init.body));
                return Promise.resolve(new Response(new ReadableStream({start(controller) {
                    window.emit = obj => controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(obj) + '\n\n'));
                    window.finish = () => controller.close();
                    init.signal.addEventListener('abort', () => controller.error(new DOMException('Stopped', 'AbortError')));
                    window.emit({bridge: {op: 'start', id: '1234'}});
                    window.emit({status: '等待网页回答…'});
                }})));
            };
        });
        const open = async () => {
            await page.goto('http://127.0.0.1:' + server.address().port + '/index.html');
            await page.click('#deepseek-chat-btn');
            await page.waitForSelector('[data-model="web:gemini"]', {state: 'attached'});
        };
        const select = async id => {
            await page.click('#ds-chat-model-btn');
            await page.click('[data-model="' + id + '"]');
            await page.waitForFunction(() => !document.querySelector('#ds-web-sync').classList.contains('is-syncing'));
        };
        const start = async text => {
            await page.fill('#ds-chat-input', text);
            await page.click('#ds-chat-send-btn');
            await page.getByText('等待网页回答…').waitFor();
        };
        const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem('pdf_reader_deepseek_chat_state')));
        await open();
        assert(await page.locator('#ds-web-bar').isHidden());
        await select('web:aistudio');
        await page.selectOption('#ds-web-model', 'gemini-3.8-flash');
        await page.selectOption('#ds-web-thinking', 'medium');
        assert.equal(await page.locator('#ds-web-model option:checked').textContent(), 'Gemini 3.8 Flash');
        assert(await page.locator('#ds-chat-thinking-btn').isHidden());
        await start('画图');
        assert.deepEqual(requests.at(-1).web_chat, {model: 'gemini-3.8-flash', thinking: 'medium'});
        assert(!Object.hasOwn(requests.at(-1), 'thinking'));
        await page.evaluate(() => window.emit({delta: '旧草稿'}));
        await page.getByText('旧草稿').waitFor();
        const src = '```tikz\n\\begin{tikzpicture}\n\\draw (0,0)--(1,1);\n\\end{tikzpicture}\n```';
        const answer = '公式 $x^2$\n' + src + '\n图后最后一行';
        await page.evaluate(text => {
            window.emit({snapshot: '修订中'});
            window.emit({snapshot: text, done: true});
            window.finish();
        }, answer);
        await page.waitForSelector('.ds-tikz-img');
        await page.waitForSelector('.ds-math-rendered');
        assert.deepEqual(await page.evaluate(() => window.calls), ['start', 'end']);
        assert.equal((await stored()).history.at(-1).content, answer);
        assert(!/旧草稿|修订中/.test(await page.textContent('#ds-chat-body')));
        if (process.env.READER_TEST_ARTIFACTS === '1') {
            await page.waitForFunction(() => !document.querySelector('#ds-web-sync').classList.contains('is-synced'));
            await page.locator('#ds-chat-panel').screenshot({path: path.join(resultsDir, 'reader-web-chat.png')});
        }
        await page.evaluate(() => {
            document.querySelector('#ds-chat-panel').style.width = '300px';
            document.body.classList.add('eye-protection-mode');
        });
        const sizes = await page.evaluate(() => {
            const bar = document.querySelector('#ds-web-bar');
            return [bar.clientWidth, bar.scrollWidth, ...Array.from(bar.querySelectorAll('select,button'),
                el => Math.round(el.getBoundingClientRect().top))];
        });
        assert.equal(sizes[0], sizes[1]);
        assert(Math.max(...sizes.slice(2)) - Math.min(...sizes.slice(2)) <= 2);
        if (process.env.READER_TEST_ARTIFACTS === '1') {
            await page.locator('#ds-chat-panel').screenshot({path: path.join(resultsDir, 'reader-web-chat-small.png')});
        }
        await page.evaluate(() => {
            document.querySelector('#ds-chat-panel').style.width = '430px';
            document.body.classList.remove('eye-protection-mode');
            window.pauseSync = true;
        });
        await page.click('#ds-web-sync');
        assert(await page.isDisabled('#ds-web-model'));
        assert(await page.isEnabled('#ds-web-sync'));
        await page.click('#ds-web-sync');
        assert(await page.isEnabled('#ds-web-model'));
        await page.click('#ds-web-sync');
        await select('local-api');
        assert.equal(await page.evaluate(() => window.cancelCount), 2);
        assert(await page.locator('#ds-web-bar').isHidden());
        await select('web:aistudio');
        assert.equal(await page.inputValue('#ds-web-thinking'), 'medium');
        assert.equal(await page.textContent('#ds-web-notice'), '');
        console.log('PASS compact toolbar, eye-protection theme, sync cancellation and provider switch');
        console.log('PASS web selectors, status, snapshot rewrite, Markdown, math and TikZ');
        await open();
        assert.equal(await page.inputValue('#ds-web-model'), 'gemini-3.8-flash');
        assert.equal(await page.inputValue('#ds-web-thinking'), 'medium');
        await select('web:gemini');
        await page.selectOption('#ds-web-model', '4 Neon');
        await page.selectOption('#ds-web-thinking', 'high');
        await start('继续');
        assert.equal(requests.at(-1).messages.at(-2).content, answer);
        assert.deepEqual(requests.at(-1).web_chat, {model: '4 Neon', thinking: 'high'});
        await page.evaluate(() => window.emit({snapshot: '半截回答'}));
        await page.click('#ds-chat-stop-btn');
        await page.getByText('已停止生成').waitFor();
        assert.equal((await stored()).history.filter(m => m.role === 'assistant').length, 1);
        assert.deepEqual(await page.evaluate(() => window.calls), ['start', 'end']);
        await select('local-api');
        assert(await page.locator('#ds-web-bar').isHidden());
        assert(await page.locator('#ds-chat-thinking-btn').isVisible());
        assert.equal((await page.evaluate(() => window.calls)).at(-1), 'release');
        await select('web:aistudio');
        assert.equal(await page.inputValue('#ds-web-thinking'), 'medium');
        await page.evaluate(() => { document.documentElement.dataset.webChatVersion = '1.2.0'; });
        await page.fill('#ds-chat-input', '旧扩展版本');
        await page.click('#ds-chat-send-btn');
        await page.locator('.dict-error').filter({hasText: '重新加载'}).waitFor();
        await page.evaluate(() => delete document.documentElement.dataset.webChatExtension);
        await page.fill('#ds-chat-input', '缺少扩展');
        await page.click('#ds-chat-send-btn');
        await page.locator('.dict-error').filter({hasText: 'tools/reader_web_chat'}).waitFor();
        assert.equal(requests.length, 2);
        assert.deepEqual(errors, []);
        console.log('PASS restored choices, cross-provider history, stop, warm release, version check, missing extension and API mode');
    } finally {
        if (browser) await browser.close();
        await new Promise(resolve => server.close(resolve));
    }
})().catch(e => { console.error(e); process.exitCode = 1; });
