"""真实 HTTP + 本地假视觉接口；不读取用户密钥、不调用外网模型。"""
import base64
import io
import json
import os
import sys
import threading
import tempfile
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request
from copy import deepcopy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import formula_bridge as bridge
import server
from server import PDFReaderHandler
from airtex import core, web
from tex import latex_ocr
from PIL import Image


class Upstream(BaseHTTPRequestHandler):
    requests = []
    auths = []
    reply = '```latex\n\\[x^2+y^2=1\\]\n```'
    def log_message(self, *_):
        pass
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        self.requests.append(body)
        self.auths.append(self.headers.get('Authorization', ''))
        overloaded = body['model'] == 'busy-model'
        data = ({'error': {'code': '1305', 'message': 'busy'}} if overloaded else
                {'model': body['model'], 'choices': [{'message': {'content': self.reply}}]})
        raw = json.dumps(data).encode()
        self.send_response(429 if overloaded else 200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)


class QuietReader(PDFReaderHandler):
    access_logs = []
    def log_message(self, *_):
        self.access_logs.append(_)


class FormulaTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # This suite tests legacy constants, independently of the user's manager settings.
        cls.config_dir = tempfile.TemporaryDirectory(prefix='formula-legacy-test-')
        cls.config_env = patch.dict(os.environ, {'PDF_READER_API_CONFIG': str(Path(cls.config_dir.name) / 'absent.json')})
        cls.config_env.start()
        cls.upstream = ThreadingHTTPServer(('127.0.0.1', 0), Upstream)
        cls.reader = ThreadingHTTPServer(('127.0.0.1', 0), QuietReader)
        for server in (cls.upstream, cls.reader):
            threading.Thread(target=server.serve_forever, daemon=True).start()
        cls.origin = 'http://127.0.0.1:%d' % cls.reader.server_port
        def config(kind):
            cfg = dict(latex_ocr.DEFAULT_CONFIG if kind == 'image' else core.DEFAULT_CONFIG)
            cfg.update(api_key='test-only', base_url='http://127.0.0.1:%d' % cls.upstream.server_port,
                       model='busy-model', fallback_model='test-fallback', debug_keep_png=False)
            return cfg
        cls.patches = [patch.object(bridge, '_config', config), patch.object(core, 'get_lan_ips', return_value=['127.0.0.1']),
                       patch.object(core, 'log'), patch.object(web, 'log'), patch.object(latex_ocr, 'log')]
        for p in cls.patches:
            p.start()
        buf = io.BytesIO()
        Image.new('RGB', (200, 80), 'white').save(buf, 'PNG')
        cls.image = 'data:image/png;base64,' + base64.b64encode(buf.getvalue()).decode()
        cls.doc = {'w': 400, 'h': 200, 'strokes': [{'k': 'pen', 'w': 4, 'p': [[10, 10], [100, 100]]}]}

    @classmethod
    def tearDownClass(cls):
        for sid in list(bridge._sessions):
            bridge._close(sid)
        for p in cls.patches:
            p.stop()
        for server in (cls.upstream, cls.reader):
            server.shutdown()
            server.server_close()
        cls.config_env.stop()
        cls.config_dir.cleanup()

    def request(self, url, data=None, headers=None):
        headers = headers or {}
        if data is not None:
            data = json.dumps(data).encode()
            headers.setdefault('Content-Type', 'application/json')
        req = urllib.request.Request(url, data=data, headers=headers)
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        try:
            resp = opener.open(req, timeout=10)
        except urllib.error.HTTPError as error:
            resp = error
        with resp:
            body = resp.read()
            return resp.status, json.loads(body) if 'application/json' in resp.headers.get('Content-Type', '') else body

    def post(self, path, data):
        return self.request(self.origin + '/api/formula/' + path, data)

    def test_image_uses_tex_and_fallback(self):
        status, data = self.post('recognize', {'kind': 'image', 'image': self.image})
        self.assertEqual(status, 200)
        self.assertEqual(data['latex'], '$$x^2+y^2=1$$')
        self.assertEqual(data['model'], 'test-fallback')
        self.assertEqual([r['model'] for r in Upstream.requests[-2:]], ['busy-model', 'test-fallback'])
        self.assertNotIn('test-only', json.dumps(data))

    def test_handwriting_rasterizes_and_uses_airtex(self):
        status, data = self.post('recognize', {'kind': 'handwriting', 'doc': self.doc})
        self.assertEqual(status, 200)
        self.assertEqual(data['latex'], '$$x^2+y^2=1$$')
        self.assertIn('鼠标手写', Upstream.requests[-1]['messages'][0]['content'][0]['text'])
        status, data = self.post('recognize', {'kind': 'handwriting', 'doc': {}})
        self.assertFalse(data['ok'])
        self.assertTrue(data['empty'])

    def phone_pair(self, **extra):
        """开一个手机配对会话，返回 (手机页地址前缀, token, 会话号)。"""
        _, session = self.post('phone', dict({'action': 'start'}, **extra))
        parsed = urllib.parse.urlsplit(session['urls'][0])
        return ('%s://%s' % (parsed.scheme, parsed.netloc),
                urllib.parse.parse_qs(parsed.query)['t'][0], session['session'])

    def test_successful_state_polls_are_quiet_but_operations_and_errors_are_logged(self):
        QuietReader.access_logs.clear()
        _, _, sid = self.phone_pair()
        try:
            self.assertEqual(len(QuietReader.access_logs), 1, 'Pairing is logged')
            self.assertEqual(self.post('phone', {'action': 'state', 'session': sid})[0], 200)
            self.assertEqual(len(QuietReader.access_logs), 1, 'Successful state query is quiet')
            self.assertEqual(self.post('phone', {'action': 'clear', 'session': sid})[0], 200)
            self.assertEqual(len(QuietReader.access_logs), 2, 'Explicit clear is logged')
            self.assertEqual(self.post('phone', {'action': 'state', 'session': 'invalid-session'})[0], 400)
            self.assertEqual(len(QuietReader.access_logs), 3, 'State query errors remain visible')
        finally:
            self.post('phone', {'action': 'close', 'session': sid})

    def test_deepseek_engine_switches_vision_model(self):
        """编辑框里的「DeepSeek」按钮：三条识别都改用 V4.1 Flash + 对话那支 Key。"""
        vision = {'base_url': 'http://127.0.0.1:%d' % self.upstream.server_port,
                  'model': 'deepseek-vision-test', 'fallback_model': ''}
        with patch.object(server, 'DEEPSEEK_VISION', vision), \
                patch.object(server, 'CHAT_API_KEY', 'chat-only-key'):
            _, data = self.post('recognize', {'kind': 'image', 'image': self.image,
                                              'engine': 'deepseek'})
            self.assertEqual(data['model'], 'deepseek-vision-test')
            self.assertEqual(Upstream.requests[-1]['model'], 'deepseek-vision-test')
            self.assertEqual(Upstream.auths[-1], 'Bearer chat-only-key')

            _, data = self.post('recognize', {'kind': 'handwriting', 'doc': self.doc,
                                              'engine': 'deepseek'})
            self.assertEqual(data['model'], 'deepseek-vision-test')

            # 手机配对：连接之后再按按钮（轮询每次都带上当前选择）同样要生效
            origin, token, sid = self.phone_pair(engine='deepseek')
            self.request(origin + '/api/update?t=' + token, {'doc': self.doc})
            self.post('phone', {'action': 'recognize', 'session': sid, 'engine': 'deepseek'})
            for _ in range(60):
                _, state = self.post('phone', {'action': 'state', 'session': sid,
                                               'engine': 'deepseek'})
                if not state['recognizing']:
                    break
                time.sleep(.05)
            self.assertEqual(state['result']['model'], 'deepseek-vision-test')
            # 再按一次切回 GLM：同一个会话立刻改回 config.json 里的模型
            self.post('phone', {'action': 'recognize', 'session': sid})
            for _ in range(60):
                _, state = self.post('phone', {'action': 'state', 'session': sid})
                if not state['recognizing']:
                    break
                time.sleep(.05)
            self.assertEqual(state['result']['model'], 'test-fallback')
            self.post('phone', {'action': 'close', 'session': sid})

            # 不按按钮（不带 engine）时，行为与以前完全一致：仍旧走 config.json
            _, data = self.post('recognize', {'kind': 'image', 'image': self.image})
            self.assertEqual(data['model'], 'test-fallback')
            self.assertEqual(Upstream.auths[-1], 'Bearer test-only')

    def test_phone_pairing_real_http_and_isolation(self):
        _, first = self.post('phone', {'action': 'start'})
        _, second = self.post('phone', {'action': 'start'})
        self.assertNotEqual(first['session'], second['session'])
        self.assertTrue(first['qr'].startswith('data:image/png;base64,'))
        parsed = urllib.parse.urlsplit(first['urls'][0])
        phone_origin = '%s://%s' % (parsed.scheme, parsed.netloc)
        token = urllib.parse.parse_qs(parsed.query)['t'][0]
        self.assertEqual(self.request(phone_origin + '/')[0], 403)
        self.assertEqual(self.request(first['urls'][0])[0], 200)
        self.assertEqual(self.request(phone_origin + '/api/state')[0], 403)
        status, update = self.request(phone_origin + '/api/update?t=' + token, {'doc': self.doc})
        self.assertTrue(update['accepted'])
        _, first_state = self.post('phone', {'action': 'state', 'session': first['session']})
        _, second_state = self.post('phone', {'action': 'state', 'session': second['session']})
        self.assertEqual(first_state['strokes'], 1)
        self.assertEqual(second_state['strokes'], 0)
        self.post('phone', {'action': 'recognize', 'session': first['session']})
        for _ in range(60):
            _, state = self.post('phone', {'action': 'state', 'session': first['session']})
            if not state['recognizing']:
                break
            time.sleep(.05)
        self.assertEqual(state['result']['latex'], '$$x^2+y^2=1$$')
        self.assertIn('手机上手写', Upstream.requests[-1]['messages'][0]['content'][0]['text'])
        self.post('phone', {'action': 'clear', 'session': first['session']})
        _, state = self.post('phone', {'action': 'state', 'session': first['session']})
        self.assertEqual(state['strokes'], 0)
        for data in (first, second):
            self.post('phone', {'action': 'close', 'session': data['session']})
            self.assertEqual(self.post('phone', {'action': 'state', 'session': data['session']})[0], 400)

    def test_internet_pairing_switch_retry_and_revision_preserve_board(self):
        class FakeTunnel:
            instances = []
            def __init__(self, port):
                self.port, self.stopped = port, False
                self.state = {'status': 'connecting', 'message': '正在建立互联网连接…', 'url': ''}
                self.instances.append(self)
            def start(self):
                pass
            def stop(self):
                self.stopped = True
            def snapshot(self):
                return dict(self.state)
        with patch.object(bridge, 'QuickTunnel', FakeTunnel):
            origin, token, sid = self.phone_pair(purpose='whiteboard')
            try:
                self.request(origin + '/api/update?t=' + token, {'doc': self.doc})
                _, answer = self.post('phone', {'action': 'connection', 'session': sid, 'connection': 'internet'})
                pending = answer['pairing']
                self.assertEqual(pending['urls'], [])
                self.assertEqual(pending['qr'], '')
                self.assertEqual(len(FakeTunnel.instances), 1)
                self.assertEqual(FakeTunnel.instances[0].port, urllib.parse.urlsplit(origin).port)
                FakeTunnel.instances[0].state.update(status='ready', message='手机可使用任意网络',
                                                     url='https://synthetic-board.trycloudflare.com')
                _, state = self.post('phone', {'action': 'state', 'session': sid, 'pairingRev': pending['pairingRev']})
                ready = state['pairing']
                self.assertGreater(ready['pairingRev'], pending['pairingRev'])
                self.assertEqual(ready['urls'][0], 'https://synthetic-board.trycloudflare.com/?t=' + token)
                self.assertTrue(ready['qr'].startswith('data:image/png;base64,'))
                self.assertEqual(state['doc']['strokes'], self.doc['strokes'])
                entry = bridge._sessions[sid]
                entry['seen'] -= 86400
                entry['server'].app.online_ts -= 86400
                bridge._reap_idle()
                self.assertFalse(FakeTunnel.instances[0].stopped)
                self.assertIs(bridge._sessions[sid], entry)
                _, unchanged = self.post('phone', {'action': 'state', 'session': sid, 'pairingRev': ready['pairingRev']})
                self.assertNotIn('pairing', unchanged, 'Unchanged polls must not retransmit QR images')
                self.post('phone', {'action': 'connection', 'session': sid, 'connection': 'internet'})
                self.assertEqual(len(FakeTunnel.instances), 1, 'Repeated mode selection reuses the tunnel')
                _, answer = self.post('phone', {'action': 'connection', 'session': sid, 'connection': 'internet', 'retry': True})
                self.assertTrue(FakeTunnel.instances[0].stopped)
                self.assertEqual(len(FakeTunnel.instances), 2)
                self.assertEqual(answer['pairing']['urls'], [], 'Retry invalidates the old public QR')
                _, answer = self.post('phone', {'action': 'connection', 'session': sid, 'connection': 'lan'})
                self.assertTrue(FakeTunnel.instances[1].stopped)
                self.assertEqual(answer['pairing']['urls'][0], origin + '/?t=' + token)
                _, state = self.post('phone', {'action': 'state', 'session': sid})
                self.assertEqual(state['doc']['strokes'], self.doc['strokes'])
            finally:
                entry = bridge._sessions[sid]
                self.post('phone', {'action': 'close', 'session': sid})
                with self.assertRaises(ValueError):
                    bridge._set_connection(entry, 'internet')

    def test_internet_mode_start_validation_and_cleanup(self):
        from unittest.mock import MagicMock
        tunnel = MagicMock()
        tunnel.snapshot.return_value = {'status': 'error', 'message': '模拟隧道失败', 'url': ''}
        with patch.object(bridge, 'QuickTunnel', return_value=tunnel):
            status, data = self.post('phone', {'action': 'start', 'connection': 'internet'})
            self.assertEqual(status, 200)
            self.assertEqual(data['status'], 'error')
            self.assertEqual(data['urls'], [])
            self.assertNotIn('test-only', json.dumps(data))
            self.post('phone', {'action': 'close', 'session': data['session']})
            tunnel.stop.assert_called_once()
        count = len(bridge._sessions)
        status, _ = self.post('phone', {'action': 'start', 'connection': 'invalid'})
        self.assertEqual(status, 400)
        self.assertEqual(len(bridge._sessions), count)

    def test_phone_colors_survive_sync_and_render(self):
        origin, token, sid = self.phone_pair()
        try:
            strokes = [dict(self.doc['strokes'][0], c='#DC2626'),
                       {'k': 'pen', 'c': '#2563eb', 'w': 6, 'p': [[200, 100]]},
                       {'k': 'pen', 'c': 'invalid', 'w': 6, 'p': [[300, 100]]}]
            self.request(origin + '/api/update?t=' + token,
                         {'doc': dict(self.doc, strokes=strokes)})
            _, state = self.post('phone', {'action': 'state', 'session': sid})
            sanitized = state['doc']['strokes']
            self.assertEqual(sanitized[0]['c'], '#dc2626')
            self.assertEqual(sanitized[1]['c'], '#2563eb')
            self.assertNotIn('c', sanitized[2])
            image = core.rasterize(state['doc'], target_w=400, crop=False)
            self.assertEqual(image.getpixel((50, 50)), (220, 38, 38))
            self.assertEqual(image.getpixel((200, 100)), (37, 99, 235))
            self.assertEqual(image.getpixel((300, 100)), (17, 17, 17))
            erased = dict(state['doc'], strokes=sanitized + [
                {'k': 'eraser', 'c': '#dc2626', 'w': 10, 'p': [[200, 100]]}])
            self.assertEqual(core.rasterize(erased, target_w=400, crop=False).getpixel((200, 100)), (255, 255, 255))
        finally:
            self.post('phone', {'action': 'close', 'session': sid})

    def test_infinite_phone_coordinates_render_and_recognize(self):
        origin, token, sid = self.phone_pair()
        try:
            doc = {'w': 400, 'h': 200, 'infinite': True, 'strokes': [
                {'k': 'pen', 'c': '#dc2626', 'w': 8, 'p': [[-12500, -8300], [-12400, -8200]]},
                {'k': 'pen', 'c': '#2563eb', 'w': 8, 'p': [[12300, 9700], [12400, 9800]]}]}
            status, ack = self.request(origin + '/api/update?t=' + token, {'doc': doc})
            self.assertEqual(status, 200)
            self.assertTrue(ack['accepted'])
            _, state = self.post('phone', {'action': 'state', 'session': sid})
            self.assertEqual(state['doc'], doc, 'world coordinates must not be clamped to nominal w/h')
            for crop in (True, False):
                image = core.rasterize(state['doc'], crop=crop)
                self.assertIsNotNone(image)
                self.assertLessEqual(max(image.size), 2400, 'infinite coordinates never allocate an unbounded bitmap')
                colors = [color for _, color in image.getcolors(image.width * image.height)]
                self.assertTrue(any(r > g + 40 and r > b + 40 for r, g, b in colors))
                self.assertTrue(any(b > r + 40 and b > g + 40 for r, g, b in colors))
            # Cropped OCR depends on relative ink positions, not distance from the origin.
            shifted = dict(doc, strokes=[dict(s, p=[[x + 1000000, y - 1000000] for x, y in s['p']]) for s in doc['strokes']])
            self.assertEqual(core.rasterize(doc).tobytes(), core.rasterize(shifted).tobytes())
            bounded = core.sanitize_doc({k: v for k, v in doc.items() if k != 'infinite'})
            self.assertEqual(bounded['strokes'][0]['p'], [[0, 0], [0, 0]], 'legacy finite boards retain their bounds')
            self.assertEqual(bounded['strokes'][1]['p'], [[400, 200], [400, 200]])
            self.post('phone', {'action': 'recognize', 'session': sid})
            for _ in range(60):
                _, result = self.post('phone', {'action': 'state', 'session': sid})
                if not result['recognizing']:
                    break
                time.sleep(.05)
            self.assertTrue(result['result'])
            image_url = Upstream.requests[-1]['messages'][0]['content'][1]['image_url']['url']
            image = Image.open(io.BytesIO(base64.b64decode(image_url.split(',')[1])))
            expected_image = core.rasterize(doc)
            self.assertEqual(image.size, expected_image.size, 'OCR must retain the full world-coordinate layout')
            self.assertEqual(image.tobytes(), expected_image.tobytes(), 'colored boundary dots are not intact handwriting')
            colors = [color for _, color in image.getcolors(image.width * image.height)]
            self.assertTrue(any(r > g + 40 and r > b + 40 for r, g, b in colors))
            self.assertTrue(any(b > r + 40 and b > g + 40 for r, g, b in colors))
        finally:
            self.post('phone', {'action': 'close', 'session': sid})

    def test_phone_ocr_after_pan_and_zoom(self):
        # E=mc^2, with the complete formula outside the initial viewport.
        strokes = [
            {'k': 'pen', 'w': 4, 'p': [[100, 80], [100, 180], [170, 180]]},
            {'k': 'pen', 'w': 4, 'p': [[100, 80], [170, 80]]},
            {'k': 'pen', 'w': 4, 'p': [[100, 125], [160, 125]]},
            {'k': 'pen', 'w': 4, 'p': [[210, 115], [260, 115]]},
            {'k': 'pen', 'w': 4, 'p': [[210, 145], [260, 145]]},
            {'k': 'pen', 'w': 4, 'p': [[300, 170], [300, 110], [325, 140], [340, 110], [365, 170]]},
            {'k': 'pen', 'w': 4, 'p': [[435, 115], [410, 105], [390, 120], [390, 155], [410, 170], [435, 160]]},
            {'k': 'pen', 'w': 4, 'p': [[450, 70], [460, 60], [475, 65], [450, 90], [478, 90]]}]
        with patch.object(Upstream, 'reply', '$E=mc^2$'):
            for purpose in ('formula', 'whiteboard'):
                origin, token, sid = self.phone_pair(purpose=purpose)
                try:
                    for factor, dx, dy in ((.25, -12000, -9000), (16, 12000, 9000)):
                        doc = {'w': 1000, 'h': 700, 'infinite': True, 'strokes': [
                            dict(s, w=s['w'] * factor,
                                 p=[[x * factor + dx, y * factor + dy] for x, y in s['p']])
                            for s in strokes]}
                        _, ack = self.request(origin + '/api/update?t=' + token, {'doc': doc})
                        self.assertTrue(ack['accepted'])
                        for remote in (False, True):
                            with self.subTest(purpose=purpose, factor=factor, remote=remote):
                                if remote:
                                    _, accepted = self.request(origin + '/api/recognize?t=' + token, {'doc': doc})
                                    self.assertTrue(accepted['started'])
                                else:
                                    self.post('phone', {'action': 'recognize', 'session': sid})
                                for _ in range(80):
                                    _, state = self.post('phone', {'action': 'state', 'session': sid})
                                    if not state['recognizing']:
                                        break
                                    time.sleep(.05)
                                self.assertFalse(state['recognizing'])
                                self.assertEqual(state['result']['latex'], '$E=mc^2$')
                                image_url = Upstream.requests[-1]['messages'][0]['content'][1]['image_url']['url']
                                image = Image.open(io.BytesIO(base64.b64decode(image_url.split(',')[1])))
                                expected = core.rasterize(doc)
                                self.assertEqual(image.size, expected.size)
                                self.assertEqual(image.tobytes(), expected.tobytes(),
                                                 'desktop and phone OCR must see every formula stroke in its original layout')
                                self.assertEqual(state['doc'], doc)
                finally:
                    self.post('phone', {'action': 'close', 'session': sid})

    def test_infinite_document_snapshots(self):
        doc = {'w': 400, 'h': 200, 'infinite': True, 'strokes': [
            {'k': 'pen', 'w': 4, 'p': [[-12000, 9000], [-11900, 9050]]}]}
        app = web.AppCore(dict(core.DEFAULT_CONFIG))
        app.set_doc(doc)
        expected = deepcopy(doc)
        preview = app.active_doc()
        self.assertEqual(preview, expected)
        preview['strokes'][0]['p'][0][0] = 0
        self.assertEqual(app.snapshot()['doc'], expected, 'preview must not mutate the live document')
        entered, release = threading.Event(), threading.Event()
        captured = []
        def recognize(_cfg, snapshot, _mode):
            entered.set()
            release.wait(3)
            captured.append(snapshot)
            return {'ok': True, 'empty': False, 'latex': '$x=1$'}
        with patch.object(core, 'recognize_doc', side_effect=recognize):
            try:
                self.assertTrue(app.start_recognize())
                self.assertTrue(entered.wait(3))
                with app.lock:
                    app.doc['strokes'][0]['p'][0][0] = 0
            finally:
                release.set()
                if app._recog_thread:
                    app._recog_thread.join(3)
        self.assertEqual(captured, [expected], 'recognition must preserve metadata and an isolated copy of coordinates')
        app.clear(from_pc=True)
        self.assertTrue(app.active_doc()['infinite'])
        self.assertEqual(app.active_doc()['strokes'], [])
        app.set_mode(core.MODE_PC, save=False)
        self.assertNotIn('infinite', app.active_doc(), 'mouse handwriting keeps its finite canvas')

    def test_whiteboard_no_content_response(self):
        for reply in ('未检测到内容', '未检测到内容。', '未检测到内容！', '未检测到公式。', ''):
            with self.subTest(reply=reply), patch.object(Upstream, 'reply', reply):
                _, result = self.post('recognize', {'kind': 'handwriting', 'purpose': 'whiteboard', 'doc': self.doc})
                self.assertTrue(result['empty'])
                self.assertEqual(result['latex'], '')
                self.assertIn('内容', result['error'])
        with patch.object(Upstream, 'reply', '说明：未检测到内容。然后写下 $E=mc^2$。'):
            _, result = self.post('recognize', {'kind': 'handwriting', 'purpose': 'whiteboard', 'doc': self.doc})
            self.assertFalse(result['empty'], 'a phrase within real paragraph content is not a no-content sentinel')

    def test_long_phone_draft_and_acknowledged_order(self):
        origin, token, sid = self.phone_pair()
        try:
            stroke = {'k': 'pen', 'w': 3, 'p': [[100.25, 120.75], [125.25, 130.75]] * 45}
            doc = {'w': 400, 'h': 200, 'strokes': [stroke] * 4205 + [
                {'k': 'pen', 'w': 3, 'p': [[200.5, 150.25]] * 4501 + [[345.5, 155.25]]}]}
            payload = {'doc': doc, 'client': 'long-draft', 'updateId': 2, 'clearedSeq': 0}
            self.assertGreater(len(json.dumps(payload)), 4 * 1024 * 1024)
            status, ack = self.request(origin + '/api/update?t=' + token, payload)
            self.assertEqual(status, 200)
            self.assertTrue(ack['accepted'])
            _, state = self.post('phone', {'action': 'state', 'session': sid})
            self.assertEqual(len(state['doc']['strokes']), 4206)
            self.assertEqual(len(state['doc']['strokes'][-1]['p']), 4502)
            self.assertEqual(state['doc']['strokes'][-1]['p'][-1], [345.5, 155.25])
            _, unchanged = self.post('phone', {'action': 'state', 'session': sid, 'rev': state['rev']})
            self.assertNotIn('doc', unchanged)
            # A timed-out older write must not replace the newer acknowledged draft.
            self.request(origin + '/api/update?t=' + token,
                         {'doc': self.doc, 'client': 'long-draft', 'updateId': 1})
            self.assertEqual(bridge._sessions[sid]['server'].app.snapshot()['strokes'], 4206)
            self.post('phone', {'action': 'clear', 'session': sid})
            _, ack = self.request(origin + '/api/update?t=' + token,
                                 {'doc': self.doc, 'clearedSeq': 0, 'client': 'long-draft', 'updateId': 3})
            self.assertFalse(ack['accepted'])
            self.assertEqual(bridge._sessions[sid]['server'].app.snapshot()['strokes'], 0)
        finally:
            self.post('phone', {'action': 'close', 'session': sid})

    def test_whiteboard_current_page_and_late_recognition(self):
        origin, token, sid = self.phone_pair(purpose='whiteboard')
        app = bridge._sessions[sid]['server'].app
        page_a = self.doc
        page_b = {'w': 400, 'h': 200, 'strokes': [{'k': 'pen', 'w': 4, 'p': [[220, 80], [300, 140]]}]}
        started, release = threading.Event(), threading.Event()
        recognized = []
        def recognize(_cfg, doc, _mode):
            recognized.append(doc)
            started.set()
            release.wait(5)
            return {'ok': True, 'latex': '当前页文字', 'model': 'local-test', 'empty': False}
        def update(page_id, doc, version):
            return self.request(origin + '/api/update?t=' + token,
                                {'doc': doc, 'pageId': page_id, 'client': 'page-test', 'updateId': version})
        try:
            with patch.object(core, 'recognize_doc', side_effect=recognize):
                self.assertTrue(update('page-a', page_a, 1)[1]['accepted'])
                self.assertTrue(self.request(origin + '/api/recognize?t=' + token,
                                             {'pageId': 'page-a', 'doc': page_a})[1]['started'])
                self.assertTrue(started.wait(2))
                self.assertTrue(update('page-b', page_b, 2)[1]['accepted'])
                # 旧上传及旧识别请求都不能将当前页换回去。
                update('page-a', page_a, 1)
                state = app.snapshot()
                self.assertEqual(state['pageId'], 'page-b')
                self.assertEqual(state['doc'], page_b)
                self.assertIsNone(state['result'])
                self.assertNotIn('pages', state)
                self.assertFalse(self.request(origin + '/api/recognize?t=' + token,
                                              {'pageId': 'page-a', 'doc': page_a})[1]['started'])
                release.set(); app._recog_thread.join(2)
                self.assertFalse(app.snapshot()['recognizing'])
                self.assertIsNone(app.snapshot()['result'], '迟到的上一页结果必须丢弃')
                self.assertEqual(recognized, [page_a])
                # 电脑发起识别也只读取手机当前页。
                self.post('phone', {'action': 'recognize', 'session': sid})
                app._recog_thread.join(2)
                self.assertEqual(recognized[-1], page_b)
                self.assertEqual(app.snapshot()['result']['pageId'], 'page-b')
                update('page-a', page_a, 3)
                self.assertIsNone(app.snapshot()['result'])
                self.post('phone', {'action': 'clear', 'session': sid})
                self.assertEqual(app.snapshot()['pageId'], 'page-a')
                self.assertEqual(app.snapshot()['doc']['strokes'], [])
                self.assertEqual(page_b['strokes'][0]['p'][0], [220, 80])
        finally:
            release.set()
            self.post('phone', {'action': 'close', 'session': sid})

    def test_only_abandoned_unpaired_codes_expire(self):
        origin, token, sid = self.phone_pair(purpose='unified')
        try:
            entry = bridge._sessions[sid]
            entry['seen'] = time.monotonic() - 300
            bridge._reap_idle()
            self.assertIn(sid, bridge._sessions)
            self.request(origin + '/api/state?role=pc&t=' + token)
            entry['seen'] -= 1801
            bridge._reap_idle()
            self.assertNotIn(sid, bridge._sessions)
        finally:
            bridge._close(sid)

    def test_paired_phone_resumes_after_both_devices_sleep(self):
        origin, token, sid = self.phone_pair(purpose='unified')
        try:
            entry = bridge._sessions[sid]
            status, ack = self.request(origin + '/api/update?t=' + token, {'doc': self.doc})
            self.assertEqual(status, 200)
            self.assertTrue(ack['accepted'])
            self.assertGreater(entry['server'].app.online_ts, 0)
            for hours in (1, 48):
                entry['seen'] -= hours * 3600
                entry['server'].app.online_ts -= hours * 3600
                bridge._reap_idle()
                self.assertIs(bridge._sessions[sid], entry)
                self.assertFalse(entry['server'].app.is_online())
                status, board = self.request(origin + '/api/state?t=' + token)
                self.assertEqual(status, 200)
                self.assertEqual(board['doc']['strokes'], self.doc['strokes'])
                status, current = self.post('phone', {'action': 'state', 'session': sid})
                self.assertEqual(status, 200)
                self.assertTrue(current['online'])
                self.assertEqual(current['pairing']['urls'][0], origin + '/?t=' + token)
        finally:
            self.post('phone', {'action': 'close', 'session': sid})
        self.assertNotIn(sid, bridge._sessions)

    def test_whiteboard_paragraph_prompt_and_two_models(self):
        vision = {'base_url': 'http://127.0.0.1:%d' % self.upstream.server_port,
                  'model': 'deepseek-draft-test', 'fallback_model': '', 'prompt': 'FORMULA ONLY'}
        answer = '设 \\(x=1\\)，这是文字草稿。\n\n\\[y=x+2\\]'
        expected = '设 $x=1$，这是文字草稿。\n\n$$y=x+2$$'
        with patch.object(server, 'DEEPSEEK_VISION', vision), \
                patch.object(server, 'CHAT_API_KEY', 'test-draft-key'), \
                patch.object(Upstream, 'reply', '```latex\n' + answer + '\n```'):
            for engine in ('', 'deepseek'):
                origin, token, sid = self.phone_pair(purpose='whiteboard', engine=engine)
                try:
                    # Phone button uses the same independent paragraph prompt as desktop.
                    _, accepted = self.request(origin + '/api/recognize?t=' + token, {'doc': self.doc})
                    self.assertTrue(accepted['started'])
                    for _ in range(80):
                        _, state = self.post('phone', {'action': 'state', 'session': sid, 'engine': engine, 'purpose': 'formula'})
                        if not state['recognizing']:
                            break
                        time.sleep(.05)
                    self.assertEqual(state['result']['latex'], expected)
                    self.assertEqual(state['result']['model'], 'deepseek-draft-test' if engine else 'test-fallback')
                    prompt = Upstream.requests[-1]['messages'][0]['content'][0]['text']
                    self.assertEqual(prompt, bridge.WHITEBOARD_PROMPT)
                finally:
                    self.post('phone', {'action': 'close', 'session': sid})
            # Pure text is valid, and the ordinary formula path still uses its own prompt.
            with patch.object(Upstream, 'reply', '这是一段没有公式的草稿。'):
                _, res = self.post('recognize', {'kind': 'handwriting', 'purpose': 'whiteboard', 'doc': self.doc})
                self.assertEqual(res['latex'], '这是一段没有公式的草稿。')
            self.post('recognize', {'kind': 'handwriting', 'doc': self.doc})
            self.assertNotIn('相应段落', Upstream.requests[-1]['messages'][0]['content'][0]['text'])

    def test_capacity_error_keeps_previous_draft(self):
        app = web.AppCore(core.DEFAULT_CONFIG)
        app.set_doc(self.doc)
        with self.assertRaises(ValueError):
            app.set_doc({'w': 400, 'h': 200, 'strokes': self.doc['strokes'] * 50001})
        self.assertEqual(app.snapshot()['strokes'], 1)

    def test_unified_session_purpose_routing_and_sidecar_mapping(self):
        origin, token, sid = self.phone_pair(purpose='unified', activePurpose='whiteboard', activeTarget='whiteboard')
        try:
            # 1. Phone page receives multi-page flag in unified mode
            _, page_html = self.request(origin + '/?t=' + token)
            self.assertIn(b'window.AIRTEX_PAGES=true', page_html)

            # 2. Write on shared whiteboard -> recognize as formula from note modal, then as paragraph from whiteboard
            self.request(origin + '/api/update?t=' + token, {'doc': self.doc, 'pageId': 'wb-1'})
            with patch.object(Upstream, 'reply', '```latex\n\\[a+b=c\\]\n```'):
                self.post('phone', {'action': 'recognize', 'session': sid, 'purpose': 'formula', 'target': 'formula'})
                for _ in range(60):
                    _, st = self.post('phone', {'action': 'state', 'session': sid})
                    if not st['recognizing']:
                        break
                    time.sleep(0.05)
                self.assertEqual(st['result']['latex'], '$$a+b=c$$')
                self.assertEqual(st['result']['target'], 'formula')
                self.assertNotIn('相应段落', Upstream.requests[-1]['messages'][0]['content'][0]['text'])

            with patch.object(Upstream, 'reply', '推导段落 \\(a+b=c\\)'):
                self.post('phone', {'action': 'recognize', 'session': sid, 'purpose': 'whiteboard', 'target': 'whiteboard'})
                for _ in range(60):
                    _, st = self.post('phone', {'action': 'state', 'session': sid})
                    if not st['recognizing']:
                        break
                    time.sleep(0.05)
                self.assertEqual(st['result']['latex'], '推导段落 $a+b=c$')
                self.assertEqual(st['result']['target'], 'whiteboard')
                self.assertEqual(Upstream.requests[-1]['messages'][0]['content'][0]['text'], bridge.WHITEBOARD_PROMPT)

            # 3. Sidecar mapping: bgImage sync, per-page strokes, late previous-page update, and phone page-turn request
            bg1 = 'data:image/png;base64,AAA111'
            bg2 = 'data:image/png;base64,BBB222'
            _, sc = self.post('phone', {
                'action': 'sidecar_sync', 'session': sid, 'active': True,
                'page': 1, 'totalPages': 5, 'width': 1000, 'height': 1400, 'bgImage': bg1,
            })
            self.assertEqual(sc['scene'], 'sidecar')
            self.assertEqual(sc['sidecarPage'], 1)
            self.assertNotIn('sidecarBg', sc, 'PC response omits echoed background bitmap')

            _, phone_st = self.request(origin + '/api/state?t=' + token)
            self.assertEqual(phone_st['sidecarBg'], bg1)
            self.assertFalse(phone_st['sidecarWithPdf'])
            _, phone_st_cached = self.request(origin + '/api/state?t=' + token + '&bgRev=' + str(phone_st['sidecarBgRev']))
            self.assertNotIn('sidecarBg', phone_st_cached, 'Phone omits unchanged background bitmap')

            stroke_p1 = {'w': 1000, 'h': 1400, 'infinite': True, 'strokes': [{'k': 'pen', 'c': '#16a34a', 'w': 4, 'p': [[120, 300], [420, 320]]}]}
            self.request(origin + '/api/update?t=' + token, {'doc': stroke_p1, 'pageId': 'sidecar:1', 'client': 'phone-1', 'updateId': 1})
            _, st_p1 = self.post('phone', {'action': 'state', 'session': sid})
            self.assertEqual(st_p1['sidecarDocPage'], 1)

            # Switching the background keeps the draft's coordinate system and ink revision.
            _, paired = self.post('phone', {
                'action': 'sidecar_sync', 'session': sid, 'active': True, 'page': 1, 'totalPages': 5,
                'width': 1000, 'height': 1400, 'bgImage': bg2, 'withPdf': True,
            })
            self.assertEqual(paired['doc'], st_p1['doc'])
            self.assertEqual(paired['rev'], st_p1['rev'])
            _, phone_pdf = self.request(origin + '/api/state?t=' + token + '&bgRev=' + str(phone_st['sidecarBgRev']))
            self.assertTrue(phone_pdf['sidecarWithPdf'])
            self.assertEqual(phone_pdf['sidecarBg'], bg2)

            # Switch to page 2, then send a late stroke for page 1: page 2 must stay clean while page 1 retains the late stroke
            self.post('phone', {
                'action': 'sidecar_sync', 'session': sid, 'active': True,
                'page': 2, 'totalPages': 5, 'width': 1000, 'height': 1400, 'bgImage': bg2,
            })
            late_p1 = {'w': 1000, 'h': 1400, 'infinite': True, 'strokes': stroke_p1['strokes'] + [{'k': 'pen', 'w': 3, 'p': [[500, 600], [550, 620]]}]}
            self.request(origin + '/api/update?t=' + token, {'doc': late_p1, 'pageId': 'sidecar:1', 'client': 'phone-1', 'updateId': 2})
            _, st_p2 = self.post('phone', {'action': 'state', 'session': sid, 'sidecarDocSeq': 0})
            self.assertEqual(st_p2['sidecarPage'], 2)
            self.assertFalse(st_p2['sidecarWithPdf'])
            self.assertEqual(st_p2['sidecarDocPage'], 1)
            self.assertEqual(len(st_p2['doc']['strokes']), 0, 'Active page 2 is not overwritten by late page 1 stroke')
            self.assertEqual(len(st_p2['sidecarDocs']['1']['strokes']), 2, 'Late page 1 stroke is preserved in sidecarDocs')

            # Writing many strokes on page 2 and exiting sidecar must preserve every stroke on backend
            many_strokes = [{'k': 'pen', 'c': '#2563eb', 'w': 3, 'p': [[20 + (i % 40) * 20, 40 + (i // 40) * 30], [32 + (i % 40) * 20, 48 + (i // 40) * 30]]} for i in range(180)]
            self.request(origin + '/api/update?t=' + token, {
                'doc': {'w': 1000, 'h': 1400, 'infinite': True, 'strokes': many_strokes},
                'pageId': 'sidecar:2', 'client': 'phone-1', 'updateId': 3
            })
            _, st_many = self.post('phone', {'action': 'state', 'session': sid, 'sidecarDocSeq': st_p2['sidecarDocSeq']})
            self.assertEqual(st_many['sidecarDocPage'], 2)
            self.assertEqual(len(st_many['sidecarDocs']['2']['strokes']), 180)
            _, st_caught_up = self.post('phone', {'action': 'state', 'session': sid, 'sidecarDocSeq': st_many['sidecarDocSeq']})
            self.assertNotIn('sidecarDocs', st_caught_up)

            # Phone requests turning to page 3
            _, req_ans = self.request(origin + '/api/sidecar_page?t=' + token, {'page': 3})
            self.assertTrue(req_ans['accepted'])
            _, st_req = self.post('phone', {'action': 'state', 'session': sid})
            self.assertEqual(st_req['sidecarPageRequest'], 3)

            # Exit sidecar back to board: original board stroke is restored
            _, back = self.post('phone', {'action': 'sidecar_sync', 'session': sid, 'active': False})
            self.assertEqual(back['scene'], 'board')
            self.assertEqual(back['pageId'], 'wb-1')
            self.assertEqual(len(back['doc']['strokes']), 1)
        finally:
            self.post('phone', {'action': 'close', 'session': sid})

    def test_sidecar_region_selection_and_partial_consume(self):
        origin, token, sid = self.phone_pair(purpose='unified', activePurpose='whiteboard', activeTarget='sidecar')
        try:
            self.post('phone', {
                'action': 'sidecar_sync', 'session': sid, 'active': True,
                'page': 1, 'totalPages': 3, 'width': 1000, 'height': 1400,
                'bgImage': 'data:image/png;base64,BG1',
            })
            stroke_a = {'k': 'pen', 'c': '#dc2626', 'w': 4, 'p': [[100.0, 180.0], [320.0, 180.0]]}
            stroke_b = {'k': 'pen', 'c': '#2563eb', 'w': 4, 'p': [[400.0, 620.0], [680.0, 640.0]]}
            stroke_c = {'k': 'pen', 'c': '#16a34a', 'w': 4, 'p': [[550.0, 1100.0], [820.0, 1120.0]]}
            self.request(origin + '/api/update?t=' + token, {
                'doc': {'w': 1000, 'h': 1400, 'infinite': True, 'strokes': [stroke_a, stroke_b, stroke_c]},
                'pageId': 'sidecar:1', 'client': 'phone-1', 'updateId': 1, 'clearedSeq': 0,
            })

            # 1. PC enables region-selection mode -> synced to phone; phone can cancel it -> synced back to PC
            _, st_sel = self.post('phone', {'action': 'sidecar_select_mode', 'session': sid, 'active': True, 'page': 1})
            self.assertTrue(st_sel['sidecarSelectMode'])
            self.assertEqual(st_sel['sidecarSelectPage'], 1)
            _, phone_st = self.request(origin + '/api/state?t=' + token)
            self.assertTrue(phone_st['sidecarSelectMode'])

            _, cancel_res = self.request(origin + '/api/sidecar_select_mode?t=' + token, {'active': False, 'page': 1})
            self.assertTrue(cancel_res['ok'])
            _, st_after_cancel = self.post('phone', {'action': 'state', 'session': sid})
            self.assertFalse(st_after_cancel['sidecarSelectMode'])

            # 2. PC region recognition: sends ONLY stroke_a, auto-exits select mode, keeps all 3 strokes until consume
            self.post('phone', {'action': 'sidecar_select_mode', 'session': sid, 'active': True, 'page': 1})
            captured_docs = []
            orig_recognize_doc = core.recognize_doc

            def spy_recognize_doc(cfg, doc_arg, mode=core.MODE_PHONE):
                captured_docs.append(deepcopy(doc_arg))
                return orig_recognize_doc(cfg, doc_arg, mode)

            with patch.object(core, 'recognize_doc', side_effect=spy_recognize_doc), \
                    patch.object(Upstream, 'reply', '局部公式 $A=1$'):
                region_a = {'w': 1000, 'h': 1400, 'infinite': True, 'strokes': [stroke_a]}
                self.post('phone', {
                    'action': 'recognize', 'session': sid,
                    'purpose': 'whiteboard', 'target': 'sidecar',
                    'regionDoc': region_a,
                })
                for _ in range(60):
                    _, st = self.post('phone', {'action': 'state', 'session': sid})
                    if not st['recognizing']:
                        break
                    time.sleep(0.05)

            self.assertFalse(st['sidecarSelectMode'], 'starting recognition exits region-select mode')
            self.assertEqual(len(captured_docs), 1)
            self.assertEqual(len(captured_docs[0]['strokes']), 1, 'OCR only receives the selected stroke')
            self.assertEqual(captured_docs[0]['strokes'][0]['c'], '#dc2626')
            self.assertEqual(len(st['doc']['strokes']), 3, 'full page ink stays untouched before stamping')
            self.assertEqual(st['result']['scope'], 'selection')
            self.assertEqual(st['result']['strokeCount'], 1)
            self.assertTrue(st['result']['recogId'])
            self.assertAlmostEqual(st['result']['bounds']['left'], 98.0, places=1)
            self.assertAlmostEqual(st['result']['bounds']['top'], 178.0, places=1)

            # User draws a new stroke D before clicking stamp -> consume must remove ONLY stroke_a and preserve B, C, D
            stroke_d = {'k': 'pen', 'c': '#9333ea', 'w': 4, 'p': [[120.0, 900.0], [260.0, 920.0]]}
            self.request(origin + '/api/update?t=' + token, {
                'doc': {'w': 1000, 'h': 1400, 'infinite': True, 'strokes': [stroke_a, stroke_b, stroke_c, stroke_d]},
                'pageId': 'sidecar:1', 'client': 'phone-1', 'updateId': 2, 'clearedSeq': st['clearedSeq'],
            })
            old_cleared = st['clearedSeq']
            _, st_after_a = self.post('phone', {
                'action': 'sidecar_consume_recognized', 'session': sid,
                'page': 1, 'recogId': st['result']['recogId'], 'scope': 'selection',
            })
            self.assertGreater(st_after_a['clearedSeq'], old_cleared)
            remaining_colors = [s['c'] for s in st_after_a['doc']['strokes']]
            self.assertEqual(remaining_colors, ['#2563eb', '#16a34a', '#9333ea'])

            # Stale phone upload with old clearedSeq is rejected AND receives authoritative remaining strokes
            _, rej = self.request(origin + '/api/update?t=' + token, {
                'doc': {'w': 1000, 'h': 1400, 'infinite': True, 'strokes': [stroke_a, stroke_b, stroke_c, stroke_d]},
                'pageId': 'sidecar:1', 'client': 'phone-1', 'updateId': 3, 'clearedSeq': old_cleared,
            })
            self.assertFalse(rej['accepted'])
            self.assertEqual([s['c'] for s in rej['doc']['strokes']], ['#2563eb', '#16a34a', '#9333ea'])

            # 3. Phone-initiated region recognition (/api/recognize with regionDoc containing ONLY stroke_c)
            with patch.object(core, 'recognize_doc', side_effect=spy_recognize_doc), \
                    patch.object(Upstream, 'reply', '手机圈选 $C=3$'):
                self.request(origin + '/api/recognize?t=' + token, {
                    'pageId': 'sidecar:1',
                    'regionDoc': {'w': 1000, 'h': 1400, 'infinite': True, 'strokes': [stroke_c]},
                })
                for _ in range(60):
                    _, st_c = self.post('phone', {'action': 'state', 'session': sid})
                    if not st_c['recognizing']:
                        break
                    time.sleep(0.05)

            self.assertEqual(st_c['result']['target'], 'sidecar')
            self.assertEqual(st_c['result']['scope'], 'selection')
            self.assertEqual(st_c['result']['strokeCount'], 1)
            self.assertAlmostEqual(st_c['result']['bounds']['top'], 1098.0, places=1)
            self.assertEqual(len(captured_docs[-1]['strokes']), 1)
            self.assertEqual(captured_docs[-1]['strokes'][0]['c'], '#16a34a')

            _, st_after_c = self.post('phone', {
                'action': 'sidecar_consume_recognized', 'session': sid,
                'page': 1, 'recogId': st_c['result']['recogId'], 'scope': 'selection',
            })
            self.assertEqual([s['c'] for s in st_after_c['doc']['strokes']], ['#2563eb', '#9333ea'])

            # 4. Full-page recognition followed by a new stroke E: consuming removes B & D while preserving new E
            with patch.object(Upstream, 'reply', '整页内容'):
                self.post('phone', {'action': 'recognize', 'session': sid, 'purpose': 'whiteboard', 'target': 'sidecar'})
                for _ in range(60):
                    _, st_full = self.post('phone', {'action': 'state', 'session': sid})
                    if not st_full['recognizing']:
                        break
                    time.sleep(0.05)
            self.assertEqual(st_full['result']['scope'], 'full')
            stroke_e = {'k': 'pen', 'c': '#ea580c', 'w': 4, 'p': [[300.0, 400.0], [420.0, 410.0]]}
            self.request(origin + '/api/update?t=' + token, {
                'doc': {'w': 1000, 'h': 1400, 'infinite': True, 'strokes': [stroke_b, stroke_d, stroke_e]},
                'pageId': 'sidecar:1', 'client': 'phone-1', 'updateId': 4, 'clearedSeq': st_full['clearedSeq'],
            })
            _, st_after_full = self.post('phone', {
                'action': 'sidecar_consume_recognized', 'session': sid,
                'page': 1, 'recogId': st_full['result']['recogId'], 'scope': 'full',
            })
            self.assertEqual([s['c'] for s in st_after_full['doc']['strokes']], ['#ea580c'])
        finally:
            self.post('phone', {'action': 'close', 'session': sid})

    def test_sidecar_bg_binary_endpoint_and_url_mode(self):
        origin, token, sid = self.phone_pair(purpose='unified', activePurpose='whiteboard', activeTarget='sidecar')
        try:
            _, sc = self.post('phone', {
                'action': 'sidecar_sync', 'session': sid, 'active': True,
                'page': 1, 'totalPages': 3, 'width': 1000, 'height': 1400,
                'bgImage': self.image, 'withPdf': True,
            })
            bg_rev = sc['sidecarBgRev']
            self.assertGreater(bg_rev, 0)

            # Mobile URL mode omits huge inline base64 and supplies binary sidecarBgUrl instead.
            _, url_state = self.request(origin + '/api/state?bgMode=url&t=' + token)
            self.assertNotIn('sidecarBg', url_state)
            self.assertEqual(url_state['sidecarBgUrl'], f'/api/sidecar_bg?rev={bg_rev}')
            self.assertTrue(url_state['sidecarWithPdf'])

            _, hello_res = self.request(origin + '/api/hello?t=' + token, {'client': 'phone-url', 'bgMode': 'url'})
            self.assertNotIn('sidecarBg', hello_res['state'])
            self.assertEqual(hello_res['state']['sidecarBgUrl'], f'/api/sidecar_bg?rev={bg_rev}')

            # Unauthenticated binary background fetch is rejected.
            self.assertEqual(self.request(origin + f'/api/sidecar_bg?rev={bg_rev}')[0], 403)

            # Authenticated binary background fetch returns raw PNG bytes, cacheable, without gzip.
            req = urllib.request.Request(
                origin + f'/api/sidecar_bg?rev={bg_rev}&t=' + token,
                headers={'Accept-Encoding': 'gzip'},
            )
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            with opener.open(req, timeout=10) as resp:
                self.assertEqual(resp.status, 200)
                self.assertEqual(resp.headers.get('Content-Type'), 'image/png')
                self.assertIsNone(resp.headers.get('Content-Encoding'))
                self.assertIn('max-age=300', resp.headers.get('Cache-Control', ''))
                raw = resp.read()
            expected_png = base64.b64decode(self.image.split(';base64,', 1)[1])
            self.assertEqual(raw, expected_png)
        finally:
            self.post('phone', {'action': 'close', 'session': sid})

    def test_cancel_hung_recognition_phone_and_direct(self):
        hang_entered = threading.Event()
        hang_release = threading.Event()
        hang_count = {'n': 0}

        class HangingUpstream(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass
            def do_POST(self):
                length = int(self.headers.get('Content-Length', '0') or 0)
                if length:
                    self.rfile.read(length)
                hang_count['n'] += 1
                if hang_count['n'] <= 3:
                    hang_entered.set()
                    hang_release.wait(15)
                raw = json.dumps({'model': 'hang-test', 'choices': [{'message': {'content': '$$x=42$$'}}]}).encode()
                try:
                    self.send_response(200)
                    self.send_header('Content-Type', 'application/json')
                    self.send_header('Content-Length', str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                except OSError:
                    pass

        slow_srv = ThreadingHTTPServer(('127.0.0.1', 0), HangingUpstream)
        threading.Thread(target=slow_srv.serve_forever, daemon=True).start()
        try:
            def slow_cfg(kind):
                cfg = dict(latex_ocr.DEFAULT_CONFIG if kind == 'image' else core.DEFAULT_CONFIG)
                cfg.update(api_key='test-only', base_url=f'http://127.0.0.1:{slow_srv.server_port}',
                           model='hang-test', fallback_model='', timeout=20, debug_keep_png=False)
                return cfg

            with patch.object(bridge, '_config', slow_cfg):
                # 1) Direct /api/formula/recognize hung -> /api/formula/cancel aborts socket & frees slot immediately.
                results = {}
                def run_direct(req_id):
                    results[req_id] = self.post('recognize', {'kind': 'image', 'image': self.image, 'requestId': req_id})

                t1 = threading.Thread(target=run_direct, args=('req-hang-1',))
                t2 = threading.Thread(target=run_direct, args=('req-hang-2',))
                t1.start()
                self.assertTrue(hang_entered.wait(3))
                hang_entered.clear()
                t2.start()
                self.assertTrue(hang_entered.wait(3))

                t0 = time.monotonic()
                _, c1 = self.post('cancel', {'requestId': 'req-hang-1'})
                _, c2 = self.post('cancel', {'requestId': 'req-hang-2'})
                self.assertTrue(c1['cancelled'])
                self.assertTrue(c2['cancelled'])
                t1.join(3)
                t2.join(3)
                self.assertFalse(t1.is_alive())
                self.assertFalse(t2.is_alive())
                self.assertLess(time.monotonic() - t0, 3.0)
                self.assertTrue(results['req-hang-1'][1].get('cancelled'))
                self.assertTrue(results['req-hang-2'][1].get('cancelled'))

                # 2) Phone / sidecar hung recognition -> cancel_recognize resets state immediately & allows retry.
                origin, token, sid = self.phone_pair(purpose='unified', activePurpose='formula', activeTarget='formula')
                try:
                    self.request(origin + '/api/update?t=' + token, {'doc': self.doc, 'pageId': 'p-cancel'})
                    hang_entered.clear()
                    self.post('phone', {'action': 'recognize', 'session': sid, 'purpose': 'formula', 'target': 'formula'})
                    self.assertTrue(hang_entered.wait(3))
                    _, busy_st = self.post('phone', {'action': 'state', 'session': sid})
                    self.assertTrue(busy_st['recognizing'])

                    _, after_cancel = self.post('phone', {'action': 'cancel_recognize', 'session': sid})
                    self.assertFalse(after_cancel['recognizing'])

                    # Immediate retry now succeeds (hang_count == 4 returns immediately).
                    self.post('phone', {'action': 'recognize', 'session': sid, 'purpose': 'formula', 'target': 'formula'})
                    for _ in range(60):
                        _, done_st = self.post('phone', {'action': 'state', 'session': sid})
                        if not done_st['recognizing']:
                            break
                        time.sleep(0.05)
                    self.assertEqual(done_st['result']['latex'], '$$x=42$$')
                finally:
                    self.post('phone', {'action': 'close', 'session': sid})
        finally:
            hang_release.set()
            slow_srv.shutdown()
            slow_srv.server_close()

    def test_http_long_poll_and_live_stroke_api(self):
        origin, token, sid = self.phone_pair(purpose='unified', activePurpose='whiteboard', activeTarget='sidecar')
        try:
            _, st0 = self.request(origin + '/api/state?bgMode=url&t=' + token)
            seq0 = st0['seq']
            rev0 = st0['rev']
            poll_result = {}

            def run_long_poll():
                t0 = time.monotonic()
                status, data = self.request(
                    f'{origin}/api/state?rev={rev0}&seq={seq0}&wait=5&bgMode=url&t={token}'
                )
                poll_result['status'] = status
                poll_result['data'] = data
                poll_result['dt'] = time.monotonic() - t0

            th = threading.Thread(target=run_long_poll)
            th.start()
            time.sleep(0.25)
            self.assertTrue(th.is_alive(), 'long-poll must wait while state is unchanged')

            # PC enters sidecar + withPdf -> long-poll wakes up immediately!
            self.post('phone', {
                'action': 'sidecar_sync', 'session': sid, 'active': True,
                'page': 1, 'totalPages': 4, 'width': 1000, 'height': 1400,
                'bgImage': self.image, 'withPdf': True,
            })
            th.join(2.0)
            self.assertFalse(th.is_alive())
            self.assertEqual(poll_result['status'], 200)
            self.assertLess(poll_result['dt'], 2.0)
            self.assertEqual(poll_result['data']['scene'], 'sidecar')
            self.assertTrue(poll_result['data']['sidecarWithPdf'])
            self.assertNotIn('sidecarBg', poll_result['data'])
            self.assertTrue(poll_result['data']['sidecarBgUrl'].startswith('/api/sidecar_bg?rev='))

            # HTTP /api/live relays stroke deltas and ignores stale updateId after /api/update.
            st_live, live_ans = self.request(origin + '/api/live?t=' + token, {
                'op': 'start', 'id': 1, 'client': 'http-phone', 'updateId': 1,
                'pageId': 'sidecar:1', 'scene': 'sidecar', 'sidecarPage': 1,
                'docSize': [1000, 1400], 'k': 'pen', 'c': '#2563eb', 'w': 4,
                'p': [[100, 100], [160, 120]],
            })
            self.assertEqual(st_live, 200)
            self.assertTrue(live_ans['accepted'])

            # Commit stroke with updateId=1 via /api/update, then late HTTP live with updateId=1 is rejected.
            self.request(origin + '/api/update?t=' + token, {
                'doc': {'w': 1000, 'h': 1400, 'infinite': True, 'strokes': [{'k': 'pen', 'c': '#2563eb', 'w': 4, 'p': [[100, 100], [160, 120]]}]},
                'pageId': 'sidecar:1', 'client': 'http-phone', 'updateId': 1,
            })
            st_late, late_ans = self.request(origin + '/api/live?t=' + token, {
                'op': 'pts', 'id': 1, 'client': 'http-phone', 'updateId': 1,
                'pageId': 'sidecar:1', 'scene': 'sidecar', 'sidecarPage': 1,
                'p': [[180, 130]],
            })
            self.assertEqual(st_late, 200)
            self.assertFalse(late_ans['accepted'])
        finally:
            self.post('phone', {'action': 'close', 'session': sid})

    def test_cancel_hung_https_handshake_aborts_immediately(self):
        import socket
        import api_settings

        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.bind(('127.0.0.1', 0))
        srv.listen(2)
        port = srv.getsockname()[1]
        accepted = threading.Event()
        release = threading.Event()
        conns = []

        def hang_tls_handshake():
            try:
                c, _ = srv.accept()
                conns.append(c)
                c.settimeout(5.0)
                try:
                    c.recv(4096)  # Consume TLS ClientHello and hang without sending ServerHello
                except OSError:
                    pass
                accepted.set()
                release.wait(10.0)
            except OSError:
                pass

        th = threading.Thread(target=hang_tls_handshake, daemon=True)
        th.start()
        try:
            token = api_settings.CancelToken()
            req = urllib.request.Request(f'https://127.0.0.1:{port}/v1/chat/completions', data=b'{}')
            cfg = {'proxy': '', 'timeout': 30}
            outcome = {}

            def worker():
                t0 = time.monotonic()
                try:
                    with api_settings.open_request(req, cfg, cancel_token=token) as resp:
                        resp.read()
                except api_settings.CancelledError:
                    outcome['cancelled'] = True
                    outcome['dt'] = time.monotonic() - t0
                except Exception as exc:
                    outcome['err'] = repr(exc)
                    outcome['dt'] = time.monotonic() - t0

            wt = threading.Thread(target=worker)
            wt.start()
            self.assertTrue(accepted.wait(3.0), 'TLS ClientHello must reach server')
            t_cancel = time.monotonic()
            token.cancel()
            wt.join(2.0)
            self.assertFalse(wt.is_alive())
            self.assertTrue(outcome.get('cancelled'), f'Expected CancelledError, got {outcome}')
            self.assertLess(time.monotonic() - t_cancel, 1.0)
        finally:
            release.set()
            for c in conns:
                try:
                    c.close()
                except OSError:
                    pass
            srv.close()
            th.join(2.0)

    def test_http_live_cleanup_and_long_poll_no_self_echo(self):
        origin, token, sid = self.phone_pair(purpose='unified', activePurpose='whiteboard', activeTarget='sidecar')
        try:
            self.post('phone', {
                'action': 'sidecar_sync', 'session': sid, 'active': True,
                'page': 1, 'totalPages': 3, 'width': 1000, 'height': 1400,
                'bgImage': self.image, 'withPdf': False,
            })
            app = bridge._sessions[sid]['server'].app

            # 1) HTTP-only live stroke WITHOUT explicit commit is still pruned when /api/update arrives with matching updateId,
            #    while a newer stroke (updateId=11) currently being drawn is preserved.
            self.request(origin + '/api/live?t=' + token, {
                'op': 'start', 'id': 1, 'client': 'http-c1', 'updateId': 10,
                'pageId': 'sidecar:1', 'scene': 'sidecar', 'sidecarPage': 1,
                'docSize': [1000, 1400], 'k': 'pen', 'c': '#111111', 'w': 3,
                'p': [[100, 100], [180, 120]],
            })
            self.request(origin + '/api/live?t=' + token, {
                'op': 'start', 'id': 2, 'client': 'http-c1', 'updateId': 11,
                'pageId': 'sidecar:1', 'scene': 'sidecar', 'sidecarPage': 1,
                'docSize': [1000, 1400], 'k': 'pen', 'c': '#dc2626', 'w': 3,
                'p': [[220, 200], [260, 220]],
            })
            self.assertEqual(len(app.live_strokes_snapshot()), 2)

            self.request(origin + '/api/update?t=' + token, {
                'doc': {'w': 1000, 'h': 1400, 'infinite': True, 'strokes': [{'k': 'pen', 'c': '#111111', 'w': 3, 'p': [[100, 100], [180, 120]]}]},
                'pageId': 'sidecar:1', 'client': 'http-c1', 'updateId': 10,
            })
            remaining = app.live_strokes_snapshot()
            self.assertEqual([s['id'] for s in remaining], ['2'])

            # HTTP clear_page removes remaining uncommitted live stroke immediately (undo/erase/move path).
            self.request(origin + '/api/live?t=' + token, {
                'op': 'clear_page', 'client': 'http-c1', 'pageId': 'sidecar:1', 'scene': 'sidecar', 'sidecarPage': 1,
            })
            self.assertEqual(app.live_strokes_snapshot(), [])

            # 2) Long-poll for writing client http-c1 must NOT wake or echo its own doc back on /api/update,
            #    but MUST wake immediately on PC state change without echoing own doc.
            _, st0 = self.request(origin + '/api/state?bgMode=url&_c=http-c1&t=' + token)
            poll_out = {}

            def run_poll():
                t0 = time.monotonic()
                st, data = self.request(
                    f"{origin}/api/state?rev={st0['rev']}&seq={st0['seq']}&wait=4&bgMode=url&_c=http-c1&t={token}"
                )
                poll_out['status'] = st
                poll_out['data'] = data
                poll_out['dt'] = time.monotonic() - t0

            th = threading.Thread(target=run_poll)
            th.start()
            time.sleep(0.15)
            # Self-write by http-c1
            self.request(origin + '/api/update?t=' + token, {
                'doc': {'w': 1000, 'h': 1400, 'infinite': True, 'strokes': [
                    {'k': 'pen', 'c': '#111111', 'w': 3, 'p': [[100, 100], [180, 120]]},
                    {'k': 'pen', 'c': '#2563eb', 'w': 3, 'p': [[300, 300], [360, 320]]},
                ]},
                'pageId': 'sidecar:1', 'client': 'http-c1', 'updateId': 12,
            })
            time.sleep(0.25)
            self.assertTrue(th.is_alive(), 'Long-poll must not wake on client own write')

            # PC toggles region-select mode -> wakes http-c1 immediately, still omitting redundant doc echo.
            self.post('phone', {'action': 'sidecar_select_mode', 'session': sid, 'active': True, 'page': 1})
            th.join(2.0)
            self.assertFalse(th.is_alive())
            self.assertEqual(poll_out['status'], 200)
            self.assertTrue(poll_out['data']['sidecarSelectMode'])
            self.assertNotIn('doc', poll_out['data'], 'Own latest doc must not be echoed back to writer')

            # Another client still gets the updated doc.
            _, other_st = self.request(f"{origin}/api/state?rev={st0['rev']}&bgMode=url&_c=other-client&t={token}")
            self.assertIn('doc', other_st)
            self.assertEqual(len(other_st['doc']['strokes']), 2)
        finally:
            self.post('phone', {'action': 'close', 'session': sid})

    def test_cancel_clears_stale_result_and_handles_request_id_races(self):
        origin, token, sid = self.phone_pair(purpose='unified', activePurpose='formula', activeTarget='formula')
        try:
            self.request(origin + '/api/update?t=' + token, {'doc': self.doc, 'pageId': 'p-race'})
            # First recognition succeeds and populates app.result.
            with patch.object(Upstream, 'reply', '$a=1$'):
                self.post('phone', {'action': 'recognize', 'session': sid, 'purpose': 'formula', 'target': 'formula'})
                for _ in range(60):
                    _, st1 = self.post('phone', {'action': 'state', 'session': sid})
                    if not st1['recognizing']:
                        break
                    time.sleep(0.05)
            self.assertEqual(st1['result']['latex'], '$a=1$')

            # Early cancel with requestId before /api/recognize arrives prevents late start.
            _, early = self.request(origin + '/api/cancel_recognize?t=' + token, {'client': 'ph1', 'requestId': 'ph1:99'})
            self.assertFalse(early['cancelled'])
            _, late_start = self.request(origin + '/api/recognize?t=' + token, {'client': 'ph1', 'pageId': 'p-race', 'requestId': 'ph1:99'})
            self.assertFalse(late_start['started'])
            self.assertFalse(late_start['recognizing'])

            # Starting a 2nd recognition clears old target result; stale cancel with wrong requestId cannot kill it.
            entered, release = threading.Event(), threading.Event()
            def slow_recog(_cfg, _doc, _mode, cancel_token=None):
                entered.set()
                if cancel_token is not None:
                    cancel_token.wait(5.0)
                    if cancel_token.is_cancelled:
                        return {'ok': False, 'cancelled': True, 'error': '已取消识别', 'latex': '', 'model': '', 'empty': False}
                else:
                    release.wait(5.0)
                return {'ok': True, 'latex': '$b=2$', 'model': 'm', 'empty': False}

            with patch.object(core, 'recognize_doc', side_effect=slow_recog):
                _, started = self.request(origin + '/api/recognize?t=' + token, {'client': 'ph1', 'pageId': 'p-race', 'requestId': 'ph1:100'})
                self.assertTrue(started['started'])
                self.assertTrue(entered.wait(3.0))

                # Stale cancel for an older requestId must NOT abort ph1:100.
                _, stale_c = self.request(origin + '/api/cancel_recognize?t=' + token, {'client': 'ph1', 'requestId': 'ph1:98'})
                self.assertFalse(stale_c['cancelled'])
                self.assertTrue(stale_c['recognizing'])

                # Matching cancel aborts ph1:100 and leaves result=None (old $a=1$ does not resurrect).
                _, real_c = self.request(origin + '/api/cancel_recognize?t=' + token, {'client': 'ph1', 'requestId': 'ph1:100'})
                self.assertTrue(real_c['cancelled'])
                self.assertFalse(real_c['recognizing'])
                _, st_after = self.post('phone', {'action': 'state', 'session': sid})
                self.assertIsNone(st_after['result'])
        finally:
            self.post('phone', {'action': 'close', 'session': sid})

    def test_sidecar_bg_cleared_when_switching_page_without_bg(self):
        origin, token, sid = self.phone_pair(purpose='unified', activePurpose='whiteboard', activeTarget='sidecar')
        try:
            _, s1 = self.post('phone', {
                'action': 'sidecar_sync', 'session': sid, 'active': True,
                'page': 1, 'totalPages': 3, 'width': 1000, 'height': 1400,
                'bgImage': self.image, 'withPdf': True,
            })
            bg_rev1 = s1['sidecarBgRev']
            self.assertEqual(self.request(origin + f'/api/sidecar_bg?rev={bg_rev1}&t=' + token)[0], 200)

            # Switch to page 2 without bgImage (e.g., snapshot failed) -> old page 1 bg must be cleared.
            _, s2 = self.post('phone', {
                'action': 'sidecar_sync', 'session': sid, 'active': True,
                'page': 2, 'totalPages': 3, 'width': 1000, 'height': 1400,
                'withPdf': False,
            })
            self.assertGreater(s2['sidecarBgRev'], bg_rev1)
            _, phone_s2 = self.request(origin + '/api/state?bgMode=url&t=' + token)
            self.assertNotIn('sidecarBgUrl', phone_s2)
            self.assertNotIn('sidecarBg', phone_s2)
            self.assertEqual(self.request(origin + f"/api/sidecar_bg?rev={s2['sidecarBgRev']}&t=" + token)[0], 404)
        finally:
            self.post('phone', {'action': 'close', 'session': sid})

    def test_latex_postprocessing_and_empty_detection(self):
        # 1. Mixed text + balanced math delimiters must NEVER be re-wrapped in outer $$...$$
        mixed = '$xy$可逆 $\\Longleftrightarrow$ $x$可逆, $y$可逆'
        self.assertEqual(latex_ocr.normalize_delimiters(mixed), mixed)
        self.assertEqual(latex_ocr.normalize_delimiters('\\(a=1\\) 且 \\[b=2\\]'), '$a=1$ 且 $$b=2$$')
        self.assertEqual(latex_ocr.normalize_delimiters('\\begin{equation}\nx^2+1=0\n\\end{equation}'), '$$x^2+1=0$$')
        self.assertEqual(latex_ocr.normalize_delimiters('x^2 + y^2 = 1'), '$$x^2 + y^2 = 1$$')

        # 2. Paragraph normalization cleans stray text-mode LaTeX commands outside math, preserving math internals
        raw_para = '$\\Rightarrow$\\\\\n$$\\begin{aligned}\na &= 1 \\\\\nb &= 2\n\\end{aligned}$$\n$x$ \\quad 有逆\\newline\\hspace{1em}完'
        cleaned_para = latex_ocr.normalize_paragraph(raw_para)
        self.assertIn('$$\\begin{aligned}\na &= 1 \\\\\nb &= 2\n\\end{aligned}$$', cleaned_para)
        self.assertNotIn('\\newline', cleaned_para)
        self.assertNotIn('\\quad', cleaned_para)
        self.assertNotIn('\\hspace', cleaned_para)
        self.assertTrue(cleaned_para.startswith('$\\Rightarrow$\n'))

        # 3. Single-variable and pure-Greek/symbol formulas must NOT be discarded as empty
        for valid_formula in ('$x$', '$\\alpha$', '$\\alpha = \\beta$', '$\\frac{\\alpha}{\\beta}$', '$\\Rightarrow$', '$0$'):
            self.assertFalse(core.is_empty_result(valid_formula), valid_formula)
        for empty_formula in ('', '   ', '$ $', '$$\\begin{array}{c}\\end{array}$$', '未检测到公式', '$.$', '$+$'):
            self.assertTrue(core.is_empty_result(empty_formula), empty_formula)

        # 4. Tiny tight-cropped formula image gets upscaled & padded with white border before OCR
        tight = Image.new('RGB', (80, 24), 'white')
        for px in range(0, 80):
            tight.putpixel((px, 1), (10, 10, 10))
        buf = io.BytesIO()
        tight.save(buf, 'PNG')
        tight_url = 'data:image/png;base64,' + base64.b64encode(buf.getvalue()).decode()
        status, data = self.post('recognize', {'kind': 'image', 'image': tight_url})
        self.assertEqual(status, 200, data)
        sent_url = Upstream.requests[-1]['messages'][0]['content'][1]['image_url']['url']
        sent_img = Image.open(io.BytesIO(base64.b64decode(sent_url.split(',')[1])))
        self.assertGreater(sent_img.width, 80)
        self.assertGreater(sent_img.height, 24)
        self.assertEqual(sent_img.getpixel((0, 0)), (255, 255, 255))

    def test_validation_and_private_configs(self):
        self.assertEqual(self.post('recognize', {'kind': 'image', 'image': 'bad'})[0], 400)
        self.assertEqual(self.post('recognize', {'kind': 'other'})[0], 400)
        self.assertEqual(self.request(self.origin + '/api/formula/phone', {'action': 'start'}, {'Origin': 'http://evil.invalid'})[0], 403)
        for path in ('/tex/config.json', '/airtex/config.json', '/airtex/airtex.log', '/%74ex/config.json'):
            self.assertEqual(self.request(self.origin + path)[0], 403)


if __name__ == '__main__':
    unittest.main(verbosity=2)
