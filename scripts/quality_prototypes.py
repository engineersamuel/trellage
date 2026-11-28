#!/usr/bin/env python3
"""Run independent prototype contracts only when their inputs change."""

import argparse
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request

from quality_checks import ROOT, GateError, digest, run_command, write_report

PATHS = {
    "rust": "prototypes/simd-binary-search",
    "swift": "pocs/herdr-trx-guide/macos-overlay",
    "web-foldkit": "prototypes/software-factory/web-foldkit",
    "coordinator": "prototypes/software-factory/coordinator",
}


def commands(name: str) -> list[tuple[str, list[str], bool]]:
    if name == "rust":
        target = str(ROOT / ".quality-results/prototype-builds/rust")
        return [
            ("prepare", ["mise", "install", "rust"], False),
            ("components", ["mise", "exec", "--", "rustup", "component", "add", "rustfmt", "clippy"], False),
            ("dependencies", ["mise", "exec", "--", "cargo", "fetch", "--locked"], False),
            ("format", ["mise", "exec", "--", "cargo", "fmt", "--check"], True),
            (
                "lint",
                [
                    "mise",
                    "exec",
                    "--",
                    "cargo",
                    "clippy",
                    "--target-dir",
                    target,
                    "--locked",
                    "--offline",
                    "--all-targets",
                    "--",
                    "-D",
                    "warnings",
                ],
                True,
            ),
            ("test", ["mise", "exec", "--", "cargo", "test", "--target-dir", target, "--locked", "--offline"], True),
        ]
    if name == "swift":
        if platform.system() != "Darwin":
            raise GateError("The Swift overlay requires macOS; CI runs it on macos-15.")
        return [
            # SwiftPM cannot nest its manifest sandbox inside the enforced offline sandbox.
            ("build", ["swift", "build", "--build-system", "native", "--disable-sandbox"], True),
            ("test", ["bash", "scripts/test.sh", "--disable-sandbox"], True),
        ]
    if name == "coordinator":
        return [
            ("prepare", ["bun", "install", "--frozen-lockfile"], False),
            ("types", ["bun", "run", "check"], True),
            ("test", ["bun", "test"], True),
            ("shared-test", ["bun", "test", "../shared/test"], True),
        ]
    result = [
        ("prepare", ["npm", "ci", "--no-audit", "--no-fund"], False),
        ("types", ["npm", "run", "check"], True),
        ("test", ["npm", "run", "test"], True),
        ("build", ["npm", "exec", "--no", "--", "vite", "build"], True),
    ]
    if name == "web-foldkit":
        result.insert(2, ("lint", ["npm", "run", "lint"], True))
    return result


def posix_cksum(data: bytes) -> int:
    """POSIX `cksum`: CRC-32 (polynomial 0x04C11DB7, unreflected) over the data and then its length."""
    length = len(data)
    trailer = bytearray()
    while length:
        trailer.append(length & 0xFF)
        length >>= 8
    crc = 0
    for byte in data + bytes(trailer):
        crc ^= byte << 24
        for _ in range(8):
            crc = ((crc << 1) ^ 0x04C11DB7 if crc & 0x80000000 else crc << 1) & 0xFFFFFFFF
    return ~crc & 0xFFFFFFFF


def factory_ui_port(factory: Path) -> int:
    """The UI port the factory in `factory` uses: a literal port in process-compose.yaml, else instance.sh's rule.

    instance.sh gives the main checkout 5174 and a linked git worktree its coordinator port + 1, where the
    coordinator port is 20000 + (cksum of the worktree name % 2000) * 2. Environment overrides win, as there.
    """
    compose = factory / "process-compose.yaml"
    match = re.search(r"vite --port (\d+)", compose.read_text()) if compose.is_file() else None
    if match:
        return int(match.group(1))
    if port := os.environ.get("SF_UI_PORT"):
        return int(port)
    try:
        git_dir, common_dir, top = subprocess.run(
            [
                "git",
                "-C",
                str(factory),
                "rev-parse",
                "--path-format=absolute",
                "--git-dir",
                "--git-common-dir",
                "--show-toplevel",
            ],
            capture_output=True,
            text=True,
            check=True,
        ).stdout.splitlines()
    except (OSError, subprocess.CalledProcessError, ValueError):
        return 5174
    if os.environ.get("SF_PRIMARY") == "1" or git_dir == common_dir:
        return 5174
    coordinator = os.environ.get("SF_COORD_PORT")
    if coordinator is None:
        coordinator = str(20000 + (posix_cksum(Path(top).name.encode()) % 2000) * 2)
    return int(coordinator) + 1


def factory_ui_url(root: Path) -> str | None:
    """The factory UI's address when its Vite dev server runs from this checkout's web-foldkit, else None.

    Vite serves /@fs/<path> only inside its own project, so a factory running from another checkout answers 403 and
    does not count.
    """
    base = f"http://localhost:{factory_ui_port(root.parent)}"
    target = root.resolve().as_posix()
    url = f"{base}/@fs{'' if target.startswith('/') else '/'}{urllib.parse.quote(target, safe='/:')}/package.json"
    # A local server: never through HTTP_PROXY.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(url, timeout=2) as response:
            return f"{base}/" if response.status == 200 else None
    except (urllib.error.URLError, OSError, ValueError):
        return None


def run(name: str) -> bool:
    root = ROOT / PATHS[name]
    # npm ci deletes node_modules first: under a running UI it breaks that UI, and on Windows it also stops partway on
    # the files Vite holds open.
    if name == "web-foldkit" and (url := factory_ui_url(root)):
        raise GateError(
            f"the factory UI is running from this checkout ({url}); the web-foldkit check runs npm ci, which deletes "
            "the node_modules that UI uses. Run `mise run factory:down` first."
        )
    lock_names = (
        "package.json",
        "package-lock.json",
        "bun.lock",
        "Cargo.toml",
        "Cargo.lock",
        "Package.swift",
        "Package.resolved",
    )
    before = {name: digest(root / name) for name in lock_names if (root / name).is_file()}
    results = []
    for label, args, offline in commands(name):
        if platform.system() == "Windows":
            # CreateProcess finds only .exe names; npm and friends are .cmd shims that which() resolves.
            args = [shutil.which(args[0]) or args[0], *args[1:]]
        if offline:
            args = [sys.executable, str(ROOT / "scripts/test-offline.py"), "--", *args]
        result = run_command(f"{name}-{label}", args, root, timeout=900)
        results.append(result)
        if result["exitCode"]:
            break
    after = {name: digest(root / name) for name in lock_names if (root / name).is_file()}
    if after != before:
        raise GateError(f"{name} validation changed dependency manifests or lockfiles")
    write_report(results, f"prototype-{name}")
    return all(result["exitCode"] == 0 for result in results)


def run_local(names: list[str]) -> bool:
    for name in names:
        if name == "swift" and platform.system() != "Darwin":
            print("[quality] swift: requires macOS; the selected CI lane must run this check.")
        elif not run(name):
            return False
    return True


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("prototype", choices=PATHS)
    args = parser.parse_args()
    try:
        raise SystemExit(0 if run(args.prototype) else 1)
    except (GateError, OSError, ValueError, subprocess.SubprocessError) as error:
        print(f"prototype quality: {error}", file=sys.stderr)
        raise SystemExit(1) from error
