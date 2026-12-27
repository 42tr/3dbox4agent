"""Common options, session lifetime and replay checks for comparison scripts."""
import argparse
from contextlib import contextmanager
import hashlib
import json
from pathlib import Path
from statistics import mean, stdev
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from box_agent import AgentClient


def stats(values):
    return {'n': len(values), 'mean': mean(values) if values else None,
            'sd': stdev(values) if len(values) > 1 else 0 if values else None}


def run_group(pairs, condition):
    runs = [pair[condition] for pair in pairs]
    completed = [run for run in runs if run['status'] == 'completed']
    counts = {'runs': len(runs), 'completed': len(completed),
              'failed': sum(run['status'] == 'failed' for run in runs),
              'timedOut': sum(run['status'] == 'timeout' for run in runs)}
    return runs, completed, counts


def completed_pairs(pairs, left, right):
    return [p for p in pairs if p[left]['status'] == 'completed' and p[right]['status'] == 'completed']


def comparison_parser(description, *, physics='rapier', max_ticks=1000):
    parser = argparse.ArgumentParser(description=description)
    parser.add_argument('--url', default='http://127.0.0.1:8787')
    modes = ('rapier', 'kinematic')
    parser.add_argument('--physics', choices=modes if physics == modes[0] else modes[::-1], default=physics)
    parser.add_argument('--count', type=int, default=2)
    parser.add_argument('--start-seed', type=int, default=42)
    parser.add_argument('--max-ticks', type=int, default=max_ticks)
    parser.add_argument('--archive-seed', type=int, help='retain available snapshots for one seed')
    return parser


def checked_base(parser, args, *, max_count=50, max_ticks=10000):
    seeds = range(args.start_seed, args.start_seed + args.count)
    if not (1 <= args.count <= max_count and 0 <= seeds.start and seeds.stop <= 2**32
            and 1 <= args.max_ticks <= max_ticks):
        parser.error('invalid count, seed or tick limits')
    if args.archive_seed is not None and args.archive_seed not in seeds:
        parser.error('archive seed must belong to the comparison')
    AgentClient('_', '_', '_', args.url)
    return args.url.rstrip('/')


def source_hashes(*paths):
    root = Path(__file__).resolve().parents[3]
    files = ('src/engine.js', 'src/navigation.js', 'src/sensors.js', 'server/physics.js',
             'server/world-server.js', 'sdk/python/comparison.py', *paths)
    return {name: hashlib.sha256((root / name).read_bytes()).hexdigest() for name in files}


def request(base, path, method='GET', data=None, token=None, *, timeout=30):
    headers = {'content-type': 'application/json'}
    if token:
        headers['authorization'] = 'Bearer ' + token
    payload = None if data is None else json.dumps(data).encode()
    with urlopen(Request(base + path, data=payload, method=method, headers=headers), timeout=timeout) as response:
        return json.load(response)


def runtime(base, timeout=30):
    try:
        health = request(base.rstrip('/'), '/health', timeout=timeout)
        info = health.get('runtime')
        if health.get('ok') and isinstance(info, dict) and isinstance(info.get('instanceId'), str) and info['instanceId']:
            return info
    except (ValueError, AttributeError, TypeError):
        pass
    raise RuntimeError('world service lacks runtime metadata')


def retained_history(history, config, world):
    frames = history.get('frames') if isinstance(history, dict) else None
    if not isinstance(frames, list) or not frames:
        raise RuntimeError('inconsistent retained history')
    # Capture requests the full retained window (after=-1). The JS replay
    # reader allows multiple consecutive revisions at one simulation tick.
    previous_revision, previous_tick = None, 0
    for frame in frames:
        snapshot = frame.get('world') if isinstance(frame, dict) else None
        if not isinstance(snapshot, dict):
            raise RuntimeError('inconsistent retained history')
        revision, tick = frame.get('revision'), snapshot.get('tick')
        if (type(revision) is not int or not 0 <= revision < 2**53
                or (previous_revision is not None and revision != previous_revision + 1)):
            raise RuntimeError('inconsistent retained history')
        if (type(tick) is not int or not previous_tick <= tick <= 10_000_000
                or (revision == 0 and tick != 0) or not isinstance(snapshot.get('done'), bool)):
            raise RuntimeError('inconsistent retained history')
        previous_revision, previous_tick = revision, tick
    first, last = frames[0]['revision'], frames[-1]['revision']
    truncated = history.get('truncated')
    if (frames[-1]['world'] != world
            or type(history.get('revision')) is not int or history['revision'] != last
            or not isinstance(truncated, bool) or truncated != (first > 0)):
        raise RuntimeError('inconsistent retained history')
    coverage = {'start': 'partial' if truncated else 'complete',
                'end': 'finished' if world['done'] else 'unfinished', 'revisionRange': [first, last]}
    return {'historyTruncated': truncated, 'archive': {
        'format': '3dbox-prototype-v1', 'source': 'server', 'coverage': coverage,
        'config': config, 'frames': [frame['world'] for frame in frames]}}


@contextmanager
def session(base, config, *, normalize=False):
    created = request(base, '/sessions', 'POST', config)
    root, token = '/sessions/' + created['sessionId'], created['adminToken']

    def post(path, data):
        return request(base, root + path, 'POST', data, token)

    def capture(world):
        history = request(base, root + '/history?after=-1', token=token)
        return retained_history(history, {'seed': config['seed'], 'policy': config.get('policy', 'nearest'),
                                'sceneId': config['sceneId'], 'scene': created['scene']}, world)

    try:
        if not normalize and 'scene' in config and created['scene'] != config['scene']:
            raise RuntimeError('world service changed requested scene')
        yield created, post, capture
    finally:
        request(base, root, 'DELETE', token=token)


def fetch_scene(base, scene_id):
    with session(base, {'sceneId': scene_id}) as (created, _, _):
        return created['scene']


def fixed_trial(base, config, max_ticks, capture, fault_tick=None):
    with session(base, config) as (created, post, archive):
        state = created
        attempted = injected = False
        while not state['world']['done'] and state['world']['tick'] < max_ticks:
            tick = state['world']['tick']
            end = fault_tick if fault_tick and tick < fault_tick <= max_ticks else max_ticks
            state = post('/step', {'count': min(25, end - tick)})
            if fault_tick and state['world']['tick'] == fault_tick and not attempted:
                attempted = True
                try:
                    state = post('/fault', {})
                    injected = True
                except HTTPError as error:
                    if error.code != 409:
                        raise
        world = state['world']
        result = {'seed': config['seed'], 'policy': config['policy'],
                  'status': 'failed' if world['failed'] else 'completed' if world['done'] else 'timeout',
                  'metrics': state['metrics'], 'events': world['events']}
        if config['dispatchMode'] == 'rule':
            result.update(faultAttempted=attempted, faultInjected=injected, decisions=world['decisions'])
        if capture:
            result.update(archive(world))
        return result, created, world
