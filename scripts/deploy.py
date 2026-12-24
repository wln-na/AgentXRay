#!/usr/bin/env python3
"""Deploy the current runtime to local/dev-box releases using their existing service managers."""

import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import plistlib
import shlex
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.parse
import urllib.request


def run(args: list[str], **kwargs) -> str:
    return subprocess.check_output(args, text=True, **kwargs).strip()


def digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def runtime_files(root: Path) -> list[Path]:
    names = ["server.js", "package.json", "package-lock.json", "LICENSE"]
    names += [
        "scripts/deploy.py",
        "scripts/doubao_indexeddb_import.py",
        "scripts/install-workbuddy.js",
        "scripts/agentxray-mcp.mjs",
        "scripts/install-workbuddy-mcp.js",
        "scripts/install-workbuddy-mcp.js",
    ]
    files = [root / name for name in names]
    for directory in ["bin", "lib", "public", "frontend/dist"]:
        files.extend(path for path in (root / directory).rglob("*") if path.is_file())
    result = []
    for path in sorted(set(files)):
        relative = path.relative_to(root)
        if any(part.startswith(".") for part in relative.parts):
            continue
        if path.is_symlink() or not path.is_file():
            raise ValueError(f"Runtime file missing or symlinked: {relative}")
        if path.suffix in {".env", ".pem", ".key", ".sqlite", ".log"}:
            raise ValueError(f"Unexpected runtime file: {relative}")
        result.append(path)
    if not (root / "frontend/dist/index.html").is_file():
        raise ValueError("Build the UI with npm run build:ui before deployment")
    return result


def prepare(root: Path, output: Path) -> Path:
    files = runtime_files(root)
    checksums = {str(path.relative_to(root)): digest(path) for path in files}
    build = hashlib.sha256(json.dumps(checksums, sort_keys=True).encode()).hexdigest()[:12]
    manifest = {
        "build": build,
        "sourceCommit": run(["git", "rev-parse", "HEAD"], cwd=root),
        "sourceDirty": bool(run(["git", "status", "--porcelain"], cwd=root)),
        "files": checksums,
    }
    output.mkdir(parents=True, exist_ok=True)
    archive = output / f"agentxray-{build}.tar.gz"
    with tarfile.open(archive, "w:gz") as bundle:
        for path in files:
            bundle.add(path, arcname=str(path.relative_to(root)), recursive=False)
        data = json.dumps(manifest, indent=2).encode() + b"\n"
        import io

        info = tarfile.TarInfo("DEPLOYMENT.json")
        info.size = len(data)
        info.mode = 0o600
        bundle.addfile(info, io.BytesIO(data))
    return archive


def extract(archive: Path, destination: Path) -> dict:
    with tarfile.open(archive, "r:gz") as bundle:
        members = bundle.getmembers()
        if len({member.name for member in members}) != len(members):
            raise ValueError("Duplicate deployment archive member")
        for member in members:
            path = Path(member.name)
            if not member.isfile() or path.is_absolute() or ".." in path.parts:
                raise ValueError("Unsafe deployment archive member")
        for member in members:
            path = destination / member.name
            path.parent.mkdir(parents=True, exist_ok=True)
            with bundle.extractfile(member) as source, path.open("wb") as target:
                shutil.copyfileobj(source, target)
            path.chmod(member.mode & 0o755)
    manifest = json.loads((destination / "DEPLOYMENT.json").read_text())
    if set(manifest["files"]) != {member.name for member in members} - {"DEPLOYMENT.json"}:
        raise ValueError("Deployment manifest does not match archive members")
    for name, expected in manifest["files"].items():
        if digest(destination / name) != expected:
            raise ValueError(f"Checksum mismatch: {name}")
    return manifest


def atomic_write(path: Path, value: bytes, mode: int) -> None:
    descriptor, temporary = tempfile.mkstemp(prefix=path.name + ".", dir=path.parent)
    try:
        with os.fdopen(descriptor, "wb") as stream:
            stream.write(value)
        os.chmod(temporary, mode)
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


def get_json(path: str) -> dict:
    with urllib.request.urlopen("http://127.0.0.1:3800" + path, timeout=3) as response:
        return json.load(response)


def ready(previous_boot: str | None) -> dict:
    deadline = time.monotonic() + 35
    while time.monotonic() < deadline:
        try:
            health = get_json("/health")
            version = get_json("/api/version")
            if health.get("ok") and version.get("bootId") != previous_boot:
                return {"health": health, "bootId": version["bootId"]}
        except (OSError, ValueError):
            pass
        time.sleep(0.25)
    raise RuntimeError("Service did not become healthy with a new boot ID")


