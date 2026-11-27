"use client";

import { useCallback, useEffect, useState } from "react";
import { erc20Abi, keccak256, stringToHex, type Address, type Hash } from "viem";
import { findKnownToken, minBondUnits } from "@midman/shared";
import { HUB_ABI } from "@midman/chain";
import { relaySubmit } from "../../lib/api";
import { fetchManifest, postEvidencePayload } from "../../lib/evidence";
import { friendlyError } from "../../lib/errors";
import {
  encodeApprove,
  encodeCatastrophicEscape,
  encodeEscalate,
  encodePostRespondentBond,
  encodeSubmitEvidenceCommitment,
  ensureChain,
  getAccount,
  getPublicClient,
  randomBytes32,
  sendDirect,
  signEscalateDispute,
  signEvidenceManifest,
  signPostRespondentBond,
  waitForReceipt,
} from "../../lib/wallet";
import { connectEvidenceAuth } from "./evidenceAuth";
import { Button, Callout, Card } from "./ui";

const ZERO_HASH = `0x${"0".repeat(64)}` as Hash;
const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;
const ESCAPE_SECONDS = 5_184_000;
const ESCALATED_PHASES = new Set(["EVIDENCE", "PRIMARY_REVIEW", "FALLBACK_REVIEW", "RULING_PENDING", "DEADLOCK"]);

