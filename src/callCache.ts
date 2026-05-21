// Persistent cache for on-chain reads, so the snapshot can be reproduced fully
// offline (no archive RPC).
//
// snapshotLogs already caches eth_getLogs; this covers everything else the
// generator reads -- eth_call (token0/slot0/positions/getPositionInfo/
// getFeeGrowthInside/ownerOf/decimals/...) and getTransactionReceipt. ethers
// routes every built-in operation through AbstractProvider._perform, so caching
// that single chokepoint captures all of them, keyed by the exact request.
//
//   - record mode (delegate set): cache-or-fetch, writing each miss to disk.
//   - replay mode (delegate null): serve from cache, throw on any miss -- this is
//     what `verify` uses to re-derive the snapshot with zero network access.
//
// getLogs is passed straight through to the delegate (and is unreachable in
// replay mode, since snapshotLogs serves it from its own committed cache).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AbstractProvider, Network, type PerformActionRequest } from "ethers";

const BASE_CHAIN_ID = 8453;

// Minimal shape of the delegated provider -- only the _perform chokepoint.
export interface PerformDelegate {
  _perform<T = unknown>(req: PerformActionRequest): Promise<T>;
}

// Deterministic serialization (sorted keys, bigint -> hex) so the same logical
// request always maps to the same cache file, regardless of object key order.
function canonical(value: unknown): unknown {
  if (typeof value === "bigint") return `0x${value.toString(16)}`;
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonical((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

function canonicalKey(req: PerformActionRequest): string {
  return JSON.stringify(canonical(req));
}

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export class CachingProvider extends AbstractProvider {
  readonly #delegate: PerformDelegate | null;
  readonly #cacheDir: string;
  #hits = 0;
  #misses = 0;

  constructor(delegate: PerformDelegate | null, cacheDir: string) {
    // Static network: getNetwork() resolves to Base without any RPC, so replay
    // mode never needs the network either. cacheTimeout: -1 disables ethers'
    // built-in short-lived _perform cache so this disk cache is the only one --
    // every read is recorded, and replay never silently coalesces.
    super(BASE_CHAIN_ID, { cacheTimeout: -1 });
    this.#delegate = delegate;
    this.#cacheDir = cacheDir;
    if (delegate) fs.mkdirSync(cacheDir, { recursive: true });
  }

  get stats(): { hits: number; misses: number } {
    return { hits: this.#hits, misses: this.#misses };
  }

  async _detectNetwork(): Promise<Network> {
    return Network.from(BASE_CHAIN_ID);
  }

  async _perform<T = unknown>(req: PerformActionRequest): Promise<T> {
    if (req.method === "getLogs") {
      if (!this.#delegate) {
        throw new Error("CachingProvider: getLogs requested in offline mode (log cache miss?)");
      }
      return this.#delegate._perform<T>(req);
    }

    const key = canonicalKey(req);
    const file = path.join(this.#cacheDir, `${sha256Hex(key)}.json`);

    if (fs.existsSync(file)) {
      this.#hits += 1;
      const cached = JSON.parse(fs.readFileSync(file, "utf8")) as { result: T };
      return cached.result;
    }

    if (!this.#delegate) {
      throw new Error(`CachingProvider: offline cache miss for ${req.method} (key ${key})`);
    }

    this.#misses += 1;
    const result = await this.#delegate._perform<T>(req);
    fs.mkdirSync(this.#cacheDir, { recursive: true });
    fs.writeFileSync(
      file,
      `${JSON.stringify({ method: req.method, request: JSON.parse(key), result }, null, 2)}\n`,
    );
    return result;
  }
}