def verify_synthetic() -> None:
    state = Path.home() / ".local/share/agentxray"
    state.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".synthetic-check-", dir=state) as temporary:
        projects = Path(temporary) / "projects"
        project = projects / "synthetic-project"
        project.mkdir(parents=True)
        records = [
            ("question", "user", "Synthetic question", False),
            ("meta", "user", "Synthetic instructions", True),
            ("answer", "assistant", "Synthetic answer", False),
        ]
        rows = [
            {
                "type": role, "uuid": name, "sessionId": "deployment-check",
                "cwd": "/fixtures/project", "timestamp": "2026-01-01T00:00:00Z",
                "isMeta": meta,
                "message": {"role": role, "content": [{"type": "text", "text": text}]},
            }
            for name, role, text, meta in records
        ]
        (project / "deployment-check.jsonl").write_text("\n".join(map(json.dumps, rows)) + "\n")
        query = urllib.parse.urlencode({"dir": str(projects)})
        messages = get_json("/api/claude-code/sessions/deployment-check/full?" + query)["messages"]
        if len(messages) != 3 or messages[1].get("injected") is not True:
            raise RuntimeError("Running service failed the synthetic Claude injection check")
        if messages[0].get("injected") or messages[2].get("injected"):
            raise RuntimeError("Running service marked a non-meta record as injected")


def install_release(archive: Path, feishu_runtime_mode: str | None = None) -> None:
    if feishu_runtime_mode not in {None, "local", "always-on"}:
        raise ValueError("feishu_runtime_mode must be local or always-on")
    home = Path.home()
    state = home / ".local/share/agentxray"
    releases = state / "releases"
    releases.mkdir(parents=True, exist_ok=True)
    mac = sys.platform == "darwin"
    service_name = (
        "Library/LaunchAgents/com.agentxray.server.plist" if mac
        else ".config/systemd/user/agentxray.service"
    )
    service = home / service_name
    original = service.read_bytes()
    mode = service.stat().st_mode & 0o777
    previous_boot = get_json("/api/version")["bootId"]
    if mac:
        settings = plistlib.loads(original)
        previous = Path(settings["WorkingDirectory"])
        node = settings["ProgramArguments"][0]
    else:
        lines = original.decode().splitlines()
        values = dict(line.split("=", 1) for line in lines if "=" in line)
        previous = Path(values["WorkingDirectory"])
        node = shlex.split(values["ExecStart"])[0]
    with tempfile.TemporaryDirectory(prefix=".prepare-", dir=releases) as temporary:
        staged = Path(temporary)
        manifest = extract(archive, staged)
        release = releases / (time.strftime("%Y%m%d-") + manifest["build"])
        if release.exists():
            for name, expected in manifest["files"].items():
                if digest(release / name) != expected:
                    raise RuntimeError(f"Existing release checksum mismatch: {name}")
        else:
            if digest(previous / "package-lock.json") == digest(staged / "package-lock.json"):
                shutil.copytree(previous / "node_modules", staged / "node_modules", symlinks=True)
            else:
                # A runtime dependency may have been added since the last release.
                # Install from the staged lockfile instead of copying an incomplete
                # dependency tree from the previous release.
                run([node, "-v"], cwd=staged)
                run(["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"], cwd=staged)
            run([node, "--check", "server.js"], cwd=staged)
            probe = (
                "const m=require('./lib/platforms/claude').normalizeClaudeCodeRecord("
                "{type:'user',isMeta:true,message:{content:'fixture'}});"
                "if(m.injected!==true)process.exit(1)"
            )
            run([node, "-e", probe], cwd=staged)
            shutil.move(str(staged), release)
    backups = state / "service-backups"
    backups.mkdir(exist_ok=True)
    backup = backups / (time.strftime("%Y%m%d-%H%M%S-") + manifest["build"] + service.suffix)
    backup.write_bytes(original)
    backup.chmod(0o600)
    if mac:
        settings["WorkingDirectory"] = str(release)
        settings["ProgramArguments"] = [node, str(release / "server.js")]
        if feishu_runtime_mode:
            environment = dict(settings.get("EnvironmentVariables", {}))
            environment["AXR_FEISHU_RUNTIME_MODE"] = feishu_runtime_mode
            settings["EnvironmentVariables"] = environment
        updated = plistlib.dumps(settings)
    else:
        updated_lines = []
        runtime_line_written = False
        for line in lines:
            if line.startswith("WorkingDirectory="):
                line = "WorkingDirectory=" + str(release)
            elif line.startswith("ExecStart="):
                line = 'ExecStart="' + node + '" "' + str(release / "server.js") + '"'
            elif line.startswith("Environment=AXR_FEISHU_RUNTIME_MODE=") and feishu_runtime_mode:
                line = "Environment=AXR_FEISHU_RUNTIME_MODE=" + feishu_runtime_mode
                runtime_line_written = True
            updated_lines.append(line)
        if feishu_runtime_mode and not runtime_line_written:
            updated_lines.append("Environment=AXR_FEISHU_RUNTIME_MODE=" + feishu_runtime_mode)
        updated = "\n".join(updated_lines).encode() + b"\n"

    def restart() -> None:
        if mac:
            domain = f"gui/{os.getuid()}"
            try:
                run(["launchctl", "bootout", domain + "/" + settings["Label"]])
            except subprocess.CalledProcessError:
                # A failed bootstrap can leave no loaded job during rollback.
                pass
            deadline = time.monotonic() + 10
            while True:
                try:
                    run(["launchctl", "bootstrap", domain, str(service)])
                    break
                except subprocess.CalledProcessError as error:
                    if error.returncode != 5 or time.monotonic() >= deadline:
                        raise
                    # launchd can acknowledge bootout before unloading is complete.
                    time.sleep(0.25)
        else:
            run(["systemctl", "--user", "daemon-reload"])
            run(["systemctl", "--user", "restart", "agentxray.service"])

    try:
        atomic_write(service, updated, mode)
        restart()
        result = ready(previous_boot)
        verify_synthetic()
        with urllib.request.urlopen("http://127.0.0.1:3800/", timeout=5) as response:
            served_hash = hashlib.sha256(response.read()).hexdigest()
            if served_hash != digest(release / "frontend/dist/index.html"):
                raise RuntimeError("Served frontend does not match the release")
    except Exception:
        atomic_write(service, original, mode)
        restart()
        ready(None)
        print("Deployment failed; restored the previous service configuration", file=sys.stderr)
        raise
    print(json.dumps({
        "build": manifest["build"], "commit": manifest["sourceCommit"],
        "sourceDirty": manifest["sourceDirty"], "release": str(release),
        "previous": str(previous), "bootId": result["bootId"],
        "healthy": True, "syntheticClaudeCheck": True,
    }))


