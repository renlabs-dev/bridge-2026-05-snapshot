import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";
import type { ScanOptions } from "./config.ts";
import { TRANSFER_TOPIC } from "./constants.ts";
import type { LogEntry } from "./types.ts";
import { progress } from "./utils.ts";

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

export async function requireBaseMainnet(): Promise<void> {
  const network = await requireProvider().getNetwork();
  if (network.chainId !== 8453n) {
    throw new Error(`Expected Base mainnet chain id 8453, got ${network.chainId}`);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getLogsWithRetry(
  filter: ethers.Filter,
  timeoutMs: number,
  attempts: number,
): Promise<ethers.Log[]> {
  const p = requireProvider();
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await Promise.race([
        p.getLogs(filter),
        sleep(timeoutMs).then((): never => {
          throw new Error(`Timed out fetching logs for ${filter.fromBlock}-${filter.toBlock}`);
        }),
      ]);
    } catch (error) {
      lastError = error;
      if (attempt < attempts) {
        await sleep(1000 * attempt);
      }
    }
  }
  throw lastError;
}

interface AdaptiveResult {
  logs: LogEntry[];
  rangeCount: number;
  splitCount: number;
}

async function getLogsAdaptive(
  address: string,
  topics: (string | null)[],
  fromBlock: number,
  toBlock: number,
  timeoutMs: number,
  retries: number,
  progressEnabled: boolean,
): Promise<AdaptiveResult> {
  const filter: ethers.Filter = {
    address,
    topics,
    fromBlock,
    toBlock,
  };

  try {
    const logs = await getLogsWithRetry(filter, timeoutMs, retries);
    return {
      logs: logs.map(compactLog),
      rangeCount: 1,
      splitCount: 0,
    };
  } catch (error) {
    if (fromBlock >= toBlock) {
      throw error;
    }

    const mid = Math.floor((fromBlock + toBlock) / 2);
    progress(progressEnabled, `Splitting slow/error range ${fromBlock}-${toBlock} at ${mid}`);
    const left = await getLogsAdaptive(
      address,
      topics,
      fromBlock,
      mid,
      timeoutMs,
      retries,
      progressEnabled,
    );
    const right = await getLogsAdaptive(
      address,
      topics,
      mid + 1,
      toBlock,
      timeoutMs,
      retries,
      progressEnabled,
    );
    return {
      logs: left.logs.concat(right.logs),
      rangeCount: left.rangeCount + right.rangeCount,
      splitCount: left.splitCount + right.splitCount + 1,
    };
  }
}

function compactLog(log: ethers.Log): LogEntry {
  return {
    address: ethers.getAddress(log.address),
    blockNumber: Number(log.blockNumber),
    transactionHash: log.transactionHash,
    transactionIndex: Number(log.transactionIndex || 0),
    index: Number(log.index ?? 0),
    data: log.data,
    topics: [...log.topics],
  };
}

export function sortLogs(logs: LogEntry[]): void {
  logs.sort((a, b) => {
    if (a.blockNumber !== b.blockNumber) {
      return a.blockNumber - b.blockNumber;
    }
    return (a.index ?? 0) - (b.index ?? 0);
  });
}

function logCachePath(
  cacheDir: string,
  address: string,
  fromBlock: number,
  toBlock: number,
  cacheLabel: string,
): string {
  const normalized = ethers.getAddress(address).toLowerCase();
  return path.join(cacheDir, `${normalized}-${fromBlock}-${toBlock}-${cacheLabel}.json`);
}

function readCachedLogs(
  cacheDir: string,
  address: string,
  topics: (string | null)[],
  fromBlock: number,
  toBlock: number,
  cacheLabel: string,
  progressEnabled: boolean,
): { cachePath: string; logs: LogEntry[] | null } {
  const cachePath = logCachePath(cacheDir, address, fromBlock, toBlock, cacheLabel);
  if (!fs.existsSync(cachePath)) {
    return { cachePath, logs: null };
  }

  progress(progressEnabled, `Loading cached ${cacheLabel} logs from ${cachePath}...`);
  const payload = JSON.parse(fs.readFileSync(cachePath, "utf8"));
  const payloadTopics = payload.topics || (payload.topic ? [payload.topic] : null);
  if (
    payload.address?.toLowerCase() !== ethers.getAddress(address).toLowerCase() ||
    payload.fromBlock !== fromBlock ||
    payload.toBlock !== toBlock ||
    JSON.stringify(payloadTopics) !== JSON.stringify(topics)
  ) {
    throw new Error(`Invalid log cache metadata in ${cachePath}`);
  }
  return { cachePath, logs: payload.logs };
}

function writeCachedLogs(
  cacheDir: string,
  address: string,
  topics: (string | null)[],
  fromBlock: number,
  toBlock: number,
  cacheLabel: string,
  logs: LogEntry[],
  progressEnabled: boolean,
): string {
  fs.mkdirSync(cacheDir, { recursive: true });
  const cachePath = logCachePath(cacheDir, address, fromBlock, toBlock, cacheLabel);
  progress(progressEnabled, `Writing cached ${cacheLabel} logs to ${cachePath}...`);
  fs.writeFileSync(
    cachePath,
    JSON.stringify(
      {
        address: ethers.getAddress(address),
        fromBlock,
        toBlock,
        topics,
        logCount: logs.length,
        cachedAt: new Date().toISOString(),
        logs,
      },
      null,
      2,
    ),
  );
  return cachePath;
}

