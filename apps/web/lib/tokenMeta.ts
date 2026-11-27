// Pure chain + token display metadata resolution for deal terms.
// Uses only erasable TypeScript so Node 24 tests can import it directly.

import { explorerTxUrl, findKnownToken, getChainMetadata } from "@midman/shared";

export interface DealTokenMeta {
  readonly chainId: number;
  readonly chainName: string;
  readonly nativeSymbol: string;
  readonly explorerUrl: string;
  readonly symbol: string;
  readonly decimals: number;
  readonly supportsEip3009: boolean;
  readonly resetApprovalBeforeIncrease: boolean;
}

function defaultChainId(): number {
  const raw = typeof process !== "undefined" ? process.env["NEXT_PUBLIC_CHAIN_ID"] : undefined;
  const parsed = raw ? Number(raw) : NaN;
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 8453;
}

function defaultExplorerUrl(): string | undefined {
  return typeof process !== "undefined" ? process.env["NEXT_PUBLIC_EXPLORER_URL"] : undefined;
}

export function dealTokenMeta(
  terms?: Record<string, string> | null,
  bundle?: {
    readonly chainId?: number;
    readonly token?: string;
    readonly tokenSymbol?: string;
    readonly tokenDecimals?: number;
  } | null,
): DealTokenMeta {
  const rawChain = terms?.["chainId"];
  const parsedChain = rawChain ? Number(rawChain) : NaN;
  const chainId =
    bundle?.chainId && Number.isInteger(bundle.chainId) && bundle.chainId > 0
      ? bundle.chainId
      : Number.isInteger(parsedChain) && parsedChain > 0
        ? parsedChain
        : defaultChainId();
  const chainInfo = getChainMetadata(chainId);
  const known = findKnownToken(chainId, bundle?.token ?? terms?.["token"]);

  const parsedDec = terms?.["tokenDecimals"] ? Number(terms["tokenDecimals"]) : NaN;
  const decimals =
    bundle?.tokenDecimals && Number.isInteger(bundle.tokenDecimals) && bundle.tokenDecimals >= 6 && bundle.tokenDecimals <= 18
      ? bundle.tokenDecimals
      : Number.isInteger(parsedDec) && parsedDec >= 6 && parsedDec <= 18
        ? parsedDec
        : known?.decimals ?? 6;

  const rawSym = bundle?.tokenSymbol ?? terms?.["tokenSymbol"];
  const symbol =
    typeof rawSym === "string" && rawSym.trim() !== "" ? rawSym.trim().toUpperCase() : known?.symbol ?? "USDC";

  const supportsEip3009 = known?.supportsEip3009 ?? (decimals === 6 && symbol === "USDC");
  const resetApprovalBeforeIncrease = known?.resetApprovalBeforeIncrease ?? false;

  const fallbackExplorer = defaultExplorerUrl();
  const explorerUrl = (chainInfo?.explorerUrl ?? fallbackExplorer ?? "https://basescan.org").replace(/\/+$/, "");

  return {
    chainId,
    chainName: chainInfo?.name ?? `Chain ${chainId}`,
    nativeSymbol: chainInfo?.nativeSymbol ?? "ETH",
    explorerUrl,
    symbol,
    decimals,
    supportsEip3009,
    resetApprovalBeforeIncrease,
  };
}

export function txExplorerHref(chainId: number, txHash: string): string {
  return explorerTxUrl(chainId, txHash, defaultExplorerUrl());
}
