"""The replay wheel contains only its namespace, typing marker and LF license."""

from __future__ import annotations

import email
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

from packaging.requirements import Requirement

from python.core.tests.support import assert_wheel_license

ROOT = Path(__file__).resolve().parents[3]
MODULES = {
    "__init__.py",
    "_cassette.py",
    "_close.py",
    "_errors.py",
    "_files.py",
    "_http.py",
    "_json.py",
    "_state.py",
    "_transport.py",
    "_types.py",
    "httpx.py",
    "httpx2.py",
    "py.typed",
}


def test_wheel_contents_and_metadata(tmp_path: Path) -> None:
    uv = shutil.which("uv")
    assert uv is not None, "uv is required to build the wheel"
    subprocess.run(
        [
            uv,
            "build",
            "--package",
            "trialkit-replay",
            "--wheel",
            "--out-dir",
            str(tmp_path),
            "--no-build-isolation",
            "--offline",
            "--python",
            sys.executable,
        ],
        cwd=ROOT,
        check=True,
        capture_output=True,
        text=True,
        timeout=180,
    )
    (wheel,) = tmp_path.glob("*.whl")
    with zipfile.ZipFile(wheel) as archive:
        names = archive.namelist()
        assert {name for name in names if not name.endswith("/") and ".dist-info/" not in name} == {
            f"trialkit/replay/{name}" for name in MODULES
        }
        assert "trialkit/__init__.py" not in names
        (metadata_name,) = [name for name in names if name.endswith(".dist-info/METADATA")]
        metadata = email.message_from_bytes(archive.read(metadata_name))
        assert metadata["Name"] == "trialkit-replay"
        requirements = {
            requirement.name: (
                {str(specifier) for specifier in requirement.specifier},
                str(requirement.marker),
            )
            for requirement in map(Requirement, metadata.get_all("Requires-Dist", []))
        }
        assert requirements == {
            "trialkit-core": ({">=0.1.0", "<0.2"}, "None"),
            "httpx": ({">=0.28.1", "<0.29"}, 'extra == "httpx"'),
            "httpx2": ({">=2.12", "<3"}, 'extra == "httpx2"'),
            "trialkit-judge": ({">=0.1.0", "<0.2"}, 'extra == "judge"'),
        }
        assert metadata["Requires-Python"] == ">=3.11"
        assert_wheel_license(archive, metadata)
    assert (ROOT / "python/replay/LICENSE").read_bytes() == (ROOT / "LICENSE").read_bytes().replace(
        b"\r\n", b"\n"
    )


def test_import_and_file_api_do_not_import_integrations() -> None:
    program = """
import importlib.abc
import sys
class Block(importlib.abc.MetaPathFinder):
    def find_spec(self, fullname, path=None, target=None):
        if fullname.startswith(("httpx", "trialkit.judge")):
            raise AssertionError("unexpected integration import: " + fullname)
sys.meta_path.insert(0, Block())
from trialkit.replay import read_cassette, write_cassette
assert callable(read_cassette) and callable(write_cassette)
"""
    result = subprocess.run(
        [sys.executable, "-c", program],
        cwd=ROOT,
        check=False,
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert result.returncode == 0, result.stdout + result.stderr


def test_native_adapter_does_not_require_anyio_at_import() -> None:
    program = """
import sys
import httpx2
sys.modules["anyio"] = None
from trialkit.replay.httpx2 import replay_transport
assert isinstance(replay_transport([]), httpx2.BaseTransport)
"""
    result = subprocess.run(
        [sys.executable, "-c", program],
        cwd=ROOT,
        check=False,
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert result.returncode == 0, result.stdout + result.stderr
