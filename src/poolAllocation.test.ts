import { expect, test } from "bun:test";
import { allocateTaint, applyAllocations } from "./poolAllocation.ts";

test("allocateTaint: zero taint yields an empty map", () => {
  expect(allocateTaint(0n, 100n, new Map([["a", 100n]])).size).toBe(0);
});

test("allocateTaint: taint follows balances proportionally", () => {
  const recipients = new Map<string, bigint>([
    ["0xAAA", 60n],
    ["0xBBB", 40n],
  ]);
  const t = allocateTaint(10n, 100n, recipients);
  expect(t.get("0xAAA")).toBe(6n);
  expect(t.get("0xBBB")).toBe(4n);
});

test("applyAllocations: replaces the holder with per-owner balances + redistributes taint", () => {
  const balances = new Map<string, bigint>([
    ["pool", 100n],
    ["x", 5n],
  ]);
  const taint = new Map<string, bigint>([["pool", 10n]]);
  const allocations = new Map<string, bigint>([
    ["0xAAA", 60n],
    ["0xBBB", 40n],
  ]);
  const r = applyAllocations({
    directBalances: balances,
    directTaint: taint,
    holder: "pool",
    allocations,
    unallocated: 0n,
    label: "pool",
  });
  expect(r).toEqual({ amount: 100n, taint: 10n });
  expect(balances.has("pool")).toBe(false);
  expect(balances.get("0xAAA")).toBe(60n);
  expect(balances.get("0xBBB")).toBe(40n);
  expect(balances.get("x")).toBe(5n); // untouched holder survives
  expect(taint.get("0xAAA")).toBe(6n);
  expect(taint.get("0xBBB")).toBe(4n);
});

test("applyAllocations: no-op when the holder has zero balance", () => {
  const balances = new Map<string, bigint>();
  const taint = new Map<string, bigint>();
  const r = applyAllocations({
    directBalances: balances,
    directTaint: taint,
    holder: "pool",
    allocations: new Map([["0xAAA", 1n]]),
    unallocated: 0n,
    label: "pool",
  });
  expect(r).toEqual({ amount: 0n, taint: 0n });
  expect(balances.size).toBe(0);
});

test("applyAllocations: throws on an unallocated remainder", () => {
  const balances = new Map<string, bigint>([["pool", 100n]]);
  expect(() =>
    applyAllocations({
      directBalances: balances,
      directTaint: new Map(),
      holder: "pool",
      allocations: new Map([["0xAAA", 100n]]),
      unallocated: 1n,
      label: "pool",
    }),
  ).toThrow("did not allocate full balance");
});

test("applyAllocations: throws when allocations don't sum to the holder balance", () => {
  const balances = new Map<string, bigint>([["pool", 100n]]);
  expect(() =>
    applyAllocations({
      directBalances: balances,
      directTaint: new Map(),
      holder: "pool",
      allocations: new Map([["0xAAA", 99n]]),
      unallocated: 0n,
      label: "pool",
    }),
  ).toThrow("do not sum to holder balance");
});
