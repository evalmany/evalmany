import tomllib
from pathlib import Path

from trialkit.core import VERSION


def test_the_version_in_the_events_is_the_version_of_the_distribution() -> None:
    pyproject = Path(__file__).resolve().parents[1] / "pyproject.toml"
    assert tomllib.loads(pyproject.read_text("utf-8"))["project"]["version"] == VERSION
