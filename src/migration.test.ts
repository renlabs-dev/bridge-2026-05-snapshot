import { expect, test } from "bun:test";
import { ethers } from "ethers";
import { applyTeamBurn, buildDirectCredits, productionRows } from "./migration.ts";

const addr = (h: string) => ethers.getAddress(ethers.zeroPadValue(`0x${h}`, 20));
const TEAM = addr("7ea0");
const CLEAN = addr("c1ea");
const INF = addr("f00d");
const DUST = addr("d057");

test("buildDirectCredits: non-infected keep balance + retain taint; infected lose taint + clean-dust", () => {
  const balances = new Map<string, bigint>([
    [TEAM, 100n],
    [CLEAN, 50n],
    [INF, 80n],
    [DUST, 5n],
  ]);
  const taint = new Map<string, bigint>([
    [TEAM, 10n], // non-infected -> retained as creditTaint (team-burned later)
    [INF, 30n], // infected -> excluded
  ]);
  const infected = new Set<string>([INF]);

  const { credits, creditTaint, infectedTaintExcluded, cleanDustExcluded } = buildDirectCredits({
    balances,
    taint,
    infected,
    infectedCleanDustThreshold: 10n,
  });

  // non-infected: full balance credited
  expect(credits.get(TEAM)).toBe(100n);
  expect(credits.get(CLEAN)).toBe(50n);
  expect(credits.get(DUST)).toBe(5n);
  // infected INF: clean = 80-30 = 50, > threshold 10 so no clean-dust -> credit 50
  expect(credits.get(INF)).toBe(50n);
  // retained taint only for non-infected holders
  expect(creditTaint.get(TEAM)).toBe(10n);
  expect(creditTaint.has(INF)).toBe(false);
  expect(infectedTaintExcluded).toBe(30n);
  expect(cleanDustExcluded).toBe(0n);
});

test("applyTeamBurn burns sum(creditTaint) from the team wallet", () => {
  const credits = new Map<string, bigint>([[TEAM, 100n]]);
  const creditTaint = new Map<string, bigint>([
    [TEAM, 10n],
    [CLEAN, 7n],
  ]);
  const { teamBurn, teamBalanceAfter } = applyTeamBurn({
    credits,
    creditTaint,
    teamBurnWallet: TEAM,
  });
  expect(teamBurn).toBe(17n);
  expect(teamBalanceAfter).toBe(83n);
  expect(credits.get(TEAM)).toBe(83n);
});

test("productionRows: dust filter splits prod vs dust, totals reconcile", () => {
  const credits = new Map<string, bigint>([
    [CLEAN, 50n],
    [DUST, 5n],
  ]);
  const { prodRows, dustRows, fullTotal, prodTotal, dustTotal } = productionRows({
    credits,
    decimals: 18,
    dustThreshold: 10n,
  });
  expect(prodRows.map((r) => r.address)).toEqual([CLEAN]);
  expect(dustRows.map((r) => r.address)).toEqual([DUST]);
  expect(fullTotal).toBe(55n);
  expect(dustTotal).toBe(5n);
  expect(prodTotal).toBe(50n); // fullTotal - dustTotal
});
