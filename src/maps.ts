import { ethers } from "ethers";

// NOTE(post-green dedupe): addToMap/subtractFromMap/sumMap/allocateProRata are
// duplicated in utils.ts (faithful 1:1 port of snapshot-v2's lib/maps.js +
// lib/snapshotUtils.js, which both defined them). Consolidate after the golden
// test is green.

export type AmountMap = Map<string, bigint>;

export function addToMap(map: AmountMap, key: string, amount: bigint): void {
  if (amount === 0n) return;
  map.set(key, (map.get(key) ?? 0n) + amount);
}

export function subtractFromMap(map: AmountMap, key: string, amount: bigint, label: string): void {
  if (amount === 0n) return;
  const next = (map.get(key) ?? 0n) - amount;
  if (next < 0n) {
    throw new Error(`${label} went negative for ${key}`);
  }
  if (next === 0n) map.delete(key);
  else map.set(key, next);
}

export function sumMap(map: AmountMap): bigint {
  let total = 0n;
  for (const amount of map.values()) total += amount;
  return total;
}

export function min(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

export function format(amount: bigint, decimals: number): string {
  return ethers.formatUnits(amount, decimals);
}

export interface SnapshotRow {
  address: string;
  amount: string;
  amountRaw: string;
}

export function sortedRows(map: AmountMap, decimals: number): SnapshotRow[] {
  return [...map.entries()]
    .filter(([, amount]) => amount > 0n)
    .sort(([addressA, amountA], [addressB, amountB]) => {
      if (amountA !== amountB) return amountA > amountB ? -1 : 1;
      return addressA.toLowerCase().localeCompare(addressB.toLowerCase());
    })
    .map(([address, amount]) => ({
      address,
      amount: format(amount, decimals),
      amountRaw: amount.toString(),
    }));
}

export interface ProRataResult {
  allocations: AmountMap;
  allocatedTotal: bigint;
  unallocated: bigint;
}

// Split `amount` across `shares` holders in proportion to each share / `shareSupply`.
// `shareSupply` is the FULL denominator (e.g. a pool's total liquidity weight),
// which may exceed the sum of the shares we hold rows for; the leftover stays
// `unallocated` (= amount - distributable). Integer division loses dust, so the
// floor remainders are redistributed +1 wei at a time, largest-remainder first
// (ties broken by lowercased address) -- deterministic, total-conserving.
export function allocateProRata(
  amount: bigint,
  shares: AmountMap,
  shareSupply: bigint,
): ProRataResult {
  if (amount === 0n || shareSupply === 0n) {
    return { allocations: new Map(), allocatedTotal: 0n, unallocated: amount };
  }

  const rows: { holder: string; allocation: bigint; remainder: bigint }[] = [];
  const shareHolderSupply = sumMap(shares);
  // Guard: holders must not claim more weight than the denominator. If they did,
  // `distributable` would exceed `amount` and we would mint balance out of thin
  // air. Real callers always pass shareHolderSupply <= shareSupply, so this only
  // fires on inconsistent input -- fail loud rather than silently over-allocate.
  if (shareHolderSupply > shareSupply) {
    throw new Error(
      `allocateProRata: share holder supply ${shareHolderSupply} exceeds share supply ${shareSupply}`,
    );
  }
  const distributable = (amount * shareHolderSupply) / shareSupply;
  let allocatedTotal = 0n;

  for (const [holder, share] of shares.entries()) {
    if (share === 0n) continue;
    const numerator = amount * share;
    const allocation = numerator / shareSupply;
    rows.push({ holder, allocation, remainder: numerator % shareSupply });
    allocatedTotal += allocation;
  }

  let roundingDust = distributable - allocatedTotal;
  rows.sort((a, b) => {
    if (a.remainder !== b.remainder) return a.remainder > b.remainder ? -1 : 1;
    return a.holder.toLowerCase().localeCompare(b.holder.toLowerCase());
  });

  for (const row of rows) {
    if (roundingDust === 0n) break;
    row.allocation += 1n;
    allocatedTotal += 1n;
    roundingDust -= 1n;
  }

  return {
    allocations: new Map(
      rows.filter((row) => row.allocation > 0n).map((row) => [row.holder, row.allocation]),
    ),
    allocatedTotal,
    unallocated: amount - distributable,
  };
}
