"""Compatibility entry point. The built-in worker is threebox-backend runner."""
import os
from pathlib import Path
import shutil
import sys


def main():
    if len(sys.argv) != 1:
        raise SystemExit('Run threebox-backend runner using BOX_RUNNER_* settings')
    executable = os.environ.get('BOX_BACKEND_BIN') or shutil.which('threebox-backend')
    if not executable:
        name = 'threebox-backend.exe' if os.name == 'nt' else 'threebox-backend'
        root = Path(os.environ.get('CARGO_TARGET_DIR') or Path(__file__).resolve().parents[2] / 'backend' / 'target')
        builds = [root / profile / name for profile in ('release', 'debug')]
        newest = max((p for p in builds if p.is_file()), key=lambda p: p.stat().st_mtime_ns, default=None)
        if newest:
            executable = str(newest.resolve())
    if not executable:
        raise SystemExit('Build the Rust server with npm run build:backend or set BOX_BACKEND_BIN')
    os.execv(executable, [executable, 'runner'])


if __name__ == '__main__':
    main()
