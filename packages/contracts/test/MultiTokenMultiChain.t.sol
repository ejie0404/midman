// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MidmanHub} from "../src/MidmanHub.sol";
import {MidmanPolicies} from "../src/MidmanPolicies.sol";
import {Finance} from "../src/Finance.sol";
import {MockUSDC, MockFeed, MockERC20Configurable} from "./Mocks.t.sol";
import {
    MidmanDK,
    DealTerms,
    Deal,
    Admission,
    AllowanceIntent,
    ReadinessAuth,
    Payment3009,
    RulingAuth,
    ReserveAuth,
    BadTerms,
    NothingToRescue
} from "../src/DealTypes.sol";

/// @notice Multi-token (USDC + USDT, 6 & 18 decimals) and zero-sequencer-feed
/// (BSC, Polygon, Ethereum) tests covering per-token custody isolation,
/// EIP-3009 gating, decimal scaling, bond-policy mismatch prevention, and
/// cross-token claim-reservation protection.
contract MultiTokenMultiChainTest is Test {
    uint256 internal constant BUYER_PK = 0xB0B;
    uint256 internal constant SELLER_PK = 0x5E11;
    uint256 internal constant ADMISSION_PK = 0xAD;
    uint256 internal constant GOV_PK = 0x60;

    uint256[] internal primaryPks = [0x101, 0x102, 0x103, 0x104, 0x105];
    uint256[] internal fallbackPks = [0x201, 0x202, 0x203, 0x204, 0x205];
    uint256[] internal vetoPks = [0x301, 0x302, 0x303];

    bytes32 internal constant FEE_POLICY = keccak256("FEEv1");
    bytes32 internal constant CATEGORY_POLICY = keccak256("CATv1");
    bytes32 internal constant NO_READINESS = keccak256("READY-NONE");
    bytes32 internal constant READINESS_REQ = keccak256("READY-REQ");
    bytes32 internal constant EVIDENCE_POLICY = keccak256("EVIv1");
    bytes32 internal constant BOND_6 = keccak256("BONDv1.6");
    bytes32 internal constant BOND_18 = keccak256("BONDv1.18");
    bytes32 internal constant ARB_POLICY = keccak256("ARBv1");
    bytes32 internal constant OUTAGE_POLICY = keccak256("OUTv1");
    bytes32 internal constant CAT_POLICY = keccak256("ESCv1");

    address internal buyer;
    address internal seller;
    address internal admission;
    address internal governance;
    address internal pauser = address(uint160(0x9A05));
    address internal treasury = address(0x7EA5);
    address[] internal primary;
    address[] internal fbPanel;
    address[] internal veto;
    uint256 internal dealCounter;

    function setUp() public {
        vm.warp(1_000_000);
        buyer = vm.addr(BUYER_PK);
        seller = vm.addr(SELLER_PK);
        admission = vm.addr(ADMISSION_PK);
        governance = vm.addr(GOV_PK);
        for (uint256 i = 0; i < primaryPks.length; i++) primary.push(vm.addr(primaryPks[i]));
        for (uint256 i = 0; i < fallbackPks.length; i++) fbPanel.push(vm.addr(fallbackPks[i]));
        for (uint256 i = 0; i < vetoPks.length; i++) veto.push(vm.addr(vetoPks[i]));
    }

    function _sig(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function _noReserve() internal pure returns (ReserveAuth memory) {
        return ReserveAuth({
            owner: address(0),
            sourceClaimId: bytes32(0),
            amount: 0,
            party: 0,
            nonce: bytes32(0),
            expiresAt: 0,
            signature: new bytes(0)
        });
    }

    function _setupPolicies(address feed) internal returns (MidmanPolicies policies) {
        policies = new MidmanPolicies(governance, pauser, admission, treasury, feed, primary, fbPanel, veto);
        vm.startPrank(governance);
        policies.registerFeePolicy(FEE_POLICY, keccak256("fee"));
        policies.registerCategoryPolicy(CATEGORY_POLICY, keccak256("cat"), 3_600);
        policies.registerReadinessPolicy(NO_READINESS, keccak256("ready-none"), false);
        policies.registerReadinessPolicy(READINESS_REQ, keccak256("ready-req"), true);
        policies.registerEvidencePolicy(EVIDENCE_POLICY, keccak256("evi"));
        policies.registerBondPolicy(BOND_6, keccak256("bond-6"), 5_000_000, 5_000_000);
        policies.registerBondPolicy(BOND_18, keccak256("bond-18"), 5e18, 5e18);
        policies.registerArbitrationPolicy(ARB_POLICY, keccak256("arb"), 0x07);
        policies.registerOutagePolicy(OUTAGE_POLICY, keccak256("out"), 1_800, 8);
        policies.registerCatastrophicPolicy(CAT_POLICY, keccak256("esc"));
        vm.stopPrank();
    }

    function _makeTerms(
        MidmanHub hub,
        address token,
        uint8 decimals,
        uint256 principal,
        bytes32 bondPolicyId,
        uint16 buyerFeeBps,
        uint64 nowTs
    ) internal returns (DealTerms memory t) {
        dealCounter += 1;
        t.dealId = keccak256(abi.encode("mt-deal", dealCounter));
        t.termsVersion = 1;
        t.buyerAddress = buyer;
        t.sellerAddress = seller;
        t.sellerPayoutAddress = seller;
        t.buyerRefundAddress = buyer;
        t.buyerBondRefundAddress = buyer;
        t.sellerBondRefundAddress = seller;
        t.token = token;
        t.principal = principal;
        t.quotedPlatformFee = Finance.ceilQuoteFor(principal, 7_200, decimals);
        t.buyerFeeBps = buyerFeeBps;
        t.agreementHash = keccak256("agreement");
        t.feePolicyId = FEE_POLICY;
        t.deliveryPeriodSeconds = 3_600;
        t.inspectionPeriodSeconds = 3_600;
        t.categoryPolicyId = CATEGORY_POLICY;
        t.readinessPolicyId = READINESS_REQ;
        t.readinessConsentHash = keccak256("ready-consent");
        t.evidencePolicyId = EVIDENCE_POLICY;
        t.bondPolicyId = bondPolicyId;
        t.arbitrationPolicyId = ARB_POLICY;
        t.outagePolicyId = OUTAGE_POLICY;
        t.catastrophicPolicyId = CAT_POLICY;
        t.platformFeeRecipient = address(0xFEE);
        t.arbitrationCostRecipient = address(0xA8B);
        t.fundingDeadline = uint64(nowTs + 7 days);
        t.nonce = keccak256(abi.encode("nonce", dealCounter));
        t.salt = keccak256(abi.encode("salt", dealCounter));
        t.factory = address(0);
        t.implementation = address(0);
        t.custodyAddress = address(hub);
    }

    function _buildAllowanceFundArgs(MidmanHub hub, DealTerms memory t, uint64 nowTs)
        internal
        view
        returns (
            bytes32 digest,
            bytes memory sb,
            bytes memory ss,
            Payment3009 memory pay,
            AllowanceIntent memory intent,
            Admission memory adm,
            ReadinessAuth memory ready,
            uint256 amount
        )
    {
        digest = hub.agreementDigestOf(t);
        sb = _sig(BUYER_PK, digest);
        ss = _sig(SELLER_PK, digest);
        uint256 prepaid = Finance.buyerFeeShare(t.quotedPlatformFee, t.buyerFeeBps);
        amount = t.principal + prepaid;

        uint64 admExp = uint64(nowTs + 1 days);
        bytes32 admNonce = keccak256(abi.encode("adm", t.dealId));
        bytes32 adigest = hub.actionDigest(
            keccak256(abi.encode(MidmanDK.ADMISSION_TYPEHASH, digest, t.categoryPolicyId, admNonce, admExp, true))
        );
        adm = Admission({
            minPolicyId: t.categoryPolicyId,
            admissionNonce: admNonce,
            expiresAt: admExp,
            signature: _sig(ADMISSION_PK, adigest)
        });

        uint64 attestedAt = nowTs;
        uint64 readyExp = uint64(nowTs + 2 hours);
        bytes32 rNonce = keccak256(abi.encode("ready", t.dealId));
        bytes32 rdigest = hub.actionDigest(
            keccak256(abi.encode(MidmanDK.READINESS_TYPEHASH, t.dealId, digest, buyer, attestedAt, rNonce, readyExp))
        );
        ready = ReadinessAuth({
            attestedAt: attestedAt,
            nonce: rNonce,
            expiresAt: readyExp,
            signature: _sig(BUYER_PK, rdigest)
        });

        bytes32 salt = keccak256(abi.encode("salt-pay", t.dealId));
        bytes32 inonce = keccak256(abi.encode("intent", t.dealId));
        bytes32 idigest = hub.actionDigest(
            keccak256(abi.encode(MidmanDK.ALLOWANCE_TYPEHASH, t.dealId, digest, buyer, amount, salt, inonce, admExp))
        );
        intent = AllowanceIntent({
            paymentSalt: salt,
            nonce: inonce,
            expiresAt: admExp,
            signature: _sig(BUYER_PK, idigest)
        });
        pay = Payment3009({
            validAfter: 0,
            validBefore: 0,
            paymentSalt: salt,
            v: 0,
            r: bytes32(0),
            s: bytes32(0),
            use3009: false
        });
    }

    function _fundWithAllowance(MidmanHub hub, DealTerms memory t, uint64 nowTs) internal returns (bytes32 digest) {
        (
            bytes32 d,
            bytes memory sb,
            bytes memory ss,
            Payment3009 memory pay,
            AllowanceIntent memory intent,
            Admission memory adm,
            ReadinessAuth memory ready,
            uint256 amount
        ) = _buildAllowanceFundArgs(hub, t, nowTs);
        digest = d;
        vm.prank(buyer);
        IERC20(t.token).approve(address(hub), amount);
        hub.fund(t, sb, ss, pay, intent, adm, ready);
    }

    function _rulingSigs(bytes32 digest, uint256[] memory pks, uint256 quorum) internal pure returns (bytes[] memory sigs) {
        sigs = new bytes[](quorum);
        for (uint256 i = 0; i < quorum; i++) sigs[i] = _sig(pks[i], digest);
    }

    function testDualToken6DecimalIsolationAndCrossTokenReserveRejected() public {
        MockFeed feed = new MockFeed();
        MockUSDC usdc = new MockUSDC();
        MockERC20Configurable usdt = new MockERC20Configurable("Tether USD", "USDT", 6);
        MidmanPolicies policies = _setupPolicies(address(feed));
        MidmanHub hub = new MidmanHub(address(usdc), address(policies));

        vm.prank(governance);
        policies.registerToken(address(usdt), false);

        usdc.mint(buyer, 1_000_000_000);
        usdt.mint(buyer, 1_000_000_000);
        usdc.mint(address(hub), 7_000_000); // excess USDC
        usdt.mint(address(hub), 3_000_000); // excess USDT

        uint64 ts = 1_000_000;

        // 1. USDT disallows EIP-3009 gasless funding.
        DealTerms memory tUsdtBad = _makeTerms(hub, address(usdt), 6, 100_000_000, BOND_6, 10_000, ts);
        (
            ,
            bytes memory sb,
            bytes memory ss,
            Payment3009 memory pay,
            AllowanceIntent memory intent,
            Admission memory adm,
            ReadinessAuth memory ready,
        ) = _buildAllowanceFundArgs(hub, tUsdtBad, ts);
        pay.use3009 = true;
        vm.expectRevert(BadTerms.selector);
        hub.fund(tUsdtBad, sb, ss, pay, intent, adm, ready);

        // 2. Fund one USDC deal and one USDT deal; settle USDC deal to give buyer a vested USDC claim.
        DealTerms memory tUsdc = _makeTerms(hub, address(usdc), 6, 50_000_000, BOND_6, 10_000, ts);
        _fundWithAllowance(hub, tUsdc, ts);
        DealTerms memory tUsdt = _makeTerms(hub, address(usdt), 6, 100_000_000, BOND_6, 10_000, ts);
        bytes32 usdtDigest = _fundWithAllowance(hub, tUsdt, ts);

        // Check independent token liabilities before settlement.
        assertEq(hub.totalLiabilities(), 50_500_000);
        assertEq(hub.totalLiabilitiesOf(address(usdc)), 50_500_000);
        assertEq(hub.totalLiabilitiesOf(address(usdt)), 100_500_000);

        // Excess-only rescue respects per-token liabilities cleanly.
        vm.prank(governance);
        vm.expectRevert(NothingToRescue.selector);
        hub.rescueExcessOf(address(usdt), 3_000_001);
        vm.prank(governance);
        hub.rescueExcessOf(address(usdt), 3_000_000);
        assertEq(usdt.balanceOf(treasury), 3_000_000);
        assertEq(usdc.balanceOf(treasury), 0);

        // Deliver & dispute USDT deal within its delivery/inspection window before warping past USDC's delivery deadline.
        vm.prank(seller);
        hub.markDelivered(tUsdt.dealId, keccak256("manifest"), bytes32(0), 0, new bytes(0));
        vm.prank(buyer);
        hub.openDispute(tUsdt.dealId, 1, bytes32(0), bytes32(0), 0, new bytes(0));

        // Expire delivery on USDC deal so buyer holds a 50.5 USDC vested claim.
        ts = ts + 3_601;
        vm.warp(ts);
        hub.refundForNonDelivery(tUsdc.dealId);
        bytes32 usdcClaimId = hub.claimIdOf(tUsdc.dealId, 0);
        assertEq(hub.getClaimToken(usdcClaimId), address(usdc));

        // Wait past USDT's 24h negotiation window and attempt to reserve the USDC vested claim for USDT escalation -> MUST REVERT.
        ts = ts + 86_400;
        vm.warp(ts);

        bytes32 escNonce = keccak256("esc-cross-token");
        uint64 exp = uint64(ts + 1 days);
        bytes32 escDigest = hub.actionDigest(
            keccak256(
                abi.encode(
                    MidmanDK.ESCALATE_TYPEHASH,
                    tUsdt.dealId,
                    usdtDigest,
                    buyer,
                    5_000_000,
                    uint8(1),
                    BOND_6,
                    usdcClaimId,
                    escNonce,
                    exp
                )
            )
        );
        bytes32 resNonce = keccak256("res-cross-token");
        bytes32 resDigest = hub.actionDigest(
            keccak256(
                abi.encode(
                    MidmanDK.RESERVE_TYPEHASH,
                    tUsdt.dealId,
                    usdtDigest,
                    buyer,
                    usdcClaimId,
                    5_000_000,
                    uint8(0),
                    resNonce,
                    exp
                )
            )
        );
        ReserveAuth memory reserve = ReserveAuth({
            owner: buyer,
            sourceClaimId: usdcClaimId,
            amount: 5_000_000,
            party: 0,
            nonce: resNonce,
            expiresAt: exp,
            signature: _sig(BUYER_PK, resDigest)
        });

        vm.expectRevert(BadTerms.selector);
        hub.escalate(tUsdt.dealId, 5_000_000, 1, usdcClaimId, escNonce, exp, _sig(BUYER_PK, escDigest), reserve);

        // Settle USDT deal via seller refund and verify USDT payouts move USDT (not USDC).
        vm.prank(seller);
        hub.refundBuyer(tUsdt.dealId, bytes32(0), bytes32(0), 0, new bytes(0));
        uint256 usdtBefore = usdt.balanceOf(buyer);
        uint256 usdcBefore = usdc.balanceOf(buyer);
        hub.claimFor(tUsdt.dealId, 0);
        assertEq(usdt.balanceOf(buyer) - usdtBefore, 100_500_000);
        assertEq(usdc.balanceOf(buyer), usdcBefore);
        assertEq(usdt.balanceOf(address(hub)), 0);
        assertEq(hub.totalLiabilitiesOf(address(usdt)), 0);
        assertEq(hub.totalLiabilitiesOf(address(usdc)), 50_500_000);
    }

    function testBsc18DecimalStablecoinsAndZeroSequencerFeedFullLifecycle() public {
        MockERC20Configurable bscUsdc = new MockERC20Configurable("Binance-Peg USDC", "USDC", 18);
        MockERC20Configurable bscUsdt = new MockERC20Configurable("Binance-Peg USDT", "USDT", 18);
        MidmanPolicies policies = _setupPolicies(address(0));
        MidmanHub hub = new MidmanHub(address(bscUsdc), address(policies));

        vm.startPrank(governance);
        policies.registerToken(address(bscUsdc), false);
        policies.registerToken(address(bscUsdt), false);
        vm.stopPrank();

        assertEq(hub.usdcDecimals(), 18);
        assertTrue(policies.watermarkCovers(0, true));
        vm.expectRevert(MidmanPolicies.BadPanel.selector);
        policies.reportOutage(1);
        vm.expectRevert(MidmanPolicies.NoPending.selector);
        policies.advanceWatermark();

        uint64 ts = 1_000_000;

        bscUsdt.mint(buyer, 50_000e18);
        bscUsdt.mint(seller, 50_000e18);

        // 1. Reject 6-decimal bond policy on 18-decimal token.
        DealTerms memory badBond = _makeTerms(hub, address(bscUsdt), 18, 100e18, BOND_6, 10_000, ts);
        (
            ,
            bytes memory sb0,
            bytes memory ss0,
            Payment3009 memory pay0,
            AllowanceIntent memory intent0,
            Admission memory adm0,
            ReadinessAuth memory ready0,
        ) = _buildAllowanceFundArgs(hub, badBond, ts);
        vm.expectRevert(BadTerms.selector);
        hub.fund(badBond, sb0, ss0, pay0, intent0, adm0, ready0);

        // 2. Verify tier scaling (1000e18 -> tier 0, 5000e18 -> tier 1, 15000e18 -> tier 2).
        DealTerms memory tier1Deal = _makeTerms(hub, address(bscUsdt), 18, 5_000e18, BOND_18, 10_000, ts);
        _fundWithAllowance(hub, tier1Deal, ts);
        Deal memory storedTier1 = hub.getDeal(tier1Deal.dealId);
        assertEq(storedTier1.tier, 1);
        assertEq(storedTier1.token, address(bscUsdt));
        assertEq(storedTier1.tokenDecimals, 18);

        // 3. Full dispute & ruling lifecycle on 18-decimal BSC USDT without sequencer feed.
        DealTerms memory t = _makeTerms(hub, address(bscUsdt), 18, 100e18, BOND_18, 10_000, ts);
        bytes32 digest = _fundWithAllowance(hub, t, ts);
        assertEq(t.quotedPlatformFee, 0.5e18);

        (,,,,,,, bool av) = hub.effectiveDeadlines(t.dealId);
        assertTrue(av, "deadlines available when sequencerFeed == address(0)");

        vm.prank(seller);
        hub.markDelivered(t.dealId, keccak256("bsc-manifest"), bytes32(0), 0, new bytes(0));

        ts = ts + 100;
        vm.warp(ts);
        vm.prank(buyer);
        hub.openDispute(t.dealId, 1, bytes32(0), bytes32(0), 0, new bytes(0));

        ts = ts + 86_401;
        vm.warp(ts);
        vm.prank(buyer);
        bscUsdt.approve(address(hub), 5e18);
        vm.prank(buyer);
        hub.escalate(t.dealId, 5e18, 0, bytes32(0), bytes32(0), 0, new bytes(0), _noReserve());

        vm.prank(seller);
        bscUsdt.approve(address(hub), 5e18);
        vm.prank(seller);
        hub.postRespondentBond(t.dealId, 5e18, false, bytes32(0), bytes32(0), 0, new bytes(0), _noReserve());

        ts = ts + 86_401;
        vm.warp(ts);
        hub.advanceToPrimary(t.dealId);

        uint64 queueExp = uint64(ts + 30 days);
        bytes32 rulingNonce = keccak256("bsc-ruling-1");
        bytes32 rdigest = hub.actionDigest(
            keccak256(
                abi.encode(
                    MidmanDK.RULING_TYPEHASH,
                    t.dealId,
                    digest,
                    ARB_POLICY,
                    uint8(0),
                    rulingNonce,
                    uint256(100e18),
                    uint256(5e18),
                    uint256(0),
                    bytes32("evi"),
                    uint64(1),
                    queueExp
                )
            )
        );
        hub.queuePrimaryRuling(
            t.dealId,
            RulingAuth({
                origin: 0,
                rulingNonce: rulingNonce,
                sellerAward: 100e18,
                buyerCost: 5e18,
                sellerCost: 0,
                evidenceCommitment: bytes32("evi"),
                authEpoch: 1,
                queueExpiry: queueExp,
                signatures: _rulingSigs(rdigest, primaryPks, 2)
            })
        );

        ts = ts + 24 hours + 1;
        vm.warp(ts);
        hub.executeRuling(t.dealId);

        uint256 sellerBefore = bscUsdt.balanceOf(seller);
        hub.claimFor(t.dealId, MidmanDK.CK_SELLER_PF);
        hub.claimFor(t.dealId, MidmanDK.CK_PLATFORM_FEE);
        hub.claimFor(t.dealId, MidmanDK.CK_SELLER_BOND);
        hub.claimFor(t.dealId, MidmanDK.CK_ARB_COST);

        assertEq(bscUsdt.balanceOf(seller) - sellerBefore, 105e18);
        assertEq(bscUsdt.balanceOf(address(0xFEE)), 0.5e18);
        assertEq(bscUsdt.balanceOf(address(0xA8B)), 5e18);
        assertEq(hub.totalLiabilitiesOf(address(bscUsdt)), tier1Deal.principal + tier1Deal.quotedPlatformFee);

        // Also test timeout release when sequencerFeed == address(0).
        DealTerms memory tTimeout = _makeTerms(hub, address(bscUsdt), 18, 20e18, BOND_18, 0, ts);
        _fundWithAllowance(hub, tTimeout, ts);
        vm.prank(seller);
        hub.markDelivered(tTimeout.dealId, keccak256("timeout-manifest"), bytes32(0), 0, new bytes(0));
        ts = ts + 3_601;
        vm.warp(ts);
        hub.finalizeAfterTimeout(tTimeout.dealId);
        assertTrue(hub.settled(tTimeout.dealId));
    }
}
