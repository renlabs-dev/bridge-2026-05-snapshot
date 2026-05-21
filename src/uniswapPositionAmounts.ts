import { type Currency, Ether, Token } from "@uniswap/sdk-core";
import { Pool as V3Pool, Position as V3Position } from "@uniswap/v3-sdk";
import { Pool as V4Pool, Position as V4Position } from "@uniswap/v4-sdk";
import { ZERO_ADDRESS } from "./constants.ts";

const BASE_CHAIN_ID = 8453;

function token(address: string, decimals: number): Token {
  return new Token(BASE_CHAIN_ID, address, decimals);
}

function currency(address: string, decimals: number): Currency {
  return address === ZERO_ADDRESS ? Ether.onChain(BASE_CHAIN_ID) : token(address, decimals);
}

function rawAmount(currencyAmount: { quotient: { toString(): string } }): bigint {
  return BigInt(currencyAmount.quotient.toString());
}

export interface PositionAmounts {
  amount0: bigint;
  amount1: bigint;
}

export function getUniswapV3PositionAmounts({
  token0,
  token1,
  token0Decimals,
  token1Decimals,
  fee,
  sqrtPriceX96,
  tickCurrent,
  tickLower,
  tickUpper,
  liquidity,
}: {
  token0: string;
  token1: string;
  token0Decimals: number;
  token1Decimals: number;
  fee: number;
  sqrtPriceX96: bigint;
  tickCurrent: number;
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
}): PositionAmounts {
  const pool = new V3Pool(
    token(token0, token0Decimals),
    token(token1, token1Decimals),
    fee,
    sqrtPriceX96.toString(),
    "0",
    tickCurrent,
  );
  const position = new V3Position({
    pool,
    liquidity: liquidity.toString(),
    tickLower,
    tickUpper,
  });
  return {
    amount0: rawAmount(position.amount0),
    amount1: rawAmount(position.amount1),
  };
}

export function getUniswapV4PositionAmounts({
  currency0,
  currency1,
  currency0Decimals,
  currency1Decimals,
  fee,
  tickSpacing,
  hooks,
  sqrtPriceX96,
  tickCurrent,
  tickLower,
  tickUpper,
  liquidity,
}: {
  currency0: string;
  currency1: string;
  currency0Decimals: number;
  currency1Decimals: number;
  fee: number;
  tickSpacing: number;
  hooks: string;
  sqrtPriceX96: bigint;
  tickCurrent: number;
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
}): PositionAmounts {
  const pool = new V4Pool(
    currency(currency0, currency0Decimals),
    currency(currency1, currency1Decimals),
    fee,
    tickSpacing,
    hooks,
    sqrtPriceX96.toString(),
    "0",
    tickCurrent,
  );
  const position = new V4Position({
    pool,
    liquidity: liquidity.toString(),
    tickLower,
    tickUpper,
  });
  return {
    amount0: rawAmount(position.amount0),
    amount1: rawAmount(position.amount1),
  };
}
