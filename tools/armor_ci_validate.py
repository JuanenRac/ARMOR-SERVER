#!/usr/bin/env python3
# =============================================================================
# A.R.M.O.R. - tools/armor_ci_validate.py
# Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
# GPL-3.0-or-later - see LICENSE
# =============================================================================
# CANONICAL. Vendored byte-for-byte into every other A.R.M.O.R. repository's
# own tools/armor_ci_validate.py by ARMOR-DOCS/tools/sync_ci_tools.py, next
# to a vendored copy of _armor_readme_parity.py and of armor_project_tool.py
# itself. Edit the rule here, then re-run that script to update every repo
# that vendors it.
"""Dependency-free CI baseline for one A.R.M.O.R. repository: the manifest
is well-formed and matches this checkout, the version is not stale anywhere
it is restated (CHANGELOG.md's own heading, README prose), the seven
translated READMEs have the same structure as the English original, the file
tree of each README lists every versioned first-level entry, and every local
Markdown link resolves. Never runs a build - that is
`armor_project_tool.py build-test`'s job, run as a separate CI step so a
manifest problem is reported without waiting on a slow build first.
"""
from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path
from typing import NoReturn

sys.path.insert(0, str(Path(__file__).resolve().parent))
from _armor_readme_parity import check_readme_section_parity, check_readme_tree  # noqa: E402

try:   # vendored next to this file by sync_ci_tools.py; a checkout that does not have it yet simply skips the check
    import universal_readme_check  # noqa: E402
except ImportError:
    universal_readme_check = None  # type: ignore[assignment]

try:   # the same: the traffic lights of the Project status table against the manifest
    import status_lights  # noqa: E402
except ImportError:
    status_lights = None  # type: ignore[assignment]

try:   # the same: the manifest against what can be computed about the repository (shipped version, changelog, tests, simulation)
    import sync_manifests  # noqa: E402
except ImportError:
    sync_manifests = None  # type: ignore[assignment]

try:   # the same: the workflows and the lessons of past CI failures, only for a repository that opted in with tools/hygiene_config.json (or a baseline)
    import workflow_hygiene  # noqa: E402
except ImportError:
    workflow_hygiene = None  # type: ignore[assignment]

try:   # the same
    import lessons_lint  # noqa: E402
except ImportError:
    lessons_lint = None  # type: ignore[assignment]

ROOT = Path(__file__).resolve().parent.parent
MANIFEST_PATH = ROOT / "armor.project.json"
REQUIRED_DOCUMENTS = (
    "README.md",
    "README_spa.md",
    "README_fra.md",
    "README_ita.md",
    "README_deu.md",
    "README_zho.md",
    "README_jpn.md",
    "README_por.md",
    "CHANGELOG.md",
    "LICENSE",
)
REQUIRED_MANIFEST_KEYS = (
    "schema_version", "ecosystem", "name", "version", "role", "stack", "technologies",
    "deployment_target", "maturity", "family", "parent", "build", "notes", "native_version",
)
VALID_MATURITY = {"scaffolding", "functional", "established", "production"}
SEMVER = re.compile(r"^\d+\.\d+\.\d+(?:\.\d+)?$")   # three components up to 0.7.9, four from 0.8.0
VERSION_HEADING = re.compile(r"(?im)^#{1,3}\s*\[?(\d+\.\d+\.\d+(?:\.\d+)?)(?:\]|\s|$)")

