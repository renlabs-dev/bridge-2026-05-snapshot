// Unwrap a Uniswap V3 pool's flat TORUS balance to the LP position owners.
//
// A V3 pool holds TORUS as a plain ERC20 balance; on its own the snapshot would
// credit the pool contract, not the LPs. So we attribute the pool's balance:
//   1. Scan the pool's Mint events to find the txs that created positions.
//   2. In those txs, read the position manager's IncreaseLiquidity logs to learn
//      the position NFT tokenIds.
//   3. For each tokenId, read its liquidity + tokensOwed at the snapshot block and
//      compute its TORUS weight = principal (from the live price/range) + owed.
//   4. Pro-rata the pool's flat TORUS balance across position owners by weight.
// The allocation must consume the full balance (unallocated == 0), enforced by
// the caller.

import type { Result } from "ethers";
import { ethers } from "ethers";
import type { ScanOptions } from "./config.ts";
import {
  ERC20_ABI,
  INCREASE_LIQUIDITY_TOPIC,
  UNIV3_POOL_ABI,
  UNIV3_POOL_MINT_TOPIC,
  UNIV3_POSITION_MANAGER_ABI,
} from "./constants.ts";
import type { AmountMap } from "./maps.ts";
import { scanEventLogs } from "./snapshotLogs.ts";
import type {
  Erc20Contract,
  OwnerOfContract,
  UniV3PoolContract,
  UniV3PositionManagerContract,
} from "./types.ts";
import { getUniswapV3PositionAmounts } from "./uniswapPositionAmounts.ts";
import { addToMap, allocateProRata, mapWithConcurrency, progress, sumMap } from "./utils.ts";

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

async function tokenDecimalsAt(address: string, snapshotBlock: number): Promise<number> {
  const token = new ethers.Contract(
    address,
    ERC20_ABI,
    requireProvider(),
  ) as unknown as Erc20Contract;
  return Number(await token.decimals({ blockTag: snapshotBlock }));
}

interface V3PositionRow {
  tokenId: string;
  owner: string;
  liquidityRaw: string;
  tickLower: number;
  tickUpper: number;
  torusPrincipalRaw: string;
  torusStoredOwedRaw: string;
  amountRaw: string;
  allocatedPositionAmountRaw?: string;
}

export interface V3UnwrapResult {
  allocations: AmountMap;
  positionRows: V3PositionRow[];
  metadata: Record<string, unknown>;
  unallocated: bigint;
}

