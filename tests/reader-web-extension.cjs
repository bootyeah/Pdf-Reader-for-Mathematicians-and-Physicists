// Isolated headless Edge with the actual unpacked extension. No saved profile
// or live website. Only a loopback fixture and locally fulfilled pages.
const assert = require('node:assert/strict');
const {randomBytes} = require('node:crypto');
const http = require('node:http');
const path = require('node:path');
const {setTimeout: delay} = require('node:timers/promises');
const {deps} = require('./reader-performance.cjs');
const {chromium} = require(path.join(deps, 'playwright'));
const extension = path.resolve(__dirname, '../tools/reader_web_chat');

async function until(read) {
    const end = Date.now() + 6000;
    while (Date.now() < end) {
        const value = await read();
        if (value) return value;
        await delay(40);
    }
    throw new Error('Timeout: ' + read);
}

function fixture(studio) {
    const controls = studio
        ? '<ms-model-selector><button>Model</button></ms-model-selector><ms-prompt-box><textarea></textarea></ms-prompt-box>'
        : '<button data-test-id="bard-mode-menu-button" onclick="document.querySelector(\'aside\').toggleAttribute(\'hidden\')">Model</button>' +
          '<aside hidden><button data-test-id="bard-mode-option-1">4 Neon</button></aside><div class="ql-editor" contenteditable="true"></div>';
    const copy = '<button aria-label="Copy" onclick="navigator.clipboard.writeText(this.dataset.answer)" data-answer="**complete**">copy</button>';
    const turn = studio
        ? '<ms-chat-turn class="model"><ms-thought-chunk><ms-text-chunk>skip</ms-text-chunk></ms-thought-chunk><ms-text-chunk>complete</ms-text-chunk>' + copy + '</ms-chat-turn>'
        : '<model-response><model-thoughts>skip</model-thoughts><message-content>complete</message-content>' + copy + '</model-response>';
    return '<style>.ql-editor {height:30px}</style>' + controls +
        '<button class="run-button send-button" onclick="document.querySelector(\'main\').hidden=false">send</button>' +
        '<main hidden>' + turn + '</main>';
}

