"""Keep an Edge web-chat window painting on Windows without taking focus or blocking the reader."""
from contextlib import contextmanager
import os
import secrets
import threading
import time

from . import window_service as windows
from .web_chat_stream import WebChatError


_WEB_SIZE = (1150, 740)
_SPI_GETWORKAREA = 0x0030
_MDT_EFFECTIVE_DPI = 0
_LOCK = threading.Lock()
_WARM_WINDOWS = {}       # warm_id -> (hwnd, pid)
_ACTIVE_TOPMOST = {}     # hwnd -> pid


def hidden_warm_hwnds():
    """Return HWNDs of active/parked web-chat helper windows so the reader pin list skips them."""
    with _LOCK:
        out = {hwnd for hwnd, _pid in _WARM_WINDOWS.values() if hwnd}
        out.update(hwnd for hwnd in _ACTIVE_TOPMOST if hwnd)
        return out


def _configure_extra_win32(ctypes, wintypes, user):
    if getattr(user, '_is_real_win32', None) is not True or getattr(user, '_web_chat_extra_ready', False):
        return
    user.GetSystemMetrics.argtypes = [ctypes.c_int]
    user.GetSystemMetrics.restype = ctypes.c_int
    monitor_cb = ctypes.WINFUNCTYPE(
        wintypes.BOOL, wintypes.HANDLE, wintypes.HDC,
        ctypes.POINTER(wintypes.RECT), wintypes.LPARAM,
    )
    user.EnumDisplayMonitors.argtypes = [wintypes.HDC, ctypes.POINTER(wintypes.RECT), monitor_cb, wintypes.LPARAM]
    user.EnumDisplayMonitors.restype = wintypes.BOOL
    user.GetMonitorInfoW.argtypes = [wintypes.HANDLE, ctypes.c_void_p]
    user.GetMonitorInfoW.restype = wintypes.BOOL
    user.SystemParametersInfoW.argtypes = [wintypes.UINT, wintypes.UINT, ctypes.c_void_p, wintypes.UINT]
    user.SystemParametersInfoW.restype = wintypes.BOOL
    user._web_chat_monitor_cb = monitor_cb
    user._web_chat_extra_ready = True


def _monitor_scale(ctypes, wintypes, hmonitor):
    if not hmonitor:
        return 1.0
    try:
        shcore = ctypes.WinDLL('shcore', use_last_error=True)
        dpi_x = wintypes.UINT(96)
        dpi_y = wintypes.UINT(96)
        if shcore.GetDpiForMonitor(wintypes.HANDLE(hmonitor), _MDT_EFFECTIVE_DPI,
                                   ctypes.byref(dpi_x), ctypes.byref(dpi_y)) == 0 and dpi_x.value:
            return max(1.0, min(3.0, dpi_x.value / 96.0))
    except Exception:
        pass
    return 1.0


