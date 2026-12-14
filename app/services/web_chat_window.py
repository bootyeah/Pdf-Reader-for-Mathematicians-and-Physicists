"""Keep a new Edge chat painting on Windows without taking keyboard focus."""
from contextlib import contextmanager
import os
import secrets
import time

from . import window_service as windows
from .web_chat_stream import WebChatError


_WEB_SIZE = (1150, 740)


def _desktop_corner(apis):
    # The bottom-right of the virtual bounding box may be empty on a stepped
    # multi-monitor layout. Choose the bottom of the rightmost real display.
    ctypes, wintypes, user, *_ = apis
    if user.GetSystemMetrics(80) > 1:  # SM_CMONITORS
        corners = []
        callback = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HANDLE, wintypes.HDC,
                                     ctypes.POINTER(wintypes.RECT), wintypes.LPARAM)

        @callback
        def collect(_monitor, _dc, bounds, _data):
            corners.append((bounds.contents.right, bounds.contents.bottom))
            return True

        user.EnumDisplayMonitors(None, None, collect, 0)
        if corners:
            return max(corners)
    return user.GetSystemMetrics(0), user.GetSystemMetrics(1)


def _find_window(apis, mark):
    ctypes, wintypes, user, kernel, _, callback = apis
    found = []
    title = 'Reader Chat ' + mark

    @callback
    def visit(hwnd, _):
        if user.IsWindowVisible(hwnd):
            text = ctypes.create_unicode_buffer(512)
            user.GetWindowTextW(hwnd, text, 512)
            if title in text.value:
                cls = ctypes.create_unicode_buffer(64)
                user.GetClassNameW(hwnd, cls, 64)
                if (cls.value.startswith('Chrome_WidgetWin_') and
                        windows._process_app_name(ctypes, wintypes, user, kernel, hwnd).lower() in ('msedge', 'chrome')):
                    pid = wintypes.DWORD()
                    user.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
                    found.append((hwnd, pid.value))
        return True

    user.EnumWindows(visit, 0)
    return found[0] if len(found) == 1 else None


@contextmanager
def chat_window(call, site):
    # The extension creates an empty popup with a one-time local title first.
    # Never move a window identified by a generic browser/site name or a client HWND.
    mark = secrets.token_hex(16)
    opened = call('start', site=site, mark=mark, compact=os.name == 'nt')
    if not opened.get('opened'):
        raise WebChatError('请在 Edge 扩展页重新加载「PDF 阅读器 · 网页对话」后刷新阅读器。')
    if os.name != 'nt':
        yield
        return
    apis = windows._win32_apis()
    ctypes, wintypes, user, _, _, _ = apis
    target = None
    until = time.monotonic() + 5
    while not target and time.monotonic() < until:
        target = _find_window(apis, mark)
        if not target:
            time.sleep(0.08)
    if not target:
        raise WebChatError('没有找到本轮专用窗口，已取消发送。请检查 Edge 扩展。')
    hwnd, pid = target
    # A fully occluded Chromium window can stop rendering long before its
    # answer is complete. Leave only a corner on the edge of the desktop.
    right, bottom = _desktop_corner(apis)
    # Place and expand the tiny placeholder in one native operation. Only after
    # this succeeds may the extension navigate it to the website. Older copies
    # of the extension have already sized their window in browser coordinates.
    flags = windows.SWP_NOACTIVATE
    if not opened.get('compact'):
        flags |= windows.SWP_NOSIZE
    if not user.SetWindowPos(hwnd, windows.HWND_TOPMOST, right - 16, bottom - 12, *_WEB_SIZE, flags):
        raise WebChatError('无法定位本轮专用窗口，已取消发送。')
    try:
        yield
    finally:
        current = wintypes.DWORD()
        if user.IsWindow(hwnd):
            user.GetWindowThreadProcessId(hwnd, ctypes.byref(current))
            if current.value == pid:
                user.SetWindowPos(hwnd, windows.HWND_NOTOPMOST, 0, 0, 0, 0,
                                  windows.SWP_NOACTIVATE | windows.SWP_NOSIZE | windows.SWP_NOMOVE)
