// Automated funding admission (risk role). The hub refuses fund() without a
// FundingAdmission signed by policies.admissionSigner() over the exact
// agreement digest, so this service is the gate every deal passes through.
// The admission key can only ALLOW new funding; it cannot settle, redirect or
// touch funded deals, which is why it may run as a hot key on the API host.
//
// A grant is issued only when every rule holds:
//   - the service is configured (ADMISSION_SIGNER_KEY) and not paused
//     (ADMISSION_PAUSED=1 is the kill switch),
//   - both parties have signed the full DealTerms,
//   - the draft's binding (recipients, hub, token, chain, policy ids) equals
//     the deployment defaults (no fee/arbitration-cost redirection),
//   - no party/recipient address is on ADMISSION_DENYLIST,
//   - principal <= ADMISSION_MAX_PRINCIPAL_UNITS (guarded launch cap),
//   - hub liabilities + this deal <= ADMISSION_MAX_EXPOSURE_UNITS (TVL cap,
//     fail closed when liabilities cannot be read),
//   - the buyer/seller pair's admitted volume in 24h stays within
//     AGGREGATE_PAIR_CAP_UNITS_PER_24H (split-deal abuse).
// Operators can still grant manually via POST /drafts/:id/admission.
import { randomBytes } from "node:crypto";
import type { Address, Hash, Hex } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { toUsd6Units } from "@midman/shared";
import type { ChainReader } from "@midman/chain";
import type { Store } from "../db.js";
import { auditLog } from "../audit.js";
import {
  buildDealDefaults,
  categoryPolicyIdFor,
  POLICY_KEYS,
  readinessPolicyIdFor,
  type ChainDealDefaults,
  type TokenDefault,
} from "../dealsMeta.js";
import type { ChainRuntime } from "../routes.js";
import { buildFullTerms } from "../fullTerms.js";
import { fundingAdmissionTypedData } from "../chainActions.js";
import type { CanonicalTerms } from "../terms.js";

export const DEFAULT_ADMISSION_TTL_SECONDS = 86_400;
const PAIR_WINDOW_SECONDS = 86_400;
const PAIR_SCOPE = "admission-pair";
const PENDING_EXPOSURE_SCOPE = "admission.pending-exposure";
const PENDING_EXPOSURE_KEY = "global";

const storeLocks = new WeakMap<Store, Promise<unknown>>();

function withStoreAdmissionLock<T>(store: Store, fn: () => Promise<T>): Promise<T> {
  const prev = storeLocks.get(store) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  storeLocks.set(store, settled);
  return next;
}

export interface AdmissionRules {
  readonly paused: boolean;
  readonly maxPrincipalUnits: bigint | null;
  readonly maxExposureUnits: bigint | null;
  readonly pairCapUnits24h: bigint | null;
  readonly denylist: ReadonlySet<string>;
  readonly ttlSeconds: number;
}

export interface AdmissionGrant {
  readonly minPolicyId: string;
  readonly admissionNonce: string;
  readonly expiresAt: string;
  readonly signature: string;
}

export type AdmissionDecision =
  | { readonly ok: true; readonly admission: AdmissionGrant; readonly reused: boolean }
  | { readonly ok: false; readonly status: number; readonly reason: string };

export interface AdmissionDeps {
  readonly store: Store;
  readonly reader: ChainReader | null;
  readonly hub: Address | null;
  readonly chains?: ReadonlyMap<number, ChainRuntime>;
}

function optionalUnits(raw: string | undefined): bigint | null {
  const value = (raw ?? "").trim();
  if (value === "" || !/^[0-9]+$/.test(value)) return null;
  return BigInt(value);
}

export function admissionRulesFromEnv(env: NodeJS.ProcessEnv = process.env): AdmissionRules {
  const ttl = Number(env["ADMISSION_TTL_SECONDS"] ?? DEFAULT_ADMISSION_TTL_SECONDS);
  return {
    paused: env["ADMISSION_PAUSED"] === "1",
    maxPrincipalUnits: optionalUnits(env["ADMISSION_MAX_PRINCIPAL_UNITS"]),
    maxExposureUnits: optionalUnits(env["ADMISSION_MAX_EXPOSURE_UNITS"]),
    pairCapUnits24h: optionalUnits(env["AGGREGATE_PAIR_CAP_UNITS_PER_24H"]),
    denylist: new Set(
      (env["ADMISSION_DENYLIST"] ?? "")
        .split(",")
        .map((entry) => entry.trim().toLowerCase())
        .filter(Boolean),
    ),
    ttlSeconds: Number.isInteger(ttl) && ttl > 0 && ttl <= DEFAULT_ADMISSION_TTL_SECONDS ? ttl : DEFAULT_ADMISSION_TTL_SECONDS,
  };
}

