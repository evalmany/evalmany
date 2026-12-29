"""Inspect the files that consumers receive without extracting them to disk."""

import email
import gzip
import json
import re
import sys
import tarfile
import zipfile
from pathlib import Path
from typing import Any


def contents(path: Path) -> dict[str, bytes]:
    if path.suffix == ".whl":
        with zipfile.ZipFile(path) as wheel:
            return {name: wheel.read(name) for name in wheel.namelist() if not name.endswith("/")}
    files = {}
    with tarfile.open(path) as archive:
        for item in archive:
            if item.isdir():
                continue
            name = item.name.split("/", 1)[1]
            if not item.isfile() or name in files:
                raise ValueError(f"Unexpected archive entry {item.name}")
            stream = archive.extractfile(item)
            if stream is None:
                raise ValueError(item.name)
            files[name] = stream.read()
    return files


SHARED = r"cli-help\.txt|workflow-template\.yml|report-v1\.html"
NPM = (
    r"package\.json|dist/(?:esm|cjs)/(?:[\w-]+/)*"
    rf"(?:[\w.-]+\.(?:js|cjs|d\.ts|d\.cts)|package\.json|{SHARED})"
)
SOURCE = rf"(?:[\w-]+/)+(?:[\w-]+\.py|py\.typed|[\w.-]+\.json|{SHARED})"
WHEEL = r"[\w.-]+\.dist-info/(?:METADATA|WHEEL|RECORD|entry_points\.txt|licenses/[\w.-]+)"


def inspect_format(path: Path) -> None:
    """PyPI warns about GNU tar headers, and will refuse them."""
    data = gzip.decompress(path.read_bytes())
    with tarfile.open(path) as archive:
        for item in archive:
            if data[item.offset + 257 : item.offset + 265] != b"ustar\x0000":
                raise ValueError(f"{path.name}: {item.name} is not in the pax tar format")


def inspect_files(path: Path, package: dict[str, Any], files: dict[str, bytes]) -> None:
    npm = package["registry"] == "npm"
    wheel = path.suffix == ".whl"
    allowed = (
        NPM
        if npm
        else SOURCE + "|" + WHEEL
        if wheel
        else "src/" + SOURCE + r"|PKG-INFO|pyproject\.toml(?:\.orig)?|_build\.py"
    )
    # uv keeps the input manifest alongside the normalized one in the sdist.
    if "pyproject.toml.orig" in files:
        original = Path(package["dir"], "pyproject.toml").read_bytes()
        if files["pyproject.toml.orig"] != original:
            raise ValueError(f"{path.name}: unexpected original manifest")
    for name in files:
        if re.search(r"(^|/)(\.|tests?/|__pycache__/)|\.(test|spec)\.", name) or not re.fullmatch(
            allowed + r"|LICENSE|UNICODE-LICENSE|DISCLOSURE|README\.md", name
        ):
            raise ValueError(f"{path.name}: unexpected file {name}")
    notices = [Path("LICENSE"), *Path(package["dir"]).glob("*-LICENSE")]
    for notice in notices:
        matches = [data for name, data in files.items() if Path(name).name == notice.name]
        if len(matches) != 1:
            raise ValueError(f"{path.name}: expected one {notice.name}, found {len(matches)}")
        if matches[0].decode().replace("\r\n", "\n") != notice.read_text("utf8"):
            raise ValueError(f"{path.name}: wrong {notice.name}")


def inspect(path: Path, package: dict[str, Any], commit: str) -> None:
    files = contents(path)
    if path.name.endswith(".tar.gz"):
        inspect_format(path)
    inspect_files(path, package, files)
    npm = package["registry"] == "npm"
    if npm:
        meta = json.loads(files["package.json"])
        if meta.get("private"):
            raise ValueError(f"{path.name} is private")
        identity = meta["name"], meta["version"]
        typed = any(name.endswith(".d.ts") for name in files)
        license_text = meta["license"]
    else:
        (metadata,) = [
            data
            for name, data in files.items()
            if name.endswith(".dist-info/METADATA") or name == "PKG-INFO"
        ]
        message = email.message_from_bytes(metadata)
        identity = message["Name"], message["Version"]
        typed = any(name.endswith("/py.typed") for name in files)
        license_text = message["License-Expression"]
        if not message.get_payload():
            raise ValueError(f"{path.name}: no README in metadata")
    if (
        identity != (package["name"], package["version"])
        or not typed
        or license_text not in {"MIT", "MIT AND Unicode-3.0"}
        or (path.suffix != ".whl" and not files.get("README.md"))
    ):
        raise ValueError(f"{path.name}: check identity {identity}, license, README and types")
    if package["cli"]:
        suffix = "/init/action-commit.js" if npm else "/cli/_version.py"
        (source,) = [data for name, data in files.items() if name.endswith(suffix)]
        pins = re.findall(
            r"""^.*?ACTION_COMMIT = ['"]([a-f0-9]{40})['"]""", source.decode(), re.MULTILINE
        )
        if pins != [commit]:
            raise ValueError(f"{path.name}: action pin {pins} differs from {commit}")


manifest = json.load(sys.stdin)
for package in manifest["packages"]:
    for entry in package["files"]:
        inspect(Path(sys.argv[1]) / entry["file"], package, manifest["commit"])
