"""Run controlled link comparisons in separate local world-service sessions."""
import copy
import json
import sys

from comparison import (
    checked_base, comparison_parser, completed_pairs, fetch_scene, fixed_trial, request, run_group, runtime, source_hashes,
)
from planner_demo import SCENES
from system_compare import stats


def run_one(base,seed,policy,scene_id,scene,physics,max_ticks,capture):
    data = {'seed': seed, 'policy': policy, 'sceneId': scene_id, 'physicsMode': physics, 'dispatchMode': 'networked'}
    if scene is not None:
        data['scene'] = scene
    result, created, _ = fixed_trial(base, data, max_ticks, capture)
    result.update(scene=created['scene'], physicsMode=physics, dispatchMode='networked')
    return result


def summarize(pairs):
    groups=[]
    for condition in ('base','delay','loss'):
        runs, done, counts = run_group(pairs, condition)
        failures=lambda r,reason:sum(e.get('kind')=='dispatch_failed' and e.get('reason')==reason for e in r['events'])
        groups.append({'condition': condition, **counts,
                       'completionTicks':stats([r['metrics']['ticks'] for r in done]),
            'dispatchSent':stats([r['metrics']['dispatchSent'] for r in runs]),'dispatchFailed':stats([r['metrics']['dispatchFailed'] for r in runs]),
            'dropped':stats([failures(r,'dropped') for r in runs]),'expired':stats([failures(r,'expired') for r in runs]),'stale':stats([failures(r,'stale_observation') for r in runs])})
    paired={}
    for condition in ('delay','loss'):
        done = completed_pairs(pairs, 'base', condition)
        paired[condition]={'bothCompleted':len(done),'completionTickDifference':stats([p[condition]['metrics']['ticks']-p['base']['metrics']['ticks'] for p in done]),
            'dispatchFailureDifference':stats([p[condition]['metrics']['dispatchFailed']-p['base']['metrics']['dispatchFailed'] for p in pairs])}
    return groups,paired


def main():
    p = comparison_parser(__doc__)
    p.add_argument('--scene',choices=SCENES,default='industrial-park-parallel-v1')
    p.add_argument('--policy',choices=('nearest','battery'),default='nearest')
    p.add_argument('--delay',type=int,default=12)
    p.add_argument('--loss',type=float,default=.3)
    p.add_argument('--ttl',type=int,help='instruction TTL for all conditions')
    p.add_argument('--decision-max-age',type=int,help='decision observation age limit for all conditions')
    p.add_argument('--archive-condition',choices=('base','delay','loss'),default='base')
    a = p.parse_args()
    if not (1 <= a.delay <= 10000 and 0 <= a.loss <= 1) or any(
            v is not None and not 1 <= v <= 10000 for v in (a.ttl, a.decision_max_age)):
        p.error('invalid experiment parameters')
    base = checked_base(p, a)
    identity=runtime(base);scene=fetch_scene(base,a.scene);pairs=[]
    if a.ttl is not None: scene['communication']['ttl']=a.ttl
    if a.decision_max_age is not None: scene['communication']['decisionMaxAge']=a.decision_max_age
    if runtime(base)!=identity: raise RuntimeError('world service changed while loading scene')
    for seed in range(a.start_seed,a.start_seed+a.count):
        pair={'seed':seed}
        for condition in ('base','delay','loss'):
            print(f'seed {seed}: {condition}',file=sys.stderr,flush=True)
            variant=copy.deepcopy(scene)
            if variant is not None and condition=='delay': variant['communication']['delay']=a.delay
            if variant is not None and condition=='loss': variant['communication']['lossRate']=a.loss
            result=run_one(base,seed,a.policy,a.scene,variant,a.physics,a.max_ticks,seed==a.archive_seed and condition==a.archive_condition)
            if runtime(base)!=identity: raise RuntimeError('world service changed during comparison')
            pair[condition]=result
        pairs.append(pair)
    summary,paired=summarize(pairs)
    hashes = source_hashes('sdk/python/link_compare.py', 'sdk/python/system_compare.py')
    print(json.dumps({'format':'3dbox-server-link-comparison-v1','config':{'sceneId':a.scene,'scene':scene,'policy':a.policy,'physicsMode':a.physics,'dispatchMode':'networked','startSeed':a.start_seed,'count':a.count,'delay':a.delay,'lossRate':a.loss,'maxTicks':a.max_ticks,'ttlOverride':a.ttl,'decisionMaxAgeOverride':a.decision_max_age,'archiveSeed':a.archive_seed,'archiveCondition':a.archive_condition if a.archive_seed is not None else None},'serverRuntime':identity,'localSourceSha256':hashes,'summary':summary,'paired':paired,'pairs':pairs},ensure_ascii=False,separators=(',',':')))

if __name__=='__main__': main()
