// Attacker-origin taint tracking.
//
// Goal: decide how much of every holder's reconstructed balance traces back to
// the attacker, so it can be excluded from the migration. We replay every
// Transfer in order and carry a per-address "taint" balance alongside the real
// balance:
//
//   - Funds the attacker RECEIVES from anyone else are newly "introduced" taint
//     (minus whatever taint already rode in on that transfer).
//   - On every transfer, taint moves with the funds proportionally capped at the
//     sender's taint: movedTaint = min(senderTaint, amount). Clean funds stay
//     clean; tainted funds spread their taint but never more than exists.
//   - Burns (to the zero address) destroy any taint they carry.
//   - "Infection" marks an address as attacker-controlled (not just holding some
//     tainted wei) when it receives tainted funds directly from an infected
//     address. Infected addresses are later excluded wholesale; passthrough
//     addresses (DEX pools / routers / infra) are deliberately NOT infected so
//     taint flows THROUGH them to the real downstream owner.
//
// Conservation invariant (checked by the caller): introduced == currentTaint +
// burned. Every wei of attacker-origin taint is either still held somewhere or
// was burned -- none created or lost.

import { ethers } from "ethers";
import { ERC20_ABI, ZERO_ADDRESS } from "./constants.ts";
import { type AmountMap, addToMap, min, subtractFromMap, sumMap } from "./maps.ts";
import type { LogEntry } from "./types.ts";

export interface InfectionSource {
  from: string;
  transactionHash: string;
  blockNumber: number;
  logIndex: number;
  amountRaw: string;
  movedTaintRaw: string;
}

export interface TaintResult {
  taint: AmountMap;
  infected: Set<string>;
  infectionSources: Map<string, InfectionSource>;
  introduced: bigint;
  burned: bigint;
  returnedToAttacker: bigint;
  attackerGrossInbound: bigint;
  attackerGrossOutbound: bigint;
  infectionTransferCount: number;
  currentTaint: bigint;
}

export function trackAttackerTaint({
  transferLogs,
  attacker,
  passthroughAddresses,
}: {
  transferLogs: LogEntry[];
  attacker: string;
  passthroughAddresses: Set<string>;
}): TaintResult {
  const iface = new ethers.Interface(ERC20_ABI);
  const taint: AmountMap = new Map();
  const infected = new Set<string>([attacker]);
  const infectionSources = new Map<string, InfectionSource>();

  let introduced = 0n;
  let burned = 0n;
  let returnedToAttacker = 0n;
  let attackerGrossInbound = 0n;
  let attackerGrossOutbound = 0n;
  let infectionTransferCount = 0;

  for (const log of transferLogs) {
    const parsed = iface.parseLog(log);
    if (!parsed) {
      throw new Error(`Failed to parse Transfer log ${log.transactionHash}:${log.index}`);
    }
    const from = ethers.getAddress(parsed.args.from);
    const to = ethers.getAddress(parsed.args.to);
    const amount = parsed.args.value as bigint;
    const fromTaint = taint.get(from) ?? 0n;
    // Taint riding on this transfer: as much as the sender held, capped at the
    // amount sent. Mints (from == 0) carry no prior taint.
    const movedTaint = from === ZERO_ADDRESS ? 0n : min(fromTaint, amount);

    if (from !== ZERO_ADDRESS) {
      subtractFromMap(taint, from, movedTaint, "attacker-origin taint");
    }

    if (to === ZERO_ADDRESS) {
      burned += movedTaint;
    } else {
      addToMap(taint, to, movedTaint);
    }

    if (to === attacker && from !== attacker) {
      attackerGrossInbound += amount;
      // The clean portion the attacker just received becomes newly-introduced
      // taint; the already-tainted portion is taint returning home, not new.
      const newlyIntroduced = amount - movedTaint;
      if (newlyIntroduced > 0n) {
        addToMap(taint, attacker, newlyIntroduced);
        introduced += newlyIntroduced;
      }
      returnedToAttacker += movedTaint;
    }

    if (from === attacker && to !== attacker && to !== ZERO_ADDRESS) {
      attackerGrossOutbound += amount;
    }

    // Promote a recipient to "infected" (attacker-controlled, excluded wholesale)
    // only when tainted funds reach it directly from an already-infected address
    // and it is not a passthrough (DEX pool/router/infra). Passthroughs relay
    // taint to the real owner instead of being treated as attacker wallets.
    const shouldPropagateInfection =
      infected.has(from) &&
      movedTaint > 0n &&
      to !== ZERO_ADDRESS &&
      !passthroughAddresses.has(to) &&
      !infected.has(to);

    if (shouldPropagateInfection) {
      infected.add(to);
      infectionTransferCount += 1;
      infectionSources.set(to, {
        from,
        transactionHash: log.transactionHash,
        blockNumber: Number(log.blockNumber),
        logIndex: Number(log.index ?? 0),
        amountRaw: amount.toString(),
        movedTaintRaw: movedTaint.toString(),
      });
    }
  }

  return {
    taint,
    infected,
    infectionSources,
    introduced,
    burned,
    returnedToAttacker,
    attackerGrossInbound,
    attackerGrossOutbound,
    infectionTransferCount,
    currentTaint: sumMap(taint),
  };
}
