"""Compare direct and relayed peer messages in independent world-service sessions."""
import hashlib
import json
from pathlib import Path
import sys

from scene_input import load_scene_file
from comparison import checked_base, comparison_parser, fetch_scene, runtime, session, source_hashes
from planner_demo import SCENES


def run_one(base, scene, seed, policy, physics, sender, recipient, relay, side, max_ticks, capture):
    config = {'scene': scene, 'sceneId': scene['id'], 'seed': seed, 'policy': policy,
              'physicsMode': physics, 'dispatchMode': 'rule', 'executionMode': 'auto'}
    with session(base, config) as (created, post, archive):
        initial = created['world']
        initial_hash = hashlib.sha256(json.dumps(initial, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode()).hexdigest()
        ids = {a['id'] for a in initial['agents']}
        if len({sender, recipient, relay}) != 3 or not {sender, recipient, relay} <= ids:
            raise ValueError('select three different devices in the scene')
        state = post('/message', {'from': sender, 'to': recipient,
                        'text': 'relay-test', 'via': [relay] if side == 'relay' else []})
        message_id = state['messageId']
        while True:
            world = state['world']
            relevant = [e for e in world['events'] if e.get('messageId') == message_id]
            terminal = next((e for e in relevant if e['kind'] in ('message_delivered', 'message_failed')), None)
            if terminal or world['done'] or world['tick'] >= max_ticks:
                break
            state = post('/step', {'count': 1})
        outcome = {'status': ('delivered' if terminal['kind'] == 'message_delivered' else 'failed') if terminal else 'pending',
                   'reason': terminal.get('reason') if terminal else None,
                   'elapsedTicks': terminal['tick'] if terminal else world['tick'],
                   'successfulHops': sum(e['kind'] == 'message_relayed' for e in relevant) + int(bool(terminal and terminal['kind'] == 'message_delivered'))}
        result = {'initialStateSha256': initial_hash, 'outcome': outcome, 'messageEvents': relevant}
        return result, archive(world)['archive'] if capture else None


def summarize(pairs):
    summary = {'count': len(pairs), 'bothDelivered': 0, 'directOnly': 0, 'relayOnly': 0, 'neitherDelivered': 0}
    for pair in pairs:
        direct = pair['direct']['outcome']['status'] == 'delivered'
        relay = pair['relay']['outcome']['status'] == 'delivered'
        summary['bothDelivered' if direct and relay else 'directOnly' if direct else 'relayOnly' if relay else 'neitherDelivered'] += 1
    summary['deliveryDifference'] = (summary['relayOnly'] - summary['directOnly']) / len(pairs)
    return summary


def load_scene(base, path):
    scene, scene_hash = load_scene_file(path, max_bytes=60 * 1024)
    with session(base, {'scene': scene}, normalize=True) as (created, _, _):
        return created['scene'], scene_hash


def main():
    parser = comparison_parser(__doc__)
    scene_choice = parser.add_mutually_exclusive_group()
    scene_choice.add_argument('--scene', choices=SCENES)
    scene_choice.add_argument('--scene-file', type=Path, help='local scene JSON (60 KiB) or YAML (60 KB)')
    parser.add_argument('--policy', choices=('nearest', 'battery'), default='nearest')
    parser.add_argument('--from-agent', default='drone-1')
    parser.add_argument('--to-agent', default='drone-2')
    parser.add_argument('--relay-agent', default='drone-3')
    parser.add_argument('--archive-side', choices=('direct', 'relay'), default='relay')
    parser.add_argument('--archive-file', help='write a selected server replay; must not already exist')
    parser.add_argument('--report-file', help='also write the report to a new file; must not already exist')
    a = parser.parse_args()
    if (a.archive_seed is None) != (a.archive_file is None):
        parser.error('invalid experiment parameters or archive selection')
    base = checked_base(parser, a, max_ticks=1000)
    identity = runtime(base)
    if a.scene_file is not None:
        scene, scene_hash = load_scene(base, a.scene_file)
    else:
        scene, scene_hash = fetch_scene(base, a.scene or 'industrial-park-v1'), None
    if runtime(base) != identity:
        raise RuntimeError('world service changed while loading scene')
    pairs, selected_archive = [], None
    for seed in range(a.start_seed, a.start_seed + a.count):
        pair = {'seed': seed}
        for side in ('direct', 'relay'):
            print(f'seed {seed}: {side}', file=sys.stderr, flush=True)
            pair[side], archive = run_one(base, scene, seed, a.policy, a.physics, a.from_agent, a.to_agent, a.relay_agent, side, a.max_ticks, seed == a.archive_seed and side == a.archive_side)
            if archive is not None:
                selected_archive = archive
            if runtime(base) != identity:
                raise RuntimeError('world service changed during comparison')
        if pair['direct']['initialStateSha256'] != pair['relay']['initialStateSha256']:
            raise RuntimeError('paired initial worlds differ')
        pairs.append(pair)
    if selected_archive is not None:
        with open(a.archive_file, 'x', encoding='utf-8') as output:
            json.dump(selected_archive, output, ensure_ascii=False, separators=(',', ':'))
    hashes = source_hashes('src/scene-format.js', 'scripts/parse-scene-stdin.js', 'sdk/python/scene_input.py',
                           'package-lock.json', 'sdk/python/relay_compare.py')
    report = json.dumps({'format': '3dbox-server-relay-comparison-v1',
                      'config': {'scene': scene, 'sceneFileSha256': scene_hash, 'policy': a.policy, 'physicsMode': a.physics, 'dispatchMode': 'rule',
                                 'executionMode': 'auto', 'from': a.from_agent, 'to': a.to_agent, 'relay': a.relay_agent,
                                 'startSeed': a.start_seed, 'count': a.count, 'maxTicks': a.max_ticks,
                                 'archiveSeed': a.archive_seed, 'archiveSide': a.archive_side if a.archive_seed is not None else None},
                      'serverRuntime': identity, 'localSourceSha256': hashes,
                      'summary': summarize(pairs), 'pairs': pairs}, ensure_ascii=False, separators=(',', ':'))
    if a.report_file is not None:
        with open(a.report_file, 'x', encoding='utf-8') as output:
            output.write(report)
    print(report)


if __name__ == '__main__':
    main()
