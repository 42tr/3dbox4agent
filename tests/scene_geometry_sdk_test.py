"""Live geometry fences across real HTTP, gRPC JSON and typed observation clients."""
import json
import os
from urllib.request import Request, urlopen
from box_agent import AgentClient, CoordinatorClient, SandboxError
from box_agent.grpc_client import GrpcAgentClient, GrpcCoordinatorClient
from box_agent.typed_observation import decode
from grpc_gateway import create_server

base, sid, admin, token, coord = [os.environ[k] for k in ('URL', 'SID', 'ADMIN', 'TOKEN', 'COORD')]
server = create_server(base)
port = server.add_insecure_port('127.0.0.1:0')
server.start()
target = f'127.0.0.1:{port}'

def api(route, data=None):
    req = Request(base + '/sessions/' + sid + route, data=None if data is None else json.dumps(data).encode(), headers={'Content-Type':'application/json', 'Authorization':'Bearer '+admin})
    with urlopen(req) as response:
        return json.load(response)

def stale(call):
    try: call()
    except SandboxError as error: assert (error.status, error.code) == (409, 'geometry_revision_changed')
    else: raise AssertionError('mutation accepted without current geometry observation')

try:
    for index, transport in enumerate(('http', 'grpc-json', 'grpc-typed'), start=1):
        state = api('')
        q = {'requestId':'sdk-edit-'+str(index), 'expectedRevision':state['revision'], 'expectedGeometryRevision':index-1, 'operations':[{'op':'add' if index == 1 else 'replace', 'id':'box', 'obstacle':{'id':'box','x':40+index,'y':43,'w':5,'h':5,'height':4}}]}
        api('/scene-geometry', q)
        agent = AgentClient(sid, 'agent-rover', token, base) if transport == 'http' else GrpcAgentClient(sid, 'agent-rover', token, target)
        coordinator = CoordinatorClient(sid, coord, base) if transport == 'http' else GrpcCoordinatorClient(sid, coord, target)
        current = api('')['world']['tick']
        stale(lambda:agent.scan('sdk-stale-'+str(index),current+1,current+5))
        stale(lambda:coordinator.assign('coord-stale-'+str(index),'missing','agent-rover',current))
        if transport == 'grpc-typed':
            assert decode('AgentObservation',agent.observe_typed())['geometryRevision'] == index
            assert decode('CoordinatorObservation',coordinator.observe_typed())['geometryRevision'] == index
        else:
            assert agent.observe()['geometryRevision'] == index
            assert coordinator.observe()['geometryRevision'] == index
        result = agent.scan('sdk-fresh-'+str(index),current+1,current+5)
        assert result['action']['status'] == 'pending'
        agent.cancel_action('sdk-fresh-'+str(index))
        assert coordinator.assign('coord-fresh-'+str(index),'missing','agent-rover',current)['decision']['status'] == 'rejected'
        if transport != 'http':
            agent.close()
            coordinator.close()
    print('Geometry SDK: HTTP, gRPC JSON and typed reads acknowledge the current revision; stale mutations refuse and fresh mutations succeed')
finally:
    server.stop(0).wait()
