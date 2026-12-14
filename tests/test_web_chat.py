"""Offline web chat protocol tests. Never use a browser profile, Google or an API key."""
import json
from pathlib import Path
import sys
import unittest
import urllib.request
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app.services import web_chat, web_chat_window
from app.services.web_chat_stream import (
    Settlement, WebChatError, compose, compose_continuation, conversation_digest, extract, image_ref, incomplete_code,
)
import test_api_manager as fixtures
from test_api_manager import Fixture, Upstream


def frame(text, busy=False, done=True):
    return {'text': text, 'busy': busy, 'done': done, 'ready': not busy}


class TransportTests(unittest.TestCase):
    def test_frame_rewrite_and_late_body_after_stop_disappears(self):
        state = Settlement('123AB')
        begin, end = 'RDRBEGIN123AB\n', '\nRDREND123AB'
        self.assertFalse(state.update(frame('', True, False), 0))
        self.assertFalse(state.update(frame(begin + '草稿'), 1))
        self.assertFalse(state.update(frame(begin + '草稿'), 20))
        self.assertFalse(state.update(frame(begin + '改写', True, False), 21))
        self.assertFalse(state.update(frame(begin + '结论\n```tikz\n\\begin{tikzpicture}'), 22))
        self.assertFalse(state.update(frame(begin + '结论\n```tikz\n\\begin{tikzpicture}'), 39))
        final = '结论\n```tikz\n\\begin{tikzpicture}\n\\end{tikzpicture}\n```'
        self.assertFalse(state.update(frame(begin + final + end), 40))
        self.assertFalse(state.update(frame(begin + final + end, True), 42))
        self.assertFalse(state.update(frame(begin + final + end), 43))
        self.assertTrue(state.update(frame(begin + final + end), 45))
        self.assertEqual(state.final(begin + '草稿'), final)
        self.assertEqual(state.final(begin + '**原文**\n' + final + end), '**原文**\n' + final)
        # Simulate a last-minute DOM replacement while the Copy action is pending.
        self.assertFalse(state.update(frame(begin + '补充\n' + final + end), 46))

    def test_missing_marker_and_unclosed_code_never_complete(self):
        for raw in ('RDRBEGINABCD\nhalf', '```tikz\nincomplete', r'\begin{tikzpicture}'):
            state = Settlement('ABCD')
            self.assertFalse(state.update(frame(raw), 0))
            with self.assertRaises(WebChatError):
                state.update(frame(raw), 92)
        self.assertEqual(extract('RDRBEGIN1234\nok\nRDREND12', '1234').text, 'ok')
        self.assertEqual(extract('RDRBE', '1234').text, '')
        self.assertEqual(extract('RDRBEGIN1234\n**ok**\nRDREND1234', '1234').text, '**ok**')

    def test_unframed_answer_needs_long_stability_and_activity(self):
        state = Settlement('xyz')
        self.assertFalse(state.update(frame('partial', False, False), 0))
        self.assertFalse(state.update(frame('partial', False, False), 200))
        self.assertFalse(state.update(frame('partial'), 204))
        self.assertFalse(state.update(frame('partial'), 213))
        self.assertFalse(state.update(frame('corrected'), 214))
        self.assertTrue(state.update(frame('corrected'), 228))
        self.assertEqual(state.final('old'), 'corrected')
        self.assertFalse(state.update(frame('a longer response written in stages'), 230))
        self.assertTrue(state.update(frame('a longer response written in stages'), 246))
        self.assertEqual(state.final('a longer response written in stages\nfinal line'),
                         'a longer response written in stages\nfinal line')

    def test_virtualized_start_and_late_tikz_cannot_commit_a_tail(self):
        state = Settlement('TEST')
        start, end = 'RDRBEGINTEST\n', '\nRDRENDTEST'
        full = start + '第一段\n结尾' + end
        self.assertFalse(state.update(frame(start + '第一段'), 0))
        self.assertFalse(state.update(frame('结尾' + end), 3))
        self.assertFalse(state.update(frame('结尾' + end), 7))
        with self.assertRaises(WebChatError):
            state.final('结尾' + end)
        self.assertEqual(state.final(full), '第一段\n结尾')
        broken = start + '第一段\n```tikz\n\\begin{tikzpicture}' + end
        self.assertFalse(state.update(frame(broken), 8))
        self.assertFalse(state.update(frame(broken), 11))
        self.assertFalse(state.update(frame(full), 12))
        self.assertTrue(state.update(frame(full), 14))
        self.assertEqual(state.final('结尾' + end), '第一段\n结尾')

    def test_frozen_copy_is_invalidated_if_generation_resumes(self):
        start, end = 'RDRBEGINTEST\n', '\nRDRENDTEST'
        partial = frame(start + '第一段')
        resumed = frame(start + '第二段', True, False)
        final = frame(start + '两段都在' + end)
        frames = iter([partial, partial, resumed, final, final, final])
        copies = iter([start + '旧版' + end, start + '旧版' + end, final['text']])
        def call(op):
            return dict(next(frames), hasTurn=True) if op == 'snapshot' else {'copied': next(copies)}
        with patch.object(web_chat.time, 'monotonic', side_effect=range(0, 120, 6)), \
                patch.object(web_chat.time, 'sleep'):
            self.assertEqual(web_chat._collect(call, 'TEST', lambda _: None), '两段都在')

    def test_frozen_screen_needs_two_complete_copies(self):
        sample = dict(frame('RDRBEGINTEST\n第一段'), hasTurn=True, visible=False)
        raw = 'RDRBEGINTEST\n第一段\n正文结尾\nRDRENDTEST'
        copies = iter(['RDRBEGINTEST\n第一段', raw, raw])
        def call(op):
            return sample if op == 'snapshot' else {'copied': next(copies)}
        with patch.object(web_chat.time, 'monotonic', side_effect=range(0, 120, 6)), \
                patch.object(web_chat.time, 'sleep'):
            self.assertEqual(web_chat._collect(call, 'TEST', lambda _: None), '第一段\n正文结尾')
        self.assertIsNone(next(copies, None))

    def test_prompt_roles_images_and_private_fields(self):
        image = {'type': 'image_url', 'image_url': {'url': 'data:image/png;base64,UE5H'}}
        messages = [{'role': 'user', 'content': [image]},
                    {'role': 'assistant', 'content': 'first answer', 'reasoning_content': 'PRIVATE', '_reader_model': 'PRIVATE'},
                    {'role': 'user', 'content': [{'type': 'text', 'text': 'follow up'}, image]}]
        text, files, token = compose(messages)
        self.assertNotIn('PRIVATE', text)
        self.assertLess(text.index('reader-01'), text.index('first answer'))
        self.assertLess(text.index('first answer'), text.index('follow up'))
        self.assertIn('reader-02.png', text)
        self.assertEqual([f['data'] for f in files], ['UE5H', 'UE5H'])
        self.assertNotEqual(compose(messages)[2], token)
        image['image_url']['url'] = 'file:///sensitive'
        with self.assertRaises(WebChatError):
            compose(messages)

    def test_extract_preserves_fence_and_short_r_lines(self):
        # Closing marker glued directly after triple backticks must not eat the fence.
        glued = 'RDRBEGIN1234\n```tikz\n\\begin{tikzpicture}\n\\end{tikzpicture}\n```RDREND1234'
        ans = extract(glued, '1234')
        self.assertTrue(ans.complete)
        self.assertTrue(ans.text.endswith('```'))
        # Unframed answers ending with 'R' or 'RD' must not be clipped.
        self.assertEqual(extract('Result is in\nR', '1234').text, 'Result is in\nR')
        self.assertEqual(extract('RD', '1234').text, 'RD')
        # Inline backtick mention of \begin{tikzpicture} must not be treated as unclosed TikZ.
        self.assertFalse(incomplete_code('Use `\\begin{tikzpicture}` to start a figure.'))

    def test_local_files_and_continuation_compose(self):
        image = {'type': 'image_url', 'image_url': {'url': 'data:image/png;base64,UE5H'}}
        msg1 = {'role': 'user', 'content': [image, {'type': 'text', 'text': 'q1'}]}
        msg2 = {'role': 'assistant', 'content': 'a1'}
        msg3 = {'role': 'user', 'content': [{'type': 'text', 'text': 'q2'}]}
        text, files, token = compose([msg1, msg2, msg3], local_files=True)
        self.assertEqual(len(files), 1)
        self.assertNotIn('data', files[0])
        self.assertEqual(files[0]['ref'], image_ref('UE5H'))
        cont_text, cont_files, cont_token = compose_continuation(msg3, local_files=True)
        self.assertEqual(cont_files, [])
        self.assertIn('q2', cont_text)
        self.assertNotIn('q1', cont_text)
        self.assertNotIn('a1', cont_text)
        self.assertIn('RDRBEGIN' + cont_token, cont_text)

    def test_watch_mode_thinking_status_and_warm_continuation_flow(self):
        web_chat.clear_warm_session()
        self.addCleanup(web_chat.clear_warm_session)
        statuses = []
        calls = []

        def run_turn(messages, *, stale_once=False):
            token_box = ['']
            watch_calls = [0]

            def call(op, **payload):
                calls.append((op, payload))
                if op == 'start':
                    reused = bool(payload.get('warmId'))
                    continued = bool(reused and payload.get('expectSession'))
                    return {'opened': True, 'compact': False, 'reused': reused,
                            'continued': continued, 'warmId': payload.get('warmId') or '10:20', 'watch': True}
                if op == 'prepare':
                    if stale_once and payload.get('continueTurn'):
                        return {'staleSession': True}
                    marker = [line for line in payload['text'].splitlines() if line.startswith('第一行必须是 RDRBEGIN')][0]
                    token_box[0] = marker.split('RDRBEGIN')[1]
                    return {'sent': True}
                if op == 'watch':
                    watch_calls[0] += 1
                    tok = token_box[0]
                    if watch_calls[0] == 1:
                        return {'text': '', 'busy': True, 'done': False, 'ready': False,
                                'thinking': True, 'hasTurn': True, 'visible': True, 'version': 1, 'unchanged': False}
                    if watch_calls[0] == 2:
                        return {'text': f'RDRBEGIN{tok}\n答案\nRDREND{tok}', 'busy': False, 'done': True,
                                'ready': True, 'thinking': False, 'hasTurn': True, 'visible': True, 'version': 2, 'unchanged': False}
                    return {'unchanged': True, 'busy': False, 'done': True, 'ready': True,
                            'thinking': False, 'hasTurn': True, 'visible': True, 'version': 2}
                if op == 'copy':
                    tok = token_box[0]
                    return {'copied': f'RDRBEGIN{tok}\n**答案**\nRDREND{tok}'}
                if op == 'commit':
                    return {'kept': True}
                raise AssertionError('unexpected op ' + op)

            with patch.object(web_chat_window, 'os') as win_os, \
                    patch.object(web_chat.time, 'monotonic', side_effect=[0, 1, 2, 3, 4, 5, 6, 7]), \
                    patch.object(web_chat.time, 'sleep'):
                win_os.name = 'posix'
                return web_chat._ask('web:gemini', '4 Neon', 'medium', messages, 'sys',
                                     lambda ev: statuses.append(ev), call, local_files=True)

        m1 = [{'role': 'user', 'content': 'first'}]
        self.assertEqual(run_turn(m1), '**答案**')
        self.assertTrue(any(ev.get('status') == '模型正在深度思考…' for ev in statuses))
        # Turn 2: exact continuation should pass expectSession and continueTurn=True with prompt=''
        calls.clear()
        m2 = m1 + [{'role': 'assistant', 'content': '**答案**'}, {'role': 'user', 'content': 'second'}]
        self.assertEqual(run_turn(m2), '**答案**')
        start_payload = dict(calls)['start']
        prep_payload = dict(calls)['prepare']
        self.assertTrue(start_payload.get('expectSession'))
        self.assertTrue(prep_payload.get('continueTurn'))
        self.assertEqual(prep_payload.get('prompt'), '')
        self.assertNotIn('first', prep_payload['text'])
        # Turn 3: staleSession falls back transparently to full replay with forceReset=True
        calls.clear()
        m3 = m2 + [{'role': 'assistant', 'content': '**答案**'}, {'role': 'user', 'content': 'third'}]
        self.assertEqual(run_turn(m3, stale_once=True), '**答案**')
        prep_calls = [p for op, p in calls if op == 'prepare']
        self.assertEqual(len(prep_calls), 2)
        self.assertTrue(prep_calls[0]['continueTurn'])
        self.assertFalse(prep_calls[1]['continueTurn'])
        self.assertTrue(prep_calls[1]['forceReset'])
        self.assertIn('first', prep_calls[1]['text'])


