"""Win32 desktop window enumeration, summoning, and Always-on-Top pinning service."""
import json
import os
import threading

_LOCK = threading.Lock()
_PINNED_HWNDS = set()
_PIN_OWNERS = {}
_PIN_PIDS = {}


def _forget_pin(hwnd):
    _PINNED_HWNDS.discard(hwnd)
    _PIN_OWNERS.pop(hwnd, None)
    _PIN_PIDS.pop(hwnd, None)


GWL_STYLE = -16
GWL_EXSTYLE = -20
WS_DISABLED = 0x08000000
WS_EX_TOPMOST = 0x00000008
WS_EX_TOOLWINDOW = 0x00000080
WS_EX_APPWINDOW = 0x00040000
WS_EX_NOACTIVATE = 0x08000000
GW_OWNER = 4
DWMWA_CLOAKED = 14

HWND_TOP = 0
HWND_BOTTOM = 1
HWND_TOPMOST = -1
HWND_NOTOPMOST = -2

SW_SHOW = 5
SW_RESTORE = 9

SWP_NOSIZE = 0x0001
SWP_NOMOVE = 0x0002
SWP_NOACTIVATE = 0x0010
SWP_SHOWWINDOW = 0x0040

PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
WM_GETTEXT = 0x000D
SMTO_BLOCK = 0x0001
SMTO_ABORTIFHUNG = 0x0002
_TITLE_TIMEOUT_MS = 40
_WIN32_APIS_LOCK = threading.Lock()
_CACHED_WIN32_APIS = None

_EXCLUDED_CLASSES = frozenset({
    'Progman',
    'WorkerW',
    'Shell_TrayWnd',
    'Shell_SecondaryTrayWnd',
    'Windows.UI.Core.CoreWindow',
    'XamlExplorerHostIslandWindow',
    'ForegroundStaging',
    'MultitaskingViewFrame',
    'EdgeUiInputTopWndClass',
    'EdgeUiInputWndClass',
    'MSCTFIME UI',
    'IME',
    'PseudoConsoleWindow',
})

_READER_TITLE_MARKERS = (
    '全功能 PDF 阅读器',
    'PDF Reader Pro',
    'PDF 阅读器 - 已退出',
)

_TRAY_IM_CLASSES = frozenset({
    'WeChatMainWndForPC',
    'WeixinMainWndForPC',
})

_TRAY_IM_APPS = frozenset({
    'wechat',
    'weixin',
    'qq',
    'tim',
    'dingtalk',
    'feishu',
    'lark',
})

_TRAY_IM_TITLES = frozenset({
    '微信',
    'WeChat',
    'Weixin',
    'QQ',
    'TIM',
    '钉钉',
    'DingTalk',
    '飞书',
    'Feishu',
    'Lark',
})


