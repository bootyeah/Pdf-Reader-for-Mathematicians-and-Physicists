"""Standalone loopback LaTeX Snippets Manager. Run directly; the reader need not be open."""
from pathlib import Path
import sys
import urllib.parse

PROJECT_ROOT = Path(__file__).resolve().parents[2]
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from tools.common_manager import (
    BaseManagerHandler,
    LoopbackManagerServer,
    run_manager_cli,
    show_launch_error,
)
from tools.snippet_manager import storage

ASSETS = Path(__file__).resolve().parent / "web"
MAX_BODY = 2 * 1024 * 1024  # 2MB for large snippet sets


class ManagerHandler(BaseManagerHandler):
    csp_policy = (
        "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; "
        "font-src 'self' data:; "
        "img-src 'self' data: blob:; "
        "style-src 'self' 'unsafe-inline'; "
        "script-src 'self' 'unsafe-inline' 'unsafe-eval'; "
        "frame-ancestors 'none';"
    )
    token_error_message = "请通过 LaTeX 快捷键管理工具的启动入口打开本页面。"

    def snapshot(self, doc=None):
        if doc is None:
            doc = storage.load_data()
        backup_path = storage.json_config_path().with_suffix(".previous.json")
        return {
            "document": doc,
            "config_path": str(storage.json_config_path()),
            "config_js_path": str(storage.config_js_path()),
            "has_backup": backup_path.exists(),
            "categories": storage.CATEGORY_NAMES,
        }

    def do_GET(self):
        path = urllib.parse.urlsplit(self.path).path

        if path.startswith("/api/"):
            if not self.authorized(api=True):
                return
            if path == "/api/health":
                self.send_data(200, {
                    "app": "reader-snippet-manager",
                    "config_path": str(storage.json_config_path()),
                })
            elif path == "/api/snippets":
                try:
                    self.send_data(200, self.snapshot())
                except Exception as exc:
                    self.send_data(400, {"error": str(exc)})
            else:
                self.send_data(404, {"error": "接口不存在。"})
            return

        if not self.authorized(api=False):
            return

        if path == "/":
            self.serve_static_file(ASSETS / "index.html", root_dir=ASSETS, outside_status=404)
        elif path in ("/manager.js", "/manager.css"):
            self.serve_static_file(ASSETS / path[1:], root_dir=ASSETS, outside_status=404)
        elif path == "/static/js/quantum-snippet-engine.js":
            engine_file = PROJECT_ROOT / "static" / "js" / "quantum-snippet-engine.js"
            self.serve_static_file(engine_file)
        elif path.startswith("/static/lib/"):
            rel_path = path[len("/static/lib/"):]
            lib_root = PROJECT_ROOT / "static" / "lib"
            self.serve_static_file(lib_root / rel_path, root_dir=lib_root, outside_status=403)
        elif path == "/favicon.ico":
            self.send_data(204, b"")
        else:
            self.send_data(404, {"error": "页面不存在。"})

    def do_POST(self):
        path, body = self.read_json_body(MAX_BODY, size_error="请求必须是有效的 JSON，且小于 2 MB。")
        if path is None:
            return
        try:
            if path == "/api/quit":
                self.schedule_shutdown(0.35)
                return

            if path == "/api/save":
                snippets = body.get("snippets")
                if not isinstance(snippets, list):
                    raise storage.StorageError("保存数据中缺少 snippets 数组。")
                saved_doc = storage.save_data(snippets, current_revision=body.get("revision"))
                self.send_data(200, self.snapshot(saved_doc))
            elif path == "/api/restore":
                restored_doc = storage.restore_backup(current_revision=body.get("revision"))
                self.send_data(200, self.snapshot(restored_doc))
            elif path == "/api/import":
                imported_doc = storage.import_snippets(
                    body.get("data"),
                    mode=body.get("mode", "merge"),
                    current_revision=body.get("revision"),
                )
                self.send_data(200, self.snapshot(imported_doc))
            else:
                self.send_data(404, {"error": "接口不存在。"})
        except storage.StorageError as exc:
            self.send_data(400, {"error": str(exc)})
        except (ValueError, KeyError, TypeError) as exc:
            self.send_data(400, {"error": f"请求格式不正确: {exc}"})
        except OSError:
            self.send_data(500, {"error": "无法读写本地配置文件，请检查文件权限或磁盘空间。"})


class ManagerServer(LoopbackManagerServer):
    handler_class = ManagerHandler


def main():
    run_manager_cli(
        ManagerServer,
        description="LaTeX 快捷键管理工具 · 全功能 PDF 阅读器",
        session_path=storage.storage_dir() / "manager-session.json",
        expected_app="reader-snippet-manager",
        expected_config_path=storage.json_config_path(),
    )


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        show_launch_error(
            "LaTeX 快捷键管理工具启动失败",
            exc,
            hint="请检查目录读写权限或使用 Python 3.10 及以上版本。",
        )
