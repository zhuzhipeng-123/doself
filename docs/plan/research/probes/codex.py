"""Verify the local app-server handshake without starting a model turn."""

import argparse
import hashlib
import json
import os
from pathlib import Path
from queue import Empty, Queue
import subprocess
import tempfile
from threading import Thread
from time import monotonic


def read_initialize_response(lines, request_id, timeout):
    deadline = monotonic() + timeout
    while monotonic() < deadline:
        try:
            line = lines.get(timeout=max(0, deadline - monotonic()))
        except Empty:
            break
        if line is None:
            raise RuntimeError("Codex app-server closed stdout before replying to initialize")
        if not line.lstrip().startswith(b"{"):
            continue
        frame = json.loads(line)
        if frame.get("id") == request_id:
            if "result" not in frame:
                raise RuntimeError(f"Codex initialize failed: {frame.get('error')!r}")
            return frame["result"]
    raise TimeoutError("Codex app-server did not reply to initialize in time")


def initialize(command, request_id, fixture, work, env):
    lines = Queue()
    with (work / "server.stderr").open("wb") as stderr, subprocess.Popen(
        [*command, "app-server", "--listen", "stdio://"], stdin=subprocess.PIPE,
        stdout=subprocess.PIPE, stderr=stderr, env=env, cwd=work,
    ) as server:
        def read_stdout():
            try:
                for line in server.stdout:
                    lines.put(line)
            finally:
                lines.put(None)

        reader = Thread(target=read_stdout, daemon=True)
        reader.start()
        try:
            server.stdin.write(fixture)
            server.stdin.flush()
            # Closing stdin before the reply lets the Windows app-server go away mid-request.
            response = read_initialize_response(lines, request_id, timeout=30)
        finally:
            server.stdin.close()
            try:
                exit_code = server.wait(timeout=5)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait(timeout=5)
                raise
            finally:
                reader.join(timeout=1)
    if exit_code:
        raise RuntimeError(f"Codex app-server exited with {exit_code}; see {work / 'server.stderr'}")
    return response, exit_code


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cli", type=Path, default=Path(os.environ["APPDATA"]) /
                        "npm/node_modules/@openai/codex/bin/codex.js")
    args = parser.parse_args()
    cli = args.cli.resolve(strict=True)
    command = ["node", str(cli)] if cli.suffix == ".js" else [str(cli)]
    repo = next(p for p in Path(__file__).resolve().parents if (p / ".git").exists())
    parent = repo / ".research/probes/codex"
    parent.mkdir(parents=True, exist_ok=True)
    work = Path(tempfile.mkdtemp(prefix="probe-", dir=parent))
    env = {key: os.environ[key] for key in
           ("PATH", "SystemRoot", "TEMP", "TMP", "LOCALAPPDATA", "APPDATA", "COMSPEC", "PATHEXT")
           if key in os.environ}
    home = work / "home"
    home.mkdir()
    # Bind the vendor's home variable without affecting the parent process.
    env["CODEX" + "_HOME"] = str(home)
    env["USERPROFILE"] = str(work)
    version = subprocess.check_output([*command, "--version"], env=env, cwd=work,
                                      text=True, encoding="utf-8", timeout=20).strip()
    if version != "codex-cli 0.130.0":
        raise SystemExit(f"INCOMPATIBLE: {version}")

    request = {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
        "clientInfo": {"name": "doself-probe", "version": "1.0"}
    }}
    fixture = (json.dumps(request) + "\n").encode()
    (work / "initialize.jsonl").write_bytes(fixture)
    response, exit_code = initialize(command, request["id"], fixture, work, env)
    handshake = {key: response[key] for key in ("userAgent", "platformFamily", "platformOs")}
    assert all(isinstance(value, str) and value for value in handshake.values())
    schema = work / "schema"
    subprocess.run([*command, "app-server", "generate-json-schema", "--out", str(schema)],
                   env=env, cwd=work, timeout=30, capture_output=True, check=True)
    files = sorted(file.relative_to(schema).as_posix() for file in schema.rglob("*.json"))
    assert {"v2/ThreadResumeParams.json", "v2/ThreadTokenUsageUpdatedNotification.json"} <= set(files)
    evidence = {"version": version, "cli": str(cli), "exitCode": exit_code,
                "fixtureSha256": hashlib.sha256(fixture).hexdigest(), "handshake": handshake,
                "schemaCount": len(files), "modelTurns": 0}
    (work / "evidence.json").write_text(json.dumps(evidence, indent=2), encoding="utf-8")
    print(json.dumps(evidence))
    print(f"Evidence directory: {work}")


if __name__ == "__main__":
    main()
