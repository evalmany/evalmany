"""The runtime, the installed evalmany distributions and the pytest plugin, read from package
metadata: the `Requires-Python` of `evalmany` and the `Requires-Dist` of each installed
distribution."""

from __future__ import annotations

import re
import sys
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from importlib import metadata
from pathlib import Path

from evalmany.cli._args import UsageError
from evalmany.cli._doctor.check import Check, listed, passed, problem
from evalmany.cli._init.detect import Project, package_manager, project_folders

_PLUGIN = "pytest-evalmany"


@dataclass(frozen=True, slots=True)
class Distribution:
    """An installed distribution: its normalized name, version and `Requires-Dist` lines."""

    name: str
    version: str
    requires: tuple[str, ...]


def _normalize(name: str) -> str:
    return re.sub(r"[-_.]+", "-", name).lower()


def is_prerelease(version: str) -> bool:
    """A prerelease or development version (`9.0.3rc1`) sorts below its release, so a plain range
    check cannot judge it. Anything but a release, a post-release or a local version counts."""
    return re.fullmatch(r"\d+(?:\.\d+)*(?:\.?post\d+)?(?:\+[A-Za-z0-9.]+)?", version) is None


def _release(version: str) -> tuple[int, ...]:
    match = re.match(r"\d+(?:\.\d+)*", version)
    if match is None:
        raise ValueError(f"unsupported version {version!r}")
    return tuple(int(part) for part in match.group().split("."))


def _compare(a: tuple[int, ...], b: tuple[int, ...]) -> int:
    length = max(len(a), len(b))
    left, right = a + (0,) * (length - len(a)), b + (0,) * (length - len(b))
    return (left > right) - (left < right)


def _is_own(name: str) -> bool:
    """Whether a normalized name is a distribution of this repository."""
    return name == "evalmany" or name.startswith("evalmany-") or name == _PLUGIN


# The order of the prerelease letters; a release sorts above all of them.
_STAGES = {"a": 0, "b": 1, "rc": 2}


def _version(text: str, *, prereleases: bool) -> tuple[tuple[int, ...], tuple[int, int]]:
    """The release numbers and the place of a prerelease below them."""
    match = re.fullmatch(r"(\d+(?:\.\d+)*)(?:(a|b|rc)(\d+))?", text) if prereleases else None
    if match is None or match.group(2) is None:
        return _release(text), (len(_STAGES), 0)
    return _release(match.group(1)), (_STAGES[match.group(2)], int(match.group(3)))


def satisfies(version: str, specifiers: str, *, prereleases: bool = False) -> bool:
    """Whether a version meets comma-separated specifiers (`>=0.1.0,<0.2`, `~=1.4`). A
    prerelease (`0.1.0a1`) is judged by its place below its release only with `prereleases`,
    which is for the distributions of this repository. Raises `ValueError` for any other
    prerelease and for any other specifier, because a wrong answer would hide a real problem."""
    if is_prerelease(version) and not prereleases:
        raise ValueError(f"unsupported version {version!r}")
    installed, stage = _version(version, prereleases=prereleases)
    for text in filter(None, (part.strip() for part in specifiers.split(","))):
        match = re.fullmatch(r"(>=|<=|==|!=|~=|>|<)\s*(\d+(?:\.\d+)*(?:(?:a|b|rc)\d+)?)", text)
        if match is None or (is_prerelease(match.group(2)) and not prereleases):
            raise ValueError(f"unsupported version specifier {text!r}")
        operator = match.group(1)
        bound, bound_stage = _version(match.group(2), prereleases=prereleases)
        release_order = _compare(installed, bound)
        order = release_order or (stage > bound_stage) - (stage < bound_stage)
        held = {
            ">=": order >= 0,
            "<=": order <= 0,
            ">": order > 0,
            # `<0.2` leaves out the prereleases of 0.2 too.
            "<": order < 0 and (release_order != 0 or bound_stage[0] < len(_STAGES)),
            "==": order == 0,
            "!=": order != 0,
            "~=": order >= 0 and _compare(installed[: len(bound) - 1], bound[:-1]) == 0,
        }[operator]
        if not held:
            return False
    return True


def installed_distributions() -> list[Distribution]:
    """The installed `evalmany`, `evalmany-*` and `pytest-evalmany` distributions, by name."""
    found: dict[str, Distribution] = {}
    for item in metadata.distributions():
        name = _normalize(item.metadata["Name"])
        if _is_own(name):
            found.setdefault(name, Distribution(name, item.version, tuple(item.requires or ())))
    return sorted(found.values(), key=lambda item: item.name)


def installed_version(name: str) -> str | None:
    try:
        return metadata.version(name)
    except metadata.PackageNotFoundError:
        return None


