// Verified deal configuration endpoint (Phase 4 + multi-chain/multi-token).
//
// GET /config/deal-defaults exposes the deployment-derived agreement binding so
// the web never invents an empty policy map or a creator-wallet recipient:
//   { hub, usdc, chainId, policyIds{...}, platformFeeRecipient,
//     arbitrationCostRecipient, tokens?, chains? }
//
// Supports single-chain env vars (HUB_ADDRESS, USDC_ADDRESS, optional USDT_ADDRESS)
// as well as multi-chain JSON (MIDMAN_CHAINS_JSON).

import type { FastifyInstance } from "fastify";
import { findKnownToken, getChainMetadata } from "@midman/shared";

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

export interface TokenDefault {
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
  readonly tokens: readonly TokenDefault[];
  readonly policyIds: Readonly<Record<PolicyKey, string>>;
  readonly platformFeeRecipient: string;
  readonly arbitrationCostRecipient: string;
  readonly readinessRequiredPolicyId?: string;
  readonly categoryPolicyIds?: Readonly<Record<string, string>>;
  readonly rpcUrls?: readonly string[];
}

export interface DealDefaults {
  readonly hub: string;
  readonly usdc: string;
  readonly chainId: number;
  readonly policyIds: Readonly<Record<PolicyKey, string>>;
  readonly platformFeeRecipient: string;
  readonly arbitrationCostRecipient: string;
  readonly readinessRequiredPolicyId?: string;
  readonly tokens?: readonly TokenDefault[];
  readonly chains?: readonly ChainDealDefaults[];
}

export const READINESS_TIER_MAX_SECONDS = 10_800;

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const DEFAULT_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const DEFAULT_CHAIN_ID = 8453;

export class DealDefaultsError extends Error {
  readonly statusCode = 500;
  constructor(message: string) {
    super(message);
    this.name = "DealDefaultsError";
  }
}

function requireAddress(value: unknown, field: string): string {
  if (typeof value !== "string" || !ADDRESS_RE.test(value)) {
    throw new DealDefaultsError(`${field} must be a configured 0x address`);
  }
  return value;
}

function requireHash(value: unknown, field: string): string {
  if (typeof value !== "string" || !HASH_RE.test(value)) {
    throw new DealDefaultsError(`${field} must be a bytes32 policy id`);
  }
  return value;
}

function parseJsonObject(raw: string | undefined, field: string): Record<string, unknown> {
  if (raw === undefined || raw.trim() === "") return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("not an object");
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    throw new DealDefaultsError(`${field} must be a JSON object (${error instanceof Error ? error.message : "invalid"})`);
  }
}

function readChainId(env: NodeJS.ProcessEnv): number {
  const raw = env["BASE_CHAIN_ID"] ?? env["CHAIN_ID"];
  if (raw === undefined || raw.trim() === "") return DEFAULT_CHAIN_ID;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new DealDefaultsError("BASE_CHAIN_ID must be a positive integer");
  return n;
}

function requireDecimals(raw: unknown, fallback: number, field: string): number {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const n = typeof raw === "string" ? Number(raw) : raw;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 6 || n > 18) {
    throw new DealDefaultsError(`${field} must be an integer between 6 and 18`);
  }
  return n;
}

function parseTokenEntry(chainId: number, raw: unknown, index: number): TokenDefault {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new DealDefaultsError(`MIDMAN_CHAINS_JSON token[${index}] must be an object`);
  }
  const rec = raw as Record<string, unknown>;
  const address = requireAddress(rec["address"], `MIDMAN_CHAINS_JSON token[${index}].address`);
  const known = findKnownToken(chainId, address);
  const symbolRaw = typeof rec["symbol"] === "string" && rec["symbol"].trim() !== "" ? rec["symbol"].trim().toUpperCase() : known?.symbol;
  if (!symbolRaw) {
    throw new DealDefaultsError(`MIDMAN_CHAINS_JSON token[${index}].symbol required for unknown token ${address}`);
  }
  const decimals = requireDecimals(rec["decimals"], known?.decimals ?? 6, `token[${index}].decimals`);
  const supportsEip3009 =
    typeof rec["supportsEip3009"] === "boolean"
      ? rec["supportsEip3009"]
      : known?.supportsEip3009 ?? (decimals === 6 && symbolRaw === "USDC");
  const resetApprovalBeforeIncrease =
    typeof rec["resetApprovalBeforeIncrease"] === "boolean"
      ? rec["resetApprovalBeforeIncrease"]
      : known?.resetApprovalBeforeIncrease;
  const name =
    typeof rec["name"] === "string" && rec["name"].trim() !== ""
      ? rec["name"].trim()
      : known?.name ?? symbolRaw;
  return {
    symbol: symbolRaw,
    name,
    address,
    decimals,
    supportsEip3009,
    ...(resetApprovalBeforeIncrease ? { resetApprovalBeforeIncrease: true } : {}),
  };
}

