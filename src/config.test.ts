import { expect, test } from "bun:test";
import { ethers } from "ethers";
import { loadConfig } from "./config.ts";
import { PINNED } from "./params.ts";

test("loadConfig pins the reviewed params, checksummed, with parsed thresholds", () => {
  const c = loadConfig({ decimals: 18 });
  expect(c.sourceToken).toBe(ethers.getAddress(PINNED.sourceToken));
  expect(c.attacker).toBe(ethers.getAddress(PINNED.attacker));
  expect(c.teamBurnWallet).toBe(ethers.getAddress(PINNED.teamBurnWallet));
  expect(c.snapshotBlock).toBe(PINNED.snapshotBlock);
  expect(c.fromBlock).toBe(PINNED.fromBlock);
  expect(c.infectedCleanDustThreshold).toBe(
    ethers.parseUnits(PINNED.infectedCleanDustThreshold, 18),
  );
  expect(c.productionDustThreshold).toBe(ethers.parseUnits(PINNED.prodMigrationDustThreshold, 18));
  expect(c.univ3Pools.size).toBe(PINNED.univ3Pools.length);
  for (const pool of c.univ3Pools) expect(pool).toBe(ethers.getAddress(pool));
});

test("loadConfig passthrough set = univ3 pools + dex infra + v4 pool manager", () => {
  const c = loadConfig({ decimals: 18 });
  for (const pool of c.univ3Pools) expect(c.passthroughAddresses.has(pool)).toBe(true);
  expect(c.passthroughAddresses.has(ethers.getAddress(PINNED.univ4PoolManager))).toBe(true);
  for (const dex of PINNED.dexInfrastructureAddresses) {
    expect(c.passthroughAddresses.has(ethers.getAddress(dex))).toBe(true);
  }
});

test("thresholds scale with the on-chain token decimals", () => {
  const c6 = loadConfig({ decimals: 6 });
  expect(c6.infectedCleanDustThreshold).toBe(
    ethers.parseUnits(PINNED.infectedCleanDustThreshold, 6),
  );
});
