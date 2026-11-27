// Verified deal configuration + agreement binding for apps/web (Phase 4).
//
// Agreement construction must NOT invent policy maps or use the creator wallet
// as the fee recipients. The API exposes GET /config/deal-defaults (built from
// env / the registered policy manifest) with the hub, USDC, chain id, the eight
// canonical policy ids, and the platformFeeRecipient /
// arbitrationCostRecipient. This module validates that payload and produces the
// exact agreement binding embedded in the draft's terms and signed in the
// canonical 32-field MidmanEscrow DealTerms struct.
//
// Only erasable TypeScript is used so Node 24 can import this file directly in
// tests (no enums, namespaces, or parameter properties).

import { ApiValidationError } from "@midman/api-client";
import { API_BASE } from "./api.ts";

/** The eight canonical policy slots (mirrors @midman/chain DealTerms). */
export const POLICY_KEYS = [
  "fee",
  "category",
  "readiness",
  "evidence",
  "bond",
  "arbitration",
  "outage",
  "catastrophic",
] as const;

export type PolicyKey = (typeof POLICY_KEYS)[number];

/** Maps a policy slot to its DealTerms policy id key. */
export const POLICY_ID_FIELD: Record<PolicyKey, string> = {
  fee: "feePolicyId",
  category: "categoryPolicyId",
  readiness: "readinessPolicyId",
  evidence: "evidencePolicyId",
  bond: "bondPolicyId",
  arbitration: "arbitrationPolicyId",
  outage: "outagePolicyId",
  catastrophic: "catastrophicPolicyId",
};

export interface TokenOption {
  readonly symbol: string;
  readonly name: string;
  readonly address: string;
  readonly decimals: number;
  readonly supportsEip3009: boolean;
  readonly resetApprovalBeforeIncrease?: boolean;
}

export interface ChainDealDefaults {
  readonly chainId: number;
  readonly name: string;
  readonly nativeSymbol: string;
  readonly explorerUrl: string;
  readonly hub: string;
  readonly usdc: string;
  readonly tokens: readonly TokenOption[];
  readonly policyIds: Readonly<Record<PolicyKey, string>>;
  readonly platformFeeRecipient: string;
  readonly arbitrationCostRecipient: string;
  readonly readinessRequiredPolicyId?: string;
}

export interface DealDefaults {
  readonly hub: string;
  readonly usdc: string;
  readonly chainId: number;
  readonly policyIds: Readonly<Record<PolicyKey, string>>;
  readonly platformFeeRecipient: string;
  readonly arbitrationCostRecipient: string;
  readonly tokens?: readonly TokenOption[];
  readonly chains?: readonly ChainDealDefaults[];
}

export interface DealDefaultsFetchOptions {
  readonly fetchImpl?: typeof fetch;
  readonly baseUrl?: string;
}

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const HASH_RE = /^0x[0-9a-fA-F]{64}$/;

function asRecord(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ApiValidationError(path, "expected an object");
  }
  return value as Record<string, unknown>;
}

function asAddress(value: unknown, path: string): string {
  if (typeof value !== "string" || !ADDRESS_RE.test(value)) {
    throw new ApiValidationError(path, "expected a 0x + 40 hex address");
  }
  return value;
}

function asHash(value: unknown, path: string): string {
  if (typeof value !== "string" || !HASH_RE.test(value)) {
    throw new ApiValidationError(path, "expected 0x + 64 hex");
  }
  return value;
}

function asPositiveInt(value: unknown, path: string): number {
  const n = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof n !== "number" || !Number.isInteger(n) || n <= 0) {
    throw new ApiValidationError(path, "expected a positive integer");
  }
  return n;
}

function parseTokenOption(raw: unknown, path: string): TokenOption {
  const obj = asRecord(raw, path);
  const symbol = typeof obj["symbol"] === "string" && obj["symbol"].trim() !== "" ? obj["symbol"].trim() : "USDC";
  const name = typeof obj["name"] === "string" && obj["name"].trim() !== "" ? obj["name"].trim() : symbol;
  const address = asAddress(obj["address"], `${path}.address`);
  const decimals = asPositiveInt(obj["decimals"], `${path}.decimals`);
  if (decimals < 6 || decimals > 18) throw new ApiValidationError(`${path}.decimals`, "expected 6..18");
  const supportsEip3009 = obj["supportsEip3009"] === true;
  const resetApprovalBeforeIncrease = obj["resetApprovalBeforeIncrease"] === true;
  return {
    symbol,
    name,
    address,
    decimals,
    supportsEip3009,
    ...(resetApprovalBeforeIncrease ? { resetApprovalBeforeIncrease: true } : {}),
  };
}

