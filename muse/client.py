#!/usr/bin/env python3
"""Stdio MCP client for e-Kinerja BKN.

By default this spawns `bin/vm_server.py`, the VM adapter that exposes the
same eight MCP tools as the upstream repo while authenticating through
Muse's Secure Vault surrogate. Set EKINERJA_MCP_SERVER=repo to spawn the
upstream `node index.js` instead (the Dia/macOS path). No raw credential is
passed to either child through argv, env vars, or argument files.

Usage:
  python3 client.py list-tools
  python3 client.py call-tool --name ekinerja_status --arguments-file args.json
Arguments files must not contain credentials (no token in them).
"""
import argparse
import json
import os
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REPO_SERVER = os.path.join(ROOT, "index.js")
VM_SERVER = os.path.join(ROOT, "bin", "vm_server.py")

ALLOWED_TOOLS = {
    "ekinerja_status",
    "ekinerja_set_token",
    "ekinerja_list_skp",
    "ekinerja_list_rhk",
    "ekinerja_list_renaksi",
    "ekinerja_get_daily_activities",
    "ekinerja_add_daily_activity",
    "ekinerja_delete_daily_activity",
}


def rpc(proc, msg):
    proc.stdin.write(json.dumps(msg) + "\n")
    proc.stdin.flush()
    line = proc.stdout.readline()
    if not line:
        raise RuntimeError("server closed stdout with no reply")
    return json.loads(line)


def run_session(calls):
    command = (
        ["node", REPO_SERVER]
        if os.environ.get("EKINERJA_MCP_SERVER") == "repo"
        else [sys.executable, VM_SERVER]
    )
    proc = subprocess.Popen(
        command,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        init = rpc(proc, {
            "jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": {"name": "muse-ekinerja-client", "version": "1.0.0"},
            },
        })
        if "error" in init:
            raise RuntimeError(f"initialize failed: {init['error']}")
        # notification: no reply is ever sent, so write it without reading
        proc.stdin.write(json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}) + "\n")
        proc.stdin.flush()
        results = []
        for i, msg in enumerate(calls, start=2):
            msg = dict(msg, id=i)
            resp = rpc(proc, msg)
            if "error" in resp:
                raise RuntimeError(f"JSON-RPC error: {resp['error']}")
            results.append(resp.get("result"))
        return results
    finally:
        try:
            proc.stdin.close()
        except BrokenPipeError:
            pass
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("list-tools")
    call = sub.add_parser("call-tool")
    call.add_argument("--name", required=True)
    call.add_argument("--arguments-file", required=True)
    a = ap.parse_args()

    if a.cmd == "list-tools":
        (result,) = run_session([{"jsonrpc": "2.0", "method": "tools/list", "params": {}}])
        print(json.dumps(result, indent=2, ensure_ascii=False))
        return 0

    if a.name not in ALLOWED_TOOLS:
        print(f"tool not allowed: {a.name}", file=sys.stderr)
        return 2
    args = json.load(open(a.arguments_file, encoding="utf-8"))
    if "token" in args:
        print("refusing: token must not be passed in an arguments file", file=sys.stderr)
        return 2
    (result,) = run_session([{
        "jsonrpc": "2.0", "method": "tools/call",
        "params": {"name": a.name, "arguments": args},
    }])
    print(json.dumps(result, indent=2, ensure_ascii=False))
    if result.get("isError"):
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
