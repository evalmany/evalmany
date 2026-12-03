"""Build real wheels offline and check their namespace modules and metadata."""

from __future__ import annotations

from pathlib import Path

from python.core.tests.support import assert_wheel_license, assert_wheel_requirements, built_wheel

ROOT = Path(__file__).resolve().parents[3]


_MODULES = {
    "__init__.py",
    "_audio_pcm.py",
    "_common.py",
    "_json_similarity.py",
    "_lexical.py",
    "_list_match.py",
    "_loop_check.py",
    "_lowercase.py",
    "_lowercase_data.py",
    "_numeric_set.py",
    "_schema.py",
    "_text.py",
    "_tool_calls.py",
    "_tool_policy.py",
    "_voice_evidence.py",
    "_voice_signal.py",
    "audio.py",
    "py.typed",
}


def test_wheel_contents_and_requirements(tmp_path: Path) -> None:
    with built_wheel("trialkit-scorers", tmp_path) as (archive, metadata):
        names = archive.namelist()
        assert {name for name in names if not name.endswith("/") and ".dist-info/" not in name} == {
            f"trialkit/scorers/{module}" for module in _MODULES
        }
        assert "trialkit/__init__.py" not in names
        assert_wheel_requirements(metadata, "trialkit-core>=0.1.0,<0.2")
        assert metadata["Requires-Python"] == ">=3.11"
        assert_wheel_license(
            archive,
            metadata,
            expression="MIT AND Unicode-3.0",
            notices=(ROOT / "python/scorers/UNICODE-LICENSE",),
        )
