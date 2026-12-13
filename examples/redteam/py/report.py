"""`pnpm report:py`: the cases of each `rt:` tag in one run of the defended Pip."""

from __future__ import annotations

from redteam_app.comparison import report_tags

if __name__ == "__main__":
    print(report_tags("defended"), end="")
