// Unwrap the Uniswap V4 PoolManager's flat TORUS balance to the real owners.
//
// V4 is a singleton: one PoolManager holds the funds of every pool, so its TORUS
// balance must be split two ways:
//   1. ERC6909 "claim" balances -- TORUS deposited as claim tokens, directly
//      attributable from ERC6909 Transfer logs (id == the TORUS currency). These
//      are paid out 1:1 first; if claims somehow exceed the balance they are
//      pro-rated and the shortfall recorded.
//   2. In-range liquidity -- whatever remains after claims is attributed to LP
//      positions. We discover TORUS pools from Initialize events (currency0 or
//      currency1 indexed == TORUS), reconstruct each position by summing
//      ModifyLiquidity liquidityDelta per position key, then read live liquidity +
//      fee growth at the snapshot block to compute each position's TORUS weight =
//      principal + fees owed, and pro-rata the remainder by weight.
// Positions opened through the position manager are resolved to the NFT owner
// (salt == tokenId); others credit the raw sender. Ownerless allocation and any
// unallocated remainder are tracked so the caller's full-balance check holds.

import type { Result } from "ethers";
import { ethers } from "ethers";
import type { ScanOptions } from "./config.ts";
import {
  ERC20_ABI,
  ERC6909_TRANSFER_TOPIC,
  Q128,
  UNIV4_INITIALIZE_TOPIC,
  UNIV4_MODIFY_LIQUIDITY_TOPIC,
  UNIV4_POOL_MANAGER_ABI,
  UNIV4_POSITION_MANAGER_ABI,
  UNIV4_STATE_VIEW_ABI,
  ZERO_ADDRESS,
} from "./constants.ts";
import type { AmountMap } from "./maps.ts";
import { type ScanStats, scanEventLogs, sortLogs } from "./snapshotLogs.ts";
import type { Erc20Contract, OwnerOfContract, UniV4StateViewContract } from "./types.ts";
import { getUniswapV4PositionAmounts } from "./uniswapPositionAmounts.ts";
import {
  addToMap,
  allocateProRata,
  feeGrowthDelta,
  indexedAddressTopic,
  mapWithConcurrency,
  progress,
  subtractFromMap,
  sumMap,
} from "./utils.ts";

let provider: ethers.Provider | null = null;

export function setProvider(nextProvider: ethers.Provider): void {
  provider = nextProvider;
}

function requireProvider(): ethers.Provider {
  if (!provider) {
    throw new Error("Provider not set. Call setProvider first.");
  }
  return provider;
}

async function ownerOfAt(
  positionManager: OwnerOfContract,
  tokenId: bigint,
  snapshotBlock: number,
): Promise<string | null> {
  try {
    return ethers.getAddress(await positionManager.ownerOf(tokenId, { blockTag: snapshotBlock }));
  } catch (_error) {
    return null;
  }
}

async function currencyDecimalsAt(address: string, snapshotBlock: number): Promise<number> {
  if (address === ZERO_ADDRESS) return 18;
  const token = new ethers.Contract(
    address,
    ERC20_ABI,
    requireProvider(),
  ) as unknown as Erc20Contract;
  return Number(await token.decimals({ blockTag: snapshotBlock }));
}

