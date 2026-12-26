# Vendored canopy contract vectors

The three JSON files here are byte copies of canopy's contract vector files and recorded Hare frames. canopy defines them; this package only
tests against them.

| File | canopy source | git blob |
|------|---------------|----------|
| `heartbeat_vectors.json` | `src/canopy/contracts/heartbeat_vectors.json` | `cc10af4e9fc30111de2073006a543ff7d9cffa04` |
| `write_outcome_vectors.json` | `src/canopy/contracts/write_outcome_vectors.json` | `8ef6e0d8f1e2bae54221aeef2362bbb0827bbc16` |
| `hare-char-arrays.json` | `tests/canopy/hare/fixtures/hare-char-arrays.json` | `22510c9450b91f022400a0c8ae888379cbd40c49` |

`write_outcome_vectors.json` last changed in canopy commit `b3bc6cc8352f0b161f1c475a0d1e42192246db33`, which adds
the refused rows of canopy's API-key check (`access-refused-*`), and `heartbeat_vectors.json` in
`6feba9987b2c7b2c1a6f5d56f43fad500c7c53cf`, which is on canopy `main`. `git hash-object <file>` here must print the
blob above, and equal `git rev-parse <that commit>:<canopy source>`. `hare-char-arrays.json` belongs to
the `charArrays` option of Hare's `subscribe` message; the blob above identifies it. canopy records it from its own
server with `CANOPY_RECORD_VECTORS=1` and `tests/canopy/hare/test_char_arrays.py`.

- `heartbeat_vectors.json`: what a heartbeat's `reachable` and `writes` fields mean and what the viewer shows for
  them. Read by `src/hare/HarePVService.test.ts`.
- `write_outcome_vectors.json`: the write-outcome table, one row per way a screen write can end. Read by
  `src/hare/submit.test.ts`, which checks `src/hare/writeOutcome.ts` against it.
- `hare-char-arrays.json`: Hare frames for CA CHAR arrays, to a client that asked for the numbers form
  (`charArrays: "numbers"`) and to one that did not. Read by
  `src/hare/HarePVService.charArrays.test.ts`, which replays them.

## Rules

- Never edit or reformat these files here. `.prettierignore` excludes this directory.
- canopy's `tests/canopy/contracts/test_heartbeat_vectors_vendor.py`, `test_write_outcome_vectors_vendor.py` and
  `tests/canopy/hare/test_char_arrays_vendor.py` compare the raw bytes of these copies with canopy's files when
  `CANOPY_SCHEMA_SIBLINGS` points at a checkout of this repo.
- To update: change the file in canopy first (re-record `hare-char-arrays.json` there), copy it here byte for byte,
  and update the commit and blobs above.
