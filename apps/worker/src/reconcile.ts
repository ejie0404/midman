// Solvency reconciliation: custody balance vs accounted liabilities per token.
// Alerts (never state changes) on any mismatch.
import type { Address } from "viem";
import type { ChainReader } from "@midman/chain";
import { auditLog } from "@midman/store";

export interface Reconciliation {
  /** Accounted liabilities; null when the chain read failed (unknown). */
  readonly liabilities: bigint | null;
  /** Custody balance; null when the chain read failed (unknown). */
  readonly balance: bigint | null;
  /** true = solvent, false = shortfall, null = unknown (never defaulted to ok). */
  readonly ok: boolean | null;
  /** balance - liabilities; null when unknown. */
  readonly delta: bigint | null;
  /** Why the result is unknown; null when known. */
  readonly reason: string | null;
}

export async function reconcile(params: {
  reader: ChainReader;
  hub: Address;
  usdc: Address;
  tokens?: readonly { readonly address: Address; readonly symbol?: string }[];
}): Promise<Reconciliation> {
  const targets =
    params.tokens && params.tokens.length > 0 ? params.tokens : [{ address: params.usdc, symbol: "USDC" }];

  let totalLiabilities = 0n;
  let totalBalance = 0n;
  let allSolvent = true;

  for (const tok of targets) {
    let liabilities: bigint;
    let balance: bigint;
    try {
      const readLiab =
        typeof params.reader.getTokenLiabilities === "function"
          ? params.reader.getTokenLiabilities(params.hub, tok.address)
          : params.reader.getLiabilities(params.hub);
      [liabilities, balance] = await Promise.all([readLiab, params.reader.getTokenBalance(tok.address, params.hub)]);
    } catch (error) {
      // Unknown beats a fabricated "ok": a failed read must be surfaced, not hidden.
      return {
        liabilities: null,
        balance: null,
        ok: null,
        delta: null,
        reason: error instanceof Error ? error.name : "read-failed",
      };
    }
    totalLiabilities += liabilities;
    totalBalance += balance;
    if (balance < liabilities) {
      allSolvent = false;
      auditLog({
        actor: "reconciliation",
        action: "solvency.alert",
        details: {
          token: tok.address,
          ...(tok.symbol ? { symbol: tok.symbol } : {}),
          liabilities: liabilities.toString(),
          balance: balance.toString(),
        },
      });
    }
  }

  return {
    liabilities: totalLiabilities,
    balance: totalBalance,
    ok: allSolvent,
    delta: totalBalance - totalLiabilities,
    reason: null,
  };
}
