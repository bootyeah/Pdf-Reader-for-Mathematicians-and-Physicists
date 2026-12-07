"""Standalone loopback LaTeX manager; no reader or TeX process is required."""
from pathlib import Path
import sys
import urllib.parse

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
from tools.common_manager import (
    BaseManagerHandler,
    LoopbackManagerServer,
    run_manager_cli,
    show_launch_error,
)
from tools.latex_manager import storage

ASSETS = Path(__file__).resolve().parent / 'web'
MAX_BODY = 512 * 1024


class ManagerHandler(BaseManagerHandler):
    csp_policy = (
        "default-src 'self'; style-src 'self' 'unsafe-inline'; "
        "img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'"
    )
    token_error_message = '请通过 LaTeX-Manager.bat 启动管理工具。'

    def do_GET(self):
        path = urllib.parse.urlsplit(self.path).path
        if not self.authorized(api=path.startswith('/api/')):
            return
        if path == '/api/health':
            self.send_data(200, {'app': 'reader-latex-manager', 'config_path': str(storage.config_path())})
        elif path == '/api/config':
            try:
                self.send_data(200, storage.snapshot())
            except (OSError, ValueError) as exc:
                self.send_data(400, {'error': str(exc)})
        elif path in ('/', '/manager.js', '/manager.css'):
            name = 'index.html' if path == '/' else path[1:]
            self.serve_static_file(ASSETS / name, root_dir=ASSETS, outside_status=404)
        elif path == '/favicon.ico':
            self.send_data(204, b'')
        else:
            self.send_data(404, {'error': '页面不存在。'})

    def do_POST(self):
        path, body = self.read_json_body(MAX_BODY, size_error='请求必须是小于 512 KB 的 JSON。')
        if path is None:
            return
        try:
            if path == '/api/save':
                self.send_data(200, storage.save(body.get('config'), body.get('revision')))
            elif path == '/api/restore':
                self.send_data(200, storage.restore(body.get('revision')))
            elif path == '/api/quit':
                self.schedule_shutdown(0.15)
            else:
                self.send_data(404, {'error': '接口不存在。'})
        except (ValueError, TypeError, RecursionError) as exc:
            self.send_data(400, {'error': str(exc)})
        except OSError:
            self.send_data(500, {'error': '无法读写本地配置，请检查文件权限。'})


class ManagerServer(LoopbackManagerServer):
    handler_class = ManagerHandler


def main():
    run_manager_cli(
        ManagerServer,
        description='LaTeX 宏包管理工具',
        session_path=storage.storage_dir() / 'manager-session.json',
        expected_app='reader-latex-manager',
        expected_config_path=storage.config_path(),
    )


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        show_launch_error('LaTeX 宏包管理工具启动失败', exc)
