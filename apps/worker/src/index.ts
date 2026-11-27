// Worker entry: durable inline loop over the relay outbox plus periodic
// passes (reminders, reconciliation, progression, escape). BullMQ/Redis
// scale-out is a Phase 10 cutover; durability comes from the outbox table
// (pg-backed in hosted environments) and idempotency keys, not the runner.
import { pathToFileURL } from "node:url";
import type { Address } from "viem";
import type { ChainReader } from "@midman/chain";
import { createViemReader } from "@midman/chain";
import { auditLog, closeStore, createStore, type Store } from "@midman/store";
import { sponsorConfigFromEnv, createRelayProcessor } from "./relay.js";
import {
  RelayProcessor,
  reconcileSubmitted,
  relayRecoverySnapshot,
  defaultSponsorshipBudget,
} from "./reliability/hardening.js";
import { AbuseControls } from "./reliability/abuse.js";
import { RpcPool } from "./reliability/rpcPool.js";
import { WorkerIndexer } from "./indexer.js";
import { progressionPass, escapePass } from "./progression.js";
import { reconcile } from "./reconcile.js";
import { remindersPass } from "./reminders.js";
import { runMonitoringPass, makeSinkFromEnv } from "./monitoring/index.js";
import { CapacityMeter, assess, pauseRecommendation } from "./capacity/capacity.js";
import { runAllDrills } from "./drills/index.js";
import { restoreDrillWithLocalStore } from "./drills/restore.js";
import { outageDrill, simulatedOutageDeps } from "./drills/outage.js";
import { keeperFromEnv, runOutageKeeper, type KeeperMemory } from "./outage/keeper.js";

export const QUEUES = ["reminders", "relay", "reconciliation", "progression"] as const;
export type QueueName = (typeof QUEUES)[number];

export interface JobResult {
  readonly queue: QueueName;
  readonly dedupeKey: string;
  readonly note: string;
}

export function describeJob(queue: QueueName, dedupeKey: string): JobResult {
  return { queue, dedupeKey, note: "idempotent; re-check chain state before submit" };
}

export interface WorkerTokenConfig {
  readonly address: Address;
  readonly symbol: string;
  readonly decimals: number;
}

export interface WorkerEnv {
  readonly store: Store;
  readonly reader: ChainReader | null;
  readonly hub: Address | null;
  readonly usdc: Address;
  readonly chainId?: number;
  readonly rpcUrls?: readonly string[];
  readonly tokens?: readonly WorkerTokenConfig[];
}

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

function workerTokensFromSingleEnv(usdc: Address): WorkerTokenConfig[] {
  const tokens: WorkerTokenConfig[] = [{ address: usdc, symbol: "USDC", decimals: 6 }];
  const usdtRaw = (process.env["USDT_ADDRESS"] ?? "").trim();
  if (ADDRESS_RE.test(usdtRaw) && usdtRaw.toLowerCase() !== usdc.toLowerCase()) {
    tokens.push({ address: usdtRaw as Address, symbol: "USDT", decimals: 6 });
  }
  return tokens;
}

