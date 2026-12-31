"""Single-file, stdlib-only 3DBox invitation client. Keep the instance private."""
import http.client
import json
import re
import sys
import time
import uuid
from urllib.parse import urlsplit


class InvitationError(Exception):
    def __init__(self, code):
        self.code = code if isinstance(code, str) and re.fullmatch('[a-z_]{1,48}', code) else 'request_failed'
        super().__init__(self.code)


class Invitation:
    """One persistent connection per run. Only send a command after its predecessor returns."""
    _root = '/control/runs/v1/invitations/'

    def __init__(self, origin, code, request_id=None):
        u = urlsplit(origin)
        local = u.hostname in ('localhost', '127.0.0.1', '::1')
        if (not u.hostname or u.username is not None or origin != f'{u.scheme}://{u.netloc}'
                or (u.scheme != 'https' and not (u.scheme == 'http' and local))):
            raise InvitationError('invalid_origin')
        kind = http.client.HTTPSConnection if u.scheme == 'https' else http.client.HTTPConnection
        self._http = kind(u.hostname, u.port, timeout=15)  # no redirects
        try:
            grant = self._post('claim', code, {'request_id': request_id or str(uuid.uuid4())})
            if grant['tools_url'] != origin + self._root + 'tools/' or not grant['access_token']:
                raise InvitationError('invalid_grant')
            self._token = grant['access_token']
            self.run = grant['run']
            self._run_id = self.run['run_id']
            self._epoch = self.run['control_epoch']
            self._revision = self.run['world_revision']
            self.instructions = grant['instructions']
            self.tools = [t['name'] for t in grant['tools']]
        except Exception:
            self.close()
            raise

    def close(self):
        self._http.close()
        self._token = None

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()

    def _post(self, route, token, body):
        payload = json.dumps(body, allow_nan=False).encode()
        retry_after = 0
        for attempt in range(4):
            if attempt:
                time.sleep(max(retry_after, 0.3 * 2 ** (attempt - 1)))
            retry_after = 0
            try:
                self._http.request('POST', self._root + route, payload, {
                    'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'})
                response = self._http.getresponse()
                seconds = response.getheader('Retry-After', '')
                if re.fullmatch('[0-9]{1,3}', seconds):
                    retry_after = min(5, int(seconds))
                raw = response.read()
            except (OSError, http.client.HTTPException):
                self._http.close()
                continue
            try:
                data = json.loads(raw)
            except (UnicodeError, ValueError):
                data = None
            if 200 <= response.status < 300:
                if isinstance(data, dict):
                    return data
                continue
            if response.status not in (408, 429, 500, 502, 503, 504) or attempt == 3:
                raise InvitationError(data.get('code') if isinstance(data, dict) else 'request_failed')
        raise InvitationError('outcome_unknown')

    def call(self, name, args=None):
        tool = name if name.startswith('box_') else 'box_' + name
        if tool not in self.tools:
            raise InvitationError('unknown_tool')
        body = dict(args or {})
        if body.setdefault('run_id', self._run_id) != self._run_id:
            raise InvitationError('wrong_run')
        if tool not in ('box_get_run', 'box_observe'):
            body.setdefault('control_epoch', self._epoch)
            if tool != 'box_submit_action':
                body.setdefault('expected_revision', self._revision)
            if tool in ('box_step', 'box_submit_action'):
                body['action'] = dict(body['action'])
                body['action'].setdefault('requestId', str(uuid.uuid4()))
            else:
                body.setdefault('request_id', str(uuid.uuid4()))
        result = self._post('tools/' + tool, self._token, body)
        if result.get('run_id') != self._run_id:
            raise InvitationError('wrong_run')
        self._epoch = max(self._epoch, result['control_epoch'])
        self._revision = max(self._revision, result['world_revision'])
        return result

    def recover(self):
        run = self.call('get_run')
        if run['status'] == 'running' and run['phase'] != 'paused' and run.get('recovery'):
            pending = run['recovery']
            self.call(pending['tool'], pending['input'])
            run = self.call('get_run')
        return run


def main():
    client = None
    try:
        for line in sys.stdin:
            try:
                packet = json.loads(line)
                if not client:
                    client = Invitation(**packet)
                    result = {'run': client.run, 'tools': client.tools, 'instructions': client.instructions}
                elif packet['tool'] == 'recover':
                    result = client.recover()
                else:
                    result = client.call(packet['tool'], packet.get('input'))
            except InvitationError as error:
                result = {'error': error.code}
            except (KeyError, TypeError, ValueError, AttributeError):
                result = {'error': 'invalid_input'}
            print(json.dumps(result, ensure_ascii=False), flush=True)
    finally:
        if client:
            client.close()


if __name__ == '__main__':
    main()