async function reconstructUniswapV4CurrencyClaims({
  poolManagerAddress,
  sourceToken,
  snapshotBlock,
  fromBlock,
  scanOptions,
}: {
  poolManagerAddress: string;
  sourceToken: string;
  snapshotBlock: number;
  fromBlock: number;
  scanOptions: ScanOptions;
}): Promise<{ claimBalances: AmountMap; stats: ScanStats }> {
  const iface = new ethers.Interface(UNIV4_POOL_MANAGER_ABI);
  const sourceTokenId = BigInt(sourceToken);
  const stats = await scanEventLogs(
    poolManagerAddress,
    [ERC6909_TRANSFER_TOPIC, null, null, indexedAddressTopic(sourceToken)],
    "univ4-erc6909-claim-transfer-logs",
    fromBlock,
    snapshotBlock,
    scanOptions,
    () => {},
  );

  const claimBalances: AmountMap = new Map();
  for (const log of stats.logs) {
    const parsed = iface.parseLog(log);
    if (!parsed) {
      throw new Error("Failed to parse Uniswap V4 ERC6909 Transfer log");
    }
    const id = BigInt(parsed.args.id);
    if (id !== sourceTokenId) {
      continue;
    }

    const from = ethers.getAddress(parsed.args.from);
    const to = ethers.getAddress(parsed.args.to);
    const amount: bigint = parsed.args.amount;

    if (from !== ZERO_ADDRESS) {
      subtractFromMap(claimBalances, from, amount, "Uniswap V4 ERC6909 claim balance");
    }
    if (to !== ZERO_ADDRESS) {
      addToMap(claimBalances, to, amount);
    }
  }

  return { claimBalances, stats };
}

interface V4PoolInfo {
  id: string;
  currency0: string;
  currency1: string;
  fee: number;
  tickSpacing: number;
  hooks: string;
  initializedSqrtPriceX96: string;
  initializedTick: number;
  initializedBlockNumber: number;
  initializedTransactionHash: string;
}

interface PoolDiscoveryStats {
  transferCount: number;
  chunkCount: number;
  adaptiveSplitCount: number;
  cacheHit: boolean;
  cachePath: string;
}

async function findUniswapV4TorusPools({
  poolManagerAddress,
  sourceToken,
  snapshotBlock,
  fromBlock,
  scanOptions,
  progressEnabled,
}: {
  poolManagerAddress: string;
  sourceToken: string;
  snapshotBlock: number;
  fromBlock: number;
  scanOptions: ScanOptions;
  progressEnabled: boolean;
}): Promise<{ pools: V4PoolInfo[]; stats: PoolDiscoveryStats }> {
  const iface = new ethers.Interface(UNIV4_POOL_MANAGER_ABI);
  const sourceTopic = indexedAddressTopic(sourceToken);
  const currency0Stats = await scanEventLogs(
    poolManagerAddress,
    [UNIV4_INITIALIZE_TOPIC, null, sourceTopic],
    "univ4-initialize-currency0-logs",
    fromBlock,
    snapshotBlock,
    scanOptions,
    () => {},
  );
  const currency1Stats = await scanEventLogs(
    poolManagerAddress,
    [UNIV4_INITIALIZE_TOPIC, null, null, sourceTopic],
    "univ4-initialize-currency1-logs",
    fromBlock,
    snapshotBlock,
    scanOptions,
    () => {},
  );
  const initializeLogs = currency0Stats.logs.concat(currency1Stats.logs);
  sortLogs(initializeLogs);
  const poolsById = new Map<string, V4PoolInfo>();

  for (const log of initializeLogs) {
    const parsed = iface.parseLog(log);
    if (!parsed) {
      throw new Error("Failed to parse Uniswap V4 Initialize log");
    }
    const currency0 = ethers.getAddress(parsed.args.currency0);
    const currency1 = ethers.getAddress(parsed.args.currency1);
    if (
      currency0.toLowerCase() !== sourceToken.toLowerCase() &&
      currency1.toLowerCase() !== sourceToken.toLowerCase()
    ) {
      continue;
    }

    const id: string = parsed.args.id;
    poolsById.set(id.toLowerCase(), {
      id,
      currency0,
      currency1,
      fee: Number(parsed.args.fee),
      tickSpacing: Number(parsed.args.tickSpacing),
      hooks: ethers.getAddress(parsed.args.hooks),
      initializedSqrtPriceX96: parsed.args.sqrtPriceX96.toString(),
      initializedTick: Number(parsed.args.tick),
      initializedBlockNumber: Number(log.blockNumber),
      initializedTransactionHash: log.transactionHash,
    });
  }

  progress(
    progressEnabled,
    `Found ${poolsById.size} Uniswap V4 pools containing ${sourceToken} in PoolManager ${poolManagerAddress}.`,
  );

  return {
    pools: [...poolsById.values()].sort(
      (a, b) => a.initializedBlockNumber - b.initializedBlockNumber,
    ),
    stats: {
      transferCount: initializeLogs.length,
      chunkCount: currency0Stats.chunkCount + currency1Stats.chunkCount,
      adaptiveSplitCount: currency0Stats.adaptiveSplitCount + currency1Stats.adaptiveSplitCount,
      cacheHit: currency0Stats.cacheHit && currency1Stats.cacheHit,
      cachePath: `${currency0Stats.cachePath || ""}${currency0Stats.cachePath && currency1Stats.cachePath ? "," : ""}${currency1Stats.cachePath || ""}`,
    },
  };
}