# A version-shaped token sitting next to one of these "current version"
# label words (any of the eight languages), or right after this project's
# own name, must agree with the manifest - a README's own free prose is
# never re-derived from the manifest automatically and can silently go
# stale otherwise. Lines describing the odometer scheme itself (an arrow
# between two versions, e.g. "0.0.9 -> 0.1.0") are exempt.
VERSION_PROSE_LABELS = (
    "Real today", "Real hoy", "Réel aujourd'hui", "Reale oggi", "Heute real",
    "目前真实的部分", "現時点で実在するもの", "Real hoje",
    "Version:", "Versión:", "Version :", "Versione:", "版本：", "バージョン：", "Versão:",
    "Current version", "Versión actual", "Version actuelle",
    "Versione attuale", "Aktuelle Version", "当前版本", "現在のバージョン", "Versão atual",
    "Status:", "Estado:", "État :", "Stato:", "状态：", "ステータス",
)
VERSION_PROSE_LABEL_PATTERN = re.compile(
    "|".join(f"(?<![A-Za-zÀ-ɏ])(?:{re.escape(label)})" for label in VERSION_PROSE_LABELS)
)
VERSION_PROSE_TOKEN = re.compile(r"\bv?(\d+\.\d+\.\d+(?:\.\d+)?)\b")

LOCAL_MARKDOWN_LINK = re.compile(r"(?<!!)\[[^\]]*\]\(([^)\s]+)(?:\s+[\"'][^)]*)?\)")
MARKDOWN_EXCLUDED_DIRECTORIES = {
    ".git", ".venv", "venv", "node_modules", "build", "dist", "target",
    "__pycache__", ".gradle",
}


def fail(message: str) -> NoReturn:
    print(f"CI_VALIDATION=FAIL {message}", file=sys.stderr)
    raise SystemExit(1)


def validate_changelog_order() -> None:
    """The changelog reads newest first: an `Unreleased` entry only at the top, each version once, and the versions in descending order (a stale `Unreleased` left in the
    middle, or a second entry for a version, made changelogs hard to read)."""
    path = ROOT / "CHANGELOG.md"
    if not path.is_file():
        return
    heading = re.compile(r"^##\s*\[?(\d+\.\d+\.\d+(?:\.\d+)?)\]?")
    unreleased = re.compile(r"^##\s*\[?Unreleased\]?", re.IGNORECASE)
    key = lambda version: tuple((list(map(int, version.split("."))) + [0] * 4)[:4])
    versions: list[tuple[str, int]] = []
    seen_version = False
    for number, line in enumerate(path.read_text(encoding="utf-8", errors="replace").splitlines(), 1):
        match = heading.match(line)
        if match:
            versions.append((match.group(1), number))
            seen_version = True
        elif unreleased.match(line) and seen_version:
            fail(f"CHANGELOG.md line {number}: 'Unreleased' must be at the top, above the versions (merge it into the version that shipped it)")
    for (newer, _), (older, older_line) in zip(versions, versions[1:], strict=False):
        if key(newer) == key(older):
            fail(f"CHANGELOG.md line {older_line}: version {older} has two entries; make it one")
        if key(newer) < key(older):
            fail(f"CHANGELOG.md line {older_line}: version {older} is listed after the older {newer}; newest first")


def validate_readme_version_prose(manifest: dict) -> None:
    real_version = manifest["version"]
    name_pattern = re.compile(re.escape(manifest["name"]) + r"\s+v(\d+\.\d+\.\d+(?:\.\d+)?)")
    offenders: list[str] = []
    for document_name in REQUIRED_DOCUMENTS:
        if not document_name.startswith("README"):
            continue
        path = ROOT / document_name
        if not path.is_file():
            continue
        text = path.read_text(encoding="utf-8", errors="replace")
        for line_number, line in enumerate(text.splitlines(), start=1):
            if "->" in line or "→" in line:
                continue
            if VERSION_PROSE_LABEL_PATTERN.search(line) is None and name_pattern.search(line) is None:
                continue
            for match in VERSION_PROSE_TOKEN.finditer(line):
                found = match.group(1)
                if found != real_version:
                    offenders.append(f"{document_name}:{line_number}: states {found}, manifest says {real_version}")
    if offenders:
        preview = "; ".join(offenders[:10])
        suffix = "" if len(offenders) <= 10 else f" (+{len(offenders) - 10} more)"
        fail(f"README states a stale current-version number: {preview}{suffix}")


