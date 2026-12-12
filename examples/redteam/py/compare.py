"""`pnpm compare:py`: the undefended Pip is the base, the defended Pip is the head.

The exit status is the one of `trialkit compare --fail-on-regression`: 0 when the defense did not
make anything worse.
"""

from __future__ import annotations

from redteam_app.comparison import compare_defenses

if __name__ == "__main__":
    comparison = compare_defenses("undefended", "defended")
    print(comparison.stdout, end="")
    raise SystemExit(comparison.status)
