"""One temporary HTTPS tunnel per phone board; never forwards the reader API."""
import base64
import concurrent.futures
import hashlib
import http.client
import json
import os
import queue
import re
import select
import shutil
import socket
import ssl
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent.parent
_CACHE_BASE = Path(os.environ.get('LOCALAPPDATA', str(Path.home() / '.cache')))
TOOL_DIR = _CACHE_BASE / 'PDFReader' / 'phone-tunnel'
VERSION = '2026.10.0'
DOWNLOAD = f'https://github.com/cloudflare/cloudflared/releases/download/{VERSION}/cloudflared-windows-amd64.exe'
SHA256 = '86aee4017b26625cee8484c113558f48effa4cd47f7aa05fcf425604e5d2b23c'
URL_RE = re.compile(r'https://[a-z0-9]+(?:-[a-z0-9]+)*\.trycloudflare\.com\b')
CF_HOSTNAME_RE = re.compile(r'^[a-z0-9]+(?:-[a-z0-9]+)*\.trycloudflare\.com$')
CF_API_URL = 'https://api.trycloudflare.com/tunnel'
TMOLE_HOST = 'service.tunnelmole.com'
TMOLE_PORT = 8083
TMOLE_HOSTNAME_RE = re.compile(r'^[a-z0-9]+(?:-[a-z0-9]+)*\.tunnelmole\.(?:net|com)$')
LHR_URL_RE = re.compile(r'https://[a-z0-9]+(?:-[a-z0-9]+)*(?:\.[a-z0-9-]+)*\.lhr\.life\b')

_CF_AUTH_NS_HOSTS = ('kevin.ns.cloudflare.com', 'marjory.ns.cloudflare.com')
_CF_AUTH_NS_FALLBACK = ('108.162.193.191', '173.245.58.193')
_PUBLIC_WARM_DNS = ('223.5.5.5', '119.29.29.29', '114.114.114.114', '1.1.1.1')

TMOLE_ASSIGN_TIMEOUT = 8.0
TMOLE_HEALTH_WAIT_SECONDS = 10.0
TMOLE_PING_INTERVAL = 25.0
TMOLE_PONG_TIMEOUT = 12.0
TMOLE_SEND_TIMEOUT = 10.0
TMOLE_MAX_WORKERS = 32
TMOLE_MAX_FRAME = 24 * 1024 * 1024

CF_DNS_WAIT_SECONDS = 25.0
CF_DNS_POLL_INTERVAL = 0.8
CF_HEALTH_WAIT_SECONDS = 10.0
CF_HEALTH_POLL_INTERVAL = 1.0
CF_RETRY_DELAYS = (0.0, 0.8, 2.0)
LHR_CONNECT_TIMEOUT = 15.0
LHR_HEALTH_WAIT_SECONDS = 12.0
TUNNEL_TIMEOUT_SECONDS = 120.0

_HOP_BY_HOP_REQ = frozenset({
    'host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive', 'upgrade', 'proxy-connection',
})
_HOP_BY_HOP_RESP = frozenset({
    'connection', 'transfer-encoding', 'keep-alive', 'proxy-connection',
})


def _tunnel_log(message):
    try:
        from airtex import core as _airtex_core
        _airtex_core.log('[tunnel] ' + str(message))
    except Exception:
        pass

_install_lock = threading.Lock()
_auth_ns_lock = threading.Lock()
_auth_ns_cache = None


def _current_tool_dir():
    mod = sys.modules.get('phone_tunnel')
    if mod and hasattr(mod, 'TOOL_DIR'):
        return Path(mod.TOOL_DIR)
    return TOOL_DIR


def _digest(path):
    with open(path, 'rb') as source:
        return hashlib.file_digest(source, 'sha256').hexdigest() if hasattr(hashlib, 'file_digest') else _digest_stream(source)


def _digest_stream(source):
    digest = hashlib.sha256()
    for chunk in iter(lambda: source.read(1024 * 1024), b''):
        digest.update(chunk)
    return digest.hexdigest()


def executable(cancel, progress):
    """Use an explicit installation, or download a pinned and verified Windows tool."""
    tool_dir = _current_tool_dir()
    configured = os.environ.get('PDF_READER_CLOUDFLARED', '').strip()
    if configured:
        if not Path(configured).is_file():
            raise RuntimeError('PDF_READER_CLOUDFLARED 指定的隧道工具不存在')
        return configured
    if os.name != 'nt':
        installed = shutil.which('cloudflared')
        if not installed:
            raise RuntimeError('请安装 cloudflared 后重试互联网连接')
        return installed
    target = tool_dir / 'cloudflared.exe'
    while not _install_lock.acquire(timeout=.2):
        if cancel.is_set():
            return None
    try:
        if cancel.is_set():
            return None
        if target.is_file():
            if _digest(target) != SHA256:
                raise RuntimeError(f'隧道工具校验失败，请删除 {target} 后重试')
            return str(target)
        tool_dir.mkdir(parents=True, exist_ok=True)
        progress('downloading', '首次使用：正在下载互联网连接工具…')
        request = urllib.request.Request(DOWNLOAD, headers={'User-Agent': 'PDFReader-PhoneTunnel'})
        temporary = None
        try:
            with urllib.request.urlopen(request, timeout=30) as response, \
                    tempfile.NamedTemporaryFile(dir=tool_dir, suffix='.download', delete=False) as out:
                temporary = Path(out.name)
                size = int(response.headers.get('Content-Length', '0'))
                received = 0
                deadline = time.monotonic() + 180
                while True:
                    if cancel.is_set():
                        return None
                    if time.monotonic() > deadline:
                        raise RuntimeError('下载超时，请检查电脑网络后重试')
                    chunk = response.read(256 * 1024)
                    if not chunk:
                        break
                    out.write(chunk)
                    received += len(chunk)
                    if received > 100 * 1024 * 1024:
                        raise RuntimeError('隧道工具下载大小异常')
                    percent = f' {min(100, received * 100 // size)}%' if size else ''
                    progress('downloading', '首次使用：正在下载互联网连接工具' + percent + '…')
            if _digest(temporary) != SHA256:
                raise RuntimeError('隧道工具下载校验失败，请重试')
            if cancel.is_set():
                return None
            temporary.replace(target)
            return str(target)
        finally:
            if temporary and temporary.exists():
                temporary.unlink()
    finally:
        _install_lock.release()


def _find_ssh_executable():
    found = shutil.which('ssh')
    if found:
        return found
    if os.name == 'nt':
        win_ssh = Path(os.environ.get('SystemRoot', r'C:\Windows')) / 'System32' / 'OpenSSH' / 'ssh.exe'
        if win_ssh.is_file():
            return str(win_ssh)
    return None


def _normalize_proxy_url(raw):
    value = str(raw or '').strip()
    if not value:
        return ''
    if '://' not in value:
        value = 'http://' + value
    return value


def _detect_proxies():
    """Return (env_proxy_url, system_proxy_url) for egress route selection."""
    env_proxy = ''
    for key in ('HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'):
        val = os.environ.get(key, '').strip()
        if val:
            env_proxy = _normalize_proxy_url(val)
            break
    sys_proxy = ''
    try:
        proxies = urllib.request.getproxies()
        for key in ('https', 'http', 'all'):
            val = proxies.get(key, '').strip()
            if val:
                sys_proxy = _normalize_proxy_url(val)
                break
    except Exception:
        pass
    return env_proxy, sys_proxy