function parseChainEntry(raw: unknown, index: number, options: BuildDealDefaultsOptions): ChainDealDefaults {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new DealDefaultsError(`MIDMAN_CHAINS_JSON[${index}] must be an object`);
  }
  const rec = raw as Record<string, unknown>;
  const chainId = Number(rec["chainId"]);
  if (!Number.isInteger(chainId) || chainId <= 0) {
    throw new DealDefaultsError(`MIDMAN_CHAINS_JSON[${index}].chainId must be a positive integer`);
  }
  const meta = getChainMetadata(chainId);
  const hub = requireAddress(rec["hub"], `MIDMAN_CHAINS_JSON[${index}].hub`);
  const platformFeeRecipient = requireAddress(
    rec["platformFeeRecipient"],
    `MIDMAN_CHAINS_JSON[${index}].platformFeeRecipient`,
  );
  const arbitrationCostRecipient = requireAddress(
    rec["arbitrationCostRecipient"],
    `MIDMAN_CHAINS_JSON[${index}].arbitrationCostRecipient`,
  );
  const rawPolicies =
    typeof rec["policyIds"] === "object" && rec["policyIds"] !== null && !Array.isArray(rec["policyIds"])
      ? (rec["policyIds"] as Record<string, unknown>)
      : {};
  const mergedPolicies: Record<string, unknown> = { ...rawPolicies, ...(options.policyIds ?? {}) };
  const policyIds = {} as Record<PolicyKey, string>;
  for (const key of POLICY_KEYS) {
    policyIds[key] = requireHash(mergedPolicies[key], `MIDMAN_CHAINS_JSON[${index}].policyIds.${key}`);
  }
  const rawTokens = Array.isArray(rec["tokens"]) ? rec["tokens"] : [];
  let tokens: TokenDefault[];
  if (rawTokens.length > 0) {
    tokens = rawTokens.map((entry, idx) => parseTokenEntry(chainId, entry, idx));
  } else {
    const usdcAddr = requireAddress(rec["usdc"], `MIDMAN_CHAINS_JSON[${index}].usdc`);
    const known = findKnownToken(chainId, usdcAddr);
    tokens = [
      {
        symbol: known?.symbol ?? "USDC",
        name: known?.name ?? "USD Coin",
        address: usdcAddr,
        decimals: known?.decimals ?? 6,
        supportsEip3009: known?.supportsEip3009 ?? true,
      },
    ];
  }
  const usdc = typeof rec["usdc"] === "string" && ADDRESS_RE.test(rec["usdc"]) ? rec["usdc"] : tokens[0]!.address;
  const readinessReq =
    typeof rec["readinessRequiredPolicyId"] === "string" && rec["readinessRequiredPolicyId"].trim() !== ""
      ? requireHash(rec["readinessRequiredPolicyId"].trim(), `MIDMAN_CHAINS_JSON[${index}].readinessRequiredPolicyId`)
      : undefined;

  let categoryPolicyIds: Record<string, string> | undefined;
  if (rec["categoryPolicyIds"] !== undefined) {
    if (typeof rec["categoryPolicyIds"] !== "object" || rec["categoryPolicyIds"] === null || Array.isArray(rec["categoryPolicyIds"])) {
      throw new DealDefaultsError(`MIDMAN_CHAINS_JSON[${index}].categoryPolicyIds must be an object`);
    }
    categoryPolicyIds = {};
    for (const [k, v] of Object.entries(rec["categoryPolicyIds"] as Record<string, unknown>)) {
      categoryPolicyIds[k] = requireHash(v, `MIDMAN_CHAINS_JSON[${index}].categoryPolicyIds.${k}`);
    }
  }

  let rpcUrls: string[] | undefined;
  if (rec["rpcUrls"] !== undefined) {
    if (!Array.isArray(rec["rpcUrls"])) {
      throw new DealDefaultsError(`MIDMAN_CHAINS_JSON[${index}].rpcUrls must be an array`);
    }
    rpcUrls = rec["rpcUrls"].map((u) => String(u).trim()).filter(Boolean);
  }

  return {
    chainId,
    name: typeof rec["name"] === "string" && rec["name"].trim() !== "" ? rec["name"].trim() : meta?.name ?? `Chain ${chainId}`,
    nativeSymbol:
      typeof rec["nativeSymbol"] === "string" && rec["nativeSymbol"].trim() !== ""
        ? rec["nativeSymbol"].trim()
        : meta?.nativeSymbol ?? "ETH",
    explorerUrl:
      typeof rec["explorerUrl"] === "string" && rec["explorerUrl"].trim() !== ""
        ? rec["explorerUrl"].trim()
        : meta?.explorerUrl ?? "https://basescan.org",
    hub,
    usdc,
    tokens,
    policyIds,
    platformFeeRecipient,
    arbitrationCostRecipient,
    ...(readinessReq !== undefined ? { readinessRequiredPolicyId: readinessReq } : {}),
    ...(categoryPolicyIds !== undefined ? { categoryPolicyIds } : {}),
    ...(rpcUrls !== undefined ? { rpcUrls } : {}),
  };
}

