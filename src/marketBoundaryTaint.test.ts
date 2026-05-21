// Review-report generator (manual inspection, not a hard invariant): for each
// claimable recipient that still holds attacker-origin taint acquired across a
// market boundary, emit a traceable row. Recipients who returned tokens to the
// attacker are split out. Reads the committed log cache + the production claim
// output; skips if either is absent.

import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";
import { loadConfig } from "./config.ts";
import { ERC20_ABI, ZERO_ADDRESS } from "./constants.ts";
import { min } from "./maps.ts";
import type { AddressAmount } from "./migration.ts";
import type { LogEntry } from "./types.ts";

const LOG_CACHE_CANDIDATES = ["pinned/log-cache", "data/log-cache"];
const PROD_OUTPUT_CANDIDATES = [
  "pinned/output/torus-migration-snapshot.prod.migration.json",
  "data/migration-snapshot/torus-migration-snapshot.prod.migration.json",
];
const REVIEW_OUTPUT_PATH =
  "data/migration-snapshot/torus-migration-snapshot.market-taint-review.json";

function firstExisting(candidates: string[]): string | null {
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function readJson<T>(filePath: string): T {
  return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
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

function pushMapArray<T>(map: Map<string, T[]>, key: string, row: T): void {
  const rows = map.get(key) ?? [];
  rows.push(row);
  map.set(key, rows);
}

function claimMap(rows: AddressAmount[]): Map<string, bigint> {
  return new Map(
    rows.map((row) => [
      ethers.getAddress(row.address).toLowerCase(),
      ethers.parseUnits(row.amount, 18),
    ]),
  );
}

interface TaintEvent {
  blockNumber: number;
  transactionHash: string;
  from: string;
  to: string;
  amountRaw: string;
  movedTaintRaw: string;
  sourceType: string;
}

interface TransferStats {
  transferCount: number;
  firstTokenTransferBlock: number;
  lastTokenTransferBlock: number;
}

interface ReviewRow {
  address: string;
  claimAmountRaw: string;
  retainedTaintRaw: string;
  taintEventCount: number;
  firstTaintEvent: TaintEvent | null;
  lastTaintEvent: TaintEvent | null;
  recipientCodeStatus: string;
  recipientTransferStats: TransferStats | null;
  returnedToAttackerRaw?: string;
}

const config = loadConfig({ decimals: 18 });
const transferCacheName = `${ethers.getAddress(config.sourceToken).toLowerCase()}-${config.fromBlock}-${config.snapshotBlock}-transfer-logs.json`;
const transferCachePath = firstExisting(
  LOG_CACHE_CANDIDATES.map((dir) => path.join(dir, transferCacheName)),
);
const prodOutputPath = firstExisting(PROD_OUTPUT_CANDIDATES);
const runTest = transferCachePath && prodOutputPath ? test : test.skip;

runTest(
  "report claimable market-boundary retained taint for manual review",
  () => {
    const transferLogs = readJson<{ logs: LogEntry[] }>(transferCachePath as string).logs;
    const claims = claimMap(readJson<AddressAmount[]>(prodOutputPath as string));
    const iface = new ethers.Interface(ERC20_ABI);

    const taint = new Map<string, bigint>();
    const infected = new Set<string>([ethers.getAddress(config.attacker)]);
    const taintEvents = new Map<string, TaintEvent[]>();
    const returnedToAttacker = new Map<string, bigint>();
    const transferStats = new Map<string, TransferStats>();
    const poolAddresses = new Set(
      [...config.univ3Pools, config.univ4PoolManager].map((address) =>
        ethers.getAddress(address).toLowerCase(),
      ),
    );

    const sourceType = (address: string): string =>
      poolAddresses.has(address.toLowerCase()) ? "pool" : "intermediary-or-direct";

    const updateTransferStats = (address: string, log: LogEntry): void => {
      const key = ethers.getAddress(address).toLowerCase();
      const stats = transferStats.get(key) ?? {
        transferCount: 0,
        firstTokenTransferBlock: log.blockNumber,
        lastTokenTransferBlock: log.blockNumber,
      };
      stats.transferCount += 1;
      stats.lastTokenTransferBlock = log.blockNumber;
      transferStats.set(key, stats);
    };

    for (const log of sortedLogs(transferLogs)) {
      const parsed = iface.parseLog(log);
      if (!parsed) continue;
      const from = ethers.getAddress(parsed.args.from);
      const to = ethers.getAddress(parsed.args.to);
      const amount = parsed.args.value as bigint;
      const fromTaint = taint.get(from) ?? 0n;
      const movedTaint = from === ZERO_ADDRESS ? 0n : min(fromTaint, amount);
      const fromWasInfected = infected.has(from);

      updateTransferStats(from, log);
      updateTransferStats(to, log);

      if (movedTaint > 0n && to !== ZERO_ADDRESS) {
        pushMapArray(taintEvents, to.toLowerCase(), {
          blockNumber: log.blockNumber,
          transactionHash: log.transactionHash,
          from,
          to,
          amountRaw: amount.toString(),
          movedTaintRaw: movedTaint.toString(),
          sourceType: sourceType(from),
        });
      }

      if (to === config.attacker && from !== config.attacker && from !== ZERO_ADDRESS) {
        addToMap(returnedToAttacker, from.toLowerCase(), amount);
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

    const rows: ReviewRow[] = [];
    const excludedReturnedRows: ReviewRow[] = [];
    const returnedRowsSeen = new Set<string>();
    for (const [address, retainedTaint] of taint.entries()) {
      const key = ethers.getAddress(address).toLowerCase();
      const claimAmount = claims.get(key);
      if (retainedTaint === 0n || claimAmount === undefined || infected.has(address)) continue;

      const events = taintEvents.get(key) ?? [];
      const row: ReviewRow = {
        address: ethers.getAddress(address),
        claimAmountRaw: claimAmount.toString(),
        retainedTaintRaw: retainedTaint.toString(),
        taintEventCount: events.length,
        firstTaintEvent: events[0] ?? null,
        lastTaintEvent: events[events.length - 1] ?? null,
        recipientCodeStatus:
          "claimable recipient; no unsupported Base contract bytecode in snapshot output",
        recipientTransferStats: transferStats.get(key) ?? null,
      };

      const returned = returnedToAttacker.get(key);
      if (returned !== undefined) {
        excludedReturnedRows.push({ ...row, returnedToAttackerRaw: returned.toString() });
        returnedRowsSeen.add(key);
      } else {
        rows.push(row);
      }
    }

    for (const [key, returnedAmount] of returnedToAttacker.entries()) {
      const claimAmount = claims.get(key);
      if (claimAmount === undefined || returnedRowsSeen.has(key)) continue;
      const retainedTaint = taint.get(ethers.getAddress(key)) ?? 0n;
      const events = taintEvents.get(key) ?? [];
      excludedReturnedRows.push({
        address: ethers.getAddress(key),
        claimAmountRaw: claimAmount.toString(),
        retainedTaintRaw: retainedTaint.toString(),
        taintEventCount: events.length,
        firstTaintEvent: events[0] ?? null,
        lastTaintEvent: events.at(-1) ?? null,
        recipientCodeStatus:
          "claimable recipient; no unsupported Base contract bytecode in snapshot output",
        recipientTransferStats: transferStats.get(key) ?? null,
        returnedToAttackerRaw: returnedAmount.toString(),
      });
    }

    rows.sort((a, b) => {
      const taintA = BigInt(a.retainedTaintRaw);
      const taintB = BigInt(b.retainedTaintRaw);
      if (taintA !== taintB) return taintA > taintB ? -1 : 1;
      return a.address.toLowerCase().localeCompare(b.address.toLowerCase());
    });

    const retainedTaintTotal = rows.reduce(
      (total, row) => total + BigInt(row.retainedTaintRaw),
      0n,
    );
    const excludedReturnedTaintTotal = excludedReturnedRows.reduce(
      (total, row) => total + BigInt(row.retainedTaintRaw),
      0n,
    );

    const output = {
      schema: "torus-market-boundary-taint-review-v1",
      sourceToken: config.sourceToken,
      snapshotBlock: config.snapshotBlock,
      retainedTaintTotal: ethers.formatUnits(retainedTaintTotal, 18),
      retainedTaintTotalRaw: retainedTaintTotal.toString(),
      recipientCount: rows.length,
      excludedReturnedRecipientCount: excludedReturnedRows.length,
      excludedReturnedTaintTotal: ethers.formatUnits(excludedReturnedTaintTotal, 18),
      excludedReturnedTaintTotalRaw: excludedReturnedTaintTotal.toString(),
      rows,
      excludedReturnedRows,
    };

    fs.mkdirSync(path.dirname(REVIEW_OUTPUT_PATH), { recursive: true });
    fs.writeFileSync(REVIEW_OUTPUT_PATH, `${JSON.stringify(output, null, 2)}\n`);

    console.log(`market-boundary retained taint recipients: ${rows.length}`);
    console.log(
      `market-boundary retained taint total: ${ethers.formatUnits(retainedTaintTotal, 18)} TORUS`,
    );
    console.log(`excluded returned-to-attacker recipients: ${excludedReturnedRows.length}`);

    expect(output.schema).toBe("torus-market-boundary-taint-review-v1");
  },
  120_000,
);
