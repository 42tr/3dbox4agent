"""Compatibility launcher for Python SDK users of the Rust gRPC gateway.

Production can run `threebox-backend grpc` directly. This module contains no
service implementation and does not need grpcio to launch the gateway.
"""
import atexit
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import threading


def _executable():
    explicit = os.environ.get('BOX_BACKEND_BIN') or shutil.which('threebox-backend')
    if explicit:
        return explicit
    name = 'threebox-backend.exe' if os.name == 'nt' else 'threebox-backend'
    target = os.environ.get('CARGO_TARGET_DIR')
    roots = [Path(target)] if target else [
        parent / 'packages' / 'backend' / 'target' for parent in Path(__file__).resolve().parents
    ]
    for root in roots:
        builds = [root / profile / name for profile in ('release', 'debug')]
        newest = max((p for p in builds if p.is_file()), key=lambda p: p.stat().st_mtime_ns, default=None)
        if newest:
            return str(newest.resolve())
    raise RuntimeError('Build the Rust server with npm run build:backend or set BOX_BACKEND_BIN')


class _LocalGateway:
    def __init__(self, url, limit):
        from box_agent.client import AgentClient
        AgentClient('session', 'agent', 'token', url)
        if type(limit) is not int or not 1 <= limit <= 32:
            raise ValueError('invalid stream limit')
        self.url = url
        self.limit = str(limit)
        self.process = None

    def add_insecure_port(self, address):
        # The Rust listener binds atomically, including for an ephemeral port.
        if self.process or not re.fullmatch(r'127\.0\.0\.1:[0-9]{1,5}', address):
            raise ValueError('expected a single loopback address')
        env = dict(os.environ, BOX_GRPC_STREAM_LIMIT=self.limit, RUST_LOG='off')
        self.process = subprocess.Popen(
            [_executable(), 'grpc', '--world-url', self.url, '--port', address.split(':')[1]],
            env=env, stdout=subprocess.PIPE, text=True)
        atexit.register(self.stop, 0)
        line = self.process.stdout.readline()
        match = re.fullmatch(r'local gRPC adapter listening on 127\.0\.0\.1:([0-9]+)\n', line)
        if not match:
            self.stop(0)
            raise RuntimeError('Rust gRPC listener failed to start')
        return int(match.group(1))

    def start(self):
        if not self.process or self.process.poll() is not None:
            raise RuntimeError('gRPC listener is not running')

    def stop(self, grace):
        if self.process:
            self.process.terminate()
            try:
                self.process.wait(timeout=max(1, grace or 0))
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()
            self.process.stdout.close()
            self.process = None
            atexit.unregister(self.stop)
        finished = threading.Event()
        finished.set()
        return finished

    def wait_for_termination(self):
        return self.process.wait()


def create_server(world_url='http://127.0.0.1:8787', stream_limit=32):
    return _LocalGateway(world_url, stream_limit)


if __name__ == '__main__':
    program = _executable()
    os.execvp(program, [program, 'grpc', *sys.argv[1:]])