export interface BuildDealDefaultsOptions {
  /** Overrides per policy slot (e.g. loaded from a registered manifest). */
  readonly policyIds?: Partial<Record<PolicyKey, string>>;
}

/**
 * Build the deal defaults from environment (or injected policy ids). Fails
 * loudly when a required address/policy id is missing or malformed — an empty
 * or partial configuration must never reach the client.
 */
export function buildDealDefaults(
  env: NodeJS.ProcessEnv = process.env,
  options: BuildDealDefaultsOptions = {},
): DealDefaults {
  const chainsRaw = (env["MIDMAN_CHAINS_JSON"] ?? "").trim();
  if (chainsRaw !== "") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(chainsRaw);
    } catch (error) {
      throw new DealDefaultsError(
        `MIDMAN_CHAINS_JSON must be a valid JSON array (${error instanceof Error ? error.message : "invalid"})`,
      );
    }
    if (!Array.isArray(parsed) || parsed.length === 0) {
      throw new DealDefaultsError("MIDMAN_CHAINS_JSON must be a non-empty JSON array");
    }
    const chains = parsed.map((entry, idx) => parseChainEntry(entry, idx, options));
    const primary = chains[0]!;
    return {
      hub: primary.hub,
      usdc: primary.usdc,
      chainId: primary.chainId,
      policyIds: primary.policyIds,
      platformFeeRecipient: primary.platformFeeRecipient,
      arbitrationCostRecipient: primary.arbitrationCostRecipient,
      ...(primary.readinessRequiredPolicyId !== undefined
        ? { readinessRequiredPolicyId: primary.readinessRequiredPolicyId }
        : {}),
      tokens: primary.tokens,
      chains,
    };
  }

  const envPolicies = parseJsonObject(env["MIDMAN_POLICY_IDS"] ?? env["POLICY_IDS"], "MIDMAN_POLICY_IDS");
  const merged: Record<string, unknown> = { ...envPolicies, ...(options.policyIds ?? {}) };
  const policyIds = {} as Record<PolicyKey, string>;
  for (const key of POLICY_KEYS) {
    policyIds[key] = requireHash(merged[key], `policyIds.${key}`);
  }
  const readinessReqRaw = (env["MIDMAN_READINESS_REQUIRED_POLICY_ID"] ?? "").trim();
  const readinessRequiredPolicyId =
    readinessReqRaw !== "" ? requireHash(readinessReqRaw, "MIDMAN_READINESS_REQUIRED_POLICY_ID") : undefined;
  const hub = requireAddress(env["HUB_ADDRESS"], "HUB_ADDRESS");
  const usdc = requireAddress(env["USDC_ADDRESS"] ?? DEFAULT_USDC, "USDC_ADDRESS");
  const chainId = readChainId(env);
  const platformFeeRecipient = requireAddress(env["PLATFORM_FEE_RECIPIENT"], "PLATFORM_FEE_RECIPIENT");
  const arbitrationCostRecipient = requireAddress(
    env["ARBITRATION_COST_RECIPIENT"],
    "ARBITRATION_COST_RECIPIENT",
  );

  const knownUsdc = findKnownToken(chainId, usdc);
  const usdcDecimals = requireDecimals(env["USDC_DECIMALS"], knownUsdc?.decimals ?? 6, "USDC_DECIMALS");
  const tokens: TokenDefault[] = [
    {
      symbol: knownUsdc?.symbol ?? "USDC",
      name: knownUsdc?.name ?? "USD Coin",
      address: usdc,
      decimals: usdcDecimals,
      supportsEip3009: knownUsdc?.supportsEip3009 ?? usdcDecimals === 6,
      ...(knownUsdc?.resetApprovalBeforeIncrease ? { resetApprovalBeforeIncrease: true } : {}),
    },
  ];
  const usdtRaw = (env["USDT_ADDRESS"] ?? "").trim();
  if (usdtRaw !== "") {
    const usdt = requireAddress(usdtRaw, "USDT_ADDRESS");
    if (usdt.toLowerCase() !== usdc.toLowerCase()) {
      const knownUsdt = findKnownToken(chainId, usdt);
      const usdtDecimals = requireDecimals(env["USDT_DECIMALS"], knownUsdt?.decimals ?? usdcDecimals, "USDT_DECIMALS");
      tokens.push({
        symbol: "USDT",
        name: knownUsdt?.name ?? "Tether USD",
        address: usdt,
        decimals: usdtDecimals,
        supportsEip3009: false,
        ...(knownUsdt?.resetApprovalBeforeIncrease ? { resetApprovalBeforeIncrease: true } : {}),
      });
    }
  }

  const meta = getChainMetadata(chainId);
  const categoryMap = parseJsonObject(env["MIDMAN_CATEGORY_POLICY_IDS"], "MIDMAN_CATEGORY_POLICY_IDS");
  const categoryPolicyIds: Record<string, string> = {};
  for (const [k, v] of Object.entries(categoryMap)) {
    categoryPolicyIds[k] = requireHash(v, `MIDMAN_CATEGORY_POLICY_IDS.${k}`);
  }
  const singleChain: ChainDealDefaults = {
    chainId,
    name: meta?.name ?? `Chain ${chainId}`,
    nativeSymbol: meta?.nativeSymbol ?? "ETH",
    explorerUrl: meta?.explorerUrl ?? "https://basescan.org",
    hub,
    usdc,
    tokens,
    policyIds,
    platformFeeRecipient,
    arbitrationCostRecipient,
    ...(readinessRequiredPolicyId !== undefined ? { readinessRequiredPolicyId } : {}),
    ...(Object.keys(categoryPolicyIds).length > 0 ? { categoryPolicyIds } : {}),
  };

  return {
    hub,
    usdc,
    chainId,
    policyIds,
    platformFeeRecipient,
    arbitrationCostRecipient,
    ...(readinessRequiredPolicyId !== undefined ? { readinessRequiredPolicyId } : {}),
    tokens,
    chains: [singleChain],
  };
}

