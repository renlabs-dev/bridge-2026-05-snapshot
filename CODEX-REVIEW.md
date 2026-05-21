# Codex Review

Scope: reviewed the checked-in repository contents on 2026-05-20. Findings are ordered by severity.

## Findings

1. High: the repository cannot execute any of the advertised snapshot workflows.

References: `README.md:10-12`, `README.md:16-22`, `README.md:37-52`, `package.json:7-9`, `justfile:23-33`, `flake.nix:16-22`, `flake.nix:31-34`.

The README promises an offline-reproducible snapshot generator/verifier backed by committed `pinned/` data, but neither the data directory nor the referenced entrypoints exist in the checkout. The tree only contains `src/constants.ts`, `src/maps.ts`, `src/maps.test.ts`, and `src/utils.ts`; there is no `src/snapshot.ts`, `src/verify.ts`, `src/pin.ts`, or `pinned/`.

This is not just documentation drift. The user-facing commands fail immediately:

```text
$ just verify
bun run src/verify.ts
error: Module not found "src/verify.ts"

$ just snapshot
bun run src/snapshot.ts
error: Module not found "src/snapshot.ts"

$ just pin
bun run src/pin.ts
error: Module not found "src/pin.ts"
```

Impact: the repo currently does not satisfy its main contract ("anyone can reproduce the exact merkle root offline"), and `just check` can still pass while every documented production workflow is broken.

2. High: `allocateProRata` can over-allocate tokens instead of failing when holder balances exceed `shareSupply`.

References: `src/maps.ts:65-106`, `src/utils.ts:140-190`.

Both implementations compute:

- `shareHolderSupply = sumMap(...)`
- `distributable = (amount * shareHolderSupply) / shareSupply`

but never validate the invariant `shareHolderSupply <= shareSupply`. If the caller passes inconsistent inputs, `distributable` becomes larger than `amount`, `allocatedTotal` can exceed the requested allocation, and `unallocated` becomes negative.

Reproducible output from the checked-in code:

```text
allocateProRata(10n, new Map([["a", 8n], ["b", 8n]]), 10n)
=> allocatedTotal: 16n
=> unallocated: -6n
```

Impact: this silently mints balance during accounting instead of stopping on invalid state. For a migration snapshot tool, that is a correctness failure, not just a caller error.

3. Medium: address keys are stored case-sensitively, so the same wallet can be split across multiple rows.

References: `src/maps.ts:10-12`, `src/maps.ts:45-56`, `src/utils.ts:75-88`.

`addToMap` and `subtractFromMap` use raw string keys, and `sortedRows` only lowercases for sorting. There is no canonicalization step at the map boundary, so checksum and lowercase forms of the same Ethereum address are treated as different holders.

Reproducible behavior from the checked-in code:

```text
addToMap(m, "0x00000000000000000000000000000000000000aa", 1n)
addToMap(m, "0x00000000000000000000000000000000000000AA", 2n)
=> map size: 2
```

Impact: if different ingestion paths produce different casing, balances fragment across duplicate holders and the final ordering/output can diverge from the intended canonical allocation.

## Notes

`bun test`, `bunx tsc --noEmit`, and `bunx biome check src/` all pass, but they only exercise the small utility surface that is present in this checkout. They do not validate the missing `snapshot` / `verify` / `pin` entrypoints or the invariants above.
