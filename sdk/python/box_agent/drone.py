"""Scoped manual-clock drone training. No management credential is retained."""
import json
from uuid import uuid4, UUID
from urllib.request import Request, build_opener, HTTPRedirectHandler, ProxyHandler
from urllib.error import HTTPError, URLError
from .client import _parse_http_origin, SandboxError

class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

def _send(base, route, token, method='GET', payload=None, timeout=15):
    body = None if payload is None else json.dumps(payload, allow_nan=False).encode('utf-8')
    for attempt in range(2):
        request = Request(base + '/training/v1/' + route, data=body, method=method,
                          headers={'Content-Type': 'application/json'})
        if token:
            request.add_unredirected_header('Authorization', 'Bearer ' + token)
        try:
            with build_opener(ProxyHandler({}), _NoRedirect()).open(request, timeout=timeout) as response:
                return json.loads(response.read(8 * 1024 * 1024 + 1))
        except HTTPError as error:
            try:
                code = json.loads(error.read(8192)).get('error', 'drone_request_failed')
            except (ValueError, AttributeError):
                code = 'drone_request_failed'
            raise SandboxError(error.code, code) from None
        except (URLError, TimeoutError, ConnectionError):
            if attempt:
                raise SandboxError(0, 'connection_failed') from None

class DroneClient:
    def __init__(self, session_id, token, *, base_url='http://127.0.0.1:8789', episode=1, timeout=15):
        parsed = _parse_http_origin(base_url)
        self.session_id = str(UUID(session_id))
        if not isinstance(token, str) or len(token) != 43:
            raise ValueError('invalid training owner token')
        self._base = f'{parsed.scheme}://{parsed.netloc}'
        self._token, self.episode, self._sequence, self._timeout = token, episode, -1, timeout

    @classmethod
    def create(cls, *, base_url='http://127.0.0.1:8789', operator_token=None, **configuration):
        parsed = _parse_http_origin(base_url)
        base = f'{parsed.scheme}://{parsed.netloc}'
        configuration.setdefault('clock', 'manual')
        configuration.setdefault('creationKey', uuid4().hex)
        value = _send(base, 'sessions', operator_token, 'POST', configuration)
        return cls(value['sessionId'], value['token'], base_url=base, episode=value['state']['episode']), value

    def _request(self, suffix='', method='GET', payload=None):
        value = _send(self._base, 'sessions/' + self.session_id + suffix, self._token, method, payload, self._timeout)
        if 'state' in value:
            self.episode = value['state']['episode']
        return value

    def command(self, kind, **extra):
        return self._request('/commands', 'POST', dict(requestId=uuid4().hex, episode=self.episode, type=kind, **extra))

    def reset(self):
        value = self.command('reset')
        self._sequence = -1
        return value

    def start(self):
        return self.command('start')

    def action(self, **input):
        self._sequence += 1
        controls = dict(forward=0, right=0, up=0, yaw=0, slow=False)
        controls.update(input)
        return self.command('control', sequence=self._sequence, input=controls)

    def step(self, count=1):
        if type(count) is not int or not 1 <= count <= 1000:
            raise ValueError('step count must be 1–1000')
        return self._request('/steps', 'POST', dict(requestId=uuid4().hex, episode=self.episode, count=count))

    def observe(self):
        return self._request('/observations')

    def report(self):
        return self._request('/report')

    def close(self):
        return self._request('', 'DELETE')
