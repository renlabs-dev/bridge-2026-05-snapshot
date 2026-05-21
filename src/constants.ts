import { ethers } from "ethers";

// Reviewed addresses, blocks, and thresholds that determine the snapshot output
// live in params.ts (the single pinned source of truth). This module holds only
// chain-derived constants: the zero address, event topics, math constants, and
// contract ABIs.

export const ZERO_ADDRESS = ethers.ZeroAddress;

export const TRANSFER_TOPIC = ethers.id("Transfer(address,address,uint256)");
export const INCREASE_LIQUIDITY_TOPIC = ethers.id(
  "IncreaseLiquidity(uint256,uint128,uint256,uint256)",
);
export const UNIV3_POOL_MINT_TOPIC = ethers.id(
  "Mint(address,address,int24,int24,uint128,uint256,uint256)",
);
export const UNIV4_INITIALIZE_TOPIC = ethers.id(
  "Initialize(bytes32,address,address,uint24,int24,address,uint160,int24)",
);
export const UNIV4_MODIFY_LIQUIDITY_TOPIC = ethers.id(
  "ModifyLiquidity(bytes32,address,int24,int24,int256,bytes32)",
);
export const ERC6909_TRANSFER_TOPIC = ethers.id(
  "Transfer(address,address,address,uint256,uint256)",
);

export const Q128 = 2n ** 128n;
export const TWO_256 = 2n ** 256n;

export const ERC20_ABI = [
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function totalSupply() view returns (uint256)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
];

export const UNIV3_POOL_ABI = [
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function fee() view returns (uint24)",
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
];

export const UNIV3_POSITION_MANAGER_ABI = [
  "function positions(uint256 tokenId) view returns (uint96 nonce, address operator, address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128, uint128 tokensOwed0, uint128 tokensOwed1)",
  "function ownerOf(uint256 tokenId) view returns (address)",
  "event IncreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
];

export const UNIV4_POOL_MANAGER_ABI = [
  "event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)",
  "event ModifyLiquidity(bytes32 indexed id, address indexed sender, int24 tickLower, int24 tickUpper, int256 liquidityDelta, bytes32 salt)",
  "event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)",
  "event Transfer(address caller, address indexed from, address indexed to, uint256 indexed id, uint256 amount)",
  "function balanceOf(address owner, uint256 id) view returns (uint256 amount)",
];

export const UNIV4_STATE_VIEW_ABI = [
  "function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)",
  "function getPositionInfo(bytes32 poolId, address owner, int24 tickLower, int24 tickUpper, bytes32 salt) view returns (uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128)",
  "function getFeeGrowthInside(bytes32 poolId, int24 tickLower, int24 tickUpper) view returns (uint256 feeGrowthInside0X128, uint256 feeGrowthInside1X128)",
];

export const UNIV4_POSITION_MANAGER_ABI = [
  "function ownerOf(uint256 tokenId) view returns (address)",
  "function getPoolAndPositionInfo(uint256 tokenId) view returns (tuple(address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) poolKey, uint256 info)",
];

// Liquidity-lock contracts that custody Uniswap V3 position NFTs on behalf of a
// withdrawal address. Used by lockTokenResolver to re-attribute a lock contract's
// credit to the deposit's withdrawalAddress.
export const LOCK_TOKEN_ABI = [
  "function getAllDepositIds() view returns (uint256[])",
  "function getDepositDetails(uint256 _id) view returns (address _tokenAddress,address _withdrawalAddress,uint256 _tokenAmount,uint256 _unlockTime,bool _withdrawn,uint256 _tokenId,bool _isNFT,uint256 _migratedLockDepositId,bool _isNFTMinted)",
];
