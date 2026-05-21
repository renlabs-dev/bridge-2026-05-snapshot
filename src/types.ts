import type { Result } from "ethers";

// Compacted on-chain log entry (the shape produced by the RPC log fetcher and
// consumed by the pure accounting modules). Mirrors snapshot-v2's compactLog.
export interface LogEntry {
  address: string;
  blockNumber: number;
  transactionHash: string;
  transactionIndex: number;
  index: number;
  data: string;
  topics: string[];
}

// Typed views over the ethers contracts we read. ethers' dynamic method access
// goes through an index signature, which under `noUncheckedIndexedAccess` types
// every method as `T | undefined` (uncallable). These named-property interfaces
// give the exact read surface a callable type instead. Tuple-returning view
// functions are typed as ethers `Result` (named + positional access).
export interface CallOverrides {
  blockTag?: number;
}

export interface OwnerOfContract {
  ownerOf(tokenId: bigint, overrides?: CallOverrides): Promise<string>;
}

export interface Erc20Contract {
  name(overrides?: CallOverrides): Promise<string>;
  symbol(overrides?: CallOverrides): Promise<string>;
  decimals(overrides?: CallOverrides): Promise<bigint>;
  totalSupply(overrides?: CallOverrides): Promise<bigint>;
}

export interface UniV3PoolContract {
  token0(overrides?: CallOverrides): Promise<string>;
  token1(overrides?: CallOverrides): Promise<string>;
  fee(overrides?: CallOverrides): Promise<bigint>;
  slot0(overrides?: CallOverrides): Promise<Result>;
}

export interface UniV3PositionManagerContract extends OwnerOfContract {
  positions(tokenId: bigint, overrides?: CallOverrides): Promise<Result>;
}

export interface UniV4StateViewContract {
  getSlot0(poolId: string, overrides?: CallOverrides): Promise<Result>;
  getPositionInfo(
    poolId: string,
    owner: string,
    tickLower: number,
    tickUpper: number,
    salt: string,
    overrides?: CallOverrides,
  ): Promise<Result>;
  getFeeGrowthInside(
    poolId: string,
    tickLower: number,
    tickUpper: number,
    overrides?: CallOverrides,
  ): Promise<Result>;
}
