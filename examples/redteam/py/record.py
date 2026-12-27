"""Records the fake backend of `redteam_app/fakes.py` into `cassette.json`. It calls no model."""

from __future__ import annotations

from redteam_app.cassette import CASSETTE, record_cassette

from evalmany.replay import write_cassette

if __name__ == "__main__":
    recorded = record_cassette()
    write_cassette(CASSETTE, recorded)
    print(f"Wrote {len(recorded)} recorded requests to {CASSETTE}")
