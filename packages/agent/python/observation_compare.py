"""Compare HTTP polling and scoped observation streams in separate paired runs."""
from comparison import completed_pairs, run_group, stats
from paired_runs import paired_parser, paired_runs, print_report


def log_evidence(run):
    logs=run.get('processLogs',[])
    return {'processes':len(logs),
            'connectedObserved':sum('观察流已连接' in x['output'] for x in logs),
            'fallbackObserved':sum('观察流已断开，改用 HTTP 观察' in x['output'] for x in logs),
            'truncatedLogs':sum(bool(x.get('truncated')) for x in logs)}


def summarize(pairs):
    groups=[]
    for mode in ('http','stream'):
        runs, done, counts = run_group(pairs, mode)
        measured=[r['observationTransportMetrics'] for r in runs if r.get('observationTransportMetrics') is not None]
        transport={'measuredRuns':len(measured)}
        for key in ('httpResponses','httpBodyBytes','streamMessages','streamPayloadBytes'):
            transport[key]=sum(t[role][key] for t in measured for role in ('agent','coordinator'))
        groups.append({'mode': mode, **counts,
                       'ticks':stats([r['metrics']['ticks'] for r in done]),
                       'elapsedSeconds':stats([r['elapsedSeconds'] for r in done]),
                       'transport':transport})
    complete = completed_pairs(pairs, 'http', 'stream')
    return groups,{'bothCompleted':len(complete),
                   'tickDifference':stats([p['stream']['metrics']['ticks']-p['http']['metrics']['ticks'] for p in complete]),
                   'elapsedDifference':stats([p['stream']['elapsedSeconds']-p['http']['elapsedSeconds'] for p in complete])}


def main():
    parser = paired_parser(__doc__, scene='industrial-park-parallel-v1', clock='step', speed=1)
    args = parser.parse_args()
    try:
        import box_agent.observation_reader  # noqa: F401
    except ImportError as error:
        parser.error(f'stream dependencies required: {error}')

    def annotate(mode, run):
        if run['config']['observationTransport'] != mode:
            raise RuntimeError('unexpected worker observation transport')
        run['streamEvidence'] = log_evidence(run)

    report = paired_runs(parser, args, {'http': [], 'stream': ['--observe-stream']}, annotate)
    print_report(report, '3dbox-observation-comparison-v1', summarize)


if __name__=='__main__':
    main()
