import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ethers } from "ethers";
import type { ScanOptions } from "./config.ts";
import { scanEventLogs, sortLogs } from "./snapshotLogs.ts";
import type { LogEntry } from "./types.ts";

function makeLog(blockNumber: number, index: number): LogEntry {
  return {
    address: "0x",
    blockNumber,
    transactionHash: "0x",
    transactionIndex: 0,
    index,
    data: "0x",
    topics: [],
  };
}

test("sortLogs orders by blockNumber then log index", () => {
  const logs = [makeLog(2, 0), makeLog(1, 5), makeLog(1, 1), makeLog(2, 0)];
  sortLogs(logs);
  expect(logs.map((l) => [l.blockNumber, l.index])).toEqual([
    [1, 1],
    [1, 5],
    [2, 0],
    [2, 0],
  ]);
});

const TMP: string[] = [];
afterEach(() => {
  for (const dir of TMP.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

test("scanEventLogs serves a cache hit offline (no provider) and replays logs sorted", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "snaplogs-"));
  TMP.push(dir);
  const address = ethers.getAddress("0x000000000000000000000000000000000000dead");
  const topics = ["0xtopic"];
  const from = 100;
  const to = 200;
  const label = "transfer-logs";
  const cacheLogs = [makeLog(150, 2), makeLog(120, 0)];
  const cacheFile = path.join(dir, `${address.toLowerCase()}-${from}-${to}-${label}.json`);
  fs.writeFileSync(
    cacheFile,
    JSON.stringify({
      address,
      fromBlock: from,
      toBlock: to,
      topics,
      logCount: cacheLogs.length,
      logs: cacheLogs,
    }),
  );

  const options: ScanOptions = {
    chunkSize: 1000,
    minChunkSize: 1000,
    maxChunkSize: 1000,
    concurrency: 1,
    timeoutMs: 1000,
    retries: 1,
    progressEnabled: false,
    cacheEnabled: true,
    cacheDir: dir,
  };
  const seen: number[] = [];
  // No setProvider() call: a cache hit must not touch the network.
  const stats = await scanEventLogs(address, topics, label, from, to, options, (log) => {
    seen.push(log.blockNumber);
  });
  expect(stats.cacheHit).toBe(true);
  expect(stats.transferCount).toBe(2);
  expect(seen).toEqual([120, 150]);
});
