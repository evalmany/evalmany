# Case sampling

Both eval forms accept the run option `sample: {cases, seed}`.

- It is off by default.
- `cases` is an integer from 1 through 2^53 − 1.
- `seed` is a non-empty string with no unpaired UTF-16 surrogates.
- Refuse unknown sample keys.
- Validate and copy the rule when the run or suite is created.
- The library reads no environment variable.

Sample the registered dataset before filters, skip marks and runner test selection.
The [dataset hash](hashes.md) covers all cases. Sampling does not waive dataset
validation: a case id with an unpaired surrogate is invalid even if not selected.
If the dataset has no more than `cases` cases, select every case without ranking them.
Otherwise select exactly `cases` cases:

1. Group by tag set. Ignore tag order and duplicates; missing tags and `[]` are the
   same set. Do not normalize or fold text.
2. In each group rank cases by the unsigned bytes of the **ranking digest**,
   `SHA-256(UTF-8(seed + "\n" + caseId))`, with no byte order mark.
   Break ties by case id in UTF-16 code-unit order.
3. Rank groups by their first case using the same order. If there are more groups than
   slots, select the first case of each of the first `cases` groups. Otherwise select the
   first case of every group.
4. Fill the remaining slots by highest averages. The first extra case of a group has
   priority `group size / 1`, the second `group size / 2`, and so on, in case rank order.
   Compare these fractions exactly, highest first. Break ties by group rank. A group has
   no more extra slots after its last case.

Run selected cases in the original dataset order. Adding a case does not change
the ranking digest or relative rank of existing cases. Selection can change
when cases or tags change.

Sampled-out cases are not runner tests, are not passed to `filter`, have no case results
or events, and do not enter set checks or pass rates. The usual runner selection, filters
and marks still apply to the selected cases. A manual run exposes the selected cases in
order and refuses a request to run a sampled-out case.

[Shared selection cases](fixtures/sampling.json) pin the selected ids in dataset order.
[Run files](run-files.md) specify the metadata; [CLI output](cli.md#compare-sampled-runs)
specifies the gate.
