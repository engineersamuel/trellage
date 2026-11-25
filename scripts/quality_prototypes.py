#!/usr/bin/env python3
"""Run independent prototype contracts only when their inputs change."""

import argparse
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


def factory_ui_url(root: Path) -> str | None:
    """The factory UI's address when its Vite dev server runs from this checkout's web-foldkit, else None.

    Vite serves /@fs/<path> only inside its own project, so a factory running from another checkout answers 403 and
    does not count. The port comes from process-compose.yaml, which starts the UI.
    """
    compose = root.parent / "process-compose.yaml"
    match = re.search(r"vite --port (\d+)", compose.read_text()) if compose.is_file() else None
    base = f"http://localhost:{match.group(1) if match else 5174}"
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
