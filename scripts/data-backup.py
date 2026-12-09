#!/usr/bin/env python3
"""Consistent standalone data backup, verified restore, and offline inspection."""
import argparse
from contextlib import contextmanager, closing
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import sqlite3
import stat
import subprocess
import tarfile
import tempfile
import time
from uuid import uuid4

FORMAT = '3dbox-data-backup-v1'
MAX_FILES = 100000
MAX_BYTES = 20 * 1024**3


def digest(file):
    h = hashlib.sha256()
    with file.open('rb') as stream:
        for part in iter(lambda: stream.read(1024 * 1024), b''):
            h.update(part)
    return h.hexdigest()


def validate_data(data):
    databases = assets = 0
    for file in sorted(data.rglob('*.sqlite3')):
        # A copied WAL must be read; checkpointed files can use immutable read-only access.
        wal = Path(str(file) + '-wal')
        mode = '?mode=rw' if wal.exists() and wal.stat().st_size else '?mode=ro&immutable=1'
        with closing(sqlite3.connect(file.as_uri() + mode, uri=True)) as db:
            if db.execute('PRAGMA integrity_check').fetchall() != [('ok',)]:
                raise ValueError('database integrity check failed: ' + file.name)
            if db.execute('PRAGMA foreign_key_check').fetchone():
                raise ValueError('database references are invalid: ' + file.name)
            if file.name == 'scenes.sqlite3':
                tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
                if 'assets' in tables:
                    for (key,) in db.execute('SELECT digest FROM assets'):
                        if not isinstance(key, str) or len(key) != 64 or any(c not in '0123456789abcdef' for c in key):
                            raise ValueError('invalid model digest')
                        blob = file.parent / 'blobs' / (key + '.glb')
                        if not blob.is_file() or digest(blob) != key:
                            raise ValueError('model file is missing or corrupt: ' + key)
                        assets += 1
        databases += 1
    return {'databases': databases, 'models': assets}


def contained(file, directory):
    return file == directory or directory in file.parents


def safe_name(name):
    p = PurePosixPath(name)
    if not name or '\\' in name or p.is_absolute() or any(x in ('', '.', '..') for x in name.split('/')):
        raise ValueError('unsafe archive path')
    if name != 'config/standalone.env' and not name.startswith('data/'):
        raise ValueError('unexpected archive entry')
    return p


def copy_snapshot(data, env, stage):
    if not data.is_dir() or data.is_symlink():
        raise ValueError('data directory does not exist or is a symlink')
    files, directories = [], []
    (stage / 'data').mkdir(mode=0o700)
    for root, dirs, names in os.walk(data, followlinks=False):
        for name in dirs + names:
            source = Path(root) / name
            if source.is_symlink():
                raise ValueError('symlinks are not supported in data backups')
            rel = 'data/' + source.relative_to(data).as_posix()
            if source.is_dir():
                (stage / rel).mkdir(mode=0o700, parents=True, exist_ok=True)
                directories.append(rel)
            elif stat.S_ISREG(source.stat().st_mode):
                target = stage / rel
                target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                shutil.copy2(source, target)
                files.append(rel)
            else:
                raise ValueError('non-regular data file')
    if env.exists():
        if env.is_symlink() or not env.is_file():
            raise ValueError('environment file must be a regular file')
        (stage / 'config').mkdir(mode=0o700)
        shutil.copyfile(env, stage / 'config/standalone.env')
        os.chmod(stage / 'config/standalone.env', 0o600)
        files.append('config/standalone.env')
    return files, directories


