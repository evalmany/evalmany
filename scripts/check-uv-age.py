"""uv applies exclude-newer during resolution, not when reusing an existing lock."""

import tomllib
from datetime import UTC, datetime, timedelta
from pathlib import Path

policy = tomllib.loads(Path("pyproject.toml").read_text("utf8"))["tool"]["uv"]
if policy.get("exclude-newer") != "7 days":
    raise SystemExit('Set exclude-newer = "7 days" in [tool.uv].')

now = datetime.now(UTC)
exceptions = policy.get("exclude-newer-package", {})
constraints = policy.get("constraint-dependencies", [])
reviewed = set()
errors = []
root = Path.cwd().resolve()
lock = tomllib.loads(Path("uv.lock").read_text("utf8"))
members = set(lock.get("manifest", {}).get("members", []))
for package in lock["package"]:
    name = package["name"]
    pin = f"{name}=={package['version']}"
    source = package["source"]
    if "registry" not in source:
        local = source.get("editable", source.get("virtual"))
        if name in members and local is not None and (root / local).resolve().is_relative_to(root):
            continue
        errors.append(f"{pin}: cannot check release age for a non-registry dependency.")
        continue
    files = list(package.get("wheels", []))
    if "sdist" in package:
        files.append(package["sdist"])
    if not files or any("upload-time" not in file for file in files):
        errors.append(f"{pin}: missing upload-time; regenerate uv.lock.")
        continue
    # Trust the lockfile's upload times: only Dependabot updates qualify for auto-merge.
    newest = max(datetime.fromisoformat(file["upload-time"]) for file in files)
    # A uv package cutoff alone would exempt every version up to that date.
    if name in exceptions and pin in constraints:
        reviewed.add(name)
        value = exceptions[name]
        try:
            cutoff = datetime.fromisoformat(value)
        except (TypeError, ValueError):
            cutoff = None
        if cutoff is not None:
            if cutoff.tzinfo is None and len(value) == 10:
                cutoff = cutoff.replace(tzinfo=UTC)
            if cutoff.tzinfo is not None and newest <= cutoff <= now:
                continue
        errors.append(f"{pin}: use a UTC cutoff between {newest.isoformat()} and now.")
    age = now - newest
    if age < timedelta(days=7):
        errors.append(
            f"{pin}: latest file is {age // timedelta(hours=1)} hours old; wait 7 days or review "
            f'and add exclude-newer-package = {{ "{name}" = "{newest.isoformat()}" }} and '
            f'constraint-dependencies = ["{pin}"] in [tool.uv].'
        )
errors.extend(
    f"{name}: exclude-newer-package requires a locked name==version constraint."
    for name in exceptions.keys() - reviewed
)
if errors:
    raise SystemExit("\n".join(errors))
