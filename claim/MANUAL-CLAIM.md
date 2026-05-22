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
taint-first accounting could not fully exclude at the contract address.

Total tainted custody is **~4,529.6 TORUS**.

The policy - pay gross, withhold, or net off - is **delegated to Honza** (see
Decisions).

The custody JSON keeps gross `amount` and `taintAmount` separately, so any
policy is representable. The runbook pays whatever the team settles on per
address, not blindly `amount`.

---

## The process (per claimant)

An append-only, independently-verifiable audit trail.

Each step is committed, signed, and **timestamped via OpenTimestamps** - so the
history is publicly auditable and no payout can be silently fabricated or denied.

Payouts are native TORUS on the **Torus Substrate chain**, sent from the
manual-claim **SS58 multisig** (see Decisions) to the holder's designated SS58
address.

1. **Contact.** The holder reaches out through the published channel (see Public
   message) and states the Base smart-wallet address they held in, plus the
   **SS58 address** they want to be paid at.

2. **Eligibility lookup.** Operator confirms the address is in
   `contract-custody.json` and reads its agreed amount (`amount` minus any
   withheld taint). Not in the file -> stop: not a recognized custody recipient.

3. **Commit the intent.** Operator records `(Base wallet X, SS58 payout address
   Z, amount Y)`, signs it, and timestamps it.
   Binding the **payout address here**, before proof of control, pins what is
   owed *and where it goes* so the target cannot be swapped later.
   Stronger variant (pending the proving-tx spec): have the holder self-attest
   the SS58 payout address inside the Base proving tx itself - as calldata/memo,
   if Base allows a usable non-replayable memo. Otherwise this pre-commit is the
   binding record.

4. **Proof of control.** The holder sends a small proving transaction of the
   agreed shape from the Base wallet, then pastes the txhash.
   This is the only thing linking the off-chain person to the on-chain custody
   address.

5. **Commit the proof.** Operator appends the proving txhash, signs, timestamps.

6. **Payout.** Operator sends the agreed native TORUS on the Torus Substrate
   chain, from the manual-claim SS58 multisig to the holder's SS58 address.

7. **Commit the payout.** Operator appends the payout extrinsic hash, signs,
   timestamps a final time, closing the entry.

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
pre-commit (step 3), ideally self-attested in the Base proving tx if a usable
memo is feasible.

**OTS audit-trail location.** Published in the public transparency repo
`bridge-2026-05-snapshot` - the proving/payout transactions are all public
anyway.

### Delegated to Honza

Custody/security calls, not documentation. Settle before the process runs for
real.

**Taint policy.** Pay gross, withhold the tainted portion, or net it off (19
recipients, ~4,529.6 TORUS).

**Proving-transaction spec.** Exact shape of the proof-of-control tx: amount,
destination (burn? a published proving address? a 0-value self-call?), on Base,
and whether it can carry a usable non-replayable memo for the SS58 payout
address. Cheap, unambiguous, non-replayable.

**Contact channel.** The single published channel holders use to start a claim,
and how identity/coordination is handled. Lean: email (better paper trail) over
DM.

### Follow-up tooling (not yet built)

The OTS audit trail needs a small concrete structure + scripts to be operable:

- the on-disk entry format (intent / proof / payout records),
- the signing step,
- the `ots stamp` / `ots verify` recipes that produce and check the `.ots`
  proofs.

Build this before the first real payout.

---

## Public message (for the 345 holders)

> If you held Base TORUS in a smart-contract wallet (Safe, Coinbase Smart Wallet,
> or any contract address), the self-serve claim dapp cannot pay you out: it only
> verifies externally-owned-account signatures. Your allocation is recorded and
> reserved. Contact us directly at <CHANNEL> to claim it through the manual
> process. You will prove control of your Base wallet and receive native TORUS on
> the Torus Substrate chain (to an SS58 address). The whole exchange is publicly
> timestamped so it is auditable end to end.

---

## Verifying the audit trail

Anyone can verify a manual claim without trusting the operator:

1. Pull the published OTS commits + `.ots` proofs.
2. `ots verify` each entry against the Bitcoin timestamp to confirm when it was
   recorded.
3. Cross-check the recorded `(wallet, SS58 payout address, amount)` against this
   repo's `contract-custody.json` at the pinned snapshot.
4. Cross-check the proving txhash on Base and the payout extrinsic on the Torus
   Substrate chain.

## See also

- `README.md` (this directory) - the on-chain claim contract + live deployment.
- `../../docs/bridge/claim-frontend-handoff.md` - frontend scope; the custody set
  is explicitly out of the dapp's Merkle path.
- Snapshot generator + custody-list derivation: `repos/bridge-2026-05-snapshot`.