def backup(data, env, archive):
    data, env, archive = data.absolute(), env.absolute(), archive.absolute()
    if archive.exists() or contained(archive, data):
        raise ValueError('backup output must be new and outside the data directory')
    archive.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='.3dbox-backup-', dir=archive.parent) as temporary:
        stage = Path(temporary)
        files, directories = copy_snapshot(data, env, stage)
        checks = validate_data(stage / 'data')
        # SQLite may checkpoint its temporary copy and remove WAL sidecars on close.
        files = [p.relative_to(stage).as_posix() for p in stage.rglob('*') if p.is_file()]
        entries = [{'path': name, 'size': (stage / name).stat().st_size,
                    'sha256': digest(stage / name), 'mode': stat.S_IMODE((stage / name).stat().st_mode)} for name in sorted(files)]
        if len(entries) > MAX_FILES or sum(r['size'] for r in entries) > MAX_BYTES:
            raise ValueError('backup exceeds size or file count limit')
        manifest = {'format': FORMAT, 'createdAt': datetime.now(timezone.utc).isoformat(),
                    'files': entries, 'directories': sorted(directories), 'checks': checks}
        (stage / 'manifest.json').write_text(json.dumps(manifest, ensure_ascii=False), encoding='utf-8')
        output = stage / 'archive.tar.gz'
        with tarfile.open(output, 'w:gz') as tar:
            for name in ['manifest.json'] + sorted(files):
                tar.add(stage / name, arcname=name, recursive=False)
        os.chmod(output, 0o600)
        # Exclusive link prevents replacing another backup created concurrently.
        os.link(output, archive)
    return {'format': FORMAT, 'files': len(entries), 'bytes': sum(r['size'] for r in entries), **checks}


def unpack_verified(archive, stage):
    with tarfile.open(archive, 'r:gz') as tar:
        members, total = {}, 0
        for member in tar:
            if not member.isfile() or member.name in members or member.size < 0:
                raise ValueError('archive contains links, duplicate paths, or special files')
            if member.name != 'manifest.json':
                safe_name(member.name)
            total += member.size
            if len(members) >= MAX_FILES + 1 or total > MAX_BYTES + 16 * 1024**2:
                raise ValueError('archive exceeds size or file count limit')
            members[member.name] = member
        metadata = members.get('manifest.json')
        if not metadata or metadata.size > 16 * 1024**2:
            raise ValueError('backup manifest is missing or too large')
        manifest = json.load(tar.extractfile(metadata))
        if manifest.get('format') != FORMAT or not isinstance(manifest.get('files'), list) or not isinstance(manifest.get('directories'), list):
            raise ValueError('invalid backup manifest')
        if len(manifest['directories']) > MAX_FILES:
            raise ValueError('too many backup directories')
        records = {}
        for item in manifest['files']:
            name = item['path'];safe_name(name)
            if name in records or type(item['size']) is not int or item['size'] < 0 or not isinstance(item['sha256'], str) or len(item['sha256']) != 64 or type(item['mode']) is not int or not 0 <= item['mode'] <= 0o777:
                raise ValueError('invalid backup file record')
            records[name] = item
        if set(members) != set(records) | {'manifest.json'}:
            raise ValueError('backup file inventory differs from manifest')
        (stage / 'data').mkdir(mode=0o700)
        for name in manifest['directories']:
            safe_name(name)
            if not name.startswith('data/') or name in records:
                raise ValueError('invalid backup directory')
            (stage / name).mkdir(mode=0o700, parents=True, exist_ok=True)
        for name, item in records.items():
            member = members[name]
            if member.size != item['size']:
                raise ValueError('backup file size mismatch')
            target = stage / name
            target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            with tar.extractfile(member) as source, target.open('xb') as dest:
                shutil.copyfileobj(source, dest, 1024 * 1024)
            if digest(target) != item['sha256']:
                raise ValueError('backup file digest mismatch: ' + name)
            os.chmod(target, item['mode'] if name.startswith('data/') else 0o600)
    checks = validate_data(stage / 'data')
    return manifest, checks


