## What changed and why

<!-- What changed, and why it was needed. Link the issue if there is one. -->

## Evidence

<!-- The checks you ran and their results. For a fix: the failure before and the pass after. -->

## Checklist

- [ ] A behavior change has a test that fails without it: I broke the code once, saw it fail, and say so above.
- [ ] A behavior that both languages share is changed in both TypeScript and Python, with its contract in `spec/` first.
- [ ] A scorer whose logic changed has a new `version` (once per scorer in this PR).
- [ ] The docs that the "Keep the docs current" list of AGENTS.md names are updated, or none apply.
- [ ] No test or automatic CI job makes a paid or model call.
- [ ] A new package, a public API change, or an event-schema or spec change has a design issue: link it here.
- [ ] I ran `pnpm refresh` and `pnpm check:merge`, or I say here which checks I could not run.
