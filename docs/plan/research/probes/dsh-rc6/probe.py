"""Run two local rc.6 processes, with fixture-only providers and isolated homes."""
import argparse
import json
import os
import secrets
import shutil
import subprocess
import tempfile
from pathlib import Path

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--edit", action="store_true", help="Also verify a native file edit against a host-side assertion")
args = parser.parse_args()
root = Path(__file__).resolve().parent
repo = next(p for p in root.parents if (p / ".git").exists())
outdir = repo / ".research/probes/dsh-rc6"
outdir.mkdir(parents=True, exist_ok=True)
run = Path(tempfile.mkdtemp(prefix="probe-", dir=outdir))
home = run / "home"
work = run / "work"
work.mkdir()
nonce = f"evidence-{secrets.token_hex(8)}"
fixture = work / "fixture.txt"
fixture.write_text(f"{nonce}\nlimit=8" if args.edit else nonce, encoding="utf-8")
profile = home / "profiles" / "evidence"
plugin = profile / "node_modules" / "fixture-runner"
plugin.mkdir(parents=True)
(plugin / "package.json").write_text(json.dumps({"name": "fixture-runner", "type": "module", "main": "runner.mjs"}))
shutil.copy2(root / "runner.mjs", plugin / "runner.mjs")
(profile / "package.json").write_text(json.dumps({"name": "evidence", "private": True, "dsh": {"profile": {"bundles": ["@deepseek-ai/dsh-base"]}}}))
disabled = ("hmr", "llm-deepseek", "llm-pi-ai", "session-title-llm", "session-telemetry-otel")
(profile / "cordis.patch.yml").write_text("".join(f"- id: {name}\n  disabled: true\n" for name in disabled) +
    "- insert:\n    - id: fixture-runner\n      name: fixture-runner\n")

env = {k: os.environ[k] for k in ("PATH", "SystemRoot", "TEMP", "TMP", "LOCALAPPDATA", "APPDATA", "COMSPEC", "PATHEXT") if k in os.environ}
env.update(DSH_HOME=str(home), PROBE_SESSION="evidence-session", PROBE_NONCE=nonce, USERPROFILE=str(run))
if args.edit:
    env["PROBE_EDIT"] = "1"
    expected = f"{nonce}\nlimit=5"
    check = ["node", "-e",
             "const fs=require('node:fs');const actual=fs.readFileSync(process.argv[1],'utf8').replaceAll('\\r\\n','\\n');"
             "process.exit(actual===process.argv[2]?0:3)", str(fixture), expected]
    assert subprocess.run(check, env=env, timeout=10).returncode == 3
cli = Path(os.environ.get("PROBE_DSH_DIR", Path(os.environ["APPDATA"]) / "npm/node_modules/@deepseek-ai/dsh"))
assert json.loads((cli / "package.json").read_text(encoding="utf-8"))["version"] == "0.1.0-rc.6"
for action in ("create", "resume"):
    env["PROBE_ACTION"] = action
    out = run / f"{action}.stdout"
    err = run / f"{action}.stderr"
    with out.open("wb") as stdout, err.open("wb") as stderr:
        result = subprocess.run(["node", str(cli / "lib/bin.js"), "--profile", "evidence"],
                                env=env, cwd=work, stdout=stdout, stderr=stderr, timeout=35)
    if result.returncode:
        raise RuntimeError(f"{action} failed. Inspect {err} and {out}")
    frames = [json.loads(l) for l in out.read_text(encoding="utf-8").splitlines() if l.startswith('{"fixture":true')]
    assert frames[-1]["result"] == ("created" if action == "create" else "resumed"), frames[-1:]
    if args.edit:
        subprocess.run(check, env=env, timeout=10, check=True)
    print(json.dumps(frames[-1]), flush=True)
print(f"Evidence directory: {run}")
if args.edit:
    print("Host-side content assertion: failed before edit, passed after edit and resume")
