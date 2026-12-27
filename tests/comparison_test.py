import unittest
from unittest.mock import call, patch

import comparison


def history(first=0, done=False):
    # Several revisions can be recorded without advancing the simulation clock.
    frames = [
        {'revision': first, 'world': {'tick': 0, 'done': False}},
        {'revision': first + 1, 'world': {'tick': 0, 'done': False, 'assigned': True}},
        {'revision': first + 2, 'world': {'tick': 1, 'done': done}},
    ]
    return {'frames': frames, 'revision': first + 2, 'truncated': first > 0}


class RetainedHistoryTests(unittest.TestCase):
    def test_history_extent_and_completion_are_independent(self):
        for first in (0, 7):
            for done in (False, True):
                with self.subTest(first=first, done=done):
                    data = history(first, done)
                    worlds = [f['world'] for f in data['frames']]
                    result = comparison.retained_history(data, {'seed': 42}, worlds[-1])
                    self.assertIs(result['historyTruncated'], first > 0)
                    self.assertEqual(result['archive']['frames'], worlds)
                    self.assertEqual(result['archive']['coverage'], {
                        'start': 'partial' if first else 'complete',
                        'end': 'finished' if done else 'unfinished',
                        'revisionRange': [first, first + 2],
                    })

    def test_invalid_revisions_cannot_be_exported_to_the_replay_viewer(self):
        for revisions in ((0, 1, 3), (0, 1, 1), (-1, 0, 1), (0, True, 2), (0, 1, 2.0),
                          (2**53 - 2, 2**53 - 1, 2**53)):
            with self.subTest(revisions=revisions):
                data = history(revisions[0])
                for frame, revision in zip(data['frames'], revisions):
                    frame['revision'] = revision
                data['revision'] = revisions[-1]
                with self.assertRaisesRegex(RuntimeError, 'inconsistent retained history'):
                    comparison.retained_history(data, {}, data['frames'][-1]['world'])

    def test_history_metadata_must_agree_with_retained_frames(self):
        for fields in ({'revision': 6}, {'truncated': False}, {'truncated': 'true'}, {'truncated': 1}):
            with self.subTest(fields=fields):
                data = {**history(first=3), **fields}
                with self.assertRaisesRegex(RuntimeError, 'inconsistent retained history'):
                    comparison.retained_history(data, {}, data['frames'][-1]['world'])

    def test_single_snapshot_at_safe_revision_boundary(self):
        world = {'tick': 32, 'done': False}
        last = 2**53 - 1
        data = {'frames': [{'revision': last, 'world': world}], 'revision': last, 'truncated': True}
        result = comparison.retained_history(data, {}, world)
        self.assertEqual(result['archive']['coverage']['revisionRange'], [last, last])
        self.assertEqual(result['archive']['frames'], [world])

    def test_coverage_requires_valid_snapshot_times_and_completion_flags(self):
        for index, fields in ((0, {'tick': 1}), (1, {'tick': 2}), (1, {'tick': False}),
                              (1, {'tick': -1}), (2, {'tick': 1.5}), (2, {'tick': 10_000_001}),
                              (2, {'done': 'false'})):
            with self.subTest(index=index, fields=fields):
                data = history()
                if index == 0:
                    data['frames'][1]['world']['tick'] = 1  # Monotonic, but missing the initial tick.
                data['frames'][index]['world'].update(fields)
                with self.assertRaisesRegex(RuntimeError, 'inconsistent retained history'):
                    comparison.retained_history(data, {}, data['frames'][-1]['world'])

    def test_incomplete_middle_frame_is_not_a_valid_archive(self):
        for missing in ('world', 'revision'):
            with self.subTest(missing=missing):
                data = history()
                del data['frames'][1][missing]
                with self.assertRaisesRegex(RuntimeError, 'inconsistent retained history'):
                    comparison.retained_history(data, {}, data['frames'][-1]['world'])


class ComparisonSessionTests(unittest.TestCase):
    base = 'http://127.0.0.1:8787'
    config = {'seed': 42, 'sceneId': 'yard', 'scene': {'id': 'yard'}}
    created = {'sessionId': 'trial', 'adminToken': 'owner', 'scene': {'id': 'yard'}}

    def test_failed_capture_still_releases_the_session(self):
        for data in (history(), {'frames': []}):
            with self.subTest(history=data), patch.object(comparison, 'request',
                    side_effect=[self.created, data, None]) as request:
                with self.assertRaisesRegex(RuntimeError, 'inconsistent retained history'):
                    with comparison.session(self.base, self.config) as (_, _, capture):
                        capture({'tick': 999, 'done': False})
                self.assertEqual(request.call_args_list, [
                    call(self.base, '/sessions', 'POST', self.config),
                    call(self.base, '/sessions/trial/history?after=-1', token='owner'),
                    call(self.base, '/sessions/trial', 'DELETE', token='owner'),
                ])

    def test_changed_scene_is_released_before_running_a_trial(self):
        changed = {**self.created, 'scene': {'id': 'other'}}
        with patch.object(comparison, 'request', side_effect=[changed, None]) as request:
            with self.assertRaisesRegex(RuntimeError, 'changed requested scene'):
                with comparison.session(self.base, self.config):
                    self.fail('trial started with a different scene')
            request.assert_called_with(self.base, '/sessions/trial', 'DELETE', token='owner')


if __name__ == '__main__':
    unittest.main()
