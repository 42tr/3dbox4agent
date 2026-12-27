"""Connections and scoped observations shared by the example worker processes."""
import argparse
from contextlib import contextmanager, ExitStack
import os

from .client import AgentClient, CoordinatorClient, SandboxError, CONTROL_HTTP_ORIGIN


def worker_parser(description):
    parser = argparse.ArgumentParser(description=description)
    parser.add_argument('--grpc-target', help='use a local gRPC adapter host:port for requests')
    parser.add_argument('--grpc-observe-stream', action='store_true', help='use scoped gRPC observations')
    parser.add_argument('--observe-stream', action='store_true', help='use scoped WebSocket observations')
    parser.add_argument('--poll', type=float, default=0.1, help='seconds between idle or rejected observations')
    return parser


@contextmanager
def worker(parser, args, *, coordinator=False):
    if args.grpc_observe_stream and (not args.grpc_target or args.observe_stream):
        parser.error('--grpc-observe-stream requires --grpc-target and cannot be combined with --observe-stream')

    session = os.environ['BOX_SESSION']
    token = os.environ['BOX_COORDINATOR_TOKEN' if coordinator else 'BOX_TOKEN']
    agent = None if coordinator else os.environ['BOX_AGENT']
    role = 'coordinator' if coordinator else 'agent'
    credentials = (session, token) if coordinator else (session, agent, token)
    with ExitStack() as stack:
        if args.grpc_target:
            from .grpc_client import GrpcAgentClient, GrpcCoordinatorClient
            client_type = GrpcCoordinatorClient if coordinator else GrpcAgentClient
            client = client_type(*credentials, args.grpc_target)
            stack.callback(client.close)
        else:
            client_type = CoordinatorClient if coordinator else AgentClient
            client = client_type(*credentials, os.environ.get('BOX_URL', CONTROL_HTTP_ORIGIN),
                                 run_id=os.environ.get('BOX_CONTROL_RUN_ID'))

        reader = client
        if args.grpc_observe_stream:
            from .grpc_observation_reader import GrpcObservationReader
            reader = stack.enter_context(GrpcObservationReader(client, session, token, agent, args.grpc_target, args.poll, role=role))
        elif args.observe_stream:
            from .observation_reader import ObservationReader
            url = os.environ.get('BOX_WORLD_URL', os.environ.get('BOX_URL', 'http://127.0.0.1:8787'))
            reader = stack.enter_context(ObservationReader(client, session, token, agent, url, args.poll, role=role))

        def observe():
            view = reader.observe()
            error = view.get('sessionError') or view.get('simulationError')
            if error in ('world_step_failed', 'journal_write_failed'):
                raise SandboxError(503, error)
            return view

        yield client, observe
