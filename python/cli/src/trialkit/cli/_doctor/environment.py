"""The runtime, the installed trialkit distributions and the pytest plugin, read from package
metadata: the `Requires-Python` of `trialkit` and the `Requires-Dist` of each installed
distribution."""

from __future__ import annotations

import re
import sys
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from importlib import metadata

from trialkit.cli._doctor.check import Check, listed, passed, problem

_PLUGIN = "pytest-trialkit"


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


def satisfies(version: str, specifiers: str) -> bool:
    """Whether a release meets comma-separated specifiers (`>=0.1.0,<0.2`, `~=1.4`). Raises
    `ValueError` for a prerelease and for any other specifier, because a wrong answer would hide a
    real problem."""
    if is_prerelease(version):
        raise ValueError(f"unsupported version {version!r}")
    installed = _release(version)
    for text in filter(None, (part.strip() for part in specifiers.split(","))):
        match = re.fullmatch(r"(>=|<=|==|!=|~=|>|<)\s*(\d+(?:\.\d+)*)", text)
        if match is None:
            raise ValueError(f"unsupported version specifier {text!r}")
        operator, bound = match.group(1), _release(match.group(2))
        order = _compare(installed, bound)
        held = {
            ">=": order >= 0,
            "<=": order <= 0,
            ">": order > 0,
            "<": order < 0,
            "==": order == 0,
            "!=": order != 0,
            "~=": order >= 0 and _compare(installed[: len(bound) - 1], bound[:-1]) == 0,
        }[operator]
        if not held:
            return False
    return True


def installed_distributions() -> list[Distribution]:
    """The installed `trialkit`, `trialkit-*` and `pytest-trialkit` distributions, by name."""
    found: dict[str, Distribution] = {}
    for item in metadata.distributions():
        name = _normalize(item.metadata["Name"])
        if name == "trialkit" or name.startswith("trialkit-") or name == _PLUGIN:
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
    """Python against the `Requires-Python` floor of the `trialkit` distribution. A prerelease
    (`level` is not `final`) is `warn`: its floor is not checked."""
    floor = metadata.metadata("trialkit")["Requires-Python"]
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
            elif is_prerelease(version):
                unchecked.append(f"{name} {version} is a prerelease; range not checked")
            elif not satisfies(version, specifiers.strip("()")):
                problems.append(f"{item.name} needs {name}{specifiers}, found {version}")
    return problems, unchecked


def check_packages(
    found: Sequence[Distribution], lookup: Callable[[str], str | None] = installed_version
) -> Check:
    """The installed trialkit distributions share one version, and their requirements hold."""
    if not found:
        return problem(
            "fail",
            "packages",
            "no trialkit distribution is installed in this environment",
            "run trialkit init --install",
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
            "install one version of each trialkit distribution, and the requirements in the "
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