/** Find a configured chain deployment by chainId (returns undefined if env unconfigured or absent). */
export function findConfiguredChain(
  chainId: number,
  env: NodeJS.ProcessEnv = process.env,
): ChainDealDefaults | undefined {
  try {
    const defaults = buildDealDefaults(env);
    return defaults.chains?.find((c) => c.chainId === chainId);
  } catch {
    return undefined;
  }
}

/** Find a configured token on a configured chain. */
export function findConfiguredToken(
  chainId: number,
  tokenAddress: string | undefined | null,
  env: NodeJS.ProcessEnv = process.env,
): TokenDefault | undefined {
  if (!tokenAddress) return undefined;
  const chain = findConfiguredChain(chainId, env);
  if (!chain) return undefined;
  const want = tokenAddress.toLowerCase();
  return chain.tokens.find((t) => t.address.toLowerCase() === want);
}

/**
 * Resolve the readiness policy id for a deal duration: deals <= 3h require
 * MIDMAN_READINESS_REQUIRED_POLICY_ID when configured, otherwise the default.
 */
export function readinessPolicyIdFor(
  durationSeconds: number,
  defaults: Pick<DealDefaults, "policyIds" | "readinessRequiredPolicyId">,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (durationSeconds <= READINESS_TIER_MAX_SECONDS) {
    if (defaults.readinessRequiredPolicyId) return defaults.readinessRequiredPolicyId;
    const raw = (env["MIDMAN_READINESS_REQUIRED_POLICY_ID"] ?? "").trim();
    if (raw !== "") return requireHash(raw, "MIDMAN_READINESS_REQUIRED_POLICY_ID");
  }
  return defaults.policyIds.readiness;
}

/** Client-supplied draft fields that the server overrides from the deployment. */
export interface DraftBindingFields {
  readonly category: string;
  readonly hub: string;
  readonly token: string;
  readonly chainId: number;
  readonly policyIds: Record<string, string>;
  readonly platformFeeRecipient: string;
  readonly arbitrationCostRecipient: string;
  readonly deliverySeconds?: number;
  readonly inspectionSeconds?: number;
  readonly tokenSymbol?: string;
  readonly tokenDecimals?: number;
}