def _init_real_win32_apis():
    import ctypes
    from ctypes import wintypes

    user32 = ctypes.WinDLL('user32', use_last_error=True)
    kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)
    try:
        dwmapi = ctypes.WinDLL('dwmapi', use_last_error=True)
    except Exception:
        dwmapi = None

    WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    user32.EnumWindows.argtypes = [WNDENUMPROC, wintypes.LPARAM]
    user32.IsWindow.argtypes = [ctypes.c_ssize_t]
    user32.IsWindow.restype = wintypes.BOOL
    user32.IsWindowVisible.argtypes = [ctypes.c_ssize_t]
    user32.IsWindowVisible.restype = wintypes.BOOL
    user32.IsIconic.argtypes = [ctypes.c_ssize_t]
    user32.IsIconic.restype = wintypes.BOOL
    user32.GetWindowTextLengthW.argtypes = [ctypes.c_ssize_t]
    user32.GetWindowTextLengthW.restype = ctypes.c_int
    user32.GetWindowTextW.argtypes = [ctypes.c_ssize_t, wintypes.LPWSTR, ctypes.c_int]
    user32.GetWindowTextW.restype = ctypes.c_int
    user32.InternalGetWindowText.argtypes = [ctypes.c_ssize_t, wintypes.LPWSTR, ctypes.c_int]
    user32.InternalGetWindowText.restype = ctypes.c_int
    user32.IsHungAppWindow.argtypes = [ctypes.c_ssize_t]
    user32.IsHungAppWindow.restype = wintypes.BOOL
    user32.SendMessageTimeoutW.argtypes = [
        ctypes.c_ssize_t, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM,
        wintypes.UINT, wintypes.UINT, ctypes.POINTER(ctypes.c_size_t),
    ]
    user32.SendMessageTimeoutW.restype = ctypes.c_ssize_t
    user32.GetClassNameW.argtypes = [ctypes.c_ssize_t, wintypes.LPWSTR, ctypes.c_int]
    user32.GetClassNameW.restype = ctypes.c_int
    user32.GetWindowLongW.argtypes = [ctypes.c_ssize_t, ctypes.c_int]
    user32.GetWindowLongW.restype = ctypes.c_long
    user32.GetWindow.argtypes = [ctypes.c_ssize_t, wintypes.UINT]
    user32.GetWindow.restype = wintypes.HWND
    user32.GetWindowRect.argtypes = [ctypes.c_ssize_t, ctypes.POINTER(wintypes.RECT)]
    user32.GetWindowRect.restype = wintypes.BOOL
    user32.ShowWindow.argtypes = [ctypes.c_ssize_t, ctypes.c_int]
    user32.ShowWindow.restype = wintypes.BOOL
    user32.SetWindowPos.argtypes = [
        ctypes.c_ssize_t, ctypes.c_ssize_t,
        ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
        wintypes.UINT,
    ]
    user32.SetWindowPos.restype = wintypes.BOOL
    user32.GetForegroundWindow.restype = wintypes.HWND
    user32.SetForegroundWindow.argtypes = [ctypes.c_ssize_t]
    user32.SetForegroundWindow.restype = wintypes.BOOL
    user32.BringWindowToTop.argtypes = [ctypes.c_ssize_t]
    user32.BringWindowToTop.restype = wintypes.BOOL
    user32.GetWindowThreadProcessId.argtypes = [ctypes.c_ssize_t, ctypes.POINTER(wintypes.DWORD)]
    user32.GetWindowThreadProcessId.restype = wintypes.DWORD
    user32.AttachThreadInput.argtypes = [wintypes.DWORD, wintypes.DWORD, wintypes.BOOL]
    user32.AttachThreadInput.restype = wintypes.BOOL
    user32.PeekMessageW.argtypes = [
        ctypes.POINTER(wintypes.MSG), wintypes.HWND,
        wintypes.UINT, wintypes.UINT, wintypes.UINT,
    ]
    user32.PeekMessageW.restype = wintypes.BOOL
    user32._is_real_win32 = True

    kernel32.GetConsoleWindow.restype = wintypes.HWND
    kernel32.GetCurrentThreadId.restype = wintypes.DWORD
    kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.QueryFullProcessImageNameW.argtypes = [
        wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD),
    ]
    kernel32.QueryFullProcessImageNameW.restype = wintypes.BOOL
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel32.CloseHandle.restype = wintypes.BOOL

    if dwmapi is not None:
        dwmapi.DwmGetWindowAttribute.argtypes = [
            ctypes.c_ssize_t, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD,
        ]
        dwmapi.DwmGetWindowAttribute.restype = ctypes.c_long

    return ctypes, wintypes, user32, kernel32, dwmapi, WNDENUMPROC


def _win32_apis():
    if os.name != 'nt':
        return None
    global _CACHED_WIN32_APIS
    if _CACHED_WIN32_APIS is not None:
        return _CACHED_WIN32_APIS
    with _WIN32_APIS_LOCK:
        if _CACHED_WIN32_APIS is None:
            _CACHED_WIN32_APIS = _init_real_win32_apis()
    return _CACHED_WIN32_APIS


