const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

test('deployment validates runtime archives and restores service configuration on failed checks', () => {
  const script = `
import importlib.util
import io
from pathlib import Path
import tarfile
import tempfile

spec = importlib.util.spec_from_file_location("agentxray_deploy", "scripts/deploy.py")
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)
with tempfile.TemporaryDirectory(prefix="agentxray-deploy-test-") as scratch:
    root = Path(scratch) / "source"
    files = {
        "server.js": "// fixture",
        "package.json": "{}",
        "package-lock.json": "{}",
        "LICENSE": "fixture",
        "scripts/deploy.py": "# fixture",
        "scripts/doubao_indexeddb_import.py": "# fixture",
        "scripts/install-workbuddy.js": "// fixture",
        "scripts/agentxray-mcp.mjs": "// fixture",
        "scripts/install-workbuddy-mcp.js": "// fixture",
        "lib/platforms/claude.js": "// fixture",
        "lib/.DS_Store": "private fixture",
        "frontend/dist/index.html": "<html>fixture</html>",
        ".env": "fixture secret",
        "memory/private.md": "private fixture",
        "test/unrelated.js": "// fixture",
    }
    for name, value in files.items():
        file = root / name
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(value)
    for name in ["bin", "public"]:
        (root / name).mkdir()
    deploy.run = lambda *args, **kwargs: "fixture-commit" if "rev-parse" in args[0] else " M fixture"
    archive = deploy.prepare(root, Path(scratch) / "bundles")
    target = Path(scratch) / "release"
    manifest = deploy.extract(archive, target)
    assert manifest["sourceCommit"] == "fixture-commit"
    assert manifest["sourceDirty"] is True
    assert set(manifest["files"]) == set(files) - {"lib/.DS_Store", ".env", "memory/private.md", "test/unrelated.js"}
    assert (target / "lib/platforms/claude.js").read_text() == "// fixture"
    (root / "lib/platforms/claude.js").write_text("// changed")
    next_archive = deploy.prepare(root, Path(scratch) / "bundles")
    assert archive.name != next_archive.name
    (root / "lib/link.js").symlink_to(root / "server.js")
    try:
        deploy.runtime_files(root)
        raise AssertionError("symlink accepted")
    except ValueError as error:
        assert "symlinked" in str(error)
    (root / "lib/link.js").unlink()
    unsafe = Path(scratch) / "unsafe.tar.gz"
    for name, kind in [("../escaped", tarfile.REGTYPE), ("/absolute", tarfile.REGTYPE), ("link", tarfile.SYMTYPE)]:
        with tarfile.open(unsafe, "w:gz") as bundle:
            member = tarfile.TarInfo(name)
            member.type = kind
            bundle.addfile(member, io.BytesIO())
        try:
            deploy.extract(unsafe, Path(scratch) / "unsafe-target")
            raise AssertionError("unsafe archive accepted")
        except ValueError:
            pass
    assert not (Path(scratch) / "escaped").exists()
    tampered = Path(scratch) / "tampered.tar.gz"
    with tarfile.open(archive, "r:gz") as source, tarfile.open(tampered, "w:gz") as target_bundle:
        for member in source.getmembers():
            data = source.extractfile(member).read()
            if member.name == "server.js":
                data = b"tampered"
            member.size = len(data)
            target_bundle.addfile(member, io.BytesIO(data))
    try:
        deploy.extract(tampered, Path(scratch) / "tampered-target")
        raise AssertionError("tampered archive accepted")
    except ValueError as error:
        assert "Checksum mismatch" in str(error)
    home = Path(scratch) / "home"
    previous = home / "existing-runtime"
    (previous / "node_modules").mkdir(parents=True)
    (previous / "package-lock.json").write_text("{}")
    service = home / ".config/systemd/user/agentxray.service"
    service.parent.mkdir(parents=True)
    original = f"[Service]\\nWorkingDirectory={previous}\\nExecStart=/usr/bin/node {previous}/server.js\\nEnvironment=PORT=3800\\n".encode()
    service.write_bytes(original)
    deploy.Path.home = classmethod(lambda cls: home)
    deploy.sys.platform = "linux"
    verify_synthetic = deploy.verify_synthetic
    def synthetic_get(path):
        from urllib.parse import urlparse, parse_qs
        projects = Path(parse_qs(urlparse(path).query)["dir"][0])
        assert projects.is_relative_to(home)
        rows = (projects / "synthetic-project/deployment-check.jsonl").read_text().splitlines()
        assert len(rows) == 3
        return {"messages": [{"role": "user"}, {"injected": True}, {"role": "assistant"}]}
    deploy.get_json = synthetic_get
    verify_synthetic()
    commands = []
    deploy.run = lambda args, **kwargs: commands.append(args) or ""
    deploy.get_json = lambda path: {"bootId": "previous-boot"}
    deploy.ready = lambda previous: {"bootId": "new-boot"}
    deploy.verify_synthetic = lambda: None
    deploy.urllib.request.urlopen = lambda *args, **kwargs: io.BytesIO(b"<html>fixture</html>")
    deploy.install(archive)
    deployed = service.read_bytes()
    assert deployed != original
    assert b"Environment=PORT=3800" in deployed
    assert ["systemctl", "--user", "restart", "agentxray.service"] in commands
    assert list((home / ".local/share/agentxray/service-backups").glob("*.service"))[0].read_bytes() == original
    deploy.install(archive, "always-on")
    deployed = service.read_bytes()
    assert b"Environment=AXR_FEISHU_RUNTIME_MODE=always-on" in deployed
    deploy.install(archive)
    def fail_check():
        raise RuntimeError("synthetic probe failed")
    deploy.verify_synthetic = fail_check
    try:
        deploy.install(next_archive)
        raise AssertionError("failed health verification accepted")
    except RuntimeError as error:
        assert "synthetic probe failed" in str(error)
    assert service.read_bytes() == deployed
    deploy.sys.platform = "darwin"
    import plistlib
    plist = home / "Library/LaunchAgents/com.agentxray.server.plist"
    plist.parent.mkdir(parents=True)
    settings = {
        "Label": "com.agentxray.server", "WorkingDirectory": str(previous),
        "ProgramArguments": ["/fixture/node", str(previous / "server.js")],
        "EnvironmentVariables": {"HOST": "127.0.0.1", "PORT": "3800"}, "KeepAlive": True,
    }
    plist.write_bytes(plistlib.dumps(settings))
    deploy.verify_synthetic = lambda: None
    import subprocess
    bootstrap_attempts = []
    def launchd_run(args, **kwargs):
        commands.append(args)
        if args[:2] == ["launchctl", "bootstrap"]:
            bootstrap_attempts.append(args)
            if len(bootstrap_attempts) < 3:
                raise subprocess.CalledProcessError(5, args)
        return ""
    deploy.run = launchd_run
    deploy.install(archive, "always-on")
    updated = plistlib.loads(plist.read_bytes())
    assert updated["WorkingDirectory"] != str(previous)
    assert updated["EnvironmentVariables"]["AXR_FEISHU_RUNTIME_MODE"] == "always-on"
    assert any(args[:2] == ["launchctl", "bootout"] for args in commands)
    assert any(args[:2] == ["launchctl", "bootstrap"] for args in commands)
    assert len(bootstrap_attempts) == 3
print("deployment artifact checks passed")
`;
  const result = spawnSync('python3', ['-B', '-c', script], {
    cwd: path.resolve(__dirname, '..'),
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /deployment artifact checks passed/);
});