def _strip_proxy_env(base_env=None):
    env = dict(os.environ if base_env is None else base_env)
    for key in ('HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'):
        env.pop(key, None)
    env['NO_PROXY'] = '*'
    return env


def _with_proxy_env(proxy_url, base_env=None):
    env = dict(os.environ if base_env is None else base_env)
    env['HTTP_PROXY'] = proxy_url
    env['HTTPS_PROXY'] = proxy_url
    env['http_proxy'] = proxy_url
    env['https_proxy'] = proxy_url
    env.pop('NO_PROXY', None)
    env.pop('no_proxy', None)
    return env


def _cf_provision_routes(prefer_direct=False):
    """Build egress routes for Python provisioning of api.trycloudflare.com.

    cloudflared.exe ignores HTTP_PROXY/HTTPS_PROXY for quick-tunnel creation, so campus/shared
    NAT IPs often hit HTTP 429. Provisioning in Python lets us use an active HTTP(S) proxy
    cleanly while falling back to direct if the proxy is unreachable or rate-limited.
    """
    env_proxy, sys_proxy = _detect_proxies()
    proxy = env_proxy or sys_proxy
    if proxy and proxy.startswith(('http://', 'https://')):
        if prefer_direct:
            return [('direct', ''), ('proxy', proxy)]
        return [('proxy', proxy), ('direct', '')]
    return [('direct', '')]


def _provision_cf_quick_tunnel(proxy_url='', timeout=7.0):
    """Provision a quick-tunnel token directly via Cloudflare's public quick-tunnel API.

    Returns (creds_dict, 'ok') or (None, error_code).
    Running cloudflared with the returned credentials automatically establishes 4 HA
    connections instead of --url's single connection and avoids cloudflared's proxy bug.
    """
    if proxy_url:
        opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({'http': proxy_url, 'https': proxy_url})
        )
    else:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    req = urllib.request.Request(
        CF_API_URL,
        data=b'',
        method='POST',
        headers={
            'User-Agent': f'cloudflared/{VERSION}',
            'Accept': 'application/json',
            'Content-Type': 'application/json',
        },
    )
    try:
        with opener.open(req, timeout=timeout) as resp:
            raw = resp.read().decode('utf-8', 'replace')
    except urllib.error.HTTPError as exc:
        if exc.code == 429:
            return None, 'rate_limited'
        return None, f'http_{exc.code}'
    except Exception as exc:
        return None, f'err:{type(exc).__name__}'
    try:
        data = json.loads(raw)
    except Exception:
        return None, 'bad_json'
    result = data.get('result') if isinstance(data, dict) and isinstance(data.get('result'), dict) else data
    if not isinstance(result, dict):
        return None, 'bad_payload'
    tid = str(result.get('id') or '').strip()
    account_tag = str(result.get('account_tag') or '').strip()
    secret = str(result.get('secret') or '').strip()
    hostname = str(result.get('hostname') or '').strip().lower()
    if not (tid and account_tag and secret and CF_HOSTNAME_RE.fullmatch(hostname)):
        return None, 'incomplete_payload'
    return {
        'id': tid,
        'account_tag': account_tag,
        'secret': secret,
        'hostname': hostname,
    }, 'ok'


def _cf_route_plan():
    """Build up to 3 Cloudflare attempts, alternating proxy/direct IP when available."""
    env_proxy, sys_proxy = _detect_proxies()
    routes = [('default', None)]
    if env_proxy:
        routes.append(('direct', _strip_proxy_env()))
        routes.append(('default', None))
    elif sys_proxy:
        routes.append(('proxy', _with_proxy_env(sys_proxy)))
        routes.append(('default', None))
    else:
        routes.append(('default', None))
        routes.append(('default', None))
    return routes


def _skip_dns_name(data, offset):
    length = len(data)
    jumps = 0
    while offset < length and jumps < 64:
        b = data[offset]
        if b == 0:
            return offset + 1
        if (b & 0xC0) == 0xC0:
            return offset + 2
        offset += 1 + b
        jumps += 1
    return length


def _udp_dns_query_a(host, server, *, rd=False, timeout=2.0):
    """Query DNS A records directly over UDP without touching OS/ISP negative caches."""
    tid = int(time.monotonic() * 100000) & 0xFFFF
    flags = 0x0100 if rd else 0x0000
    packet = bytearray(struct.pack('!HHHHHH', tid, flags, 1, 0, 0, 0))
    for label in host.strip('.').split('.'):
        encoded = label.encode('ascii')
        packet.append(len(encoded))
        packet.extend(encoded)
    packet.append(0)
    packet.extend(struct.pack('!HH', 1, 1))  # QTYPE=A, QCLASS=IN
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.settimeout(timeout)
    try:
        sock.sendto(bytes(packet), (server, 53))
        data, _ = sock.recvfrom(1024)
        if len(data) < 12:
            return -1, []
        _rtid, rflags, qdcount, ancount, _nscount, _arcount = struct.unpack('!HHHHHH', data[:12])
        rcode = rflags & 0x0F
        if rcode != 0 or ancount == 0:
            return rcode, []
        offset = 12
        for _ in range(qdcount):
            offset = _skip_dns_name(data, offset) + 4
        ips = []
        for _ in range(ancount):
            if offset >= len(data):
                break
            offset = _skip_dns_name(data, offset)
            if offset + 10 > len(data):
                break
            rtype, rclass, _ttl, rdlen = struct.unpack('!HHIH', data[offset:offset + 10])
            offset += 10
            if offset + rdlen > len(data):
                break
            if rtype == 1 and rclass == 1 and rdlen == 4:
                ips.append(socket.inet_ntoa(data[offset:offset + 4]))
            offset += rdlen
        return rcode, ips
    except OSError:
        return -1, []
    finally:
        sock.close()


def _cf_authoritative_ips():
    global _auth_ns_cache
    with _auth_ns_lock:
        if _auth_ns_cache:
            return _auth_ns_cache
    resolved = []
    for ns_host in _CF_AUTH_NS_HOSTS:
        try:
            ip = socket.gethostbyname(ns_host)
            if ip and ip not in resolved:
                resolved.append(ip)
        except OSError:
            pass
    result = tuple(resolved) if resolved else _CF_AUTH_NS_FALLBACK
    with _auth_ns_lock:
        _auth_ns_cache = result
    return result


