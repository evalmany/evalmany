"""Zone-less --since uses JavaScript's local DST gap and fold choices."""

from __future__ import annotations

import json
import os
import subprocess
import sys


def test_since_in_dst_gap_and_fold_uses_the_local_zone() -> None:
    # A child gets its timezone before the C runtime and the parser's cache are initialized.
    environment = {**os.environ, "TZ": "EST5EDT,M3.2.0/2,M11.1.0/2"}
    script = """
import json
from trialkit.cli._args import parse
from trialkit.cli._time import iso_string
values = []
for text in ('2026-03-08T02:30', '2026-11-01T01:30'):
    result = parse(['report', 'history', '--format=json', '--since', text])
    assert result.summary is not None and result.summary.since is not None
    values.append(iso_string(result.summary.since))
print(json.dumps(values))
"""
    child = subprocess.run(
        [sys.executable, "-c", script],
        env=environment,
        check=True,
        capture_output=True,
        text=True,
        timeout=10,
    )
    assert json.loads(child.stdout) == ["2026-03-08T07:30:00.000Z", "2026-11-01T05:30:00.000Z"]
