import json
import re
import subprocess
from pathlib import Path
from tempfile import NamedTemporaryFile, TemporaryDirectory


CONSOLE = Path(__file__).resolve().parent
ROOT = CONSOLE.parents[1]
WORLD = ROOT / 'packages/world/src'
SCENES = WORLD.parent / 'scenes'
EXAMPLES = ROOT / 'examples/experiments'
MODULES = ROOT / 'node_modules'
ESBUILD = [MODULES / '.bin/esbuild', '--minify', '--target=es2020', '--charset=utf8']


def scripts(directory, names):
    return ';\n'.join((directory / f'{name}.js').read_text() for name in names.split())


def json_data(path):
    return json.dumps(json.loads(path.read_text()), ensure_ascii=False, separators=(',', ':'))


# Project the shared module onto browser-safe data/observation helpers before
# dead-code elimination. The service keeps its complete engine unchanged.
browser_engine_api = 'scene:SCENE,getScene,validateScene,normalizeScene,withLinkProfile,metrics,observe,coordinatorObservation,directionalMotionSupported,taskOperationsSupported,describeTaskOperation,normalizeSurveyTask,faultRecovery,footprintCrossing'
engine = scripts(WORLD, '''
    scene-edits task-flow device-capabilities task-operations maintenance-order
    rover-survey flight echelons world-core
''')
for key, scene in {
    'GARDEN_MAZE': 'garden-maze',
    'CONTENTION': 'industrial-park-contention-v1', 'INDUSTRIAL': 'industrial-park-v2',
    'SHORE_RESCUE': 'shore-rescue', 'SHORE_ECHELONS': 'shore-echelons',
    'SHORE_SEA_STATE': 'shore-sea-state', 'SHORE_SURFACE': 'shore-surface',
}.items():
    marker = f'/* {key}_SCENE */ null'
    if engine.count(marker) != 1:
        raise ValueError(f'Expected one scene marker: {marker}')
    engine = engine.replace(marker, json_data(SCENES / f'{scene}.json'))

start = 'const api={previewSceneGeometry,'
end = "if(typeof module!=='undefined')module.exports=api;"
prefix, marker, exports = engine.partition(start)
if not marker or start in exports or exports.count(end) != 1:
    raise ValueError('World engine browser API boundary changed')
engine = prefix + 'const api={' + browser_engine_api + '};\n' + exports[exports.index(end):]
# Shared scripts register browser globals in dependency order. Keep the
# CommonJS branches out of the page, including their service-side imports.
ui = CONSOLE / 'src'
shared = ';\n'.join((
    scripts(WORLD, """
        operating-power thermal materials relay rescue construction elevation surface-domain
        navigation sensors
    """),
    engine,
    scripts(WORLD, 'experiments reports/service-load-report recording-context'),
    scripts(ui, 'observer-access experiment-assets'),
    scripts(WORLD, 'replay reports/safety-report'),
    scripts(ui, 'catalog-handoff replay-files'),
    scripts(WORLD, 'delta reports/planner-report reports/policy-report reports/policy-trace reports/policy-rerun-report task-graph links'),
    scripts(WORLD / 'reports', 'system-report server-link-report server-risk-report roadblock-report'),
    scripts(ui, 'patrol-review'),
    scripts(WORLD / 'reports', 'sample-followup'),
    scripts(ui, 'agent-visual'),
    scripts(WORLD, 'scene-diagnostics scheduled-plan scheduled-audit'),
    scripts(WORLD / 'reports', """
        scheduled-policy-report relay-comparison server-relay-report control-events coordinator-report
        auction-comparison-report auction-trace fork-roadblock-report observation-report
    """),
))
shared = subprocess.check_output([*ESBUILD, '--define:module=undefined'], input=shared, cwd=ROOT, text=True)

licenses = [MODULES / name / 'LICENSE' for name in (
    'three', 'react', 'react-dom', '@phosphor-icons/react', 'fflate', '@noble/hashes', 'yaml', 'protobufjs'
)]
licenses.extend(sorted((MODULES / '@protobufjs').glob('*/LICENSE')))
licenses.extend(CONSOLE / 'assets/mission-control' / kit / 'LICENSE.txt'
                for kit in ('kenney-space-kit', 'kenney-pirate-kit'))
dist = CONSOLE / 'dist'
dist.mkdir(exist_ok=True)
with TemporaryDirectory(dir=dist) as directory:
    stage = Path(directory)
    subprocess.run(['node', CONSOLE / 'bundle.mjs', stage], cwd=ROOT, check=True)
    bundle = (stage / 'browser.js').read_text()
    # Publish content-addressed assets before index.html. Previous pages can
    # continue to fetch their own files during an atomic local rebuild.
    (dist / 'lunar').mkdir(exist_ok=True)
    for asset in (stage / 'lunar').iterdir():
        if not re.fullmatch(r'[A-Z0-9]{8}\.(glb|png)', asset.name):
            raise ValueError(f'Unexpected lunar asset: {asset.name}')
        asset.replace(dist / 'lunar' / asset.name)

policy = json.loads((EXAMPLES / 'policy-acceptance-public-codex.json').read_text())['example']
replacements = {
    'SHARED': shared,
    'BROWSER': '/*\n' + '\n\n'.join(p.read_text() for p in licenses) + '\n*/\n' + bundle,
    'POLICY_VALIDATION_EXAMPLE': json.dumps(policy).replace('<', '\\u003c').replace('>', '\\u003e').replace('&', '\\u0026'),
    'DEADLINE_SCENE': json_data(SCENES / 'priority-deadline-tradeoff.json'),
    'LAXITY_SCENE': json_data(SCENES / 'laxity-tradeoff.json'),
    'YAML_SCENE': json.dumps((SCENES / 'laxity-example.yaml').read_text()),
    'SCHEDULED_PLAN_EXAMPLE': json_data(EXAMPLES / 'park-disturbances.json'),
}


def insert(match):
    name = match[1]
    if name not in replacements:
        raise ValueError(f'Unknown or duplicate build marker: {name}')
    return re.sub(r'</script', r'<\\/script', replacements.pop(name), flags=re.IGNORECASE)


# Only scan the template. Inserted scripts and data may themselves contain markers.
html = re.sub(r'/\* ([A-Z0-9_]+) \*/', insert, (ui / 'app.html').read_text())
if replacements:
    raise ValueError(f'Missing build markers: {", ".join(replacements)}')

with NamedTemporaryFile(mode='w', encoding='utf-8', dir=dist, delete=False) as output:
    temporary_path = Path(output.name)
    try:
        output.write(html)
        output.close()
        temporary_path.chmod(0o644)
        temporary_path.replace(dist / 'index.html')
    finally:
        temporary_path.unlink(missing_ok=True)
