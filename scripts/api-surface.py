"""Print the public API of each Python distribution under ROOT/python as one JSON object.

The object maps a distribution name to its snapshot text. `scripts/api-surface.mjs` writes it to
`api/python/<distribution>.txt`. The snapshot is the stub (`.pyi`) that mypy's `stubgen` makes from
the source of each module of the distribution: it keeps `__all__`, signatures, defaults, properties,
`TypedDict` keys and protocols, and it reads source, not runtime objects, so the Python version
does not change it.
"""

import ast
import json
import os
import re
import sys
import tempfile
import tomllib
from pathlib import Path

from mypy.stubgen import main as stubgen

# One fixed option set: read the source without importing it; analyze it for `__all__`.
OPTIONS = ["--no-import", "--quiet"]
IMPORT = re.compile(r"^(?:from (?P<from>\S+) import |import (?P<names>.+))", re.MULTILINE)


def _module_folders(source: Path, modules: list[str]) -> list[str]:
    folders = [Path(*module.split(".")).as_posix() for module in modules]
    return [folder for folder in folders if (source / folder).is_dir()]


def _stubs(source: Path, folders: list[str]) -> dict[str, str]:
    """The stub of each module of the folders, by path relative to the folder of its package."""
    with tempfile.TemporaryDirectory() as output:
        previous = Path.cwd()
        os.chdir(source)
        try:
            stubgen([*OPTIONS, "-o", output, *folders])
        finally:
            os.chdir(previous)
        return {
            file.relative_to(output).as_posix(): file.read_text("utf-8")
            for file in Path(output).rglob("*.pyi")
        }


def _stub_of(stubs: dict[str, str], module: str, importer: str) -> str | None:
    """The path of the stub that `from <module> import ...` in the stub `importer` names."""
    parts = module.lstrip(".").split(".") if module.strip(".") else []
    dots = len(module) - len(module.lstrip("."))
    if dots:
        package = importer.split("/")[:-1]
        parts = [*package[: len(package) - (dots - 1)], *parts]
    # The stubs are in folders of their packages, without the namespace folder `evalmany`.
    for start in (0, 1) if parts[:1] == ["evalmany"] else (0,):
        path = "/".join(parts[start:])
        for candidate in (f"{path}.pyi", f"{path}/__init__.pyi"):
            if candidate in stubs:
                return candidate
    return None


def _is_public(path: str) -> bool:
    parts = path.removesuffix(".pyi").split("/")
    if parts[-1] == "__init__":
        parts.pop()
    return not any(part.startswith("_") for part in parts)


def _imported(stub: str) -> list[str]:
    """The modules that a stub imports, under any name: `import x as y`, `from x import a as b`."""
    modules = []
    for match in IMPORT.finditer(stub):
        if match["from"]:
            modules.append(match["from"])
        else:
            modules.extend(name.split(" as ")[0].strip() for name in match["names"].split(","))
    return modules


def _public_stubs(stubs: dict[str, str]) -> list[str]:
    """The stubs of the public modules (no `_` in the name) and, transitively, of each module of
    the distribution that they import.

    A public module re-exports names that a private module defines, under the same name or another
    (`from ._definitions import AtLeast as Limit`), and a signature can use a type of one. The
    stubs keep only the imports that they use. A private module that no stub imports stays out.
    """
    selected: list[str] = []
    queue = [path for path in sorted(stubs) if _is_public(path)]
    while queue:
        path = queue.pop()
        if path not in selected:
            selected.append(path)
            queue.extend(
                found
                for module in _imported(stubs[path])
                if (found := _stub_of(stubs, module, path))
            )
    return sorted(selected)


# Stubgen emits these declarations without their right-hand sides.
ELIDED = re.compile(r"^(\w+): (TypeAlias|Incomplete)$", re.MULTILINE)
TYPE_FORMS = {"Callable", "Literal"}


def _implicit_alias(value: ast.expr) -> bool:
    if isinstance(value, ast.Subscript):
        return isinstance(value.value, ast.Name) and value.value.id in TYPE_FORMS
    if isinstance(value, ast.BinOp) and isinstance(value.op, ast.BitOr):
        return (
            _implicit_alias(value.left)
            or _implicit_alias(value.right)
            or (isinstance(value.left, ast.Name) and isinstance(value.right, ast.Name))
        )
    return False


def _restore_aliases(stub: str, source: Path) -> str:
    elided = dict(ELIDED.findall(stub))
    if not elided:
        return stub
    restored = {}
    for node in ast.parse(source.read_text("utf-8")).body:
        if isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            name = node.target.id
            if node.value is not None and elided.get(name) == "TypeAlias":
                restored[name] = f"{name}: TypeAlias = {ast.unparse(node.value)}"
        elif isinstance(node, ast.Assign) and _implicit_alias(node.value):
            for target in node.targets:
                if isinstance(target, ast.Name) and elided.get(target.id) == "Incomplete":
                    restored[target.id] = f"{target.id} = {ast.unparse(node.value)}"
    return ELIDED.sub(lambda match: restored.get(match[1], match[0]), stub)


def _snapshots(root: Path) -> dict[str, str]:
    snapshots = {}
    for pyproject in sorted(root.glob("python/*/pyproject.toml")):
        data = tomllib.loads(pyproject.read_text("utf-8"))
        modules = data["tool"]["uv"]["build-backend"]["module-name"]
        source = pyproject.parent / "src"
        folders = _module_folders(source, [modules] if isinstance(modules, str) else modules)
        name = data["project"]["name"]
        stubs = _stubs(source, folders)
        sources = {Path(folder).name: source / Path(folder).parent for folder in folders}
        parts = []
        for path in _public_stubs(stubs):
            original = (sources[path.split("/", 1)[0]] / path).with_suffix(".py")
            parts.append(f"=== {path} ===\n{_restore_aliases(stubs[path], original)}\n")
        snapshots[name] = f"# {name}\n\n{''.join(parts)}"
    return snapshots


if __name__ == "__main__":
    sys.stdout.write(json.dumps(_snapshots(Path(sys.argv[1]).resolve())))
