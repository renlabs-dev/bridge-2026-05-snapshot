import { ethers } from "ethers";
import { TWO_256, ZERO_ADDRESS } from "./constants.ts";
import type { AmountMap } from "./maps.ts";

// NOTE(post-green dedupe): the map helpers + allocateProRata below duplicate
// maps.ts (faithful 1:1 port of snapshot-v2's lib/snapshotUtils.js). Consolidate
// once the golden test is green.

export function envAddress(name: string, fallback?: string): string {
  const value = process.env[name] || fallback;
  if (!value || !ethers.isAddress(value) || value === ZERO_ADDRESS) {
    throw new Error(`${name} must be a non-zero address`);
  }
  return ethers.getAddress(value);
}

export function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative safe integer`);
  }
  return value;
}

export function envBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (!raw) return fallback;
  return raw === "true" || raw === "1";
}

export function envString(name: string, fallback: string): string {
  return process.env[name] || fallback;
}

export function envTokenAmount(name: string, fallback: string, decimals: number): bigint {
  const raw = process.env[name] || fallback;
  try {
    const value = ethers.parseUnits(raw, decimals);
    if (value < 0n) throw new Error("negative");
    return value;
  } catch {
    throw new Error(`${name} must be a non-negative decimal token amount`);
  }
}

export function envAddressSet(name: string, defaults: string[] = []): Set<string> {
  const addresses = new Set<string>();
  for (const fallback of defaults) {
    if (!ethers.isAddress(fallback) || fallback === ZERO_ADDRESS) {
      throw new Error(`${name} default contains an invalid address: ${fallback}`);
    }
    addresses.add(ethers.getAddress(fallback));
  }

  const raw = process.env[name];
  if (!raw) return addresses;

  for (const part of raw.split(",")) {
    const value = part.trim();
    if (!value) continue;
    if (!ethers.isAddress(value) || value === ZERO_ADDRESS) {
      throw new Error(`${name} contains an invalid address: ${value}`);
    }
    addresses.add(ethers.getAddress(value));
  }
  return addresses;
}

export function progress(enabled: boolean, message: string): void {
  if (enabled) console.error(message);
}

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

export function minBigInt(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

export function feeGrowthDelta(current: bigint, last: bigint): bigint {
  return current >= last ? current - last : current + TWO_256 - last;
}

export function indexedAddressTopic(address: string): string {
  return ethers.zeroPadValue(ethers.getAddress(address), 32).toLowerCase();
}

export async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await fn(items[index] as T, index);
    }
  }

  const workerCount = Math.min(Math.max(limit, 1), items.length);
  const workers: Promise<void>[] = [];
  for (let i = 0; i < workerCount; i += 1) {
    workers.push(worker());
  }
  await Promise.all(workers);
  return results;
}

export interface ProRataResultWithSupply {
  allocations: AmountMap;
  allocatedTotal: bigint;
  unallocated: bigint;
  shareHolderSupply: bigint;
}

export function allocateProRata(
  amount: bigint,
  shareBalances: AmountMap,
  shareSupply: bigint,
): ProRataResultWithSupply {
  if (amount === 0n || shareSupply === 0n) {
    return {
      allocations: new Map(),
      allocatedTotal: 0n,
      unallocated: amount,
      shareHolderSupply: sumMap(shareBalances),
    };
  }

  const rows: { holder: string; allocation: bigint; remainder: bigint }[] = [];
  const shareHolderSupply = sumMap(shareBalances);
  // Guard: holders must not claim more weight than the denominator, or
  // `distributable` exceeds `amount` and balance is minted from nothing. Real
  // callers always pass shareHolderSupply <= shareSupply; this only fires on
  // inconsistent input -- fail loud rather than silently over-allocate.
  if (shareHolderSupply > shareSupply) {
    throw new Error(
      `allocateProRata: share holder supply ${shareHolderSupply} exceeds share supply ${shareSupply}`,
    );
  }
  const distributable = (amount * shareHolderSupply) / shareSupply;
  let allocatedTotal = 0n;

  for (const [holder, shares] of shareBalances.entries()) {
    if (shares === 0n) continue;
    const numerator = amount * shares;
    const allocation = numerator / shareSupply;
    const remainder = numerator % shareSupply;
    if (allocation > 0n || remainder > 0n) {
      rows.push({ holder, allocation, remainder });
      allocatedTotal += allocation;
    }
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
    shareHolderSupply,
  };
}
