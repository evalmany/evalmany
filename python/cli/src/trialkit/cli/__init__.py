"""The trialkit command line."""

from ._history.read import read_comparison_history
from ._main import main

__all__ = ["main", "read_comparison_history"]