export function workerEnv(storeOverride?: Store): WorkerEnv {
  const rpcUrls = (process.env["BASE_RPC_URLS"] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const hub = (process.env["HUB_ADDRESS"] ?? "") as Address;
  const rawChainId = process.env["BASE_CHAIN_ID"] ?? process.env["CHAIN_ID"];
  const parsedChainId = rawChainId ? Number(rawChainId) : NaN;
  const chainId = Number.isInteger(parsedChainId) && parsedChainId > 0 ? parsedChainId : undefined;
  const usdc = (process.env["USDC_ADDRESS"] ?? "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913") as Address;
  return {
    store: storeOverride ?? createStore(),
    reader: rpcUrls.length > 0 ? createViemReader(rpcUrls, chainId) : null,
    hub: ADDRESS_RE.test(hub) ? hub : null,
    usdc,
    ...(chainId !== undefined ? { chainId } : {}),
    rpcUrls,
    tokens: workerTokensFromSingleEnv(usdc),
  };
}

/** Build one WorkerEnv per chain from MIDMAN_CHAINS_JSON (sharing one Store), else [workerEnv()]. */
export function workerEnvs(): WorkerEnv[] {
  const store = createStore();
  const chainsRaw = (process.env["MIDMAN_CHAINS_JSON"] ?? "").trim();
  if (chainsRaw === "") return [workerEnv(store)];
  try {
    const parsed = JSON.parse(chainsRaw) as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0) return [workerEnv(store)];
    const defaultRpcs = (process.env["BASE_RPC_URLS"] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    const envs: WorkerEnv[] = [];
    for (const raw of parsed) {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
      const rec = raw as Record<string, unknown>;
      const chainId = Number(rec["chainId"]);
      const hub = String(rec["hub"] ?? "");
      if (!Number.isInteger(chainId) || chainId <= 0 || !ADDRESS_RE.test(hub)) continue;
      const rpcUrls = Array.isArray(rec["rpcUrls"])
        ? rec["rpcUrls"].map((u) => String(u).trim()).filter(Boolean)
        : defaultRpcs;
      const rawTokens = Array.isArray(rec["tokens"]) ? rec["tokens"] : [];
      const tokens: WorkerTokenConfig[] = rawTokens
        .filter((t): t is Record<string, unknown> => typeof t === "object" && t !== null)
        .filter((t) => typeof t["address"] === "string" && ADDRESS_RE.test(t["address"]))
        .map((t) => ({
          address: t["address"] as Address,
          symbol: typeof t["symbol"] === "string" && t["symbol"] ? t["symbol"].toUpperCase() : "USDC",
          decimals: typeof t["decimals"] === "number" ? t["decimals"] : 6,
        }));
      const usdc =
        typeof rec["usdc"] === "string" && ADDRESS_RE.test(rec["usdc"])
          ? (rec["usdc"] as Address)
          : tokens[0]?.address ?? ("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address);
      envs.push({
        store,
        reader: rpcUrls.length > 0 ? createViemReader(rpcUrls, chainId) : null,
        hub: hub as Address,
        usdc,
        chainId,
        rpcUrls,
        tokens: tokens.length > 0 ? tokens : [{ address: usdc, symbol: "USDC", decimals: 6 }],
      });
    }
    return envs.length > 0 ? envs : [workerEnv(store)];
  } catch {
    return [workerEnv(store)];
  }
}

let sharedAbuse: AbuseControls | null = null;
const processors = new WeakMap<Store, Map<string, RelayProcessor>>();
const indexers = new WeakMap<Store, Map<string, WorkerIndexer>>();

function envScopeKey(env: WorkerEnv): string {
  return `${env.chainId ?? 0}:${(env.hub ?? "").toLowerCase()}`;
}

function abuseControls(): AbuseControls {
  return (sharedAbuse ??= new AbuseControls());
}

function fromBlockFromEnv(): bigint {
  const raw = process.env["HUB_DEPLOY_BLOCK"] ?? process.env["INDEXER_FROM_BLOCK"] ?? "0";
  try {
    const value = BigInt(raw);
    return value >= 0n ? value : 0n;
  } catch {
    return 0n;
  }
}

/** Serialized worker indexer for a store/env (cursor survives timer ticks). */
export function workerIndexerFor(env: WorkerEnv): WorkerIndexer | null {
  if (!env.reader || !env.hub) return null;
  let byKey = indexers.get(env.store);
  if (!byKey) {
    byKey = new Map();
    indexers.set(env.store, byKey);
  }
  const key = envScopeKey(env);
  let indexer = byKey.get(key);
  if (!indexer) {
    indexer = new WorkerIndexer(env.reader, env.store, {
      hub: env.hub,
      fromBlock: fromBlockFromEnv(),
    });
    byKey.set(key, indexer);
  }
  return indexer;
}

/**
 * Live relay processor for a worker env: SponsorshipBudget + AbuseControls +
 * optional RpcPool, cached per store + chain/hub so nonce coordination and
 * lease/backoff state survive across timer ticks.
 */
export function relayProcessorFor(env: WorkerEnv): RelayProcessor {
  let byKey = processors.get(env.store);
  if (!byKey) {
    byKey = new Map();
    processors.set(env.store, byKey);
  }
  const key = envScopeKey(env);
  let processor = byKey.get(key);
  if (!processor) {
    const rpcUrls =
      env.rpcUrls && env.rpcUrls.length > 0
        ? [...env.rpcUrls]
        : (process.env["BASE_RPC_URLS"] ?? "")
            .split(",")
            .map((value) => value.trim())
            .filter(Boolean);
    processor = createRelayProcessor({
      store: env.store,
      reader: env.reader,
      hub: env.hub,
      sponsor: sponsorConfigFromEnv(rpcUrls[0] ?? null, env.chainId),
      budget: defaultSponsorshipBudget(),
      abuse: abuseControls(),
      rpcPool: rpcUrls.length > 0 ? new RpcPool(rpcUrls) : null,
    });
    byKey.set(key, processor);
  }
  return processor;
}

/**
 * Drain queued relay jobs once. Recovery queries are mandatory (no optional
 * capability probes): queued work AND work left 'processing' by a crashed
 * worker are both discovered, and expired leases are reaped first.
 */
export async function drainRelayOnce(
  env: WorkerEnv,
  processor?: RelayProcessor,
): Promise<Array<{ key: string; status: string; reason?: string }>> {
  const outcomes: Array<{ key: string; status: string; reason?: string }> = [];
  if (!env.hub) return outcomes;
  const relay = processor ?? relayProcessorFor(env);
  await env.store.reapExpiredRelayLeases();
  const processing = await env.store.listRelayByStatus("processing", 25);
  const jobs = [...(await env.store.listQueuedRelay("relay", 25)), ...processing];
  const seen = new Set<string>();
  for (const job of jobs) {
    if (seen.has(job.idempotencyKey)) continue;
    seen.add(job.idempotencyKey);
    const jobChainId = job.params?.["chainId"];
    if (
      env.chainId !== undefined &&
      jobChainId !== undefined &&
      Number(jobChainId) !== env.chainId
    ) {
      continue;
    }
    const result = await relay.process(job.idempotencyKey);
    outcomes.push({
      key: job.idempotencyKey,
      status: result.status,
      ...(result.reason !== undefined ? { reason: result.reason } : {}),
    });
  }
  return outcomes;
}

// In-process single-flight guard: timer passes never overlap. A pass that
// arrives while one is running is dropped (counted as `overlapped`), and DB
// leases still guard the multi-worker case.
const keeperMemoryByScope = new Map<string, KeeperMemory>();
const keeperWiringByScope = new Map<string, ReturnType<typeof keeperFromEnv>>();

let passRunning = false;

/** True while a worker pass is executing in this process (test/diagnostic). */
export function workerPassInFlight(): boolean {
  return passRunning;
}

export interface RunPassOptions {
  /** When false, skip periodic reconcile, auth-prune, and monitoring passes to bound multi-chain CPU. */
  readonly runHousekeeping?: boolean;
}

export interface WorkerCycleOptions {
  readonly staggerMs?: number;
  readonly housekeepingEvery?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

/** One full operations pass. Safe to run on a timer; overlapping calls skip. */
export async function runPassOnce(
  env: WorkerEnv,
  nowSeconds: number,
  options?: RunPassOptions,
): Promise<Record<string, number>> {
  const counts: Record<string, number> = { relay: 0, progression: 0, escape: 0, reminders: 0 };
  if (!env.hub || !env.reader) {
    auditLog({ actor: "worker", action: "worker.degraded", details: { reason: "no-rpc-or-hub" } });
    return counts;
  }
  if (passRunning) {
    counts["overlapped"] = 1;
    return counts;
  }
  passRunning = true;
  try {
    return await runPassInner(env, nowSeconds, counts, options?.runHousekeeping ?? true);
  } finally {
    passRunning = false;
  }
}

/** Run one sequential pass across configured chains with stagger between chains. */
export async function runWorkerCycle(
  envs: readonly WorkerEnv[],
  nowSeconds: number,
  tickIndex: number,
  options?: WorkerCycleOptions,
): Promise<Record<string, number>[]> {
  const every = Math.max(1, options?.housekeepingEvery ?? 1);
  const staggerMs = Math.max(0, options?.staggerMs ?? 0);
  const runHousekeeping = tickIndex % every === 0;
  const sleep = options?.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const results: Record<string, number>[] = [];
  for (let i = 0; i < envs.length; i++) {
    results.push(await runPassOnce(envs[i]!, nowSeconds, { runHousekeeping }));
    if (staggerMs > 0 && i + 1 < envs.length) {
      await sleep(staggerMs);
    }
  }
  return results;
}

async function runPassInner(
  env: WorkerEnv,
  nowSeconds: number,
  counts: Record<string, number>,
  runHousekeeping: boolean,
): Promise<Record<string, number>> {
  const reader = env.reader;
  const hub = env.hub;
  if (!reader || !hub) return counts;
  // Advance the chain projection first so relay reconciliation sees fresh
  // events, serialized per deployment through the WorkerIndexer.
  const indexer = workerIndexerFor(env);
  if (indexer) {
    try {
      const tick = await indexer.tick();
      counts["indexed"] = tick.added;
      counts["indexOrphaned"] = tick.orphaned;
      if (tick.reorg) counts["indexReorgs"] = 1;
    } catch {
      // Indexing is best-effort within a pass; a bad RPC must not abort relay.
      counts["indexError"] = 1;
    }
  }
  const processor = relayProcessorFor(env);
  const drained = await drainRelayOnce(env, processor);
  counts["relay"] = drained.length;
  counts["relaySkipped"] = drained.filter((outcome) => outcome.status === "skipped").length;
  counts["relayBudgetStopped"] = drained.filter(
    (outcome) => outcome.status === "unsigned" && outcome.reason === "budget-exhausted",
  ).length;
  // Resolve previously submitted jobs: finalized / confirmed / reverted / orphaned.
  const reconciled = await reconcileSubmitted(env.store, reader, processor.submittedKeysList());
  counts["relayReconciled"] = reconciled.filter(
    (outcome) =>
      outcome.status === "finalized" ||
      outcome.status === "confirmed" ||
      outcome.status === "reverted" ||
      outcome.status === "orphaned",
  ).length;
  counts["relayFinalized"] = reconciled.filter((outcome) => outcome.status === "finalized").length;
  counts["relayOrphaned"] = reconciled.filter((outcome) => outcome.status === "orphaned").length;
  // Recovery visibility: every non-terminal status is queried, not assumed.
  const recovery = await relayRecoverySnapshot(env.store);
  counts["relayProcessing"] = recovery["processing"] ?? 0;
  counts["relaySubmitted"] = recovery["submitted"] ?? 0;
  counts["relayFailed"] = recovery["failed"] ?? 0;
  // Outage keeper before progression: a lagging watermark makes every
  // time-derived hub action revert with OutageUnknown.
  const rpcUrls =
    env.rpcUrls && env.rpcUrls.length > 0
      ? [...env.rpcUrls]
      : (process.env["BASE_RPC_URLS"] ?? "")
          .split(",")
          .map((value) => value.trim())
          .filter(Boolean);
  let keeperAlerts: Awaited<ReturnType<typeof runOutageKeeper>>["alerts"] = [];
  if (rpcUrls.length > 0) {
    const scope = envScopeKey(env);
    let wiring = keeperWiringByScope.get(scope);
    if (!wiring) {
      wiring = keeperFromEnv(rpcUrls, hub, process.env, env.chainId);
      keeperWiringByScope.set(scope, wiring);
    }
    let memory = keeperMemoryByScope.get(scope);
    if (!memory) {
      memory = { behindSince: null };
      keeperMemoryByScope.set(scope, memory);
    }
    const keeper = await runOutageKeeper({ ...wiring, memory, nowSeconds });
    counts["outageKeeperSubmitted"] = keeper.submitted.length;
    if (keeper.status === "behind" || keeper.status === "unknown") counts["outageWatermarkBehind"] = 1;
    keeperAlerts = keeper.alerts;
  }
  counts["progression"] = (await progressionPass({ store: env.store, reader, hub, nowSeconds })).length;
  counts["escape"] = (await escapePass({ store: env.store, reader, hub, nowSeconds })).length;
  counts["reminders"] = (await remindersPass({ store: env.store, reader, hub, nowSeconds })).length;
  if (runHousekeeping) {
    const reconciliation = await reconcile({
      reader,
      hub,
      usdc: env.usdc,
      ...(env.tokens && env.tokens.length > 0 ? { tokens: env.tokens } : {}),
    });
    if (!reconciliation.ok) counts["alerts"] = 1;
    // Monitoring: metrics + threshold alerts (deduped, non-throwing delivery).
    // Bound auth-state storage: expired login challenges/nonces are unreadable
    // already; delete them so unauthenticated issuance cannot grow the table.
    if (typeof env.store.authPruneExpired === "function") {
      try {
        counts["authPruned"] = await env.store.authPruneExpired();
      } catch {
        counts["authPruneError"] = 1;
      }
    }
    const monitoring = await runMonitoringPass(env, nowSeconds, { sink: makeSinkFromEnv(), extraAlerts: keeperAlerts });
    counts["monitorAlerts"] = monitoring.delivered;
  } else {
    counts["housekeepingSkipped"] = 1;
  }
  return counts;
}

/** Combined worker health for operators (no secrets). */
export async function workerHealth(env: WorkerEnv, nowSeconds: number): Promise<Record<string, unknown>> {
  const meter = new CapacityMeter({ store: env.store, reader: env.reader, hub: env.hub });
  const load = await meter.measure();
  const limits = {
    activeEscalated: Number(process.env["MAX_CONCURRENT_ESCALATED_PROTOCOL"] ?? "20"),
    openRelayJobs: Number(process.env["MAX_OPEN_RELAY_JOBS"] ?? "500"),
    evidenceCount: Number(process.env["MAX_EVIDENCE_OBJECTS"] ?? "100000"),
    reviewerPending: Number(process.env["MAX_REVIEWER_PENDING"] ?? "40"),
  };
  const assessment = assess(load, limits);
  return {
    degraded: !env.reader || !env.hub,
    load,
    capacity: assessment,
    pauseRecommended: pauseRecommendation(assessment),
    at: nowSeconds,
  };
}

/** Run the reliability/recovery drills (offline, injected; safe to run on demand). */
export async function runDrills(nowSeconds: number): Promise<Record<string, unknown>> {
  const result = await runAllDrills({
    restore: () => restoreDrillWithLocalStore(),
    outage: () => outageDrill(simulatedOutageDeps()),
  });
  return { ...result, at: nowSeconds };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const envs = workerEnvs();
  const multiChain = envs.length > 1;
  const intervalMs = Math.max(
    1_000,
    Number(process.env["WORKER_INTERVAL_MS"] ?? (multiChain ? "30000" : "15000")),
  );
  const staggerMs = Math.max(
    0,
    Number(process.env["WORKER_CHAIN_STAGGER_MS"] ?? (multiChain ? "1000" : "0")),
  );
  const housekeepingEvery = Math.max(
    1,
    Number(process.env["WORKER_HOUSEKEEPING_EVERY"] ?? (multiChain ? "4" : "1")),
  );
  console.log(
    JSON.stringify({
      worker: "midman",
      queues: QUEUES,
      chains: envs.map((e) => e.chainId ?? null),
      intervalMs,
      staggerMs,
      housekeepingEvery,
      degraded: envs.some((e) => !e.reader || !e.hub),
    }),
  );
  let shuttingDown = false;
  let tickIndex = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const scheduleNext = (): void => {
    if (shuttingDown) return;
    timer = setTimeout(() => {
      void (async () => {
        const nowSeconds = Math.floor(Date.now() / 1_000);
        await runWorkerCycle(envs, nowSeconds, tickIndex++, { staggerMs, housekeepingEvery });
      })()
        .catch((error) => console.error(error))
        .finally(scheduleNext);
    }, intervalMs);
  };
  scheduleNext();
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (timer) clearTimeout(timer);
    try {
      await closeStore(envs[0]!.store);
    } finally {
      process.exit(0);
    }
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}
