"""Run multi-agent comparisons while checking the world, scene and worker reports."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys

from comparison import checked_base, comparison_parser, runtime
from planner_demo import SCENES
from scene_input import load_scene_file


def paired_parser(description, *, scene, clock, speed):
    parser = comparison_parser(description, physics='kinematic')
    scenes = parser.add_mutually_exclusive_group()
    scenes.add_argument('--scene', choices=SCENES, default=scene)
    scenes.add_argument('--scene-file', type=Path, help='local scene JSON or YAML, at most 60 KB')
    parser.add_argument('--clock', choices=('step', 'realtime'), default=clock)
    parser.add_argument('--speed', type=int, choices=(1, 2, 5), default=speed)
    parser.add_argument('--dispatch', choices=('external', 'networked_external', 'networked_reported'), default='external')
    parser.add_argument('--link-profile', choices=('default', 'long'), default='default')
    parser.add_argument('--timeout', type=float, default=60)
    return parser


def paired_runs(parser, args, variants, annotate):
    if not 2 <= args.timeout <= 300:
        parser.error('invalid experiment timeout')
    base = checked_base(parser, args, max_count=10)
    scene_hash = None
    scene_args = ['--scene', args.scene]
    if args.scene_file is not None:
        try:
            _, scene_hash = load_scene_file(args.scene_file)
        except (OSError, ValueError) as error:
            parser.error(f'invalid scene file: {error}')
        scene_args = ['--scene-file', str(args.scene_file)]
    identity = runtime(base, timeout=10)

    def check_inputs():
        if runtime(base, timeout=10) != identity:
            raise RuntimeError('world service changed during comparison')
        if args.scene_file is not None and hashlib.sha256(args.scene_file.read_bytes()).hexdigest() != scene_hash:
            raise RuntimeError('scene file changed during comparison')

    command = [sys.executable, str(Path(__file__).resolve().with_name('multi_agent_demo.py')), '--url', args.url,
               *scene_args, '--physics', args.physics, '--fault', 'none', '--clock', args.clock, '--speed', str(args.speed),
               '--dispatch', args.dispatch, '--link-profile', args.link_profile, '--max-ticks', str(args.max_ticks),
               '--timeout', str(args.timeout)]
    scene = sources = None
    pairs = []
    for seed in range(args.start_seed, args.start_seed + args.count):
        pair = {'seed': seed}
        for condition, options in variants.items():
            print(f'seed {seed}: {condition}', file=sys.stderr, flush=True)
            check_inputs()
            cmd = [*command, '--seed', str(seed), *options]
            if seed == args.archive_seed:
                cmd.append('--archive')
            child = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=args.timeout + 30)
            try:
                run = json.loads(child.stdout)
                if (child.returncode not in (0, 1) or run['format'] != '3dbox-multiprocess-v1'
                        or run['status'] not in ('completed', 'failed', 'timeout')
                        or (child.returncode == 0) != (run['status'] == 'completed') or run['config']['seed'] != seed):
                    raise ValueError()
                if args.scene_file is not None and run['config'].get('sceneFileSha256') != scene_hash:
                    raise RuntimeError('scene file changed during comparison')
                if run['worldRuntime'] != identity:
                    raise RuntimeError('world service changed during comparison')
                if sources is not None and sources != run['sourceSha256']:
                    raise RuntimeError('experiment sources changed during comparison')
                if scene is not None and scene != run['scene']:
                    raise RuntimeError('scene changed during comparison')
                sources, scene = run['sourceSha256'], run['scene']
                annotate(condition, run)
            except (ValueError, KeyError, TypeError):
                raise RuntimeError('experiment process failed without a valid report') from None
            check_inputs()
            run.pop('processLogs', None)
            pair[condition] = run
        pairs.append(pair)
    config = {'count': args.count, 'startSeed': args.start_seed, 'sceneId': scene['id'], 'scene': scene,
              'sceneFileSha256': scene_hash, 'physicsMode': args.physics, 'clock': args.clock, 'speed': args.speed,
              'dispatchMode': args.dispatch, 'linkProfile': args.link_profile, 'maxTicks': args.max_ticks,
              'wallTimeoutSeconds': args.timeout, 'archiveSeed': args.archive_seed}
    return {'config': config, 'serverRuntime': identity, 'sourceSha256': sources, 'pairs': pairs}


def print_report(report, name, summarize):
    summary, paired = summarize(report['pairs'])
    compact = report['config']['archiveSeed'] is not None
    print(json.dumps({'format': name, **report, 'summary': summary, 'paired': paired},
                     ensure_ascii=False, indent=None if compact else 2, separators=(',', ':') if compact else None))
