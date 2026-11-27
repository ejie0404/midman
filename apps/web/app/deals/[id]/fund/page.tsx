"use client";

// Fund the escrow, as a checklist the buyer works down (gasless by default:
// an EIP-3009 signature lets the hub pull the USDC, so no ETH is needed):
//   1. both parties signed the terms (review page),
//   2. funding approval from Midman (automated admission),
//   3. enough USDC (plus an ERC-20 approve on the fallback path only),
//   4. sign the deposit authorization (+ readiness consent for <=3h deals),
//   5. deposit: relayed (we pay the gas for fund()) or sent from the wallet.
// Only the DealFunded event counts as funded; a relay acceptance does not.

import { use, useCallback, useEffect, useState } from "react";
import { erc20Abi, type Address, type Hash } from "viem";
import { requestAdmission } from "../../../../lib/api";
import { ensureChainId, getAccount, getPublicClient, getWalletClient, sendDirect, waitForInclusion } from "../../../../lib/wallet";
import {
  assembleRelayPayload,
  buildApproveCalldata,
  directFund,
  fetchFundingBundle,
  needsZeroResetApprove,
  signAllowance,
  signPayment3009,
  signReadiness,
  submitRelayFund,
  waitForFundingEvent,
  type FundingBundle,
  type Payment3009Signature,
} from "../../../../lib/funding";
import { formatAmount } from "../../../../lib/money";
import { dealTokenMeta, txExplorerHref } from "../../../../lib/tokenMeta";
import { friendlyError } from "../../../../lib/errors";
import { useDeal } from "../../../components/useDeal";
import { useSession } from "../../../components/useSession";
import DealShell, { chainPhaseOf, roleOf } from "../../../components/DealShell";
import { Button, ButtonLink, Callout, Card, Chip, Icon } from "../../../components/ui";

type StepState = "done" | "current" | "todo";

function Step({
  n,
  state,
  title,
  children,
}: {
  n: number;
  state: StepState;
  title: string;
  children?: React.ReactNode;
}) {
  return (
    <li style={{ display: "grid", gridTemplateColumns: "32px 1fr", gap: 12, padding: "14px 0", borderBottom: "1px solid var(--border)" }}>
      <span
        className="num-badge"
        style={{
          width: 28,
          height: 28,
          borderRadius: "50%",
          display: "grid",
          placeItems: "center",
          fontSize: 13,
          fontWeight: 600,
          background: state === "done" ? "var(--success-soft)" : state === "current" ? "var(--primary)" : "var(--surface-2)",
          color: state === "done" ? "var(--success)" : state === "current" ? "var(--on-primary)" : "var(--subtle)",
        }}
      >
        {state === "done" ? <Icon name="check" size={14} /> : n}
      </span>
      <div style={{ opacity: state === "todo" ? 0.6 : 1 }}>
        <div style={{ fontWeight: 600, marginTop: 3 }}>{title}</div>
        {state === "current" && children ? <div style={{ marginTop: 10 }}>{children}</div> : null}
      </div>
    </li>
  );
}

