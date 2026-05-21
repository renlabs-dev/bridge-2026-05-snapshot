import { expect, test } from "bun:test";
import { addToMap, allocateProRata, sortedRows, subtractFromMap, sumMap } from "./maps.ts";

test("addToMap / subtractFromMap keep a zero-free map", () => {
  const m = new Map<string, bigint>();
  addToMap(m, "a", 5n);
  addToMap(m, "a", 0n); // no-op
  addToMap(m, "b", 3n);
  subtractFromMap(m, "a", 5n, "a"); // -> deleted at zero
  expect(m.has("a")).toBe(false);
  expect(m.get("b")).toBe(3n);
  expect(sumMap(m)).toBe(3n);
  expect(() => subtractFromMap(m, "b", 4n, "b")).toThrow("went negative");
});

test("sortedRows: amount desc, then address asc, drops non-positive", () => {
  const m = new Map<string, bigint>([
    ["0xBBB", 10n],
    ["0xAAA", 10n],
    ["0xCCC", 20n],
    ["0xDDD", 0n],
  ]);
  const rows = sortedRows(m, 18);
  expect(rows.map((r) => r.address)).toEqual(["0xCCC", "0xAAA", "0xBBB"]);
  expect(rows[0]?.amountRaw).toBe("20");
  expect(rows[0]?.amount).toBe("0.00000000000000002");
});

test("allocateProRata: conserves total, deterministic remainder distribution", () => {
  // 10 units across shares 1:1:1 -> 3.33 each; 1 dust unit to the highest
  // remainder, ties broken by address asc.
  const shares = new Map<string, bigint>([
    ["0xAAA", 1n],
    ["0xBBB", 1n],
    ["0xCCC", 1n],
  ]);
  const { allocations, allocatedTotal, unallocated } = allocateProRata(10n, shares, 3n);
  expect(allocatedTotal).toBe(10n);
  expect(unallocated).toBe(0n);
  // each numerator 10, /3 = 3 rem 1; equal remainders -> address asc gets dust
  expect(allocations.get("0xAAA")).toBe(4n);
  expect(allocations.get("0xBBB")).toBe(3n);
  expect(allocations.get("0xCCC")).toBe(3n);
});

test("allocateProRata: zero amount or supply yields empty", () => {
  const shares = new Map<string, bigint>([["0xAAA", 1n]]);
  expect(allocateProRata(0n, shares, 1n).allocations.size).toBe(0);
  expect(allocateProRata(10n, shares, 0n).unallocated).toBe(10n);
});

test("allocateProRata: throws if holders claim more than the supply", () => {
  const shares = new Map<string, bigint>([
    ["0xAAA", 8n],
    ["0xBBB", 8n],
  ]);
  expect(() => allocateProRata(10n, shares, 10n)).toThrow("exceeds share supply");
});