export type DraftBindingResult<T> = { ok: true; input: T; pinned: boolean } | { ok: false; error: string };

let warnedUnpinned = false;

/**
 * Optional per-category on-chain policy ids (MIDMAN_CATEGORY_POLICY_IDS, a JSON
 * map of category name -> bytes32), so the signed categoryPolicyId matches the
 * declared category's registered minimum. Falls back to policyIds.category.
 */
export function categoryPolicyIdFor(category: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const map = parseJsonObject(env["MIDMAN_CATEGORY_POLICY_IDS"], "MIDMAN_CATEGORY_POLICY_IDS");
  const id = map[category];
  if (id === undefined) return null;
  return requireHash(id, `MIDMAN_CATEGORY_POLICY_IDS.${category}`);
}

/**
 * Pin every economic/binding field of a new draft to the deployment's verified
 * configuration for the selected (chainId, token) — falling back to the primary
 * chain/token if the client sent an unconfigured chain or token.
 */
export function resolveDraftBinding<T extends DraftBindingFields>(
  input: T,
  env: NodeJS.ProcessEnv = process.env,
): DraftBindingResult<T> {
  let defaults: DealDefaults;
  let globalCategoryPolicy: string | null;
  try {
    defaults = buildDealDefaults(env);
    globalCategoryPolicy = categoryPolicyIdFor(String(input.category), env);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "Deal defaults unavailable";
    if (env["NODE_ENV"] === "production") {
      return { ok: false, error: `Deal configuration unavailable: ${reason}` };
    }
    if (!warnedUnpinned) {
      warnedUnpinned = true;
      console.warn(`[drafts] deal defaults not configured (${reason}); using client binding (development only)`);
    }
    return { ok: true, input, pinned: false };
  }

  const chains = defaults.chains ?? [];
  const requestedChain = Number(input.chainId);
  const chain = chains.find((c) => c.chainId === requestedChain) ?? chains[0];
  const activeChain: ChainDealDefaults = chain ?? {
    chainId: defaults.chainId,
    name: `Chain ${defaults.chainId}`,
    nativeSymbol: "ETH",
    explorerUrl: "https://basescan.org",
    hub: defaults.hub,
    usdc: defaults.usdc,
    tokens: [{ symbol: "USDC", name: "USD Coin", address: defaults.usdc, decimals: 6, supportsEip3009: true }],
    policyIds: defaults.policyIds,
    platformFeeRecipient: defaults.platformFeeRecipient,
    arbitrationCostRecipient: defaults.arbitrationCostRecipient,
    ...(defaults.readinessRequiredPolicyId ? { readinessRequiredPolicyId: defaults.readinessRequiredPolicyId } : {}),
  };

  const wantToken = String(input.token ?? "").toLowerCase();
  const matchedToken =
    activeChain.tokens.find((t) => t.address.toLowerCase() === wantToken) ?? activeChain.tokens[0]!;

  const categoryPolicy = activeChain.categoryPolicyIds?.[String(input.category)] ?? globalCategoryPolicy;
  const duration = Number(input.deliverySeconds ?? 0) + Number(input.inspectionSeconds ?? 0);
  const readinessPolicy =
    Number.isFinite(duration) && duration > 0
      ? readinessPolicyIdFor(duration, activeChain, env)
      : activeChain.policyIds.readiness;

  return {
    ok: true,
    pinned: true,
    input: {
      ...input,
      hub: activeChain.hub,
      token: matchedToken.address,
      chainId: activeChain.chainId,
      tokenSymbol: matchedToken.symbol,
      tokenDecimals: matchedToken.decimals,
      policyIds: {
        ...activeChain.policyIds,
        ...(categoryPolicy !== null ? { category: categoryPolicy } : {}),
        readiness: readinessPolicy,
      },
      platformFeeRecipient: activeChain.platformFeeRecipient,
      arbitrationCostRecipient: activeChain.arbitrationCostRecipient,
    },
  };
}

/**
 * Register GET /config/deal-defaults. Public: it carries no private data, only
 * the deployment's verified public binding.
 */
export function registerDealMetaRoutes(app: FastifyInstance): void {
  app.get("/config/deal-defaults", async (_req, reply) => {
    try {
      return buildDealDefaults();
    } catch (error) {
      return reply
        .code(error instanceof DealDefaultsError ? error.statusCode : 500)
        .send({ error: error instanceof Error ? error.message : "Deal defaults unavailable" });
    }
  });
}
