# TorusEVM Migration Claim

Native TORUS claim contract for the claim-based migration path.

```text
migration JSON -> Merkle root -> funded claim contract -> user claim on TorusEVM
```

The contract stores:

```text
merkleRoot
totalClaimed
claimed bitmap
```

It does not store the full migration JSON onchain. `claimTo` submits `index`,
`account`, `recipient`, `amount`, and a Merkle proof. Self-claims require
`msg.sender == account`; delegated claims require an EIP-712 signature from
`account` authorizing the recipient.

Contract invariant:

```text
native TORUS paid out only if leaf(index, account, amount) is in merkleRoot
each index can be claimed once
no admin, no mutable root, no pause, no sweep path
```

TorusEVM RPC:

```sh
https://api.torus.network
```

## Build, test, verify

The contract source is [`contracts/TorusMigrationClaim.sol`](contracts/TorusMigrationClaim.sol);
the Foundry suite is in [`test-foundry/`](test-foundry). Compiler settings are
pinned in [`foundry.toml`](foundry.toml): solc 0.8.24, optimizer 200 runs, EVM
version **paris** (TorusEVM has no `PUSH0`, so the deployed bytecode targets
paris). Run from the repo root:

```sh
just claim-build          # forge build
just claim-test           # forge test (unit + fuzz + invariant)
```

The Merkle root and per-address proof bundle come from the canonical generator
in this repo (`src/`), not from this contract toolkit: `nix build .#proofs` for
the reproducible bundle, or `bun run src/snapshot.ts` for a cold run. The
generator keeps unresolved smart-contract recipients out of the claim set and
writes them to
[`pinned/output/torus-migration-snapshot.contract-custody.json`](../pinned/output/torus-migration-snapshot.contract-custody.json)
(see [MANUAL-CLAIM.md](MANUAL-CLAIM.md)). The constructor takes a single
`bytes32 merkleRoot`; the root is frozen at deploy with no admin recovery path,
so do not hand-copy it -- the proofs build asserts the baked root.

Verify the deployed contract against this source (reads the live chain):

```sh
just check-deployed       # or: nix run .#check-deployed
```

Check whether a specific address can claim, read-only (reads the live chain):

```sh
just proofs                                    # generate the proof artifact first
just claim-eligibility 0xYourAddress           # or: bun run src/claim/checkEligibility.ts 0x...
```

[`src/claim/checkEligibility.ts`](../src/claim/checkEligibility.ts) looks the
address up in the generated proof artifact (`data/proofs/`), then static-calls
the live contract (`merkleRoot`/`isClaimed`/`claimable` plus contract and
recipient balances) to report whether it can claim now and at what amount. It
sends no transaction. Addresses that are not in the Merkle set but are in
`contract-custody.json` get the manual-claim verdict (see
[MANUAL-CLAIM.md](MANUAL-CLAIM.md)).

It reports on-chain `merkleRoot()` vs the baked root (verdict ABORT on
mismatch), prints the contract balance / `totalClaimed` and the wallet's current
balance, and resolves which of the four verdicts the address falls on: ELIGIBLE
(claimable + funded), already-claimed, manual-custody, or not-eligible. Override
the RPC URL with `CLAIM_RPC_URL`, the contract with `CLAIM_CONTRACT_ADDRESS`, and
the artifact locations with `CLAIM_PROOFS_DIR` / `CLAIM_CUSTODY_PATH`.

### Write-side reproduction (preflight + guarded deploy)

The original Hardhat deploy/preflight scripts that produced the live deployment
are not vendored; the contract is already deployed (facts below) and adminless.
The write-side has been re-derived hardhat-free (ethers v6 + `JsonRpcProvider` +
the forge artifact) so the deployment is reproducible from this source:

- [`src/claim/preflightDeploy.ts`](../src/claim/preflightDeploy.ts) -- dry run,
  sends nothing. Reads the reviewed migration JSON, recomputes and pins the
  artifact (refuses without a pin -- `CLAIM_EXPECTED_MERKLE_ROOT` and/or
  `CLAIM_EXPECTED_SOURCE_SHA256` -- and aborts on any mismatch), reads
  the forge artifact for the creation/init code, and -- if `DEPLOYER_PRIVATE_KEY`
  is set -- estimates gas and reads the deployer balance against the RPC.
