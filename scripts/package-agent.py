#!/usr/bin/env python3
"""Build a portable, architecture-specific EX Commander Agent archive."""
import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import tarfile
import tempfile
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parents[1]
ASSETS = ROOT / "apps/web/public/agent"
TARGETS = {
    "linux-x64": ("linux", "x64", "tar.xz"),
    "linux-arm64": ("linux", "arm64", "tar.xz"),
    "macos-x64": ("darwin", "x64", "tar.xz"),
    "macos-arm64": ("darwin", "arm64", "tar.xz"),
    "windows-x64": ("win", "x64", "zip"),
    "windows-arm64": ("win", "arm64", "zip"),
}
RUNTIME_CAP = 200 * 1024 * 1024
ARCHIVE_CAP = 128 * 1024 * 1024
ASSET_NAMES = (
    "agentctl.mjs", "quick-pair.mjs", "remote-commander-native.mjs",
    "native-pty.py", "autostart.sh", "autostart.ps1",
    "autostart-root.sh", "root-file-roots.sh", "upgrade.sh",
)

def sha_file(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()

def download(url, target, cap):
    # Reject redirects; the archive and checksum list come from the pinned
    # official HTTPS Node release, not an arbitrary user URL.
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            return None
    opener = urllib.request.build_opener(NoRedirect())
    with opener.open(url, timeout=90) as response, target.open("xb") as output:
        count = 0
        while True:
            chunk = response.read(1024 * 1024)
            if not chunk:
                break
            count += len(chunk)
            if count > cap:
                raise ValueError("Download exceeds configured maximum")
            output.write(chunk)

def expected_checksum(path, filename):
    if path.stat().st_size > 1024 * 1024:
        raise ValueError("Checksum list too large")
    matches = []
    for line in path.read_text(encoding="utf-8").splitlines():
        parts = line.split()
        if len(parts) == 2 and parts[1] == filename:
            matches.append(parts[0])
    if len(matches) != 1 or not re.fullmatch(r"[0-9a-f]{64}", matches[0]):
        raise ValueError("Missing or ambiguous official checksum")
    return matches[0]

def copy_member(source, output, size, cap):
    if not 0 < size <= cap:
        raise ValueError("Invalid runtime member size")
    with output.open("xb") as dest:
        copied = 0
        while True:
            chunk = source.read(1024 * 1024)
            if not chunk:
                break
            copied += len(chunk)
            if copied > size:
                raise ValueError("Archive member size changed")
            dest.write(chunk)
        if copied != size:
            raise ValueError("Truncated archive member")

def extract_runtime(archive, stem, windows, runtime):
    runtime.mkdir()
    names = {stem + "/LICENSE": runtime / "LICENSE"}
    executable = runtime / ("node.exe" if windows else "bin/node")
    executable.parent.mkdir(exist_ok=True)
    names[stem + ("/node.exe" if windows else "/bin/node")] = executable
    if windows:
        with zipfile.ZipFile(archive) as z:
            for name, target in names.items():
                matches = [m for m in z.infolist() if m.filename == name]
                if len(matches) != 1:
                    raise ValueError("Missing or duplicate runtime member: " + name)
                member = matches[0]
                mode = (member.external_attr >> 16) & 0xffff
                if member.is_dir() or stat.S_ISLNK(mode):
                    raise ValueError("Untrusted runtime member")
                with z.open(member) as source:
                    copy_member(source, target, member.file_size, RUNTIME_CAP if target == executable else 4*1024*1024)
    else:
        with tarfile.open(archive, "r:xz") as t:
            for name, target in names.items():
                matches = [m for m in t.getmembers() if m.name == name]
                if len(matches) != 1 or not matches[0].isreg():
                    raise ValueError("Missing, duplicate or non-regular runtime member: " + name)
                member = matches[0]
                with t.extractfile(member) as source:
                    copy_member(source, target, member.size, RUNTIME_CAP if target == executable else 4*1024*1024)
    executable.chmod(0o755)
    return executable

def build(target, out, supplied_archive=None, supplied_checksums=None):
    manifest = json.loads((ASSETS / "manifest.json").read_text())
    version = json.loads((ROOT / "package.json").read_text())["version"]
    node_version = manifest["bundledNode"]
    if version != manifest["version"] or manifest["schema"] != 1 or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?", version):
        raise ValueError("Stale or invalid Agent manifest")
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", node_version):
        raise ValueError("Invalid pinned Node version")
    platform, arch, extension = TARGETS[target]
    windows = platform == "win"
    stem = f"node-v{node_version}-{platform}-{arch}"
    filename = stem + "." + extension
    out.mkdir(parents=True, exist_ok=True)
    name = f"EX-Commander-Agent-{version}-{target}"
    destination = out / (name + (".zip" if windows else ".tar.gz"))
    checksum = destination.with_name(destination.name + ".sha256")
    if destination.exists() or checksum.exists():
        raise ValueError("Refusing to overwrite existing package")
    with tempfile.TemporaryDirectory(prefix="ex-commander-bundle-") as work:
        work = Path(work)
        if supplied_archive:
            archive, checksums = supplied_archive, supplied_checksums
        else:
            archive, checksums = work / filename, work / "SHASUMS256.txt"
            url = f"https://nodejs.org/dist/v{node_version}/"
            download(url + "SHASUMS256.txt", checksums, 1024*1024)
            download(url + filename, archive, ARCHIVE_CAP)
        if archive.stat().st_size > ARCHIVE_CAP or sha_file(archive) != expected_checksum(checksums, filename):
            raise ValueError("Node runtime SHA-256 verification failed")
        bundle = work / name
        bundle.mkdir()
        extract_runtime(archive, stem, windows, bundle / "runtime")
        agent = bundle / "agent"
        agent.mkdir()
        for asset in ASSET_NAMES:
            src = ASSETS / asset
            info = manifest["files"][asset]
            if src.stat().st_size != info["bytes"] or sha_file(src) != info["sha256"]:
                raise ValueError("Stale Agent manifest: " + asset)
            shutil.copyfile(src, agent / asset)
        shutil.copyfile(ASSETS / "manifest.json", agent / "manifest.json")
        shutil.copyfile(ROOT / "LICENSE", bundle / "LICENSE")
        shutil.copyfile(ROOT / "docs/AGENT_BUNDLES.md", bundle / "README.md")
        if windows:
            (bundle / "ex-commander-agent.cmd").write_bytes(b'@echo off\r\n"%~dp0runtime\\node.exe" "%~dp0agent\\agentctl.mjs" %*\r\nexit /b %errorlevel%\r\n')
        else:
            launcher = bundle / "ex-commander-agent"
            launcher.write_text('#!/usr/bin/env bash\nset -euo pipefail\nhere=$(cd "$(dirname "$0")" && pwd -P)\nexec "$here/runtime/bin/node" "$here/agent/agentctl.mjs" "$@"\n')
            launcher.chmod(0o755)
        # Package only the explicitly assembled tree. Never archive the checkout,
        # local configuration, credentials, or existing device profiles.
        partial = out / (destination.name + ".partial")
        if partial.exists():
            raise ValueError("Existing partial package; inspect or remove it")
        try:
            if windows:
                with zipfile.ZipFile(partial, "x", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as z:
                    for item in sorted(bundle.rglob("*")):
                        if item.is_file():
                            z.write(item, str(PurePosixPath(name) / item.relative_to(bundle).as_posix()))
            else:
                with tarfile.open(partial, "w:gz") as t:
                    t.add(bundle, arcname=name, recursive=True)
            os.rename(partial, destination)
            checksum.write_text(f"{sha_file(destination)}  {destination.name}\n")
        finally:
            partial.unlink(missing_ok=True)
    return destination

def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--target", required=True, choices=TARGETS)
    p.add_argument("--out", type=Path, default=ROOT / "reports/agent-bundles")
    p.add_argument("--runtime-archive", type=Path, help="Optional offline official runtime archive")
    p.add_argument("--checksums", type=Path, help="Matching official SHA-256 list; required with offline archive")
    args = p.parse_args()
    if bool(args.runtime_archive) != bool(args.checksums):
        p.error("Offline runtime archive and checksums must be supplied together")
    print(build(args.target,args.out,args.runtime_archive,args.checksums))

if __name__ == "__main__":
    main()
