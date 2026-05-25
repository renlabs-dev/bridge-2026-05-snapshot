# Manual-claim audit trail

Public, append-only record of every manual (smart-contract-wallet) payout. One
directory per Base custody wallet, keyed by its **lowercased** address:

```
claim/manual-claims/<base-wallet-lowercase>/
  01-intent.json    01-intent.json.ots
  02-proof.json     02-proof.json.ots
  03-payout.json    03-payout.json.ots
```

Each record is committed and **OpenTimestamps-stamped** (`.ots`, anchored to
Bitcoin - proves *when* the record existed and that it can't be backdated). The
chain of records is `intent -> proof-of-control -> payout`. Records are **not**
individually signed; integrity rests on the OTS timestamp plus the public
on-chain facts each record references. Policy + the full operator runbook:
[`../MANUAL-CLAIM.md`](../MANUAL-CLAIM.md).

Records are written by `src/claim/manualClaim.ts` (via the `just manual-*`
recipes) as canonical JSON: keys sorted recursively, compact, one trailing
newline, amounts as decimal-string wei. That makes the stamped bytes
reproducible -- the `.ots` proof commits to the file hash, and a verifier
re-serializing the same object gets the same file.

## Record shapes

- **01-intent.json** (`torus-manual-claim-intent-v1`) -- the owed amount (gross
  `amountRaw`, taint paid in full) + the SS58 payout address + the proving
  challenge (`token`, random burn `destination`, random `amountRaw` below the
  wallet's balance) + a `custody` pin (file + sha256 + snapshotBlock). Written
  before the holder acts, so the challenge cannot be swapped after the fact.
- **02-proof.json** (`torus-manual-claim-proof-v1`) -- the verified Base proving
  tx (`hash`, `from == baseWallet`, `to == challenge.destination`,
  `valueRaw == challenge.amountRaw`, `blockNumber`) + `intentSha256` binding it
  to the exact intent file.
- **03-payout.json** (`torus-manual-claim-payout-v1`) -- the Substrate payout
  extrinsic hash (+ optional block hash) and the paid amount (== owed, gross).

## Per-record ritual (operator)

```sh
just manual-intent <wallet> <ss58>            # writes 01-intent.json
just manual-stamp claim/manual-claims/<wallet>/01-intent.json
# relay the challenge; the holder sends the proving tx from the custody wallet
just manual-verify-proof <wallet> <txhash>    # writes 02-proof.json
just manual-stamp claim/manual-claims/<wallet>/02-proof.json
# pay out on Substrate from the SS58 multisig, then:
just manual-payout <wallet> <extrinsicHash> [blockHash]   # writes 03-payout.json
just manual-stamp claim/manual-claims/<wallet>/03-payout.json
```

`ots stamp` proofs are incomplete until the Bitcoin attestation confirms; run
`ots upgrade <file>.ots` later to finalize, then commit the upgraded proof.

## Verifying (anyone, trustless)

```sh
just manual-verify <wallet>
```

Runs the offline data-consistency check (`verify-entry`) and then `ots verify`
for every record in the entry. Cross-check the recorded
`(wallet, ss58Payout, amount)` against this repo's
`pinned/output/torus-migration-snapshot.contract-custody.json`, the proving tx
on Base, and the payout extrinsic on the Torus Substrate chain.
