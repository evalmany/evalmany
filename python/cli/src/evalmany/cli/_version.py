"""What `evalmany --version` prints. A test keeps it equal to the version in `pyproject.toml`."""

import re
import subprocess
from pathlib import Path

VERSION = "0.1.0a1"

# The release build replaces this placeholder with its own commit.
ACTION_COMMIT = "__EVALMANY_ACTION_COMMIT__"


def release_tag(version: str) -> str:
    """The Git tag for the corresponding Python release."""
    match = re.fullmatch(r"([0-9]+\.[0-9]+\.[0-9]+)(?:a([0-9]+))?", version)
    if match is None:
        raise ValueError(f"invalid release version: {version!r}")
    base, alpha = match.groups()
    return f"v{base}" if alpha is None else f"v{base}-alpha.{alpha}"


def action_commit() -> str:
    """The built pin, or the current verified commit for an editable source checkout."""
    if re.fullmatch(r"[a-f0-9]{40}", ACTION_COMMIT):
        return ACTION_COMMIT
    message = (
        "the CLI build has no valid action commit; use a Git checkout containing "
        "action/action.yml, or install a built evalmany release"
    )
    parents = Path(__file__).resolve().parents
    if len(parents) <= 5:
        raise ValueError(message)
    repository = parents[5]
    if ACTION_COMMIT != "__EVALMANY_ACTION_COMMIT__" or not (repository / ".git").exists():
        raise ValueError(message)
    try:
        commit = subprocess.run(
            ["git", "rev-parse", "--verify", "HEAD^{commit}"],
            cwd=repository,
            check=True,
            capture_output=True,
            text=True,
            timeout=30,
        ).stdout.strip()
        if not re.fullmatch(r"[a-f0-9]{40}", commit):
            raise ValueError(message)
        subprocess.run(
            ["git", "cat-file", "-e", f"{commit}:action/action.yml"],
            cwd=repository,
            check=True,
            capture_output=True,
            timeout=30,
        )
    except (OSError, subprocess.SubprocessError) as error:
        raise ValueError(message) from error
    return commit
