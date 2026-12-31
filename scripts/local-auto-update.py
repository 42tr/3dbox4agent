#!/usr/bin/env python3
"""User launchd updater: pinned ARM64 images, drain before replacement, verified rollback."""
import fcntl
import json
import logging
from logging.handlers import RotatingFileHandler
import os
from pathlib import Path
import re
import plistlib
import shutil
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parent.parent
RUNTIME = Path.home() / 'Library/Application Support/3dbox4agent-local'
STATE = RUNTIME / 'state'
LABEL = 'com.42tr.3dbox4agent.local-auto'
PLIST = Path.home() / 'Library/LaunchAgents' / (LABEL + '.plist')
IMAGE = 'ghcr.io/42tr/3dbox4agent:arm64'
PROBE = ROOT / 'scripts/check-agent-service.py'
DATABASE = '/var/lib/3dbox/control/control.sqlite3'
DRAIN_FILE = '/tmp/3dbox-deployment-drain'
DOCKER = shutil.which('docker') or str(Path.home() / '.local/bin/docker')
ENV = dict(os.environ, DOCKER_CONTEXT='colima')
COMPOSE = ['compose', '-p', '3dbox4agent-local', '-f', str(RUNTIME / 'deploy/compose.local-auto.yaml')]


def run(args, image=None, timeout=120):
    env = dict(ENV, BOX_LOCAL_IMAGE=image or IMAGE)
    result = subprocess.run([DOCKER, *args], env=env, text=True,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)
    if result.returncode:
        raise RuntimeError(f'{args[0]} failed ({result.returncode})')
    return result.stdout.strip()


def container():
    cid = run([*COMPOSE, 'ps', '-a', '-q', 'app'])
    return json.loads(run(['inspect', cid]))[0] if cid else None


def healthy(info):
    return bool(info and info['State'].get('Running') and
                info['State'].get('Health', {}).get('Status') == 'healthy')


def wait_healthy(image, seconds=150):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        info = container()
        if healthy(info) and info['Image'] == image:
            return True
        if info and info['State']['Status'] in ('exited', 'dead'):
            return False
        time.sleep(3)
    return False


def save(data):
    temp = STATE / 'state.tmp'
    temp.write_text(json.dumps(data, indent=2) + '\n')
    temp.chmod(0o600)
    temp.replace(STATE / 'state.json')


def start(image):
    run([*COMPOSE, 'up', '-d', '--no-build', '--pull', 'never', 'app'], image=image)


def public_origin(info):
    origins = [v.split('=', 1)[1] for v in info['Config']['Env'] if v.startswith('BOX_CONSOLE_URL=')]
    if len(origins) != 1 or not origins[0].startswith('https://'):
        raise RuntimeError('Expected a public HTTPS BOX_CONSOLE_URL on the existing service')
    return origins[0].rstrip('/')


def check(origin, activity=None):
    args = [sys.executable, str(PROBE), '--public', origin]
    if activity is not None:
        args.append('--require-idle')
    result = subprocess.run(args, input=activity or '', capture_output=True, timeout=18, text=True)
    report = json.loads(result.stdout)
    if (result.returncode, report['state']) not in ((0, 'healthy'), (2, 'busy')):
        raise RuntimeError('Service check failed: ' + report['state'])
    return report


def activity(info, image):
    # Run only the candidate's read-only status subcommand. It can examine the
    # current schema even on the very first upgrade from a pre-probe image.
    volumes = [m['Name'] for m in info['Mounts']
               if m['Type'] == 'volume' and m['Destination'] == '/var/lib/3dbox']
    if len(volumes) != 1 or not re.fullmatch(r'[a-zA-Z0-9_.-]+', volumes[0]):
        raise RuntimeError('Cannot identify the standalone data volume')
    return run(['run', '--rm', '--pull=never', '--network=none', '--read-only',
                '--cap-drop=ALL', '--security-opt=no-new-privileges:true',
                '--mount', f'type=volume,src={volumes[0]},dst=/var/lib/3dbox,readonly,volume-nocopy',
                '--entrypoint', 'threebox-backend', image, 'deployment-status', DATABASE], timeout=20)


def admission(report):
    local, public = (report[k]['admission'] for k in ('local', 'public'))
    if local != public:
        raise RuntimeError('Inconsistent local and public deployment gates')
    return local


def safe_to_switch(info, image, origin, expected):
    report = check(origin, activity(info, image))
    if report['state'] == 'busy':
        logging.info('Deployment deferred, service in use: %s', json.dumps(report))
        return False
    actual = admission(report)
    if actual != expected:
        raise RuntimeError(f'Expected deployment gate {expected}, received {actual}')
    live = container()
    if not healthy(live) or live['Id'] != info['Id'] or live['Image'] != info['Image']:
        raise RuntimeError('Running service changed during the preflight')
    return True