def _read_window_title_nonblocking(ctypes, wintypes, user32, hwnd):
    if getattr(user32, '_is_real_win32', None) is True:
        buf = ctypes.create_unicode_buffer(512)
        try:
            n = user32.InternalGetWindowText(hwnd, buf, 512)
            if n > 0:
                return (buf.value or '').strip()
        except Exception:
            pass
        try:
            if user32.IsHungAppWindow(hwnd):
                return ''
            result = ctypes.c_size_t(0)
            ok = user32.SendMessageTimeoutW(
                hwnd,
                WM_GETTEXT,
                512,
                ctypes.cast(buf, ctypes.c_void_p).value or 0,
                SMTO_BLOCK | SMTO_ABORTIFHUNG,
                _TITLE_TIMEOUT_MS,
                ctypes.byref(result),
            )
            if ok and result.value > 0:
                return (buf.value or '').strip()
        except Exception:
            pass
        return ''

    length = user32.GetWindowTextLengthW(hwnd)
    if length <= 0:
        return ''
    title_buf = ctypes.create_unicode_buffer(length + 1)
    user32.GetWindowTextW(hwnd, title_buf, length + 1)
    return (title_buf.value or '').strip()


def _query_process_name_by_pid(ctypes, wintypes, kernel32, pid_val):
    if not pid_val:
        return ''
    handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid_val)
    if not handle:
        return ''
    try:
        buf_len = wintypes.DWORD(512)
        buf = ctypes.create_unicode_buffer(512)
        if kernel32.QueryFullProcessImageNameW(handle, 0, buf, ctypes.byref(buf_len)):
            base = os.path.basename(buf.value)
            name, ext = os.path.splitext(base)
            return name if ext.lower() == '.exe' else base
    except Exception:
        pass
    finally:
        kernel32.CloseHandle(handle)
    return ''


def _process_app_name(ctypes, wintypes, user32, kernel32, hwnd):
    pid = wintypes.DWORD(0)
    user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    return _query_process_name_by_pid(ctypes, wintypes, kernel32, pid.value)


_DEFAULT_PROCESS_APP_NAME = _process_app_name


def _is_cloaked(ctypes, dwmapi, hwnd):
    if dwmapi is None:
        return False
    try:
        cloaked = ctypes.c_int(0)
        hr = dwmapi.DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, ctypes.byref(cloaked), ctypes.sizeof(cloaked))
        return hr == 0 and cloaked.value != 0
    except Exception:
        return False


def _window_dimensions(ctypes, wintypes, user32, hwnd):
    rect = wintypes.RECT()
    if not user32.GetWindowRect(hwnd, ctypes.byref(rect)):
        return 0, 0
    return max(0, rect.right - rect.left), max(0, rect.bottom - rect.top)