interface V4PositionState {
  poolId: string;
  sender: string;
  tickLower: number;
  tickUpper: number;
  salt: string;
  liquidity: bigint;
  eventCount: number;
  firstBlockNumber: number;
  lastBlockNumber: number;
  lastTransactionHash: string;
}

function uniswapV4PositionKey(position: {
  poolId: string;
  sender: string;
  tickLower: number;
  tickUpper: number;
  salt: string;
}): string {
  return [
    position.poolId.toLowerCase(),
    position.sender.toLowerCase(),
    position.tickLower,
    position.tickUpper,
    position.salt.toLowerCase(),
  ].join(":");
}

interface Slot0 {
  sqrtPriceX96: bigint;
  tick: number;
  protocolFee: number;
  lpFee: number;
}

interface V4PositionRow {
  poolManager: string;
  poolId: string;
  poolCurrency0: string;
  poolCurrency1: string;
  fee: number;
  tickSpacing: number;
  hooks: string;
  sender: string;
  owner: string | null;
  ownerSource: string;
  tokenId: string | null;
  salt: string;
  liquidityRaw: string;
  reconstructedLiquidityRaw: string;
  tickLower: number;
  tickUpper: number;
  torusPrincipalRaw: string;
  torusFeesOwedRaw: string;
  amountRaw: string;
  eventCount: number;
  firstBlockNumber: number;
  lastBlockNumber: number;
  lastTransactionHash: string;
  slot0Tick: number;
  slot0SqrtPriceX96: string;
  allocatedPositionAmountRaw?: string;
}

interface V4PoolRow {
  address: string;
  poolManager: string;
  poolId: string;
  currency0: string;
  currency1: string;
  fee: number;
  tickSpacing: number;
  hooks: string;
  initializedBlockNumber: number;
  initializedTransactionHash: string;
  sqrtPriceX96: string | null;
  tick: number | null;
  amountRaw: string;
  allocatedRaw: string;
  unallocatedRaw: string;
  activePositionCount: number;
  ownerCount: number;
}

interface V4ClaimRow {
  address: string;
  owner: string;
  claimAmountRaw: string;
  amountRaw: string;
  allocatedClaimAmountRaw: string;
}

export interface V4UnwrapResult {
  allocations: AmountMap;
  positionRows: V4PositionRow[];
  claimRows: V4ClaimRow[];
  poolRows: V4PoolRow[];
  metadata: Record<string, unknown>;
  unallocated: bigint;
}

