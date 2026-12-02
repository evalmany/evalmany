from __future__ import annotations

import os
from collections.abc import Callable
from pathlib import Path

import pytest


@pytest.fixture
def symlink() -> Callable[[Path, Path, str], None]:
    """Skip on a developer host without link privileges; CI must exercise links."""

    def link(target: Path, name: Path, kind: str) -> None:
        try:
            name.symlink_to(target, target_is_directory=kind == "dir")
        except (OSError, NotImplementedError) as error:
            if os.environ.get("CI", "").lower() not in {"", "0", "false"}:
                raise
            pytest.skip(f"this host cannot make a symbolic link: {error}")

    return link
