#!/usr/bin/env python3
"""One-shot health / pre-deploy check. No credentials or state changes."""
import argparse
import concurrent.futures
import http.client
import json
import sys
import time
from urllib.parse import urlsplit


def probe(origin):
    started = time.monotonic()
    try:
        u = urlsplit(origin)
        port = u.port
    except ValueError:
        return {"ok": False, "error": "invalid_origin"}
    local = u.hostname in ("localhost", "127.0.0.1", "::1")
    if (not u.hostname or u.username is not None or u.path not in ("", "/") or u.query or u.fragment
            or (u.scheme != "https" and not (u.scheme == "http" and local))):
        return {"ok": False, "error": "invalid_origin"}
    client = http.client.HTTPSConnection if u.scheme == "https" else http.client.HTTPConnection
    connection = client(u.hostname, port, timeout=5)
    result = {"ok": False}
    try:
        connection.request("GET", "/control/world/health", headers={"Cache-Control": "no-cache"})
        response = connection.getresponse()
        result["status"] = response.status
        if response.status == 200:
            body = json.loads(response.read(1024 * 1024))
            instance = body["runtime"]["instanceId"]
            active = body["worldProcesses"]["active"]
            starting = body["worldProcesses"].get("starting", 0)
            training = body.get("trainingProcesses", {}).get("active", 0)
            admission = response.getheader("X-3DBox-Admission", "legacy")
            if (body["ok"] is True and isinstance(instance, str) and instance
                    and admission in ("open", "legacy", "drained", "busy")
                    and all(type(n) is int and n >= 0 for n in (active, starting, training))):
                result.update(ok=True, instance=instance, active=active, starting=starting,
                              training=training, admission=admission)
    except (OSError, http.client.HTTPException, ValueError, KeyError, TypeError, AttributeError) as exc:
        result["error"] = type(exc).__name__
    finally:
        connection.close()
        result["elapsed_ms"] = round(1000 * (time.monotonic() - started))
    return result


def counts():
    # A missing container, old binary or stale schema must not give a green light.
    if sys.stdin.isatty():
        raise ValueError("missing deployment-status output")
    data = json.loads(sys.stdin.read(4096))
    result = {field: data[field] for field in ("active_runs", "waiting_invitations", "runner_jobs")}
    if any(type(value) is not int or value < 0 for value in result.values()):
        raise ValueError("invalid deployment-status output")
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--local", default="http://127.0.0.1:8787", help="local Console origin")
    parser.add_argument("--public", required=True, help="public Console origin")
    parser.add_argument("--require-idle", action="store_true",
                        help="read deployment-status JSON on stdin and defer restart while in use")
    args = parser.parse_args()
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        local, public = pool.map(probe, (args.local, args.public))
    result = {"local": local, "public": public}
    state = "healthy"
    if not local["ok"]:
        state = "local_unavailable"
    elif not public["ok"]:
        state = "public_unavailable"
    elif local["instance"] != public["instance"]:
        state = "different_instances"
    elif args.require_idle:
        try:
            result["control"] = counts()
            if any(result["control"].values()) or any(
                    p["active"] or p["starting"] or p["training"] or p["admission"] == "busy"
                    for p in (local, public)):
                state = "busy"
        except (OSError, ValueError, KeyError, TypeError):
            state = "store_unavailable"
    for item in (local, public):
        item.pop("instance", None)
    print(json.dumps(dict(result, state=state)))
    return 0 if state == "healthy" else 2 if state == "busy" else 1


if __name__ == "__main__":
    raise SystemExit(main())