export default function DisputeActions({
  dealId,
  agreementDigest,
  hub,
  token,
  chainId,
  tokenDecimals = 6,
  tokenSymbol = "USDC",
  phase,
  role,
  bondPolicyId,
  disputeOpenedAt,
}: {
  dealId: Hash;
  agreementDigest: Hash;
  hub: Address;
  token: Address;
  chainId: number;
  tokenDecimals?: number | undefined;
  tokenSymbol?: string | undefined;
  phase: string;
  role: "buyer" | "seller";
  bondPolicyId: Hash;
  disputeOpenedAt?: string | number | undefined;
}) {
  const bondUnits = minBondUnits(tokenDecimals);
  const [balance, setBalance] = useState<bigint | null>(null);
  const [allowance, setAllowance] = useState<bigint | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const loadToken = useCallback(async () => {
    try {
      const account = await getAccount();
      const client = getPublicClient(chainId);
      const [bal, allow] = await Promise.all([
        client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [account] }),
        client.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [account, hub] }),
      ]);
      setBalance(bal);
      setAllowance(allow);
    } catch {
      // Wallet may not be unlocked yet; buttons still surface clear errors on click.
    }
  }, [token, hub, chainId]);

  useEffect(() => {
    void loadToken();
  }, [loadToken]);

  async function run(label: string, fn: () => Promise<void>) {
    setBusy(label);
    setFailure(null);
    setNotice(null);
    try {
      await fn();
    } catch (e) {
      setFailure(friendlyError(e));
    } finally {
      setBusy(null);
    }
  }

  async function approveBond() {
    await ensureChain(chainId);
    const resetFirst =
      allowance !== null &&
      allowance > 0n &&
      allowance < bondUnits &&
      Boolean(findKnownToken(chainId, token)?.resetApprovalBeforeIncrease);
    if (resetFirst) {
      const resetHash = await sendDirect(token, encodeApprove(hub, "0"), chainId);
      await waitForReceipt(resetHash, { chainId });
    }
    const hash = await sendDirect(token, encodeApprove(hub, bondUnits.toString()), chainId);
    await waitForReceipt(hash, { chainId });
    await loadToken();
    setNotice(`5 ${tokenSymbol} allowance approved for the escrow hub.`);
  }

  async function escalate(direct: boolean) {
    await ensureChain(chainId);
    const account = await getAccount();
    const nonce = randomBytes32();
    const expiresAt = BigInt(Math.floor(Date.now() / 1_000) + 3_600);
    if (direct) {
      const data = encodeEscalate(dealId, bondUnits, 0, ZERO_HASH, nonce, expiresAt, "0x");
      const hash = await sendDirect(hub, data, chainId);
      await waitForReceipt(hash, { chainId });
      setNotice("Escalation bond posted on-chain. Dispute moved to evidence collection.");
    } else {
      const sig = await signEscalateDispute(hub, chainId, {
        dealId,
        agreementDigest,
        actor: account,
        collateralAmount: bondUnits,
        collateralSource: 0,
        bondPolicyId,
        claimId: ZERO_HASH,
        nonce,
        expiresAt,
      });
      await relaySubmit(`escalate-${dealId.slice(2, 14)}-${Date.now()}`, "escalate", {
        dealId,
        chainId,
        collateralAmount: bondUnits.toString(),
        collateralSource: 0,
        claimId: ZERO_HASH,
        nonce,
        expiresAt: expiresAt.toString(),
        sig,
      });
      setNotice("Escalation submitted to the sponsored relay. Refresh shortly for on-chain confirmation.");
    }
  }

  async function postRespondentBond(direct: boolean) {
    await ensureChain(chainId);
    const account = await getAccount();
    const nonce = randomBytes32();
    const expiresAt = BigInt(Math.floor(Date.now() / 1_000) + 3_600);
    if (direct) {
      const data = encodePostRespondentBond(dealId, bondUnits, false, ZERO_HASH, nonce, expiresAt, "0x");
      const hash = await sendDirect(hub, data, chainId);
      await waitForReceipt(hash, { chainId });
      setNotice("Respondent bond posted on-chain.");
    } else {
      const sig = await signPostRespondentBond(hub, chainId, {
        dealId,
        agreementDigest,
        party: account,
        amount: bondUnits,
        useExistingClaim: false,
        claimId: ZERO_HASH,
        nonce,
        expiresAt,
      });
      await relaySubmit(`resp-bond-${dealId.slice(2, 14)}-${Date.now()}`, "postRespondentBond", {
        dealId,
        chainId,
        amount: bondUnits.toString(),
        useExistingClaim: false,
        claimId: ZERO_HASH,
        nonce,
        expiresAt: expiresAt.toString(),
        sig,
      });
      setNotice("Respondent bond submitted to the sponsored relay.");
    }
  }

  async function commitEvidence(direct: boolean) {
    await ensureChain(chainId);
    const auth = await connectEvidenceAuth();
    const manifest = await fetchManifest(dealId, auth);
    const fileHashes = manifest.manifest.map((entry) => entry.fileHash).filter((h) => BYTES32_RE.test(h)) as Hash[];
    if (fileHashes.length === 0) {
      throw new Error("Upload at least one evidence file on the deal page before committing on-chain.");
    }
    const client = getPublicClient(chainId);
    const chainDeal = (await client.readContract({
      address: hub,
      abi: HUB_ABI,
      functionName: "getDeal",
      args: [dealId],
    })) as Record<string, unknown>;
    const sequence = Number(chainDeal["manifestCount"] ?? 0);
    const prevCommitment = (
      typeof chainDeal["manifestHead"] === "string" && BYTES32_RE.test(chainDeal["manifestHead"])
        ? chainDeal["manifestHead"]
        : ZERO_HASH
    ) as Hash;
    const metadataCommitment = keccak256(stringToHex(manifest.head || dealId));
    const nonce = randomBytes32();
    const expiresAt = BigInt(Math.floor(Date.now() / 1_000) + 3_600);
    const uploader = auth.address as Address;

    // Ask the API to validate and record the commitment payload when available.
    try {
      await postEvidencePayload(
        dealId,
        {
          uploader,
          sequence,
          prevCommitment,
          fileHashes,
          metadataCommitment,
          nonce,
          expiresAt: Number(expiresAt),
          agreementDigest,
        },
        auth,
      );
    } catch {
      // Direct on-chain commitment still works if the helper endpoint is unavailable.
    }

    if (direct) {
      const data = encodeSubmitEvidenceCommitment(
        dealId,
        uploader,
        sequence,
        prevCommitment,
        fileHashes,
        metadataCommitment,
        nonce,
        expiresAt,
        "0x",
      );
      const hash = await sendDirect(hub, data, chainId);
      await waitForReceipt(hash, { chainId });
      setNotice(`Committed ${fileHashes.length} evidence hash(es) on-chain (seq ${sequence}).`);
    } else {
      const sig = await signEvidenceManifest(hub, chainId, {
        dealId,
        agreementDigest,
        uploader,
        sequence,
        prevCommitment,
        fileHashes,
        metadataCommitment,
        nonce,
        expiresAt,
      });
      const calldata = encodeSubmitEvidenceCommitment(
        dealId,
        uploader,
        sequence,
        prevCommitment,
        fileHashes,
        metadataCommitment,
        nonce,
        expiresAt,
        sig,
      );
      await relaySubmit(`evidence-commit-${dealId.slice(2, 14)}-${Date.now()}`, "submitEvidenceCommitment", {
        dealId,
        chainId,
        calldata,
      });
      setNotice(`Evidence commitment (seq ${sequence}) submitted to the sponsored relay.`);
    }
  }

  async function triggerEscape(direct: boolean) {
    await ensureChain(chainId);
    if (direct) {
      const hash = await sendDirect(hub, encodeCatastrophicEscape(dealId), chainId);
      await waitForReceipt(hash, { chainId });
      setNotice("Catastrophic escape executed. Both parties can now claim their 50/50 split and bonds.");
    } else {
      await relaySubmit(`escape-${dealId.slice(2, 14)}-${Date.now()}`, "catastrophicEscape", { dealId, chainId });
      setNotice("Catastrophic escape submitted to the sponsored relay.");
    }
  }

  const canEscalate = role === "buyer" && (phase === "SELF_RESOLUTION" || phase === "AWAITING_ESCALATION");
  const canPostRespondentBond = role === "seller" && phase === "EVIDENCE";
  const canCommitEvidence = phase === "EVIDENCE";
  const openedNum = disputeOpenedAt !== undefined ? Number(disputeOpenedAt) : NaN;
  const nowSec = Math.floor(Date.now() / 1_000);
  const canEscape =
    phase === "DEADLOCK" ||
    (ESCALATED_PHASES.has(phase) && Number.isFinite(openedNum) && openedNum > 0 && nowSec >= openedNum + ESCAPE_SECONDS);

  if (!canEscalate && !canPostRespondentBond && !canCommitEvidence && !canEscape) return null;

  const needsApproval = allowance === null || allowance < bondUnits;
  const insufficientBalance = balance !== null && balance < bondUnits;

  return (
    <Card title="Arbitration & bond actions">
      <div className="stack">
        {notice ? <Callout tone="success">{notice}</Callout> : null}
        {failure ? <Callout tone="danger">{failure}</Callout> : null}

        {canEscalate ? (
          <div className="stack" style={{ gap: 8 }}>
            <p className="small muted" style={{ margin: 0 }}>
              Escalate to an independent panel by posting the 5 {tokenSymbol} claimant bond. Ensure the hub has 5{" "}
              {tokenSymbol} allowance before escalating.
            </p>
            {insufficientBalance ? (
              <Callout tone="warning">
                Your wallet needs at least 5 {tokenSymbol} to post the escalation bond.
              </Callout>
            ) : null}
            <div className="row">
              {needsApproval ? (
                <Button variant="secondary" disabled={busy !== null} onClick={() => void run("approve", approveBond)}>
                  {busy === "approve" ? "Approving…" : `1. Approve 5 ${tokenSymbol}`}
                </Button>
              ) : null}
              <Button disabled={busy !== null || needsApproval || insufficientBalance} onClick={() => void run("esc-relay", () => escalate(false))}>
                {busy === "esc-relay" ? "Check your wallet…" : `Escalate with 5 ${tokenSymbol} bond (relayed)`}
              </Button>
              <Button
                variant="ghost"
                disabled={busy !== null || needsApproval || insufficientBalance}
                onClick={() => void run("esc-direct", () => escalate(true))}
              >
                {busy === "esc-direct" ? "Submitting…" : "Escalate directly"}
              </Button>
            </div>
          </div>
        ) : null}

        {canPostRespondentBond ? (
          <div className="stack" style={{ gap: 8 }}>
            <p className="small muted" style={{ margin: 0 }}>
              Post the matching 5 {tokenSymbol} respondent bond to contest the escalated claim.
            </p>
            {insufficientBalance ? (
              <Callout tone="warning">
                Your wallet needs at least 5 {tokenSymbol} to post the respondent bond.
              </Callout>
            ) : null}
            <div className="row">
              {needsApproval ? (
                <Button variant="secondary" disabled={busy !== null} onClick={() => void run("approve", approveBond)}>
                  {busy === "approve" ? "Approving…" : `1. Approve 5 ${tokenSymbol}`}
                </Button>
              ) : null}
              <Button
                disabled={busy !== null || needsApproval || insufficientBalance}
                onClick={() => void run("resp-relay", () => postRespondentBond(false))}
              >
                {busy === "resp-relay" ? "Check your wallet…" : `Post 5 ${tokenSymbol} respondent bond (relayed)`}
              </Button>
              <Button
                variant="ghost"
                disabled={busy !== null || needsApproval || insufficientBalance}
                onClick={() => void run("resp-direct", () => postRespondentBond(true))}
              >
                {busy === "resp-direct" ? "Submitting…" : "Post directly"}
              </Button>
            </div>
          </div>
        ) : null}

        {canCommitEvidence ? (
          <div className="stack" style={{ gap: 8 }}>
            <p className="small muted" style={{ margin: 0 }}>
              Anchor your uploaded evidence manifest hashes on-chain before the evidence window closes.
            </p>
            <div className="row">
              <Button
                variant="secondary"
                disabled={busy !== null}
                onClick={() => void run("evi-relay", () => commitEvidence(false))}
              >
                {busy === "evi-relay" ? "Signing…" : "Commit evidence on-chain (relayed)"}
              </Button>
              <Button
                variant="ghost"
                disabled={busy !== null}
                onClick={() => void run("evi-direct", () => commitEvidence(true))}
              >
                {busy === "evi-direct" ? "Submitting…" : "Commit directly"}
              </Button>
            </div>
          </div>
        ) : null}

        {canEscape ? (
          <div className="stack" style={{ gap: 8 }}>
            <p className="small muted" style={{ margin: 0 }}>
              This deal is eligible for catastrophic escape (50/50 principal split, fees and unspent bonds refunded).
            </p>
            <div className="row">
              <Button variant="danger" disabled={busy !== null} onClick={() => void run("escape-relay", () => triggerEscape(false))}>
                {busy === "escape-relay" ? "Submitting…" : "Trigger catastrophic escape (relayed)"}
              </Button>
              <Button variant="ghost" disabled={busy !== null} onClick={() => void run("escape-direct", () => triggerEscape(true))}>
                {busy === "escape-direct" ? "Submitting…" : "Trigger directly"}
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    </Card>
  );
}