def restore_staged(stage, data, env):
    suffix = '.before-restore-' + datetime.now().strftime('%Y%m%d-%H%M%S') + '-' + uuid4().hex[:8]
    prior_data, prior_env = data.with_name(data.name + suffix), env.with_name(env.name + suffix)
    has_env = (stage / 'config/standalone.env').exists()
    configuration_changed = has_env and (not env.is_file() or env.read_bytes() != (stage / 'config/standalone.env').read_bytes())
    if data.is_symlink() or env.is_symlink():
        raise ValueError('restore destinations must not be symlinks')
    moved_data = moved_env = installed_data = installed_env = False
    try:
        if data.exists():
            data.rename(prior_data);moved_data = True
        (stage / 'data').rename(data);installed_data = True
        if has_env:
            env.parent.mkdir(parents=True, exist_ok=True)
            if env.exists():
                env.rename(prior_env);moved_env = True
            (stage / 'config/standalone.env').rename(env);installed_env = True
    except BaseException:
        if installed_env: env.unlink()
        if moved_env: prior_env.rename(env)
        if installed_data: shutil.rmtree(data)
        if moved_data: prior_data.rename(data)
        raise
    return {'previousData': str(prior_data) if moved_data else None,
            'previousEnvironment': str(prior_env) if moved_env else None,
            'environmentRestored': has_env, 'configurationChanged': configuration_changed}


def docker(*args):
    result = subprocess.run(['docker', *args], capture_output=True, text=True, timeout=75)
    if result.returncode:
        raise RuntimeError('Docker operation failed: ' + args[0])
    return result.stdout


@contextmanager
def stopped_container(container, data, offline):
    if offline:
        yield
        return
    try:
        info = json.loads(docker('inspect', container))[0]
    except (OSError, ValueError, RuntimeError) as error:
        raise RuntimeError('cannot inspect container; use --offline only when all writers are stopped') from error
    if not any(Path(m['Source']).resolve() == data.resolve() and m['Destination'] == '/var/lib/3dbox' for m in info['Mounts']):
        raise ValueError('container data mount does not match --data-dir')
    if info['State'].get('Paused'):
        raise ValueError('unpause the container before backup or restore')
    restart = info['State']['Running']
    try:
        if restart:
            docker('stop', container)
        yield
    finally:
        if restart:
            docker('start', container)
            for _ in range(60):
                state = json.loads(docker('inspect', container))[0]['State']
                if state['Running'] and state.get('Health', {}).get('Status', 'healthy') == 'healthy':
                    break
                time.sleep(1)
            else:
                raise RuntimeError('container did not become healthy; prior data remains beside the restored directory')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('operation', choices=['backup', 'verify', 'restore'])
    parser.add_argument('archive', type=Path)
    parser.add_argument('--data-dir', type=Path, default=Path('docker-data'))
    parser.add_argument('--env-file', type=Path, default=Path('.env.standalone'))
    parser.add_argument('--container', default='3dbox4agent')
    parser.add_argument('--offline', action='store_true', help='all services using the target data must already be stopped')
    args = parser.parse_args()
    data, env, archive = args.data_dir.absolute(), args.env_file.absolute(), args.archive.absolute()
    if contained(archive, data) or contained(env, data) or data == Path(data.anchor) or data == Path.home() or data == Path.cwd():
        raise ValueError('choose separate data, environment, and archive paths')
    if args.operation == 'backup':
        with stopped_container(args.container, data, args.offline):
            result = backup(data, env, archive)
    else:
        data.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix='.3dbox-restore-', dir=data.parent) as temporary:
            stage = Path(temporary)
            manifest, checks = unpack_verified(archive, stage)
            result = {'verified': True, 'files': len(manifest['files']), **checks}
            if args.operation == 'restore':
                with stopped_container(args.container, data, args.offline):
                    result.update(restore_staged(stage, data, env))
    print(json.dumps(result, ensure_ascii=False))


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, RuntimeError, sqlite3.Error, tarfile.TarError, KeyError, TypeError) as error:
        raise SystemExit('Backup operation failed: ' + str(error)) from None
