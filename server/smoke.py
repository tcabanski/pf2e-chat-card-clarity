#!/usr/bin/env python3
"""Black-box checks against a compiled service and synthetic loopback provider."""
import concurrent.futures
import hashlib
import http.server
import json
import os
from pathlib import Path
import secrets
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
import uuid


WAIT = 30
STATES = {'pending', 'running', 'paused', 'completed', 'failed', 'cancelled', 'uncertain'}
TERMINAL = STATES - {'pending', 'running', 'paused'}
TOKEN = '[DAMAGE_0_SPARK]'
SUMMARY = {'sections': [{'id': 0, 'bullets': ['Damage: {{0}}']}]}
MODEL_SUMMARY = {'sections': [{'id': 0, 'bullets': ['Damage: ' + TOKEN]}]}


class Failure(Exception):
    pass


def check(condition, message):
    if not condition:
        raise Failure(message)


def eventually(fn, message, timeout=WAIT):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        result = fn()
        if result:
            return result
        time.sleep(0.05)
    raise Failure(message)


def new_id():
    return str(uuid.uuid4())


def spell_hash(raw):
    data = json.dumps(['spell', raw], ensure_ascii=False, separators=(',', ':'))
    return 's4:' + hashlib.sha256(data.encode('utf-8')).hexdigest()


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())


class Fixture:
    def __init__(self, label):
        self.marker = 'synthetic-source-' + new_id()
        self.text = self.marker + ': Deal ' + TOKEN + '.'
        self.item = {
            'hash': spell_hash('<p>' + self.marker + ': Deal @Damage[1d4[spark]].</p>'),
            'name': 'Synthetic ' + label,
            'sections': [{'id': 0, 'kind': 'common', 'title': '', 'text': self.text}],
            'context': [{'id': TOKEN, 'type': 'Damage', 'value': '1d4[spark]', 'label': 'Spark'}],
        }
        self.gate = threading.Event()
        self.gate.set()
        self.bad = False
        self.original = False
        self.calls = 0

    @property
    def hash(self):
        return self.item['hash']


class Mock(http.server.ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, request, client_address):
        # Never dump request contents or headers on handler errors.
        pass

    def __init__(self, suite):
        self.suite = suite
        self.calls = []
        super().__init__(('127.0.0.1', 0), Handler)
        self.origin = 'http://127.0.0.1:' + str(self.server_port)
        self.thread = threading.Thread(target=self.serve_forever, daemon=True)
        self.thread.start()

    def close(self):
        self.shutdown()
        self.server_close()
        self.thread.join()


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, status, value, headers=()):
        data = json.dumps(value).encode()
        try:
            self.send_response(status)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(data)))
            for key, val in headers:
                self.send_header(key, val)
            self.end_headers()
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_POST(self):
        suite = self.server.suite
        data = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        text = json.dumps([m.get('content') for m in data.get('messages', []) if m.get('role') == 'user'])
        with suite.lock:
            fixture = next((f for f in suite.fixtures if f.marker in text), None)
            self.server.calls.append((self.path, self.headers.get('Authorization')))
            if fixture:
                fixture.calls += 1
        if self.path == '/redirect':
            self.reply(307, {}, [('Location', suite.other.origin + '/v1/chat/completions')])
            return
        if self.path == '/error':
            self.reply(401, {'error': {'message': suite.error_marker + ' ' + suite.key}})
            return
        if fixture:
            if not fixture.gate.wait(WAIT * 3):
                self.reply(503, {})
                return
            if TOKEN not in text or '{{0}}' in text or fixture.bad:
                value = {'sections': [{'id': 0, 'bullets': ['Invalid ' + fixture.marker + ' [WRONG_0_TOKEN]']}]}
            else:
                value = {'original': True} if fixture.original else MODEL_SUMMARY
        else:
            # The admin test uses service-chosen synthetic data.
            value = {'original': True}
        self.reply(200, {'id': 'mock', 'object': 'chat.completion', 'model': 'synthetic',
                         'choices': [{'index': 0, 'finish_reason': 'stop',
                                      'message': {'role': 'assistant', 'content': json.dumps(value)}}],
                         'usage': {'prompt_tokens': 11, 'completion_tokens': 7, 'total_tokens': 18}})


