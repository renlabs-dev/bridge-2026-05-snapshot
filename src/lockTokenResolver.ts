// A contract resolver for liquidity-lock contracts that custody Uniswap V3
// position NFTs. When a final recipient is such a lock contract, its credit
// (which arrived entirely as uniswap-v3-position sources) is re-attributed to
// each deposit's on-chain withdrawalAddress -- the human who locked the LP --
// instead of being stranded in the lock contract as custody. Taint follows the
// funds pro-rata. Conservation of the credit amount across the V3 sources is
// asserted before any re-attribution.
import { ethers } from "ethers";
import { LOCK_TOKEN_ABI } from "./constants.ts";
import { allocateProRata, sumMap } from "./maps.ts";
import type { LockTokenContract, ResolvedRow, Resolver, SourceRow } from "./types.ts";
import { mapWithConcurrency } from "./utils.ts";

interface LockRow {
  lockId: string;
  tokenId: string;
  withdrawalAddress: string;
  unlockTime: string;
}

// All sources must be uniswap-v3-position rows carrying a tokenId; otherwise this
// resolver does not apply (returns null).
function uniswapV3PositionSources(sources: SourceRow[]): SourceRow[] | null {
  const rows = sources.filter((source) => source.kind === "uniswap-v3-position" && source.tokenId);
  return rows.length === sources.length ? rows : null;
}

function tokenAmountMap(sources: SourceRow[]): Map<string, bigint> {
  const amounts = new Map<string, bigint>();
  for (const source of sources) {
    const tokenId = source.tokenId ?? "";
    amounts.set(tokenId, (amounts.get(tokenId) ?? 0n) + BigInt(source.amountRaw ?? 0));
  }
  return amounts;
}

function indexedSourceAmountMap(sources: SourceRow[]): Map<string, bigint> {
  return new Map(sources.map((source, index) => [index.toString(), BigInt(source.amountRaw ?? 0)]));
}

export function createLockTokenResolver({
  provider,
  snapshotBlock,
  positionManagerAddress,
  callConcurrency,
}: {
  provider: ethers.Provider;
  snapshotBlock: number;
  positionManagerAddress: string;
  callConcurrency: number;
}): Resolver {
  const cache = new Map<string, Map<string, LockRow> | null>();
  const positionManager = ethers.getAddress(positionManagerAddress);

  async function lockRows(address: string): Promise<Map<string, LockRow> | null> {
    const key = ethers.getAddress(address).toLowerCase();
    const cached = cache.get(key);
    if (cached !== undefined) return cached;

    const contract = new ethers.Contract(
      address,
      LOCK_TOKEN_ABI,
      provider,
    ) as unknown as LockTokenContract;
    let depositIds: bigint[];
    try {
      depositIds = await contract.getAllDepositIds({ blockTag: snapshotBlock });
    } catch (_error) {
      cache.set(key, null);
      return null;
    }

    const rows = new Map<string, LockRow>();
    await mapWithConcurrency([...depositIds], callConcurrency, async (depositId) => {
      let details: ethers.Result;
      try {
        details = await contract.getDepositDetails(depositId, { blockTag: snapshotBlock });
      } catch (_error) {
        return;
      }

      const tokenAddress = ethers.getAddress(details[0]);
      const tokenId = BigInt(details[5]).toString();
      const isNft = Boolean(details[6]);
      const withdrawn = Boolean(details[4]);
      if (!isNft || withdrawn || tokenAddress.toLowerCase() !== positionManager.toLowerCase()) {
        return;
      }

      rows.set(tokenId, {
        lockId: BigInt(depositId).toString(),
        tokenId,
        withdrawalAddress: ethers.getAddress(details[1]),
        unlockTime: BigInt(details[3]).toString(),
      });
    });

    cache.set(key, rows);
    return rows;
  }

  return async function resolveLockToken({
    address,
    amount,
    taint,
    sources,
  }): Promise<ResolvedRow[] | null> {
    const positionSources = uniswapV3PositionSources(sources);
    if (!positionSources) return null;

    const amounts = tokenAmountMap(positionSources);
    if (sumMap(amounts) !== amount) {
      throw new Error(`Uniswap V3 source amounts do not sum to ${address} credit`);
    }

    const rows = await lockRows(address);
    if (!rows) return null;

    const taintBySourceIndex = allocateProRata(
      taint,
      indexedSourceAmountMap(positionSources),
      amount,
    ).allocations;
    const resolved: ResolvedRow[] = [];
    for (const [index, source] of positionSources.entries()) {
      const lock = rows.get(source.tokenId ?? "");
      if (!lock) return null;
      resolved.push({
        recipient: lock.withdrawalAddress,
        amountRaw: BigInt(source.amountRaw ?? 0).toString(),
        taintRaw: (taintBySourceIndex.get(index.toString()) ?? 0n).toString(),
        source: {
          kind: "lock-token-withdrawal",
          contract: ethers.getAddress(address),
          lockId: lock.lockId,
          tokenId: lock.tokenId,
          withdrawalAddress: lock.withdrawalAddress,
          unlockTime: lock.unlockTime,
          amountRaw: source.amountRaw,
        },
      });
    }

    return resolved;
  };
}