def list_windows(owner=None):
    """Return a list of user-facing desktop windows available to summon and pin."""
    apis = _win32_apis()
    if apis is None:
        return []
    ctypes, wintypes, user32, kernel32, dwmapi, WNDENUMPROC = apis
    console_hwnd = int(kernel32.GetConsoleWindow() or 0)

    with _LOCK:
        pinned_snapshot = set(_PINNED_HWNDS)
        own_pins = {h for h in pinned_snapshot if owner is None or _PIN_OWNERS.get(h) == owner}

    unpinned_now = set()
    for h in list(pinned_snapshot):
        if not user32.IsWindow(h):
            unpinned_now.add(h)
            continue
        if not user32.IsWindowVisible(h) or user32.IsIconic(h) or _is_cloaked(ctypes, dwmapi, h):
            user32.SetWindowPos(
                h, HWND_NOTOPMOST, 0, 0, 0, 0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
            )
            unpinned_now.add(h)

    if unpinned_now:
        with _LOCK:
            for h in unpinned_now:
                _forget_pin(h)
        pinned_snapshot.difference_update(unpinned_now)

    visible_items = []
    tray_candidates = []
    pid_app_cache = {}
    use_pid_cache = (_process_app_name is _DEFAULT_PROCESS_APP_NAME)
    try:
        from . import web_chat_window as _wcw
        web_chat_hwnds = _wcw.hidden_warm_hwnds()
    except Exception:
        web_chat_hwnds = set()

    def _visit(raw_hwnd, _):
        hwnd = int(raw_hwnd or 0)
        if not hwnd or hwnd == console_hwnd or hwnd in web_chat_hwnds:
            return True

        cls_buf = ctypes.create_unicode_buffer(128)
        user32.GetClassNameW(hwnd, cls_buf, 128)
        class_name = cls_buf.value or ''
        if class_name in _EXCLUDED_CLASSES:
            return True

        title = _read_window_title_nonblocking(ctypes, wintypes, user32, hwnd)
        if not title or any(marker in title for marker in _READER_TITLE_MARKERS):
            return True

        if _is_cloaked(ctypes, dwmapi, hwnd):
            return True

        style = user32.GetWindowLongW(hwnd, GWL_STYLE)
        if style & WS_DISABLED:
            return True

        ex_style = user32.GetWindowLongW(hwnd, GWL_EXSTYLE)
        is_app_window = bool(ex_style & WS_EX_APPWINDOW)
        if (ex_style & (WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE)) and not is_app_window:
            return True
        if user32.GetWindow(hwnd, GW_OWNER) and not is_app_window:
            return True

        visible = bool(user32.IsWindowVisible(hwnd))
        minimized = bool(user32.IsIconic(hwnd))
        if hwnd in unpinned_now:
            ex_style &= ~WS_EX_TOPMOST
        if hwnd in pinned_snapshot and (not visible or minimized):
            user32.SetWindowPos(
                hwnd, HWND_NOTOPMOST, 0, 0, 0, 0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
            )
            ex_style &= ~WS_EX_TOPMOST
            with _LOCK:
                _forget_pin(hwnd)
            pinned_snapshot.discard(hwnd)

        if use_pid_cache:
            pid = wintypes.DWORD(0)
            user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
            pid_val = int(pid.value or 0)
            if pid_val in pid_app_cache:
                app_name = pid_app_cache[pid_val]
            else:
                app_name = _query_process_name_by_pid(ctypes, wintypes, kernel32, pid_val)
                pid_app_cache[pid_val] = app_name
        else:
            app_name = _process_app_name(ctypes, wintypes, user32, kernel32, hwnd)

        if not visible:
            w, h = _window_dimensions(ctypes, wintypes, user32, hwnd)
            is_tray_im = (
                class_name in _TRAY_IM_CLASSES
                or (app_name.lower() in _TRAY_IM_APPS and title in _TRAY_IM_TITLES and w >= 200 and h >= 200)
            )
            if not is_tray_im:
                return True
            tray_candidates.append({
                'hwnd': hwnd,
                'title': title,
                'app': app_name,
                'pinned': False,
                'topmost': bool(ex_style & WS_EX_TOPMOST),
                'minimized': True,
                'pinned_by_reader': hwnd in pinned_snapshot,
                'pinned_here': hwnd in pinned_snapshot and hwnd in own_pins,
            })
            return True

        topmost = bool(ex_style & WS_EX_TOPMOST)
        pinned = bool(topmost and not minimized)
        visible_items.append({
            'hwnd': hwnd,
            'title': title,
            'app': app_name,
            'pinned': pinned,
            'topmost': topmost,
            'minimized': minimized,
            'pinned_by_reader': hwnd in pinned_snapshot,
            'pinned_here': hwnd in pinned_snapshot and hwnd in own_pins,
        })
        return True

    user32.EnumWindows(WNDENUMPROC(_visit), 0)

    seen_apps = {(item['app'].lower(), item['title']) for item in visible_items}
    for cand in tray_candidates:
        key = (cand['app'].lower(), cand['title'])
        if key not in seen_apps:
            seen_apps.add(key)
            visible_items.append(cand)

    pinned_list = [w for w in visible_items if w['pinned']]
    normal_list = [w for w in visible_items if not w['pinned']]
    return pinned_list + normal_list


def _hwnd_pid(ctypes, wintypes, user32, hwnd):
    pid = wintypes.DWORD(0)
    try:
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    except Exception:
        return 0
    return int(pid.value)


def _is_managed_user_hwnd(hwnd, owner=None):
    with _LOCK:
        if hwnd in _PINNED_HWNDS:
            return True
    try:
        return any(w.get('hwnd') == hwnd for w in list_windows(owner))
    except Exception:
        return False


