# packages/cli/

Pitfalls of the `trialkit` command line: `compare`, its gate and its reports. The rules of [AGENTS.md](../../AGENTS.md) and [packages/AGENTS.md](../AGENTS.md) apply too.

## Known pitfalls

- **Pitfall:** Rates compared over different case sets (a new hard case looks like a regression). **Do this:** Compare over the cases both runs have; list the others.
- **Pitfall:** A matrix eval (one run per model) compared by eval name only paired different models. **Do this:** Pair runs by eval name and series labels (`--by model`).
- **Pitfall:** A gate that fails on any single case flip (20 cases at 90% per trial, with a majority of 3, failed an unchanged prompt in about 42% of comparisons). **Do this:** Gate on tagged cases, set checks and the rate interval; list other flips without gating them. Tagged flips remain strict.
- **Pitfall:** A gate on pass rates passed when every case ended in `error` (an outage): errors leave both rates, so `compare` said `No regression detected.` and exited 0. **Do this:** A case that had a verdict and ended in `error` is its own reason to fail; a series with no verdict in both runs is not compared; test a head run in which every case errors.
- **Pitfall:** A matrix without a `model` label passed the gate: `compare` took the latest run of three and exited 0. **Do this:** Fail when a side has several completed runs that no `--by` label tells apart (`--by=` is the way out); test it with unlabeled runs.
- **Pitfall:** A `beforeAll` that builds fixtures with the default 10 s hook limit timed out on a starved CI core, and the `afterAll` removed the folder while the hook still wrote (`ENOTEMPTY` hid the timeout). **Do this:** `useFixtures` in `packages/cli/test/helpers.ts`: an explicit hook limit, and the removal waits for the build.
- **Pitfall:** Values compared by the text that a report shows: a config field `null` and the string `"null"`, `1` and `"1"`, a label `-` and a missing label, and two configs with one short hash made one series, so `compare` paired their runs and hid a regression. Label changes, config differences and `--base-config x=null` did the same. **Do this:** Compare by the value (the exact label, the full `configHash`, the canonical JSON of a field), and show the text: `groupSeries` for series, `apart` and `difference` in `value.ts` for changes and differences, `fieldMatch` for `--base-config`; quote a string or show a hash in full only to tell two values apart; test each pair.