export async function unwrapUniswapV4PoolManager({
  poolManagerAddress,
  poolManagerTorusBalance,
  sourceToken,
  snapshotBlock,
  fromBlock,
  scanOptions,
  progressEnabled,
  positionManagerAddress,
  stateViewAddress,
  callConcurrency,
}: {
  poolManagerAddress: string;
  poolManagerTorusBalance: bigint;
  sourceToken: string;
  snapshotBlock: number;
  fromBlock: number;
  scanOptions: ScanOptions;
  progressEnabled: boolean;
  positionManagerAddress: string;
  stateViewAddress: string;
  callConcurrency: number;
}): Promise<V4UnwrapResult> {
  const p = requireProvider();
  const stateView = new ethers.Contract(
    stateViewAddress,
    UNIV4_STATE_VIEW_ABI,
    p,
  ) as unknown as UniV4StateViewContract;
  const positionManager = new ethers.Contract(
    positionManagerAddress,
    UNIV4_POSITION_MANAGER_ABI,
    p,
  ) as unknown as OwnerOfContract;
  const iface = new ethers.Interface(UNIV4_POOL_MANAGER_ABI);
  const [poolDiscovery, claims] = await Promise.all([
    findUniswapV4TorusPools({
      poolManagerAddress,
      sourceToken,
      snapshotBlock,
      fromBlock,
      scanOptions,
      progressEnabled,
    }),
    reconstructUniswapV4CurrencyClaims({
      poolManagerAddress,
      sourceToken,
      snapshotBlock,
      fromBlock,
      scanOptions,
    }),
  ]);

  const claimBalanceTotal = sumMap(claims.claimBalances);
  let claimAllocation: { allocations: AmountMap; allocatedTotal: bigint; unallocated: bigint };
  let remainingForPositions: bigint;
  let claimShortfall = 0n;
  if (claimBalanceTotal > poolManagerTorusBalance) {
    claimAllocation = allocateProRata(
      poolManagerTorusBalance,
      claims.claimBalances,
      claimBalanceTotal,
    );
    remainingForPositions = 0n;
    claimShortfall = claimBalanceTotal - poolManagerTorusBalance;
  } else {
    claimAllocation = {
      allocations: new Map([...claims.claimBalances.entries()].filter(([, amount]) => amount > 0n)),
      allocatedTotal: claimBalanceTotal,
      unallocated: 0n,
    };
    remainingForPositions = poolManagerTorusBalance - claimBalanceTotal;
  }

  const positions = new Map<string, V4PositionState>();
  const poolRows: V4PoolRow[] = [];
  let modifyLiquidityEventCount = 0;
  let modifyLiquidityCacheHitCount = 0;

  for (const pool of poolDiscovery.pools) {
    progress(
      progressEnabled,
      `Scanning Uniswap V4 ModifyLiquidity events for PoolManager pool ${pool.id}...`,
    );
    const modifyStats = await scanEventLogs(
      poolManagerAddress,
      [UNIV4_MODIFY_LIQUIDITY_TOPIC, pool.id],
      `univ4-modify-liquidity-${pool.id.slice(2, 10)}-logs`,
      pool.initializedBlockNumber,
      snapshotBlock,
      scanOptions,
      () => {},
    );
    modifyLiquidityEventCount += modifyStats.transferCount;
    if (modifyStats.cacheHit) {
      modifyLiquidityCacheHitCount += 1;
    }

    for (const log of modifyStats.logs) {
      const parsed = iface.parseLog(log);
      if (!parsed) {
        throw new Error("Failed to parse Uniswap V4 ModifyLiquidity log");
      }
      const liquidityDelta = BigInt(parsed.args.liquidityDelta);
      if (liquidityDelta === 0n) {
        continue;
      }

      const position: V4PositionState = {
        poolId: pool.id,
        sender: ethers.getAddress(parsed.args.sender),
        tickLower: Number(parsed.args.tickLower),
        tickUpper: Number(parsed.args.tickUpper),
        salt: parsed.args.salt,
        liquidity: 0n,
        eventCount: 0,
        firstBlockNumber: Number(log.blockNumber),
        lastBlockNumber: Number(log.blockNumber),
        lastTransactionHash: log.transactionHash,
      };
      const key = uniswapV4PositionKey(position);
      const existing = positions.get(key) || position;
      existing.liquidity += liquidityDelta;
      existing.eventCount += 1;
      existing.lastBlockNumber = Number(log.blockNumber);
      existing.lastTransactionHash = log.transactionHash;
      positions.set(key, existing);
    }
  }

  const activePositions = [...positions.entries()]
    .filter(([, position]) => position.liquidity > 0n)
    .map(([key, position]) => ({ key, ...position }));
  const positionWeights: AmountMap = new Map();
  const positionOwners = new Map<string, string>();
  const positionRows: V4PositionRow[] = [];
  const ownerWeights: AmountMap = new Map();
  const poolWeightTotals: AmountMap = new Map();
  const poolOwnerSets = new Map<string, Set<string>>();
  const slot0ByPool = new Map<string, Slot0 | null>();
  const decimalsByCurrency = new Map<string, number>();

  progress(
    progressEnabled,
    `Checking ${activePositions.length} active Uniswap V4 positions for PoolManager ${poolManagerAddress}...`,
  );

  for (const pool of poolDiscovery.pools) {
    if (!slot0ByPool.has(pool.id.toLowerCase())) {
      try {
        const slot0 = await stateView.getSlot0(pool.id, { blockTag: snapshotBlock });
        slot0ByPool.set(pool.id.toLowerCase(), {
          sqrtPriceX96: BigInt(slot0.sqrtPriceX96 ?? slot0[0]),
          tick: Number(slot0.tick ?? slot0[1]),
          protocolFee: Number(slot0.protocolFee ?? slot0[2]),
          lpFee: Number(slot0.lpFee ?? slot0[3]),
        });
      } catch (_error) {
        slot0ByPool.set(pool.id.toLowerCase(), null);
      }
    }
  }

  for (const pool of poolDiscovery.pools) {
    for (const currency of [pool.currency0, pool.currency1]) {
      if (!decimalsByCurrency.has(currency)) {
        decimalsByCurrency.set(currency, await currencyDecimalsAt(currency, snapshotBlock));
      }
    }
  }

  await mapWithConcurrency(activePositions, callConcurrency, async (position) => {
    const pool = poolDiscovery.pools.find(
      (entry) => entry.id.toLowerCase() === position.poolId.toLowerCase(),
    );
    const slot0 = slot0ByPool.get(position.poolId.toLowerCase());
    if (!pool || !slot0) {
      return;
    }

    let state: Result;
    let feeGrowthInside: Result;
    try {
      [state, feeGrowthInside] = await Promise.all([
        stateView.getPositionInfo(
          position.poolId,
          position.sender,
          position.tickLower,
          position.tickUpper,
          position.salt,
          { blockTag: snapshotBlock },
        ),
        stateView.getFeeGrowthInside(position.poolId, position.tickLower, position.tickUpper, {
          blockTag: snapshotBlock,
        }),
      ]);
    } catch (_error) {
      return;
    }

    const liquidity = BigInt(state.liquidity ?? state[0]);
    if (liquidity === 0n) {
      return;
    }

    const currency0Decimals = decimalsByCurrency.get(pool.currency0);
    const currency1Decimals = decimalsByCurrency.get(pool.currency1);
    if (currency0Decimals === undefined || currency1Decimals === undefined) {
      throw new Error(`Missing currency decimals for Uniswap V4 pool ${pool.id}`);
    }

    const torusIsCurrency0 = pool.currency0.toLowerCase() === sourceToken.toLowerCase();
    const amounts = getUniswapV4PositionAmounts({
      currency0: pool.currency0,
      currency1: pool.currency1,
      currency0Decimals,
      currency1Decimals,
      fee: pool.fee,
      tickSpacing: pool.tickSpacing,
      hooks: pool.hooks,
      sqrtPriceX96: slot0.sqrtPriceX96,
      tickCurrent: slot0.tick,
      tickLower: position.tickLower,
      tickUpper: position.tickUpper,
      liquidity,
    });
    const feeGrowthInside0X128 = BigInt(feeGrowthInside.feeGrowthInside0X128 ?? feeGrowthInside[0]);
    const feeGrowthInside1X128 = BigInt(feeGrowthInside.feeGrowthInside1X128 ?? feeGrowthInside[1]);
    const feeGrowthInside0LastX128 = BigInt(state.feeGrowthInside0LastX128 ?? state[1]);
    const feeGrowthInside1LastX128 = BigInt(state.feeGrowthInside1LastX128 ?? state[2]);
    const feesOwed0 =
      (feeGrowthDelta(feeGrowthInside0X128, feeGrowthInside0LastX128) * liquidity) / Q128;
    const feesOwed1 =
      (feeGrowthDelta(feeGrowthInside1X128, feeGrowthInside1LastX128) * liquidity) / Q128;
    const torusPrincipal = torusIsCurrency0 ? amounts.amount0 : amounts.amount1;
    const torusFeesOwed = torusIsCurrency0 ? feesOwed0 : feesOwed1;
    const torusWeight = torusPrincipal + torusFeesOwed;
    if (torusWeight === 0n) {
      return;
    }

    let owner: string | null = position.sender;
    let ownerSource = "pool-manager-sender";
    let tokenId: string | null = null;
    if (position.sender.toLowerCase() === positionManagerAddress.toLowerCase()) {
      tokenId = BigInt(position.salt).toString();
      owner = await ownerOfAt(positionManager, BigInt(position.salt), snapshotBlock);
      ownerSource = "position-manager-nft";
    }

    positionWeights.set(position.key, torusWeight);
    if (owner) {
      positionOwners.set(position.key, owner);
      addToMap(ownerWeights, owner, torusWeight);
      let ownerSet = poolOwnerSets.get(position.poolId);
      if (!ownerSet) {
        ownerSet = new Set();
        poolOwnerSets.set(position.poolId, ownerSet);
      }
      ownerSet.add(owner);
    }
    addToMap(poolWeightTotals, position.poolId, torusWeight);
    positionRows.push({
      poolManager: poolManagerAddress,
      poolId: position.poolId,
      poolCurrency0: pool.currency0,
      poolCurrency1: pool.currency1,
      fee: pool.fee,
      tickSpacing: pool.tickSpacing,
      hooks: pool.hooks,
      sender: position.sender,
      owner,
      ownerSource,
      tokenId,
      salt: position.salt,
      liquidityRaw: liquidity.toString(),
      reconstructedLiquidityRaw: position.liquidity.toString(),
      tickLower: position.tickLower,
      tickUpper: position.tickUpper,
      torusPrincipalRaw: torusPrincipal.toString(),
      torusFeesOwedRaw: torusFeesOwed.toString(),
      amountRaw: torusWeight.toString(),
      eventCount: position.eventCount,
      firstBlockNumber: position.firstBlockNumber,
      lastBlockNumber: position.lastBlockNumber,
      lastTransactionHash: position.lastTransactionHash,
      slot0Tick: slot0.tick,
      slot0SqrtPriceX96: slot0.sqrtPriceX96.toString(),
    });
  });

  const totalPositionWeight = sumMap(positionWeights);
  const positionAllocation = allocateProRata(
    remainingForPositions,
    positionWeights,
    totalPositionWeight,
  );
  const allocationsByOwner: AmountMap = new Map();
  let ownerlessPositionAllocation = 0n;

  for (const [recipient, recipientAmount] of claimAllocation.allocations.entries()) {
    addToMap(allocationsByOwner, recipient, recipientAmount);
  }

  for (const [positionKey, positionAmount] of positionAllocation.allocations.entries()) {
    const owner = positionOwners.get(positionKey);
    if (owner) {
      addToMap(allocationsByOwner, owner, positionAmount);
    } else {
      ownerlessPositionAllocation += positionAmount;
    }
  }

  for (const row of positionRows) {
    row.allocatedPositionAmountRaw = (
      positionAllocation.allocations.get(
        [
          row.poolId.toLowerCase(),
          row.sender.toLowerCase(),
          row.tickLower,
          row.tickUpper,
          row.salt.toLowerCase(),
        ].join(":"),
      ) || 0n
    ).toString();
  }

  for (const pool of poolDiscovery.pools) {
    const poolSlot0 = slot0ByPool.get(pool.id.toLowerCase());
    const allocatedRaw = positionRows
      .filter((row) => row.poolId.toLowerCase() === pool.id.toLowerCase())
      .reduce((total, row) => total + BigInt(row.allocatedPositionAmountRaw || "0"), 0n);
    poolRows.push({
      address: poolManagerAddress,
      poolManager: poolManagerAddress,
      poolId: pool.id,
      currency0: pool.currency0,
      currency1: pool.currency1,
      fee: pool.fee,
      tickSpacing: pool.tickSpacing,
      hooks: pool.hooks,
      initializedBlockNumber: pool.initializedBlockNumber,
      initializedTransactionHash: pool.initializedTransactionHash,
      sqrtPriceX96: poolSlot0?.sqrtPriceX96?.toString() || null,
      tick: poolSlot0?.tick ?? null,
      amountRaw: (poolWeightTotals.get(pool.id) || 0n).toString(),
      allocatedRaw: allocatedRaw.toString(),
      unallocatedRaw: "0",
      activePositionCount: positionRows.filter(
        (row) => row.poolId.toLowerCase() === pool.id.toLowerCase(),
      ).length,
      ownerCount: poolOwnerSets.get(pool.id)?.size || 0,
    });
  }

  const claimRows: V4ClaimRow[] = [...claims.claimBalances.entries()]
    .filter(([, amount]) => amount > 0n)
    .map(([address, claimAmount]) => ({
      address,
      owner: address,
      claimAmountRaw: claimAmount.toString(),
      amountRaw: claimAmount.toString(),
      allocatedClaimAmountRaw: (claimAllocation.allocations.get(address) || 0n).toString(),
    }))
    .sort((a, b) => {
      const amountA = BigInt(a.claimAmountRaw);
      const amountB = BigInt(b.claimAmountRaw);
      if (amountA !== amountB) {
        return amountA > amountB ? -1 : 1;
      }
      return a.address.toLowerCase().localeCompare(b.address.toLowerCase());
    });

  const unallocated =
    claimAllocation.unallocated + positionAllocation.unallocated + ownerlessPositionAllocation;
  const allocatedTotal = poolManagerTorusBalance - unallocated;

  return {
    allocations: allocationsByOwner,
    positionRows: positionRows.sort((a, b) => {
      const amountA = BigInt(a.allocatedPositionAmountRaw || "0");
      const amountB = BigInt(b.allocatedPositionAmountRaw || "0");
      if (amountA !== amountB) {
        return amountA > amountB ? -1 : 1;
      }
      return a.poolId.localeCompare(b.poolId) || a.sender.localeCompare(b.sender);
    }),
    claimRows,
    poolRows,
    metadata: {
      poolManager: poolManagerAddress,
      positionManager: positionManagerAddress,
      stateView: stateViewAddress,
      scanFromBlock: fromBlock,
      poolManagerBalanceRaw: poolManagerTorusBalance.toString(),
      poolCount: poolDiscovery.pools.length,
      initializeEventCount: poolDiscovery.stats.transferCount,
      initializeCacheHit: poolDiscovery.stats.cacheHit,
      initializeCachePath: poolDiscovery.stats.cachePath,
      modifyLiquidityEventCount,
      modifyLiquidityCacheHitCount,
      activePositionCount: activePositions.length,
      weightedPositionCount: positionWeights.size,
      ownerCount: ownerWeights.size,
      totalPositionWeightRaw: totalPositionWeight.toString(),
      remainingForPositionsRaw: remainingForPositions.toString(),
      explicitClaimHolderCount: claimRows.length,
      explicitClaimBalanceTotalRaw: claimBalanceTotal.toString(),
      explicitClaimShortfallRaw: claimShortfall.toString(),
      explicitClaimAllocatedRaw: claimAllocation.allocatedTotal.toString(),
      claimTransferEvents: claims.stats.transferCount,
      claimCacheHit: claims.stats.cacheHit,
      claimCachePath: claims.stats.cachePath,
      allocatedRaw: allocatedTotal.toString(),
      unallocatedRaw: unallocated.toString(),
      ownerlessPositionAllocationRaw: ownerlessPositionAllocation.toString(),
    },
    unallocated,
  };
}