function parseChainEntry(raw: unknown, path: string): ChainDealDefaults {
  const obj = asRecord(raw, path);
  const source = asRecord(obj["policyIds"], `${path}.policyIds`);
  const policyIds = {} as Record<PolicyKey, string>;
  for (const key of POLICY_KEYS) {
    policyIds[key] = asHash(source[key], `${path}.policyIds.${key}`);
  }
  const tokensRaw = obj["tokens"];
  if (!Array.isArray(tokensRaw) || tokensRaw.length === 0) {
    throw new ApiValidationError(`${path}.tokens`, "expected non-empty token array");
  }
  const tokens = tokensRaw.map((entry, idx) => parseTokenOption(entry, `${path}.tokens[${idx}]`));
  const chainId = asPositiveInt(obj["chainId"], `${path}.chainId`);
  return {
    chainId,
    name: typeof obj["name"] === "string" && obj["name"] ? obj["name"] : `Chain ${chainId}`,
    nativeSymbol: typeof obj["nativeSymbol"] === "string" && obj["nativeSymbol"] ? obj["nativeSymbol"] : "ETH",
    explorerUrl: typeof obj["explorerUrl"] === "string" && obj["explorerUrl"] ? obj["explorerUrl"] : "https://basescan.org",
    hub: asAddress(obj["hub"], `${path}.hub`),
    usdc: asAddress(obj["usdc"], `${path}.usdc`),
    tokens,
    policyIds,
    platformFeeRecipient: asAddress(obj["platformFeeRecipient"], `${path}.platformFeeRecipient`),
    arbitrationCostRecipient: asAddress(obj["arbitrationCostRecipient"], `${path}.arbitrationCostRecipient`),
    ...(typeof obj["readinessRequiredPolicyId"] === "string" && HASH_RE.test(obj["readinessRequiredPolicyId"])
      ? { readinessRequiredPolicyId: obj["readinessRequiredPolicyId"] }
      : {}),
  };
}

/** Validate the GET /config/deal-defaults payload; throws on any mismatch. */
export function validateDealDefaults(raw: unknown): DealDefaults {
  const obj = asRecord(raw, "$");
  const source = asRecord(obj["policyIds"], "$.policyIds");
  const policyIds = {} as Record<PolicyKey, string>;
  for (const key of POLICY_KEYS) {
    policyIds[key] = asHash(source[key], `$.policyIds.${key}`);
  }
  const extra = Object.keys(source).filter((key) => !(POLICY_KEYS as readonly string[]).includes(key));
  if (extra.length > 0) {
    throw new ApiValidationError("$.policyIds", `unexpected policy ids: ${extra.join(", ")}`);
  }
  const tokens = Array.isArray(obj["tokens"])
    ? obj["tokens"].map((entry, idx) => parseTokenOption(entry, `$.tokens[${idx}]`))
    : undefined;
  const chains = Array.isArray(obj["chains"])
    ? obj["chains"].map((entry, idx) => parseChainEntry(entry, `$.chains[${idx}]`))
    : undefined;
  return {
    hub: asAddress(obj["hub"], "$.hub"),
    usdc: asAddress(obj["usdc"], "$.usdc"),
    chainId: asPositiveInt(obj["chainId"], "$.chainId"),
    policyIds,
    platformFeeRecipient: asAddress(obj["platformFeeRecipient"], "$.platformFeeRecipient"),
    arbitrationCostRecipient: asAddress(obj["arbitrationCostRecipient"], "$.arbitrationCostRecipient"),
    ...(tokens !== undefined ? { tokens } : {}),
    ...(chains !== undefined ? { chains } : {}),
  };
}

function resolveBase(baseUrl?: string): string {
  const explicit =
    baseUrl ?? (typeof process !== "undefined" ? process.env["NEXT_PUBLIC_API_URL"] : undefined) ?? API_BASE;
  return explicit.replace(/\/+$/, "");
}

