"""Compare supervised coordinator failure and control runs under paired seeds."""
import subprocess
import sys

from comparison import run_group, stats
from paired_runs import paired_parser, paired_runs, print_report


def recovery(run):
    events = run.get('controlEvents', [])
    detected = next((e for e in events if e.get('kind')=='coordinator_failure_detected'), None)
    reconfigured = next((e for e in events if e.get('kind')=='coordinator_shards_reassigned'), None)
    if not detected or not reconfigured:
        return {'detectedTick':detected['tick'] if detected else None, 'reconfiguredTick':None,
                'reconfigurationTicks':None, 'reconfigurationMs':None, 'firstAssignmentTick':None,
                'firstAssignmentDelayTicks':None, 'assignmentBasis':None}
    prior = set(reconfigured['priorDecisionIds']) if 'priorDecisionIds' in reconfigured else None
    candidates = [d for d in run['decisions'] if (prior is None or d.get('requestId') not in prior) and d.get('status')=='accepted'
                  and d.get('coordinatorId') in reconfigured['coordinatorIds']
                  and d.get('submittedTick',d.get('appliedTick',-1))>=reconfigured['tick']
                  and d.get('appliedTick',-1)>=reconfigured['tick']]
    first = min((d['appliedTick'] for d in candidates),default=None)
    return {'detectedTick':detected['tick'], 'reconfiguredTick':reconfigured['tick'],
            'reconfigurationTicks':reconfigured['tick']-detected['tick'],
            'reconfigurationMs':reconfigured.get('elapsedMs'), 'firstAssignmentTick':first,
            'firstAssignmentDelayTicks':first-detected['tick'] if first is not None else None,
            'assignmentBasis':'post_snapshot' if prior is not None else 'tick_only'}


def summarize(pairs):
    groups=[]
    for name in ('control','failure'):
        runs, done, counts = run_group(pairs, name)
        groups.append({'condition': name, **counts,
                       'completionTicks':stats([r['metrics']['ticks'] for r in done]),
                       'elapsedSeconds':stats([r['elapsedSeconds'] for r in done]),
                       'injected':sum(r['coordinatorFaultInjected'] for r in runs),
                       'reconfigured':sum(r['recovery']['reconfiguredTick'] is not None for r in runs),
                       'firstAssignmentObserved':sum(r['recovery']['firstAssignmentTick'] is not None for r in runs),
                       'postSnapshotMeasured':sum(r['recovery']['assignmentBasis']=='post_snapshot' for r in runs),
                       'reconfigurationTicks':stats([r['recovery']['reconfigurationTicks'] for r in runs if r['recovery']['reconfigurationTicks'] is not None]),
                       'reconfigurationMs':stats([r['recovery']['reconfigurationMs'] for r in runs if r['recovery']['reconfigurationMs'] is not None]),
                       'firstAssignmentDelayTicks':stats([r['recovery']['firstAssignmentDelayTicks'] for r in runs if r['recovery']['firstAssignmentDelayTicks'] is not None])})
    both=[p for p in pairs if p['control']['status']=='completed' and p['failure']['status']=='completed' and p['failure']['coordinatorFaultInjected']]
    return groups,{'bothCompletedAndInjected':len(both),
                   'tickDifference':stats([p['failure']['metrics']['ticks']-p['control']['metrics']['ticks'] for p in both]),
                   'elapsedDifference':stats([p['failure']['elapsedSeconds']-p['control']['elapsedSeconds'] for p in both])}


def main():
    parser = paired_parser(__doc__, scene='shore-coordination-v1', clock='realtime', speed=2)
    parser.add_argument('--coordinator-fault-tick', type=int, default=15)
    parser.add_argument('--reconfigure-delay-ms', type=int, default=300)
    args = parser.parse_args()
    if not 1 <= args.coordinator_fault_tick <= args.max_ticks or not 0 <= args.reconfigure_delay_ms <= 5000:
        parser.error('invalid timing')

    def annotate(condition, run):
        run['recovery'] = recovery(run)

    common = ['--coordinators', '2', '--reconfigure-delay-ms', str(args.reconfigure_delay_ms)]
    variants = {'control': common, 'failure': [*common, '--coordinator-fault-tick', str(args.coordinator_fault_tick)]}
    report = paired_runs(parser, args, variants, annotate)
    report['config'].update(coordinatorFaultTick=args.coordinator_fault_tick, reconfigureDelayMs=args.reconfigure_delay_ms)
    print_report(report, '3dbox-coordinator-recovery-comparison-v1', summarize)


if __name__=='__main__':
    try:main()
    except (OSError,RuntimeError,subprocess.TimeoutExpired) as error:
        print(f'comparison failed: {error}',file=sys.stderr)
        raise SystemExit(1)