export default function FundPage({ params }: { params: Promise<{ id: string }> }) {
  const { id: rawId } = use(params);
  const id = decodeURIComponent(rawId);
  const view = useDeal(id);
  const { session, ensureWallet } = useSession();
  const [bundle, setBundle] = useState<FundingBundle | null>(null);
  const [balance, setBalance] = useState<bigint | null>(null);
  const [allowance, setAllowance] = useState<bigint | null>(null);
  const [depositSig, setDepositSig] = useState("");
  // Gasless (EIP-3009) by default; the approve path is the fallback for
  // wallets whose signatures the token's v/r/s entrypoint cannot verify.
  const [method, setMethod] = useState<"gasless" | "approve">("gasless");
  const [paymentSig, setPaymentSig] = useState<Payment3009Signature | null>(null);
  // The bundle the deposit signatures were made against (fetched fresh at
  // signing so the authorization window starts when the buyer signs).
  const [signedBundle, setSignedBundle] = useState<FundingBundle | null>(null);
  const [readinessSig, setReadinessSig] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [fundedTx, setFundedTx] = useState<Hash | null>(null);
  const [pendingNote, setPendingNote] = useState<string | null>(null);

  const draftId = view.draftId ?? (id.startsWith("draft_") ? id : null);
  const role = roleOf(view, session?.wallet);
  const alreadyFunded = chainPhaseOf(view) !== null;

  const loadBundle = useCallback(async () => {
    if (!draftId || role !== "buyer") return;
    try {
      const loaded = await fetchFundingBundle(draftId);
      setBundle(loaded);
      if (!loaded.payment3009) setMethod("approve");
    } catch (e) {
      setFailure(friendlyError(e));
    }
  }, [draftId, role]);

  const loadToken = useCallback(async () => {
    if (!bundle || !session) return;
    try {
      const client = getPublicClient(bundle.chainId);
      const owner = session.wallet as Address;
      const [bal, allow] = await Promise.all([
        client.readContract({ address: bundle.token, abi: erc20Abi, functionName: "balanceOf", args: [owner] }),
        client.readContract({ address: bundle.token, abi: erc20Abi, functionName: "allowance", args: [owner, bundle.hub] }),
      ]);
      setBalance(bal);
      setAllowance(allow);
    } catch {
      setBalance(null);
      setAllowance(null);
    }
  }, [bundle, session]);

  useEffect(() => {
    void loadBundle();
  }, [loadBundle]);
  useEffect(() => {
    void loadToken();
  }, [loadToken]);

  async function run(label: string, action: () => Promise<void>) {
    setBusy(label);
    setFailure(null);
    try {
      await action();
    } catch (e) {
      setFailure(friendlyError(e));
    } finally {
      setBusy(null);
    }
  }

  const meta = dealTokenMeta(view.terms, bundle);
  const funded = bundle ? BigInt(bundle.fundedUnits) : 0n;
  const signed = Boolean(bundle?.signatures.buyer && bundle?.signatures.seller);
  const approved = Boolean(bundle?.admission.granted?.signature);
  const enoughToken = balance !== null && balance >= funded;
  const allowanceOk = allowance !== null && allowance >= funded;
  const readinessNeeded = bundle?.readiness.required === true;
  const gasless = method === "gasless" && Boolean(bundle?.payment3009);
  const authorized =
    (gasless ? paymentSig !== null : Boolean(depositSig)) && (!readinessNeeded || Boolean(readinessSig)) && signedBundle !== null;

  const steps: StepState[] = (() => {
    const done = [signed, approved, enoughToken && (gasless || allowanceOk), authorized, Boolean(fundedTx)];
    const firstOpen = done.findIndex((d) => !d);
    return done.map((d, i) => (d ? "done" : i === firstOpen ? "current" : "todo"));
  })();

  async function getApproval() {
    if (!draftId) return;
    await requestAdmission(draftId);
    await loadBundle();
  }

  async function approveToken() {
    if (!bundle) return;
    await ensureWallet();
    const wallet = getWalletClient(bundle.chainId);
    await ensureChainId(wallet as unknown as { getChainId(): Promise<number> }, bundle.chainId);
    if (needsZeroResetApprove(bundle.chainId, bundle.token, allowance, funded)) {
      setPendingNote("Resetting existing token allowance to 0 first…");
      const resetHash = await sendDirect(bundle.token, buildApproveCalldata(bundle.hub, "0"), bundle.chainId);
      await waitForInclusion(resetHash, bundle.chainId);
    }
    const hash = await sendDirect(bundle.token, buildApproveCalldata(bundle.hub, bundle.fundedUnits), bundle.chainId);
    setPendingNote("Waiting for the approval to be included…");
    await waitForInclusion(hash, bundle.chainId);
    setPendingNote(null);
    await loadToken();
  }

  async function authorize() {
    if (!draftId) throw new Error("Deal data is incomplete. Reload the page.");
    await ensureWallet();
    const account = (await getAccount()) as Address;
    const bundle = await fetchFundingBundle(draftId);
    if (!bundle.agreementDigest) throw new Error("Deal data is incomplete. Reload the page.");
    const ctx = { chainId: bundle.chainId, hub: bundle.hub };
    if (readinessNeeded) {
      setReadinessSig(
        await signReadiness(
          account,
          {
            dealId: bundle.dealId,
            agreementDigest: bundle.agreementDigest,
            buyer: account,
            attestedAt: bundle.readiness.attestedAt,
            nonce: bundle.readiness.nonce,
            expiresAt: bundle.readiness.expiresAt,
          },
          ctx,
        ),
      );
    }
    if (method === "gasless" && bundle.payment3009) {
      try {
        setPaymentSig(await signPayment3009(account, bundle));
        setSignedBundle(bundle);
        return;
      } catch (e) {
        // Smart-contract wallets can't produce the v/r/s signature USDC's
        // gasless entrypoint checks: switch to the approve path.
        if (e instanceof Error && /standard wallet signature/.test(e.message)) {
          setMethod("approve");
          throw new Error("Your wallet can't sign a gasless deposit. Use the approve option below instead.");
        }
        throw e;
      }
    }
    setSignedBundle(bundle);
    setDepositSig(
      await signAllowance(
        account,
        {
          dealId: bundle.dealId,
          agreementDigest: bundle.agreementDigest,
          payer: account,
          amount: funded,
          paymentSalt: bundle.allowance.paymentSalt,
          nonce: bundle.allowance.nonce,
          expiresAt: bundle.allowance.expiresAt,
        },
        ctx,
      ),
    );
  }

  function sigs() {
    const b = signedBundle!;
    return {
      buyer: b.signatures.buyer ?? "",
      seller: b.signatures.seller ?? "",
      ...(gasless && paymentSig ? { payment: paymentSig } : { allowance: depositSig }),
      ...(readinessSig ? { readiness: readinessSig } : {}),
    };
  }

  async function depositRelayed() {
    if (!bundle || !draftId) return;
    await submitRelayFund(draftId, assembleRelayPayload(signedBundle!, sigs()));
    setPendingNote(`Submitted. Waiting for the deposit to land on ${meta.chainName} (usually under a minute)…`);
    const confirmed = await waitForFundingEvent(draftId, bundle.hub, bundle.dealId, {
      intervalMs: 5_000,
      timeoutMs: 300_000,
      publicClient: getPublicClient(bundle.chainId),
    });
    setPendingNote(null);
    setFundedTx(confirmed.txHash);
  }

  async function depositDirect() {
    if (!bundle) return;
    await ensureWallet();
    const account = (await getAccount()) as Address;
    const wallet = getWalletClient(bundle.chainId);
    await ensureChainId(wallet as unknown as { getChainId(): Promise<number> }, bundle.chainId);
    setPendingNote("Confirm in your wallet, then wait for inclusion…");
    const result = await directFund(signedBundle!, sigs(), { account });
    setPendingNote(null);
    setFundedTx(result.fundTxHash);
  }

  const back = `/deals/${encodeURIComponent(id)}`;

  if (alreadyFunded || fundedTx) {
    return (
      <DealShell id={id} view={view} title="Escrow funded">
        <Card>
          <Callout tone="success" title="Your deposit is in escrow">
            The seller can now deliver. You&apos;ll inspect what you receive before any money is released.
          </Callout>
          {fundedTx ? (
            <p className="small" style={{ marginTop: 12 }}>
              <a href={txExplorerHref(meta.chainId, fundedTx)} target="_blank" rel="noreferrer">
                View the transaction
              </a>
            </p>
          ) : null}
          <ButtonLink href={back}>Back to the deal</ButtonLink>
        </Card>
      </DealShell>
    );
  }

  return (
    <DealShell
      id={id}
      view={view}
      title="Fund the escrow"
      subtitle={
        bundle
          ? `You'll deposit ${formatAmount(bundle.fundedUnits, meta.decimals)} ${meta.symbol} on ${meta.chainName}. It stays in escrow until the deal completes.`
          : undefined
      }
    >
      {role !== "buyer" ? (
        <Callout tone="neutral">{role === "seller" ? "Only the buyer funds this deal." : "Sign in as the buyer to fund this deal."}</Callout>
      ) : !bundle ? (
        failure ? <Callout tone="danger">{failure}</Callout> : <div className="skeleton" style={{ height: 240 }} />
      ) : (
        <Card>
          <ol style={{ listStyle: "none", margin: 0, padding: 0 }}>
            <Step n={1} state={steps[0]!} title="Both sides signed the terms">
              <ButtonLink href={`${back}/review`} variant="secondary">
                Go to signing
              </ButtonLink>
            </Step>
            <Step n={2} state={steps[1]!} title="Funding approval from Midman">
              <p className="small muted">A quick automatic check against deal limits. It can&apos;t move funds.</p>
              <Button disabled={busy !== null} onClick={() => void run("approval", getApproval)}>
                {busy === "approval" ? "Checking…" : "Get funding approval"}
              </Button>
            </Step>
            <Step n={3} state={steps[2]!} title={`Have ${formatAmount(bundle.fundedUnits, meta.decimals)} ${meta.symbol} ready`}>
              <p className="small muted">
                Wallet balance ({meta.chainName}): {balance === null ? "unknown" : `${formatAmount(balance, meta.decimals)} ${meta.symbol}`}
                {balance !== null && !enoughToken ? " — top up before continuing." : ""}
              </p>
              {enoughToken && !gasless && !allowanceOk ? (
                <>
                  <p className="small muted">
                    Allow the escrow contract to take {formatAmount(bundle.fundedUnits, meta.decimals)} {meta.symbol}. This is a
                    one-off wallet transaction and needs a little {meta.nativeSymbol} on {meta.chainName} for gas.
                  </p>
                  <Button disabled={busy !== null} onClick={() => void run("approve", approveToken)}>
                    {busy === "approve" ? "Approving…" : `Allow ${meta.symbol} deposit`}
                  </Button>
                </>
              ) : (
                <Button variant="secondary" size="sm" disabled={busy !== null} onClick={() => void run("refresh", loadToken)}>
                  Check again
                </Button>
              )}
            </Step>
            <Step n={4} state={steps[3]!} title="Authorize the deposit">
              <p className="small muted">
                {readinessNeeded
                  ? "Two signatures: confirm you're ready to inspect within 3 hours, then authorize this exact deposit."
                  : gasless
                    ? "One signature that lets the escrow take exactly this amount, for this deal only. No native gas token needed."
                    : "One signature authorizing this exact deposit for this deal only."}
              </p>
              {bundle.payment3009 ? (
                <p className="small" style={{ marginTop: -4 }}>
                  {gasless ? (
                    <button type="button" className="btn btn-ghost btn-sm" style={{ paddingLeft: 0 }} onClick={() => { setMethod("approve"); setPaymentSig(null); setSignedBundle(null); }}>
                      Using a smart-contract wallet? Use the approve option
                    </button>
                  ) : (
                    <button type="button" className="btn btn-ghost btn-sm" style={{ paddingLeft: 0 }} onClick={() => { setMethod("gasless"); setDepositSig(""); setSignedBundle(null); }}>
                      Switch back to the gasless deposit
                    </button>
                  )}
                </p>
              ) : null}
              <Button disabled={busy !== null} onClick={() => void run("authorize", authorize)}>
                {busy === "authorize" ? "Check your wallet…" : "Sign authorization"}
              </Button>
            </Step>
            <Step n={5} state={steps[4]!} title="Deposit into escrow">
              <div className="row">
                <Button size="lg" disabled={busy !== null} onClick={() => void run("relay", depositRelayed)}>
                  {busy === "relay" ? "Depositing…" : `Deposit ${formatAmount(bundle.fundedUnits, meta.decimals)} ${meta.symbol}`}
                </Button>
                <Button variant="ghost" disabled={busy !== null} onClick={() => void run("direct", depositDirect)}>
                  Send it from my wallet instead
                </Button>
              </div>
              <p className="small muted" style={{ marginTop: 8, marginBottom: 0 }}>
                By default Midman submits the deposit for you and pays its gas.
              </p>
            </Step>
          </ol>
          {pendingNote ? (
            <div style={{ marginTop: 12 }}>
              <Callout tone="info">
                <span className="row" style={{ gap: 8 }}>
                  <Chip tone="info">Pending</Chip> {pendingNote}
                </span>
              </Callout>
            </div>
          ) : null}
          {failure ? (
            <div style={{ marginTop: 12 }}>
              <Callout tone="danger">{failure}</Callout>
            </div>
          ) : null}
        </Card>
      )}
    </DealShell>
  );
}