def _activate_window(ctypes, wintypes, user32, kernel32, hwnd):
    message = wintypes.MSG()
    user32.PeekMessageW(ctypes.byref(message), None, 0, 0, 0)
    own_thread = kernel32.GetCurrentThreadId()
    foreground = user32.GetForegroundWindow()
    fg_hung = bool(foreground and user32.IsHungAppWindow(foreground))
    target_hung = bool(user32.IsHungAppWindow(hwnd))
    fg_thread = user32.GetWindowThreadProcessId(foreground, None) if (foreground and not fg_hung) else 0
    target_thread = user32.GetWindowThreadProcessId(hwnd, None) if not target_hung else 0

    attached_fg = bool(
        fg_thread and fg_thread != own_thread
        and user32.AttachThreadInput(own_thread, fg_thread, True)
    )
    attached_target = bool(
        target_thread and target_thread != own_thread and target_thread != fg_thread
        and user32.AttachThreadInput(own_thread, target_thread, True)
    )
    try:
        user32.BringWindowToTop(hwnd)
        user32.SetForegroundWindow(hwnd)
    finally:
        if attached_target:
            user32.AttachThreadInput(own_thread, target_thread, False)
        if attached_fg:
            user32.AttachThreadInput(own_thread, fg_thread, False)


def pin_window(hwnd, owner=None):
    """Restore/show a desktop window, pin it Always-on-Top, and bring it to foreground."""
    try:
        hwnd = int(hwnd)
    except (TypeError, ValueError):
        return {'ok': False, 'error': '无效的窗口句柄'}

    apis = _win32_apis()
    if apis is None:
        return {'ok': False, 'error': '当前系统不支持桌面窗口控制'}
    ctypes, wintypes, user32, kernel32, _, _ = apis

    if not user32.IsWindow(hwnd):
        with _LOCK:
            _forget_pin(hwnd)
        return {'ok': False, 'error': '目标窗口已关闭'}

    if not _is_managed_user_hwnd(hwnd, owner):
        return {'ok': False, 'error': '不允许操作该系统或隐藏窗口'}

    if not user32.IsWindowVisible(hwnd):
        user32.ShowWindow(hwnd, SW_SHOW)
    if user32.IsIconic(hwnd):
        user32.ShowWindow(hwnd, SW_RESTORE)

    user32.SetWindowPos(
        hwnd, HWND_TOPMOST, 0, 0, 0, 0,
        SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW,
    )
    _activate_window(ctypes, wintypes, user32, kernel32, hwnd)

    ex_style = user32.GetWindowLongW(hwnd, GWL_EXSTYLE)
    is_topmost = bool(ex_style & WS_EX_TOPMOST)
    pid = _hwnd_pid(ctypes, wintypes, user32, hwnd)
    with _LOCK:
        if is_topmost:
            _PINNED_HWNDS.add(hwnd)
            _PIN_OWNERS[hwnd] = owner
            if pid:
                _PIN_PIDS[hwnd] = pid

    return {
        'ok': True,
        'action': 'pin',
        'hwnd': hwnd,
        'pinned': is_topmost,
    }


def unpin_window(hwnd, sink=True):
    """Cancel Always-on-Top for a desktop window and optionally drop it behind the reader."""
    try:
        hwnd = int(hwnd)
    except (TypeError, ValueError):
        return {'ok': False, 'error': '无效的窗口句柄'}

    apis = _win32_apis()
    if apis is None:
        return {'ok': False, 'error': '当前系统不支持桌面窗口控制'}
    ctypes, wintypes, user32, _, _, _ = apis

    with _LOCK:
        saved_pid = _PIN_PIDS.get(hwnd)
        was_pinned = hwnd in _PINNED_HWNDS
        _forget_pin(hwnd)

    if not user32.IsWindow(hwnd):
        return {'ok': True, 'action': 'unpin', 'hwnd': hwnd, 'pinned': False}

    if not was_pinned and not _is_managed_user_hwnd(hwnd):
        return {'ok': False, 'error': '不允许操作该系统或隐藏窗口'}
    if saved_pid and _hwnd_pid(ctypes, wintypes, user32, hwnd) not in (0, saved_pid):
        return {'ok': True, 'action': 'unpin', 'hwnd': hwnd, 'pinned': False}

    user32.SetWindowPos(
        hwnd, HWND_NOTOPMOST, 0, 0, 0, 0,
        SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
    )
    if sink:
        user32.SetWindowPos(
            hwnd, HWND_BOTTOM, 0, 0, 0, 0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
        )

    return {
        'ok': True,
        'action': 'unpin',
        'hwnd': hwnd,
        'pinned': False,
    }


