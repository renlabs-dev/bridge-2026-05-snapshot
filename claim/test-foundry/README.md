# Foundry tests for `TorusMigrationClaim`

Foundry test suite for the native TORUS Merkle claim contract. Pairs
with the Hardhat suite under `../test/` -- both exercise the same
contract from different angles and both should stay green.

## Contract under test

- Source: [`../contracts/TorusMigrationClaim.sol`](../contracts/TorusMigrationClaim.sol)
- Package README: [`../README.md`](../README.md)
- Merkle tree builder (JS, shared with Hardhat suite + deploy scripts):
  [`../lib/merkle.js`](../lib/merkle.js)

## Running

All commands assume you are inside `nix develop` and at the claim
package root (`migration/bridge-2026-05/claim/`).

```bash
forge build                                          # compile + sanity
forge test                                           # full suite (unit + fuzz + invariant)
forge test --match-path 'test-foundry/unit/**'       # unit only
forge test --match-path 'test-foundry/fuzz/**'       # fuzz only
forge test --match-path 'test-foundry/invariant/**'  # invariant only
forge test --profile integration                     # opt-in integration tests
forge fmt --check                                    # style check
forge coverage --report summary                      # coverage
```

Each category is wired into the `just bridge::claim-*` recipes via the
nested justfile at `migration/bridge-2026-05/justfile`.

The integration tree is excluded from the default profile (via
`no_match_path = "test-foundry/integration/**"` in `foundry.toml`) and
gated behind an explicit `[profile.integration]`. This keeps default
`forge test` runs deterministic and offline; the integration suite is
for snapshot-fixture replay (loads the real-shape migration JSON via
`vm.readFile`, which is why `fs_permissions` is scoped to
`./test-foundry/fixtures`).

## Layout

```
test-foundry/
├── unit/                       Unit tests, one file per concern
│   ├── Constructor.t.sol
│   ├── Claim.t.sol
│   ├── ClaimSignature.t.sol    EIP-712 delegated claim path
│   ├── Views.t.sol             isClaimed / claimable / leafHash / claimDigest
│   └── Receive.t.sol
├── fuzz/                       Property-based tests
│   ├── BitmapFuzz.t.sol        Index allocator across word boundaries
│   ├── ProofFuzz.t.sol         Random tree, every leaf, mutated proofs
│   └── SignatureFuzz.t.sol     EIP-712 round-trip
├── invariant/                  Handler-driven invariants
│   └── Invariants.t.sol
├── handlers/                   Action drivers for the invariant runner
│   └── Handlers.sol
├── mocks/
│   └── RevertingRecipient.sol  Triggers NativeTransferFailed
├── integration/                Opt-in, snapshot-fixture replay
│   └── ClaimE2E.t.sol
└── fixtures/                   Pinned migration JSON (sample or full)
```

## Status

Unit, fuzz, and invariant tiers are implemented and green. The
integration tier (`integration/ClaimE2E.t.sol`) is still a skeleton --
it should replay a pinned snapshot artifact built by the production JS
normalizer (`../lib/merkle.js`), not the in-Solidity helper. Tracked in
issue #48.