def validate_local_markdown_links() -> None:
    broken: list[str] = []
    for markdown_path in ROOT.rglob("*.md"):
        if any(part in MARKDOWN_EXCLUDED_DIRECTORIES for part in markdown_path.parts):
            continue
        text = markdown_path.read_text(encoding="utf-8", errors="replace")
        for line_number, line in enumerate(text.splitlines(), start=1):
            for match in LOCAL_MARKDOWN_LINK.finditer(line):
                reference = match.group(1).strip().strip("<>")
                target = reference.split("#", maxsplit=1)[0].split("?", maxsplit=1)[0]
                if not target or re.match(r"(?i)^(https?:|mailto:|tel:|data:)", target):
                    continue
                if target.startswith("/"):
                    continue
                destination = (markdown_path.parent / target).resolve()
                if not destination.exists():
                    relative = markdown_path.relative_to(ROOT)
                    broken.append(f"{relative}:{line_number} -> {reference}")
    if broken:
        preview = "; ".join(broken[:10])
        suffix = "" if len(broken) <= 10 else f" (+{len(broken) - 10} more)"
        fail(f"broken local Markdown link(s): {preview}{suffix}")


def validate_served_javascript() -> None:
    """Every script the browser is served (panel/, public/) must at least parse: `node --check`, no build, no dependencies.
    A missing comma in a locale table stops the whole script and the page comes up blank, and nothing else in CI opens it."""
    import shutil
    import subprocess

    scripts = sorted(path for folder in ("panel", "public") if (ROOT / folder).is_dir() for suffix in ("*.js", "*.mjs") for path in (ROOT / folder).rglob(suffix)
                     if not any(part in ("node_modules", "dist", "build") for part in path.parts) and not path.name.endswith(".min.js"))
    if not scripts:
        return
    node = shutil.which("node")
    if node is None:
        if os.environ.get("GITHUB_ACTIONS"):
            fail("node is required to syntax-check the scripts served to the browser (panel/, public/) and was not found")
        print("warning: node not found, the scripts served to the browser were not syntax-checked", file=sys.stderr)
        return
    broken: list[str] = []
    for script in scripts:
        result = subprocess.run([node, "--check", str(script)], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60)
        if result.returncode != 0:
            detail = next((line.strip() for line in result.stderr.splitlines() if "Error" in line), result.stderr.strip()[:120])
            broken.append(f"{script.relative_to(ROOT).as_posix()}: {detail}")
    if broken:
        fail(f"a script served to the browser does not parse (node --check): {'; '.join(broken[:5])}")