def toggle_window(hwnd, owner=None):
    """Toggle a desktop window between active Always-on-Top and unpinned background."""
    try:
        hwnd = int(hwnd)
    except (TypeError, ValueError):
        return {'ok': False, 'error': '无效的窗口句柄'}

    apis = _win32_apis()
    if apis is None:
        return {'ok': False, 'error': '当前系统不支持桌面窗口控制'}
    _, _, user32, _, _, _ = apis

    if not user32.IsWindow(hwnd):
        with _LOCK:
            _forget_pin(hwnd)
        return {'ok': False, 'error': '目标窗口已关闭'}

    if not _is_managed_user_hwnd(hwnd, owner):
        return {'ok': False, 'error': '不允许操作该系统或隐藏窗口'}

    ex_style = user32.GetWindowLongW(hwnd, GWL_EXSTYLE)
    is_active_pinned = bool(
        (ex_style & WS_EX_TOPMOST)
        and user32.IsWindowVisible(hwnd)
        and not user32.IsIconic(hwnd)
    )
    if is_active_pinned:
        return unpin_window(hwnd, sink=True)
    return pin_window(hwnd, owner)


def unpin_all(owner=None):
    """Only process shutdown and legacy callers release pins across windows."""
    with _LOCK:
        targets = [(h, _PIN_PIDS.get(h)) for h in _PINNED_HWNDS if owner is None or _PIN_OWNERS.get(h) == owner]
        for hwnd, _ in targets:
            _forget_pin(hwnd)

    apis = _win32_apis()
    count = 0
    if apis is not None:
        ctypes, wintypes, user32, _, _, _ = apis
        for hwnd, saved_pid in targets:
            try:
                if not user32.IsWindow(int(hwnd)):
                    continue
                if saved_pid and _hwnd_pid(ctypes, wintypes, user32, int(hwnd)) not in (0, saved_pid):
                    continue
                user32.SetWindowPos(
                    int(hwnd), HWND_NOTOPMOST, 0, 0, 0, 0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
                )
                count += 1
            except Exception:
                pass
    return {'ok': True, 'action': 'unpin_all', 'unpinned': count}


def handle_get(handler):
    handler._json_response(200, {'ok': True, 'windows': list_windows(handler.headers.get('X-Reader-Window'))})


def handle_post(handler):
    try:
        content_length = int(handler.headers.get('Content-Length') or 0)
        if content_length < 0 or content_length > 65536:
            handler._json_response(400, {'ok': False, 'error': '请求体大小不合法'})
            return
        raw = handler.rfile.read(content_length) if content_length > 0 else b'{}'
        payload = json.loads(raw.decode('utf-8')) if raw else {}
    except Exception:
        handler._json_response(400, {'ok': False, 'error': '请求体解析失败'})
        return

    if not isinstance(payload, dict):
        handler._json_response(400, {'ok': False, 'error': '请求体必须是 JSON 对象'})
        return

    action = str(payload.get('action') or 'toggle').strip().lower()
    owner = str(payload.get('owner') or '')[:64] or None
    if action == 'unpin_all':
        result = unpin_all(owner)
        result['windows'] = list_windows(owner)
        handler._json_response(200, result)
        return

    hwnd = payload.get('hwnd')
    if action == 'pin':
        result = pin_window(hwnd, owner)
    elif action == 'unpin':
        result = unpin_window(hwnd, sink=bool(payload.get('sink', True)))
    elif action == 'toggle':
        result = toggle_window(hwnd, owner)
    else:
        handler._json_response(400, {'ok': False, 'error': f'未知的操作: {action}'})
        return

    result['windows'] = list_windows(owner)
    status = 200 if result.get('ok') else 400
    handler._json_response(status, result)
