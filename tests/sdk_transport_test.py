from io import BytesIO
import unittest
from unittest.mock import patch
from urllib.request import HTTPRedirectHandler
from box_agent import AgentClient, CoordinatorClient, SandboxError


class TransportTest(unittest.TestCase):
    def test_agent_defaults_to_control(self):
        client = AgentClient('session', 'agent', 'token')
        with patch('box_agent.client.urlopen', return_value=BytesIO(b'{"tick":0}')) as request:
            self.assertEqual(client.observe(), {'tick': 0})
        self.assertEqual(request.call_args.args[0].full_url, 'http://127.0.0.1:8789/sessions/session/observations/agent')

    def test_socket_timeouts_and_connection_resets_are_reported_as_transport_errors(self):
        client = AgentClient('session', 'agent', 'token')
        for error in (TimeoutError('timed out'), ConnectionResetError('reset')):
            with self.subTest(error=type(error).__name__), patch('box_agent.client.urlopen', side_effect=error):
                with self.assertRaises(SandboxError) as result:
                    client.send_message('other', 'hello', request_id='retry-1')
                self.assertEqual((result.exception.status, result.exception.code), (0, 'connection_error'))

    def test_geometry_fence_requires_a_fresh_observation_and_does_not_retry(self):
        for client in (AgentClient('session', 'agent', 'token'), CoordinatorClient('session', 'token')):
            transport = client if isinstance(client, AgentClient) else client._client
            with patch('box_agent.client.urlopen', return_value=BytesIO(b'{"geometryRevision":2}')):
                client.observe()
            with patch('box_agent.client.urlopen', return_value=BytesIO(b'{}')) as opener:
                transport._request('/sessions/session/operation', {'requestId':'one'})
                self.assertEqual(opener.call_args.args[0].get_header('X-3dbox-geometry-revision'), '2')
                self.assertEqual(opener.call_count, 1)
            # A mutation response is never treated as a new observation.
            with patch('box_agent.client.urlopen', return_value=BytesIO(b'{"geometryRevision":3}')):
                transport._request('/sessions/session/operation', {})
            self.assertEqual(transport._geometry_revision, 2)
            client.accept_observation({'geometryRevision':4})
            self.assertEqual(transport._geometry_revision, 4)

    def test_configured_origins_and_bearer_on_redirect(self):
        for origin in ('http://control:8789', 'https://control.example'):
            with self.subTest(origin=origin), patch('box_agent.client.urlopen', return_value=BytesIO(b'{}')) as opener:
                AgentClient('session', 'agent', 'token', origin).observe()
                request = opener.call_args.args[0]
                self.assertEqual(request.full_url, origin + '/sessions/session/observations/agent')
                self.assertEqual(request.get_header('Authorization'), 'Bearer token')
                redirect = HTTPRedirectHandler().redirect_request(request, None, 302, 'Found', {}, 'https://other.example/')
                self.assertIsNone(redirect.get_header('Authorization'))


if __name__ == '__main__':
    unittest.main()