def verify_entry(info, expect_open, seconds=45):
    # A tunnel or DNS outage alone must never cause another World restart.
    until = time.monotonic() + seconds
    origin = public_origin(info)
    while True:
        try:
            report = check(origin)
            gate = admission(report)
            if gate != 'open' and (expect_open or gate != 'legacy'):
                raise RuntimeError('Deployment gate is not open')
            return report
        except (ValueError, RuntimeError, subprocess.TimeoutExpired):
            if time.monotonic() >= until:
                raise
            time.sleep(3)


def record(info, previous, pending=False):
    target = json.loads(run(['image', 'inspect', info['Image']]))[0]
    data = {'current': info['Image'], 'previous': previous,
            'repository_digests': target.get('RepoDigests'),
            'revision': (target['Config'].get('Labels') or {}).get('org.opencontainers.image.revision')}
    if pending:
        data['entry_pending'] = True
    save(data)
    return data


def promote(info, target, state):
    image, previous = target['Id'], info['Image']
    origin = public_origin(info)
    # Only a specifically recorded pre-gate image gets a one-time transition.
    legacy = state.get('legacy_image') == previous
    expected = 'legacy' if legacy else 'open'
    if not safe_to_switch(info, image, origin, expected):
        return
    run(['image', 'tag', previous, '3dbox4agent-local:rollback'])
    old_id = info['Id']
    gate_time = time.monotonic()
    switched = False
    try:
        if legacy:
            time.sleep(2)
        else:
            run(['exec', old_id, 'touch', DRAIN_FILE], timeout=8)
            # An admitted write may commit between the first snapshot and
            # closing the gate. Observe zero writers *before* the next snapshot.
            if admission(check(origin)) != 'drained':
                logging.info('Deployment deferred, writes still in flight')
                return
        # Recheck after closing admission, including in-flight writes, WAL,
        # invitations, Runner, startup, live sessions and drone training.
        if not safe_to_switch(info, image, origin, 'legacy' if legacy else 'drained'):
            return
        if time.monotonic() - gate_time > 45:
            raise RuntimeError('Stale final check, refusing to switch')
        save(dict(state, switching_to=image, previous_image=previous))
        logging.info('Deploying verified candidate %s (previous %s)', image, previous)
        try:
            start(image)
            if not wait_healthy(image):
                raise RuntimeError('Candidate failed local health verification')
            switched = True
        except Exception:
            logging.exception('Local deployment failed, restoring pinned previous image')
            save(dict(state, rejected=image))
            start(previous)
            if not wait_healthy(previous):
                raise RuntimeError('Rollback failed local health verification')
            logging.info('Restored previous image %s', previous)
            raise
    finally:
        if not switched and not legacy:
            # The original container can already have been replaced. Never
            # remove a marker in a different container via its reused name.
            try:
                run(['exec', old_id, 'rm', '-f', DRAIN_FILE], timeout=8)
            except Exception:
                logging.warning('Original container gone or gate cleanup unavailable; gate expires automatically')
    live = container()
    if not healthy(live) or live['Image'] != image:
        raise RuntimeError('Unexpected running image after replacement')
    record(live, previous, pending=True)
    health = verify_entry(live, True)
    published = record(live, previous)
    logging.info('Deployment verified revision=%s local_ms=%s public_ms=%s',
                 published['revision'], health['local']['elapsed_ms'], health['public']['elapsed_ms'])


def update():
    run(['info'], timeout=30)
    path = STATE / 'state.json'
    state = json.loads(path.read_text()) if path.exists() else {}
    old = container()
    if not old:
        # Recover an interrupted replacement without choosing an unverified tag.
        if not state.get('current'):
            raise RuntimeError('No managed deployment found')
        start(state['current'])
        old = container()
    if not old['State'].get('Running'):
        run([*COMPOSE, 'start', 'app'], image=old['Image'])
    if not wait_healthy(old['Image']):
        previous = state.get('previous_image')
        if old['Image'] == state.get('switching_to') and previous:
            start(previous)
            if not wait_healthy(previous):
                raise RuntimeError('Interrupted deployment could not be rolled back')
            state.pop('switching_to')
            state.pop('previous_image')
            save(dict(state, current=previous, rejected=old['Image']))
        raise RuntimeError('Local image unhealthy')
    old = container()
    if state.get('entry_pending') or state.get('switching_to') == old['Image']:
        verify_entry(old, True)
        state = record(old, state.get('previous_image') or state.get('previous'))
        logging.info('Public entry confirmed for revision %s', state['revision'])
    run(['pull', '--platform', 'linux/arm64', IMAGE], timeout=240)
    target = json.loads(run(['image', 'inspect', IMAGE]))[0]
    revision = (target['Config'].get('Labels') or {}).get('org.opencontainers.image.revision', '')
    if (target['Architecture'] != 'arm64' or target.get('Os') != 'linux'
            or not re.fullmatch('[0-9a-f]{40}', revision)):
        raise RuntimeError('Refusing unidentifiable ARM64 release')
    if old['Image'] == target['Id']:
        health = verify_entry(old, state.get('legacy_image') != old['Image'], seconds=0)
        logging.info('Unchanged and healthy revision=%s local_ms=%s public_ms=%s', revision,
                     health['local']['elapsed_ms'], health['public']['elapsed_ms'])
        return
    if state.get('rejected') == target['Id']:
        raise RuntimeError('Skipping rejected image until new digest or explicit retry')
    promote(old, target, state)


