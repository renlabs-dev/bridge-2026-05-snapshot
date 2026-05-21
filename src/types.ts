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

export interface LockTokenContract {
  getAllDepositIds(overrides?: CallOverrides): Promise<bigint[]>;
  getDepositDetails(id: bigint, overrides?: CallOverrides): Promise<Result>;
}

// Provenance row attached to a credited recipient -- how the credit reached them
// (direct holding, a Uniswap V3/V4 position, a V4 claim balance, or a lock-token
// withdrawal). Carried through the pipeline so contract-custody evidence can show
// where a custodied recipient's balance came from. Field sets vary by `kind`;
// these rows are serialized verbatim into the custody output, so construction
// order is significant. `recipient`/`tokenId` may be null on zero-amount V4
// position rows (filtered before use).
export interface SourceRow {
  kind: string;
  recipient?: string | null;
  address?: string;
  amountRaw?: string;
  taintRaw?: string;
  tokenId?: string | null;
  pool?: string;
  poolManager?: string;
  poolId?: string;
  ownerSource?: string;
  sender?: string;
  salt?: string;
  torusWeightRaw?: string;
  liquidityRaw?: string;
  tickLower?: number;
  tickUpper?: number;
  claimAmountRaw?: string;
  contract?: string;
  lockId?: string;
  withdrawalAddress?: string;
  unlockTime?: string;
}

// address -> the provenance rows that explain its credit.
export type CreditSources = Map<string, SourceRow[]>;

// getCode-based classification of a final recipient at the snapshot block.
export interface Classification {
  address: string;
  codeHash: string | null;
  codeLength: number;
  isEip7702Delegation: boolean;
  isContract: boolean;
}

// A smart-contract recipient with no supported resolver: its balance must be
// claimed manually (OpenTimestamps), so it is excluded from the Merkle set and
// listed as custody evidence instead.
export interface CustodyRow {
  address: string;
  amount: string;
  amountRaw: string;
  taintAmount: string;
  taintAmountRaw: string;
  reason: string;
  codeHash: string | null;
  codeLength: number;
  sources: SourceRow[];
}

export interface ResolverContext {
  address: string;
  amount: bigint;
  taint: bigint;
  sources: SourceRow[];
  classification: Classification;
}

export interface ResolvedRow {
  recipient: string;
  amountRaw?: string;
  amount?: bigint | string;
  taintRaw?: string;
  taint?: bigint | string;
  source?: SourceRow;
}

// A contract resolver maps a contract recipient to the real underlying recipients
// (must conserve amount + taint). Returns null when it does not apply.
export type Resolver = (context: ResolverContext) => Promise<ResolvedRow[] | null>;