def check_runtime(
    version: Sequence[int] = tuple(sys.version_info[:3]), level: str = sys.version_info.releaselevel
) -> Check:
    """Python against the `Requires-Python` floor of the `evalmany` distribution. A prerelease
    (`level` is not `final`) is `warn`: its floor is not checked."""
    floor = metadata.metadata("evalmany")["Requires-Python"]
    text = ".".join(map(str, version))
    if level != "final":
        return problem(
            "warn",
            "runtime",
            f"Python {text} ({level}) is a prerelease; {floor} not checked",
            f"use a release of Python that meets {floor}",
        )
    if satisfies(text, floor):
        return passed("runtime", f"Python {text} (needs {floor})")
    return problem(
        "fail",
        "runtime",
        f"Python {text} does not meet {floor}",
        f"use a Python version that meets {floor}",
    )


def _peer_problems(
    found: Sequence[Distribution], lookup: Callable[[str], str | None]
) -> tuple[list[str], list[str]]:
    """The requirements of the installed distributions that are missing or out of range, and the
    prereleases whose range cannot be judged. A requirement with a marker (an extra) counts only
    when its distribution is installed."""
    problems: list[str] = []
    unchecked: list[str] = []
    for item in found:
        for line in item.requires:
            match = re.match(r"([A-Za-z0-9._-]+)(?:\[[^\]]*\])?\s*([^;]*?)\s*(;.*)?$", line)
            if match is None:
                raise ValueError(f"{item.name}: unsupported requirement {line!r}")
            name, specifiers, marker = match.group(1), match.group(2), match.group(3)
            version = lookup(name)
            if version is None:
                if marker is None:
                    problems.append(f"{item.name} needs {name}{specifiers}, which is not installed")
            elif is_prerelease(version) and not _is_own(_normalize(name)):
                unchecked.append(f"{name} {version} is a prerelease; range not checked")
            elif not satisfies(
                version, specifiers.strip("()"), prereleases=_is_own(_normalize(name))
            ):
                problems.append(f"{item.name} needs {name}{specifiers}, found {version}")
    return problems, unchecked


def check_packages(
    found: Sequence[Distribution], lookup: Callable[[str], str | None] = installed_version
) -> Check:
    """The installed evalmany distributions share one version, and their requirements hold."""
    if not found:
        return problem(
            "fail",
            "packages",
            "no evalmany distribution is installed in this environment",
            "run evalmany init --install",
        )
    versions = {item.version for item in found}
    problems, unchecked = _peer_problems(found, lookup)
    if len(versions) > 1:
        shown = ", ".join(f"{item.name} {item.version}" for item in found)
        problems.insert(0, f"versions differ: {shown}")
    if problems:
        return problem(
            "fail",
            "packages",
            listed(problems),
            "install one version of each evalmany distribution, and the requirements in the "
            "ranges above",
        )
    if unchecked:
        return problem(
            "warn",
            "packages",
            listed(list(dict.fromkeys(unchecked))),
            "install a release of each requirement, or check its range by hand",
        )
    return passed("packages", f"{len(found)} installed, all {next(iter(versions))}")


def check_environment(
    p: Project, directory: str, found: Sequence[Distribution], *, under_uv: bool, configured: str
) -> Check | None:
    """One warning when doctor does not run in the project's environment, as with
    `uvx evalmany doctor`: the installed distributions are then not the project's. The
    environment is the nearest `.venv` (or `configured`, the `UV_PROJECT_ENVIRONMENT`) from the
    project folder up to the Git root. Without one, `uv` without the pytest plugin means that
    doctor runs before the first `uv sync`."""
    folders = (p.dir / configured,) if configured else (f / ".venv" for f in project_folders(p))
    environment = next((f for f in folders if (f / "pyvenv.cfg").is_file()), None)
    if environment is None:
        if not under_uv or any(item.name == _PLUGIN for item in found):
            return None
    elif any(Path(entry).resolve().is_relative_to(environment.resolve()) for entry in sys.path):
        return None
    try:
        uv = package_manager(p, None, None if environment else "uv").value == "uv"
    except UsageError:
        uv = False
    where = "" if directory == "." else f' --dir "{directory}"'
    if uv:
        fix = "run uv run evalmany doctor"
        if where:
            fix = f'run uv run --directory "{directory}" evalmany doctor'
    else:
        fix = f"activate {environment or '.venv'}, then run evalmany doctor{where}"
    return problem(
        "warn",
        "packages",
        "doctor runs outside the project's environment, so it does not check the packages and "
        "the adapter",
        fix,
    )


def check_adapter(found: Sequence[Distribution]) -> Check:
    """The pytest plugin that runs the evals."""
    plugin = next((item for item in found if item.name == _PLUGIN), None)
    if plugin is not None:
        return passed("adapter", f"{_PLUGIN} {plugin.version} installed")
    return problem(
        "fail",
        "adapter",
        f"{_PLUGIN} is not installed",
        f"install {_PLUGIN} as a dev dependency",
    )