def _desktop_work_corner_and_scale(apis):
    # Pick the bottom-right corner of the rightmost monitor's *work area* (rcWork)
    # so the tiny anti-occlusion anchor sits just above the taskbar instead of
    # being covered by a topmost taskbar (which would pause Chromium rendering).
    ctypes, wintypes, user, *_ = apis
    real_win32 = getattr(user, '_is_real_win32', None) is True
    if real_win32:
        _configure_extra_win32(ctypes, wintypes, user)

        class MONITORINFO(ctypes.Structure):
            _fields_ = [
                ('cbSize', wintypes.DWORD),
                ('rcMonitor', wintypes.RECT),
                ('rcWork', wintypes.RECT),
                ('dwFlags', wintypes.DWORD),
            ]

        corners = []

        @user._web_chat_monitor_cb
        def collect(hmonitor, _dc, _bounds, _data):
            info = MONITORINFO()
            info.cbSize = ctypes.sizeof(MONITORINFO)
            if user.GetMonitorInfoW(hmonitor, ctypes.byref(info)):
                rect = info.rcWork
                corners.append((rect.right, rect.bottom, hmonitor))
            return True

        try:
            user.EnumDisplayMonitors(None, None, collect, 0)
        except Exception:
            corners = []
        if corners:
            right, bottom, hmonitor = max(corners, key=lambda item: (item[0], item[1]))
            return right, bottom, _monitor_scale(ctypes, wintypes, hmonitor)

        work = wintypes.RECT()
        try:
            if user.SystemParametersInfoW(_SPI_GETWORKAREA, 0, ctypes.byref(work), 0) and work.right > work.left and work.bottom > work.top:
                return work.right, work.bottom, 1.0
        except Exception:
            pass

    if user.GetSystemMetrics(80) > 1:  # SM_CMONITORS
        corners = []
        callback = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HANDLE, wintypes.HDC,
                                     ctypes.POINTER(wintypes.RECT), wintypes.LPARAM)

        @callback
        def collect_mock(_monitor, _dc, bounds, _data):
            corners.append((bounds.contents.right, bounds.contents.bottom))
            return True

        user.EnumDisplayMonitors(None, None, collect_mock, 0)
        if corners:
            right, bottom = max(corners)
            return right, bottom, 1.0
    return user.GetSystemMetrics(0), user.GetSystemMetrics(1), 1.0


def _desktop_corner(apis):
    right, bottom, _ = _desktop_work_corner_and_scale(apis)
    return right, bottom


def _is_valid_browser_window(apis, hwnd, expected_pid):
    ctypes, wintypes, user, kernel, _, _ = apis
    if not hwnd or not user.IsWindow(hwnd) or not user.IsWindowVisible(hwnd):
        return False
    pid = wintypes.DWORD()
    user.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    if expected_pid and pid.value != expected_pid:
        return False
    cls = ctypes.create_unicode_buffer(64)
    user.GetClassNameW(hwnd, cls, 64)
    if not cls.value.startswith('Chrome_WidgetWin_'):
        return False
    if kernel is not None:
        app = windows._process_app_name(ctypes, wintypes, user, kernel, hwnd).lower()
        if app not in ('msedge', 'chrome'):
            return False
    return True


def _find_window(apis, mark):
    ctypes, wintypes, user, kernel, _, callback = apis
    found = []
    title = 'Reader Chat ' + mark

    @callback
    def visit(hwnd, _):
        if user.IsWindowVisible(hwnd):
            text = windows._read_window_title_nonblocking(ctypes, wintypes, user, hwnd)
            if title in text:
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


def forget_warm(warm_id=None):
    with _LOCK:
        if warm_id is None:
            _WARM_WINDOWS.clear()
        else:
            _WARM_WINDOWS.pop(str(warm_id), None)


def has_live_warm(warm_id):
    if not warm_id:
        return False
    if os.name != 'nt':
        return True
    with _LOCK:
        cached = _WARM_WINDOWS.get(str(warm_id))
    if not cached:
        return False
    apis = windows._win32_apis()
    if apis and _is_valid_browser_window(apis, cached[0], cached[1]):
        return True
    forget_warm(warm_id)
    return False


def unpin_all():
    if os.name != 'nt':
        return
    with _LOCK:
        active = list(_ACTIVE_TOPMOST.items())
        _ACTIVE_TOPMOST.clear()
    if not active:
        return
    apis = windows._win32_apis()
    if not apis:
        return
    ctypes, wintypes, user, *_ = apis
    for hwnd, pid in active:
        try:
            current = wintypes.DWORD()
            if user.IsWindow(hwnd):
                user.GetWindowThreadProcessId(hwnd, ctypes.byref(current))
                if current.value == pid:
                    user.SetWindowPos(hwnd, windows.HWND_NOTOPMOST, 0, 0, 0, 0,
                                      windows.SWP_NOACTIVATE | windows.SWP_NOSIZE | windows.SWP_NOMOVE)
        except Exception:
            pass


