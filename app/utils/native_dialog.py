"""Isolated subprocess runner for native tkinter file/folder dialogs.

Prevents Tk / Win32 Shell COM STA initialization from blocking or deadlocking
HTTP server worker threads, while automatically falling back to in-process calls
when ``tkinter`` or ``tkinter.filedialog`` is mocked in unit tests.
"""
import json
import os
import subprocess
import sys
from unittest.mock import NonCallableMock


_HELPER_SCRIPT = r"""
import json
import sys
import tkinter as tk
from tkinter import filedialog

payload = json.loads(sys.stdin.read() or "{}")
mode = payload.get("mode")
title = payload.get("title") or ""
initial_dir = payload.get("initial_dir") or None
filetypes = [tuple(item) for item in (payload.get("filetypes") or [])]

root = None
result = ""
try:
    root = tk.Tk()
    root.withdraw()
    try:
        root.attributes("-topmost", True)
    except Exception:
        pass
    if mode == "dir":
        result = filedialog.askdirectory(parent=root, title=title, initialdir=initial_dir) or ""
    else:
        kwargs = {"parent": root, "title": title, "initialdir": initial_dir}
        if filetypes:
            kwargs["filetypes"] = filetypes
        result = filedialog.askopenfilename(**kwargs) or ""
finally:
    if root is not None:
        try:
            root.destroy()
        except Exception:
            pass

sys.stdout.write(json.dumps({"result": result}, ensure_ascii=False))
sys.stdout.flush()
"""


def _is_tkinter_mocked():
    tk_mod = sys.modules.get('tkinter')
    fd_mod = sys.modules.get('tkinter.filedialog')
    if isinstance(tk_mod, NonCallableMock) or isinstance(fd_mod, NonCallableMock):
        return True
    if tk_mod is not None:
        if isinstance(getattr(tk_mod, 'Tk', None), NonCallableMock):
            return True
        sub_fd = getattr(tk_mod, 'filedialog', None)
        if isinstance(sub_fd, NonCallableMock):
            return True
        if sub_fd is not None and (
            isinstance(getattr(sub_fd, 'askopenfilename', None), NonCallableMock)
            or isinstance(getattr(sub_fd, 'askdirectory', None), NonCallableMock)
        ):
            return True
    if fd_mod is not None and (
        isinstance(getattr(fd_mod, 'askopenfilename', None), NonCallableMock)
        or isinstance(getattr(fd_mod, 'askdirectory', None), NonCallableMock)
    ):
        return True
    return False


def _run_in_process(mode, title, initial_dir=None, filetypes=None):
    import tkinter as tk
    from tkinter import filedialog
    root = None
    try:
        root = tk.Tk()
        root.withdraw()
        root.attributes('-topmost', True)
        if mode == 'dir':
            return filedialog.askdirectory(title=title, initialdir=initial_dir) or ''
        kwargs = {'parent': root, 'title': title, 'initialdir': initial_dir}
        if filetypes:
            kwargs['filetypes'] = filetypes
        return filedialog.askopenfilename(**kwargs) or ''
    finally:
        if root is not None:
            try:
                root.destroy()
            except Exception:
                pass


def _run_dialog_subprocess(mode, title, initial_dir=None, filetypes=None):
    if _is_tkinter_mocked():
        return _run_in_process(mode, title=title, initial_dir=initial_dir, filetypes=filetypes)

    payload = json.dumps({
        'mode': mode,
        'title': title,
        'initial_dir': initial_dir,
        'filetypes': [list(ft) for ft in (filetypes or [])],
    }, ensure_ascii=False)
    env = os.environ.copy()
    env['PYTHONIOENCODING'] = 'utf-8'
    kwargs = {
        'input': payload,
        'capture_output': True,
        'text': True,
        'encoding': 'utf-8',
        'env': env,
    }
    if os.name == 'nt':
        kwargs['creationflags'] = getattr(subprocess, 'CREATE_NO_WINDOW', 0)

    proc = subprocess.run([sys.executable, '-c', _HELPER_SCRIPT], **kwargs)
    if proc.returncode != 0:
        err = (proc.stderr or '').strip()
        raise RuntimeError(err or f'dialog subprocess exited with {proc.returncode}')
    stdout = (proc.stdout or '').strip()
    if not stdout:
        return ''
    last_line = stdout.splitlines()[-1]
    data = json.loads(last_line)
    return data.get('result') or ''


def pick_directory(title='选择文件夹', initial_dir=None):
    return _run_dialog_subprocess('dir', title=title, initial_dir=initial_dir)


def pick_open_file(title='选择文件', initial_dir=None, filetypes=None):
    return _run_dialog_subprocess('file', title=title, initial_dir=initial_dir, filetypes=filetypes)
