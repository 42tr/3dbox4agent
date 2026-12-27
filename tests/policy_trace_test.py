import contextlib
import io
import json
import sys
import unittest
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'sdk/python'))
from policy_coordinator import DecisionTrace, main

class TraceTest(unittest.TestCase):
    def test_policy_observes_only_the_selected_run(self):
        run = '00000000-0000-4000-8000-000000000001'
        env = {'BOX_SESSION':'demo', 'BOX_CONTROL_RUN_ID':run, 'BOX_COORDINATOR_TOKEN':'coord',
               'BOX_TOKEN':'device', 'BOX_URL':'http://127.0.0.1:8789'}
        with patch.dict('os.environ', env), patch.object(sys, 'argv', ['policy', '--policy', __file__]), \
             patch('box_agent.client.urlopen', return_value=io.BytesIO(b'{"done":true,"failed":false}')) as get, \
             contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(main(), 0)
        request = get.call_args.args[0]
        self.assertEqual(request.full_url, f"{env['BOX_URL']}/runners/v1/runs/{run}/world/sessions/demo/coordinator/observation")
        self.assertEqual(request.get_header('Authorization'), 'Bearer coord')

    def test_opt_in_and_limit(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            off = DecisionTrace(False)
            off.emit({'kind':'start','call':1,'observation':{'sensitive':'example'}})
            on = DecisionTrace(True)
            on.emit({'kind':'start','call':1,'observation':{'data':'a' * 100}})
            on.emit({'kind':'result','call':1,'data':'b' * (1024 * 1024)})
            on.emit({'kind':'start','call':2})
        lines = out.getvalue().splitlines()
        self.assertEqual(len(lines), 2)
        self.assertEqual(json.loads(lines[0][6:])['kind'], 'start')
        self.assertEqual(json.loads(lines[1][6:]), {'kind':'truncated'})
        self.assertTrue(on.truncated)
        self.assertNotIn('sensitive', out.getvalue())

if __name__ == '__main__':
    unittest.main()