@contextmanager
def chat_window(call, site, *, expect_session='', warm_id=''):
    # The extension creates an empty popup with a one-time local title first, or
    # reuses an already-positioned warm popup from a previous clean turn.
    # Never move a window identified by a generic browser/site name or a client HWND.
    mark = secrets.token_hex(16)
    cached_warm = None
    if os.name == 'nt' and warm_id:
        with _LOCK:
            candidate = _WARM_WINDOWS.get(str(warm_id))
        apis_check = windows._win32_apis()
        if candidate and apis_check and _is_valid_browser_window(apis_check, candidate[0], candidate[1]):
            cached_warm = candidate
        else:
            forget_warm(warm_id)
            warm_id = ''
            expect_session = ''

    start_kwargs = {'site': site, 'mark': mark, 'compact': os.name == 'nt'}
    if expect_session:
        start_kwargs['expectSession'] = expect_session
    if warm_id:
        start_kwargs['warmId'] = warm_id
    opened = call('start', **start_kwargs)
    if not opened.get('opened'):
        raise WebChatError('请在 Edge 扩展页重新加载「PDF 阅读器 · 网页对话」后刷新阅读器。')

    info = dict(opened)
    info.setdefault('keep_warm', False)
    if os.name != 'nt':
        yield info
        return

    apis = windows._win32_apis()
    ctypes, wintypes, user, _, _, _ = apis
    target = None
    reused = bool(opened.get('reused'))
    returned_warm_id = str(opened.get('warmId') or '')
    if reused and cached_warm and returned_warm_id == str(warm_id):
        target = cached_warm
    elif reused and returned_warm_id:
        with _LOCK:
            candidate = _WARM_WINDOWS.get(returned_warm_id)
        if candidate and _is_valid_browser_window(apis, candidate[0], candidate[1]):
            target = candidate

    if not target:
        until = time.monotonic() + 5
        while not target and time.monotonic() < until:
            target = _find_window(apis, mark)
            if not target:
                time.sleep(0.05)
    if not target:
        raise WebChatError('没有找到本轮专用窗口，已取消发送。请检查 Edge 扩展。')

    hwnd, pid = target
    # Keep 99.98% of the popup off-screen while anchoring a tiny sliver just above
    # the taskbar so Chromium never enters occluded render-pause mode.
    right, bottom, scale = _desktop_work_corner_and_scale(apis)
    width = int(round(_WEB_SIZE[0] * scale))
    height = int(round(_WEB_SIZE[1] * scale))
    margin_x = max(16, int(round(16 * scale)))
    margin_y = max(12, int(round(12 * scale)))
    flags = windows.SWP_NOACTIVATE
    if not reused and not opened.get('compact'):
        flags |= windows.SWP_NOSIZE
    if not user.SetWindowPos(hwnd, windows.HWND_TOPMOST, right - margin_x, bottom - margin_y, width, height, flags):
        raise WebChatError('无法定位本轮专用窗口，已取消发送。')

    with _LOCK:
        _ACTIVE_TOPMOST[hwnd] = pid
        if returned_warm_id:
            _WARM_WINDOWS[returned_warm_id] = (hwnd, pid)

    try:
        yield info
    finally:
        with _LOCK:
            _ACTIVE_TOPMOST.pop(hwnd, None)
            if not info.get('keep_warm') and returned_warm_id:
                _WARM_WINDOWS.pop(returned_warm_id, None)
        current = wintypes.DWORD()
        if user.IsWindow(hwnd):
            user.GetWindowThreadProcessId(hwnd, ctypes.byref(current))
            if current.value == pid:
                user.SetWindowPos(hwnd, windows.HWND_NOTOPMOST, 0, 0, 0, 0,
                                  windows.SWP_NOACTIVATE | windows.SWP_NOSIZE | windows.SWP_NOMOVE)
                if info.get('keep_warm'):
                    # Tuck the idle warm window behind all desktop windows so it stays completely unseen.
                    user.SetWindowPos(hwnd, windows.HWND_BOTTOM, 0, 0, 0, 0,
                                      windows.SWP_NOACTIVATE | windows.SWP_NOSIZE | windows.SWP_NOMOVE)
