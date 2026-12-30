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
for package in tomllib.loads(Path("uv.lock").read_text("utf8"))["package"]:
    if "registry" not in package["source"]:
        continue
    name = package["name"]
    pin = f"{name}=={package['version']}"
    files = list(package.get("wheels", []))
    if "sdist" in package:
        files.append(package["sdist"])
    if not files or any("upload-time" not in file for file in files):
        errors.append(f"{pin}: missing upload-time; regenerate uv.lock.")
        continue
    newest = max(datetime.fromisoformat(file["upload-time"]) for file in files)
    # A uv package cutoff alone would exempt every version up to that date.
    if name in exceptions and pin in constraints:
        reviewed.add(name)
        if newest <= datetime.fromisoformat(exceptions[name]) <= now:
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