def install():
    PLIST.parent.mkdir(parents=True, exist_ok=True)
    # launchd cannot access this Mac's removable /storage volume under TCC.
    # Install only this project's runtime files in the user's internal Library.
    if not (RUNTIME / 'deploy/compose.local-auto.yaml').is_file():
        raise RuntimeError('Prepare the private local Compose file in the runtime directory first')
    for relative in ('scripts/check-agent-service.py', 'scripts/local-auto-update.py'):
        source = ROOT / relative
        target = RUNTIME / relative
        target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        if source.resolve() != target.resolve():
            temp = target.with_suffix('.next')
            shutil.copyfile(source, temp)
            temp.chmod(0o600)
            temp.replace(target)
    config = {
        'Label': LABEL, 'ProgramArguments': [sys.executable, str(RUNTIME / 'scripts/local-auto-update.py'), 'check'],
        'WorkingDirectory': str(RUNTIME), 'StartInterval': 300, 'RunAtLoad': True,
        'ProcessType': 'Background',
        'EnvironmentVariables': {'PATH': os.environ['PATH'], 'DOCKER_CONTEXT': 'colima'},
        'StandardOutPath': str(STATE / 'launchd.out.log'),
        'StandardErrorPath': str(STATE / 'launchd.err.log'),
    }
    with PLIST.open('wb') as f:
        plistlib.dump(config, f)
    os.chmod(PLIST, 0o600)
    domain = f'gui/{os.getuid()}'
    subprocess.run(['/bin/launchctl', 'bootout', f'{domain}/{LABEL}'], capture_output=True)
    subprocess.run(['/bin/launchctl', 'bootstrap', domain, str(PLIST)], check=True)
    print(f'Installed {PLIST}; interval 300 seconds')


def disable():
    result = subprocess.run(['/bin/launchctl', 'bootout', f'gui/{os.getuid()}/{LABEL}'],
                            capture_output=True, text=True)
    if result.returncode:
        # Only remove the on-disk job if no running registration remains.
        probe = subprocess.run(['/bin/launchctl', 'print', f'gui/{os.getuid()}/{LABEL}'],
                               capture_output=True)
        if probe.returncode == 0:
            raise RuntimeError('Unable to unload launchd job: ' + result.stderr)
    PLIST.unlink(missing_ok=True)
    print('Automatic updates disabled; container and data retained')


def main():
    os.umask(0o077)
    STATE.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(STATE, 0o700)
    handlers = [RotatingFileHandler(STATE / 'update.log', maxBytes=2_000_000, backupCount=3)]
    if sys.stderr.isatty():
        handlers.append(logging.StreamHandler())
    logging.basicConfig(level=logging.INFO, format='%(asctime)s %(levelname)s %(message)s',
                        handlers=handlers)
    action = sys.argv[1] if len(sys.argv) == 2 else ''
    if action not in ('install', 'disable', 'check', 'status', 'stop', 'retry'):
        print('Usage: local-auto-update.py {install|check|status|disable|stop|retry}')
        return 2
    with (STATE / 'update.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            logging.info('Another operation owns the lock; skipping')
            return 0 if action == 'check' else 1
        try:
            if action == 'install':
                install()
                return 0
            if action == 'disable':
                disable()
                return 0
            if action == 'status':
                info = container()
                if not healthy(info):
                    raise RuntimeError('Local service is not healthy')
                report = check(public_origin(info))
                print(json.dumps(report))
                return 0 if report['state'] == 'healthy' else 1
            if action == 'stop':
                if PLIST.exists():
                    raise RuntimeError('Run disable before stop to prevent automatic restart')
                run([*COMPOSE, 'stop', 'app'])
            else:
                if action == 'retry' and (STATE / 'state.json').exists():
                    state = json.loads((STATE / 'state.json').read_text())
                    state.pop('rejected', None)
                    save(state)
                update()
        except Exception:
            logging.exception('Operation failed; inspect service and update.log')
            return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
