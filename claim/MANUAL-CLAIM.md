# Manual claim (smart-contract wallet custody)

The on-chain `TorusMigrationClaim` contract is **EOA-only**.

Holders whose Base TORUS sat in a **smart-contract wallet** (Safe, Coinbase
Smart Wallet, or any address with contract bytecode and no resolver we support)
are not in the Merkle set and cannot use the claim dapp.

They are paid **manually**, outside the dapp, as **native TORUS on the Torus
Substrate chain** (to an SS58 address), against an **OpenTimestamps** audit
trail.

This doc is the operator runbook plus the public summary the 345 affected
holders need.

---

## Who is in scope

The custody set is frozen at the snapshot block and published as
`pinned/output/torus-migration-snapshot.contract-custody.json`
(schema `torus-base-migration-contract-custody-v1`).

| Field | Value |
| --- | --- |
| Source token (old Base TORUS) | `0x78EC15C5FD8EfC5e924e9EEBb9e549e29C785867` |
| Snapshot block (Base) | `45385926` |
| Custody recipients | `345` |
| Custody total | `203388.551103635296307192` TORUS (`203388551103635296307192` raw) |
| Of which attacker-tainted | `4529.624965318001482638` TORUS across `19` recipients |

Every recipient carries the same reason: *final recipient has Base contract
bytecode and no supported resolver*.

343 are direct token holders; a handful also trace through Uniswap v3 positions.

Each record carries `address`, `amount`, `amountRaw`,
`taintAmount`/`taintAmountRaw`, `codeHash`, `codeLength`, and the `sources` that
fed the allocation.

This list is the **single source of truth** for what an address is owed.
A manual claim never pays more than that address's `amountRaw`.

### Taint handling

**19 recipients** have a non-zero `taintAmount` - attacker-origin supply the
taint-first accounting could not fully exclude at the contract address
(~4,529.6 TORUS total).

**Policy (team decision): pay gross.** Only supply held *directly* by the
attacker is excluded from the snapshot; this residual taint sitting at custody
addresses is paid in full. The custody JSON balances are final. `taintAmount`
stays in the record as disclosure only - the runbook always pays the full
`amountRaw`.

---

## The process (per claimant)

An append-only, independently-verifiable audit trail.

Each step is committed and **timestamped via OpenTimestamps** - anchored to
Bitcoin, so the history is publicly auditable and the record's existence-time
cannot be backdated. (No per-record signatures; integrity comes from the OTS
timestamp plus the public on-chain facts each record references.)

Payouts are native TORUS on the **Torus Substrate chain**, sent from the
manual-claim **SS58 multisig** (see Decisions) to the holder's designated SS58
address.

1. **Contact.** The holder reaches out through the published channel (see Public
   message) and states the Base smart-wallet address they held in, plus the
   **SS58 address** they want to be paid at.

2. **Eligibility lookup.** Operator confirms the address is in
   `contract-custody.json` and reads its full `amountRaw` (gross; taint paid in
   full). Not in the file -> stop: not a recognized custody recipient.
   (`just manual-intent` does this lookup and fails closed if the address is
   absent.)

3. **Commit the intent + challenge.** Operator records `(Base wallet X, SS58
   payout address Z, gross amount Y)` plus a freshly generated **proving
   challenge** - a random burn `destination` and a random `amount` strictly
   below the wallet's current old-Base-TORUS balance - then timestamps it.
   Binding the payout address *and* the challenge here, before proof of
   control, pins what is owed, where it goes, and exactly which tx will count -
   none can be swapped later. (`just manual-intent X Z` writes `01-intent.json`.)

4. **Proof of control.** The holder sends **exactly** the challenge amount of
   old Base TORUS **from the custody wallet** to the challenge destination, then
   pastes the txhash. Operator verifies the on-chain `Transfer` matches (token,
   `from == wallet`, `to == destination`, `value == challenge amount`). Only the
   wallet can emit that transfer, and the destination is freshly random, so the
   proof is both control-proving and non-replayable.

5. **Commit the proof.** Once the tx has enough confirmations,
   `just manual-verify-proof X <txhash>` verifies it (and records the
   `blockHash` so a later reorg is detectable) and writes `02-proof.json`;
   operator timestamps it. The intent must already be timestamped first - the OTS
   stamp is the precommit anchor, so the tool refuses a proof against an
   unstamped intent.