export async function unwrapUniswapV3Pool({
  poolAddress,
  poolTorusBalance,
  sourceToken,
  snapshotBlock,
  fromBlock,
  scanOptions,
  progressEnabled,
  positionManagerAddress,
  callConcurrency,
}: {
  poolAddress: string;
  poolTorusBalance: bigint;
  sourceToken: string;
  snapshotBlock: number;
  fromBlock: number;
  scanOptions: ScanOptions;
  progressEnabled: boolean;
  positionManagerAddress: string;
  callConcurrency: number;
}): Promise<V3UnwrapResult> {
  const p = requireProvider();
  const pool = new ethers.Contract(poolAddress, UNIV3_POOL_ABI, p) as unknown as UniV3PoolContract;
  const positionManager = new ethers.Contract(
    positionManagerAddress,
    UNIV3_POSITION_MANAGER_ABI,
    p,
  ) as unknown as UniV3PositionManagerContract;
  const [token0Raw, token1Raw, feeRaw, slot0] = await Promise.all([
    pool.token0({ blockTag: snapshotBlock }),
    pool.token1({ blockTag: snapshotBlock }),
    pool.fee({ blockTag: snapshotBlock }),
    pool.slot0({ blockTag: snapshotBlock }),
  ]);
  const token0 = ethers.getAddress(token0Raw);
  const token1 = ethers.getAddress(token1Raw);
  const fee = Number(feeRaw);
  const torusIsToken0 = token0.toLowerCase() === sourceToken.toLowerCase();
  const torusIsToken1 = token1.toLowerCase() === sourceToken.toLowerCase();

  if (!torusIsToken0 && !torusIsToken1) {
    throw new Error(
      `${poolAddress} is configured as Uniswap V3 pool but does not contain ${sourceToken}`,
    );
  }

  const [token0Decimals, token1Decimals] = await Promise.all([
    tokenDecimalsAt(token0, snapshotBlock),
    tokenDecimalsAt(token1, snapshotBlock),
  ]);

  const iface = new ethers.Interface(UNIV3_POSITION_MANAGER_ABI);
  const tokenIds = new Set<string>();

  progress(
    progressEnabled,
    `Scanning Uniswap V3 pool mint events from ${poolAddress} to identify position NFTs...`,
  );

  const poolMintStats = await scanEventLogs(
    poolAddress,
    [UNIV3_POOL_MINT_TOPIC],
    "univ3-pool-mint-logs",
    fromBlock,
    snapshotBlock,
    scanOptions,
    () => {},
  );
  const mintLogs = poolMintStats.logs;
  const mintTxHashes = [...new Set(mintLogs.map((log) => log.transactionHash))];

  progress(
    progressEnabled,
    `Reading ${mintTxHashes.length} transaction receipts for Uniswap V3 pool ${poolAddress}...`,
  );

  await mapWithConcurrency(mintTxHashes, callConcurrency, async (txHash) => {
    const receipt = await p.getTransactionReceipt(txHash);
    if (!receipt) {
      return;
    }
    for (const receiptLog of receipt.logs) {
      if (
        receiptLog.address.toLowerCase() !== positionManagerAddress.toLowerCase() ||
        receiptLog.topics[0] !== INCREASE_LIQUIDITY_TOPIC
      ) {
        continue;
      }
      try {
        const parsed = iface.parseLog(receiptLog);
        if (parsed) {
          tokenIds.add(parsed.args.tokenId.toString());
        }
      } catch (_error) {
        // Ignore non-standard logs from contracts at the same address, if any.
      }
    }
  });

  progress(
    progressEnabled,
    `Checking ${tokenIds.size} Uniswap V3 position NFTs for pool ${poolAddress}...`,
  );

  const tokenIdList = [...tokenIds];
  const ownerWeights: AmountMap = new Map();
  const positionWeights: AmountMap = new Map();
  const positionOwners = new Map<string, string>();
  const positionRows: V3PositionRow[] = [];
  let matchedPositionCount = 0;
  let activePositionCount = 0;

  await mapWithConcurrency(tokenIdList, callConcurrency, async (tokenIdString) => {
    const tokenId = BigInt(tokenIdString);
    let position: Result;
    try {
      position = await positionManager.positions(tokenId, { blockTag: snapshotBlock });
    } catch (_error) {
      return;
    }

    const positionToken0 = ethers.getAddress(position.token0);
    const positionToken1 = ethers.getAddress(position.token1);
    const positionFee = Number(position.fee);
    if (
      positionToken0.toLowerCase() !== token0.toLowerCase() ||
      positionToken1.toLowerCase() !== token1.toLowerCase() ||
      positionFee !== fee
    ) {
      return;
    }

    matchedPositionCount += 1;
    const owner = await ownerOfAt(positionManager, tokenId, snapshotBlock);
    if (!owner) {
      return;
    }

    const liquidity = BigInt(position.liquidity);
    const tickLower = Number(position.tickLower);
    const tickUpper = Number(position.tickUpper);
    const amounts = getUniswapV3PositionAmounts({
      token0,
      token1,
      token0Decimals,
      token1Decimals,
      fee,
      sqrtPriceX96: BigInt(slot0.sqrtPriceX96),
      tickCurrent: Number(slot0.tick),
      tickLower,
      tickUpper,
      liquidity,
    });
    const tokensOwed0 = BigInt(position.tokensOwed0);
    const tokensOwed1 = BigInt(position.tokensOwed1);
    const torusPrincipal = torusIsToken0 ? amounts.amount0 : amounts.amount1;
    const torusStoredOwed = torusIsToken0 ? tokensOwed0 : tokensOwed1;
    const torusWeight = torusPrincipal + torusStoredOwed;

    if (torusWeight === 0n) {
      return;
    }

    activePositionCount += 1;
    addToMap(ownerWeights, owner, torusWeight);
    positionWeights.set(tokenId.toString(), torusWeight);
    positionOwners.set(tokenId.toString(), owner);
    positionRows.push({
      tokenId: tokenId.toString(),
      owner,
      liquidityRaw: liquidity.toString(),
      tickLower,
      tickUpper,
      torusPrincipalRaw: torusPrincipal.toString(),
      torusStoredOwedRaw: torusStoredOwed.toString(),
      amountRaw: torusWeight.toString(),
    });
  });

  const totalWeight = sumMap(positionWeights);
  if (totalWeight === 0n) {
    return {
      allocations: new Map(),
      positionRows,
      metadata: {
        token0,
        token1,
        fee,
        tokenIdsSeen: tokenIds.size,
        matchedPositionCount,
        activePositionCount,
        totalWeightRaw: "0",
        poolMintEvents: poolMintStats.transferCount,
        mintTransactionCount: mintTxHashes.length,
      },
      unallocated: poolTorusBalance,
    };
  }

  const allocation = allocateProRata(poolTorusBalance, positionWeights, totalWeight);
  const allocationsByOwner: AmountMap = new Map();
  for (const [tokenId, positionAmount] of allocation.allocations.entries()) {
    const owner = positionOwners.get(tokenId);
    if (owner) {
      addToMap(allocationsByOwner, owner, positionAmount);
    }
  }

  return {
    allocations: allocationsByOwner,
    positionRows: positionRows
      .sort((a, b) => {
        const amountA = BigInt(a.amountRaw);
        const amountB = BigInt(b.amountRaw);
        if (amountA !== amountB) {
          return amountA > amountB ? -1 : 1;
        }
        return BigInt(a.tokenId) > BigInt(b.tokenId) ? 1 : -1;
      })
      .map((row) => ({
        ...row,
        allocatedPositionAmountRaw: (allocation.allocations.get(row.tokenId) || 0n).toString(),
      })),
    metadata: {
      token0,
      token1,
      fee,
      sqrtPriceX96: slot0.sqrtPriceX96.toString(),
      tick: Number(slot0.tick),
      positionManager: positionManagerAddress,
      scanFromBlock: fromBlock,
      tokenIdsSeen: tokenIds.size,
      matchedPositionCount,
      activePositionCount,
      ownerCount: ownerWeights.size,
      totalWeightRaw: totalWeight.toString(),
      allocatedRaw: allocation.allocatedTotal.toString(),
      unallocatedRaw: allocation.unallocated.toString(),
      poolMintEvents: poolMintStats.transferCount,
      mintTransactionCount: mintTxHashes.length,
      poolMintCacheHit: poolMintStats.cacheHit,
      poolMintCachePath: poolMintStats.cachePath,
    },
    unallocated: allocation.unallocated,
  };
}