def main() -> int:
    try:
        manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        fail(f"cannot read manifest: {exc}")

    missing = [key for key in REQUIRED_MANIFEST_KEYS if key not in manifest]
    if missing:
        fail(f"manifest missing required keys: {', '.join(missing)}")
    if manifest["ecosystem"] != "A.R.M.O.R.":
        fail("manifest ecosystem must be A.R.M.O.R.")
    if manifest["name"] != ROOT.name:
        # A clone may live in a folder of another name (git clone ... armor-common, a worktree): in GitHub Actions the repository's own name is what counts, anywhere else it is a warning.
        repository = os.environ.get("GITHUB_REPOSITORY", "").split("/")[-1]
        if os.environ.get("GITHUB_ACTIONS") and repository and manifest["name"] != repository:
            fail(f"manifest name {manifest['name']!r} must match the repository {repository!r}")
        if not os.environ.get("GITHUB_ACTIONS"):
            print(f"warning: manifest name {manifest['name']!r} differs from the folder {ROOT.name!r}", file=sys.stderr)
    if not isinstance(manifest["version"], str) or not SEMVER.fullmatch(manifest["version"]):
        fail("manifest version must be MAJOR.MINOR.PATCH (or MAJOR.MINOR.PATCH.BUILD from 0.8.0)")
    if manifest["maturity"] not in VALID_MATURITY:
        fail(f"unsupported maturity: {manifest['maturity']!r}")
    if not isinstance(manifest["technologies"], list) or not manifest["technologies"]:
        fail("manifest technologies must be a non-empty list")
    if not isinstance(manifest["native_version"], str) or not SEMVER.fullmatch(manifest["native_version"]):
        fail("manifest native_version must be MAJOR.MINOR.PATCH (or MAJOR.MINOR.PATCH.BUILD from 0.8.0)")
    if manifest["native_version"] != manifest["version"]:
        fail(f"native_version {manifest['native_version']} differs from version {manifest['version']}")

    missing_documents = [name for name in REQUIRED_DOCUMENTS if not (ROOT / name).is_file()]
    if missing_documents:
        fail(f"required documentation missing: {', '.join(missing_documents)}")

    changelog = (ROOT / "CHANGELOG.md").read_text(encoding="utf-8", errors="replace")
    heading = VERSION_HEADING.search(changelog)
    if heading is None or heading.group(1) != manifest["version"]:
        found = heading.group(1) if heading else "<none>"
        fail(f"latest changelog version {found} differs from manifest {manifest['version']}")

    validate_readme_version_prose(manifest)
    validate_changelog_order()

    # A Python project's pyproject.toml `version` and its package
    # `__init__.py`'s `__version__` mirror are a separate copy of the same
    # number - found in practice, several had silently
    # drifted behind the manifest (armor_project_tool.py's `bump()` now
    # keeps them in sync going forward; this check catches a future regression
    # or a manual edit that skips it).
    pyproject_path = ROOT / "pyproject.toml"
    if pyproject_path.is_file():
        pyproject_version = re.search(r'(?m)^version\s*=\s*"([^"]+)"', pyproject_path.read_text(encoding="utf-8", errors="replace"))
        if pyproject_version is None:
            fail("pyproject.toml is missing its own [project].version")
        if pyproject_version.group(1) != manifest["version"]:
            fail(f"pyproject.toml version {pyproject_version.group(1)} differs from manifest {manifest['version']}")
    for init_file in (ROOT / "src").glob("*/__init__.py"):
        text = init_file.read_text(encoding="utf-8", errors="replace")
        init_version = re.search(r'(?m)^__version__\s*=\s*"([^"]+)"', text)
        if init_version is not None and init_version.group(1) != manifest["version"]:
            fail(f"{init_file.relative_to(ROOT)} __version__ {init_version.group(1)} differs from manifest {manifest['version']}")

    gitignore = ROOT / ".gitignore"
    env_file = ROOT / ".env"
    if env_file.is_file():
        if not gitignore.is_file() or not re.search(r"(?m)^\.env\s*$", gitignore.read_text(encoding="utf-8", errors="replace")):
            fail(".env exists locally and must be excluded by .gitignore")

    validate_local_markdown_links()
    validate_served_javascript()

    for readme_problem in check_readme_section_parity(ROOT):
        fail(readme_problem)
    for tree_problem in check_readme_tree(ROOT):
        fail(tree_problem)

    # The layout of the README (22 sections in a fixed order, in the eight languages). A warning for now: the family turns it into a failure in FAMILY_STRICT of
    # universal_readme_check.py, or for one run with the variable UNIVERSAL_README_STRICT=1.
    if universal_readme_check is not None:
        for universal_problem in universal_readme_check.run_in_ci(ROOT):
            fail(universal_problem)

    # No light of the Project status table above what the manifest (maturity, evidence) allows.
    if status_lights is not None:
        for lights_problem in status_lights.run_in_ci(ROOT):
            fail(lights_problem)

    # The manifest agrees with what can be computed offline from this working tree (see tools/sync_manifests.py).
    if sync_manifests is not None:
        for facts_problem in sync_manifests.run_in_ci(ROOT):
            fail(facts_problem)

    # Workflow hygiene and the lessons of past CI failures: only findings that are not in the baseline of the repository fail, and a repository
    # with neither tools/hygiene_config.json nor a baseline is not affected.
    for hygiene_module in (workflow_hygiene, lessons_lint):
        if hygiene_module is not None:
            for hygiene_problem in hygiene_module.run_in_ci(ROOT):
                fail(hygiene_problem)

    print(f"CI_VALIDATION=PASS project={manifest['name']} version={manifest['version']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