def _doh_query_a(host, timeout=3.5):
    """DoH fallback for checking Cloudflare DNS publication if UDP/53 is blocked."""
    req = urllib.request.Request(
        f'https://cloudflare-dns.com/dns-query?name={urllib.parse.quote(host)}&type=A',
        headers={'Accept': 'application/dns-json', 'User-Agent': 'PDFReader-PhoneTunnel'},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            data = json.loads(resp.read().decode('utf-8', 'replace'))
        status = int(data.get('Status', -1))
        ips = [a['data'] for a in (data.get('Answer') or []) if a.get('type') == 1 and a.get('data')]
        return status, ips
    except Exception:
        return -1, []


def _check_cf_dns_published(host):
    """Check whether Cloudflare authoritative DNS has published <host>.

    Returns (status, ips) where status == 0 and non-empty ips means published,
    status == 3 means NXDOMAIN (still propagating), status == -1 means probe error.
    """
    last_status = -1
    for ns_ip in _cf_authoritative_ips():
        rc, ips = _udp_dns_query_a(host, ns_ip, rd=False, timeout=1.8)
        if rc == 0 and ips:
            return 0, ips
        if rc >= 0:
            last_status = rc
    if last_status >= 0:
        return last_status, []
    return _doh_query_a(host, timeout=3.5)


def _prewarm_dns(host):
    """Best-effort warm-up of public resolvers AFTER authoritative DNS is live."""
    threads = []
    for dns_ip in _PUBLIC_WARM_DNS:
        t = threading.Thread(target=_udp_dns_query_a, args=(host, dns_ip),
                             kwargs={'rd': True, 'timeout': 1.0}, daemon=True)
        t.start()
        threads.append(t)
    deadline = time.monotonic() + 0.35
    for t in threads:
        rem = deadline - time.monotonic()
        if rem > 0:
            t.join(rem)


def _decode_chunked(body):
    out = bytearray()
    pos = 0
    length = len(body)
    while pos < length:
        crlf = body.find(b'\r\n', pos)
        if crlf < 0:
            break
        size_token = body[pos:crlf].split(b';', 1)[0].strip()
        try:
            size = int(size_token, 16)
        except ValueError:
            break
        pos = crlf + 2
        if size <= 0:
            break
        out.extend(body[pos:pos + size])
        pos += size + 2
    return bytes(out)


def _raw_https_get(host, path, *, connect_host='', proxy_url='', timeout=5.0):
    target_host = connect_host or host
    raw = None
    sock = None
    try:
        if proxy_url:
            parsed = urllib.parse.urlsplit(proxy_url)
            p_host = parsed.hostname
            p_port = parsed.port or (443 if parsed.scheme == 'https' else 80)
            if not p_host:
                raise OSError('invalid proxy')
            raw = socket.create_connection((p_host, p_port), timeout=timeout)
            raw.settimeout(timeout)
            raw.sendall(f'CONNECT {host}:443 HTTP/1.1\r\nHost: {host}:443\r\n\r\n'.encode('ascii'))
            connect_buf = b''
            while b'\r\n\r\n' not in connect_buf and len(connect_buf) < 8192:
                chunk = raw.recv(1024)
                if not chunk:
                    raise OSError('proxy closed')
                connect_buf += chunk
            first_line = connect_buf.split(b'\r\n', 1)[0]
            if b' 200 ' not in first_line:
                raise OSError(f'proxy connect rejected: {first_line!r}')
        else:
            raw = socket.create_connection((target_host, 443), timeout=timeout)
            raw.settimeout(timeout)
        ctx = ssl.create_default_context()
        sock = ctx.wrap_socket(raw, server_hostname=host)
        sock.settimeout(timeout)
        req = (
            f'GET {path} HTTP/1.1\r\n'
            f'Host: {host}\r\n'
            f'User-Agent: Mozilla/5.0 (PDFReader-HealthCheck)\r\n'
            f'Accept: application/json\r\n'
            f'Accept-Encoding: identity\r\n'
            f'Connection: close\r\n\r\n'
        )
        sock.sendall(req.encode('ascii'))
        buf = bytearray()
        while len(buf) < 65536:
            chunk = sock.recv(4096)
            if not chunk:
                break
            buf.extend(chunk)
        raw_bytes = bytes(buf)
        if b'\r\n\r\n' not in raw_bytes:
            return 0, {}, b''
        header_blob, body = raw_bytes.split(b'\r\n\r\n', 1)
        lines = header_blob.decode('iso-8859-1', 'replace').split('\r\n')
        status = 0
        if lines:
            parts = lines[0].split(' ', 2)
            if len(parts) >= 2 and parts[1].isdigit():
                status = int(parts[1])
        headers = {}
        for line in lines[1:]:
            if ':' in line:
                k, v = line.split(':', 1)
                headers[k.strip().lower()] = v.strip()
        if 'chunked' in headers.get('transfer-encoding', '').lower():
            body = _decode_chunked(body)
        return status, headers, body
    finally:
        for handle in (sock, raw):
            if handle is not None:
                try:
                    handle.close()
                except OSError:
                    pass


def _probe_https_health(url, *, token='', expected_session='', resolve_ip='', prefer_proxy=False, timeout=5.0):
    """Verify public HTTPS URL actually routes to this exact local AirtexServer."""
    parsed = urllib.parse.urlsplit(url)
    host = parsed.hostname
    if not host:
        return False, 'invalid_url'
    path = '/api/health'
    if token:
        path += '?t=' + urllib.parse.quote(token)

    attempts = [('', resolve_ip)]
    env_proxy, sys_proxy = _detect_proxies()
    proxy = env_proxy or sys_proxy
    if proxy and proxy.startswith(('http://', 'https://')):
        if prefer_proxy:
            attempts.insert(0, (proxy, ''))
        else:
            attempts.append((proxy, ''))

    last_detail = 'network_error'
    for proxy_url, connect_ip in attempts:
        try:
            status, _headers, body = _raw_https_get(
                host, path, connect_host=connect_ip, proxy_url=proxy_url, timeout=timeout,
            )
        except Exception as exc:
            last_detail = f'err:{type(exc).__name__}'
            continue
        if status == 200:
            try:
                data = json.loads(body.decode('utf-8', 'replace'))
            except Exception:
                last_detail = 'bad_json'
                continue
            if not isinstance(data, dict) or data.get('ok') is not True:
                last_detail = 'not_ok'
                continue
            if expected_session and data.get('session') != expected_session:
                last_detail = 'wrong_session'
                continue
            return True, 'ok'
        if not token and status == 403:
            try:
                data = json.loads(body.decode('utf-8', 'replace'))
                if isinstance(data, dict) and 'error' in data:
                    return True, 'ok_auth_required'
            except Exception:
                pass
        last_detail = f'http_{status}'
        # A real HTTP status from the remote edge means we reached it; no need to retry via proxy.
        if status >= 400:
            break
    return False, last_detail


def _connect_tls_socket(host, port, *, proxy_url='', timeout=7.0):
    raw = None
    try:
        if proxy_url:
            parsed = urllib.parse.urlsplit(proxy_url)
            p_host = parsed.hostname
            p_port = parsed.port or (443 if parsed.scheme == 'https' else 80)
            if not p_host:
                raise OSError('invalid proxy')
            raw = socket.create_connection((p_host, p_port), timeout=timeout)
            raw.settimeout(timeout)
            raw.sendall(f'CONNECT {host}:{port} HTTP/1.1\r\nHost: {host}:{port}\r\n\r\n'.encode('ascii'))
            cbuf = b''
            while b'\r\n\r\n' not in cbuf and len(cbuf) < 8192:
                chunk = raw.recv(1024)
                if not chunk:
                    raise OSError('proxy closed')
                cbuf += chunk
            first = cbuf.split(b'\r\n', 1)[0]
            if b' 200 ' not in first:
                raise OSError(f'proxy connect rejected: {first!r}')
        else:
            raw = socket.create_connection((host, port), timeout=timeout)
            raw.settimeout(timeout)
        ctx = ssl.create_default_context()
        sock = ctx.wrap_socket(raw, server_hostname=host)
        sock.settimeout(timeout)
        return sock
    except Exception:
        if raw is not None:
            try:
                raw.close()
            except OSError:
                pass
        raise


def _ws_client_send(sock, send_lock, payload, opcode=0x1):
    """Send a masked RFC 6455 client->server frame."""
    data = payload.encode('utf-8') if isinstance(payload, str) else bytes(payload)
    mask = os.urandom(4)
    hdr = bytearray([0x80 | (opcode & 0x0F)])
    n = len(data)
    if n < 126:
        hdr.append(0x80 | n)
    elif n < 65536:
        hdr.append(0x80 | 126)
        hdr += struct.pack('!H', n)
    else:
        hdr.append(0x80 | 127)
        hdr += struct.pack('!Q', n)
    hdr += mask
    if n:
        # Chunk XOR into 64 KiB slices to avoid allocating multi-megabyte Python big-ints on large payloads.
        chunk_sz = 65536
        if n <= chunk_sz:
            mask_rep = (mask * ((n // 4) + 1))[:n]
            masked = (int.from_bytes(data, 'big') ^ int.from_bytes(mask_rep, 'big')).to_bytes(n, 'big')
        else:
            full_mask_int = int.from_bytes(mask * (chunk_sz // 4), 'big')
            out = bytearray(n)
            mv = memoryview(data)
            for off in range(0, n, chunk_sz):
                seg = mv[off:off + chunk_sz]
                seg_len = len(seg)
                if seg_len == chunk_sz:
                    out[off:off + seg_len] = (int.from_bytes(seg, 'big') ^ full_mask_int).to_bytes(seg_len, 'big')
                else:
                    seg_mask = (mask * ((seg_len // 4) + 1))[:seg_len]
                    out[off:off + seg_len] = (int.from_bytes(seg, 'big') ^ int.from_bytes(seg_mask, 'big')).to_bytes(seg_len, 'big')
            masked = bytes(out)
    else:
        masked = b''
    frame = bytes(hdr) + masked
    with send_lock:
        sock.sendall(frame)


def _ws_client_recv_raw(sock, buf, stop_check=None):
    def read_n(n):
        while len(buf) < n:
            if stop_check is not None and stop_check():
                return None
            pending_fn = getattr(sock, 'pending', None)
            has_pending = bool(pending_fn and pending_fn() > 0)
            if not has_pending:
                try:
                    ready, _, _ = select.select([sock], [], [], 0.25)
                except (OSError, ValueError):
                    return None
                if not ready:
                    continue
            if stop_check is not None and stop_check():
                return None
            chunk = sock.recv(max(16384, n - len(buf)))
            if not chunk:
                return None
            buf.extend(chunk)
        out = bytes(buf[:n])
        del buf[:n]
        return out

    head = read_n(2)
    if head is None:
        return None
    b1, b2 = head[0], head[1]
    fin = bool(b1 & 0x80)
    opcode = b1 & 0x0F
    masked = bool(b2 & 0x80)
    length = b2 & 0x7F
    if length == 126:
        ext = read_n(2)
        if ext is None:
            return None
        length = struct.unpack('!H', ext)[0]
    elif length == 127:
        ext = read_n(8)
        if ext is None:
            return None
        length = struct.unpack('!Q', ext)[0]
    if length > TMOLE_MAX_FRAME:
        raise ValueError(f'ws frame too large: {length}')
    mask = read_n(4) if masked else b''
    if mask is None:
        return None
    payload = read_n(length) if length else b''
    if payload is None:
        return None
    if masked and payload:
        n = len(payload)
        mask_rep = (mask * ((n // 4) + 1))[:n]
        payload = (int.from_bytes(payload, 'big') ^ int.from_bytes(mask_rep, 'big')).to_bytes(n, 'big')
    return fin, opcode, payload


def _ws_client_recv(sock, buf, stop_check=None):
    frag_op = None
    frag_chunks = []
    frag_len = 0
    while True:
        raw = _ws_client_recv_raw(sock, buf, stop_check=stop_check)
        if raw is None:
            return None
        fin, opcode, payload = raw
        if opcode >= 0x8:
            return opcode, payload
        if opcode == 0x0:
            if frag_op is None:
                return None
            frag_len += len(payload)
            if frag_len > TMOLE_MAX_FRAME:
                raise ValueError(f'ws fragmented frame too large: {frag_len}')
            frag_chunks.append(payload)
            if fin:
                return frag_op, b''.join(frag_chunks)
        elif not fin:
            if frag_op is not None:
                return None
            frag_op = opcode
            frag_chunks = [payload]
            frag_len = len(payload)
        else:
            return opcode, payload


def _open_tunnelmole_ws(timeout=7.0):
    """Connect to wss://service.tunnelmole.com:8083/ (direct first, proxy fallback)."""
    routes = [('direct', '')]
    env_proxy, sys_proxy = _detect_proxies()
    proxy = env_proxy or sys_proxy
    if proxy and proxy.startswith(('http://', 'https://')):
        routes.append(('proxy', proxy))
    last_err = None
    for label, p_url in routes:
        sock = None
        try:
            sock = _connect_tls_socket(TMOLE_HOST, TMOLE_PORT, proxy_url=p_url, timeout=timeout)
            key = base64.b64encode(os.urandom(16)).decode('ascii')
            req = (
                f'GET / HTTP/1.1\r\n'
                f'Host: {TMOLE_HOST}:{TMOLE_PORT}\r\n'
                f'Upgrade: websocket\r\n'
                f'Connection: Upgrade\r\n'
                f'Sec-WebSocket-Key: {key}\r\n'
                f'Sec-WebSocket-Version: 13\r\n'
                f'User-Agent: PDFReader-PhoneTunnel\r\n\r\n'
            )
            sock.sendall(req.encode('ascii'))
            rbuf = bytearray()
            while b'\r\n\r\n' not in rbuf and len(rbuf) < 8192:
                chunk = sock.recv(4096)
                if not chunk:
                    raise OSError('tunnelmole handshake EOF')
                rbuf.extend(chunk)
            if b'\r\n\r\n' not in rbuf:
                raise OSError('tunnelmole invalid handshake')
            head, extra = bytes(rbuf).split(b'\r\n\r\n', 1)
            first = head.split(b'\r\n', 1)[0]
            if b' 101 ' not in first:
                raise OSError(f'tunnelmole handshake rejected: {first!r}')
            return sock, bytearray(extra), label
        except Exception as exc:
            last_err = exc
            if sock is not None:
                try:
                    sock.close()
                except OSError:
                    pass
    raise OSError(f'tunnelmole connect failed: {last_err}')


class QuickTunnel:
    def __init__(self, port):
        if not isinstance(port, int) or not 1 <= port <= 65535 or port == 8080:
            raise ValueError('只能转发独立的手机手写服务')
        self.port = port
        self.cancel = threading.Event()
        self.connected = threading.Event()
        self.lock = threading.RLock()
        self.process = None
        self._active_sock = None
        self._dead_peer = None
        self._downloading = False
        self.thread = None
        self.status = 'starting'
        self.message = '正在建立互联网连接…'
        self.url = ''
        self.provider = ''
        self._verify_enabled = False
        self._probe_token = ''
        self._probe_session = ''

    def configure_probe(self, *, token='', session='', verify=True):
        """Attach local AirtexServer identity so QR only appears once public URL is verified."""
        with self.lock:
            self._probe_token = str(token or '')
            self._probe_session = str(session or '')
            self._verify_enabled = bool(verify)

    def snapshot(self):
        with self.lock:
            return {'status': self.status, 'message': self.message,
                    'url': self.url if self.status == 'ready' else ''}

    def _progress(self, status, message):
        with self.lock:
            if not self.cancel.is_set() and self.status != 'error':
                self.status, self.message = status, message
                self._downloading = (status == 'downloading')

    def _stopped_or_failed(self):
        with self.lock:
            return self.cancel.is_set() or self.status == 'error'

    def start(self):
        with self.lock:
            if self.thread or self.cancel.is_set():
                return
            self.thread = threading.Thread(target=self._run, daemon=True, name='phone-tunnel')
            self.thread.start()

    def _timeout(self):
        if not self.connected.wait(TUNNEL_TIMEOUT_SECONDS) and not self.cancel.is_set():
            if self._downloading:
                extra_deadline = time.monotonic() + 185.0
                while self._downloading and not self.cancel.is_set() and time.monotonic() < extra_deadline:
                    if self.connected.wait(1.0):
                        return
                if not self.cancel.is_set() and self.connected.wait(TUNNEL_TIMEOUT_SECONDS):
                    return
            if not self.cancel.is_set():
                self._fail('互联网连接超时，请检查电脑网络后点击“重试连接”')

    def _fail(self, message):
        with self.lock:
            if self.cancel.is_set() or self.status == 'error':
                return
            self.status, self.message = 'error', message
            self._downloading = False
            process = self.process
            sock = self._active_sock
            dead_peer = self._dead_peer
            if dead_peer is None:
                self._active_sock = None
        if dead_peer is not None:
            dead_peer.set()
        else:
            self._close_socket(sock)
        self._terminate(process)

    @staticmethod
    def _close_socket(sock):
        if sock is None:
            return
        if isinstance(sock, socket.socket) and not isinstance(sock, ssl.SSLSocket):
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except Exception:
                pass
        try:
            sock.close()
        except Exception:
            pass

    @staticmethod
    def _terminate(process):
        if process and process.poll() is None:
            try:
                process.terminate()
                process.wait(timeout=1.5)
            except subprocess.TimeoutExpired:
                process.kill()
                try:
                    process.wait(timeout=1.5)
                except subprocess.TimeoutExpired:
                    pass
            except OSError:
                pass

    def _set_process(self, process):
        with self.lock:
            if self.cancel.is_set() or self.status == 'error':
                return False
            self.process = process
            return True

    def _clear_process(self, process):
        with self.lock:
            if self.process is process:
                self.process = None

    def _run_cloudflared_simple(self, tool, tool_dir):
        """Legacy single-shot cloudflared path (used when offline probe is disabled)."""
        tool_dir.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix='session-', dir=tool_dir, ignore_cleanup_errors=True) as cwd:
            config = Path(cwd) / 'config.yml'
            config.write_text('{}\n', encoding='utf-8')
            command = [tool, 'tunnel', '--config', str(config), '--no-autoupdate',
                       '--protocol', 'http2', '--url', f'http://127.0.0.1:{self.port}',
                       '--metrics', '127.0.0.1:0']
            self._progress('connecting', '正在生成远程二维码…')
            with self.lock:
                if self.cancel.is_set() or self.status == 'error':
                    return
                self.process = subprocess.Popen(
                    command, cwd=cwd, stdin=subprocess.DEVNULL,
                    stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                    encoding='utf-8', errors='replace',
                    creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
                )
                process = self.process
            threading.Thread(target=self._timeout, daemon=True).start()
            active_connections = set()
            with process.stdout:
                for line in process.stdout:
                    if self.cancel.is_set():
                        break
                    match = URL_RE.search(line)
                    with self.lock:
                        if self.status == 'error':
                            continue
                        if match:
                            self.url = match.group(0)
                        index = re.search(r'connIndex=(\d+)', line)
                        index = index.group(1) if index else '0'
                        if 'Registered tunnel connection' in line and self.url:
                            active_connections.add(index)
                            self.provider = 'cloudflare'
                            self.status = 'ready'
                            self.message = '手机可使用移动数据或任意 Wi-Fi 扫码'
                            self.connected.set()
                        elif 'Retrying connection' in line or 'Unregistered tunnel connection' in line:
                            active_connections.discard(index)
                            if not active_connections:
                                self.status = 'connecting'
                                self.message = '互联网连接暂时中断，正在自动恢复…'
            process.wait()
            self._fail('互联网连接已断开，请点击“重试连接”生成新二维码')

    def _verify_cloudflared_url(self, url, process_exited):
        """Wait for Cloudflare authoritative DNS publication + end-to-end /api/health."""
        host = urllib.parse.urlsplit(url).hostname or ''
        if not host:
            return False, 'invalid_url'
        self._progress('verifying', '隧道已建立，正在等待远程域名生效并校验连通性…')

        # Phase A: poll authoritative NS without polluting OS/ISP negative DNS cache.
        dns_start = time.monotonic()
        dns_deadline = dns_start + CF_DNS_WAIT_SECONDS
        edge_ip = ''
        last_dns_rc = -1
        noted_slow = False
        while time.monotonic() < dns_deadline:
            if self._stopped_or_failed() or process_exited.is_set():
                return False, 'cancelled'
            if not noted_slow and time.monotonic() - dns_start >= 10.0:
                noted_slow = True
                self._progress('verifying', '远程域名生效中（通常需 10–35 秒），校验通过后立即显示二维码…')
            rc, ips = _check_cf_dns_published(host)
            last_dns_rc = rc
            if rc == 0 and ips:
                edge_ip = ips[0]
                break
            if self.cancel.wait(CF_DNS_POLL_INTERVAL):
                return False, 'cancelled'
        if not edge_ip:
            return False, f'dns_timeout({last_dns_rc})'

        # Phase B: verify real HTTPS traffic reaches our exact local AirtexServer.
        health_deadline = time.monotonic() + CF_HEALTH_WAIT_SECONDS
        last_detail = 'health_timeout'
        while time.monotonic() < health_deadline:
            if self._stopped_or_failed() or process_exited.is_set():
                return False, 'cancelled'
            ok, detail = _probe_https_health(
                url, token=self._probe_token, expected_session=self._probe_session,
                resolve_ip=edge_ip, timeout=4.5,
            )
            if ok:
                _prewarm_dns(host)
                return True, 'ok'
            last_detail = detail
            if self.cancel.wait(CF_HEALTH_POLL_INTERVAL):
                return False, 'cancelled'
        return False, last_detail

    def _run_cloudflared_verified_attempt(self, tool, tool_dir, env, creds=None):
        """Run one Cloudflare quick-tunnel attempt; returns (outcome, detail)."""
        tool_dir.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix='session-', dir=tool_dir, ignore_cleanup_errors=True) as cwd:
            config = Path(cwd) / 'config.yml'
            if creds:
                creds_file = Path(cwd) / 'creds.json'
                creds_file.write_text(json.dumps({
                    'AccountTag': creds['account_tag'],
                    'TunnelSecret': creds['secret'],
                    'TunnelID': creds['id'],
                }), encoding='utf-8')
                config.write_text(
                    f"tunnel: {creds['id']}\n"
                    f"credentials-file: {json.dumps(str(creds_file))}\n"
                    f"ingress:\n"
                    f"  - service: http://127.0.0.1:{self.port}\n",
                    encoding='utf-8',
                )
                command = [tool, 'tunnel', '--config', str(config), '--no-autoupdate',
                           '--protocol', 'http2', '--metrics', '127.0.0.1:0',
                           'run', creds['id']]
            else:
                config.write_text('{}\n', encoding='utf-8')
                command = [tool, 'tunnel', '--config', str(config), '--no-autoupdate',
                           '--protocol', 'http2', '--url', f'http://127.0.0.1:{self.port}',
                           '--metrics', '127.0.0.1:0']
            popen_kwargs = dict(
                cwd=cwd, stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                encoding='utf-8', errors='replace',
                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
            )
            if env is not None:
                popen_kwargs['env'] = env
            with self.lock:
                if self.cancel.is_set() or self.status == 'error':
                    return 'cancelled', ''
                process = subprocess.Popen(command, **popen_kwargs)
                self.process = process

            registered = threading.Event()
            process_exited = threading.Event()
            verified_ready = threading.Event()
            initial_url = ('https://' + creds['hostname']) if creds else ''
            state = {'url': initial_url, 'rate_limited': False, 'active': set()}

            def drain_stdout():
                try:
                    with process.stdout:
                        for line in process.stdout:
                            if self.cancel.is_set():
                                break
                            if 'status 429' in line or 'Tunnelstore request failed' in line:
                                state['rate_limited'] = True
                            if not creds:
                                match = URL_RE.search(line)
                                if match:
                                    state['url'] = match.group(0)
                            index_match = re.search(r'connIndex=(\d+)', line)
                            index = index_match.group(1) if index_match else '0'
                            if 'Registered tunnel connection' in line and state['url']:
                                state['active'].add(index)
                                registered.set()
                                if verified_ready.is_set():
                                    with self.lock:
                                        if not self.cancel.is_set() and self.status != 'error':
                                            self.url = state['url']
                                            self.status = 'ready'
                                            self.message = '手机可使用移动数据或任意 Wi-Fi 扫码'
                            elif 'Retrying connection' in line or 'Unregistered tunnel connection' in line:
                                state['active'].discard(index)
                                if verified_ready.is_set() and not state['active']:
                                    self._progress('connecting', '互联网连接暂时中断，正在自动恢复…')
                finally:
                    process_exited.set()

            reader = threading.Thread(target=drain_stdout, daemon=True)
            reader.start()

            try:
                # Wait up to 20s for cloudflared to register a connection or exit.
                reg_deadline = time.monotonic() + 20.0
                while not registered.is_set() and not process_exited.is_set():
                    if self._stopped_or_failed() or time.monotonic() >= reg_deadline:
                        break
                    registered.wait(0.2)

                if self._stopped_or_failed():
                    self._terminate(process)
                    reader.join(3)
                    return 'cancelled', ''

                if not registered.is_set() or not state['url']:
                    self._terminate(process)
                    reader.join(3)
                    return ('rate_limited' if state['rate_limited'] else 'start_failed'), ''

                url = state['url']
                ok, detail = self._verify_cloudflared_url(url, process_exited)
                if not ok:
                    self._terminate(process)
                    reader.join(3)
                    if self._stopped_or_failed():
                        return 'cancelled', ''
                    return 'unhealthy', detail

                with self.lock:
                    if self.cancel.is_set() or self.status == 'error':
                        self._terminate(process)
                        reader.join(3)
                        return 'cancelled', ''
                    self.url = url
                    self.provider = 'cloudflare'
                    self.status = 'ready'
                    self.message = '手机可使用移动数据或任意 Wi-Fi 扫码'
                    self.connected.set()
                verified_ready.set()

                # Stay attached until process exits or stop() is called.
                reader.join()
                process.wait()
                self._fail('互联网连接已断开，请点击“重试连接”生成新二维码')
                return 'closed_after_ready', ''
            finally:
                self._terminate(process)
                reader.join(3)
                try:
                    process.wait(timeout=3)
                except Exception:
                    pass
                self._clear_process(process)

    def _run_ssh_lhr_fallback(self):
        """Zero-install HTTPS + WebSocket fallback via built-in OpenSSH -> localhost.run."""
        ssh = _find_ssh_executable()
        if not ssh:
            return 'unavailable', 'no_ssh'
        if self._stopped_or_failed():
            return 'cancelled', ''

        self._progress('connecting', '主通道暂不可用，正在自动切换备用远程通道…')
        tool_dir = Path(getattr(sys.modules.get('phone_tunnel'), 'TOOL_DIR', TOOL_DIR))
        tool_dir.mkdir(parents=True, exist_ok=True)
        known_hosts = tool_dir / 'lhr_known_hosts'
        command = [
            ssh, '-T',
            '-o', 'StrictHostKeyChecking=accept-new',
            '-o', f'UserKnownHostsFile={known_hosts}',
            '-o', 'BatchMode=yes',
            '-o', 'ConnectTimeout=10',
            '-o', 'ServerAliveInterval=15',
            '-o', 'ServerAliveCountMax=3',
            '-o', 'ExitOnForwardFailure=yes',
            '-R', f'80:127.0.0.1:{self.port}',
            'nokey@localhost.run', '--', '--output=json',
        ]
        with self.lock:
            if self.cancel.is_set() or self.status == 'error':
                return 'cancelled', ''
            process = subprocess.Popen(
                command, stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                encoding='utf-8', errors='replace',
                env=_strip_proxy_env(),
                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
            )
            self.process = process

        got_url = threading.Event()
        process_exited = threading.Event()
        state = {'url': ''}

        def drain_stdout():
            try:
                with process.stdout:
                    for line in process.stdout:
                        if self.cancel.is_set():
                            break
                        match = LHR_URL_RE.search(line)
                        if match and not state['url']:
                            state['url'] = match.group(0)
                            got_url.set()
            finally:
                process_exited.set()

        reader = threading.Thread(target=drain_stdout, daemon=True)
        reader.start()

        try:
            deadline = time.monotonic() + LHR_CONNECT_TIMEOUT
            while not got_url.is_set() and not process_exited.is_set():
                if self._stopped_or_failed() or time.monotonic() >= deadline:
                    break
                got_url.wait(0.2)

            if self._stopped_or_failed():
                return 'cancelled', ''
            url = state['url']
            if not url:
                return 'start_failed', 'no_url'

            self._progress('verifying', '备用通道已建立，正在校验公网连通性…')
            health_deadline = time.monotonic() + LHR_HEALTH_WAIT_SECONDS
            ok = False
            last_detail = 'health_timeout'
            while time.monotonic() < health_deadline:
                if self._stopped_or_failed() or process_exited.is_set():
                    return 'cancelled', ''
                ok, detail = _probe_https_health(
                    url, token=self._probe_token, expected_session=self._probe_session, timeout=5.0,
                )
                if ok:
                    break
                last_detail = detail
                if self.cancel.wait(1.2):
                    return 'cancelled', ''

            if not ok:
                return 'unhealthy', last_detail

            with self.lock:
                if self.cancel.is_set() or self.status == 'error':
                    return 'cancelled', ''
                self.url = url
                self.provider = 'localhost.run'
                self.status = 'ready'
                self.message = '手机可使用移动数据或任意 Wi-Fi 扫码（备用远程通道）'
                self.connected.set()

            reader.join()
            process.wait()
            self._fail('互联网连接已断开，请点击“重试连接”生成新二维码')
            return 'closed_after_ready', ''
        finally:
            self._terminate(process)
            reader.join(3)
            try:
                process.wait(timeout=3)
            except Exception:
                pass
            self._clear_process(process)

    def _forward_tunnelmole_request(self, sock, send_lock, msg, dead_peer=None, conn_pool=None):
        if self._stopped_or_failed() or (dead_peer is not None and dead_peer.is_set()):
            return
        req_id = str(msg.get('requestId') or '')
        url = str(msg.get('url') or '/')
        method = str(msg.get('method') or 'GET').upper()
        if not req_id:
            return
        if not url.startswith('/'):
            url = '/' + url
        req_body = b''
        raw_b64 = msg.get('body')
        if isinstance(raw_b64, str) and raw_b64:
            try:
                req_body = base64.b64decode(raw_b64)
            except Exception:
                req_body = b''
        req_headers = {}
        raw_hdrs = msg.get('headers')
        if isinstance(raw_hdrs, dict):
            for k, v in raw_hdrs.items():
                if not isinstance(k, str) or k.lower() in _HOP_BY_HOP_REQ:
                    continue
                if isinstance(v, list):
                    req_headers[k] = ', '.join(str(x) for x in v)
                elif v is not None:
                    req_headers[k] = str(v)
        req_headers['Host'] = f'127.0.0.1:{self.port}'
        if req_body or method in ('POST', 'PUT', 'PATCH'):
            req_headers['Content-Length'] = str(len(req_body))

        conn = None
        reused = False
        keep_conn = False
        try:
            body_arg = req_body if (req_body or method in ('POST', 'PUT', 'PATCH')) else None
            # Strictly forward ONLY to the dedicated AirtexServer port on 127.0.0.1, reusing Keep-Alive sockets.
            for attempt in range(2):
                conn = None
                reused = False
                if attempt == 0 and conn_pool is not None:
                    try:
                        conn = conn_pool.get_nowait()
                        reused = True
                    except queue.Empty:
                        conn = None
                if conn is None:
                    conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=25.0)
                try:
                    conn.request(method, url, body=body_arg, headers=req_headers)
                    resp = conn.getresponse()
                    resp_body = resp.read()
                    keep_conn = (not resp.will_close) and (conn_pool is not None)
                    break
                except (http.client.HTTPException, OSError) as exc:
                    try:
                        conn.close()
                    except Exception:
                        pass
                    conn = None
                    # Never retry a request that timed out after reaching the local server (could duplicate non-idempotent POSTs).
                    if not reused or attempt == 1 or isinstance(exc, TimeoutError):
                        raise
            resp_headers = {}
            for k, v in resp.getheaders():
                lk = k.lower()
                if lk in _HOP_BY_HOP_RESP:
                    continue
                resp_headers[lk] = v
            payload = {
                'type': 'forwardedResponse',
                'requestId': req_id,
                'url': url,
                'statusCode': resp.status,
                'headers': resp_headers,
                'body': base64.b64encode(resp_body).decode('ascii'),
            }
        except Exception:
            err_body = b'Local handwriting server unavailable'
            payload = {
                'type': 'forwardedResponse',
                'requestId': req_id,
                'url': url,
                'statusCode': 502,
                'headers': {'content-type': 'text/plain; charset=utf-8'},
                'body': base64.b64encode(err_body).decode('ascii'),
            }
        finally:
            if conn is not None:
                if keep_conn and conn_pool is not None and not self._stopped_or_failed():
                    try:
                        conn_pool.put_nowait(conn)
                        conn = None
                    except queue.Full:
                        pass
                if conn is not None:
                    try:
                        conn.close()
                    except Exception:
                        pass
        if self._stopped_or_failed() or (dead_peer is not None and dead_peer.is_set()):
            return
        try:
            _ws_client_send(sock, send_lock, json.dumps(payload, ensure_ascii=False))
        except Exception:
            if dead_peer is not None:
                dead_peer.set()

    def _run_tunnelmole_attempt(self):
        """Fast, zero-install, instant-DNS HTTPS primary tunnel via service.tunnelmole.com."""
        t0 = time.monotonic()
        if self._stopped_or_failed():
            return 'cancelled', ''
        try:
            sock, buf, route_label = _open_tunnelmole_ws(timeout=7.0)
        except Exception as exc:
            _tunnel_log(f'tunnelmole connect failed: {exc}')
            return 'start_failed', str(exc)

        dead_peer = threading.Event()
        with self.lock:
            if self.cancel.is_set() or self.status == 'error':
                self._close_socket(sock)
                return 'cancelled', ''
            self._active_sock = sock
            self._dead_peer = dead_peer

        sock.settimeout(TMOLE_SEND_TIMEOUT)
        send_lock = threading.Lock()
        assigned = threading.Event()
        pump_exited = threading.Event()
        last_rx = [time.monotonic()]
        state = {'url': ''}
        conn_pool = queue.Queue(maxsize=8)
        executor = concurrent.futures.ThreadPoolExecutor(max_workers=TMOLE_MAX_WORKERS, thread_name_prefix='tmole-fwd')
        reader = None

        def is_stopping():
            return self._stopped_or_failed() or dead_peer.is_set()

        def pump():
            try:
                while not is_stopping():
                    frame = _ws_client_recv(sock, buf, stop_check=is_stopping)
                    if frame is None:
                        break
                    last_rx[0] = time.monotonic()
                    opcode, payload = frame
                    if opcode == 0x8:
                        break
                    if opcode == 0x9:
                        try:
                            _ws_client_send(sock, send_lock, payload, opcode=0xA)
                        except Exception:
                            dead_peer.set()
                            break
                        continue
                    if opcode == 0xA:
                        continue
                    if opcode != 0x1:
                        continue
                    try:
                        msg = json.loads(payload.decode('utf-8', 'replace'))
                    except Exception:
                        continue
                    mtype = msg.get('type')
                    if mtype == 'hostnameAssigned' and not state['url']:
                        host = str(msg.get('hostname') or '').strip().lower()
                        if TMOLE_HOSTNAME_RE.fullmatch(host):
                            state['url'] = 'https://' + host
                            assigned.set()
                    elif mtype == 'forwardedRequest':
                        try:
                            executor.submit(self._forward_tunnelmole_request, sock, send_lock, msg, dead_peer, conn_pool)
                        except RuntimeError:
                            break
            except Exception:
                pass
            finally:
                dead_peer.set()
                pump_exited.set()

        def heartbeat():
            while not self.cancel.wait(TMOLE_PING_INTERVAL):
                if pump_exited.is_set() or is_stopping():
                    break
                ping_at = time.monotonic()
                try:
                    _ws_client_send(sock, send_lock, b'ka', opcode=0x9)
                except Exception:
                    dead_peer.set()
                    break
                pong_deadline = ping_at + TMOLE_PONG_TIMEOUT
                while time.monotonic() < pong_deadline:
                    if pump_exited.is_set() or is_stopping():
                        return
                    if last_rx[0] >= ping_at:
                        break
                    rem = min(0.25, max(0.01, pong_deadline - time.monotonic()))
                    if self.cancel.wait(rem):
                        return
                if last_rx[0] < ping_at and not pump_exited.is_set() and not is_stopping():
                    _tunnel_log('tunnelmole heartbeat pong timeout; marking connection dead')
                    dead_peer.set()
                    break

        try:
            init_msg = json.dumps({
                'type': 'initialise',
                'clientId': str(uuid.uuid4()),
                'connectionInfo': {'nodeVersion': 'v20.0.0', 'isCli': True},
            })
            _ws_client_send(sock, send_lock, init_msg)
            reader = threading.Thread(target=pump, daemon=True, name='tmole-pump')
            reader.start()

            deadline = time.monotonic() + TMOLE_ASSIGN_TIMEOUT
            while not assigned.is_set() and not pump_exited.is_set():
                if is_stopping() or time.monotonic() >= deadline:
                    break
                assigned.wait(0.15)

            if self._stopped_or_failed():
                return 'cancelled', ''
            url = state['url']
            if not url or pump_exited.is_set():
                _tunnel_log('tunnelmole did not assign hostname')
                return 'start_failed', 'no_hostname'

            self._progress('verifying', '隧道已建立，正在校验公网连通性…')
            health_deadline = time.monotonic() + TMOLE_HEALTH_WAIT_SECONDS
            ok = False
            last_detail = 'health_timeout'
            while time.monotonic() < health_deadline:
                if is_stopping() or pump_exited.is_set():
                    return 'cancelled', ''
                ok, detail = _probe_https_health(
                    url, token=self._probe_token, expected_session=self._probe_session,
                    prefer_proxy=(route_label == 'proxy'), timeout=5.5,
                )
                if ok:
                    break
                last_detail = detail
                if self.cancel.wait(0.8):
                    return 'cancelled', ''

            if not ok:
                _tunnel_log(f'tunnelmole health failed ({last_detail})')
                return 'unhealthy', last_detail

            with self.lock:
                if self.cancel.is_set() or self.status == 'error':
                    return 'cancelled', ''
                self.url = url
                self.provider = 'tunnelmole'
                self.status = 'ready'
                self.message = '手机可使用移动数据或任意 Wi-Fi 扫码'
                self.connected.set()

            _tunnel_log(f'ready provider=tunnelmole route={route_label} cost={time.monotonic() - t0:.2f}s url={url}')
            threading.Thread(target=heartbeat, daemon=True, name='tmole-ping').start()
            reader.join()
            self._fail('互联网连接已断开，请点击“重试连接”生成新二维码')
            return 'closed_after_ready', ''
        finally:
            dead_peer.set()
            if reader is not None:
                reader.join(2.0)
            self._close_socket(sock)
            with self.lock:
                if self._active_sock is sock:
                    self._active_sock = None
                if self._dead_peer is dead_peer:
                    self._dead_peer = None
            executor.shutdown(wait=False)
            while True:
                try:
                    pooled = conn_pool.get_nowait()
                    pooled.close()
                except queue.Empty:
                    break
                except Exception:
                    pass

    def _run(self):
        tool_dir = _current_tool_dir()
        if not self._verify_enabled:
            try:
                tool = executable(self.cancel, self._progress)
                if not tool or self.cancel.is_set():
                    return
                self._run_cloudflared_simple(tool, tool_dir)
            except Exception as exc:
                message = str(exc) if isinstance(exc, RuntimeError) else '无法启动互联网连接，请检查电脑网络后重试'
                self._fail(message)
            return

        run_start = time.monotonic()
        threading.Thread(target=self._timeout, daemon=True).start()
        cf_error = ''
        saw_rate_limit = False
        saw_unhealthy = False
        explicit_cf = bool(os.environ.get('PDF_READER_CLOUDFLARED', '').strip())

        # 1) Primary: Native Python Tunnelmole (zero install, ~2-3s QR, instant wildcard DNS, fast China throughput).
        if not explicit_cf:
            self._progress('connecting', '正在生成远程二维码…')
            try:
                tm_outcome, _tm_detail = self._run_tunnelmole_attempt()
                if tm_outcome in ('closed_after_ready', 'cancelled'):
                    return
            except Exception as exc:
                _tunnel_log(f'tunnelmole error: {exc}')

        if self._stopped_or_failed():
            return

        # 2) Fallback: Cloudflare Quick Tunnel with proxy-aware provisioning & end-to-end verification.
        if not explicit_cf:
            self._progress('connecting', '正在切换备用远程通道…')
        tool = None
        try:
            tool = executable(self.cancel, self._progress)
        except Exception as exc:
            cf_error = str(exc) if isinstance(exc, RuntimeError) else '无法启动主隧道工具'
            if explicit_cf:
                self._fail(cf_error)
                return
        finally:
            with self.lock:
                self._downloading = False

        if self._stopped_or_failed():
            return

        if tool:
            routes = _cf_route_plan()
            cf_budget_cutoff = max(20.0, TUNNEL_TIMEOUT_SECONDS - 35.0)
            for idx, (route_label, env) in enumerate(routes):
                if self._stopped_or_failed():
                    return
                if not explicit_cf and idx > 0 and (time.monotonic() - run_start) >= cf_budget_cutoff:
                    _tunnel_log('preserving remaining time budget for tier-3 fallback')
                    break
                delay = CF_RETRY_DELAYS[idx] if idx < len(CF_RETRY_DELAYS) else 2.0
                if idx > 0:
                    hint = '通道繁忙，正在切换网络线路重试…' if route_label != 'default' else '通道繁忙，正在自动重试…'
                    self._progress('connecting', hint)
                    if delay > 0 and self.cancel.wait(delay):
                        return
                elif explicit_cf:
                    self._progress('connecting', '正在生成远程二维码…')

                creds = None
                prov_all_429 = False
                prov_routes = _cf_provision_routes(prefer_direct=(idx % 2 == 1))
                prov_reasons = []
                for _p_label, p_url in prov_routes:
                    if self._stopped_or_failed():
                        return
                    p_creds, p_reason = _provision_cf_quick_tunnel(
                        proxy_url=p_url, timeout=6.0 if p_url else 7.0,
                    )
                    if p_creds:
                        creds = p_creds
                        break
                    prov_reasons.append(p_reason)
                if not creds and prov_reasons and all(r == 'rate_limited' for r in prov_reasons):
                    prov_all_429 = True

                if self._stopped_or_failed():
                    return

                if prov_all_429:
                    outcome = 'rate_limited'
                else:
                    try:
                        outcome, _detail = self._run_cloudflared_verified_attempt(
                            tool, tool_dir, None if creds else env, creds=creds,
                        )
                    except Exception as exc:
                        cf_error = str(exc) if isinstance(exc, RuntimeError) else '无法启动互联网连接'
                        outcome = 'start_failed'

                if outcome in ('closed_after_ready', 'cancelled'):
                    return
                if outcome == 'rate_limited':
                    saw_rate_limit = True
                elif outcome == 'unhealthy':
                    saw_unhealthy = True
                    if idx >= 1:
                        break

        if self._stopped_or_failed():
            return

        # 3) Last-resort fallback: built-in OpenSSH -> localhost.run.
        try:
            fb_outcome, _fb_detail = self._run_ssh_lhr_fallback()
            if fb_outcome in ('closed_after_ready', 'cancelled'):
                return
        except Exception:
            pass

        if self._stopped_or_failed():
            return

        if saw_rate_limit:
            self._fail('远程隧道服务当前繁忙（限流），请稍后点击“重试连接”或改用同一 Wi-Fi')
        elif saw_unhealthy:
            self._fail('远程域名校验未通过，请检查电脑网络后点击“重试连接”')
        elif cf_error:
            self._fail(cf_error)
        else:
            self._fail('无法建立可用的远程通道，请检查电脑网络后点击“重试连接”')

    def stop(self):
        with self.lock:
            self.cancel.set()
            self.connected.set()
            self._downloading = False
            self.status, self.message = 'closed', '互联网连接已关闭'
            process = self.process
            sock = self._active_sock
            dead_peer = self._dead_peer
            if dead_peer is None:
                self._active_sock = None
        if dead_peer is not None:
            dead_peer.set()
        else:
            self._close_socket(sock)
        self._terminate(process)
