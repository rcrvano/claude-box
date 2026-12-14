#!/usr/bin/env python3
"""ios-host.py — the iOS side of `./claude-box --ios`, run on the Mac (the iOS Simulator exists only
there). A small HTTP helper on 127.0.0.1 that the box reaches at host.docker.internal: it wraps
`xcrun simctl` (devices, boot, screenshots, install, open a URL, launch, logs) and AXe
(github.com/cameroncooke/AXe: taps, swipes, typing, buttons, the accessibility tree). Every request
needs the token from the token file, which only the box's home can read.

  ios-host.py setup                      — check Xcode, an iOS runtime, AXe; create the "claude-box" iPhone
  ios-host.py serve [--port 7690]        — one helper for every box on this Mac
  ios-host.py register --box NAME --token-file F --workspace DIR
  ios-host.py status

Each box registers itself (./claude-box --ios): a file in the registry folder with its token and its
workspace folder. A request's token says which box asks, and so where its /workspace/... paths are on
the Mac; nothing outside that folder is installed.
"""
import argparse, hmac, http.server, json, os, re, shutil, subprocess, sys, tempfile, threading, urllib.parse

SIM_NAME = os.environ.get('IOS_SIM', 'claude-box')
UDID_RE = re.compile(r'^[0-9A-Fa-f-]{36}$')
BUTTONS = {'HOME': 'home', 'LOCK': 'lock', 'SIDE': 'side-button', 'SIRI': 'siri', 'APPLE_PAY': 'apple-pay'}


def run(args, timeout=60, check=True, binary=False):
    p = subprocess.run(args, capture_output=True, timeout=timeout)
    if check and p.returncode != 0:
        raise RuntimeError((p.stderr or p.stdout or b'').decode('utf-8', 'replace').strip()[-400:] or ' '.join(args) + ' failed')
    return p.stdout if binary else p.stdout.decode('utf-8', 'replace')


def axe():
    return shutil.which('axe') or ('/opt/homebrew/bin/axe' if os.path.exists('/opt/homebrew/bin/axe') else None)


def devices():
    """booted first, then the claude-box one, then the rest of the available iPhones/iPads"""
    try:
        data = json.loads(run(['xcrun', 'simctl', 'list', 'devices', 'available', '-j'], timeout=30))
    except Exception:
        return []
    out = []
    for rt, lst in (data.get('devices') or {}).items():
        if 'iOS' not in rt:
            continue
        ver = rt.rsplit('.', 1)[-1].replace('iOS-', '').replace('-', '.')
        for d in lst:
            out.append({'udid': d['udid'], 'name': d['name'], 'state': d['state'].lower(), 'runtime': 'iOS ' + ver})
    out.sort(key=lambda d: (d['state'] != 'booted', d['name'] != SIM_NAME, 'iPhone' not in d['name'], d['name']))
    return out


def status():
    xcode = run(['xcode-select', '-p'], check=False).strip()
    try:
        rts = [r for r in json.loads(run(['xcrun', 'simctl', 'list', 'runtimes', '-j'], timeout=30)).get('runtimes', []) if r.get('platform') == 'iOS' and r.get('isAvailable')]
    except Exception:
        rts = []
    return {'xcode': xcode, 'runtimes': [r.get('name') for r in rts], 'axe': bool(axe()), 'devices': devices()}


def screenshot(udid):
    fd, path = tempfile.mkstemp(suffix='.png')
    os.close(fd)
    try:
        run(['xcrun', 'simctl', 'io', udid, 'screenshot', '--type=png', path], timeout=20)
        with open(path, 'rb') as f:
            return f.read()
    finally:
        try: os.unlink(path)
        except OSError: pass


SCALE = {}
def scale(udid):
    """screen pixels per point: AXe takes points, the panel sends pixels of the screenshot"""
    if udid not in SCALE:
        png = screenshot(udid)
        w = int.from_bytes(png[16:20], 'big') if len(png) > 24 else 1179
        SCALE[udid] = 3.0 if w >= 1000 else 2.0
    return SCALE[udid]


def num(v):
    return max(0, min(100000, int(round(float(v or 0)))))


