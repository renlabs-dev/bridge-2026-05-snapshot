// Migration policy: turn reconstructed balances + attacker taint into the credits
// each address migrates.
//
//   - INFECTED addresses (attacker-controlled): excluded. We keep only their
//     "clean" portion (balance - taint), and even that is dropped if it is below
//     the clean-dust threshold (tiny clean remnants on an attacker wallet aren't
//     worth migrating).
//   - NON-INFECTED addresses: keep their full balance, but their (small) tainted
//     portion is recorded as `creditTaint` rather than removed in place -- a
//     normal user shouldn't lose balance over a few tainted wei that washed
//     through. Instead the team wallet covers it: applyTeamBurn() burns the total
//     retained taint from the team's own migration balance, so the attacker's
//     contribution nets to zero without docking innocent holders.
//
// productionRows() then splits the credits into the full set and a production set
// that drops sub-threshold dust recipients, and reconciles the totals.

import {
  type AmountMap,
  addToMap,
  type SnapshotRow,
  sortedRows,
  subtractFromMap,
  sumMap,
} from "./maps.ts";
import type { CreditSources, SourceRow } from "./types.ts";

export interface InfectedRow {
  address: string;
  balanceRaw: string;
  taintRaw: string;
  cleanDustRaw: string;
}

export interface DirectCredits {
  credits: AmountMap;
  creditTaint: AmountMap;
  creditSources: CreditSources;
  infectedRows: InfectedRow[];
  infectedTaintExcluded: bigint;
  cleanDustExcluded: bigint;
}

export function buildDirectCredits({
  balances,
  taint,
  infected,
  infectedCleanDustThreshold,
}: {
  balances: AmountMap;
  taint: AmountMap;
  infected: Set<string>;
  infectedCleanDustThreshold: bigint;
}): DirectCredits {
  const credits: AmountMap = new Map();
  const creditTaint: AmountMap = new Map();
  const creditSources: CreditSources = new Map();
  const infectedRows: InfectedRow[] = [];
  let infectedTaintExcluded = 0n;
  let cleanDustExcluded = 0n;

  function addCreditSource(address: string, row: SourceRow): void {
    const rows = creditSources.get(address) ?? [];
    rows.push(row);
    creditSources.set(address, rows);
  }

  for (const [address, balance] of balances.entries()) {
    const amountTainted = taint.get(address) ?? 0n;
    if (amountTainted > balance) {
      throw new Error(`Taint exceeds balance for ${address}`);
    }

    const isInfected = infected.has(address);
    // Infected: migrate only the clean remainder, and drop it entirely if it is
    // dust. Non-infected: migrate the whole balance and remember the taint to be
    // burned from the team wallet later (not docked from this holder).
    const clean = isInfected ? balance - amountTainted : 0n;
    const cleanDust = clean > 0n && clean <= infectedCleanDustThreshold ? clean : 0n;
    const credit = isInfected ? clean - cleanDust : balance;
    const retainedTaint = isInfected ? 0n : amountTainted;

    if (credit > 0n) {
      addToMap(credits, address, credit);
      addCreditSource(address, {
        kind: "direct-token-holder",
        address,
        amountRaw: credit.toString(),
        taintRaw: retainedTaint.toString(),
      });
    }
    if (retainedTaint > 0n) addToMap(creditTaint, address, retainedTaint);

    if (isInfected && balance > 0n) {
      infectedTaintExcluded += amountTainted;
      cleanDustExcluded += cleanDust;
      infectedRows.push({
        address,
        balanceRaw: balance.toString(),
        taintRaw: amountTainted.toString(),
        cleanDustRaw: cleanDust.toString(),
      });
    }
  }

  return {
    credits,
    creditTaint,
    creditSources,
    infectedRows,
    infectedTaintExcluded,
    cleanDustExcluded,
  };
}

export interface TeamBurnResult {
  teamBurn: bigint;
  teamBalanceBefore: bigint;
  teamBalanceAfter: bigint;
}

export function applyTeamBurn({
  credits,
  creditTaint,
  teamBurnWallet,
}: {
  credits: AmountMap;
  creditTaint: AmountMap;
  teamBurnWallet: string;
}): TeamBurnResult {
  const teamBurn = sumMap(creditTaint);
  const teamBalance = credits.get(teamBurnWallet) ?? 0n;
  if (teamBurn > teamBalance) {
    throw new Error(`Team burn ${teamBurn} exceeds team wallet migration balance ${teamBalance}`);
  }

  subtractFromMap(credits, teamBurnWallet, teamBurn, "team burn");
  return {
    teamBurn,
    teamBalanceBefore: teamBalance,
    teamBalanceAfter: credits.get(teamBurnWallet) ?? 0n,
  };
}

export interface AddressAmount {
  address: string;
  amount: string;
}

export interface ProductionRows {
  fullRows: AddressAmount[];
  prodRows: AddressAmount[];
  dustRows: SnapshotRow[];
  fullTotal: bigint;
  prodTotal: bigint;
  dustTotal: bigint;
}

export function productionRows({
  credits,
  decimals,
  dustThreshold,
}: {
  credits: AmountMap;
  decimals: number;
  dustThreshold: bigint;
}): ProductionRows {
  const fullRows = sortedRows(credits, decimals).map(({ address, amount }) => ({
    address,
    amount,
  }));
  const prodRows = sortedRows(credits, decimals)
    .filter((row) => BigInt(row.amountRaw) > dustThreshold)
    .map(({ address, amount }) => ({ address, amount }));
  const dustRows = sortedRows(credits, decimals).filter(
    (row) => BigInt(row.amountRaw) > 0n && BigInt(row.amountRaw) <= dustThreshold,
  );

  return {
    fullRows,
    prodRows,
    dustRows,
    fullTotal: sumMap(credits),
    prodTotal: dustRows.reduce((total, row) => total - BigInt(row.amountRaw), sumMap(credits)),
    dustTotal: dustRows.reduce((total, row) => total + BigInt(row.amountRaw), 0n),
  };
}
