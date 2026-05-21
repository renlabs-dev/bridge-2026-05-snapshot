import { expect, test } from "bun:test";
import { TickMath } from "@uniswap/v3-sdk";
import { ZERO_ADDRESS } from "./constants.ts";
import {
  getUniswapV3PositionAmounts,
  getUniswapV4PositionAmounts,
} from "./uniswapPositionAmounts.ts";

// token0 must sort before token1 by address so amount0/amount1 line up with our
// naming (the Uniswap SDK sorts internally).
const TOKEN0 = "0x1111111111111111111111111111111111111111";
const TOKEN1 = "0x2222222222222222222222222222222222222222";
const FEE = 3000;
const SPACING = 60;
const TICK_LOWER = -60;
const TICK_UPPER = 60;
const L = 10n ** 18n;

// The SDK Pool constructor asserts sqrtPriceX96 is consistent with tickCurrent,
// so derive the price from the tick rather than passing an arbitrary value.
function sqrtAt(tick: number): bigint {
  return BigInt(TickMath.getSqrtRatioAtTick(tick).toString());
}

test("v3: price below the range -> position is entirely token0", () => {
  const a = getUniswapV3PositionAmounts({
    token0: TOKEN0,
    token1: TOKEN1,
    token0Decimals: 18,
    token1Decimals: 18,
    fee: FEE,
    sqrtPriceX96: sqrtAt(-120),
    tickCurrent: -120,
    tickLower: TICK_LOWER,
    tickUpper: TICK_UPPER,
    liquidity: L,
  });
  expect(a.amount1).toBe(0n);
  expect(a.amount0 > 0n).toBe(true);
});

test("v3: price above the range -> position is entirely token1", () => {
  const a = getUniswapV3PositionAmounts({
    token0: TOKEN0,
    token1: TOKEN1,
    token0Decimals: 18,
    token1Decimals: 18,
    fee: FEE,
    sqrtPriceX96: sqrtAt(120),
    tickCurrent: 120,
    tickLower: TICK_LOWER,
    tickUpper: TICK_UPPER,
    liquidity: L,
  });
  expect(a.amount0).toBe(0n);
  expect(a.amount1 > 0n).toBe(true);
});

test("v3: price in range -> position holds both tokens", () => {
  const a = getUniswapV3PositionAmounts({
    token0: TOKEN0,
    token1: TOKEN1,
    token0Decimals: 18,
    token1Decimals: 18,
    fee: FEE,
    sqrtPriceX96: sqrtAt(0),
    tickCurrent: 0,
    tickLower: TICK_LOWER,
    tickUpper: TICK_UPPER,
    liquidity: L,
  });
  expect(a.amount0 > 0n).toBe(true);
  expect(a.amount1 > 0n).toBe(true);
});

test("v4: in range holds both, and the native-currency (currency0=0x0) path works", () => {
  const a = getUniswapV4PositionAmounts({
    currency0: ZERO_ADDRESS,
    currency1: TOKEN1,
    currency0Decimals: 18,
    currency1Decimals: 18,
    fee: FEE,
    tickSpacing: SPACING,
    hooks: ZERO_ADDRESS,
    sqrtPriceX96: sqrtAt(0),
    tickCurrent: 0,
    tickLower: TICK_LOWER,
    tickUpper: TICK_UPPER,
    liquidity: L,
  });
  expect(a.amount0 > 0n).toBe(true);
  expect(a.amount1 > 0n).toBe(true);
});

test("v4: price above the range -> position is entirely currency1", () => {
  const a = getUniswapV4PositionAmounts({
    currency0: TOKEN0,
    currency1: TOKEN1,
    currency0Decimals: 18,
    currency1Decimals: 18,
    fee: FEE,
    tickSpacing: SPACING,
    hooks: ZERO_ADDRESS,
    sqrtPriceX96: sqrtAt(120),
    tickCurrent: 120,
    tickLower: TICK_LOWER,
    tickUpper: TICK_UPPER,
    liquidity: L,
  });
  expect(a.amount0).toBe(0n);
  expect(a.amount1 > 0n).toBe(true);
});
