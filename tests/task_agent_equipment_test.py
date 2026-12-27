"""Check the worker's decisions across scoped observations at the same World tick."""
from contextlib import ExitStack, redirect_stdout
import io
import unittest
from unittest.mock import Mock, patch

import task_agent
from box_agent import AgentClient


class EquipmentWorkerTest(unittest.TestCase):
    def test_reassignment_while_stage_submission_is_in_flight(self):
        client = Mock(spec_set=AgentClient)
        task = {'id': 'repair-aux', 'status': 'active'}
        observation = {'tick': 7, 'done': False, 'executionMode': 'agent', 'actions': [],
                       'self': {'status': 'assigned', 'battery': 90, 'x': 32, 'y': 18}, 'assignedTasks': [task]}
        job = {'taskId': task['id'], 'stage': 'repair', 'objectId': 'equipment-aux', 'assignmentId': 10}
        offer = dict(job, operation='execute')
        replacement = dict(offer, assignmentId=12)
        client.equipment_commands.side_effect = [
            {'tick': 9, 'assignments': [], 'available': []},
            {'tick': 9, 'assignments': [dict(job, readiness='blocked')], 'available': []},
            {'tick': 9, 'assignments': [dict(job, readiness='busy')], 'available': []},
            {'tick': 9, 'assignments': [dict(job, readiness='ready')], 'available': [offer]},
            {'tick': 9, 'assignments': [dict(job, readiness='ready', assignmentId=12)], 'available': [replacement]},
        ]
        client.observe.side_effect = [observation] * 5 + [{'done': True}]
        client.execute_equipment.side_effect = [task_agent.SandboxError(409, 'assignment_changed'),
                                                {'action': {'status': 'pending'}}]
        with ExitStack() as stack:
            stack.enter_context(patch('box_agent.worker.AgentClient', return_value=client))
            stack.enter_context(patch.dict('os.environ', BOX_SESSION='test', BOX_AGENT='robot-2', BOX_TOKEN='test'))
            stack.enter_context(patch('sys.argv', ['task_agent', '--equipment-commands', '--lead-ticks', '1']))
            stack.enter_context(patch('time.sleep'))
            stack.enter_context(redirect_stdout(io.StringIO()))
            task_agent.main()
        first, second = client.execute_equipment.call_args_list
        self.assertNotEqual(first.args[0], second.args[0])
        self.assertEqual(first.args[1:], ('equipment-aux', 'repair', 10, 10, 50))
        self.assertEqual(second.args[1:], ('equipment-aux', 'repair', 12, 10, 50))
        self.assertEqual(second.kwargs, {'work_operation': None})
        client.move_to.assert_not_called()
        client.work_task.assert_not_called()
        client.execute_task.assert_not_called()


if __name__ == '__main__':
    unittest.main()
