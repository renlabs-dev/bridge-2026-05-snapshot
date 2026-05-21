import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PerformActionRequest } from "ethers";
import { CachingProvider, type PerformDelegate } from "./callCache.ts";

const TO = "0x000000000000000000000000000000000000dEaD";
const DATA = "0x12345678";

const TMP: string[] = [];
afterEach(() => {
  for (const dir of TMP.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "callcache-"));
  TMP.push(dir);
  return dir;
}

test("record mode caches an eth_call and serves the repeat from disk", async () => {
  const dir = tmpDir();
  const seen: PerformActionRequest[] = [];
  const delegate: PerformDelegate = {
    _perform: async <T>(req: PerformActionRequest): Promise<T> => {
      seen.push(req);
      return "0x2a" as T;
    },
  };
  const provider = new CachingProvider(delegate, dir);
  const first = await provider.call({ to: TO, data: DATA });
  const second = await provider.call({ to: TO, data: DATA });
  expect(first).toBe("0x2a");
  expect(second).toBe("0x2a");
  expect(seen.length).toBe(1); // second call served from cache, delegate not hit
  expect(provider.stats).toEqual({ hits: 1, misses: 1 });
});

test("replay mode serves cached calls and throws on a miss (no network)", async () => {
  const dir = tmpDir();
  const recorder = new CachingProvider({ _perform: async <T>(): Promise<T> => "0x2a" as T }, dir);
  await recorder.call({ to: TO, data: DATA });

  const replay = new CachingProvider(null, dir);
  expect(await replay.call({ to: TO, data: DATA })).toBe("0x2a");
  await expect(replay.call({ to: TO, data: "0x99999999" })).rejects.toThrow("offline cache miss");
});

test("getLogs is delegated, never cached, and unavailable offline", async () => {
  const dir = tmpDir();
  let logsCalls = 0;
  const delegate: PerformDelegate = {
    _perform: async <T>(req: PerformActionRequest): Promise<T> => {
      if (req.method === "getLogs") {
        logsCalls += 1;
        return [] as T;
      }
      return "0x" as T;
    },
  };
  const provider = new CachingProvider(delegate, dir);
  await provider.getLogs({ address: TO, fromBlock: 1, toBlock: 2 });
  await provider.getLogs({ address: TO, fromBlock: 1, toBlock: 2 });
  expect(logsCalls).toBe(2); // not cached -- snapshotLogs owns log caching
  expect(fs.readdirSync(dir).length).toBe(0); // nothing written for getLogs

  const offline = new CachingProvider(null, dir);
  await expect(offline.getLogs({ address: TO, fromBlock: 1, toBlock: 2 })).rejects.toThrow();
});