def do_input(o):
    udid = o.get('udid', '')
    if not UDID_RE.match(udid):
        raise ValueError('bad udid')
    a = axe()
    if not a:
        raise RuntimeError('AXe is not installed on the Mac: brew install cameroncooke/axe/axe')
    t, s = o.get('type'), scale(udid)
    pt = lambda v: str(round(num(v) / s))
    if t == 'tap':
        run([a, 'tap', '-x', pt(o.get('x')), '-y', pt(o.get('y')), '--udid', udid], timeout=20)
    elif t == 'swipe':
        dur = max(0.05, min(5.0, num(o.get('ms') or 300) / 1000.0))
        run([a, 'swipe', '--start-x', pt(o.get('x1')), '--start-y', pt(o.get('y1')), '--end-x', pt(o.get('x2')), '--end-y', pt(o.get('y2')),
             '--duration', '%.2f' % dur, '--udid', udid], timeout=20)
    elif t == 'text':
        text = ''.join(ch for ch in str(o.get('text') or '') if 32 <= ord(ch) < 127)[:500]
        if not text:
            raise ValueError('empty text')
        run([a, 'type', text, '--udid', udid], timeout=30)
    elif t == 'key':
        k = str(o.get('key') or '').upper()
        if k in BUTTONS:
            run([a, 'button', BUTTONS[k], '--udid', udid], timeout=20)
        elif k in ('ENTER', 'DEL', 'TAB'):
            # HID usage codes: Return 40, Backspace 42, Tab 43
            run([a, 'key', {'ENTER': '40', 'DEL': '42', 'TAB': '43'}[k], '--udid', udid], timeout=20)
        elif k == 'BACK':
            # iOS has no back key: an edge swipe from the left is the system gesture
            png = screenshot(udid)
            h = int.from_bytes(png[20:24], 'big')
            run([a, 'swipe', '--start-x', '2', '--start-y', str(round(h / s / 2)), '--end-x', '250', '--end-y', str(round(h / s / 2)), '--duration', '0.3', '--udid', udid], timeout=20)
        else:
            raise ValueError('unknown key')
    else:
        raise ValueError('unknown input')
    return {'ok': True}


REG_DIR = os.path.expanduser(os.environ.get('IOS_HOST_REGISTRY', '~/.cache/claude-box/ios-host'))


Ctx = threading.local()   # .workspace: the asking box's, set per request (one request per thread)


def box_for(token):
    """-> the registered box's workspace for this token, or None"""
    try:
        names = os.listdir(REG_DIR)
    except OSError:
        return None
    for n in names:
        if not n.endswith('.json'):
            continue
        try:
            with open(os.path.join(REG_DIR, n)) as f:
                e = json.load(f)
        except (OSError, ValueError):
            continue
        if e.get('token') and token and hmac.compare_digest(str(e['token']), token):
            return e.get('workspace') or ''
    return None


def host_path(p):
    """/workspace/x -> <workspace>/x on the Mac; anything else is refused"""
    p = str(p or '')
    if not getattr(Ctx, 'workspace', '') or not p.startswith('/workspace/'):
        raise ValueError('the path must be under /workspace')
    real = os.path.realpath(os.path.join(Ctx.workspace, p[len('/workspace/'):]))
    if not (real + '/').startswith(os.path.realpath(Ctx.workspace) + '/'):
        raise ValueError('the path leads out of the workspace')
    if not os.path.exists(real):
        raise ValueError('no such file on the Mac: ' + p)
    return real


def do_exec(o):
    op, udid, arg = o.get('op'), o.get('udid') or '', o.get('arg') or ''
    if op == 'boot':
        if not udid:
            udid = ensure_sim()
        run(['xcrun', 'simctl', 'boot', udid], check=False, timeout=120)
        run(['xcrun', 'simctl', 'bootstatus', udid, '-b'], timeout=300)
        subprocess.run(['open', '-g', '-a', 'Simulator'], capture_output=True)
        return {'ok': True, 'udid': udid}
    if not UDID_RE.match(udid):
        raise ValueError('bad udid')
    if op == 'shutdown':
        run(['xcrun', 'simctl', 'shutdown', udid], timeout=60)
    elif op == 'openurl':
        if not re.match(r'^[a-zA-Z][\w+.-]*:', arg):
            raise ValueError('not a URL')
        run(['xcrun', 'simctl', 'openurl', udid, arg], timeout=30)
    elif op == 'install':
        run(['xcrun', 'simctl', 'install', udid, host_path(arg)], timeout=300)
    elif op in ('launch', 'terminate', 'uninstall'):
        if not re.match(r'^[\w.-]+$', arg):
            raise ValueError('not a bundle id')
        out = run(['xcrun', 'simctl', op, udid, arg], timeout=60, check=op != 'terminate')
        return {'ok': True, 'out': out.strip()}
    elif op == 'apps':
        return {'ok': True, 'out': run(['xcrun', 'simctl', 'listapps', udid], timeout=30)[-20000:]}
    elif op == 'describe':
        a = axe()
        if not a:
            raise RuntimeError('AXe is not installed on the Mac: brew install cameroncooke/axe/axe')
        return {'ok': True, 'out': run([a, 'describe-ui', '--udid', udid], timeout=30)[-200000:]}
    elif op == 'logs':
        secs = max(5, min(600, num(arg or 60)))
        return {'ok': True, 'out': run(['xcrun', 'simctl', 'spawn', udid, 'log', 'show', '--last', '%ds' % secs, '--style', 'compact',
                                        '--predicate', 'messageType == error OR eventMessage CONTAINS[c] "ReactNativeJS"'], timeout=60, check=False)[-60000:]}
    else:
        raise ValueError('unknown op')
    return {'ok': True}


