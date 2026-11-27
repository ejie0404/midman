// Canonical EVM chain & stablecoin registry for Midman V1 (USDC & USDT).
// Covers Base, BNB Smart Chain (BSC), Arbitrum One, Optimism, Polygon PoS, and
// Ethereum Mainnet (plus testnets). Note: native Circle USDC is 6 decimals with
// EIP-3009; USDT is allowance-only everywhere; BSC Binance-Peg USDC & USDT
// have 18 decimals and are allowance-only. Ethereum Mainnet USDT requires
// resetting non-zero allowance to 0 before increasing allowance.

export type SupportedTokenSymbol = "USDC" | "USDT";

export interface KnownTokenConfig {
  readonly symbol: SupportedTokenSymbol;
  readonly name: string;
  readonly address: string;
  readonly decimals: number;
  readonly supportsEip3009: boolean;
  readonly resetApprovalBeforeIncrease?: boolean;
}

export interface ChainMetadata {
  readonly chainId: number;
  readonly name: string;
  readonly nativeSymbol: string;
  readonly explorerUrl: string;
  readonly isTestnet: boolean;
  readonly hasSequencerFeed: boolean;
  readonly defaultTokens: readonly KnownTokenConfig[];
}

export const LOW_GAS_MAINNET_CHAIN_IDS = [56, 8453, 137, 42161, 10] as const;

