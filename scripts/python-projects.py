"""Read workspace projects and parse their declared requirement intervals."""

import json
import sys
import tomllib
from pathlib import Path
from typing import Any

from packaging.requirements import InvalidRequirement, Requirement
from packaging.utils import canonicalize_name
from packaging.version import Version


def _next_prefix(release: tuple[int, ...]) -> Version:
    return Version(".".join(map(str, (*release[:-1], release[-1] + 1))))


def _support_problem(requirement: Requirement) -> str | None:
    lower: list[Version] = []
    upper: list[Version] = []
    if requirement.url is not None:
        return "uses a direct URL; use a bounded release interval"
    for spec in requirement.specifier:
        op, text = spec.operator, spec.version
        prefix = op == "==" and text.endswith(".*")
        if op == "===" or (op == "==" and not prefix):
            return "is an exact pin (use a range: >=1,<2)"
        if op == "!=":
            return f"uses an unsupported clause {spec}; use a bounded release interval"
        version = Version(text.removesuffix(".*"))
        if version.epoch or version.is_prerelease or version.is_postrelease or version.local:
            return f"uses an unsupported endpoint {text}; use numeric releases"
        if op in {">=", ">", "~="} or prefix:
            lower.append(version)
        if op in {"<=", "<"}:
            upper.append(version)
        if op == "~=" or prefix:
            upper.append(_next_prefix(version.release if prefix else version.release[:-1]))
    if not lower or not upper:
        return "is not bounded on both sides"
    return "does not admit a non-singleton release interval" if max(lower) >= min(upper) else None


def _requirement(text: str) -> dict[str, Any]:
    try:
        requirement = Requirement(text)
    except InvalidRequirement:
        return {"text": text, "problem": "is not a valid PEP 508 requirement"}
    return {
        "text": text,
        "name": canonicalize_name(requirement.name),
        "clauses": sorted(map(str, requirement.specifier)),
        "problem": _support_problem(requirement),
    }


def _project(path: Path) -> dict[str, Any]:
    project: dict[str, Any] = tomllib.loads(path.read_text("utf-8"))["project"]
    dependencies = project.get("dependencies", [])
    extras = project.get("optional-dependencies", {})
    requirements = [_requirement(text) for text in dependencies]
    requirements.extend(_requirement(text) for group in extras.values() for text in group)
    return {**project, "dir": path.parent.as_posix(), "requirements": requirements}


if __name__ == "__main__":
    root = Path(sys.argv[1])
    print(json.dumps([_project(path) for path in sorted(root.glob("python/*/pyproject.toml"))]))
