import { ethers } from "ethers";
import { CachingProvider } from "./callCache.ts";
import { ZERO_ADDRESS } from "./constants.ts";
import { PINNED } from "./params.ts";
import { envBool, envNumber, envString } from "./utils.ts";

export interface ScanOptions {
  chunkSize: number;
  minChunkSize: number;
  maxChunkSize: number;
  concurrency: number;
  timeoutMs: number;
  retries: number;
  progressEnabled: boolean;
  cacheEnabled: boolean;
  cacheDir: string;
}

export interface SnapshotConfig {
  sourceToken: string;
  attacker: string;
  teamBurnWallet: string;
  snapshotBlock: number;
  fromBlock: number;
  infectedCleanDustThreshold: bigint;
  productionDustThreshold: bigint;
  passthroughAddresses: Set<string>;
  univ3Pools: Set<string>;
  univ3PositionManager: string;
  univ4PoolManager: string;
  univ4PositionManager: string;
  univ4StateView: string;
  callConcurrency: number;
  outputDir: string;
  outputBasename: string;
  progressEnabled: boolean;
  scanOptions: ScanOptions;
}

function requireBaseRpcUrl(): string {
  if (!process.env.BASE_MAINNET_RPC_URL) {
    throw new Error("Missing BASE_MAINNET_RPC_URL");
  }
  return process.env.BASE_MAINNET_RPC_URL;
}

function normalizeAddress(value: string): string {
  if (!ethers.isAddress(value) || value === ZERO_ADDRESS) {
    throw new Error(`Invalid pinned address: ${value}`);
  }
  return ethers.getAddress(value);
}

function normalizeAddressSet(values: string[]): Set<string> {
  const set = new Set<string>();
  for (const value of values) {
    set.add(normalizeAddress(value));
  }
  return set;
}

// Output-determining parameters come from the pinned source of truth (params.ts),
// not the environment. Only infra knobs (RPC, chunking, concurrency, cache,
// progress, output paths) are read from .env -- none of them change the output.
export function loadConfig({ decimals }: { decimals: number }): SnapshotConfig {
  const univ3Pools = normalizeAddressSet(PINNED.univ3Pools);
  const dexPools = normalizeAddressSet(PINNED.dexPoolAddresses);
  const dexInfrastructure = normalizeAddressSet(PINNED.dexInfrastructureAddresses);
  const v4PoolManager = normalizeAddress(PINNED.univ4PoolManager);

  return {
    sourceToken: normalizeAddress(PINNED.sourceToken),
    attacker: normalizeAddress(PINNED.attacker),
    teamBurnWallet: normalizeAddress(PINNED.teamBurnWallet),
    snapshotBlock: PINNED.snapshotBlock,
    fromBlock: PINNED.fromBlock,
    infectedCleanDustThreshold: ethers.parseUnits(PINNED.infectedCleanDustThreshold, decimals),
    productionDustThreshold: ethers.parseUnits(PINNED.prodMigrationDustThreshold, decimals),
    passthroughAddresses: new Set([
      ...univ3Pools,
      ...dexPools,
      ...dexInfrastructure,
      v4PoolManager,
    ]),
    univ3Pools,
    univ3PositionManager: normalizeAddress(PINNED.univ3PositionManager),
    univ4PoolManager: v4PoolManager,
    univ4PositionManager: normalizeAddress(PINNED.univ4PositionManager),
    univ4StateView: normalizeAddress(PINNED.univ4StateView),
    callConcurrency: envNumber("SNAPSHOT_CONTRACT_CHECK_CONCURRENCY", 8),
    outputDir: envString("SNAPSHOT_OUTPUT_DIR", "data/migration-snapshot"),
    outputBasename: envString("SNAPSHOT_OUTPUT_BASENAME", "torus-migration-snapshot"),
    progressEnabled: envBool("SNAPSHOT_PROGRESS", true),
    scanOptions: {
      chunkSize: envNumber("SNAPSHOT_LOG_CHUNK", 250000),
      minChunkSize: envNumber("SNAPSHOT_LOG_MIN_CHUNK", 5000),
      maxChunkSize: envNumber("SNAPSHOT_LOG_MAX_CHUNK", 1000000),
      concurrency: envNumber("SNAPSHOT_LOG_CONCURRENCY", 6),
      timeoutMs: envNumber("SNAPSHOT_LOG_TIMEOUT_MS", 120000),
      retries: envNumber("SNAPSHOT_LOG_RETRIES", 3),
      progressEnabled: envBool("SNAPSHOT_PROGRESS", true),
      cacheEnabled: envBool("SNAPSHOT_LOG_CACHE", true),
      cacheDir: envString("SNAPSHOT_LOG_CACHE_DIR", "data/log-cache"),
    },
  };
}

export function createBaseProvider(): ethers.JsonRpcProvider {
  return new ethers.JsonRpcProvider(
    requireBaseRpcUrl(),
    { name: "base", chainId: 8453 },
    { batchMaxCount: 1 },
  );
}

// Record-mode provider: a real Base RPC behind a CachingProvider that persists
// every eth_call / receipt to data/call-cache. After a run the cache + the log
// cache together let `verify` reproduce the snapshot offline.
export function createCachingBaseProvider(): CachingProvider {
  return new CachingProvider(
    createBaseProvider(),
    envString("SNAPSHOT_CALL_CACHE_DIR", "data/call-cache"),
  );
}
