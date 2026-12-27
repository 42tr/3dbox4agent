"""Compare rule policies in separate fixed-step world-service sessions."""
import json
from math import sqrt
import sys

from comparison import (
    checked_base, comparison_parser, completed_pairs, fixed_trial, run_group, runtime, source_hashes,
)
from planner_demo import SCENES


# Keep the browser report's summation order for exact cross-runtime comparisons.
def stats(values):
    if not values: return {'n':0,'mean':None,'sd':None}
    average=sum(values)/len(values)
    return {'n':len(values),'mean':average,
            'sd':sqrt(sum((v-average)**2 for v in values)/(len(values)-1)) if len(values)>1 else 0}


def availability(run):
    activity=run['metrics'].get('activity')
    if activity is None: return None
    total=activity['available']+activity['unavailable']
    return activity['available']/total if total else None


def summarize(pairs):
    groups=[]
    for policy in ('nearest','battery'):
        runs, completed, counts = run_group(pairs, policy)
        measured=[r['metrics']['faultRecovery'] for r in runs if r['metrics'].get('faultRecovery') is not None]
        recovery=[record for item in measured for record in item['records']]
        boundaries=[r['metrics']['boundaryInterventions'] for r in runs if r.get('boundaryMonitoringVersion')==1 and type(r['metrics'].get('boundaryInterventions')) is int]
        depletions=[r['metrics']['energyDepletions'] for r in runs if type(r['metrics'].get('energyDepletions')) is int]
        risk=lambda version: [r['metrics']['riskZoneEntries'] for r in runs if r.get('riskMonitoringVersion')==version and r['metrics'].get('riskZoneEntries') is not None]
        unknown=[r['metrics']['riskZoneEntries'] for r in runs if r.get('riskMonitoringVersion') is None and r['metrics'].get('riskZoneEntries') is not None]
        groups.append({'policy':policy,'availability':stats([v for r in runs if (v:=availability(r)) is not None]),'risk':{'sampled':stats(risk(1)),'segments':stats(risk(2)),'unknown':stats(unknown),'unmeasured':sum(r['metrics'].get('riskZoneEntries') is None for r in runs)},'boundary':{'measuredRuns':len(boundaries),'interventionRuns':sum(v>0 for v in boundaries),'interventions':stats(boundaries)},'depletion':{'measuredRuns':len(depletions),'affectedRuns':sum(v>0 for v in depletions),'events':stats(depletions)},**counts,
                       'faultsAttempted':sum(r['faultAttempted'] for r in runs),
                       'faultsInjected':sum(r['faultInjected'] for r in runs),
                       'recovery':{'measuredRuns':len(measured),'faults':len(recovery),
                                   'reassigned':sum(x['assignedTick'] is not None for x in recovery),
                                   'started':sum(x['startedTick'] is not None for x in recovery),
                                   'assignmentDelay':stats([x['assignmentDelay'] for x in recovery if x['assignmentDelay'] is not None]),
                                   'startDelay':stats([x['startDelay'] for x in recovery if x['startDelay'] is not None])},
                       'completionTicks':stats([r['metrics']['ticks'] for r in completed]),
                       'energy':stats([r['metrics']['energyUsed'] for r in completed]),
                       'contacts':stats([r['metrics']['collisionContacts'] for r in runs]) if runs[0]['config']['physicsMode']=='rapier' else None})
    both = completed_pairs(pairs, 'nearest', 'battery')
    return groups,{'bothCompleted':len(both),
                   'tickDifference':stats([p['battery']['metrics']['ticks']-p['nearest']['metrics']['ticks'] for p in both]),
                   'energyDifference':stats([p['battery']['metrics']['energyUsed']-p['nearest']['metrics']['energyUsed'] for p in both]),
                   'availabilityDifference':stats([availability(p['battery'])-availability(p['nearest']) for p in pairs if availability(p['battery']) is not None and availability(p['nearest']) is not None]),
                   'boundaryDifference':stats([p['battery']['metrics']['boundaryInterventions']-p['nearest']['metrics']['boundaryInterventions'] for p in pairs if all(p[k].get('boundaryMonitoringVersion')==1 and type(p[k]['metrics'].get('boundaryInterventions')) is int for k in ('nearest','battery'))]),
                   'depletionDifference':stats([p['battery']['metrics']['energyDepletions']-p['nearest']['metrics']['energyDepletions'] for p in pairs if all(type(p[k]['metrics'].get('energyDepletions')) is int for k in ('nearest','battery'))]),
                   'riskDifferences':{name:stats([p['battery']['metrics']['riskZoneEntries']-p['nearest']['metrics']['riskZoneEntries'] for p in pairs if p['battery'].get('riskMonitoringVersion')==version and p['nearest'].get('riskMonitoringVersion')==version and p['battery']['metrics'].get('riskZoneEntries') is not None and p['nearest']['metrics'].get('riskZoneEntries') is not None]) for name,version in (('sampled',1),('segments',2))}}