export interface ScanStats {
  transferCount: number;
  chunkCount: number;
  adaptiveSplitCount: number;
  cacheEnabled: boolean;
  cacheHit: boolean;
  cachePath: string | null;
  logs: LogEntry[];
}

export async function scanEventLogs(
  address: string,
  topics: (string | null)[],
  cacheLabel: string,
  fromBlock: number,
  toBlock: number,
  options: ScanOptions,
  onLog: (log: LogEntry) => void,
): Promise<ScanStats> {
  const {
    chunkSize,
    minChunkSize,
    maxChunkSize,
    concurrency,
    timeoutMs,
    retries,
    progressEnabled,
    cacheEnabled,
    cacheDir,
  } = options;
  const normalized = ethers.getAddress(address);
  let transferCount = 0;
  let chunkCount = 0;
  let adaptiveSplitCount = 0;
  let cachePath: string | null = null;
  let cacheHit = false;
  let logs: LogEntry[] | undefined;

  if (cacheEnabled) {
    const cached = readCachedLogs(
      cacheDir,
      normalized,
      topics,
      fromBlock,
      toBlock,
      cacheLabel,
      progressEnabled,
    );
    cachePath = cached.cachePath;
    if (cached.logs) {
      cacheHit = true;
      logs = cached.logs;
    }
  }

  if (!logs) {
    const fetchedLogs: LogEntry[] = [];
    let nextStart = fromBlock;
    let currentChunkSize = Math.min(Math.max(chunkSize, minChunkSize), maxChunkSize);
    let sparseSuccessCount = 0;

    function claimRange(): { start: number; end: number; requestedChunkSize: number } | null {
      if (nextStart > toBlock) {
        return null;
      }

      const start = nextStart;
      const end = Math.min(start + currentChunkSize - 1, toBlock);
      nextStart = end + 1;
      return { start, end, requestedChunkSize: currentChunkSize };
    }

    async function worker(): Promise<void> {
      while (true) {
        const range = claimRange();
        if (!range) {
          return;
        }

        progress(progressEnabled, `Fetching ${cacheLabel} logs ${range.start}-${range.end}...`);
        const startedAt = Date.now();
        const result = await getLogsAdaptive(
          normalized,
          topics,
          range.start,
          range.end,
          timeoutMs,
          retries,
          progressEnabled,
        );
        const elapsedMs = Date.now() - startedAt;
        for (const log of result.logs) {
          fetchedLogs.push(log);
        }
        chunkCount += result.rangeCount;
        adaptiveSplitCount += result.splitCount;

        progress(
          progressEnabled,
          `Fetched ${result.logs.length} ${cacheLabel} logs for ${range.start}-${range.end} in ${elapsedMs}ms`,
        );

        if (result.splitCount > 0) {
          currentChunkSize = Math.max(minChunkSize, Math.floor(currentChunkSize / 2));
          sparseSuccessCount = 0;
        } else if (elapsedMs < timeoutMs / 3 && result.logs.length < 5000) {
          sparseSuccessCount += 1;
          if (sparseSuccessCount >= 3 && currentChunkSize < maxChunkSize) {
            currentChunkSize = Math.min(maxChunkSize, currentChunkSize * 2);
            sparseSuccessCount = 0;
            progress(progressEnabled, `Increasing Transfer log chunk size to ${currentChunkSize}`);
          }
        } else {
          sparseSuccessCount = 0;
        }
      }
    }

    const workerCount = Math.min(
      Math.max(concurrency, 1),
      Math.ceil((toBlock - fromBlock + 1) / minChunkSize),
    );
    const workers: Promise<void>[] = [];
    for (let i = 0; i < workerCount; i += 1) {
      workers.push(worker());
    }
    await Promise.all(workers);
    logs = fetchedLogs;
    sortLogs(logs);

    if (cacheEnabled) {
      cachePath = writeCachedLogs(
        cacheDir,
        normalized,
        topics,
        fromBlock,
        toBlock,
        cacheLabel,
        logs,
        progressEnabled,
      );
    }
  } else {
    sortLogs(logs);
  }

  for (const log of logs) {
    onLog(log);
    transferCount += 1;
  }

  return {
    transferCount,
    chunkCount,
    adaptiveSplitCount,
    cacheEnabled,
    cacheHit,
    cachePath,
    logs,
  };
}

export async function scanTransferLogs(
  address: string,
  fromBlock: number,
  toBlock: number,
  options: ScanOptions,
  onLog: (log: LogEntry) => void,
): Promise<ScanStats> {
  return scanEventLogs(
    address,
    [TRANSFER_TOPIC],
    "transfer-logs",
    fromBlock,
    toBlock,
    options,
    onLog,
  );
}