/** Admission signer from ADMISSION_SIGNER_KEY; null when the service is not configured. */
export function admissionSignerFromEnv(env: NodeJS.ProcessEnv = process.env): PrivateKeyAccount | null {
  const raw = (env["ADMISSION_SIGNER_KEY"] ?? "").trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(raw)) return null;
  return privateKeyToAccount(raw as Hex);
}

const deny = (status: number, reason: string): AdmissionDecision => ({ ok: false, status, reason });

/** Binding fields that must equal the configured deployment for the chosen chain + token. */
function checkBindingAndResolve(
  terms: CanonicalTerms,
  env: NodeJS.ProcessEnv,
): { mismatch: string | null; chain: ChainDealDefaults | null; token: TokenDefault | null } {
  let defaults;
  let globalCategoryPolicy: string | null;
  try {
    defaults = buildDealDefaults(env);
    globalCategoryPolicy = categoryPolicyIdFor(String(terms["category"] ?? ""), env);
  } catch (error) {
    return {
      mismatch: `deployment defaults unavailable (${error instanceof Error ? error.message : "invalid"})`,
      chain: null,
      token: null,
    };
  }
  const same = (a: string | undefined, b: string) => (a ?? "").toLowerCase() === b.toLowerCase();
  const chainId = Number(terms["chainId"]);
  const chains = defaults.chains ?? [];
  const matchedChain =
    chains.find((c) => c.chainId === chainId) ??
    (defaults.chainId === chainId
      ? {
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
        }
      : undefined);
  if (!matchedChain) return { mismatch: "chainId", chain: null, token: null };
  if (!same(terms["platformFeeRecipient"], matchedChain.platformFeeRecipient)) {
    return { mismatch: "platformFeeRecipient", chain: matchedChain, token: null };
  }
  if (!same(terms["arbitrationCostRecipient"], matchedChain.arbitrationCostRecipient)) {
    return { mismatch: "arbitrationCostRecipient", chain: matchedChain, token: null };
  }
  if (!same(terms["hub"], matchedChain.hub)) {
    return { mismatch: "hub", chain: matchedChain, token: null };
  }
  const matchedToken = matchedChain.tokens.find((t) => same(terms["token"], t.address)) ?? null;
  if (!matchedToken) {
    return { mismatch: "token", chain: matchedChain, token: null };
  }
  const categoryPolicy = matchedChain.categoryPolicyIds?.[String(terms["category"] ?? "")] ?? globalCategoryPolicy;
  const duration = Number(terms["deliverySeconds"] ?? "0") + Number(terms["inspectionSeconds"] ?? "0");
  for (const key of POLICY_KEYS) {
    const expected =
      key === "category" && categoryPolicy !== null
        ? categoryPolicy
        : key === "readiness" && Number.isFinite(duration) && duration > 0
          ? readinessPolicyIdFor(duration, matchedChain, env)
          : matchedChain.policyIds[key];
    if (!same(terms[`policy:${key}`], expected)) {
      return { mismatch: `policy:${key}`, chain: matchedChain, token: matchedToken };
    }
  }
  return { mismatch: null, chain: matchedChain, token: matchedToken };
}

async function totalProtocolLiabilitiesUsd6(
  deps: AdmissionDeps,
  chain: ChainDealDefaults | null,
  primaryDecimals: number,
): Promise<bigint> {
  if (deps.chains && deps.chains.size > 0) {
    let sum = 0n;
    for (const rt of deps.chains.values()) {
      if (!rt.reader) continue;
      if (typeof rt.reader.getTokenLiabilities === "function" && rt.tokens.length > 0) {
        for (const tok of rt.tokens) {
          const liab = await rt.reader.getTokenLiabilities(rt.hub, tok.address as Address);
          sum += toUsd6Units(liab, tok.decimals);
        }
      } else {
        const dec = rt.tokens[0]?.decimals ?? 6;
        const liab = await rt.reader.getLiabilities(rt.hub);
        sum += toUsd6Units(liab, dec);
      }
    }
    return sum;
  }
  if (!deps.reader || !deps.hub) throw new Error("No reader");
  if (typeof deps.reader.getTokenLiabilities === "function" && chain && chain.tokens.length > 0) {
    let sum = 0n;
    for (const tok of chain.tokens) {
      const liab = await deps.reader.getTokenLiabilities(deps.hub, tok.address as Address);
      sum += toUsd6Units(liab, tok.decimals);
    }
    return sum;
  }
  const liabilities = await deps.reader.getLiabilities(deps.hub);
  return toUsd6Units(liabilities, primaryDecimals);
}

interface PairEntry {
  readonly units: string;
  readonly at: number;
}

interface PendingExposureEntry {
  readonly draftId: string;
  readonly dealId: string;
  readonly units: string;
  readonly expiresAt: number;
}

