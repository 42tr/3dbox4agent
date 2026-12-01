"""Observe and send messages without access to the global world API."""
import json
from uuid import UUID
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlsplit
from urllib.request import Request, urlopen


CONTROL_HTTP_ORIGIN = 'http://127.0.0.1:8789'


def _parse_http_origin(base_url):
    if not isinstance(base_url, str) or any(c.isspace() or ord(c) < 32 for c in base_url) or '\\' in base_url:
        raise ValueError('base_url must be an HTTP or HTTPS origin')
    parsed = urlsplit(base_url)
    if (parsed.scheme not in ('http', 'https') or not parsed.hostname
            or parsed.username is not None or parsed.password is not None
            or parsed.path not in ('', '/') or parsed.query or parsed.fragment
            or parsed.port == 0):
        raise ValueError('base_url must be an HTTP or HTTPS origin')
    return parsed


class SandboxError(Exception):
    def __init__(self, status, code):
        self.status = status
        self.code = code
        super().__init__(f"sandbox request failed ({status}): {code}")


class AgentClient:
    def __init__(self, session_id, agent_id, token, base_url=CONTROL_HTTP_ORIGIN, timeout=5, *, run_id=None):
        parsed = _parse_http_origin(base_url)
        if not all(isinstance(x, str) and x for x in (session_id, agent_id, token)):
            raise ValueError('session_id, agent_id and token are required')
        self._base = f'{parsed.scheme}://{parsed.netloc}'
        if run_id is not None:
            self._base += f'/runners/v1/runs/{UUID(run_id)}/world'
        self._session = quote(session_id, safe='')
        self._agent = quote(agent_id, safe='')
        self._token = token
        self._timeout = timeout
        self._geometry_revision = None

    def accept_observation(self, observation):
        revision = observation.get('geometryRevision')
        if type(revision) is int and revision >= 0:
            self._geometry_revision = revision

    def _request(self, path, payload=None):
        data = None if payload is None else json.dumps(payload, ensure_ascii=False).encode('utf-8')
        request = Request(self._base + path, data=data, headers={'Content-Type': 'application/json'})
        request.add_unredirected_header('Authorization', 'Bearer ' + self._token)
        if payload is not None and self._geometry_revision is not None:
            request.add_unredirected_header('X-3dbox-geometry-revision', str(self._geometry_revision))
        try:
            with urlopen(request, timeout=self._timeout) as response:
                result = json.load(response)
                if payload is None and ('/observations/' in path or '/coordinator/observation' in path):
                    self.accept_observation(result)
                return result
        except HTTPError as error:
            try:
                code = json.load(error).get('error', 'http_error')
            except (ValueError, AttributeError):
                code = 'http_error'
            raise SandboxError(error.code, code) from None
        except URLError as error:
            raise SandboxError(0, 'connection_error') from error
        except (TimeoutError, ConnectionError) as error:
            raise SandboxError(0, 'connection_error') from error

    def observe(self, *, include_device=False):
        query = '?include=device' if include_device else ''
        return self._request(f'/sessions/{self._session}/observations/{self._agent}{query}')

    def device_snapshot(self):
        """Return the device profile, pose, status, observations and executable actions."""
        return self.observe(include_device=True)['device']

    def action_status(self, request_id):
        """Return the requested own action, or None if the world has no such record."""
        return next((action for action in self.observe()['actions'] if action['requestId'] == request_id), None)

    def lidar(self, count=36, max_range=None):
        """Return an instantaneous scoped 360-degree horizontal range scan."""
        payload = {'count': count}
        if max_range is not None:
            payload['range'] = max_range
        return self._request(f'/sessions/{self._session}/agents/{self._agent}/lidar', payload)

    def read_memory(self):
        """Read this agent's private, session-scoped JSON memory and its revision."""
        return self._request(f'/sessions/{self._session}/agents/{self._agent}/memory')

    def write_memory(self, value, expected_revision):
        """Replace private memory if its revision matches; conflicts raise SandboxError."""
        return self._request(f'/sessions/{self._session}/agents/{self._agent}/memory', {
            'value': value, 'expectedRevision': expected_revision,
        })

    def send_message(self, recipient_id, text, via=None, request_id=None):
        """Send directly or via relays; supply request_id for safe submission retries."""
        payload = {'to': recipient_id, 'text': text}
        if via is not None:
            payload['via'] = via
        if request_id is not None:
            payload['requestId'] = request_id
        return self._request(f'/sessions/{self._session}/agents/{self._agent}/messages', payload)

    def cancel_action(self, request_id):
        """Cancel this agent's pending or active action; retrying a cancellation is safe."""
        return self._request(f'/sessions/{self._session}/agents/{self._agent}/actions/cancel', {
            'requestId': request_id,
        })

    def move_to(self, request_id, x, y, target_tick, expires_tick):
        """Submit an intention; inspect observe()['actions'] for its lifecycle."""
        return self._request(f'/sessions/{self._session}/agents/{self._agent}/actions', {
            'requestId': request_id, 'type': 'move', 'target': {'x': x, 'y': y},
            'targetTick': target_tick, 'expiresTick': expires_tick,
        })

    def move_direction(self, request_id, bearing_deg, distance_m, target_tick, expires_tick):
        """Move along a world bearing in the plane. North is 0 degrees, east is 90."""
        return self._request(f'/sessions/{self._session}/agents/{self._agent}/actions', {
            'requestId': request_id, 'type': 'move',
            'direction': {'bearingDeg': bearing_deg, 'distanceM': distance_m},
            'targetTick': target_tick, 'expiresTick': expires_tick,
        })

    def change_altitude(self, request_id, delta_m, target_tick, expires_tick):
        """Move vertically by delta_m. Positive values climb and negative values descend."""
        return self._request(f'/sessions/{self._session}/agents/{self._agent}/actions', {
            'requestId': request_id, 'type': 'move', 'vertical': {'deltaM': delta_m},
            'targetTick': target_tick, 'expiresTick': expires_tick,
        })

    def move_to_3d(self, request_id, x, y, z, target_tick, expires_tick):
        """Fly to a world position whose z is measured from the scene datum."""
        return self._request(f'/sessions/{self._session}/agents/{self._agent}/actions', {
            'requestId': request_id, 'type': 'move', 'target': {'x': x, 'y': y, 'z': z},
            'targetTick': target_tick, 'expiresTick': expires_tick,
        })

    def takeoff(self, request_id, target_tick, expires_tick, *, height_m=8):
        """Rise vertically to a height above the local ground."""
        return self._flight_control(request_id, {'mode': 'takeoff', 'heightM': height_m}, target_tick, expires_tick)

    def land(self, request_id, x, y, target_tick, expires_tick):
        """Fly to the landing coordinates and descend to the surface."""
        return self._flight_control(request_id, {'mode': 'land', 'x': x, 'y': y}, target_tick, expires_tick)

    def hover(self, request_id, duration_ticks, target_tick, expires_tick):
        """Hold the current pose for a number of simulation ticks."""
        return self._flight_control(request_id, {'mode': 'hover', 'durationTicks': duration_ticks}, target_tick, expires_tick)

    def _flight_control(self, request_id, control, target_tick, expires_tick):
        return self._request(f'/sessions/{self._session}/agents/{self._agent}/actions', {
            'requestId': request_id, 'type': 'move', 'flightControl': control,
            'targetTick': target_tick, 'expiresTick': expires_tick,
        })

    def rescue(self, request_id, target_agent_id, observed_tick, target_tick, expires_tick, fault_generation):
        """Reset one observed mechanical fault after reaching the target on site."""
        return self._request(f'/sessions/{self._session}/agents/{self._agent}/actions', {
            'requestId': request_id, 'type': 'rescue', 'targetAgentId': target_agent_id,
            'observedTick': observed_tick, 'faultGeneration': fault_generation, 'targetTick': target_tick, 'expiresTick': expires_tick,
        })

    def execute_task(self, request_id, task_id, target_tick, expires_tick):
        """Start a task assigned to this agent when agent execution mode is enabled."""
        return self._request(f'/sessions/{self._session}/agents/{self._agent}/actions', {
            'requestId': request_id, 'type': 'execute_task', 'taskId': task_id,
            'targetTick': target_tick, 'expiresTick': expires_tick,
        })

    def equipment_commands(self):
        """Read active maintenance assignments, handover and waypoint details, executable offers and own receipts."""
        return self._request(f'/sessions/{self._session}/agents/{self._agent}/equipment-commands')

    def execute_equipment(self, request_id, object_id, stage, assignment_id, target_tick, expires_tick, *, work_operation=None):
        """Queue an offered maintenance stage or its current primitive work operation."""
        params = {'stage': stage}
        if work_operation is not None:
            params['workOperation'] = work_operation
        return self._request(f'/sessions/{self._session}/agents/{self._agent}/equipment-commands', {
            'objectId': object_id, 'operation': 'execute', 'params': params,
            'requestId': request_id, 'assignmentId': assignment_id,
            'targetTick': target_tick, 'expiresTick': expires_tick,
        })

    def work_task(self, request_id, task_id, target_tick, expires_tick, *, operation=None):
        """Perform an assigned task phase or select an explicit work operation."""
        payload = {
            'requestId': request_id, 'type': 'work_task', 'taskId': task_id,
            'targetTick': target_tick, 'expiresTick': expires_tick,
        }
        if operation is not None:
            payload['operation'] = operation
        return self._request(f'/sessions/{self._session}/agents/{self._agent}/actions', payload)

    def report_scan(self, request_id, scan_request_id):
        """Send a completed own scan through the simulated coordinator link."""
        return self._request(f'/sessions/{self._session}/agents/{self._agent}/evidence', {
            'requestId': request_id, 'scanRequestId': scan_request_id,
        })

    def report_sample(self, request_id, task_id):
        """Report an own completed sampling task through the simulated coordinator link."""
        return self._request(f'/sessions/{self._session}/agents/{self._agent}/sample-reports', {
            'requestId': request_id, 'taskId': task_id,
        })

    def charge(self, request_id, target_tick, expires_tick):
        """Travel to the shared charging point and recharge to 80 percent."""
        return self._request(f'/sessions/{self._session}/agents/{self._agent}/actions', {
            'requestId': request_id, 'type': 'charge',
            'targetTick': target_tick, 'expiresTick': expires_tick,
        })

    def scan(self, request_id, target_tick, expires_tick):
        """Scan from the current position; inspect observe()['actions'] for the result."""
        return self._request(f'/sessions/{self._session}/agents/{self._agent}/actions', {
            'requestId': request_id, 'type': 'scan',
            'targetTick': target_tick, 'expiresTick': expires_tick,
        })

    def scan_terrain(self, request_id, bearing_deg, radius_m, target_tick, expires_tick):
        """Scan a sector from a stationary ground rover. North is 0 degrees."""
        return self._request(f'/sessions/{self._session}/agents/{self._agent}/actions', {
            'requestId': request_id, 'type': 'scan',
            'survey': {'mode': 'terrain_scan', 'bearingDeg': bearing_deg, 'radiusM': radius_m},
            'targetTick': target_tick, 'expiresTick': expires_tick,
        })

    def mark_access_point(self, request_id, scan_request_id, point_index, target_tick, expires_tick):
        """Mark a traversable point by its zero-based index in an own terrain scan."""
        return self._request(f'/sessions/{self._session}/agents/{self._agent}/actions', {
            'requestId': request_id, 'type': 'scan',
            'survey': {'mode': 'mark_access_point', 'scanRequestId': scan_request_id, 'pointIndex': point_index},
            'targetTick': target_tick, 'expiresTick': expires_tick,
        })


