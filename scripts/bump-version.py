#!/usr/bin/env python3
"""Bump, verify, or render release notes for a Bloody Duck SemVer release."""
import argparse
from datetime import date
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[1]
SEMVER_RE = re.compile(r"^[0-9]+\.[0-9]+\.[0-9]+$")

MANIFESTS = (
    "pkg/duckdb/package.blood",
    "pkg/arrow/package.blood",
    "pkg/sql-duckdb/package.blood",
    "web/duckdb.web/package.blood",
)
SCRIPTS = (
    "scripts/build-native.py",
    "scripts/package-release.py",
    "web/host/package.mjs",
    "web/checks/install.mjs",
)
DOCS = (
    "README.md",
    "CONTRIBUTING.md",
    "RELEASING.md",
    "SECURITY.md",
    "docs/adapters.md",
    "docs/browser.md",
    "docs/deployment.md",
    "docs/errors.md",
    "docs/native-api.md",
    "docs/native-guide.md",
    "docs/platforms.md",
    "docs/remote-data.md",
    "examples/quickstart/README.md",
    "pkg/arrow/README.md",
    "pkg/duckdb/README.md",
    "pkg/duckdb/skills/bloody-duck/SKILL.md",
    "pkg/sql-duckdb/README.md",
    "research/architecture.md",
    "web/README.md",
    "web/duckdb.web/README.md",
    "web/notices/README.md",
)


def current_version() -> str:
    text = (ROOT / "scripts/package-release.py").read_text(encoding="utf-8")
    m = re.search(r'(?m)^VERSION = "([0-9]+\.[0-9]+\.[0-9]+)"$', text)
    if not m:
        raise SystemExit("Could not read current VERSION from scripts/package-release.py")
    return m.group(1)


def changelog_section(version: str) -> str | None:
    text = (ROOT / "CHANGELOG.md").read_text(encoding="utf-8")
    pattern = re.compile(
        rf"(?ms)^## \[{re.escape(version)}\][^\n]*\n(.*?)(?=^## \[|\Z)"
    )
    m = pattern.search(text)
    return m.group(1).strip() if m else None


def check_version(expected: str) -> None:
    errors: list[str] = []
    for rel in MANIFESTS:
        text = (ROOT / rel).read_text(encoding="utf-8")
        found = re.findall(r'(?m)^[ \t]*version[ \t]*:[ \t]*"([^"\n]+)"', text)
        if found != [expected]:
            errors.append(f"{rel}: expected version {expected!r}, found {found!r}")

    checks = [
        ("scripts/build-native.py", f'VERSION = "{expected}"'),
        ("scripts/package-release.py", f'VERSION = "{expected}"'),
        ("web/host/package.mjs", f"const name = 'bloody-duck-{expected}-browser.zip'"),
        ("web/checks/install.mjs", f"const zipPath = join(buildDir, 'bloody-duck-{expected}-browser.zip')"),
        ("README.md", f"bloody-duck@v{expected}"),
        ("README.md", f"bloody-duck-{expected}-browser.zip"),
        ("pkg/duckdb/skills/bloody-duck/SKILL.md", f"bloody-duck@v{expected}"),
        ("pkg/duckdb/skills/bloody-duck/SKILL.md", f"bloody-duck-{expected}-browser.zip"),
    ]
    for rel, needle in checks:
        if needle not in (ROOT / rel).read_text(encoding="utf-8"):
            errors.append(f"{rel}: missing expected {needle!r}")

    section = changelog_section(expected)
    if not section:
        errors.append(f"CHANGELOG.md: missing non-empty '## [{expected}]' section")

    if errors:
        for err in errors:
            print(f"ERROR: {err}", file=sys.stderr)
        raise SystemExit(1)
    print(f"Verified version {expected} across manifests, scripts, docs, and CHANGELOG.md")


def bump_version(target: str) -> None:
    old = current_version()
    if old == target:
        print(f"Already at version {target}")
        return

    updated: list[str] = []
    for rel in (*MANIFESTS, *SCRIPTS, *DOCS):
        path = ROOT / rel
        before = path.read_text(encoding="utf-8")
        after = before.replace(f"v{old}", f"v{target}").replace(old, target)
        if after != before:
            path.write_text(after, encoding="utf-8")
            updated.append(rel)

    changelog = ROOT / "CHANGELOG.md"
    if changelog_section(target) is None:
        text = changelog.read_text(encoding="utf-8")
        marker = f"## [{old}]"
        stub = (
            f"## [{target}] - {date.today().isoformat()}\n\n"
            "### Changed\n\n"
            "- Describe changes for this release.\n\n"
        )
        if marker in text:
            text = text.replace(marker, stub + marker, 1)
        else:
            text = text.rstrip() + "\n\n" + stub
        changelog.write_text(text, encoding="utf-8")
        updated.append("CHANGELOG.md")

    print(f"Bumped {old} -> {target} in {len(updated)} files:")
    for rel in updated:
        print(f"  {rel}")
    print("\nNext steps:")
    print("  1. Fill in the new section in CHANGELOG.md")
    print(f"  2. Run: python3 scripts/bump-version.py --check {target}")
    print("  3. Commit and push to master")
    print(f"  4. Run: gh workflow run release.yml -f version={target}")


def print_notes(version: str) -> None:
    section = changelog_section(version)
    if not section:
        raise SystemExit(f"CHANGELOG.md has no '## [{version}]' section")
    print(f"Experimental release of Bloody Duck `v{version}` targeting **Blood 0.0.30** and **DuckDB 2.0.1**. Do not use in production.\n")
    print("### Install\n")
    print("```sh")
    print(f"blood pkg add github:crazy-treyn/bloody-duck@v{version} --path pkg/duckdb --allow-ffi")
    print("```\n")
    print(
        f"- **Linux x86-64 & Apple Silicon macOS:** download and SHA-256-verify the official DuckDB v2.0.1 static archives "
        f"(see [README](https://github.com/crazy-treyn/bloody-duck/blob/v{version}/README.md#install-in-your-application)) and set `LIBRARY_PATH`."
    )
    print(
        "- **Windows x64:** download and SHA-256-verify the Windows `/MD` archive from this release and prepend the extracted folder to `LIB`."
    )
    print(
        f"- **Browser Wasm:** add `--path web/duckdb.web` and unpack `bloody-duck-{version}-browser.zip` from this release.\n"
    )
    print("### Changes\n")
    print(section)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--check", action="store_true", help="verify all manifests, scripts, docs, and CHANGELOG match VERSION")
    group.add_argument("--notes", action="store_true", help="print GitHub Release notes for VERSION from CHANGELOG.md")
    parser.add_argument("version", help="SemVer version without leading 'v' (e.g. 0.1.1)")
    args = parser.parse_args()
    if not SEMVER_RE.fullmatch(args.version):
        raise SystemExit(f"Expected X.Y.Z SemVer version without leading 'v', got {args.version!r}")
    if args.check:
        check_version(args.version)
    elif args.notes:
        print_notes(args.version)
    else:
        bump_version(args.version)


if __name__ == "__main__":
    main()
