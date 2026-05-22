# TORUS Base Migration Snapshot -- Accounting Summary

This document describes the migration snapshot generator in this repo. It is
intended to be read before the code, so a reviewer or auditor can understand the
accounting policy first and then verify that the code implements it.

The generator has one job:

```text
produce the full migration JSON and the production migration JSON
for the reviewed Base TORUS snapshot block
```

The code is deterministic and invariant-checked. It does not submit
transactions, mint tokens, burn tokens, or modify chain state. The production
migration JSON it emits is the input to the claim Merkle root deployed in
`TorusMigrationClaim` on TorusEVM, and the whole pipeline is reproducible
offline from the committed log cache (see [Offline verification](#offline-verification)).

## Inputs And Outputs

The entrypoint is [`src/snapshot.ts`](src/snapshot.ts).

The only external input for a cold run is a Base mainnet RPC URL:

```text
BASE_MAINNET_RPC_URL
```

Everything that *determines the output* is pinned in tracked, diffable code at
[`src/params.ts`](src/params.ts) -- deliberately not read from `.env`, so a local
(gitignored) environment cannot silently change the reproducible build's inputs.
The reviewed values:

| Setting | Value |
| --- | --- |
| Source token | `0x78ec15c5fd8efc5e924e9eebb9e549e29c785867` |
| First scan block | `24875963` |
| Snapshot block | `45385926` |
| Attacker address | `0xe205c25a1475c8cc5f394174583f627f2d530de9` |
| Team burn wallet | `0x5353787C5557Aa40686Acbd4f072EC0DDda5c333` |
| Production dust threshold | `0.01` TORUS |
| Infected clean dust threshold | `0.1` TORUS |

`.env` carries only infrastructure knobs that do not change output bytes (RPC
endpoint, log chunking, concurrency, cache dir, progress logging, output paths);
the adaptive fetch converges to the same complete, deterministically-sorted log
set regardless of how the range is split.

The generator writes (under `data/migration-snapshot/`, git-ignored):

| File | Purpose |
| --- | --- |
| `torus-migration-snapshot.migration.json` | Full claimable rows before production dust removal. |
| `torus-migration-snapshot.prod.migration.json` | Production claimable rows used for the claim Merkle root. |
| `torus-migration-snapshot.contract-custody.json` | Unresolved smart-contract recipients handled outside the claim contract. |
| `torus-migration-snapshot.report.md` | Human-readable totals and invariant results. |

The committed, verifiable copy of these outputs (plus the raw log cache and the
manifest) lives under `pinned/`.

## Code Map

| File | Responsibility |
| --- | --- |
| `src/snapshot.ts` | Orchestrates the run and enforces all invariants. |
| `src/params.ts` | Pinned reviewed addresses and thresholds that determine the output. |
| `src/config.ts` | Loads infrastructure-only environment values (RPC, chunking, cache, paths). |
| `src/constants.ts` | ABIs, event topics, and math constants. |
| `src/erc20.ts` | Reconstructs holder balances from ERC20 `Transfer` logs. |
| `src/taint.ts` | Tracks attacker-origin TORUS and recursive infected addresses. |
| `src/migration.ts` | Applies exclusion, team burn, and production dust rules. |
| `src/poolAllocation.ts` | Replaces configured pool balances with owner allocations. |
| `src/recipientResolution.ts` | Splits claimable recipients from unresolved contract-custody recipients. |
| `src/lockTokenResolver.ts` | Resolves locked Uniswap V3 NFTs to their withdrawal address. |
| `src/uniswapV3.ts` | Allocates configured Uniswap V3 pool balances to NFT owners. |
| `src/uniswapV4.ts` | Allocates Uniswap V4 PoolManager balances to claim and position owners. |
| `src/uniswapPositionAmounts.ts` | Uses Uniswap SDK `Pool` and `Position` classes to derive token amounts from liquidity positions. |
| `src/snapshotLogs.ts` | Fetches and caches logs deterministically. |
| `src/callCache.ts` | Caches `eth_call` results so verification needs no RPC. |
| `src/merkle.ts` | Builds the claim Merkle tree and root from the production migration JSON. |
| `src/proofs.ts` | Emits per-address proof files + `meta.json` for the claim frontend. |
| `src/verify.ts` | Offline reproduction + invariant + root check against `pinned/`. |
| `src/output.ts` | Writes migration JSONs and the markdown report. |
| `src/maps.ts`, `src/utils.ts` | Small `BigInt`, env, and concurrency helpers. |
| `claim/` | The `TorusMigrationClaim` Solidity contract + Foundry test suite (the deployed claim contract source). |
| `src/claim/checkDeployment.ts` | Deployed-vs-source equivalence check against the live chain (`just check-deployed`). |
| `src/claim/bytecode.ts` | Bytecode helpers: strip the CBOR metadata trailer, mask immutable byte ranges. |

All token amounts are handled as raw `BigInt` base units until output time.
Decimal strings are only used in JSON/report files.

## Run Flow

`src/snapshot.ts` runs these steps:

1. Create an ethers JSON-RPC provider for Base mainnet.
2. Require chain id `8453`.
3. Read source token metadata at the snapshot block.
4. Reconstruct every source-token holder balance from `Transfer` logs.
5. Verify reconstructed supply against on-chain `totalSupply`.
6. Track attacker-origin taint through the ordered transfer log stream.
7. Convert reconstructed balances into direct migration credits.
8. Allocate configured Uniswap V3 pool balances and discovered Uniswap V4
   PoolManager balances to position owners.
9. Compute the team wallet burn top-up.
10. Split claimable recipients from unresolved smart-contract custody.
11. Apply the production dust filter to claimable recipients.
12. Write claim, custody, and report files.
13. Fail if any invariant fails.

## Balance Reconstruction

Implemented in [`src/erc20.ts`](src/erc20.ts).

The generator scans source-token `Transfer` logs from the first scan block
through the snapshot block.

For each transfer:

```text
if from == zero address:
  minted += amount
else:
  balances[from] -= amount

if to == zero address:
  burned += amount
else:
  balances[to] += amount
```

The result is a holder-balance map plus mint/burn totals. The entrypoint
requires both supply checks to pass:

```text
sum(reconstructed holder balances) == totalSupply(snapshot block)
minted - burned == totalSupply(snapshot block)
```

If either check fails, the run exits before trusting any migration output.

## Attacker-Origin Taint

Implemented in [`src/taint.ts`](src/taint.ts).

The attacker address starts as infected. The generator then processes the same
ordered transfer logs used for balance reconstruction.

For each transfer, the moved attacker-origin amount is:

```text
movedTaint = min(taint[from], transfer amount)
```

This is taint-first accounting. If a holder has both clean TORUS and
attacker-origin TORUS, outgoing transfers are assumed to move attacker-origin
TORUS first.

The taint map is updated as:

```text
taint[from] -= movedTaint
taint[to] += movedTaint
```

Taint sent to the zero address is counted as already burned.

Clean TORUS entering the attacker address is counted as newly introduced
attacker-origin supply:

```text
if to == attacker:
  introduced += transfer amount - movedTaint
```

Already-tainted TORUS returning to the attacker is not counted again. It is the
same attacker-origin supply moving back to the attacker.

## Recursive Infection

An address becomes infected only when all conditions are true:

```text
sender is infected
movedTaint > 0
recipient is not the zero address
recipient is not a configured passthrough address
recipient is not already infected
```

Configured passthrough addresses include:

- reviewed Uniswap V3 pools
- explicitly configured DEX pools
- explicitly configured DEX infrastructure
- the Base Uniswap V4 PoolManager

Passthrough addresses can hold or route attacker-origin taint, but they are not
treated as attacker-controlled wallets. Their balances are handled by pool
allocation or normal holder logic.

## Direct Migration Credits

Implemented in [`src/migration.ts`](src/migration.ts), function
`buildDirectCredits()`.

For non-infected addresses:

```text
migration credit = full reconstructed balance
retained taint = current attacker-origin taint
```

This preserves balances before final recipient resolution. Claimable accounts
remain in the migration JSON; unresolved contract recipients keep their
obligation in the custody JSON. Any attacker-origin TORUS still inside retained
balances is handled by the team burn top-up.

For infected addresses:

```text
attacker-origin taint is excluded
clean balance is retained
clean dust <= 0.1 TORUS is excluded as immaterial dust
```

The key rule is:

```text
infected addresses lose only attacker-origin taint, not unrelated clean balance
```

The function throws if any address has more taint than balance, because that
would make the accounting impossible.

## Pool Allocation

Implemented in [`src/poolAllocation.ts`](src/poolAllocation.ts).

Only reviewed/configured pools are unwrapped:

| Pool type | Allocation module |
| --- | --- |
| Uniswap V3 pools | `src/uniswapV3.ts` |
| Uniswap V4 PoolManager | `src/uniswapV4.ts` |

The reviewed Uniswap V3 pools are:

```text
0x0eB7fbE43045426938dDadc11dC41338E0907659
0x2B4ef3592E6c72e2eBE2298267CA7E60d7782b50
0x281A0F6Ce73D0D86279868587F2Bb1AaebDe97b2
```

Uniswap V3 pools are separate contracts, so the reviewed pool addresses are
listed directly in [`src/params.ts`](src/params.ts).

Uniswap V4 pools are different: the reviewed holder is the Base V4 PoolManager
singleton, and individual pools are identified by `poolId` rather than by
separate pool contract addresses. The generator therefore discovers TORUS V4
pools by scanning the reviewed PoolManager's `Initialize` events for pools where
TORUS is `currency0` or `currency1`. That event provides the metadata needed for
later position accounting: pool id, currencies, fee, tick spacing, hooks, and
the initialization block. This avoids hardcoding a long metadata table while
still keeping the reviewed PoolManager address as the only V4 contract holder
that is unwrapped.

For each configured pool holder, the generator:

1. Reads the pool's migration credit and retained taint.
2. Computes owner allocations from on-chain pool/position state.
3. Requires the allocation to cover the full pool balance.
4. Deletes the pool holder row.
5. Credits the pool owners instead.
6. Allocates retained taint pro-rata to those owner credits.
7. Records source traces such as V3 token ids, V4 pool ids, and claim rows.

Uniswap V3/V4 position NFTs and position records store liquidity plus tick
ranges, not a direct current TORUS balance. The generator reads the current pool
price at the snapshot block and uses the official Uniswap SDK position objects
to derive each position's token0/token1 amounts:

```text
@uniswap/v3-sdk: Pool + Position
@uniswap/v4-sdk: Pool + Position
@uniswap/sdk-core: Token/Ether currency objects
```

The derived TORUS-side amount is used only as the relative owner weight. The
actual amount distributed is still the token contract's TORUS balance for the
pool or PoolManager holder, and the run fails unless that balance is allocated
exactly.

The allocation is not allowed to be partial:

```text
unallocated must equal 0
sum(owner allocations) must equal pool holder balance
```

Pool owners are intermediate recipients, not automatically final recipients. If
a V3 NFT owner or V4 position/claim owner is itself a smart contract, final
recipient resolution decides whether it is claimable or custody-only.

## Final Recipient Resolution

Implemented in [`src/recipientResolution.ts`](src/recipientResolution.ts).

After pool allocation and team burn, every positive recipient is checked for
Base bytecode at the snapshot block:

```text
no code or EIP-7702 delegation code -> claim migration
supported resolver -> resolve by that contract's accounting and recurse
other contract code -> contract-custody evidence
```

The supported resolver today is [`src/lockTokenResolver.ts`](src/lockTokenResolver.ts).
For a locked Uniswap V3 NFT, it reads the lock contract's `getDepositDetails()`
at the snapshot block and moves that position's TORUS allocation to the recorded
`withdrawalAddress`; that address is then resolved again under the same rules.

The snapshot does not infer economic ownership from contract owner/admin fields.
If no explicit accounting adapter exists, the contract recipient is excluded
from the claim Merkle root and written to the custody JSON with its amount,
bytecode hash, and source trace.

The claim migration therefore contains only directly claimable accounts. The
custody file preserves the manual obligation; those recipients follow the
separate manual (OpenTimestamps) claim path and are not in the deployed Merkle
set.

## Custody Exclusion

Final Base recipients that resolve to smart-contract code with no supported
accounting adapter cannot safely claim native TORUS on TorusEVM (the same
address is not guaranteed to be controllable there), so they are held out of the
claim contract and compensated manually. The full evidence is published in
[`pinned/output/torus-migration-snapshot.contract-custody.json`](pinned/output/torus-migration-snapshot.contract-custody.json).

1. The TorusEVM claim contract only serves addresses included in the reviewed Merkle claim set.
2. Final Base recipients that are unresolved smart contracts are excluded from the Merkle claim set.
3. Supported protocol wrappers were resolved first; only final smart-contract recipients without a supported resolver are custody-handled.
4. The claim contract has no admin transfer, sweep, pause, mutable root, or manual override path.
5. Smart-contract custody affects 345 final recipients.
6. The excluded custody amount is 203,388.551103635296307192 TORUS.
7. The custody evidence is published in `torus-migration-snapshot.contract-custody.json`.
8. Each custody row includes the contract address, amount, raw amount, code hash/length, reason, and source trace.
9. Manual compensation will be handled outside the claim contract after ownership is verified from the original Base-side context.
10. **TODO:** publish the team custody wallet address that will hold the manual-compensation allocation.

Bullet 4 is checked against the live deployment, not just asserted: see
[Deployed Contract Verification](#deployed-contract-verification) -- the
contract's deployed runtime bytecode is matched byte-for-byte to this repo's
source, and that source has no admin, pause, sweep, or mutable-root path.

## Team Burn Top-Up

Implemented in [`src/migration.ts`](src/migration.ts), function `applyTeamBurn()`.

After infected-address taint is excluded and pool balances are allocated, some
attacker-origin TORUS can remain in legitimate recipients. Those recipients are
not penalized. Instead, the team wallet covers that amount:

```text
teamBurn = sum(retained attacker-origin taint across migration credits)
```

The generator subtracts `teamBurn` from the configured team wallet's migration
credit. It fails if the team wallet does not have enough balance.

This is the central burn invariant:

```text
attacker-origin introduced
  == attacker-origin excluded from infected addresses
   + attacker-origin already burned
   + team wallet burn top-up
```

## Production Dust

Implemented in [`src/migration.ts`](src/migration.ts), function `productionRows()`.

Two migration files are produced:

| Output | Rule |
| --- | --- |
| Full claim migration | Every positive claimable recipient amount. |
| Production claim migration | Excludes claimable rows `> 0` and `<= 0.01` TORUS. |

Production dust is reported separately. It is not counted as attacker burn
coverage. Contract-custody recipients are not dust-filtered by the claim
production rule because they are handled outside the claim contract.

## Merkle Root And Claim Proofs

Implemented in [`src/merkle.ts`](src/merkle.ts) and [`src/proofs.ts`](src/proofs.ts).

The production claim migration JSON is the leaf set for the claim Merkle tree.
`src/merkle.ts` builds the tree and root; `src/proofs.ts` emits one proof file
per claimable address plus a `meta.json` (root, claim count, total allocation,
deployed contract address) for the claim frontend's data bucket.

The deployed claim contract:

| Field | Value |
| --- | --- |
| Contract | `0xBdB62c057E3Bae5f12296A1729BEBa9aEF0E8961` (TorusEVM, chainId `21000`) |
| Merkle root | `0xd1ea2bfc2ea592008cbf4a2c34e509694da8f8bbe1bf39775268c876a01f4b3b` |
| Claim count | `1118` |

The 345 smart-contract recipients in `contract-custody.json` are not in this
Merkle set.

### Deployed Contract Verification

The deployed contract is checked against this repo's source by
[`src/claim/checkDeployment.ts`](src/claim/checkDeployment.ts) -- run
`just check-deployed` or `nix run .#check-deployed`. It builds the contract with
`forge` and then reads the live chain (TorusEVM RPC) and asserts:

1. on-chain `merkleRoot()` == the baked `CLAIM_EXPECTED_MERKLE_ROOT` above;
2. `chainId == 21000` and the address holds code;
3. the deployed **runtime code-section** equals the local `forge build` output.

The contract source + Foundry suite live under [`claim/`](claim); `meta.json`
(see above) carries this contract's address. An exact full-bytecode match is not
possible -- the contract has an immutable `merkleRoot` (zero in the build
artifact, baked into the deployed runtime) and the trailing CBOR metadata hash
differs across compiler front-ends -- so the check masks the immutable byte
ranges and strips the metadata trailer, then compares the executable code
section byte-for-byte. This holds because the build is pinned to the deployed
compiler settings: solc 0.8.24, optimizer 200 runs, and EVM version **paris**
(TorusEVM has no `PUSH0`). The contract has no admin, pause, sweep, or
mutable-root path, so the deployed code is fully described by that source.

## Offline Verification

Implemented in [`src/verify.ts`](src/verify.ts); run with `just verify`.

The raw on-chain log cache and the `eth_call` cache are committed under
`pinned/` (Git LFS), so anyone can reproduce the exact Merkle root with no
archive RPC. `just verify` checks, fully offline, against `pinned/manifest.json`:

1. **Cache integrity** -- each `pinned/log-cache/*.json` matches its pinned sha256 + logCount.
2. **Input -> output reproduction** -- re-running the pure transform over the committed cache reproduces `pinned/output/*.migration.json` exactly.
3. **Accounting invariants** -- reconstructed supply == pinned on-chain totalSupply, taint ledger balances, burn coverage.
4. **Merkle root** -- the root re-derived from the prod migration JSON equals the deployed root above.

## Enforced Invariants

The report contains these checks:

| Invariant | Meaning |
| --- | --- |
| `reconstructed supply == on-chain totalSupply` | Rebuilt holders equal ERC20 supply at the snapshot block. |
| `minted - burned == on-chain totalSupply` | Zero-address mint/burn accounting equals ERC20 supply. |
| `attacker-origin taint is conserved` | `introduced == currentTaint + alreadyBurned` before migration policy. |
| `attacker burn coverage exactly equals attacker-origin introduced` | Excluded infected taint, already-burned taint, and team burn fully cover introduced attacker-origin supply. |
| `effective burn breakdown matches` | Full claim supply plus custody supply reduction equals infected taint exclusion, team burn, and infected clean dust. |
| `production effective burn breakdown matches` | Production claim supply plus custody supply reduction additionally includes production dust. |

Any failed invariant exits the run with an error.

## Reviewer Checklist

Recommended review order:

1. Read [`src/snapshot.ts`](src/snapshot.ts) for the full data flow.
2. Read [`src/erc20.ts`](src/erc20.ts) and verify supply reconstruction.
3. Read [`src/taint.ts`](src/taint.ts) and verify taint-first movement plus infection conditions.
4. Read [`src/migration.ts`](src/migration.ts) and verify exclusion, team burn, and dust policy.
5. Read [`src/poolAllocation.ts`](src/poolAllocation.ts) and verify configured pools must allocate fully.
6. Read [`src/recipientResolution.ts`](src/recipientResolution.ts) and verify unresolved contracts cannot enter claim rows.
7. Read [`src/merkle.ts`](src/merkle.ts) and verify the root is built from the production migration leaves.
8. Read [`src/output.ts`](src/output.ts) and verify output formatting.
9. Review pinned parameters in [`src/params.ts`](src/params.ts).
10. Run `just check` (lint + type-check + tests) and confirm it passes.
11. Run `just verify` and confirm the offline reproduction + root check passes.
12. Read [`claim/contracts/TorusMigrationClaim.sol`](claim/contracts/TorusMigrationClaim.sol) and confirm there is no admin, pause, sweep, or mutable-root path; run `just claim-test` (Foundry: unit + fuzz + invariant).
13. Run `just check-deployed` (needs TorusEVM RPC) and confirm the deployed contract's root, chain, and runtime code-section match this repo's source.
