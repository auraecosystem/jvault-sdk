# `api-live-capture.json`

A byte-for-byte capture of what JVault's public API v1 actually returned —
headers and bodies, not a hand-written approximation — and what
`src/api/contract.test.ts` decodes.

It exists because a unit test written against the documented schema cannot
catch a rename on either side. The endpoint once emitted `reward_streams`
while this package's decoder read `streams`, and every test on both sides
passed. A real capture is the only check neither side can talk itself out of.

## Regenerating it

The capture is taken by JVault, against the live service, and vendored here —
it cannot be produced from this repository, and it is **not** editable by hand:
correcting a capture by editing it destroys the one property that makes it
worth having. If you believe a value in it is wrong, that is a report to file,
not a diff to write.

It is refreshed whenever the wire schema changes, in the same release that
bumps `SCHEMA_REV` (currently `5`). If you are integrating and the live API
disagrees with this file, the file is the older of the two — check
`capturedAt`.

## What the current file is

Taken 2026-08-02 at `SCHEMA_REV 5`, after the removal of
`start_time_is_original` and the switch to establishing a reward stream's
original start by `(end_time, distribution_speed)`.

The captured pool — VWS, `EQAoRRSI5xppnJLk-yxNsK0An_FNBtgYAOMthWy_fka7PRdb` —
is deliberately one of the three whose starts the old key-based replay got
wrong. Its five `start_time`s here are the established originals, so a
regression that reintroduces key-based matching shows up as changed values
rather than as a missing field.