class WindowTests(unittest.TestCase):
    def test_position_and_expand_before_preparing_without_activation(self):
        import ctypes
        from ctypes import wintypes
        win = web_chat_window.windows
        user = Mock()
        def set_pid(_hwnd, pointer):
            pointer._obj.value = 123
        user.GetWindowThreadProcessId.side_effect = set_pid
        user.GetSystemMetrics.side_effect = {80: 1, 0: 1920, 1: 1080}.get
        apis = ctypes, wintypes, user, None, None, None
        call = Mock(return_value={'opened': True, 'compact': True})
        with patch.object(web_chat_window, 'os') as system, \
                patch.object(win, '_win32_apis', return_value=apis), \
                patch.object(web_chat_window, '_find_window', return_value=(70, 123)):
            system.name = 'nt'
            with web_chat_window.chat_window(call, 'web:gemini'):
                self.assertTrue(call.call_args.kwargs['compact'])
                user.SetWindowPos.assert_called_once_with(70, win.HWND_TOPMOST, 1904, 1068, 1150, 740,
                                                         win.SWP_NOACTIVATE)
            user.SetWindowPos.assert_called_with(70, win.HWND_NOTOPMOST, 0, 0, 0, 0,
                                                win.SWP_NOACTIVATE | win.SWP_NOMOVE | win.SWP_NOSIZE)
            user.SetWindowPos.return_value = False
            with self.assertRaises(WebChatError), web_chat_window.chat_window(call, 'web:gemini'):
                self.fail('must not navigate a window if positioning failed')
        user.SetForegroundWindow.assert_not_called()
        user.ShowWindow.assert_not_called()

    def test_warm_window_parks_to_bottom_and_reuses_cached_hwnd(self):
        import ctypes
        from ctypes import wintypes
        web_chat_window.forget_warm()
        self.addCleanup(web_chat_window.forget_warm)
        win = web_chat_window.windows
        user = Mock()
        user._is_real_win32 = False
        user.IsWindow.return_value = True
        user.IsWindowVisible.return_value = True
        def set_pid(_hwnd, pointer):
            pointer._obj.value = 456
        def set_cls(_hwnd, buf, _size):
            buf.value = 'Chrome_WidgetWin_1'
            return len(buf.value)
        user.GetWindowThreadProcessId.side_effect = set_pid
        user.GetClassNameW.side_effect = set_cls
        user.GetSystemMetrics.side_effect = {80: 1, 0: 1920, 1: 1080}.get
        apis = ctypes, wintypes, user, None, None, None
        call1 = Mock(return_value={'opened': True, 'compact': True, 'reused': False, 'warmId': '9:10'})
        call2 = Mock(return_value={'opened': True, 'compact': True, 'reused': True, 'continued': True, 'warmId': '9:10'})
        with patch.object(web_chat_window, 'os') as system, \
                patch.object(win, '_win32_apis', return_value=apis), \
                patch.object(web_chat_window, '_find_window', return_value=(77, 456)) as finder:
            system.name = 'nt'
            with web_chat_window.chat_window(call1, 'web:gemini') as info:
                info['keep_warm'] = True
            self.assertEqual(finder.call_count, 1)
            # Parked to HWND_BOTTOM after HWND_NOTOPMOST
            self.assertEqual(user.SetWindowPos.call_args_list[-2].args[:2], (77, win.HWND_NOTOPMOST))
            self.assertEqual(user.SetWindowPos.call_args_list[-1].args[:2], (77, win.HWND_BOTTOM))
            # Turn 2 reuses cached hwnd without scanning desktop windows again
            with web_chat_window.chat_window(call2, 'web:gemini', expect_session='s1', warm_id='9:10') as info2:
                self.assertTrue(info2['continued'])
            self.assertEqual(finder.call_count, 1)
            self.assertEqual(call2.call_args.kwargs['warmId'], '9:10')