function pairKey(buyer: string, seller: string): string {
  return [buyer.toLowerCase(), seller.toLowerCase()].sort().join(":");
}

async function pairVolume(
  store: Store,
  key: string,
  nowSeconds: number,
  forUpdate = false,
): Promise<{ total: bigint; entries: PairEntry[] }> {
  const raw = (forUpdate && typeof store.authGetForUpdate === "function"
    ? await store.authGetForUpdate(PAIR_SCOPE, key)
    : await store.authGet(PAIR_SCOPE, key)) as PairEntry[] | null;
  const entries = (Array.isArray(raw) ? raw : []).filter((entry) => nowSeconds - entry.at < PAIR_WINDOW_SECONDS);
  return { total: entries.reduce((sum, entry) => sum + BigInt(entry.units), 0n), entries };
}

async function pendingExposureEntries(
  store: Store,
  deps: Pick<AdmissionDeps, "reader" | "hub">,
  nowSeconds: number,
  forUpdate = false,
): Promise<{ total: bigint; entries: PendingExposureEntry[] }> {
  const raw = (forUpdate && typeof store.authGetForUpdate === "function"
    ? await store.authGetForUpdate(PENDING_EXPOSURE_SCOPE, PENDING_EXPOSURE_KEY)
    : await store.authGet(PENDING_EXPOSURE_SCOPE, PENDING_EXPOSURE_KEY)) as PendingExposureEntry[] | null;
  const kept: PendingExposureEntry[] = [];
  for (const entry of Array.isArray(raw) ? raw : []) {
    if (!entry || typeof entry.draftId !== "string" || entry.expiresAt <= nowSeconds) continue;
    const d = await store.getDraft(entry.draftId);
    if (!d || d.status === "funded" || d.status === "settled" || d.status === "revoked") continue;
    if (deps.reader && deps.hub && typeof deps.reader.getDeal === "function" && /^0x[0-9a-fA-F]{64}$/.test(entry.dealId)) {
      try {
        const chainDeal = await deps.reader.getDeal(deps.hub, entry.dealId as Hash);
        if (chainDeal && chainDeal["funded"] === true) continue;
      } catch {
        // Keep entry if deal cannot be read on-chain.
      }
    }
    kept.push(entry);
  }
  const total = kept.reduce((sum, entry) => sum + BigInt(entry.units), 0n);
  return { total, entries: kept };
}

/**
 * Decide and (when allowed) sign a FundingAdmission for a draft. Idempotent:
 * an unexpired grant already on the draft is returned as-is.
 */
