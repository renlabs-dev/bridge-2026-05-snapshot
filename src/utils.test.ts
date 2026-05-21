import { afterEach, expect, test } from "bun:test";
import { ethers } from "ethers";
import { TWO_256, ZERO_ADDRESS } from "./constants.ts";
import {
  allocateProRata,
  envAddress,
  envAddressSet,
  envBool,
  envNumber,
  envTokenAmount,
  feeGrowthDelta,
  indexedAddressTopic,
  mapWithConcurrency,
  minBigInt,
} from "./utils.ts";

const DEAD = "0x000000000000000000000000000000000000dead";

const TOUCHED: string[] = [];
function setEnv(name: string, value: string): void {
  TOUCHED.push(name);
  process.env[name] = value;
}
afterEach(() => {
  for (const name of TOUCHED.splice(0)) delete process.env[name];
});

test("feeGrowthDelta handles uint256 wraparound", () => {
  expect(feeGrowthDelta(10n, 4n)).toBe(6n);
  // current < last means the accumulator wrapped past 2^256
  expect(feeGrowthDelta(2n, 5n)).toBe(2n + TWO_256 - 5n);
});

test("minBigInt returns the smaller operand", () => {
  expect(minBigInt(3n, 7n)).toBe(3n);
  expect(minBigInt(7n, 3n)).toBe(3n);
});

test("indexedAddressTopic left-pads a checksummed address to 32 bytes, lowercase", () => {
  const topic = indexedAddressTopic(DEAD);
  expect(topic.length).toBe(66);
  expect(topic).toBe(topic.toLowerCase());
  expect(topic.startsWith(`0x${"0".repeat(24)}`)).toBe(true);
  expect(topic.endsWith("dead")).toBe(true);
});

test("mapWithConcurrency preserves input order regardless of completion order", async () => {
  const items = [50, 10, 30, 0, 20];
  const out = await mapWithConcurrency(items, 2, async (ms, i) => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    return i;
  });
  expect(out).toEqual([0, 1, 2, 3, 4]);
});

test("allocateProRata (utils) throws when holders exceed supply", () => {
  const shares = new Map<string, bigint>([
    ["a", 8n],
    ["b", 8n],
  ]);
  expect(() => allocateProRata(10n, shares, 10n)).toThrow("exceeds share supply");
});

test("allocateProRata (utils) reports shareHolderSupply and conserves total", () => {
  const shares = new Map<string, bigint>([
    ["0xAAA", 1n],
    ["0xBBB", 1n],
  ]);
  const r = allocateProRata(10n, shares, 2n);
  expect(r.shareHolderSupply).toBe(2n);
  expect(r.allocatedTotal).toBe(10n);
  expect(r.unallocated).toBe(0n);
});

test("env helpers parse, default, and reject bad input", () => {
  expect(envNumber("X_MISSING_NUM", 7)).toBe(7);
  setEnv("X_NUM", "42");
  expect(envNumber("X_NUM", 0)).toBe(42);
  setEnv("X_BAD_NUM", "-1");
  expect(() => envNumber("X_BAD_NUM", 0)).toThrow();
  setEnv("X_BOOL", "true");
  expect(envBool("X_BOOL", false)).toBe(true);
  expect(envBool("X_MISSING_BOOL", true)).toBe(true);
});

test("envAddress checksums and rejects zero/invalid", () => {
  setEnv("X_ADDR", DEAD);
  expect(envAddress("X_ADDR")).toBe(ethers.getAddress(DEAD));
  setEnv("X_ZERO", ZERO_ADDRESS);
  expect(() => envAddress("X_ZERO")).toThrow();
  setEnv("X_BADADDR", "0x123");
  expect(() => envAddress("X_BADADDR")).toThrow();
});

test("envAddressSet parses, dedups by checksum, and normalizes", () => {
  setEnv("X_SET", `${DEAD},${DEAD.toUpperCase().replace("0X", "0x")}`);
  const set = envAddressSet("X_SET");
  expect(set.size).toBe(1);
  expect([...set]).toEqual([ethers.getAddress(DEAD)]);
});

test("envTokenAmount parses decimal strings against token decimals", () => {
  expect(envTokenAmount("X_MISSING_AMT", "0.1", 18)).toBe(10n ** 17n);
  setEnv("X_AMT", "1.5");
  expect(envTokenAmount("X_AMT", "0", 18)).toBe(15n * 10n ** 17n);
  setEnv("X_BADAMT", "abc");
  expect(() => envTokenAmount("X_BADAMT", "0", 18)).toThrow();
});