export const SUPPORTED_CHAINS: readonly ChainMetadata[] = [
  {
    chainId: 56,
    name: "BNB Smart Chain",
    nativeSymbol: "BNB",
    explorerUrl: "https://bscscan.com",
    isTestnet: false,
    hasSequencerFeed: false,
    defaultTokens: [
      {
        symbol: "USDT",
        name: "Tether USD (BEP-20)",
        address: "0x55d398326f99059fF775485246999027B3197955",
        decimals: 18,
        supportsEip3009: false,
      },
      {
        symbol: "USDC",
        name: "USD Coin (BEP-20)",
        address: "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d",
        decimals: 18,
        supportsEip3009: false,
      },
    ],
  },
  {
    chainId: 8453,
    name: "Base",
    nativeSymbol: "ETH",
    explorerUrl: "https://basescan.org",
    isTestnet: false,
    hasSequencerFeed: true,
    defaultTokens: [
      {
        symbol: "USDC",
        name: "USD Coin",
        address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        decimals: 6,
        supportsEip3009: true,
      },
      {
        symbol: "USDT",
        name: "Tether USD (Bridged)",
        address: "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2",
        decimals: 6,
        supportsEip3009: false,
      },
    ],
  },
  {
    chainId: 137,
    name: "Polygon",
    nativeSymbol: "POL",
    explorerUrl: "https://polygonscan.com",
    isTestnet: false,
    hasSequencerFeed: false,
    defaultTokens: [
      {
        symbol: "USDC",
        name: "USD Coin",
        address: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359",
        decimals: 6,
        supportsEip3009: true,
      },
      {
        symbol: "USDT",
        name: "Tether USD",
        address: "0xc2132D05D31c914a87C6611C10748AEb04B58e8F",
        decimals: 6,
        supportsEip3009: false,
      },
    ],
  },
  {
    chainId: 42161,
    name: "Arbitrum One",
    nativeSymbol: "ETH",
    explorerUrl: "https://arbiscan.io",
    isTestnet: false,
    hasSequencerFeed: true,
    defaultTokens: [
      {
        symbol: "USDC",
        name: "USD Coin",
        address: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
        decimals: 6,
        supportsEip3009: true,
      },
      {
        symbol: "USDT",
        name: "Tether USD",
        address: "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9",
        decimals: 6,
        supportsEip3009: false,
      },
    ],
  },
  {
    chainId: 10,
    name: "Optimism",
    nativeSymbol: "ETH",
    explorerUrl: "https://optimistic.etherscan.io",
    isTestnet: false,
    hasSequencerFeed: true,
    defaultTokens: [
      {
        symbol: "USDC",
        name: "USD Coin",
        address: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
        decimals: 6,
        supportsEip3009: true,
      },
      {
        symbol: "USDT",
        name: "Tether USD",
        address: "0x94b008aA00579c1307B0EF2c499aD98a8ce58e58",
        decimals: 6,
        supportsEip3009: false,
      },
    ],
  },
  {
    chainId: 97,
    name: "BSC Testnet",
    nativeSymbol: "tBNB",
    explorerUrl: "https://testnet.bscscan.com",
    isTestnet: true,
    hasSequencerFeed: false,
    defaultTokens: [],
  },
  {
    chainId: 84532,
    name: "Base Sepolia",
    nativeSymbol: "ETH",
    explorerUrl: "https://sepolia.basescan.org",
    isTestnet: true,
    hasSequencerFeed: false,
    defaultTokens: [
      {
        symbol: "USDC",
        name: "USD Coin",
        address: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        decimals: 6,
        supportsEip3009: true,
      },
    ],
  },
  {
    chainId: 80002,
    name: "Polygon Amoy",
    nativeSymbol: "POL",
    explorerUrl: "https://amoy.polygonscan.com",
    isTestnet: true,
    hasSequencerFeed: false,
    defaultTokens: [
      {
        symbol: "USDC",
        name: "USD Coin",
        address: "0x41E94Eb019C0762f9Bfcf9Fb1E58725BfB0e7582",
        decimals: 6,
        supportsEip3009: true,
      },
    ],
  },
  {
    chainId: 421614,
    name: "Arbitrum Sepolia",
    nativeSymbol: "ETH",
    explorerUrl: "https://sepolia.arbiscan.io",
    isTestnet: true,
    hasSequencerFeed: false,
    defaultTokens: [
      {
        symbol: "USDC",
        name: "USD Coin",
        address: "0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d",
        decimals: 6,
        supportsEip3009: true,
      },
    ],
  },
  {
    chainId: 11155420,
    name: "OP Sepolia",
    nativeSymbol: "ETH",
    explorerUrl: "https://sepolia-optimism.etherscan.io",
    isTestnet: true,
    hasSequencerFeed: false,
    defaultTokens: [
      {
        symbol: "USDC",
        name: "USD Coin",
        address: "0x5fd84259d66Cd46123540766Be93DFE6D43130D7",
        decimals: 6,
        supportsEip3009: true,
      },
    ],
  },
  {
    chainId: 1,
    name: "Ethereum",
    nativeSymbol: "ETH",
    explorerUrl: "https://etherscan.io",
    isTestnet: false,
    hasSequencerFeed: false,
    defaultTokens: [
      {
        symbol: "USDC",
        name: "USD Coin",
        address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
        decimals: 6,
        supportsEip3009: true,
      },
      {
        symbol: "USDT",
        name: "Tether USD",
        address: "0xdAC17F958D2ee523a2206206994597C13D831ec7",
        decimals: 6,
        supportsEip3009: false,
        resetApprovalBeforeIncrease: true,
      },
    ],
  },
  {
    chainId: 11155111,
    name: "Sepolia",
    nativeSymbol: "ETH",
    explorerUrl: "https://sepolia.etherscan.io",
    isTestnet: true,
    hasSequencerFeed: false,
    defaultTokens: [
      {
        symbol: "USDC",
        name: "USD Coin",
        address: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238",
        decimals: 6,
        supportsEip3009: true,
      },
    ],
  },
];

export function getChainMetadata(chainId: number): ChainMetadata | undefined {
  return SUPPORTED_CHAINS.find((c) => c.chainId === chainId);
}

export function findKnownToken(chainId: number, tokenAddress: string | undefined | null): KnownTokenConfig | undefined {
  if (!tokenAddress) return undefined;
  const chain = getChainMetadata(chainId);
  if (!chain) return undefined;
  const target = tokenAddress.toLowerCase();
  return chain.defaultTokens.find((t) => t.address.toLowerCase() === target);
}

export function explorerTxUrl(chainId: number, txHash: string, fallbackExplorer?: string): string {
  const base = (getChainMetadata(chainId)?.explorerUrl ?? fallbackExplorer ?? "https://basescan.org").replace(/\/+$/, "");
  return `${base}/tx/${txHash}`;
}
