"""Real child-process lifecycle and verified-download tests; no external network."""
import hashlib
import io
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import phone_tunnel as module


class TunnelTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.patch = patch.object(module, 'TOOL_DIR', Path(self.directory.name))
        self.patch.start()

    def tearDown(self):
        self.patch.stop()
        self.directory.cleanup()

    def wait_status(self, tunnel, status):
        deadline = time.monotonic() + 6
        while time.monotonic() < deadline:
            if tunnel.snapshot()['status'] == status:
                return tunnel.snapshot()
            time.sleep(.02)
        self.fail(f'Expected {status}, got {tunnel.snapshot()}')

    def launch(self, script):
        original = subprocess.Popen
        def spawn(command, **kwargs):
            self.assertIn('http://127.0.0.1:34567', command)
            self.assertNotIn('8080', ' '.join(command))
            self.assertEqual(command[command.index('--protocol') + 1], 'http2')
            self.assertEqual(Path(command[command.index('--config') + 1]).read_text(), '{}\n')
            return original([sys.executable, '-u', '-c', script], **kwargs)
        return patch.object(module.subprocess, 'Popen', side_effect=spawn)

    def test_ready_stop_terminates_child_and_removes_temporary_config(self):
        script = "import time; print('https://synthetic-board.trycloudflare.com'); print('Registered tunnel connection connIndex=0'); time.sleep(30)"
        tunnel = module.QuickTunnel(34567)
        with patch.object(module, 'executable', return_value=sys.executable), self.launch(script):
            try:
                tunnel.start()
                self.assertEqual(self.wait_status(tunnel, 'ready')['url'], 'https://synthetic-board.trycloudflare.com')
                tunnel.start()
            finally:
                tunnel.stop()
                tunnel.thread.join(5)
            self.assertIsNotNone(tunnel.process.poll())
            self.assertEqual(list(Path(self.directory.name).iterdir()), [])

    def test_process_exit_and_timeout_invalidate_public_address(self):
        tunnel = module.QuickTunnel(34567)
        with patch.object(module, 'executable', return_value=sys.executable), self.launch("print('https://synthetic-board.trycloudflare.com')"):
            tunnel.start()
            state = self.wait_status(tunnel, 'error')
            self.assertEqual(state['url'], '')
            tunnel.stop(); tunnel.thread.join(5)
        tunnel = module.QuickTunnel(34567)
        with patch.object(module, 'executable', return_value=sys.executable), self.launch('import time; time.sleep(30)'):
            try:
                tunnel.start()
                while tunnel.process is None:
                    time.sleep(.01)
                # Invoke the watchdog deterministically without waiting 90 seconds.
                tunnel.connected = Mock(wait=Mock(return_value=False))
                tunnel._timeout()
                self.assertIn('超时', self.wait_status(tunnel, 'error')['message'])
            finally:
                tunnel.stop(); tunnel.thread.join(5)

    def test_close_during_install_cannot_spawn_late_process(self):
        entered, release = threading.Event(), threading.Event()
        def install(cancel, progress):
            entered.set(); release.wait(3)
            return sys.executable
        tunnel = module.QuickTunnel(34567)
        with patch.object(module, 'executable', side_effect=install), patch.object(module.subprocess, 'Popen') as spawn:
            tunnel.start(); self.assertTrue(entered.wait(2))
            tunnel.stop(); release.set(); tunnel.thread.join(5)
            spawn.assert_not_called()

    def test_reader_port_is_never_an_origin(self):
        for port in (8080, 0, -1, 65536, '34567'):
            with self.assertRaises(ValueError):
                module.QuickTunnel(port)

    @unittest.skipUnless(os.name == 'nt', 'Windows bundled tool')
    def test_download_checksum_and_cancellation(self):
        payload = b'synthetic executable, never run'
        class Response(io.BytesIO):
            headers = {'Content-Length': str(len(payload))}
        with patch.dict(os.environ, {'PDF_READER_CLOUDFLARED': ''}), \
                patch.object(module, 'SHA256', hashlib.sha256(payload).hexdigest()), \
                patch.object(module.urllib.request, 'urlopen', side_effect=lambda *a, **k: Response(payload)) as download:
            tool = module.executable(threading.Event(), Mock())
            self.assertEqual(Path(tool).read_bytes(), payload)
            self.assertEqual(module.executable(threading.Event(), Mock()), tool)
            self.assertEqual(download.call_count, 1)
            Path(tool).unlink()
            with patch.object(module, 'SHA256', '0' * 64), self.assertRaisesRegex(RuntimeError, '校验失败'):
                module.executable(threading.Event(), Mock())
            self.assertEqual(list(Path(self.directory.name).iterdir()), [])
            cancel = threading.Event()
            def progress(*args):
                cancel.set()
            self.assertIsNone(module.executable(cancel, progress))
            self.assertEqual(list(Path(self.directory.name).iterdir()), [])

    def test_verified_tunnel_waits_for_dns_and_health_before_exposing_url(self):
        script = (
            "import time; "
            "print('https://verify-board.trycloudflare.com', flush=True); "
            "print('Registered tunnel connection connIndex=0', flush=True); "
            "time.sleep(30)"
        )
        dns_calls = iter([(3, []), (3, []), (0, ['104.16.230.132'])])
        health_calls = iter([(False, 'http_530'), (True, 'ok')])
        health_gate = threading.Event()

        def fake_dns(host):
            self.assertEqual(host, 'verify-board.trycloudflare.com')
            return next(dns_calls, (0, ['104.16.230.132']))

        def fake_health(url, **kwargs):
            self.assertEqual(url, 'https://verify-board.trycloudflare.com')
            self.assertEqual(kwargs.get('token'), 'tok-v')
            self.assertEqual(kwargs.get('expected_session'), 'sess-v')
            self.assertEqual(kwargs.get('resolve_ip'), '104.16.230.132')
            res = next(health_calls, (True, 'ok'))
            if not res[0]:
                health_gate.wait(2)
            return res

        tunnel = module.QuickTunnel(34567)
        tunnel.configure_probe(token='tok-v', session='sess-v', verify=True)
        with patch.object(module, '_open_tunnelmole_ws', side_effect=OSError('offline')), \
                patch.object(module, 'executable', return_value=sys.executable), \
                patch.object(module, '_provision_cf_quick_tunnel', return_value=(None, 'fallback')), \
                self.launch(script), \
                patch.object(module, '_check_cf_dns_published', side_effect=fake_dns), \
                patch.object(module, '_probe_https_health', side_effect=fake_health), \
                patch.object(module, '_prewarm_dns') as prewarm, \
                patch.object(module, 'CF_DNS_POLL_INTERVAL', 0.05), \
                patch.object(module, 'CF_HEALTH_POLL_INTERVAL', 0.05), \
                patch.object(module, 'CF_RETRY_DELAYS', (0.0, 0.0, 0.0)):
            try:
                tunnel.start()
                verifying = self.wait_status(tunnel, 'verifying')
                self.assertEqual(verifying['url'], '', 'Premature URL must stay hidden while verifying')
                health_gate.set()
                ready = self.wait_status(tunnel, 'ready')
                self.assertEqual(ready['url'], 'https://verify-board.trycloudflare.com')
                self.assertEqual(tunnel.provider, 'cloudflare')
                prewarm.assert_called_once_with('verify-board.trycloudflare.com')
            finally:
                health_gate.set()
                tunnel.stop()
                tunnel.thread.join(5)

    def test_rate_limited_cloudflare_retries_and_recovers(self):
        original = subprocess.Popen
        attempts = []

        def spawn(command, **kwargs):
            idx = len(attempts)
            attempts.append(command)
            if idx == 0:
                code = "print('quick tunnel provisioning failed with status 429: [10000] Tunnelstore request failed', flush=True)"
            else:
                code = (
                    "import time; "
                    "print('https://recovered-board.trycloudflare.com', flush=True); "
                    "print('Registered tunnel connection connIndex=0', flush=True); "
                    "time.sleep(30)"
                )
            return original([sys.executable, '-u', '-c', code], **kwargs)

        tunnel = module.QuickTunnel(34567)
        tunnel.configure_probe(token='tok-r', session='sess-r', verify=True)
        with patch.object(module, '_open_tunnelmole_ws', side_effect=OSError('offline')), \
                patch.object(module, 'executable', return_value=sys.executable), \
                patch.object(module, '_provision_cf_quick_tunnel', return_value=(None, 'fallback')), \
                patch.object(module.subprocess, 'Popen', side_effect=spawn), \
                patch.object(module, '_check_cf_dns_published', return_value=(0, ['104.16.230.132'])), \
                patch.object(module, '_probe_https_health', return_value=(True, 'ok')), \
                patch.object(module, '_prewarm_dns'), \
                patch.object(module, 'CF_RETRY_DELAYS', (0.0, 0.0, 0.0)):
            try:
                tunnel.start()
                ready = self.wait_status(tunnel, 'ready')
                self.assertEqual(ready['url'], 'https://recovered-board.trycloudflare.com')
                self.assertEqual(len(attempts), 2)
            finally:
                tunnel.stop()
                tunnel.thread.join(5)

    def test_sustained_429_falls_back_to_ssh_localhost_run(self):
        original = subprocess.Popen
        seen_ssh = []

        def spawn(command, **kwargs):
            if 'nokey@localhost.run' in command:
                seen_ssh.append(command)
                self.assertIn('80:127.0.0.1:34567', command)
                self.assertNotIn('8080', ' '.join(command))
                code = (
                    "import time; "
                    "print('{\"data\":{\"address\":\"fallback123.app.lhr.life\",\"message\":\"https://fallback123.app.lhr.life\"}}', flush=True); "
                    "time.sleep(30)"
                )
            else:
                code = "print('quick tunnel provisioning failed with status 429: [10000] Tunnelstore request failed', flush=True)"
            return original([sys.executable, '-u', '-c', code], **kwargs)

        tunnel = module.QuickTunnel(34567)
        tunnel.configure_probe(token='tok-fb', session='sess-fb', verify=True)
        with patch.object(module, '_open_tunnelmole_ws', side_effect=OSError('offline')), \
                patch.object(module, 'executable', return_value=sys.executable), \
                patch.object(module, '_provision_cf_quick_tunnel', return_value=(None, 'fallback')), \
                patch.object(module, '_find_ssh_executable', return_value=sys.executable), \
                patch.object(module.subprocess, 'Popen', side_effect=spawn), \
                patch.object(module, '_probe_https_health', return_value=(True, 'ok')), \
                patch.object(module, 'CF_RETRY_DELAYS', (0.0, 0.0, 0.0)):
            try:
                tunnel.start()
                ready = self.wait_status(tunnel, 'ready')
                self.assertEqual(ready['url'], 'https://fallback123.app.lhr.life')
                self.assertEqual(tunnel.provider, 'localhost.run')
                self.assertIn('备用', ready['message'])
                self.assertEqual(len(seen_ssh), 1)
            finally:
                tunnel.stop()
                tunnel.thread.join(5)
            self.assertEqual(list(Path(self.directory.name).iterdir()), [])

    def test_unhealthy_ghost_cloudflare_tunnel_falls_back_cleanly(self):
        original = subprocess.Popen

        def spawn(command, **kwargs):
            if 'nokey@localhost.run' in command:
                code = "import time; print('https://healthy-fb.app.lhr.life', flush=True); time.sleep(30)"
            else:
                code = (
                    "import time; "
                    "print('https://ghost-board.trycloudflare.com', flush=True); "
                    "print('Registered tunnel connection connIndex=0', flush=True); "
                    "time.sleep(30)"
                )
            return original([sys.executable, '-u', '-c', code], **kwargs)

        tunnel = module.QuickTunnel(34567)
        tunnel.configure_probe(token='tok-g', session='sess-g', verify=True)
        with patch.object(module, '_open_tunnelmole_ws', side_effect=OSError('offline')), \
                patch.object(module, 'executable', return_value=sys.executable), \
                patch.object(module, '_provision_cf_quick_tunnel', return_value=(None, 'fallback')), \
                patch.object(module, '_find_ssh_executable', return_value=sys.executable), \
                patch.object(module.subprocess, 'Popen', side_effect=spawn), \
                patch.object(module, '_check_cf_dns_published', return_value=(3, [])), \
                patch.object(module, '_probe_https_health', return_value=(True, 'ok')), \
                patch.object(module, 'CF_DNS_WAIT_SECONDS', 0.15), \
                patch.object(module, 'CF_DNS_POLL_INTERVAL', 0.05), \
                patch.object(module, 'CF_RETRY_DELAYS', (0.0, 0.0, 0.0)):
            try:
                tunnel.start()
                ready = self.wait_status(tunnel, 'ready')
                self.assertEqual(ready['url'], 'https://healthy-fb.app.lhr.life')
                self.assertEqual(tunnel.provider, 'localhost.run')
            finally:
                tunnel.stop()
                tunnel.thread.join(5)
            self.assertEqual(list(Path(self.directory.name).iterdir()), [])

    def test_python_provisioned_4ha_cloudflare_tunnel_and_cleanup(self):
        original = subprocess.Popen
        creds = {
            'id': 'tid-ha-001',
            'account_tag': 'acct-ha-001',
            'secret': 'c2VjcmV0',
            'hostname': 'fast-ha-board.trycloudflare.com',
        }
        seen_configs = []

        def spawn(command, **kwargs):
            self.assertIn('run', command)
            self.assertEqual(command[-1], 'tid-ha-001')
            self.assertNotIn('--url', command)
            self.assertNotIn('8080', ' '.join(command))
            cfg_path = Path(command[command.index('--config') + 1])
            cfg_text = cfg_path.read_text(encoding='utf-8')
            self.assertIn('http://127.0.0.1:34567', cfg_text)
            self.assertNotIn('8080', cfg_text)
            creds_path = cfg_path.parent / 'creds.json'
            self.assertTrue(creds_path.is_file())
            self.assertIn('tid-ha-001', creds_path.read_text(encoding='utf-8'))
            seen_configs.append(cfg_path)
            code = (
                "import time; "
                "print('Registered tunnel connection connIndex=0', flush=True); "
                "print('Registered tunnel connection connIndex=1', flush=True); "
                "time.sleep(0.15); "
                "print('Unregistered tunnel connection connIndex=0', flush=True); "
                "time.sleep(30)"
            )
            return original([sys.executable, '-u', '-c', code], **kwargs)

        tunnel = module.QuickTunnel(34567)
        tunnel.configure_probe(token='tok-ha', session='sess-ha', verify=True)
        with patch.object(module, '_open_tunnelmole_ws', side_effect=OSError('offline')), \
                patch.object(module, 'executable', return_value=sys.executable), \
                patch.object(module, '_provision_cf_quick_tunnel', return_value=(creds, 'ok')), \
                patch.object(module.subprocess, 'Popen', side_effect=spawn), \
                patch.object(module, '_check_cf_dns_published', return_value=(0, ['104.16.230.132'])), \
                patch.object(module, '_probe_https_health', return_value=(True, 'ok')), \
                patch.object(module, '_prewarm_dns') as prewarm:
            try:
                tunnel.start()
                ready = self.wait_status(tunnel, 'ready')
                self.assertEqual(ready['url'], 'https://fast-ha-board.trycloudflare.com')
                self.assertEqual(tunnel.provider, 'cloudflare')
                # Wait past the connIndex=0 unregister; connIndex=1 keeps tunnel ready without flicker.
                time.sleep(0.25)
                self.assertEqual(tunnel.snapshot()['status'], 'ready')
                prewarm.assert_called_once_with('fast-ha-board.trycloudflare.com')
            finally:
                tunnel.stop()
                tunnel.thread.join(5)
            self.assertEqual(len(seen_configs), 1)
            self.assertEqual(list(Path(self.directory.name).iterdir()), [])

    def test_python_provision_429_skips_cf_and_falls_back_to_ssh(self):
        original = subprocess.Popen
        spawned_cmds = []

        def spawn(command, **kwargs):
            spawned_cmds.append(command)
            self.assertIn('nokey@localhost.run', command)
            code = "import time; print('https://fb-after-429.app.lhr.life', flush=True); time.sleep(30)"
            return original([sys.executable, '-u', '-c', code], **kwargs)

        tunnel = module.QuickTunnel(34567)
        tunnel.configure_probe(token='tok-429', session='sess-429', verify=True)
        with patch.object(module, '_open_tunnelmole_ws', side_effect=OSError('offline')), \
                patch.object(module, 'executable', return_value=sys.executable), \
                patch.object(module, '_provision_cf_quick_tunnel', return_value=(None, 'rate_limited')), \
                patch.object(module, '_find_ssh_executable', return_value=sys.executable), \
                patch.object(module.subprocess, 'Popen', side_effect=spawn), \
                patch.object(module, '_probe_https_health', return_value=(True, 'ok')), \
                patch.object(module, 'CF_RETRY_DELAYS', (0.0, 0.0, 0.0)):
            try:
                tunnel.start()
                ready = self.wait_status(tunnel, 'ready')
                self.assertEqual(ready['url'], 'https://fb-after-429.app.lhr.life')
                self.assertEqual(tunnel.provider, 'localhost.run')
                self.assertEqual(len(spawned_cmds), 1)
            finally:
                tunnel.stop()
                tunnel.thread.join(5)

    def test_tunnelmole_primary_forwards_http_and_stops_cleanly(self):
        import base64
        import json
        import socket
        import struct
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

        class LocalBoard(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass
            def do_GET(self):
                body = json.dumps({'ok': True, 'session': 'sess-tm', 'path': self.path}).encode()
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        local_srv = ThreadingHTTPServer(('127.0.0.1', 0), LocalBoard)
        threading.Thread(target=local_srv.serve_forever, daemon=True).start()
        client_sock, server_sock = socket.socketpair()
        forwarded_reply = {}
        reply_ready = threading.Event()

        def ws_send_server(sock, text):
            data = text.encode('utf-8')
            hdr = bytearray([0x81])
            n = len(data)
            if n < 126:
                hdr.append(n)
            elif n < 65536:
                hdr.append(126)
                hdr += struct.pack('!H', n)
            else:
                hdr.append(127)
                hdr += struct.pack('!Q', n)
            sock.sendall(bytes(hdr) + data)

        def fake_tmole_server():
            buf = bytearray()
            try:
                # 1) Receive initialise
                frame = module._ws_client_recv(server_sock, buf)
                self.assertIsNotNone(frame)
                init_msg = json.loads(frame[1].decode('utf-8'))
                self.assertEqual(init_msg['type'], 'initialise')
                # 2) Assign hostname
                ws_send_server(server_sock, json.dumps({
                    'type': 'hostnameAssigned',
                    'hostname': 'fast-demo-123.tunnelmole.net',
                }))
                # 3) Forward a simulated /api/health request through the tunnel
                ws_send_server(server_sock, json.dumps({
                    'type': 'forwardedRequest',
                    'requestId': 'req-1',
                    'url': '/api/health?t=tok-tm',
                    'method': 'GET',
                    'headers': {'User-Agent': 'MobileSafari'},
                    'body': '',
                }))
                while True:
                    resp_frame = module._ws_client_recv(server_sock, buf)
                    if resp_frame is None:
                        break
                    if resp_frame[0] == 0x1:
                        msg = json.loads(resp_frame[1].decode('utf-8'))
                        if msg.get('type') == 'forwardedResponse':
                            forwarded_reply.update(msg)
                            reply_ready.set()
            except OSError:
                pass
            finally:
                try:
                    server_sock.close()
                except OSError:
                    pass

        srv_thread = threading.Thread(target=fake_tmole_server, daemon=True)
        srv_thread.start()

        def fake_health(url, **kwargs):
            self.assertEqual(url, 'https://fast-demo-123.tunnelmole.net')
            self.assertTrue(reply_ready.wait(3))
            decoded = json.loads(base64.b64decode(forwarded_reply['body']))
            self.assertTrue(decoded['ok'])
            self.assertEqual(decoded['session'], 'sess-tm')
            return True, 'ok'

        tunnel = module.QuickTunnel(local_srv.server_port)
        tunnel.configure_probe(token='tok-tm', session='sess-tm', verify=True)
        with patch.object(module, '_open_tunnelmole_ws', return_value=(client_sock, bytearray(), 'direct')), \
                patch.object(module, '_probe_https_health', side_effect=fake_health), \
                patch.object(module, 'executable', side_effect=AssertionError('cloudflared should not run when tunnelmole succeeds')):
            try:
                tunnel.start()
                ready = self.wait_status(tunnel, 'ready')
                self.assertEqual(ready['url'], 'https://fast-demo-123.tunnelmole.net')
                self.assertEqual(tunnel.provider, 'tunnelmole')
            finally:
                tunnel.stop()
                tunnel.thread.join(5)
                local_srv.shutdown()
                local_srv.server_close()
                srv_thread.join(2)

    def test_tunnelmole_heartbeat_pong_keeps_alive_and_silent_peer_fails(self):
        import json
        import socket
        import struct

        client_sock, server_sock = socket.socketpair()
        reply_pong = {'enabled': True}
        ping_count = {'n': 0}

        def ws_send_server(sock, data, opcode=0x1):
            raw = data.encode('utf-8') if isinstance(data, str) else bytes(data)
            hdr = bytearray([0x80 | opcode])
            n = len(raw)
            if n < 126:
                hdr.append(n)
            elif n < 65536:
                hdr.append(126)
                hdr += struct.pack('!H', n)
            else:
                hdr.append(127)
                hdr += struct.pack('!Q', n)
            sock.sendall(bytes(hdr) + raw)

        def fake_server():
            buf = bytearray()
            try:
                frame = module._ws_client_recv(server_sock, buf)
                self.assertIsNotNone(frame)
                ws_send_server(server_sock, json.dumps({
                    'type': 'hostnameAssigned',
                    'hostname': 'hb-demo-99.tunnelmole.com',
                }))
                while True:
                    f = module._ws_client_recv(server_sock, buf)
                    if f is None:
                        break
                    op, payload = f
                    if op == 0x9:
                        ping_count['n'] += 1
                        if reply_pong['enabled']:
                            ws_send_server(server_sock, payload, opcode=0xA)
            except OSError:
                pass
            finally:
                try:
                    server_sock.close()
                except OSError:
                    pass

        srv_thread = threading.Thread(target=fake_server, daemon=True)
        srv_thread.start()

        tunnel = module.QuickTunnel(34567)
        tunnel.configure_probe(token='tok-hb', session='sess-hb', verify=True)
        with patch.object(module, '_open_tunnelmole_ws', return_value=(client_sock, bytearray(), 'proxy')), \
                patch.object(module, '_probe_https_health', return_value=(True, 'ok')) as probe_mock, \
                patch.object(module, 'TMOLE_PING_INTERVAL', 0.12), \
                patch.object(module, 'TMOLE_PONG_TIMEOUT', 0.30):
            try:
                tunnel.start()
                ready = self.wait_status(tunnel, 'ready')
                self.assertEqual(ready['url'], 'https://hb-demo-99.tunnelmole.com')
                self.assertTrue(probe_mock.call_args.kwargs.get('prefer_proxy'))

                # Healthy pongs keep tunnel ready across multiple ping cycles.
                time.sleep(0.35)
                self.assertGreaterEqual(ping_count['n'], 1)
                self.assertEqual(tunnel.snapshot()['status'], 'ready')

                # Stop replying to pings (silent half-open blackhole) -> tunnel detects dead peer.
                reply_pong['enabled'] = False
                err_state = self.wait_status(tunnel, 'error')
                self.assertEqual(err_state['url'], '')
            finally:
                tunnel.stop()
                tunnel.thread.join(5)
                try:
                    server_sock.close()
                except OSError:
                    pass
                srv_thread.join(2)

    def test_probe_https_health_prefers_proxy_order_when_requested(self):
        seen_proxies = []

        def fake_raw_get(host, path, *, connect_host='', proxy_url='', timeout=5.0):
            seen_proxies.append(proxy_url)
            if proxy_url:
                return 200, {}, b'{"ok":true,"session":"s1"}'
            raise OSError('direct blocked')

        with patch.object(module, '_detect_proxies', return_value=('http://127.0.0.1:7890', '')), \
                patch.object(module, '_raw_https_get', side_effect=fake_raw_get):
            ok, detail = module._probe_https_health(
                'https://demo.tunnelmole.net', token='t', expected_session='s1', prefer_proxy=True,
            )
            self.assertTrue(ok)
            self.assertEqual(detail, 'ok')
            self.assertEqual(seen_proxies, ['http://127.0.0.1:7890'])


if __name__ == '__main__':
    unittest.main(verbosity=2)