- [`src/claim/deploy.ts`](../src/claim/deploy.ts) -- **reproducibility artifact;
  do not run.** The contract is already deployed and adminless. It is explicitly
  guarded: it refuses to run unless `CLAIM_ALLOW_DEPLOY=1`. It is kept so the live
  deployment is re-derivable from this source (build init code, send the deploy
  tx, wait for code, write the deployment proof), not to redeploy.

```sh
# dry run (no tx). needs an artifact pin (CLAIM_EXPECTED_MERKLE_ROOT and/or
# CLAIM_EXPECTED_SOURCE_SHA256) + CLAIM_MIGRATION_JSON_PATH:
just preflight-deploy        # or: nix run .#preflight-deploy
```

**Creation/init-hash caveat.** The `creationCodeHash` / `initCodeHash` these
scripts print are computed from the *forge* artifact and do **not** equal the
values the original *hardhat* preflight printed at deploy time. The trailing CBOR
metadata differs across compiler front-ends even at the same solc version (this is
exactly why [`../src/claim/bytecode.ts`](../src/claim/bytecode.ts) exists for the
runtime comparison). The forge hashes are internally consistent (forge-build to
forge-build) but are not a cross-toolchain match. The load-bearing check for an
auditor is `just check-deployed`'s metadata-stripped runtime code-section match,
not these hashes; the on-chain creation/init/runtime hashes from the live deploy
are recorded as historical facts in the table below.

## Deployment (live)

`TorusMigrationClaim` is deployed on TorusEVM. The deployed contract is verified
against this source by `just check-deployed` (see Build, test, verify above).

| Field | Value |
| --- | --- |
| Contract | `0xBdB62c057E3Bae5f12296A1729BEBa9aEF0E8961` |
| Network | TorusEVM, chainId `21000` (RPC `https://api.torus.network`) |
| Deploy tx | `0x5f4af54c06129c199807dfef6d7ec2c36738a7654e2ecbd125d7b5f314df039b` |
| Deploy block | `5429886` |
| Deployer | `0x0326b6BBAAe1cFC3C8771b49FC20f0A5C10621f1` |
| Merkle root | `0xd1ea2bfc2ea592008cbf4a2c34e509694da8f8bbe1bf39775268c876a01f4b3b` |
| Claim count | `1118` |
| Total allocation (raw) | `17729469396926929425124772` (17,729,469.396926929425124772 TORUS) |
| Source sha256 (prod.migration.json) | `8e2ca3832aa7d7680f300196ff3f5aaa19d8b3a8403d8080357b20d3b6c533cf` |
| Contract source sha256 | `990f5b2d731ecdcfc2ffb0f0819a08c3d8baeca4e2151d576a02293da7dcf118` |
| Creation code hash | `0xcc5ae31a6839d3fda15237ca243a995e71196122c312a5a11145184860aa0fe7` |
| Init code hash | `0xe091abe0f022b33f598d308fb4168ce5f99500d1f9d596cab9fa3025bdcc0d64` |
| Runtime code hash | `0x5765f2b52079e29db21421232cec61709eb20b4df56e5e187a3c4b11652987b6` |

Reproduce the root + proof bundle from the canonical generator:

```sh
# in repos/bridge-2026-05-snapshot
nix build .#proofs   # meta.json carries the same merkleRoot + this contract address
```

The 345 smart-contract recipients in `contract-custody.json` are **not** in this
contract's Merkle set; they follow the separate manual (OpenTimestamps) claim
path. Fund the contract with the total allocation in native TORUS before opening
the frontend.

### Live verification

The contract is funded and live. First end-to-end claim verified on mainnet
**2026-05-22** (a real holder index, self-claim path):

| | Before | After |
| --- | --- | --- |
| `isClaimed(541)` | `false` | `true` |
| `totalClaimed()` | `14.746600000000000000` | `16.326697977779637386` |
| recipient balance | `0.429325750000015600` | `2.006735227779652986` |

- Claimant: index `541`, account `0x79d77b428C2e511D499ceaC9c525Af01A74f1D86`,
  allocation `1.580097977779637386` TORUS, self-claim (`msg.sender == account`,
  empty signature).
- `totalClaimed()` rose by exactly the allocation
  (`1.580097977779637386`); the contract's native balance fell by the same.
- Recipient balance rose `+1.577409477779637386` = allocation minus
  `0.002688500000000000` gas (self-claimer pays gas).
- Checked before and after with a read-only eligibility tool (proof-bundle
  lookup + `merkleRoot`/`isClaimed`/`claimable` staticcalls + contract and
  recipient balances).