class CoordinatorClient:
    """Scoped dispatch observations and decisions, without global snapshots."""
    def __init__(self, session_id, token, base_url=CONTROL_HTTP_ORIGIN, timeout=5, *, run_id=None):
        self._client = AgentClient(session_id, '_coordinator', token, base_url, timeout, run_id=run_id)

    def accept_observation(self, observation):
        self._client.accept_observation(observation)

    def observe(self, *, include_device=False):
        query = '?include=device' if include_device else ''
        return self._client._request(f'/sessions/{self._client._session}/coordinator/observation{query}')

    def assign(self, request_id, task_id, agent_id, observed_tick):
        return self._client._request(f'/sessions/{self._client._session}/coordinator/decisions', {
            'requestId': request_id, 'taskId': task_id, 'agentId': agent_id, 'observedTick': observed_tick,
        })

    def revoke(self, request_id, task_id, agent_id, assignment_id, observed_tick, require_blocked_since=None):
        """Revoke an assignment, optionally only if its reported route wait persists."""
        body = {'requestId': request_id, 'taskId': task_id, 'agentId': agent_id,
                'assignmentId': assignment_id, 'observedTick': observed_tick}
        if require_blocked_since is not None:
            body['requireBlockedSince'] = require_blocked_since
        return self._client._request(f'/sessions/{self._client._session}/coordinator/revocations', body)

    def propose_survey(self, request_id, task_id, name, role, target, duration, observed_tick, depends_on=None, priority=None, deadline=None, evidence_id=None, sensor_evidence_id=None, sample_report_id=None):
        """Propose a bounded survey task; the world validates the task and dependencies."""
        task = {'id': task_id, 'name': name, 'role': role, 'target': target,
                'duration': duration, 'dependsOn': [] if depends_on is None else depends_on}
        if priority is not None:
            task['priority'] = priority
        if deadline is not None:
            task['deadline'] = deadline
        payload = {'requestId': request_id, 'task': task, 'observedTick': observed_tick}
        if evidence_id is not None:
            payload['evidenceId'] = evidence_id
        if sensor_evidence_id is not None:
            payload['sensorEvidenceId'] = sensor_evidence_id
        if sample_report_id is not None:
            payload['sampleReportId'] = sample_report_id
        return self._client._request(f'/sessions/{self._client._session}/coordinator/proposals', payload)
