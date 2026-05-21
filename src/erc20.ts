// Reconstruct old-Base-TORUS holder balances at the snapshot block by replaying
// every Transfer log from scratch: credit the recipient, debit the sender, and
// track mints (from = 0) and burns (to = 0) separately. The caller asserts the
// reconstructed supply equals the on-chain totalSupply at the snapshot block, so
// a missing or extra log can't slip through unnoticed.

import { ethers } from "ethers";
import type { ScanOptions } from "./config.ts";
import { ERC20_ABI, ZERO_ADDRESS } from "./constants.ts";
import { type AmountMap, addToMap, subtractFromMap, sumMap } from "./maps.ts";
import type { ScanStats } from "./snapshotLogs.ts";
import { scanTransferLogs } from "./snapshotLogs.ts";
import type { Erc20Contract, LogEntry } from "./types.ts";

export interface TokenMetadata {
  name: string;
  symbol: string;
  decimals: number;
  totalSupply: bigint;
}

export async function readTokenMetadata({
  provider,
  tokenAddress,
  snapshotBlock,
}: {
  provider: ethers.Provider;
  tokenAddress: string;
  snapshotBlock: number;
}): Promise<TokenMetadata> {
  const token = new ethers.Contract(tokenAddress, ERC20_ABI, provider) as unknown as Erc20Contract;
  const [name, symbol, decimalsRaw, totalSupply] = await Promise.all([
    token.name({ blockTag: snapshotBlock }),
    token.symbol({ blockTag: snapshotBlock }),
    token.decimals({ blockTag: snapshotBlock }),
    token.totalSupply({ blockTag: snapshotBlock }),
  ]);

  return {
    name,
    symbol,
    decimals: Number(decimalsRaw),
    totalSupply,
  };
}

export interface ReconstructResult {
  balances: AmountMap;
  minted: bigint;
  burned: bigint;
  reconstructedSupply: bigint;
  logs: LogEntry[];
  stats: ScanStats;
}

export async function reconstructTransfers({
  tokenAddress,
  fromBlock,
  snapshotBlock,
  scanOptions,
}: {
  tokenAddress: string;
  fromBlock: number;
  snapshotBlock: number;
  scanOptions: ScanOptions;
}): Promise<ReconstructResult> {
  const iface = new ethers.Interface(ERC20_ABI);
  const balances: AmountMap = new Map();
  let minted = 0n;
  let burned = 0n;

  const stats = await scanTransferLogs(
    tokenAddress,
    fromBlock,
    snapshotBlock,
    scanOptions,
    (log) => {
      const parsed = iface.parseLog(log);
      if (!parsed) {
        throw new Error("Failed to parse Transfer log");
      }
      const from = ethers.getAddress(parsed.args.from);
      const to = ethers.getAddress(parsed.args.to);
      const amount: bigint = parsed.args.value;

      if (from === ZERO_ADDRESS) minted += amount;
      else subtractFromMap(balances, from, amount, "old-token balance");

      if (to === ZERO_ADDRESS) burned += amount;
      else addToMap(balances, to, amount);
    },
  );

  return {
    balances,
    minted,
    burned,
    reconstructedSupply: sumMap(balances),
    logs: stats.logs,
    stats,
  };
}
