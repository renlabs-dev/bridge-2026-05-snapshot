import type { ethers } from "ethers";
import type { ScanOptions } from "./config.ts";
import { type AmountMap, addToMap, allocateProRata, sumMap } from "./maps.ts";
import type { CreditSources, SourceRow } from "./types.ts";
import { setProvider as setUniswapV3Provider, unwrapUniswapV3Pool } from "./uniswapV3.ts";
import { setProvider as setUniswapV4Provider, unwrapUniswapV4PoolManager } from "./uniswapV4.ts";

export function setPoolProvider(provider: ethers.Provider): void {
  setUniswapV3Provider(provider);
  setUniswapV4Provider(provider);
}

function addSource(sources: CreditSources | undefined, address: string, row: SourceRow): void {
  if (!sources) return;
  const rows = sources.get(address) ?? [];
  rows.push(row);
  sources.set(address, rows);
}

// Group provenance rows by recipient, skipping zero-amount rows (e.g. ownerless
// V4 positions, which always allocate zero and so carry a null recipient).
function sourceRowsByRecipient(rows: SourceRow[]): Map<string, SourceRow[]> {
  const byRecipient = new Map<string, SourceRow[]>();
  for (const row of rows) {
    const amount = BigInt(row.amountRaw ?? "0");
    if (amount === 0n) continue;
    const recipient = row.recipient;
    if (recipient === null || recipient === undefined) continue;
    const recipientRows = byRecipient.get(recipient) ?? [];
    recipientRows.push(row);
    byRecipient.set(recipient, recipientRows);
  }
  return byRecipient;
}

// Redistribute a holder's attacker-origin taint onto its unwrapped recipients in
// the same proportion as the balance they received, so taint follows funds out of
// a pool. Exported for unit testing.
export function allocateTaint(
  totalTaint: bigint,
  totalAmount: bigint,
  recipientAmounts: AmountMap,
): AmountMap {
  if (totalTaint === 0n) return new Map();
  return allocateProRata(totalTaint, recipientAmounts, totalAmount).allocations;
}

// Replace a pool/holder's flat balance + taint with the per-owner allocations the
// unwrap produced. Asserts the unwrap fully accounted for the balance (no
// unallocated remainder, allocations sum to the held amount) before mutating, so
// a buggy unwrap fails loud instead of silently losing or inventing balance.
// Exported for unit testing.
export function applyAllocations({
  directBalances,
  directTaint,
  creditSources,
  holder,
  allocations,
  allocationSources,
  unallocated,
  label,
}: {
  directBalances: AmountMap;
  directTaint: AmountMap;
  creditSources?: CreditSources;
  holder: string;
  allocations: AmountMap;
  allocationSources?: SourceRow[];
  unallocated: bigint;
  label: string;
}): { amount: bigint; taint: bigint } {
  const amount = directBalances.get(holder) || 0n;
  const taint = directTaint.get(holder) || 0n;
  if (amount === 0n) return { amount: 0n, taint: 0n };
  if (unallocated !== 0n) {
    throw new Error(`${label} did not allocate full balance; unallocated=${unallocated}`);
  }
  if (sumMap(allocations) !== amount) {
    throw new Error(`${label} owner allocations do not sum to holder balance`);
  }

  directBalances.delete(holder);
  directTaint.delete(holder);
  if (creditSources) {
    creditSources.delete(holder);
  }

  const taintAllocations = allocateTaint(taint, amount, allocations);
  for (const [recipient, recipientAmount] of allocations.entries()) {
    addToMap(directBalances, recipient, recipientAmount);
    addToMap(directTaint, recipient, taintAllocations.get(recipient) || 0n);
  }
  for (const [recipient, rows] of sourceRowsByRecipient(allocationSources ?? []).entries()) {
    for (const row of rows) {
      addSource(creditSources, recipient, row);
    }
  }

  return { amount, taint };
}

export interface PoolSummary {
  kind: string;
  address: string;
  amountRaw: string;
  taintRaw: string;
  recipientCount: number;
}