export async function requestAdmission(
  deps: AdmissionDeps,
  draftId: string,
  options: {
    readonly nowSeconds?: number;
    readonly env?: NodeJS.ProcessEnv;
    readonly signer?: PrivateKeyAccount | null;
    readonly rules?: AdmissionRules;
  } = {},
): Promise<AdmissionDecision> {
  const env = options.env ?? process.env;
  const now = options.nowSeconds ?? Math.floor(Date.now() / 1_000);
  const signer = options.signer !== undefined ? options.signer : admissionSignerFromEnv(env);
  const rules = options.rules ?? admissionRulesFromEnv(env);

  if (signer === null) return deny(503, "Automated admission is not configured (ADMISSION_SIGNER_KEY)");
  if (rules.paused) return deny(503, "Admission is paused");

  return withStoreAdmissionLock(deps.store, async () => {
    const run = async (txStore: Store): Promise<AdmissionDecision> => {
      const draft = await txStore.getDraft(draftId);
      if (!draft) return deny(404, "Draft not found");
      const terms = draft.terms as CanonicalTerms;

      const existing = draft.admission as Record<string, string> | null;
      if (
        existing &&
        typeof existing["signature"] === "string" &&
        typeof existing["expiresAt"] === "string" &&
        Number(existing["expiresAt"]) > now + 300
      ) {
        return {
          ok: true,
          reused: true,
          admission: {
            minPolicyId: existing["minPolicyId"]!,
            admissionNonce: existing["admissionNonce"]!,
            expiresAt: existing["expiresAt"]!,
            signature: existing["signature"]!,
          },
        };
      }

      const signatures = (draft.signatures ?? {}) as Record<string, string>;
      if (!signatures["dealTerms:buyer"] || !signatures["dealTerms:seller"]) {
        return deny(409, "Both parties must sign the deal terms before admission");
      }

      const { mismatch, chain: matchedChain, token: matchedToken } = checkBindingAndResolve(terms, env);
      if (mismatch !== null) return deny(403, `Draft binding does not match the deployment: ${mismatch}`);

      const parties = ["buyer", "seller", "sellerPayout", "buyerRefund", "buyerBondRefund", "sellerBondRefund"]
        .map((field) => (terms[field] ?? "").toLowerCase())
        .filter(Boolean);
      if (parties.some((address) => rules.denylist.has(address))) return deny(403, "A party or recipient is not admitted");

      const parsedDec = Number(terms["tokenDecimals"] ?? matchedToken?.decimals ?? 6);
      const tokenDecimals = Number.isInteger(parsedDec) && parsedDec >= 6 && parsedDec <= 18 ? parsedDec : 6;
      const principal = BigInt(terms["principalUnits"] ?? "0");
      const funded = BigInt(terms["fundedUnits"] ?? terms["principalUnits"] ?? "0");
      const principalUsd6 = toUsd6Units(principal, tokenDecimals);
      const fundedUsd6 = toUsd6Units(funded, tokenDecimals);
      if (rules.maxPrincipalUnits !== null && principalUsd6 > rules.maxPrincipalUnits) {
        return deny(403, `Principal exceeds the current per-deal limit (${rules.maxPrincipalUnits} units)`);
      }

      const chainRt = deps.chains?.get(Number(terms["chainId"]));
      const effectiveReader = chainRt?.reader ?? deps.reader;
      const effectiveHub = chainRt?.hub ?? deps.hub;

      let pendingExposure: { total: bigint; entries: PendingExposureEntry[] } | null = null;
      if (rules.maxExposureUnits !== null) {
        if (!effectiveReader || !effectiveHub) return deny(503, "Exposure cap configured but the hub cannot be read");
        let liabilitiesUsd6: bigint;
        try {
          liabilitiesUsd6 = await totalProtocolLiabilitiesUsd6(
            deps,
            matchedChain,
            matchedChain?.tokens[0]?.decimals ?? tokenDecimals,
          );
        } catch {
          return deny(503, "Hub liabilities could not be read (exposure cap fails closed)");
        }
        pendingExposure = await pendingExposureEntries(txStore, { reader: effectiveReader, hub: effectiveHub }, now, true);
        if (liabilitiesUsd6 + pendingExposure.total + fundedUsd6 > rules.maxExposureUnits) {
          return deny(403, "Platform exposure limit reached; try again later");
        }
      }

      const key = pairKey(terms["buyer"] ?? "", terms["seller"] ?? "");
      const pair = await pairVolume(txStore, key, now, true);
      if (rules.pairCapUnits24h !== null && pair.total + fundedUsd6 > rules.pairCapUnits24h) {
        return deny(403, "This buyer/seller pair has reached its 24h volume limit");
      }

      let agreementDigest: Hash;
      try {
        agreementDigest = buildFullTerms(terms, terms["hub"] as Address).agreementDigest;
      } catch (error) {
        return deny(400, `Draft terms are incomplete (${error instanceof Error ? error.message : "invalid"})`);
      }
      const minPolicyId = terms["policy:category"] ?? "";
      const admissionNonce = `0x${randomBytes(32).toString("hex")}`;
      const expiresAt = String(now + rules.ttlSeconds);
      const typed = fundingAdmissionTypedData({
        chainId: Number(terms["chainId"]),
        hub: terms["hub"] as Address,
        agreementDigest,
        minPolicyId,
        admissionNonce,
        expiresAt,
        expectedUnfunded: true,
      });
      const signature = await signer.signTypedData(typed as unknown as Parameters<PrivateKeyAccount["signTypedData"]>[0]);

      const admission: AdmissionGrant = { minPolicyId, admissionNonce, expiresAt, signature };
      await txStore.updateDraft(draft.id, { admission: { ...admission }, status: "admitted" });
      await txStore.authPut(
        PAIR_SCOPE,
        key,
        [...pair.entries, { units: fundedUsd6.toString(), at: now }],
        // Row TTL is wall-clock (the store expires rows against real time).
        new Date(Date.now() + PAIR_WINDOW_SECONDS * 1_000).toISOString(),
      );
      if (pendingExposure === null) {
        pendingExposure = await pendingExposureEntries(
          txStore,
          { reader: effectiveReader, hub: effectiveHub },
          now,
          true,
        );
      }
      const maxPendingTtl = Math.max(rules.ttlSeconds, 1);
      await txStore.authPut(
        PENDING_EXPOSURE_SCOPE,
        PENDING_EXPOSURE_KEY,
        [
          ...pendingExposure.entries.filter((entry) => entry.draftId !== draft.id),
          {
            draftId: draft.id,
            dealId: draft.dealId,
            units: fundedUsd6.toString(),
            expiresAt: Number(expiresAt),
          },
        ],
        new Date(Date.now() + maxPendingTtl * 1_000).toISOString(),
      );
      auditLog({
        actor: signer.address,
        action: "draft.admission.auto",
        dealId: draft.dealId,
        details: { principalUnits: principal.toString(), expiresAt },
      });
      return { ok: true, reused: false, admission };
    };

    return typeof deps.store.withTransaction === "function" ? deps.store.withTransaction(run) : run(deps.store);
  });
}