class RouteTests(unittest.TestCase):
    request, update = fixtures.ManagerTests.request, fixtures.ManagerTests.update

    def setUp(self):
        self.fx = Fixture()
        self.addCleanup(self.fx.close)
        Upstream.calls.clear()

    def test_website_requests_use_prompt_without_calling_apis(self):
        self.update('chat', prompt='my master prompt')
        self.update('chat_gemini', prompt='')
        _, cfg = self.request('/api/ai-config')
        self.assertEqual([entry['id'] for entry in cfg['web_chat']], ['web:gemini', 'web:aistudio'])
        body = {'model': 'web:gemini', 'stream': True, 'web_chat': {'model': '4 Neon', 'thinking': 'medium'},
                'messages': [{'role': 'user', 'content': 'exercise'}]}

        def generate(site, model, level, messages, prompt, emit, call):
            emit({'delta': 'preview'})
            return 'final'
        with patch.object(web_chat, '_ask', side_effect=generate) as ask:
            status, data = self.request('/api/chat', body)
            self.assertEqual(status, 200)
            self.assertIn(b'"delta": "preview"', data)
            self.assertIn(b'"snapshot": "final"', data)
            self.assertIn(b'"done": true', data)
            self.assertEqual(ask.call_args.args[:5], ('web:gemini', '4 Neon', 'medium', body['messages'], 'my master prompt'))
            self.update('chat_gemini', prompt='custom for Gemini')
            _, data = self.request('/api/chat', dict(body, model='web:aistudio'))
            self.assertIn(b'"snapshot": "final"', data)
            self.assertEqual(ask.call_args.args[4], 'custom for Gemini')
        self.assertFalse(Upstream.calls)

    def test_fail_closed_and_local_only(self):
        msg = {'messages': [{'role': 'user', 'content': 'test'}], 'stream': True}
        for data in ({'model': 'web:other'}, {'model': 'model-chat', 'web_chat': {}},
                     {'model': 'web:aistudio', 'web_chat': {'thinking': 'bad'}}):
            self.assertEqual(self.request('/api/chat', dict(msg, **data))[0], 400)
        with patch.object(web_chat, '_ask', side_effect=RuntimeError('PRIVATE')):
            _, data = self.request('/api/chat', dict(msg, model='web:gemini'))
            self.assertIn(b'"error"', data)
            self.assertNotIn(b'PRIVATE', data)
            self.assertNotIn(b'"done"', data)
        action = {'action': 'models', 'model': 'web:aistudio', 'stream': True}
        self.assertEqual(self.request('/api/web-chat', action, headers={'Origin': 'https://example.org'})[0], 403)
        self.assertEqual(self.request('/api/web-chat', dict(action, model='https://example.org'))[0], 400)
        self.assertEqual(self.request('/api/web-chat/result', {'id': 'stale'})[0], 410)
        self.assertEqual(self.request('/api/web-chat/result', {'id': 'stale'},
                                      headers={'Origin': 'https://example.org'})[0], 403)
        self.assertFalse(Upstream.calls)

    def test_extension_posts_are_bound_to_their_own_stream(self):
        url = 'http://127.0.0.1:%s/api/web-chat' % self.fx.reader.server_port
        def stream(site):
            body = json.dumps({'model': site, 'action': 'models', 'stream': True}).encode()
            req = urllib.request.Request(url, data=body, headers={'Content-Type': 'application/json'})
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            return opener.open(req, timeout=5)

        def read(response):
            chunk = response.readline()
            self.assertTrue(chunk.startswith(b'data: '))
            response.readline()
            return json.loads(chunk[6:])

        with stream('web:gemini') as one, stream('web:aistudio') as two:
            a, b = read(one)['bridge'], read(two)['bridge']
            self.assertEqual(a['site'], 'web:gemini')
            self.assertEqual(b['site'], 'web:aistudio')
            self.assertNotEqual(a['id'], b['id'])
            for job, response in ((b, two), (a, one)):
                reply = {'id': job['id'], 'models': [job['site']]}
                self.assertEqual(self.request('/api/web-chat/result', reply)[0], 200)
                self.assertEqual(read(response), {'web_models': [job['site']], 'done': True})
                self.assertEqual(response.read(), b'')
                self.assertEqual(self.request('/api/web-chat/result', reply)[0], 410)

    def test_release_action_and_fifo_result_queue(self):
        status, data = self.request('/api/web-chat', {'action': 'release'})
        self.assertEqual(status, 200)
        self.assertEqual(data, {'ok': True})
        # Verify FIFO queue accepts concurrent result + async error without dropping the second post with 410.
        url = 'http://127.0.0.1:%s/api/web-chat' % self.fx.reader.server_port
        body = json.dumps({'model': 'web:gemini', 'action': 'models', 'stream': True}).encode()
        req = urllib.request.Request(url, data=body, headers={'Content-Type': 'application/json'})
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(req, timeout=5) as resp:
            line = resp.readline()
            resp.readline()
            bridge = json.loads(line[6:])['bridge']
            # Send a mismatched seq first, then a matching seq; both must return 200 and stream completes cleanly.
            self.assertEqual(self.request('/api/web-chat/result', {'id': bridge['id'], 'seq': 999, 'models': ['stale']})[0], 200)
            self.assertEqual(self.request('/api/web-chat/result', {'id': bridge['id'], 'seq': bridge['seq'], 'models': ['fresh']})[0], 200)
            final = json.loads(resp.readline()[6:])
            self.assertEqual(final, {'web_models': ['fresh'], 'done': True})


if __name__ == '__main__':
    unittest.main()
