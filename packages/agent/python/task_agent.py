"""Execute assigned tasks through a single scoped agent credential."""
import time
import uuid

from box_agent import SandboxError
from box_agent.worker import worker, worker_parser


PARK_EQUIPMENT_TASKS = {stage + suffix for stage in ('deliver', 'repair', 'verify')
                        for suffix in ('', '-aux')}


def garden_move(observation, task):
    """Explore by first visits, following our own tracks back at a dead end."""
    deltas = [(0, -1), (1, 0), (0, 1), (-1, 0)]
    position = observation['self']
    x, y = round(position['x']), round(position['y'])
    parent = {}
    for action in observation['actions']:
        direction = action.get('direction')
        if not direction or action['status'] != 'completed':
            continue
        angle = int(direction['bearingDeg'])
        dx, dy = deltas[angle // 90]
        start = direction['start']
        sx, sy = round(start['x']), round(start['y'])
        parent.setdefault((sx, sy), None)
        for step in range(12, int(direction['distanceM']) + 1, 12):
            parent.setdefault((sx + dx * step, sy + dy * step), (angle + 180) % 360)
    tx, ty = task['target']
    options = []
    for move in observation['moves']:
        if move['distanceM'] != 12:
            continue
        angle = int(move['bearingDeg'])
        dx, dy = deltas[angle // 90]
        point = (x + 12 * dx, y + 12 * dy)
        if point in parent and parent.get((x, y)) != angle:
            continue
        distance = (point[0] - tx) ** 2 + (point[1] - ty) ** 2
        options.append((point in parent, distance, angle))
    if not options:
        raise ValueError('no open garden passage or recorded return direction')
    _, _, angle = min(options)
    return angle, 12


def submit_equipment_step(client, task_id, request_id, lead_ticks):
    view = client.equipment_commands()
    job = next((j for j in view['assignments'] if j['taskId'] == task_id), None)
    if not job:
        return
    tick = view['tick'] + lead_ticks
    if job['readiness'] == 'out_of_reach':
        point = job.get('approachPoint', job.get('waypoint'))
        if point is None:
            return
        result = client.move_to(request_id, *point, tick, tick + 40)
        kind = '移动'
    elif job['readiness'] == 'ready':
        offer = next((c for c in view['available'] if c['taskId'] == task_id
                      and c['assignmentId'] == job['assignmentId']), None)
        if not offer:
            return
        result = client.execute_equipment(request_id, offer['objectId'], offer['stage'],
                                          offer['assignmentId'], tick, tick + 40,
                                          work_operation=offer.get('workOperation'))
        kind = '工单 ' + offer.get('workOperation', offer['stage'])
    else:
        return
    print(f"T+{view['tick']} 提交{kind} {task_id} 派工 #{job['assignmentId']}：{result['action']['status']}", flush=True)


def main():
    parser = worker_parser(__doc__)
    parser.add_argument('--equipment-commands', action='store_true', help='execute industrial park maintenance assignments through scoped HTTP equipment commands')
    parser.add_argument('--lead-ticks', type=int, default=10)
    parser.add_argument('--auto-rescue', action='store_true', help='approach locally observed faulted devices and perform configured mechanical resets')
    parser.add_argument('--rescue-search', action='store_true', help='with auto-rescue, search while idle using bounded own-sensor patrol moves')
    parser.add_argument('--auto-charge', action='store_true', help='request charging when idle at or below the threshold')
    parser.add_argument('--preempt-for-charge', action='store_true', help='pause own task action before charging when return energy is low')
    parser.add_argument('--auto-report-samples', action='store_true', help='report own collected samples and retry failed reports')
    parser.add_argument('--sample-report-attempts', type=int, default=3, help='maximum total attempts per sample (1–10)')
    parser.add_argument('--charge-threshold', type=float, default=5)
    parser.add_argument('--charge-reserve', type=float, default=3, help='extra energy above estimated return cost')
    args = parser.parse_args()
    if args.equipment_commands and args.grpc_target:
        parser.error('--equipment-commands requires HTTP agent requests')
    if args.rescue_search and not args.auto_rescue:
        parser.error('--rescue-search requires --auto-rescue')
    if not .01 <= args.poll <= 60 or not 1 <= args.lead_ticks <= 50 or not 1 <= args.charge_threshold < 80 or not 0 <= args.charge_reserve <= 50 or not 1 <= args.sample_report_attempts <= 10:
        parser.error('poll must be 0.01–60 seconds, lead-ticks 1–50, charge-threshold 1–79, and charge-reserve 0–50, and sample-report-attempts 1–10')
    if args.preempt_for_charge and not args.auto_charge:
        parser.error('--preempt-for-charge requires --auto-charge')
    from box_agent.rescue_policy import RescuePolicy
    rescue_policy = RescuePolicy(max(10,args.lead_ticks), search=args.rescue_search) if args.auto_rescue else None
    prefix = 'task-' + uuid.uuid4().hex
    sequence = 0
    last_attempt = None
    last_charge_attempt = None
    with worker(parser, args) as (client, observe):
        while True:
            observation = observe()
            if observation['done']:
                print('实验结束', flush=True)
                return
            self_state = observation['self']
            if rescue_policy and rescue_policy.step(client, observation):
                time.sleep(args.poll)
                continue
            if args.auto_report_samples and self_state['status'] != 'fault':
                for sample in observation.get('samples', []):
                    reports = [r for r in observation.get('sampleReports', []) if r['taskId'] == sample['taskId']]
                    if len(reports) >= args.sample_report_attempts or any(r['status'] in ('pending', 'delivered') for r in reports):
                        continue
                    sequence += 1
                    try:
                        result = client.report_sample(f'{prefix}-{sequence}', sample['taskId'])
                    except SandboxError as error:
                        if error.status == 409 and error.code in ('sample_already_reported', 'world_finished', 'agent_unavailable', 'geometry_revision_changed'):
                            break
                        raise
                    print(f"T+{observation['tick']} 提交采样报告 {sample['taskId']}（第 {len(reports)+1} 次）：{result['report']['status']}", flush=True)
                    break
            live_actions = [a for a in observation['actions'] if a['status'] in ('pending','accepted')]
            pending = bool(live_actions)
            tasks = [task for task in observation['assignedTasks'] if task['status']=='active']
            estimate = self_state.get('returnEnergyEstimate')
            limit = min(79, max(args.charge_threshold, estimate + args.charge_reserve + self_state.get('operatingEnergyPerTick', 0) * args.lead_ticks if estimate is not None else 0))
            if self_state['battery'] > limit:
                last_charge_attempt = None
            attempt = (self_state['battery'], self_state['x'], self_state['y'])
            if args.auto_charge and args.preempt_for_charge and tasks and estimate is not None and estimate < self_state['battery'] <= limit and attempt != last_charge_attempt:
                task_ids = {task['id'] for task in tasks}
                action = next((a for a in live_actions if
                               (a['type'] in ('execute_task','work_task') and a.get('taskId') in task_ids) or
                               (a['type']=='move' and (a.get('resumeTaskId') in task_ids or
                                                       a['status']=='pending' and self_state['status']=='assigned'))), None)
                if action:
                    try:
                        client.cancel_action(action['requestId'])
                    except SandboxError as error:
                        if error.status == 409 and error.code in ('action_not_cancellable','action_not_found','world_finished','action_state_conflict'):
                            time.sleep(args.poll)
                            continue
                        raise
                    print(f"T+{observation['tick']} 暂停任务动作以补能", flush=True)
                    time.sleep(args.poll)
                    continue
            if args.auto_charge and not observation.get('directionOnly') and self_state['status'] in ('idle','assigned') and 0 < self_state['battery'] <= limit and not pending:
                attempt = (self_state['battery'], self_state['x'], self_state['y'])
                if attempt != last_charge_attempt:
                    sequence += 1
                    tick = observation['tick'] + args.lead_ticks
                    try:
                        result = client.charge(f'{prefix}-{sequence}', tick, tick+40)
                    except SandboxError as error:
                        if error.status == 409 and error.code in ('invalid_schedule', 'world_finished', 'geometry_revision_changed'):
                            time.sleep(args.poll)
                            continue
                        raise
                    last_charge_attempt = attempt
                    print(f"T+{observation['tick']} 提交自主补能：{result['action']['status']}", flush=True)
                    time.sleep(args.poll)
                    continue
            if self_state['status'] == 'assigned' and tasks and not pending:
                task = tasks[0]
                attempt = (task['id'], observation['tick'], task.get('phase'))
                if args.equipment_commands and task['id'] in PARK_EQUIPMENT_TASKS:
                    sequence += 1
                    try:
                        submit_equipment_step(client, task['id'], f'{prefix}-{sequence}', args.lead_ticks)
                    except SandboxError as error:
                        if error.status != 409 or error.code not in (
                            'geometry_revision_changed', 'invalid_schedule', 'world_finished', 'task_not_assigned', 'assignment_changed',
                            'operation_out_of_order', 'task_execution_busy', 'out_of_reach',
                            'agent_unavailable', 'part_unavailable', 'anomaly_unconfirmed',
                        ):
                            raise
                elif attempt != last_attempt:
                    sequence += 1
                    last_attempt = attempt
                    tick = observation['tick'] + args.lead_ticks
                    request_id = f'{prefix}-{sequence}'
                    try:
                        if observation.get('executionMode') == 'primitive':
                            if task['withinReach']:
                                result = client.work_task(request_id,task['id'],tick,tick+40)
                                kind = '作业'
                            elif observation.get('directionOnly'):
                                angle, distance = garden_move(observation, task)
                                result = client.move_direction(request_id,angle,distance,tick,tick+40)
                                kind = '定向移动'
                            elif task.get('approachPoint', task.get('waypoint')):
                                x,y = task.get('approachPoint', task.get('waypoint'))
                                result = client.move_to(request_id,x,y,tick,tick+40)
                                kind = '移动'
                            else:
                                time.sleep(args.poll)
                                continue
                        else:
                            result = client.execute_task(request_id,task['id'],tick,tick+40)
                            kind = '任务'
                    except SandboxError as error:
                        if error.status == 409 and error.code in ('invalid_schedule', 'world_finished', 'geometry_revision_changed'):
                            time.sleep(args.poll)
                            continue
                        raise
                    print(f"T+{observation['tick']} 提交{kind} {task['id']}：{result['action']['status']}",flush=True)
            time.sleep(args.poll)


if __name__ == '__main__':
    try:
        main()
    except (KeyError, ValueError, SandboxError) as error:
        raise SystemExit(f'单体客户端停止：{error}')