def run_one(base, seed, policy, scene, mode, fault_tick, max_ticks, capture=False):
    data = {'seed': seed, 'policy': policy, 'sceneId': scene, 'physicsMode': mode, 'dispatchMode': 'rule'}
    result, created, world = fixed_trial(base, data, max_ticks, capture, fault_tick)
    result['config'] = {'sceneId': scene, 'physicsMode': mode, 'dispatchMode': 'rule',
                        'faultTick': fault_tick, 'maxTicks': max_ticks}
    result['faultReason'] = 'no_active_task' if result['faultAttempted'] and not result['faultInjected'] else None
    for key in ('boundaryMonitoringVersion', 'riskMonitoringVersion'):
        if world.get(key) is not None:
            result[key] = world[key]
    return result, created['scene']


def main():
    parser = comparison_parser(__doc__)
    parser.add_argument('--scene',choices=SCENES+('industrial-park-risk-v1',),default='industrial-park-parallel-v1')
    parser.add_argument('--fault-tick',type=int,default=3,help='0 disables fault injection')
    parser.add_argument('--archive-policy',choices=('nearest','battery'),default='nearest')
    args = parser.parse_args()
    if not 0 <= args.fault_tick <= args.max_ticks:
        parser.error('invalid count, seed or tick limits')
    base = checked_base(parser, args)
    server_runtime = runtime(base, timeout=5)
    pairs=[];actual_scene=None
    for seed in range(args.start_seed,args.start_seed+args.count):
        pair={'seed':seed}
        for policy in ('nearest','battery'):
            print(f'seed {seed}: {policy}',file=sys.stderr,flush=True)
            capture=seed==args.archive_seed and policy==args.archive_policy
            pair[policy],scene=run_one(base,seed,policy,args.scene,args.physics,args.fault_tick,args.max_ticks,capture)
            if runtime(base, timeout=5)!=server_runtime: raise SystemExit('world service changed during comparison')
            if actual_scene is not None and actual_scene!=scene: raise SystemExit('world service scene changed during comparison')
            actual_scene=scene
        pairs.append(pair)
    summary,paired=summarize(pairs)
    hashes = source_hashes('examples/scenes/shore-surface.json', 'examples/scenes/shore-sea-state.json', 'examples/scenes/shore-echelons.json',
                           'examples/scenes/shore-rescue.json', 'src/echelons.js', 'src/surface-domain.js',
                           'sdk/python/system_compare.py')
    print(json.dumps({'format':'3dbox-system-comparison-v1','config':{'count':args.count,'startSeed':args.start_seed,'sceneId':args.scene,'scene':actual_scene,'physicsMode':args.physics,'dispatchMode':'rule','faultTick':args.fault_tick,'maxTicks':args.max_ticks,'archiveSeed':args.archive_seed,'archivePolicy':args.archive_policy if args.archive_seed is not None else None},'serverRuntime':server_runtime,'localSourceSha256':hashes,'summary':summary,'paired':paired,'pairs':pairs},ensure_ascii=False,indent=None if args.archive_seed is not None else 2,separators=(',',':') if args.archive_seed is not None else None))


if __name__=='__main__':
    try:
        main()
    except RuntimeError as error:
        raise SystemExit(str(error)) from None
