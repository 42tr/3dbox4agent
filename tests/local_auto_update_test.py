"""Exercise the launchd updater without touching a real Docker daemon or HOME."""
import importlib.util
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, call, patch


path = Path(__file__).resolve().parents[1] / 'scripts/local-auto-update.py'
spec = importlib.util.spec_from_file_location('updater', path)
up = importlib.util.module_from_spec(spec)
spec.loader.exec_module(up)


def service(image='old', healthy=True):
    return {'Id': 'cid-' + image, 'Image': image,
            'State': {'Running': True, 'Status': 'running',
                      'Health': {'Status': 'healthy' if healthy else 'unhealthy'}},
            'Mounts': [{'Type': 'volume', 'Destination': '/var/lib/3dbox', 'Name': 'prod_data'}],
            'Config': {'Env': ['BOX_CONSOLE_URL=https://console.example.org/']}}


def report(gate='open', busy=False):
    return {'state': 'busy' if busy else 'healthy',
            'local': {'admission': gate, 'elapsed_ms': 1},
            'public': {'admission': gate, 'elapsed_ms': 2}}


TARGET = {'Id': 'new', 'Architecture': 'arm64', 'Os': 'linux',
          'Config': {'Labels': {'org.opencontainers.image.revision': 'c' * 40}}}


class AutoUpdate(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.live = service()
        self.gate = 'open'
        self.events = []

        def docker(args, **kwargs):
            if args[:2] == ['image', 'inspect']:
                return json.dumps([TARGET])
            if args[0] == 'run':
                self.events.append('snapshot')
                return 'activity'
            if args[0] == 'exec':
                self.assertEqual(args[1], 'cid-old')
                self.events.append(args[2])
                self.gate = 'drained' if args[2] == 'touch' else 'open'
            return ''

        def probe(origin, activity=None):
            self.assertEqual(origin, 'https://console.example.org')
            self.events.append(self.gate)
            return report(self.gate)

        def start(image):
            self.events.append('start-' + image)
            self.live = service(image)
            self.gate = 'open'

        mock = patch.multiple(up, STATE=Path(tmp.name), run=Mock(side_effect=docker),
                              check=Mock(side_effect=probe), start=Mock(side_effect=start),
                              wait_healthy=Mock(return_value=True), container=Mock(side_effect=lambda: self.live))
        mock.start()
        self.addCleanup(mock.stop)
        pause = patch.object(up.time, 'sleep')
        pause.start()
        self.addCleanup(pause.stop)
        up.save({'current': 'old', 'previous': 'older'})

    def state(self):
        return json.loads((up.STATE / 'state.json').read_text())

    def test_switch_verifies_drain_before_second_read_only_snapshot(self):
        up.update()
        self.assertEqual(self.events, ['snapshot', 'open', 'touch', 'drained', 'snapshot',
                                       'drained', 'start-new', 'open'])
        args = next(c.args[0] for c in up.run.call_args_list if c.args[0][0] == 'run')
        for flag in ('--read-only', '--pull=never', '--network=none', '--cap-drop=ALL'):
            self.assertIn(flag, args)
        self.assertIn('src=prod_data,dst=/var/lib/3dbox,readonly,', args[args.index('--mount') + 1])
        self.assertEqual(args[-3:], ['new', 'deployment-status', up.DATABASE])
        self.assertEqual(self.state()['previous'], 'old')
        self.assertEqual(self.state()['current'], 'new')
        self.assertNotIn('entry_pending', self.state())

    def test_activity_defers_without_blocking_traffic(self):
        up.check.side_effect = [report(busy=True)]
        up.update()
        up.start.assert_not_called()
        self.assertEqual(self.events, ['snapshot'])

    def test_admitted_write_in_progress_reopens_without_snapshot(self):
        up.check.side_effect = [report(), report('busy')]
        up.update()
        self.assertEqual(self.events, ['snapshot', 'touch', 'rm'])
        up.start.assert_not_called()

    def test_task_created_during_drain_defers_and_reopens(self):
        up.check.side_effect = [report(), report('drained'), report('drained', busy=True)]
        up.update()
        self.assertEqual(self.events, ['snapshot', 'touch', 'snapshot', 'rm'])
        up.start.assert_not_called()

    def test_gate_expiry_or_inconsistent_probes_fail_closed(self):
        mismatch = report('drained')
        mismatch['local']['admission'] = 'open'
        for final in [mismatch, report('open'), RuntimeError('store_unavailable')]:
            up.check.side_effect = [report(), report('drained'), final]
            with self.assertRaises(RuntimeError):
                up.update()
            self.assertEqual(self.events[-1], 'rm')
            up.start.assert_not_called()

    def test_no_volume_never_switches(self):
        self.live['Mounts'] = []
        with self.assertRaisesRegex(RuntimeError, 'data volume'):
            up.update()
        up.start.assert_not_called()

    def test_legacy_requires_explicit_image_and_only_applies_once(self):
        self.gate = 'legacy'
        with self.assertRaisesRegex(RuntimeError, 'Expected deployment gate'):
            up.update()
        up.save({'current': 'old', 'legacy_image': 'old'})
        up.update()
        self.assertNotIn('touch', self.events)
        self.assertNotIn('legacy_image', self.state())
        self.assertEqual(self.state()['current'], 'new')

    def test_local_failure_restores_pinned_image_and_quarantines_candidate(self):
        up.wait_healthy.side_effect = [True, False, True, True]
        with self.assertLogs(level='ERROR'), self.assertRaisesRegex(RuntimeError, 'local health'):
            up.update()
        self.assertEqual(up.start.call_args_list, [call('new'), call('old')])
        self.assertEqual(self.state()['rejected'], 'new')
        with self.assertRaisesRegex(RuntimeError, 'Skipping rejected'):
            up.update()
        self.assertEqual(up.start.call_count, 2)

    def test_interrupted_upgrade_preserves_legacy_rollback_information(self):
        up.save({'current': 'old', 'legacy_image': 'old', 'switching_to': 'new', 'previous_image': 'old'})
        self.live = service('new', healthy=False)
        up.wait_healthy.side_effect = [False, True]
        with self.assertRaisesRegex(RuntimeError, 'Local image unhealthy'):
            up.update()
        up.start.assert_called_once_with('old')
        self.assertEqual(self.state(), {'current': 'old', 'legacy_image': 'old', 'rejected': 'new'})

    def test_public_outage_after_switch_retries_verification_without_restart(self):
        with patch.object(up, 'verify_entry', side_effect=RuntimeError('public_unavailable')):
            with self.assertRaisesRegex(RuntimeError, 'public_unavailable'):
                up.update()
        self.assertTrue(self.state()['entry_pending'])
        up.update()
        self.assertNotIn('entry_pending', self.state())
        up.start.assert_called_once_with('new')

    def test_same_image_checks_public_entry_even_when_local_is_healthy(self):
        self.live = service('new')
        up.check.side_effect = RuntimeError('different_instances')
        with self.assertRaisesRegex(RuntimeError, 'different_instances'):
            up.update()
        up.start.assert_not_called()


if __name__ == '__main__':
    unittest.main()