def install(archive: Path, feishu_runtime_mode: str | None = None) -> None:
    state = Path.home() / ".local/share/agentxray"
    state.mkdir(parents=True, exist_ok=True)
    with (state / ".deploy.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        install_release(archive, feishu_runtime_mode)


def main() -> None:
    parser = argparse.ArgumentParser(
        description=__doc__,
        epilog=("Example: python3 scripts/deploy.py --target both. "
                "Requires a built UI, Python 3.10+, and existing services with unchanged locks. "
                "Archives contain runtime files only; old releases and service backups are kept."),
    )
    parser.add_argument("--target", choices=["local", "dev-box", "both"])
    parser.add_argument("--prepare-only", action="store_true")
    parser.add_argument("--install", type=Path, help=argparse.SUPPRESS)
    parser.add_argument("--feishu-runtime-mode", choices=["local", "always-on"])
    args = parser.parse_args()
    if args.install:
        install(args.install.resolve(), args.feishu_runtime_mode)
        return
    if not args.target and not args.prepare_only:
        parser.error("Specify --target local, dev-box or both")
    root = Path(__file__).resolve().parent.parent
    archive = prepare(root, root / ".local/deploy")
    print("Prepared " + str(archive), flush=True)
    if args.prepare_only:
        return
    if args.target in ["local", "both"]:
        install(archive, args.feishu_runtime_mode)
    if args.target in ["dev-box", "both"]:
        remote = run([
            "ssh", "-o", "BatchMode=yes", "dev-box", "mktemp -d /tmp/agentxray-deploy.XXXXXXXX",
        ])
        try:
            run([
                "scp", "-q", str(archive), str(Path(__file__).resolve()), "dev-box:" + remote + "/",
            ])
            runtime_argument = (
                " --feishu-runtime-mode " + shlex.quote(args.feishu_runtime_mode)
                if args.feishu_runtime_mode
                else ""
            )
            command = (
                "python3 " + shlex.quote(remote + "/deploy.py")
                + " --install " + shlex.quote(remote + "/" + archive.name)
                + runtime_argument
            )
            print(run(["ssh", "-o", "BatchMode=yes", "dev-box", command]), flush=True)
        finally:
            cleanup = "import shutil; shutil.rmtree(" + repr(remote) + ")"
            run(["ssh", "-o", "BatchMode=yes", "dev-box", "python3 -c " + shlex.quote(cleanup)])


if __name__ == "__main__":
    main()