export async function allocateConfiguredPools({
  directBalances,
  directTaint,
  creditSources,
  sourceToken,
  snapshotBlock,
  fromBlock,
  scanOptions,
  progressEnabled,
  univ3Pools,
  univ3PositionManager,
  univ4PoolManager,
  univ4PositionManager,
  univ4StateView,
  callConcurrency,
}: {
  directBalances: AmountMap;
  directTaint: AmountMap;
  creditSources?: CreditSources;
  sourceToken: string;
  snapshotBlock: number;
  fromBlock: number;
  scanOptions: ScanOptions;
  progressEnabled: boolean;
  univ3Pools: Set<string>;
  univ3PositionManager: string;
  univ4PoolManager: string;
  univ4PositionManager: string;
  univ4StateView: string;
  callConcurrency: number;
}): Promise<PoolSummary[]> {
  const summaries: PoolSummary[] = [];

  for (const pool of univ3Pools) {
    const poolBalance = directBalances.get(pool) || 0n;
    if (poolBalance === 0n) continue;
    const result = await unwrapUniswapV3Pool({
      poolAddress: pool,
      poolTorusBalance: poolBalance,
      sourceToken,
      snapshotBlock,
      fromBlock,
      scanOptions,
      progressEnabled,
      positionManagerAddress: univ3PositionManager,
      callConcurrency,
    });
    const applied = applyAllocations({
      directBalances,
      directTaint,
      creditSources,
      holder: pool,
      allocations: result.allocations,
      allocationSources: result.positionRows.map((row) => ({
        kind: "uniswap-v3-position",
        recipient: row.owner,
        pool,
        tokenId: row.tokenId,
        amountRaw: row.allocatedPositionAmountRaw,
        torusWeightRaw: row.amountRaw,
        liquidityRaw: row.liquidityRaw,
        tickLower: row.tickLower,
        tickUpper: row.tickUpper,
      })),
      unallocated: result.unallocated,
      label: `Uniswap V3 pool ${pool}`,
    });
    summaries.push({
      kind: "uniswap-v3",
      address: pool,
      amountRaw: applied.amount.toString(),
      taintRaw: applied.taint.toString(),
      recipientCount: result.allocations.size,
    });
  }

  const v4Balance = directBalances.get(univ4PoolManager) || 0n;
  if (v4Balance > 0n) {
    const result = await unwrapUniswapV4PoolManager({
      poolManagerAddress: univ4PoolManager,
      poolManagerTorusBalance: v4Balance,
      sourceToken,
      snapshotBlock,
      fromBlock,
      scanOptions,
      progressEnabled,
      positionManagerAddress: univ4PositionManager,
      stateViewAddress: univ4StateView,
      callConcurrency,
    });
    const applied = applyAllocations({
      directBalances,
      directTaint,
      creditSources,
      holder: univ4PoolManager,
      allocations: result.allocations,
      allocationSources: [
        ...result.claimRows.map((row) => ({
          kind: "uniswap-v4-claim",
          recipient: row.address,
          poolManager: univ4PoolManager,
          amountRaw: row.allocatedClaimAmountRaw,
          claimAmountRaw: row.claimAmountRaw,
        })),
        ...result.positionRows.map((row) => ({
          kind: "uniswap-v4-position",
          recipient: row.owner,
          poolManager: univ4PoolManager,
          poolId: row.poolId,
          ownerSource: row.ownerSource,
          tokenId: row.tokenId,
          sender: row.sender,
          salt: row.salt,
          amountRaw: row.allocatedPositionAmountRaw,
          torusWeightRaw: row.amountRaw,
          liquidityRaw: row.liquidityRaw,
          tickLower: row.tickLower,
          tickUpper: row.tickUpper,
        })),
      ],
      unallocated: result.unallocated,
      label: `Uniswap V4 PoolManager ${univ4PoolManager}`,
    });
    summaries.push({
      kind: "uniswap-v4",
      address: univ4PoolManager,
      amountRaw: applied.amount.toString(),
      taintRaw: applied.taint.toString(),
      recipientCount: result.allocations.size,
    });
  }

  return summaries;
}