(async () => {
    const results = [];
    const local = http.createServer(async (req, res) => {
        if (req.url === '/api/web-chat/result' && req.method === 'POST') {
            let body = '';
            for await (const data of req) body += data;
            results.push(JSON.parse(body));
            return res.end('{}');
        }
        res.writeHead(200, {'Content-Type': 'text/html'});
        res.end('<button id="deepseek-chat-btn">chat</button>');
    });
    // If an early navigation beats Playwright attaching, never go online.
    local.on('connect', (_, socket) => socket.destroy());
    await new Promise(resolve => local.listen(0, '127.0.0.1', resolve));
    let context;
    try {
        context = await chromium.launchPersistentContext('', {
            executablePath: process.env.READER_TEST_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
            headless: true, viewport: null,
            proxy: {server: 'http://127.0.0.1:' + local.address().port, bypass: '127.0.0.1'},
            ignoreDefaultArgs: ['--disable-extensions'],
            args: ['--headless=new', '--disable-extensions-except=' + extension, '--load-extension=' + extension,
                '--force-device-scale-factor=' + (process.env.READER_TEST_SCALE || '1')]
        });
        const sites = [];
        await context.route('https://**/*', route => {
            const host = new URL(route.request().url()).hostname;
            if (!['gemini.google.com', 'aistudio.google.com'].includes(host) || !route.request().isNavigationRequest()) return route.abort();
            sites.push(host);
            return route.fulfill({contentType: 'text/html', body: fixture(host.startsWith('aistudio'))});
        });
        const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', {timeout: 8000});
        const popups = () => worker.evaluate(async () => (await chrome.windows.getAll({windowTypes: ['popup']})));
        const page = context.pages()[0];
        await page.goto('http://127.0.0.1:' + local.address().port + '/index.html');
        const bounds = await page.evaluate(() => ({right: screen.availLeft + screen.availWidth, bottom: screen.availTop + screen.availHeight}));
        const send = detail => page.evaluate(detail => document.dispatchEvent(new CustomEvent('reader-web-chat', {detail})), detail);
        // tabs.create may start loading before route interception attaches.
        // Hold only the initial model-list URL on the extension's own page.
        await worker.evaluate(() => {
            const create = chrome.tabs.create.bind(chrome.tabs);
            chrome.tabs.create = options => {
                chrome.tabs.create = create;
                self.syncOptions = options;
                return create({...options, url: chrome.runtime.getURL('window.html')});
            };
        });
        const syncId = randomBytes(16).toString('hex');
        await send({op:'start', site:'web:gemini', id:syncId, list:true});
        const listPage = await until(() => context.pages().find(p => p.url().endsWith('window.html')));
        const options = await worker.evaluate(() => self.syncOptions);
        assert.equal(options.active, false);
        assert.equal(options.url, 'https://gemini.google.com/app');
        await listPage.goto(options.url);
        assert.deepEqual(await until(() => results.shift()), {id: syncId, models:['4 Neon']});
        assert.equal((await popups()).length, 0);
        await send({op:'end', id:syncId});
        await until(() => context.pages().length === 1);
        const abortId = randomBytes(16).toString('hex');
        await send({op:'start', site:'web:gemini', id:abortId, mark:abortId, compact:true});
        const opened = await until(() => results.shift());
        assert(opened.opened, opened.error);
        await send({op:'end', id:abortId});
        await until(async () => (await popups()).length === 0);
        assert.equal(sites.length, 1);
        console.log('PASS background model sync and cancel before navigation');
        for (const site of ['web:gemini', 'web:aistudio']) {
            const id = randomBytes(16).toString('hex');
            const mark = randomBytes(16).toString('hex');
            const next = async () => {
                const result = await until(() => results.shift());
                assert.equal(result.id, id);
                assert(!result.error, result.error);
                return result;
            };
            const visited = sites.length;
            await send({op:'start', site, id, mark, compact:true});
            assert.equal((await next()).compact, true);
            const popup = await until(() => context.pages().find(p => p.url().endsWith('#' + mark)));
            await popup.waitForFunction(mark => document.title === 'Reader Chat ' + mark, mark);
            const [win] = await popups();
            assert(!win.focused);
            const scale = Number(process.env.READER_TEST_SCALE || 1);
            assert([1, scale].some(factor => win.left === Math.floor(bounds.right / factor) - 2 &&
                win.top === Math.floor(bounds.bottom / factor) - 2), 'unexpected initial bounds ' + JSON.stringify(win));
            assert(win.width < 250 && win.height < 200);
            assert.equal(sites.length, visited);
            // Emulate the native resize in a headless desktop.
            await worker.evaluate(id => chrome.windows.update(id, {left: 0, top: 0, width: 200, height: 150}), win.id);
            await send({op:'prepare', id, model:'', level:'', prompt:'', text:'test', files:[]});
            assert.equal((await next()).sent, true);
            assert.equal(sites.length, visited + 1);
            await send({op:'snapshot', id});
            assert.equal((await next()).text, 'complete');
            await send({op:'copy', id});
            assert.equal((await next()).copied, '**complete**');
            if (site === 'web:aistudio') {
                await popup.close();
                assert.match((await until(() => results.shift())).error, /窗口已关闭/);
            }
            await send({op:'end', id});
            await until(async () => (await popups()).length === 0);
            await until(() => context.pages().length === 1);
            console.log('PASS', site, 'corner before navigation, prepare, answer, Markdown and cleanup');
        }
    } finally {
        if (context) await context.close();
        await new Promise(resolve => local.close(resolve));
    }
})().catch(err => { console.error(err); process.exitCode = 1; });
