"""Compare ground risk routing in paired fixed-step world-service sessions."""
import copy
import json
import sys

from comparison import (
    checked_base, comparison_parser, completed_pairs, fetch_scene, fixed_trial, run_group, runtime, source_hashes,
)
from system_compare import stats


def initial(world):
    return {'tick':world['tick'],'agents':[{k:a[k] for k in ('id','x','y','battery','status','disabled')} for a in world['agents']],
            'tasks':[{k:t[k] for k in ('id','status','assignee')} for t in world['tasks']]}


def run_one(base,seed,policy,scene,physics,max_ticks,fault_tick,capture):
    data = {'seed': seed, 'policy': policy, 'sceneId': scene['id'], 'scene': scene,
            'physicsMode': physics, 'dispatchMode': 'rule'}
    result, created, world = fixed_trial(base, data, max_ticks, capture, fault_tick)
    if world.get('riskMonitoringVersion') != 2:
        raise RuntimeError('world service lacks segment-based risk tracking')
    result.update(scene=created['scene'], physicsMode=physics, dispatchMode='rule',
                  initial=initial(created['world']), riskMonitoringVersion=world['riskMonitoringVersion'])
    return result


def summarize(pairs,scene,physics):
    groups=[];ids={'air':set(),'ground':set()}
    for a in scene['agents']:
        mobility=a.get('mobility','air' if a['role']=='drone' else 'ground')
        ids[mobility].update(a['role']+'-'+str(i) for i in range(1,a['count']+1))
    def entries(run,kind): return sum(e.get('kind')=='risk_zone_entered' and e.get('agentId') in ids[kind] for e in run['events'])
    for condition in ('monitor','avoid'):
        runs, done, counts = run_group(pairs, condition)
        groups.append({'condition': condition, **counts,
                       'faultsInjected':sum(r['faultInjected'] for r in runs),
            'groundEntries':stats([entries(r,'ground') for r in runs]),'airEntries':stats([entries(r,'air') for r in runs]),
            'completionTicks':stats([r['metrics']['ticks'] for r in done]),'distance':stats([r['metrics']['distance'] for r in runs]),
            'energyUsed':stats([r['metrics']['energyUsed'] for r in runs])})
    both = completed_pairs(pairs, 'monitor', 'avoid')
    paired={'bothCompleted':len(both),'tickDifference':stats([p['avoid']['metrics']['ticks']-p['monitor']['metrics']['ticks'] for p in both]),
        'groundEntryDifference':stats([entries(p['avoid'],'ground')-entries(p['monitor'],'ground') for p in pairs]),
        'airEntryDifference':stats([entries(p['avoid'],'air')-entries(p['monitor'],'air') for p in pairs]),
        'distanceDifference':stats([p['avoid']['metrics']['distance']-p['monitor']['metrics']['distance'] for p in pairs]),
        'energyDifference':stats([p['avoid']['metrics']['energyUsed']-p['monitor']['metrics']['energyUsed'] for p in pairs])}
    contacts=[stats([p[k]['metrics']['collisionContacts'] for p in pairs]) if physics=='rapier' else None for k in ('monitor','avoid')]
    return groups,paired,contacts


def main():
    p = comparison_parser(__doc__)
    p.add_argument('--policy',choices=('nearest','battery'),default='nearest')
    p.add_argument('--fault-tick',type=int,default=0)
    a = p.parse_args()
    if not 0 <= a.fault_tick <= a.max_ticks:
        p.error('invalid experiment parameters')
    base = checked_base(p, a)
    identity=runtime(base);scene=fetch_scene(base,'industrial-park-risk-detour-v1');pairs=[]
    if not scene.get('riskZones'): raise RuntimeError('risk scenario has no zones')
    for seed in range(a.start_seed,a.start_seed+a.count):
        pair={'seed':seed}
        for condition in ('monitor','avoid'):
            print(f'seed {seed}: {condition}',file=sys.stderr,flush=True);variant=copy.deepcopy(scene);variant['riskNavigation']=condition
            pair[condition]=run_one(base,seed,a.policy,variant,a.physics,a.max_ticks,a.fault_tick,seed==a.archive_seed)
            if runtime(base)!=identity: raise RuntimeError('world service changed during comparison')
        if pair['monitor']['initial']!=pair['avoid']['initial']: raise RuntimeError('paired initial states differ')
        pairs.append(pair)
    summary,paired,contacts=summarize(pairs,scene,a.physics)
    hashes = source_hashes('sdk/python/risk_compare.py', 'sdk/python/link_compare.py', 'sdk/python/system_compare.py')
    print(json.dumps({'format':'3dbox-server-risk-comparison-v1','config':{'sceneId':scene['id'],'scene':scene,'policy':a.policy,'physicsMode':a.physics,'dispatchMode':'rule','startSeed':a.start_seed,'count':a.count,'maxTicks':a.max_ticks,'faultTick':a.fault_tick or None,'archiveSeed':a.archive_seed},'serverRuntime':identity,'localSourceSha256':hashes,'summary':summary,'paired':paired,'contacts':contacts,'pairs':pairs},ensure_ascii=False,separators=(',',':')))

if __name__=='__main__': main()