/** GET /config/deal-defaults, validated. Throws ApiError/ApiValidationError. */
export async function fetchDealDefaults(options: DealDefaultsFetchOptions = {}): Promise<DealDefaults> {
  const impl = options.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await impl(`${resolveBase(options.baseUrl)}/config/deal-defaults`, {
      method: "GET",
      credentials: "include",
    });
  } catch (error) {
    throw new ApiValidationError("$.network", error instanceof Error ? error.message : "network unreachable");
  }
  const text = await res.text();
  if (!res.ok) {
    let message = text;
    try {
      const parsed = JSON.parse(text) as { error?: unknown };
      if (parsed && typeof parsed.error === "string") message = parsed.error;
    } catch {
      // keep raw text
    }
    throw new ApiValidationError(`GET /config/deal-defaults (${res.status})`, message);
  }
  return validateDealDefaults(text ? JSON.parse(text) : {});
}

export interface AgreementBinding {
  readonly hub: string;
  readonly token: string;
  readonly chainId: number;
  readonly tokenSymbol?: string;
  readonly tokenDecimals?: number;
  readonly supportsEip3009?: boolean;
  /** policy slot -> bytes32 id, for the 8 DealTerms policy fields. */
  readonly policyIds: Readonly<Record<PolicyKey, string>>;
  readonly platformFeeRecipient: string;
  readonly arbitrationCostRecipient: string;
}

/** The agreement-binding fields derived ONLY from verified configuration. */
export function agreementBindingFromDefaults(
  defaults: DealDefaults,
  selection?: { readonly chainId?: number; readonly tokenAddress?: string },
): AgreementBinding {
  const chain =
    selection?.chainId !== undefined
      ? defaults.chains?.find((c) => c.chainId === selection.chainId) ?? defaults.chains?.[0]
      : defaults.chains?.[0];
  const tokens = chain?.tokens ?? defaults.tokens;
  const tok =
    selection?.tokenAddress && tokens
      ? tokens.find((t) => t.address.toLowerCase() === selection.tokenAddress!.toLowerCase()) ?? tokens[0]
      : tokens?.[0];
  const hub = chain?.hub ?? defaults.hub;
  const chainId = chain?.chainId ?? defaults.chainId;
  const token = tok?.address ?? chain?.usdc ?? defaults.usdc;
  const policyIds = chain?.policyIds ?? defaults.policyIds;
  const platformFeeRecipient = chain?.platformFeeRecipient ?? defaults.platformFeeRecipient;
  const arbitrationCostRecipient = chain?.arbitrationCostRecipient ?? defaults.arbitrationCostRecipient;
  return {
    hub,
    token,
    chainId,
    ...(tok ? { tokenSymbol: tok.symbol, tokenDecimals: tok.decimals, supportsEip3009: tok.supportsEip3009 } : {}),
    policyIds: { ...policyIds },
    platformFeeRecipient,
    arbitrationCostRecipient,
  };
}

/**
 * Merge verified configuration into draft terms. The returned object is
 * suitable for POST /drafts: it carries the real hub/token/chainId, the eight
 * policy ids (never an empty map), and the configured recipients — never the
 * creator wallet.
 */
export function withAgreementBinding<T extends Record<string, unknown>>(
  terms: T,
  defaults: DealDefaults,
): T & {
  hub: string;
  token: string;
  chainId: number;
  policyIds: Readonly<Record<PolicyKey, string>>;
  platformFeeRecipient: string;
  arbitrationCostRecipient: string;
} {
  const binding = agreementBindingFromDefaults(defaults);
  return {
    ...terms,
    hub: binding.hub,
    token: binding.token,
    chainId: binding.chainId,
    policyIds: binding.policyIds,
    platformFeeRecipient: binding.platformFeeRecipient,
    arbitrationCostRecipient: binding.arbitrationCostRecipient,
  };
}

export interface AgreementDisplay {
  readonly hub: string;
  readonly token: string;
  readonly chainId: number;
  readonly policies: readonly { readonly slot: PolicyKey; readonly id: string }[];
  readonly platformFeeRecipient: string;
  readonly arbitrationCostRecipient: string;
}

/** Human-reviewable summary shown BEFORE signing acceptance/funding. */
export function describeAgreement(defaults: DealDefaults): AgreementDisplay {
  return {
    hub: defaults.hub,
    token: defaults.usdc,
    chainId: defaults.chainId,
    policies: POLICY_KEYS.map((slot) => ({ slot, id: defaults.policyIds[slot] })),
    platformFeeRecipient: defaults.platformFeeRecipient,
    arbitrationCostRecipient: defaults.arbitrationCostRecipient,
  };
}
