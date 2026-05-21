// Invariant cross-check (independent of the main pipeline): replaying the token
// Transfer logs, no INFECTED (attacker-propagated) address ever supplied
// attacker-origin taint into a reviewed Uniswap LP position. Reads the committed
// log cache; skips if it is not present (e.g. before `git lfs pull`).

import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";
import { loadConfig } from "./config.ts";
import { ERC20_ABI, ZERO_ADDRESS } from "./constants.ts";
import { min } from "./maps.ts";
import type { LogEntry } from "./types.ts";

const LOG_CACHE_CANDIDATES = ["pinned/log-cache", "data/log-cache"];

function resolveLogCacheDir(
  sourceToken: string,
  fromBlock: number,
  toBlock: number,
): string | null {
  const transferFile = `${ethers.getAddress(sourceToken).toLowerCase()}-${fromBlock}-${toBlock}-transfer-logs.json`;
  for (const dir of LOG_CACHE_CANDIDATES) {
    if (fs.existsSync(path.join(dir, transferFile))) return dir;
  }
  return null;
}

function readCacheLogs(cacheDir: string, fileName: string): LogEntry[] {
  const cachePath = path.join(cacheDir, fileName);
  if (!fs.existsSync(cachePath)) {
    throw new Error(`Missing cache file ${cachePath}.`);
  }
  return JSON.parse(fs.readFileSync(cachePath, "utf8")).logs as LogEntry[];
}

function cacheFileName(address: string, fromBlock: number, toBlock: number, label: string): string {
  return `${ethers.getAddress(address).toLowerCase()}-${fromBlock}-${toBlock}-${label}.json`;
}

function readMatchingEventLogs(cacheDir: string, includes: string[]): LogEntry[] {
  return fs
    .readdirSync(cacheDir)
    .filter(
      (fileName) => fileName.endsWith(".json") && includes.every((part) => fileName.includes(part)),
    )
    .flatMap((fileName) => readCacheLogs(cacheDir, fileName));
}

function sortedLogs(logs: LogEntry[]): LogEntry[] {
  return [...logs].sort((a, b) => {
    if (a.blockNumber !== b.blockNumber) return a.blockNumber - b.blockNumber;
    return Number(a.index ?? 0) - Number(b.index ?? 0);
  });
}

function addToMap(map: Map<string, bigint>, key: string, amount: bigint): void {
  if (amount === 0n) return;
  map.set(key, (map.get(key) ?? 0n) + amount);
}

function subtractFromMap(map: Map<string, bigint>, key: string, amount: bigint): void {
  if (amount === 0n) return;
  const next = (map.get(key) ?? 0n) - amount;
  if (next < 0n) throw new Error(`negative taint for ${key}`);
  if (next === 0n) map.delete(key);
  else map.set(key, next);
}

interface TaintedLpInput {
  blockNumber: number;
  transactionHash: string;
  from: string;
  to: string;
  amountRaw: string;
  movedTaintRaw: string;
  fromWasInfected: boolean;
}

const config = loadConfig({ decimals: 18 });
const cacheDir = resolveLogCacheDir(config.sourceToken, config.fromBlock, config.snapshotBlock);
const runTest = cacheDir ? test : test.skip;

runTest(
  "attacker-origin TORUS was not supplied to reviewed LP positions by infected addresses",
  () => {
    const dir = cacheDir as string;
    const iface = new ethers.Interface(ERC20_ABI);

    const transferLogs = readCacheLogs(
      dir,
      cacheFileName(config.sourceToken, config.fromBlock, config.snapshotBlock, "transfer-logs"),
    );

    const lpAddTxs = new Set<string>();
    for (const pool of config.univ3Pools) {
      for (const log of readCacheLogs(
        dir,
        cacheFileName(pool, config.fromBlock, config.snapshotBlock, "univ3-pool-mint-logs"),
      )) {
        lpAddTxs.add(log.transactionHash);
      }
    }
    for (const log of readMatchingEventLogs(dir, ["univ4-modify-liquidity"])) {
      lpAddTxs.add(log.transactionHash);
    }

    const lpHolders = new Set(
      [...config.univ3Pools, config.univ4PoolManager].map((address) =>
        ethers.getAddress(address).toLowerCase(),
      ),
    );

    const taint = new Map<string, bigint>();
    const infected = new Set<string>([config.attacker]);
    const taintedLpInputs: TaintedLpInput[] = [];
    const infectedTaintedLpInputs: TaintedLpInput[] = [];

    for (const log of sortedLogs(transferLogs)) {
      const parsed = iface.parseLog(log);
      if (!parsed) continue;
      const from = ethers.getAddress(parsed.args.from);
      const to = ethers.getAddress(parsed.args.to);
      const amount = parsed.args.value as bigint;
      const fromTaint = taint.get(from) ?? 0n;
      const movedTaint = from === ZERO_ADDRESS ? 0n : min(fromTaint, amount);
      const fromWasInfected = infected.has(from);
      const isLpInput = lpAddTxs.has(log.transactionHash) && lpHolders.has(to.toLowerCase());

      if (isLpInput && movedTaint > 0n) {
        const row: TaintedLpInput = {
          blockNumber: log.blockNumber,
          transactionHash: log.transactionHash,
          from,
          to,
          amountRaw: amount.toString(),
          movedTaintRaw: movedTaint.toString(),
          fromWasInfected,
        };
        taintedLpInputs.push(row);
        if (fromWasInfected) infectedTaintedLpInputs.push(row);
      }

      if (from !== ZERO_ADDRESS) subtractFromMap(taint, from, movedTaint);
      if (to !== ZERO_ADDRESS) addToMap(taint, to, movedTaint);

      if (to === config.attacker && from !== config.attacker) {
        addToMap(taint, config.attacker, amount - movedTaint);
      }

      const shouldPropagateInfection =
        fromWasInfected &&
        movedTaint > 0n &&
        to !== ZERO_ADDRESS &&
        !config.passthroughAddresses.has(to) &&
        !infected.has(to);
      if (shouldPropagateInfection) infected.add(to);
    }

    console.log(`reviewed LP-add transactions: ${lpAddTxs.size}`);
    console.log(`tainted LP inputs from neutral sources: ${taintedLpInputs.length}`);
    console.log(`tainted LP inputs from infected sources: ${infectedTaintedLpInputs.length}`);

    expect(infectedTaintedLpInputs).toEqual([]);
  },
  // Full transfer-log replay over ~hundreds of thousands of logs.
  120_000,
);