6. **Payout.** Operator sends the full owed native TORUS on the Torus Substrate
   chain, from the manual-claim SS58 multisig to the holder's SS58 address.

7. **Commit the payout.** `just manual-payout X <extrinsic>` writes
   `03-payout.json`; operator timestamps it a final time, closing the entry.

The result is a timestamped chain per claimant: **intent -> proof-of-control ->
payout**, each entry independently verifiable against the public OTS proofs.

---

## Decisions

### Decided

**Payout chain + asset.** Native TORUS on the **Torus Substrate chain**, paid to
an **SS58** address. Not TorusEVM - that is the EOA dapp path only.

**Manual-claim wallet.** An **SS58 multisig managed by torusform-multisig**,
held at max security. Reuse the mainnet-sudo multisig that will exist to
manage the sudo key. The contract has no admin, so custody of this multisig
is the only real "admin". Final wallet pick: Honza/Timo.

**Payout-address binding.** The SS58 payout address is bound into the intent
pre-commit (step 3). The proof of control is a separate random challenge (see
below), so no Base memo is needed.

**OTS audit-trail location.** Published in the public transparency repo
`bridge-2026-05-snapshot` - the proving/payout transactions are all public
anyway.

**Taint policy (team decision).** Pay **gross**. Only directly-attacker-held supply
is excluded from the snapshot; the residual taint at custody addresses is paid
in full. The custody JSON balances are final.

**Proving-transaction spec (team decision).** A fresh operator-issued **challenge**:
a random burn `destination` + a random `amount` strictly below the wallet's
current old-Base-TORUS balance, committed in the signed intent. The holder sends
exactly that amount of old Base TORUS from the custody wallet to that
destination; the operator verifies the on-chain `Transfer`. Cheap (one ERC20
transfer), unambiguous (exact dest + amount), and non-replayable (the
destination is freshly random, so no prior or copied tx can match). No memo
needed - the SS58 payout address is bound in the intent.

**Contact channel (team decision).** A published post in the **support-forum**
channel of the Torus Discord; holders start a claim there and the operator
coordinates per-claim from it.

### Tooling

The OTS audit trail is operable via `src/claim/manualClaim.ts` and the
`just manual-*` recipes:

- **entry format** - `claim/manual-claims/<wallet>/` with `01-intent.json`,
  `02-proof.json`, `03-payout.json` (canonical JSON; see
  `claim/manual-claims/README.md`),
- **timestamping** - `just manual-stamp <file>` / `just manual-verify-ots <file>`
  (`ots stamp` / `ots verify`); records are not individually signed, integrity
  rests on the OTS timestamp + the public on-chain facts they reference,
- **verification** - `just manual-verify <wallet>` (data consistency + every
  `.ots`).

`opentimestamps-client` ships in the flake devshell.

---

## Public message (for the 345 holders)

> If you held Base TORUS in a smart-contract wallet (Safe, Coinbase Smart Wallet,
> or any contract address), the self-serve claim dapp cannot pay you out: it only
> verifies externally-owned-account signatures. Your allocation is recorded and
> reserved. Start a claim in the **support-forum** channel of the Torus Discord
> and we will take it through the manual process from there. You will prove
> control of your Base wallet (we give you a one-time amount + address to send a
> small old-Base-TORUS transfer to) and receive native TORUS on
> the Torus Substrate chain (to an SS58 address). The whole exchange is publicly
> timestamped so it is auditable end to end.

---

## Verifying the audit trail

Anyone can verify a manual claim without trusting the operator:

```sh
just manual-verify <wallet>
```

This runs the offline data-consistency check (`verify-entry`) and then
`ots verify` for every record in the entry. Then cross-check by hand:

1. The recorded `(wallet, ss58Payout, amount)` against this repo's
   `pinned/output/torus-migration-snapshot.contract-custody.json` (the
   `intent.custody.sha256` pins exactly which file).
2. The proving txhash on Base - the `Transfer` matches the committed challenge.
3. The payout extrinsic on the Torus Substrate chain.

Entry format + the operator's per-record ritual: `claim/manual-claims/README.md`.

## See also

- `README.md` (this directory) - the on-chain claim contract + live deployment.
- `../../docs/bridge/claim-frontend-handoff.md` - frontend scope; the custody set
  is explicitly out of the dapp's Merkle path.
- Snapshot generator + custody-list derivation: `repos/bridge-2026-05-snapshot`.