def ensure_sim():
    """the "claude-box" iPhone: created on the newest runtime with the newest iPhone type"""
    for d in devices():
        if d['name'] == SIM_NAME:
            return d['udid']
    rts = [r for r in json.loads(run(['xcrun', 'simctl', 'list', 'runtimes', '-j'])).get('runtimes', []) if r.get('platform') == 'iOS' and r.get('isAvailable')]
    if not rts:
        raise RuntimeError('no iOS runtime in Xcode: xcodebuild -downloadPlatform iOS (or Xcode > Settings > Components)')
    rt = sorted(rts, key=lambda r: [int(x) for x in re.findall(r'\d+', r.get('version', '0'))])[-1]
    types = [t for t in (rt.get('supportedDeviceTypes') or []) if t.get('productFamily') == 'iPhone' and 'Pro' in t.get('name', '') and 'Max' not in t.get('name', '')] \
        or [t for t in (rt.get('supportedDeviceTypes') or []) if t.get('productFamily') == 'iPhone']
    if not types:
        raise RuntimeError('no iPhone type for ' + rt.get('name', 'the runtime'))
    return run(['xcrun', 'simctl', 'create', SIM_NAME, types[-1]['identifier'], rt['identifier']]).strip()


class H(http.server.BaseHTTPRequestHandler):
    server_version = 'cb-ios-host'

    def log_message(self, *a):
        pass

    def _send(self, code, body, ctype='application/json'):
        if not isinstance(body, (bytes, bytearray)):
            body = json.dumps(body).encode()
        self.send_response(code)
        self.send_header('content-type', ctype)
        self.send_header('cache-control', 'no-store')
        self.send_header('content-length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _auth(self):
        ws = box_for(self.headers.get('x-cb-ios-token', ''))
        if ws is None:
            self._send(401, {'error': 'token required'})
            return False
        Ctx.workspace = os.path.realpath(ws) if ws else ''
        return True

    def do_GET(self):
        if not self._auth():
            return
        u = urllib.parse.urlparse(self.path)
        q = urllib.parse.parse_qs(u.query)
        try:
            if u.path == '/status':
                return self._send(200, status())
            if u.path == '/screen':
                udid = (q.get('udid') or [''])[0]
                if not UDID_RE.match(udid):
                    return self._send(400, {'error': 'bad udid'})
                return self._send(200, screenshot(udid), 'image/png')
            self._send(404, {'error': 'not found'})
        except Exception as e:
            self._send(502, {'error': str(e)})

    def do_POST(self):
        if not self._auth():
            return
        n = int(self.headers.get('content-length') or 0)
        if n > 65536:
            return self._send(413, {'error': 'too big'})
        try:
            o = json.loads(self.rfile.read(n) or b'{}')
            if self.path == '/input':
                return self._send(200, do_input(o))
            if self.path == '/exec':
                return self._send(200, do_exec(o))
            self._send(404, {'error': 'not found'})
        except (ValueError, RuntimeError, subprocess.TimeoutExpired) as e:
            self._send(400, {'error': str(e)})


def serve(a):
    srv = http.server.ThreadingHTTPServer(('127.0.0.1', a.port), H)
    print('ios-host: listening on 127.0.0.1:%d' % a.port, flush=True)
    srv.serve_forever()


def setup(_a):
    ok = True
    if not run(['xcode-select', '-p'], check=False).strip():
        print('ios: no Xcode: install it from the App Store, then: sudo xcode-select -s /Applications/Xcode.app'); ok = False
    st = status()
    if not st['runtimes']:
        print('ios: Xcode has no iOS Simulator runtime: xcodebuild -downloadPlatform iOS   (about 8 GB)'); ok = False
    if not st['axe']:
        print('ios: AXe (taps, typing, the UI tree) is missing: brew install cameroncooke/axe/axe'); ok = False
    if st['runtimes']:
        udid = ensure_sim()
        print('ios: simulator "%s": %s' % (SIM_NAME, udid))
    if ok:
        print('ios: ready')
    return 0 if ok else 1


def main():
    p = argparse.ArgumentParser(description='claude-box iOS helper (macOS)')
    sub = p.add_subparsers(dest='cmd', required=True)
    s = sub.add_parser('serve')
    s.add_argument('--port', type=int, default=int(os.environ.get('IOS_HOST_PORT', '7690')))
    r = sub.add_parser('register')
    r.add_argument('--box', required=True)
    r.add_argument('--token-file', required=True)
    r.add_argument('--workspace', required=True)
    sub.add_parser('setup')
    sub.add_parser('status')
    a = p.parse_args()
    if sys.platform != 'darwin':
        print('ios-host: the iOS Simulator runs only on macOS', file=sys.stderr)
        return 2
    if a.cmd == 'serve':
        return serve(a)
    if a.cmd == 'register':
        os.makedirs(REG_DIR, mode=0o700, exist_ok=True)
        with open(a.token_file) as f:
            tok = f.read().strip()
        dst = os.path.join(REG_DIR, re.sub(r'[^\w.-]', '_', a.box) + '.json')
        fd = os.open(dst + '.tmp', os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, 'w') as f:
            json.dump({'token': tok, 'workspace': os.path.realpath(a.workspace)}, f)
        os.replace(dst + '.tmp', dst)
        return 0
    if a.cmd == 'setup':
        return setup(a)
    print(json.dumps(status(), indent=2))
    return 0


if __name__ == '__main__':
    sys.exit(main() or 0)