class Suite:
    def __init__(self, binary, directory):
        self.binary, self.directory = binary, Path(directory)
        self.admin, self.use, self.key = (secrets.token_hex(32) for _ in range(3))
        self.error_marker = 'synthetic-provider-error-' + new_id()
        self.allowed = self.denied = None
        self.lock = threading.Lock()
        self.fixtures, self.mocks, self.logs = [], [], []
        self.process = None
        self.log = None

    def fixture(self, label):
        f = Fixture(label)
        with self.lock:
            self.fixtures.append(f)
        return f

    def mock(self):
        server = Mock(self)
        self.mocks.append(server)
        return server

    def start(self):
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            port = sock.getsockname()[1]
        self.url = 'http://127.0.0.1:' + str(port)
        env = {'CLARITY_ADMIN_TOKEN': self.admin, 'CLARITY_TOKEN': self.use,
               'CLARITY_ORIGINS': self.allowed, 'CLARITY_DATA': str(self.directory / 'data'),
               'CLARITY_LISTEN': '127.0.0.1:' + str(port),
               'CLARITY_PROVIDER_ORIGINS': self.provider.origin + ',' + self.other.origin,
               'HOME': str(self.directory), 'TMPDIR': str(self.directory),
               'PATH': os.defpath}
        path = self.directory / ('service-' + str(len(self.logs)) + '.log')
        self.logs.append(path)
        self.log = path.open('wb')
        self.process = subprocess.Popen([self.binary], env=env, cwd=self.directory,
                                        stdin=subprocess.DEVNULL, stdout=self.log, stderr=self.log)

        def ready():
            check(self.process.poll() is None, 'service exited during startup')
            try:
                self.request('/health', auth=None)
                return True
            except (urllib.error.URLError, TimeoutError):
                return False
        eventually(ready, 'service did not start')

    def stop(self, crash=False):
        if self.process is not None:
            try:
                if self.process.poll() is None:
                    (self.process.kill if crash else self.process.terminate)()
                try:
                    self.process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    self.process.kill()
                    self.process.wait()
            finally:
                self.process = None
        if self.log is not None:
            self.log.close()
            self.log = None

    def private(self, data):
        with self.lock:
            markers = [f.marker for f in self.fixtures]
        for marker in [self.admin, self.use, self.key, self.error_marker, *markers]:
            check(marker.encode() not in data, 'private input leaked in response or log')

    def request(self, path, method='GET', body=None, auth='use', status='ok', headers=None):
        hdr = {'Accept': 'application/json', **(headers or {})}
        token = {'use': self.use, 'admin': self.admin, 'invalid': 'invalid', None: None}[auth]
        if token:
            hdr['Authorization'] = 'Bearer ' + token
        data = None if body is None else json.dumps(body).encode()
        if data is not None:
            hdr['Content-Type'] = 'application/json'
        request = urllib.request.Request(self.url + path, data, hdr, method=method)
        try:
            response = OPENER.open(request, timeout=5)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            code, raw = response.status, response.read()
            self.private(raw)
            self.private(str(response.headers).encode())
            if status == 'error':
                check(400 <= code < 600, 'expected rejection')
            elif status == 'ok':
                check(200 <= code < 300, 'unexpected HTTP status for ' + method)
            elif status is not None:
                check(code == status, 'unexpected HTTP status for ' + method)
            if code < 400 and (method == 'OPTIONS' or path == '/health'):
                value = None
            else:
                value = json.loads(raw) if raw else None
            if code >= 400:
                check(isinstance(value, dict) and isinstance(value.get('error'), str) and value['error'],
                      'error is not safe JSON')
            return value, response.headers, code

    def api(self, path, **kwargs):
        return self.request('/v1' + path, **kwargs)[0]

    def put(self, settings, **kwargs):
        return self.api('/settings', method='PUT', body=settings, auth='admin', **kwargs)

    def job(self, value, ident=None):
        check(isinstance(value, dict), 'job is not an object')
        for key in ('id', 'kind', 'state', 'reason'):
            check(isinstance(value.get(key), str), 'missing job string')
        check(ident is None or value['id'] == ident, 'job identity changed')
        check(value['kind'] in ('live', 'manual', 'bulk') and value['state'] in STATES, 'invalid job enum')
        for key in ('force', 'usageKnown'):
            check(type(value.get(key)) is bool, 'missing job boolean')
        for key in ('total', 'pending', 'skipped', 'failed', 'completed', 'uncertain',
                    'inputTokens', 'outputTokens', 'cost', 'elapsedMs'):
            check(type(value.get(key)) in (int, float) and value[key] >= 0, 'invalid job counter')
        check(isinstance(value.get('failures'), list), 'missing job failures')
        for failure in value['failures']:
            check(isinstance(failure.get('name'), str) and isinstance(failure.get('reason'), str),
                  'invalid job failure')
        return value

    def payload(self, *fixtures, kind='bulk', force=False):
        return {'id': new_id(), 'kind': kind, 'force': force, 'items': [f.item for f in fixtures]}

    def submit(self, payload):
        job = self.job(self.api('/jobs', method='POST', body=payload), payload['id'])
        check(job['kind'] == payload['kind'] and job['force'] == payload['force']
              and job['total'] == len(payload['items']), 'submission metadata changed')
        return job

    def get_job(self, ident):
        return self.job(self.api('/jobs/' + ident), ident)

    def action(self, ident, verb):
        return self.job(self.api('/jobs/' + ident + '/' + verb, method='POST', body={}), ident)

    def wait_job(self, ident, predicate):
        def probe():
            job = self.get_job(ident)
            return job if predicate(job) else None
        return eventually(probe, 'job did not reach expected condition')

    def terminal(self, ident):
        return self.wait_job(ident, lambda job: job['state'] in TERMINAL)

    def cached(self, fixture, summary=SUMMARY):
        check(self.api('/cache/' + fixture.hash) == {'hash': fixture.hash, 'summary': summary},
              'cache round trip changed summary')

    def missing(self, fixture):
        self.api('/cache/' + fixture.hash, status=404)

    def counts(self, *fixtures):
        with self.lock:
            return tuple(f.calls for f in fixtures)

    def calls(self, mock):
        with self.lock:
            return list(mock.calls)

    def quiet(self, predicate, message, seconds=1):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            check(predicate(), message)
            time.sleep(0.05)

    def settings(self):
        self.api('/settings', auth=None, status='error')
        self.api('/settings', auth='invalid', status='error')
        initial = self.api('/settings', auth='admin')
        defaults = {'admin': True, 'hasKey': False, 'summaryPrompt': '', 'requestTimeout': 60,
                    'concurrency': 2, 'retryOnce': True, 'rpm': 0, 'maxTokens': 0, 'maxCost': 0,
                    'inputPrice': 0, 'outputPrice': 0, 'maxMinutes': 0}
        check(all(initial.get(k) == v for k, v in defaults.items()), 'settings defaults differ')
        for field in ('providerUrl', 'model', 'reasoningEffort'):
            check(isinstance(initial.get(field), str), 'missing setting')
        fields = (defaults.keys() | {'providerUrl', 'model', 'reasoningEffort'}) - {'admin', 'hasKey'}
        self.config = {k: initial[k] for k in fields}
        self.config.update(providerUrl=self.provider.origin + '/v1/chat/completions', model='synthetic',
                           concurrency=1, retryOnce=False)
        self.api('/settings', method='PUT', body={**self.config, 'key': self.key}, status='error')
        self.api('/test', method='POST', body={}, status='error')
        self.api('/import', method='POST', body={'version': 4, 'entries': []}, status='error')
        saved = self.put({**self.config, 'key': self.key})
        check(saved == {**self.config, 'admin': True, 'hasKey': True}, 'admin settings did not round trip')
        check(self.api('/settings') == {**saved, 'admin': False}, 'use settings did not round trip')
        check(self.put(self.config)['hasKey'] is True, 'same URL lost omitted key')
        check(self.api('/test', method='POST', body={}, auth='admin') == {'ok': True}, 'saved provider test failed')
        check(self.calls(self.provider)[-1] == ('/v1/chat/completions', 'Bearer ' + self.key),
              'provider did not receive saved key')
        check(self.put({**self.config, 'clearKey': True})['hasKey'] is False, 'clearKey did not clear')
        self.put({**self.config, 'key': self.key})
        moved = {**self.config, 'providerUrl': self.other.origin + '/v1/chat/completions'}
        check(self.put(moved)['hasKey'] is False, 'key carried to changed origin')
        before = len(self.calls(self.other))
        _, _, status = self.request('/v1/test', method='POST', body={}, auth='admin', status=None)
        check(200 <= status < 300 or 400 <= status < 600, 'unexpected provider test status')
        check(all(auth is None for _, auth in self.calls(self.other)[before:]), 'credential sent to new origin')
        self.put({**self.config, 'key': self.key})
        # Exact URL changes, even on the same origin, never inherit a key.
        changed = {**self.config, 'providerUrl': self.provider.origin + '/error'}
        check(self.put(changed)['hasKey'] is False, 'key carried to changed URL')
        self.put({**changed, 'key': self.key})
        self.api('/test', method='POST', body={}, auth='admin', status='error')
        self.put({**self.config, 'providerUrl': self.provider.origin + '/redirect', 'key': self.key})
        baseline = len(self.calls(self.other))
        self.api('/test', method='POST', body={}, auth='admin', status='error')
        check(len(self.calls(self.other)) == baseline, 'provider redirect followed')
        # An untrusted local destination must not be contacted, whether rejected at save or test.
        baseline = len(self.calls(self.untrusted))
        _, _, status = self.request('/v1/settings', method='PUT', auth='admin', status=None,
                                    body={**self.config, 'providerUrl': self.untrusted.origin + '/v1/chat/completions', 'key': self.key})
        if status < 400:
            self.api('/test', method='POST', body={}, auth='admin', status='error')
        check(len(self.calls(self.untrusted)) == baseline, 'unapproved provider contacted')
        self.put({**self.config, 'key': self.key})

    def cors(self):
        for origin in (self.allowed, self.denied):
            headers = {'Origin': origin, 'Access-Control-Request-Method': 'PUT',
                       'Access-Control-Request-Headers': 'authorization, content-type'}
            _, reply, status = self.request('/v1/settings', method='OPTIONS', auth=None, headers=headers, status=None)
            if origin == self.allowed:
                check(200 <= status < 300 and reply.get('Access-Control-Allow-Origin') == origin,
                      'approved CORS preflight denied')
                check('PUT' in reply.get('Access-Control-Allow-Methods', '').upper(), 'CORS PUT not allowed')
                allowed = reply.get('Access-Control-Allow-Headers', '').lower()
                check('authorization' in allowed and ('content-type' in allowed or '*' in allowed),
                      'CORS request headers not allowed')
            else:
                check(reply.get('Access-Control-Allow-Origin') not in (origin, '*'), 'unapproved CORS origin allowed')
            _, reply, status = self.request('/v1/settings', headers={'Origin': origin}, status=None)
            if origin == self.allowed:
                check(status == 200 and reply.get('Access-Control-Allow-Origin') == origin, 'approved CORS GET denied')
            else:
                check(reply.get('Access-Control-Allow-Origin') not in (origin, '*'), 'unapproved CORS GET allowed')

    def cache_and_duplicates(self):
        f, imported = self.fixture('round trip'), self.fixture('import only')
        self.put({**self.config, 'clearKey': True})
        self.missing(f)
        self.missing(imported)
        baseline = len(self.calls(self.provider))
        self.api('/changes', auth=None, status=401)
        status = self.api('/status')
        check(status['ready'] and not status['admin'], 'use-only readiness was not reported')
        snapshot = self.api('/changes')
        check(snapshot['reset'] and not snapshot['more'] and snapshot['total'] == status['total'],
              'initial bounded snapshot did not agree with status')
        check(self.api('/lookup', method='POST', body={'hashes': [f.hash, imported.hash]}) == {'hits': []},
              'lookup reported a missing hit')
        entry = {'hash': imported.hash, 'summary': {'original': True}}
        def load(entries):
            return self.api('/import', method='POST', auth='admin', body={'version': 4, 'entries': entries})
        check(load([entry]) == {'added': 1}, 'import did not add missing entry')
        check(load([{'hash': imported.hash, 'summary': SUMMARY}]) == {'added': 0}, 'import overwrote existing entry')
        self.cached(imported, {'original': True})
        delta = self.api('/changes?cursor=' + snapshot['cursor'])
        check(not delta['reset'] and not delta['more'] and delta['entries'] == [entry]
              and delta['total'] == snapshot['total'] + 1, 'incremental import delta was incorrect')
        check(self.api('/lookup', method='POST', body={'hashes': [f.hash, imported.hash]}) == {'hits': [imported.hash]},
              'lookup did not confirm imported cache')
        check(len(self.calls(self.provider)) == baseline, 'cache-only request called provider')
        self.put({**self.config, 'key': self.key})
        hit = self.submit(self.payload(imported, kind='live'))['id']
        check(self.terminal(hit)['skipped'] == 1, 'cached non-force item was not skipped')
        check(self.counts(imported) == (0,), 'cached non-force item called provider')

        f.gate.clear()
        payload = self.payload(f, kind='live')
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            results = [pool.submit(self.submit, payload) for _ in range(2)]
            for result in results:
                result.result()
        eventually(lambda: self.counts(f) == (1,), 'provider request did not start exactly once')
        duplicate = self.payload(f, kind='manual')
        self.submit(duplicate)
        f.gate.set()
        original = self.terminal(payload['id'])
        check(original['state'] == 'completed' and original['completed'] == 1, 'round trip job not completed')
        check(original['usageKnown'] and original['inputTokens'] == 11 and original['outputTokens'] == 7,
              'reported provider usage lost')
        other = self.terminal(duplicate['id'])
        check(other['state'] == 'completed' and other['completed'] + other['skipped'] == 1,
              'duplicate cache job did not resolve')
        self.submit(payload)  # replay after completion, not a new paid request
        self.quiet(lambda: self.counts(f) == (1,), 'duplicate submission caused another provider call')
        self.cached(f)
        exported = self.api('/export')
        check(exported.get('version') == 4 and entry in exported.get('entries', [])
              and {'hash': f.hash, 'summary': SUMMARY} in exported['entries'], 'cache export lost entries')
        listed = [self.job(job)['id'] for job in self.api('/jobs')['jobs']]
        check(listed.count(payload['id']) == 1 and duplicate['id'] in listed, 'job list contains duplicate or missing record')
        forced = self.submit(self.payload(f, kind='manual', force=True))['id']
        check(self.terminal(forced)['completed'] == 1 and self.counts(f) == (2,), 'forced job did not regenerate')
        self.cached(f)
        original = self.fixture('model original')
        original.original = True
        ident = self.submit(self.payload(original))['id']
        check(self.terminal(ident)['completed'] == 1, 'model-original item not counted as completed')
        self.cached(original, {'original': True})
        return f, imported, payload['id']

    def controls(self):
        # Either item may be selected first; hold both until a request starts.
        for verb in ('pause', 'cancel'):
            a, b = self.fixture(verb + ' A'), self.fixture(verb + ' B')
            a.gate.clear()
            b.gate.clear()
            ident = self.submit(self.payload(a, b))['id']
            eventually(lambda: sum(self.counts(a, b)) == 1, 'first controlled request did not start')
            first, second = (a, b) if self.counts(a) == (1,) else (b, a)
            active = self.get_job(ident)
            check(active['pending'] >= 1, 'in-flight request not counted as pending')
            self.action(ident, verb)
            first.gate.set()
            self.wait_job(ident, lambda j: j['state'] == ('paused' if verb == 'pause' else 'cancelled'))
            self.quiet(lambda: self.counts(second) == (0,), 'paused or cancelled job started queued request')
            second.gate.set()
            if verb == 'pause':
                self.action(ident, 'resume')
                job = self.terminal(ident)
                check(job['state'] == 'completed' and job['completed'] + job['skipped'] == 2, 'resumed job did not finish')
                self.cached(a)
                self.cached(b)
            else:
                self.missing(second)

        bad, good = self.fixture('isolated failure'), self.fixture('isolated success')
        bad.bad = True
        ident = self.submit(self.payload(bad, good))['id']
        job = self.terminal(ident)
        check(job['failed'] == 1 and job['completed'] == 1 and job['failures'], 'item failure was not isolated')
        self.missing(bad)
        self.cached(good)
        before = self.counts(bad, good)
        bad.bad = False
        self.quiet(lambda: self.counts(bad, good) == before, 'failed item retried without explicit action')
        self.action(ident, 'retry')
        self.wait_job(ident, lambda j: j['state'] == 'completed' and j['failed'] == 0)
        self.cached(bad)
        check(self.counts(bad, good) == (before[0] + 1, before[1]), 'retry did not isolate failed item')

    def restart(self, saved):
        f, imported, old_id = saved
        orphan = self.fixture('orphan')
        orphan.gate.clear()
        ident = self.submit(self.payload(orphan, kind='manual'))['id']
        eventually(lambda: self.counts(orphan) == (1,), 'orphan request never reached provider')
        check(self.get_job(ident)['pending'] == 1, 'active paid request not pending')
        self.stop(crash=True)
        self.start()
        check(self.api('/settings', auth='admin') == {**self.config, 'admin': True, 'hasKey': True},
              'settings lost after restart')
        self.cached(f)
        self.cached(imported, {'original': True})
        check(self.get_job(old_id)['state'] == 'completed', 'completed job lost after restart')
        self.wait_job(ident, lambda j: j['state'] == 'uncertain' and j['uncertain'] == 1)
        self.missing(orphan)
        orphan.gate.set()
        self.quiet(lambda: self.counts(orphan) == (1,), 'orphan paid request replayed automatically')
        self.missing(orphan)
        self.action(ident, 'retry')
        self.wait_job(ident, lambda j: j['state'] == 'completed' and j['uncertain'] == 0)
        self.cached(orphan)
        check(self.counts(orphan) == (2,), 'explicit orphan retry did not make one new request')
        check(self.calls(self.provider)[-1][1] == 'Bearer ' + self.key, 'provider key lost after restart')

    def run(self):
        self.provider, self.other, self.untrusted = self.mock(), self.mock(), self.mock()
        self.allowed, self.denied = self.other.origin, self.untrusted.origin
        self.start()
        for label, test in [('settings and authentication', self.settings), ('CORS', self.cors)]:
            print('Checking ' + label, flush=True)
            test()
        print('Checking cache and shared duplicates', flush=True)
        saved = self.cache_and_duplicates()
        print('Checking job controls and isolation', flush=True)
        self.controls()
        print('Checking restart and orphan confirmation', flush=True)
        self.restart(saved)

    def close(self):
        try:
            self.stop()
        finally:
            for fixture in self.fixtures:
                fixture.gate.set()
            for server in self.mocks:
                server.close()
            for path in self.logs:
                self.private(path.read_bytes())


def interrupted(signum, frame):
    raise KeyboardInterrupt


def main():
    signal.signal(signal.SIGTERM, interrupted)
    if len(sys.argv) != 2:
        print('Usage: python3 server/smoke.py /path/to/compiled-service', file=sys.stderr)
        return 2
    binary = Path(sys.argv[1]).resolve()
    if not binary.is_file() or not os.access(binary, os.X_OK):
        print('Expected an executable service file.', file=sys.stderr)
        return 2
    try:
        with tempfile.TemporaryDirectory(prefix='clarity-smoke-') as directory:
            suite = Suite(str(binary), directory)
            try:
                suite.run()
            finally:
                suite.close()
    except Failure as error:
        print('FAIL: ' + str(error), file=sys.stderr)
        return 1
    except (Exception, KeyboardInterrupt) as error:
        # Exception text/tracebacks may include response or request material.
        print('FAIL: ' + type(error).__name__, file=sys.stderr)
        return 1
    print('PASS: CONTRACT smoke checks')
    return 0


if __name__ == '__main__':
    sys.exit(main())
