import { hexToBigInt, toHex, type Address, type Hex } from 'viem';
import { and, eq } from 'drizzle-orm';

import { db } from '@/db/client';
import { userSafes, type AaPendingUserOp } from '@/db/schema';
import { makoAbi } from '@/lib/MakoMarkets.abi';
import { MAKO_ADDRESS, ROUNDS_ADDRESS } from '@/lib/contract';
import { assertRoundsRelease } from '@/lib/rounds-release';
import { roundsAbi } from '@/lib/rounds-abi';
import {
  assertRoundClaimCall,
  assertRoundEnterBatchedCalls,
  assertRoundEnterCall,
  assertRoundRefundCall,
  assertRoundScheduleCall,
  assertRoundScheduleShape,
  assertRoundScheduler,
} from '@/lib/rounds-call-allowlist';
import {
  assertMxCancelAllCall,
  assertMxCancelCall,
  assertMxDepositBatchedCalls,
  assertMxMergeCall,
  assertMxMintCall,
  assertMxRedeemCall,
  assertMxSetOrderSignerCall,
  assertMxWithdrawCall,
} from '@/lib/exchange-call-allowlist';
import { PENDING_TTL_MS, VALIDITY_WINDOW_MAX_UINT48 } from '@/lib/aa-constants';
import { isSupportedAaChainId } from '@/lib/aa-config';
import { isPmEnabled } from '@/lib/pm-enabled';
import {
  assertBetBatchedCalls,
  assertBetSingleCall,
  assertClaimCall,
  assertClaimCreatorFeeCall,
  assertCreateMarketBatchedCallsShape,
  assertCreateMarketBatchedCallsSponsor,
  assertCreateMarketCall,
  assertCreateMarketShape,
  assertPmCreateMarketCall,
  assertPmCreateMarketShapeNoTreasury,
  assertSendUsdcCall,
  assertSponsorableCall,
  NotAllowedError,
} from '@/lib/aa-call-allowlist';
import {
  assertPmBetBatchedCalls,
  assertPmBetBatchedCallsShape,
  assertPmBetCall,
  assertPmBetCallShape,
  assertPmCancelCall,
  assertPmCancelCallShape,
  assertPmClaimCall,
  assertPmConfirmCall,
  assertPmConfirmCallShape,
  assertPmDistributeCall,
  assertPmDistributeCallShape,
  assertPmEditMetadataCall,
  assertPmEditMetadataCallShapeNoTreasury,
  assertPmFinalizeCall,
  assertPmFinalizeMetadataCall,
  assertPmResolveCall,
  assertPmResolveCallShape,
  assertPmStakeBatchedCalls,
  assertPmStakeBatchedCallsShape,
  assertPmStakeCall,
  assertPmStakeCallShape,
} from '@/lib/private-markets/pm-call-allowlist';
import { createSponsorMarketStateCache } from '@/lib/private-markets/sponsor-chain-state';
import { getAaPublicClient } from '@/lib/aa-public-client';
import { summarizeAaErrorWithCause } from '@/lib/aa-errors';
import {
  insertPending,
  CREATOR_FEE_OP_TTL_S,
  CREATOR_FEE_MIN_SIGNING_S,
  creatorFeeOpMayHaveLanded,
  loadInFlightForSafe,
  transitionPendingToExpired,
} from '@/lib/aa-pending-user-ops';
import { SponsorRequest } from '@/lib/aa-route-schemas';
import {
  decrementForRefund,
  incrementOrReject,
  SponsorExitNotReady,
  type SponsorBucket,
} from '@/lib/aa-sponsor-limits';
import { MONAD_TESTNET_ID } from '@/lib/chain';
import { checkSameOrigin } from '@/lib/csrf';
import { isJsonRpcReject } from '@/lib/aa-rpc';
import { getUserSession } from '@/lib/user-session';
import { buildSponsoredUserOp, SigningWindowExhaustedError, wrapperCallDataFor } from '@/lib/user-op';
import { computeUserOpHash } from '@/lib/user-op-hash';
import { storedToPacked } from '@/lib/user-op-types';
import { PM_CONTRACT_ADDRESS } from '@/lib/contract';
import { decodeFunctionData } from 'viem';
import {
  PM_CREATE_MARKET_ABI,
  type PmCreateParamsTuple,
} from '@/lib/private-markets/abi-fragments';
import { getPmTreasuryAddress } from '@/lib/private-markets/treasury';
import { assertPmSponsorDraft } from '@/lib/private-markets/sponsor-gate';
import { mapShapeEnum } from '@/lib/private-markets/normalize';

// ----------------------------------------------------------------------------
// POST /api/aa/sponsor
//
// Build + persist a sponsored ERC-4337 user op. Returns the userOp + SafeOp
// hash + userOpHash so the browser can sign via Magic and post the result
// back to /api/aa/send.
//
// Steps (mirror plan v4 §"/api/aa/sponsor flow"):
//   0. checkSameOrigin (CSRF gate — same as /api/user/auth)
//   1. getUserSession → 401 if absent
//   2. zod-validate body via SponsorRequest discriminatedUnion('kind', […])
//   3. chainId allowlist (Monad testnet only)
//   4. user_safes lookup → 403 if absent
//   5. Validator dispatch on parsed.data.kind, all → 403 NOT_ALLOWED on mismatch:
//        smoke       → assertSponsorableCall  (USDC.transfer self 0n|1n)
//        bet_single  → assertBetSingleCall    (placeBet to MAKO)
//        bet_batched → assertBetBatchedCalls  (tuple [approve(MAKO, MaxUint256), placeBet(...)])
//   6. PRECHECK in-flight row; same-user own-pending → 200 with full
//      payload (`recovered: true`); cross-user OR non-pending → 409
//   7. Atomic aa_sponsor_limits increment; >cap → 429
//   8. buildSponsoredUserOp; arg shape mirrors the kind:
//        smoke / bet_single → { call }
//        bet_batched        → { calls }   (lib emits MultiSend wrapper)
//      PathXMismatchError → refund + 500;
//      JsonRpcReject → 503; transport → 502
//   9. INSERT aa_pending_user_ops ON CONFLICT DO NOTHING; race-loss →
//      refund + reload + serializeExistingInFlight
//  10. Return 200 with the freshly-built userOp + hash + expiresAt
//
// Same-origin enforcement is step 0 because every later step (session
// lookup, DB read, RPC call) costs more than rejecting a malicious cross-
// origin request up front.
//
// `Authorization: Bearer <session cookie>` is NOT used here — the existing
// app uses session cookies + same-origin for auth. The sponsor route
// inherits that. Postman/curl callers must include the cookie header.
// ----------------------------------------------------------------------------

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type ServerError =
  | { status: number; body: Record<string, unknown> };

/// Detection stopgap: sub-phase B's `buildSponsoredUserOp` throws a plain
/// Error with the message prefix below on a Path X invariant violation. A
/// typed `PathXMismatchError` class is tracked as a sub-phase B follow-up;
/// when that ships, swap the regex for `instanceof`. See plan §Risks.
/// The wall-clock moment (ms) after which a creator-fee op with this validUntil leaves under CREATOR_FEE_MIN_SIGNING_S to
/// sign. One definition for the pre-build check and the post-build deadline, so they cannot disagree at a boundary.
function creatorFeeSignableUntilMs(validUntil: bigint): number {
  return Number(validUntil - BigInt(CREATOR_FEE_MIN_SIGNING_S)) * 1000;
}

/// setTimeout's largest delay; a longer one fires at once (step 6b already refuses heads far enough ahead to need it).
const MAX_TIMER_MS = 2 ** 31 - 1;
/// How far ahead of the server clock a chain head may be stamped before step 6b treats the read as faulty.
const CREATOR_FEE_MAX_HEAD_AHEAD_S = 60;

/// Resolves with the build, or rejects with SigningWindowExhaustedError once `deadlineMs` passes first. The build
/// itself is not cancelled (its RPCs take no signal), but it checks the same deadline before requesting a sponsorship.
async function withinSigningDeadline<T>(building: Promise<T>, deadlineMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new SigningWindowExhaustedError('route deadline')), Math.min(MAX_TIMER_MS, Math.max(0, deadlineMs - Date.now())));
  });
  try {
    return await Promise.race([building, late]);
  } finally {
    clearTimeout(timer);
    building.catch(() => {}); // a build that loses the race and later fails is not an unhandled rejection
  }
}

function isPathXMismatch(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  return /user-op:\s*safeAddress mismatch/i.test(e.message);
}

function mapBuildErrorToResponse(e: unknown): ServerError {
  const summary = summarizeAaErrorWithCause(e);
  if (isPathXMismatch(e)) {
    return {
      status: 500,
      body: { error: 'INTERNAL', message: summary.message },
    };
  }
  if (isJsonRpcReject(e)) {
    return {
      status: 503,
      body: { error: 'SPONSOR_UNAVAILABLE', message: summary.message },
    };
  }
  return {
    status: 502,
    body: { error: 'UPSTREAM', message: summary.message },
  };
}

/// Branches on (existing.userId, existing.status) to decide whether the
/// caller gets back the full signing payload (same-user own-pending —
/// dropped-response recovery) or just a minimal status snapshot.
/// Used by BOTH the precheck branch (step 6) and the INSERT race-loss
/// branch (step 9).
function serializeExistingInFlight(args: {
  existing: AaPendingUserOp;
  sessionUserId: string;
  chainId: number;
  /// The Safe wrapper callData this request would build (wrapperCallDataFor). The pending op is handed back only
  /// when it is this same request; any other request gets IN_FLIGHT, on every path that reaches here (step 6's
  /// reload after a missed retire, and step 9's race loss), so a signature can never be answered with a different
  /// action (adversary passes on the pool page, 2026-09-30).
  expectedCallData: Hex;
}): ServerError {
  const { existing, sessionUserId, chainId } = args;
  if (
    existing.userId === sessionUserId &&
    existing.status === 'pending' &&
    existing.userOp.callData.toLowerCase() === args.expectedCallData.toLowerCase()
  ) {
    const userOpHash = computeUserOpHash({
      userOp: storedToPacked(existing.userOp),
      chainId,
    });
    return {
      status: 200,
      body: {
        pendingUserOpId: existing.id,
        userOp: existing.userOp,
        safeOpHash: existing.safeOpHash,
        userOpHash,
        validAfter: toHex(existing.validAfter),
        validUntil: toHex(existing.validUntil),
        expiresAt: existing.expiresAt.toISOString(),
        recovered: true,
      },
    };
  }
  return {
    status: 409,
    body: {
      error: 'IN_FLIGHT',
      existing: {
        id: existing.id,
        status: existing.status,
        statusUpdatedAt: existing.statusUpdatedAt.toISOString(),
      },
    },
  };
}

export async function POST(req: Request) {
  // Step -1: PM feature-flag gate. When NEXT_PUBLIC_PM_ENABLED is
  // not literal "true", reject any kind starting with `pm_` with
  // 503 BEFORE any session check, zod-parse, DB read, RPC, or
  // user-op build. This prevents a direct API caller from
  // bypassing the UI gate (HoverRevealPicker hides the PRIVATE
  // column; /create/private and /m/[slug] return 404; this seals
  // the AA-sponsor surface). `/api/aa/send` is intentionally NOT
  // gated — it has no `kind` in its request body and the drain
  // policy lets already-validated pending rows complete; see
  // [[mako-pm-gate]] memory + the gate plan's locked decision #6.
  if (!isPmEnabled()) {
    try {
      const body = (await req.clone().json()) as { kind?: unknown };
      if (typeof body?.kind === 'string' && body.kind.startsWith('pm_')) {
        return Response.json(
          { error: 'feature_not_enabled' },
          { status: 503 },
        );
      }
    } catch {
      // Malformed body falls through to the existing zod-parse
      // path below, which returns 400 `bad_body` consistently.
    }
  }

  // Step 0: same-origin gate.
  const origin = checkSameOrigin(req);
  if (!origin.ok) {
    return Response.json({ error: 'cross_origin' }, { status: 403 });
  }

  // Step 1: session.
  const session = await getUserSession();
  if (!session) {
    return Response.json({ error: 'unauthenticated' }, { status: 401 });
  }

  // Step 1b: the browser names the account it is acting for (x-mako-eoa). A tab still showing account A after B signed
  // in on another tab must not spend B's daily allowance or hold B's in-flight slot: refused before any count, RPC
  // read, sponsorship or pending row (Codex CLAIM_TILE R2 F1).
  if (session.magicEoa && req.headers.get('x-mako-eoa')?.toLowerCase() !== session.magicEoa.toLowerCase()) {
    return Response.json({ error: 'session_changed' }, { status: 409 });
  }

  // Step 2: zod-validate body.
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return Response.json({ error: 'bad_body' }, { status: 400 });
  }
  const parsed = SponsorRequest.safeParse(raw);
  if (!parsed.success) {
    return Response.json(
      { error: 'bad_body', issues: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const { chainId } = parsed.data;

  // Step 3: chainId allowlist. Same gate for every `kind`.
  if (!isSupportedAaChainId(chainId) || chainId !== MONAD_TESTNET_ID) {
    return Response.json(
      { error: 'NOT_ALLOWED', reason: 'chain_unsupported' },
      { status: 400 },
    );
  }

  // Step 4: user_safes lookup. Same gate for every `kind`.
  const safeRows = await db
    .select({ safeAddress: userSafes.safeAddress })
    .from(userSafes)
    .where(
      and(
        eq(userSafes.userId, session.userId),
        eq(userSafes.chainId, chainId),
      ),
    )
    .limit(1);
  const userSafe = safeRows[0];
  if (!userSafe) {
    return Response.json(
      { error: 'NOT_ALLOWED', reason: 'no_user_safe' },
      { status: 403 },
    );
  }
  const safeAddress = userSafe.safeAddress as Address;

  // Step 5: callData allowlist + per-kind builder args.
  //
  // Phase 1D Group 4: dispatch on `kind`. Each branch validates the
  // kind-specific shape and prepares the args for buildSponsoredUserOp.
  // The common middle (precheck / rate-limit / INSERT / conflict) is
  // shared below.
  type Call = { to: Address; value: bigint; data: Hex };
  let buildArgs:
    | {
        kind:
          | 'smoke'
          | 'bet_single'
          | 'send_usdc'
          | 'create_market'
          | 'claim'
          | 'claim_creator_fee'
          | 'pm_create_market'
          | 'pm_bet'
          | 'pm_stake'
          | 'pm_claim'
          | 'pm_resolve'
          | 'pm_confirm'
          | 'pm_distribute'
          | 'pm_cancel'
          | 'pm_finalize'
          | 'pm_finalize_metadata'
          | 'pm_edit_metadata'
          | 'round_enter'
          | 'round_claim'
          | 'round_refund'
          | 'round_schedule'
          | 'mx_withdraw'
          | 'mx_cancel'
          | 'mx_cancel_all'
          | 'mx_mint'
          | 'mx_merge'
          | 'mx_redeem'
          | 'mx_set_order_signer';
        call: Call;
      }
    | {
        kind:
          | 'bet_batched'
          | 'create_market_batched'
          | 'pm_bet_batched'
          | 'pm_stake_batched'
          | 'round_enter_batched'
          | 'mx_deposit_batched';
        calls: readonly [Call, Call];
      };
  try {
    switch (parsed.data.kind) {
      case 'smoke': {
        const c = parsed.data.call;
        const call: Call = {
          to: c.to as Address,
          value: hexToBigInt(c.value as Hex),
          data: c.data as Hex,
        };
        assertSponsorableCall({ chainId, safeAddress, call });
        buildArgs = { kind: 'smoke', call };
        break;
      }
      case 'bet_single': {
        const c = parsed.data.call;
        const call: Call = {
          to: c.to as Address,
          value: hexToBigInt(c.value as Hex),
          data: c.data as Hex,
        };
        assertBetSingleCall({ chainId, safeAddress, call });
        buildArgs = { kind: 'bet_single', call };
        break;
      }
      case 'bet_batched': {
        const [a, b] = parsed.data.calls;
        const calls: readonly [Call, Call] = [
          {
            to: a.to as Address,
            value: hexToBigInt(a.value as Hex),
            data: a.data as Hex,
          },
          {
            to: b.to as Address,
            value: hexToBigInt(b.value as Hex),
            data: b.data as Hex,
          },
        ];
        assertBetBatchedCalls({ chainId, safeAddress, calls });
        buildArgs = { kind: 'bet_batched', calls };
        break;
      }
      case 'send_usdc': {
        const c = parsed.data.call;
        const call: Call = {
          to: c.to as Address,
          value: hexToBigInt(c.value as Hex),
          data: c.data as Hex,
        };
        assertSendUsdcCall({ chainId, safeAddress, call });
        buildArgs = { kind: 'send_usdc', call };
        break;
      }
      case 'create_market': {
        const c = parsed.data.call;
        const call: Call = {
          to: c.to as Address,
          value: hexToBigInt(c.value as Hex),
          data: c.data as Hex,
        };
        // Round-8 MINOR 1: cheap shape-only checks BEFORE the chain-
        // time RPC. Wrong target / wrong selector / bad mType / bad
        // question / immutable bettingCloseTime > closeTime all
        // reject without paying for a getBlock roundtrip. An authed
        // tester spamming malformed bodies cannot force chain-time
        // reads. Full validator below repeats these checks plus
        // the clock-relative invariants.
        assertCreateMarketShape({ chainId, safeAddress, call });

        // ONLY now do we pay the RPC cost for the latest chain block
        // timestamp. ONLY the create_market case incurs this; smoke /
        // bet_single / bet_batched / send_usdc are byte-for-byte
        // unchanged. Browser Date.now() is never trusted here.
        const block = await getAaPublicClient(chainId).getBlock({
          blockTag: 'latest',
        });
        // v4 redeploy (slice 4c): validator is async and reads
        // blocked(safeAddress) from the v4 contract for non-MAKO creates.
        // The chain read lives inside the validator (per codex r7 nit-2)
        // so the route doesn't need to know about the gate; we just
        // hand it a publicClient-backed callback. MAKO creates skip
        // the read by design (admin-Safe owner gate is the access control).
        const aaClient = getAaPublicClient(chainId);
        await assertCreateMarketCall({
          chainId,
          safeAddress,
          call,
          nowSec: block.timestamp,
          readBlocked: async (safe) =>
            (await aaClient.readContract({
              address: MAKO_ADDRESS,
              abi: makoAbi,
              functionName: 'blocked',
              args: [safe],
            })) as boolean,
          readCreatorCreatesToday: async (safe) => {
            const [count, remaining] = (await aaClient.readContract({
              address: MAKO_ADDRESS,
              abi: makoAbi,
              functionName: 'creatorCreatesToday',
              args: [safe],
            })) as readonly [bigint, bigint];
            return { count, remaining };
          },
        });
        buildArgs = { kind: 'create_market', call };
        break;
      }
      case 'create_market_batched': {
        // v4 redeploy (slice 4c-3): batched approve+create for Magic users
        // whose Safe has insufficient USDC allowance against MakoMarketsV4.
        // Same shape-then-clock-then-blocklist discipline as the single-call
        // path; the batched validator handles tuple-level checks (approve
        // target/spender/amount) and recurses into the same async single-
        // call sponsor validator for sub[1].
        const sub0 = parsed.data.calls[0];
        const sub1 = parsed.data.calls[1];
        const calls: readonly [Call, Call] = [
          {
            to: sub0.to as Address,
            value: hexToBigInt(sub0.value as Hex),
            data: sub0.data as Hex,
          },
          {
            to: sub1.to as Address,
            value: hexToBigInt(sub1.value as Hex),
            data: sub1.data as Hex,
          },
        ] as const;
        // Cheap shape pre-flight before any RPC. assertCreateMarketBatched-
        // CallsShape recurses into the sync single-call shape validator.
        assertCreateMarketBatchedCallsShape({
          chainId,
          safeAddress,
          calls,
        });
        const block = await getAaPublicClient(chainId).getBlock({
          blockTag: 'latest',
        });
        const aaClient = getAaPublicClient(chainId);
        await assertCreateMarketBatchedCallsSponsor({
          chainId,
          safeAddress,
          calls,
          nowSec: block.timestamp,
          readBlocked: async (safe) =>
            (await aaClient.readContract({
              address: MAKO_ADDRESS,
              abi: makoAbi,
              functionName: 'blocked',
              args: [safe],
            })) as boolean,
          readCreatorCreatesToday: async (safe) => {
            const [count, remaining] = (await aaClient.readContract({
              address: MAKO_ADDRESS,
              abi: makoAbi,
              functionName: 'creatorCreatesToday',
              args: [safe],
            })) as readonly [bigint, bigint];
            return { count, remaining };
          },
        });
        buildArgs = { kind: 'create_market_batched', calls };
        break;
      }
      case 'claim': {
        // claim-magic-parity: single-call MakoMarketsV4.claim(id) from
        // the Safe. No clock-relative checks — contract enforces
        // resolution + position + has-not-claimed.
        const c = parsed.data.call;
        const call: Call = {
          to: c.to as Address,
          value: hexToBigInt(c.value as Hex),
          data: c.data as Hex,
        };
        assertClaimCall({ chainId, safeAddress, call });
        buildArgs = { kind: 'claim', call };
        break;
      }
      case 'claim_creator_fee': {
        // Creator earnings: single-call MakoMarketsV4.claimCreatorFee(id) from the Safe. Shape-only like claim; the
        // contract enforces creator + resolved + not-claimed + not-REFUND.
        const c = parsed.data.call;
        const call: Call = {
          to: c.to as Address,
          value: hexToBigInt(c.value as Hex),
          data: c.data as Hex,
        };
        assertClaimCreatorFeeCall({ chainId, safeAddress, call });
        buildArgs = { kind: 'claim_creator_fee', call };
        break;
      }
      case 'pm_create_market': {
        const c = parsed.data.call;
        const call: Call = {
          to: c.to as Address,
          value: hexToBigInt(c.value as Hex),
          data: c.data as Hex,
        };

        // Stage 1: cheap shape-only checks BEFORE any RPC. Wrong
        // target / value / selector / shape enum / metadata size /
        // immutable closeAt > stakingOpensAt all reject without
        // paying for getBlock OR getPmTreasuryAddress. An authed
        // caller spamming malformed bodies cannot force RPC reads.
        assertPmCreateMarketShapeNoTreasury({ chainId, safeAddress, call });

        // Parallel RPC reads — independent. getBlock is one roundtrip;
        // getPmTreasuryAddress is cached after first call (env fallback
        // on RPC failure per treasury.ts contract).
        const [treasury, block] = await Promise.all([
          getPmTreasuryAddress(),
          getAaPublicClient(chainId).getBlock({ blockTag: 'latest' }),
        ]);

        // Stage 1+2+3: full validator. Re-runs Stage 1 (cheap) plus
        // treasury exclusion + clock check. Keeps invariants
        // self-contained — each entry point validates everything it
        // claims to validate.
        assertPmCreateMarketCall({
          chainId,
          safeAddress,
          call,
          treasury,
          nowSec: block.timestamp,
        });

        // ABI-decode the call params to extract clientNonce + shape
        // for the draft-row gate. The validator already proved the
        // calldata decodes cleanly, so this can't realistically throw
        // here, but the try/catch keeps a malformed-decoded edge case
        // from escaping as a 500.
        let params: PmCreateParamsTuple;
        try {
          const decoded = decodeFunctionData({
            abi: PM_CREATE_MARKET_ABI,
            data: call.data,
          });
          params = (decoded.args as readonly [PmCreateParamsTuple])[0];
        } catch {
          throw new NotAllowedError('pm_bad_create_args', 'decode_failed');
        }

        // Draft-row gate (SELECT FOR UPDATE). Reasons map 1:1 to the
        // plan's 3 rejection paths; surfaced as 403 NOT_ALLOWED with
        // the helper's stable reason string in the response body.
        const gate = await assertPmSponsorDraft({
          chainId,
          contractAddress: PM_CONTRACT_ADDRESS,
          clientNonce: params.clientNonce,
          sessionWallet: safeAddress,
          shapeFromCall: mapShapeEnum(params.shape),
        });
        if (!gate.ok) {
          console.warn('[aa.sponsor.pm_gate_rejected]', {
            reason: gate.reason,
            userId: session.userId,
            chainId,
          });
          return Response.json(
            { error: 'NOT_ALLOWED', reason: gate.reason },
            { status: 403 },
          );
        }

        // ⚠️ Sweep race window opens here per v6 plan. Recovery is via
        // the indexer's dx-row path (processMarketCreated synthetic
        // insert) when MarketCreated arrives for a since-swept pending
        // row. No funds at risk; user just gets a synthetic-slug
        // market instead of their chosen one.
        buildArgs = { kind: 'pm_create_market', call };
        break;
      }

      // ── Phase 2E-1 PM action branches (slice 1D-2) ──────────────────────
      //
      // Seven branches share a chain-state hydration step: bet / stake
      // / resolve / confirm / distribute / cancel / edit_metadata all
      // need market state via `readSponsorMarketState`. Each route
      // invocation creates a FRESH request-scoped cache (per the
      // v7 MAJ-1 module-scope-cache bug). Even though each branch
      // currently only hydrates one marketId, the cache is the
      // contract for "no second multicall for the same id" — and a
      // future internal refactor (e.g., a pre-flight existence check)
      // would silently regress without it.
      //
      // Three branches need NO chain state: claim / finalize /
      // finalize_metadata — the contract enforces every gate and
      // idempotency. They run the structural-only validators below.
      //
      // bet / stake / resolve / edit_metadata all need `nowSec` for
      // their time-window check. `getBlock` is read once and passed
      // through.
      case 'pm_bet': {
        const c = parsed.data.call;
        const call: Call = {
          to: c.to as Address,
          value: hexToBigInt(c.value as Hex),
          data: c.data as Hex,
        };
        // Codex r2 MAJ-1: cheap shape-only checks BEFORE getBlock(). A
        // malformed authenticated request must never force an RPC
        // roundtrip — same pattern createMarket already uses via
        // assertCreateMarketShape.
        assertPmBetCallShape({ chainId, safeAddress, call });
        const block = await getAaPublicClient(chainId).getBlock({
          blockTag: 'latest',
        });
        const cache = createSponsorMarketStateCache();
        await assertPmBetCall({
          chainId,
          safeAddress,
          call,
          nowSec: block.timestamp,
          cache,
        });
        buildArgs = { kind: 'pm_bet', call };
        break;
      }
      case 'pm_bet_batched': {
        // Codex r1 MAJ-1: Magic first-bet path. tuple[0] is
        // approve(USDC, PM, MaxUint256); tuple[1] is bet(...).
        const [a, b] = parsed.data.calls;
        const calls: readonly [Call, Call] = [
          {
            to: a.to as Address,
            value: hexToBigInt(a.value as Hex),
            data: a.data as Hex,
          },
          {
            to: b.to as Address,
            value: hexToBigInt(b.value as Hex),
            data: b.data as Hex,
          },
        ];
        // Codex r2 MAJ-1 pre-flight: shape-only batched check before
        // getBlock. Catches wrong approve target/spender/amount + wrong
        // bet target/selector/side/amount without paying for RPC.
        assertPmBetBatchedCallsShape({ chainId, safeAddress, calls });
        const block = await getAaPublicClient(chainId).getBlock({
          blockTag: 'latest',
        });
        const cache = createSponsorMarketStateCache();
        await assertPmBetBatchedCalls({
          chainId,
          safeAddress,
          calls,
          nowSec: block.timestamp,
          cache,
        });
        buildArgs = { kind: 'pm_bet_batched', calls };
        break;
      }
      case 'pm_stake': {
        const c = parsed.data.call;
        const call: Call = {
          to: c.to as Address,
          value: hexToBigInt(c.value as Hex),
          data: c.data as Hex,
        };
        // Codex r2 MAJ-1 pre-flight.
        assertPmStakeCallShape({ chainId, safeAddress, call });
        const block = await getAaPublicClient(chainId).getBlock({
          blockTag: 'latest',
        });
        const cache = createSponsorMarketStateCache();
        await assertPmStakeCall({
          chainId,
          safeAddress,
          call,
          nowSec: block.timestamp,
          cache,
        });
        buildArgs = { kind: 'pm_stake', call };
        break;
      }
      case 'pm_stake_batched': {
        // Codex r1 MAJ-1: Magic first-stake path. Same as pm_bet_batched
        // but tuple[1] is stake(marketId, optionIndex, amount).
        const [a, b] = parsed.data.calls;
        const calls: readonly [Call, Call] = [
          {
            to: a.to as Address,
            value: hexToBigInt(a.value as Hex),
            data: a.data as Hex,
          },
          {
            to: b.to as Address,
            value: hexToBigInt(b.value as Hex),
            data: b.data as Hex,
          },
        ];
        // Codex r2 MAJ-1 pre-flight.
        assertPmStakeBatchedCallsShape({ chainId, safeAddress, calls });
        const block = await getAaPublicClient(chainId).getBlock({
          blockTag: 'latest',
        });
        const cache = createSponsorMarketStateCache();
        await assertPmStakeBatchedCalls({
          chainId,
          safeAddress,
          calls,
          nowSec: block.timestamp,
          cache,
        });
        buildArgs = { kind: 'pm_stake_batched', calls };
        break;
      }
      case 'pm_claim': {
        // No chain reads — contract enforces all gates.
        const c = parsed.data.call;
        const call: Call = {
          to: c.to as Address,
          value: hexToBigInt(c.value as Hex),
          data: c.data as Hex,
        };
        assertPmClaimCall({ chainId, safeAddress, call });
        buildArgs = { kind: 'pm_claim', call };
        break;
      }
      case 'pm_resolve': {
        const c = parsed.data.call;
        const call: Call = {
          to: c.to as Address,
          value: hexToBigInt(c.value as Hex),
          data: c.data as Hex,
        };
        // Codex r2 MAJ-1 pre-flight.
        assertPmResolveCallShape({ chainId, safeAddress, call });
        const block = await getAaPublicClient(chainId).getBlock({
          blockTag: 'latest',
        });
        const cache = createSponsorMarketStateCache();
        await assertPmResolveCall({
          chainId,
          safeAddress,
          call,
          nowSec: block.timestamp,
          cache,
        });
        buildArgs = { kind: 'pm_resolve', call };
        break;
      }
      case 'pm_confirm': {
        const c = parsed.data.call;
        const call: Call = {
          to: c.to as Address,
          value: hexToBigInt(c.value as Hex),
          data: c.data as Hex,
        };
        // Codex r2 MAJ-1 pre-flight.
        assertPmConfirmCallShape({ chainId, safeAddress, call });
        const block = await getAaPublicClient(chainId).getBlock({
          blockTag: 'latest',
        });
        const cache = createSponsorMarketStateCache();
        await assertPmConfirmCall({
          chainId,
          safeAddress,
          call,
          nowSec: block.timestamp,
          cache,
        });
        buildArgs = { kind: 'pm_confirm', call };
        break;
      }
      case 'pm_distribute': {
        const c = parsed.data.call;
        const call: Call = {
          to: c.to as Address,
          value: hexToBigInt(c.value as Hex),
          data: c.data as Hex,
        };
        // Codex r2 MAJ-1 pre-flight.
        assertPmDistributeCallShape({ chainId, safeAddress, call });
        const block = await getAaPublicClient(chainId).getBlock({
          blockTag: 'latest',
        });
        const cache = createSponsorMarketStateCache();
        await assertPmDistributeCall({
          chainId,
          safeAddress,
          call,
          nowSec: block.timestamp,
          cache,
        });
        buildArgs = { kind: 'pm_distribute', call };
        break;
      }
      case 'pm_cancel': {
        const c = parsed.data.call;
        const call: Call = {
          to: c.to as Address,
          value: hexToBigInt(c.value as Hex),
          data: c.data as Hex,
        };
        // Codex r2 MAJ-1 pre-flight.
        assertPmCancelCallShape({ chainId, safeAddress, call });
        const block = await getAaPublicClient(chainId).getBlock({
          blockTag: 'latest',
        });
        const cache = createSponsorMarketStateCache();
        await assertPmCancelCall({
          chainId,
          safeAddress,
          call,
          nowSec: block.timestamp,
          cache,
        });
        buildArgs = { kind: 'pm_cancel', call };
        break;
      }
      case 'pm_finalize': {
        // No chain reads — contract handles existence + idempotency.
        const c = parsed.data.call;
        const call: Call = {
          to: c.to as Address,
          value: hexToBigInt(c.value as Hex),
          data: c.data as Hex,
        };
        assertPmFinalizeCall({ chainId, safeAddress, call });
        buildArgs = { kind: 'pm_finalize', call };
        break;
      }
      case 'pm_finalize_metadata': {
        // No chain reads — contract handles existence + idempotency.
        const c = parsed.data.call;
        const call: Call = {
          to: c.to as Address,
          value: hexToBigInt(c.value as Hex),
          data: c.data as Hex,
        };
        assertPmFinalizeMetadataCall({ chainId, safeAddress, call });
        buildArgs = { kind: 'pm_finalize_metadata', call };
        break;
      }
      case 'pm_edit_metadata': {
        const c = parsed.data.call;
        const call: Call = {
          to: c.to as Address,
          value: hexToBigInt(c.value as Hex),
          data: c.data as Hex,
        };
        // Codex r2 MAJ-1 pre-flight: outer shape + decode + full
        // createMarket body validation on new params. NO treasury or
        // block read here — those land after this gate passes. A
        // malformed pm_edit_metadata caller can't force RPC.
        assertPmEditMetadataCallShapeNoTreasury({
          chainId,
          safeAddress,
          call,
        });
        const block = await getAaPublicClient(chainId).getBlock({
          blockTag: 'latest',
        });
        const cache = createSponsorMarketStateCache();
        await assertPmEditMetadataCall({
          chainId,
          safeAddress,
          call,
          nowSec: block.timestamp,
          cache,
        });
        buildArgs = { kind: 'pm_edit_metadata', call };
        break;
      }
      // Rounds (MakoRoundsV1). Refused with round_unavailable while Rounds is not live.
      case 'round_enter':
      case 'round_claim':
      case 'round_refund':
      case 'round_schedule': {
        const c = parsed.data.call;
        const call: Call = {
          to: c.to as Address,
          value: hexToBigInt(c.value as Hex),
          data: c.data as Hex,
        };
        const kind = parsed.data.kind;
        if (kind === 'round_enter') assertRoundEnterCall({ chainId, call });
        else if (kind === 'round_claim') assertRoundClaimCall({ chainId, call });
        else if (kind === 'round_refund') assertRoundRefundCall({ chainId, call });
        else assertRoundScheduleShape({ chainId, call });
        // Shape first (no chain read; refuses while Rounds is not live), then the chain must still show the reviewed
        // Rounds code at the pinned address (Codex S2 r1).
        await assertRoundsRelease();
        if (kind === 'round_schedule') {
          // The lead window by the latest block's time (the clock the contract uses), then only a creator is
          // sponsored: schedule() reverts for anyone else.
          const client = getAaPublicClient(chainId);
          const block = await client.getBlock({ blockTag: 'latest' });
          assertRoundScheduleCall({ chainId, call, nowSec: Number(block.timestamp) });
          await assertRoundScheduler(safeAddress, (who) =>
            // The pinned ROUNDS address (non-null here: the validator above refuses when Rounds is not live).
            client.readContract({ address: ROUNDS_ADDRESS as Address, abi: roundsAbi, functionName: 'isCreator', args: [who] }),
          );
        }
        buildArgs = { kind, call };
        break;
      }
      case 'round_enter_batched': {
        const [a, b] = parsed.data.calls;
        const calls: readonly [Call, Call] = [
          { to: a.to as Address, value: hexToBigInt(a.value as Hex), data: a.data as Hex },
          { to: b.to as Address, value: hexToBigInt(b.value as Hex), data: b.data as Hex },
        ];
        assertRoundEnterBatchedCalls({ chainId, calls });
        await assertRoundsRelease();
        buildArgs = { kind: 'round_enter_batched', calls };
        break;
      }
      // Mako order-book exchange (plan section 6.4). Refused with mx_unavailable while the release record is empty.
      case 'mx_withdraw':
      case 'mx_cancel':
      case 'mx_cancel_all':
      case 'mx_mint':
      case 'mx_merge':
      case 'mx_redeem':
      case 'mx_set_order_signer': {
        const c = parsed.data.call;
        const call: Call = {
          to: c.to as Address,
          value: hexToBigInt(c.value as Hex),
          data: c.data as Hex,
        };
        const kind = parsed.data.kind;
        const ctx = { chainId, safeAddress, embeddedEoa: session.magicEoa as Address, call };
        if (kind === 'mx_withdraw') assertMxWithdrawCall(ctx);
        else if (kind === 'mx_cancel') assertMxCancelCall(ctx);
        else if (kind === 'mx_cancel_all') assertMxCancelAllCall(ctx);
        else if (kind === 'mx_mint') assertMxMintCall(ctx);
        else if (kind === 'mx_merge') assertMxMergeCall(ctx);
        else if (kind === 'mx_redeem') assertMxRedeemCall(ctx);
        else assertMxSetOrderSignerCall(ctx);
        buildArgs = { kind, call };
        break;
      }
      case 'mx_deposit_batched': {
        const [a, b] = parsed.data.calls;
        const calls: readonly [Call, Call] = [
          { to: a.to as Address, value: hexToBigInt(a.value as Hex), data: a.data as Hex },
          { to: b.to as Address, value: hexToBigInt(b.value as Hex), data: b.data as Hex },
        ];
        assertMxDepositBatchedCalls({ chainId, safeAddress, calls });
        buildArgs = { kind: 'mx_deposit_batched', calls };
        break;
      }
    }
  } catch (e) {
    if (e instanceof NotAllowedError) {
      // Round-8 MINOR 2: log `detail` for operators (when present) so
      // a NOT_ALLOWED rejection is debuggable beyond the stable reason
      // string. Response body intentionally omits detail — UI branches
      // on `reason` only and shouldn't see implementation specifics.
      console.warn('[aa.sponsor.not_allowed]', {
        reason: e.reason,
        detail: e.detail,
        userId: session.userId,
        chainId,
        kind: parsed.data.kind,
      });
      // Rounds not live is not the caller's fault (503); a failed creator read is an upstream failure (502).
      const status = e.reason === 'round_unavailable' || e.reason === 'mx_unavailable' ? 503 : e.reason === 'round_state_rpc_failure' ? 502 : 403;
      return Response.json(
        { error: 'NOT_ALLOWED', reason: e.reason },
        { status },
      );
    }
    // codex r1 4f-fe MINOR 1: validators may now do chain reads
    // (`blocked(safe)`, `creatorCreatesToday(safe)`) and either can
    // reject with a non-NotAllowedError if the RPC errors or the view
    // reverts (e.g. interim state between FE deploy and contract
    // redeploy). Map to a clean 502 with a sanitized summary instead
    // of letting Next surface a generic 500. No funds at risk —
    // incrementOrReject hasn't run yet — but the user deserves a
    // clear error and operators a debuggable log line.
    const summary = summarizeAaErrorWithCause(e);
    console.error('[aa.sponsor.validate_failed]', {
      userId: session.userId,
      chainId,
      kind: parsed.data.kind,
      ...summary,
    });
    return Response.json(
      { error: 'VALIDATE_FAILED' },
      { status: 502 },
    );
  }

  // Step 6: PRECHECK in-flight.
  //
  // The caller's own unsigned `pending` op is handed back only when it IS this request (a retry after a dropped
  // response): same Safe wrapper callData (serializeExistingInFlight compares, on every path). A different request
  // supersedes it, but only once its own replacement is built: the old op is retired right before step 9's insert,
  // so a request that then fails the daily cap or the build leaves the old op alone. Retiring is atomic on
  // `pending`; the old op was never signed, so nothing of it can reach the chain, and the send route refuses an
  // expired row (adversary passes on the pool page, 2026-09-30).
  let expectedCallData: Hex;
  try {
    expectedCallData = wrapperCallDataFor(buildArgs);
  } catch {
    // An address the allowlist accepts case-insensitively but viem cannot encode.
    return Response.json({ error: 'bad_body' }, { status: 400 });
  }
  let supersede: AaPendingUserOp | null = null;
  const preExisting = await loadInFlightForSafe({ chainId, safeAddress });
  if (preExisting) {
    if (
      preExisting.userId === session.userId &&
      preExisting.status === 'pending' &&
      (preExisting.userOp.callData.toLowerCase() !== expectedCallData.toLowerCase() ||
        // A finite-window (creator-fee) op with under CREATOR_FEE_MIN_SIGNING_S left to sign is replaced rather than
        // handed back, like a fresh build past its deadline would be (adversary on 5233406).
        (preExisting.validUntil < VALIDITY_WINDOW_MAX_UINT48 &&
          Date.now() > creatorFeeSignableUntilMs(preExisting.validUntil)))
    ) {
      supersede = preExisting;
    } else {
      const result = serializeExistingInFlight({
        existing: preExisting,
        sessionUserId: session.userId,
        chainId,
        expectedCallData,
      });
      return Response.json(result.body, { status: result.status });
    }
  }

  // Step 6b: a creator-fee claim is not sponsored when it may already have been made (Codex CREATOR_EARNINGS R2): the
  // contract pays it once, so a repeat could only revert and use up one of the user's daily ops. Two checks, before
  // the daily count is touched: the server's own record of this Safe's ops (creatorFeeOpMayHaveLanded), and the chain,
  // read here, which also covers a claim made from a wallet or another device. A failed chain read refuses (fail closed).
  let creatorFeeValidUntil: bigint | undefined;
  if (buildArgs.kind === 'claim_creator_fee') {
    if (await creatorFeeOpMayHaveLanded({ chainId, safeAddress, callData: expectedCallData })) {
      return Response.json({ error: 'NOT_ALLOWED', reason: 'creator_fee_already_sent' }, { status: 403 });
    }
    let claimedOnChain: boolean;
    try {
      const { args: [marketId] } = decodeFunctionData({ abi: makoAbi, data: buildArgs.call.data });
      const aaClient = getAaPublicClient(chainId);
      const [m, block] = await Promise.all([
        aaClient.readContract({ address: MAKO_ADDRESS, abi: makoAbi, functionName: 'getMarket', args: [marketId as bigint] }) as Promise<{ creatorFeeClaimed?: unknown }>,
        aaClient.getBlock({ blockTag: 'latest' }),
      ]);
      if (typeof m?.creatorFeeClaimed !== 'boolean') throw new Error('getMarket shape');
      claimedOnChain = m.creatorFeeClaimed;
      // The op this request builds can execute only until CREATOR_FEE_OP_TTL_S after the chain's current time
      // (Codex CREATOR_EARNINGS R3): a claim the server lost track of is dead on chain well before the repeat window
      // (SUBMITTED_SETTLE_S) reopens, so a released retry can never run behind it at the next nonce.
      creatorFeeValidUntil = block.timestamp + BigInt(CREATOR_FEE_OP_TTL_S);
    } catch (e) {
      console.error('[aa.sponsor.creator_fee_read_failed]', summarizeAaErrorWithCause(e));
      return Response.json({ error: 'VALIDATE_FAILED' }, { status: 502 });
    }
    if (claimedOnChain) return Response.json({ error: 'NOT_ALLOWED', reason: 'creator_fee_already_sent' }, { status: 403 });
    // A chain head so far behind that the op would leave under CREATOR_FEE_MIN_SIGNING_S to sign is a stale read:
    // refuse before the daily count and the sponsorship are spent on an op that cannot land.
    // A head stamped well in the future is a faulty read too (and would put the signing deadline beyond any timer).
    if (Number(creatorFeeValidUntil!) * 1000 - Date.now() > (CREATOR_FEE_OP_TTL_S + CREATOR_FEE_MAX_HEAD_AHEAD_S) * 1000) {
      console.error('[aa.sponsor.creator_fee_chain_head_ahead]', { validUntil: creatorFeeValidUntil!.toString() });
      return Response.json({ error: 'VALIDATE_FAILED', reason: 'chain_head_invalid' }, { status: 502 });
    }
    if (Date.now() > creatorFeeSignableUntilMs(creatorFeeValidUntil!)) {
      console.error('[aa.sponsor.creator_fee_chain_head_stale]', { validUntil: creatorFeeValidUntil!.toString() });
      return Response.json({ error: 'VALIDATE_FAILED', reason: 'chain_head_stale' }, { status: 502 });
    }
  }

  // Step 7: atomic rate-limit increment. Cancel all and withdraw count against the separate exit allowance (4 a day,
  // never against the 20); every other kind, the other mx kinds included, counts against the general 20 (plan 6.4).
  const bucket: SponsorBucket = buildArgs.kind === 'mx_cancel_all' || buildArgs.kind === 'mx_withdraw' ? 'exit' : 'general';
  let limit: Awaited<ReturnType<typeof incrementOrReject>>;
  try {
    limit = await incrementOrReject({
      userId: session.userId,
      chainId,
      bucket,
    });
  } catch (e) {
    // Code shipped before migration 0021: an exit operation is not available yet (counted nowhere, built never).
    if (e instanceof SponsorExitNotReady) {
      console.error('[aa.sponsor.exit_not_ready]', { userId: session.userId, chainId, kind: buildArgs.kind });
      return Response.json({ error: 'NOT_ALLOWED', reason: 'mx_unavailable' }, { status: 503 });
    }
    throw e;
  }
  if (limit.kind === 'cap_exceeded') {
    return Response.json(
      { error: 'CAP_EXCEEDED', count: limit.count },
      { status: 429 },
    );
  }

  // Step 8: buildSponsoredUserOp. Branch on the discriminated buildArgs
  // so TypeScript's discriminated-union arg type narrows correctly.
  // A creator-fee op must still leave CREATOR_FEE_MIN_SIGNING_S to sign when it is handed back, not only when the
  // build starts: the builder's RPCs (gas price, nonce, Safe lookup, Pimlico) have no timeout of their own (Codex
  // CREATOR_EARNINGS R5). The builder refuses to request a sponsorship past this deadline, and the route stops
  // waiting at it; either way the daily count is refunded and nothing is stored.
  const signableUntilMs = creatorFeeValidUntil !== undefined ? creatorFeeSignableUntilMs(creatorFeeValidUntil) : undefined;
  let built: Awaited<ReturnType<typeof buildSponsoredUserOp>>;
  try {
    if ('calls' in buildArgs) {
      built = await buildSponsoredUserOp({
        chainId,
        safeAddress,
        magicEoa: session.magicEoa as Address,
        calls: buildArgs.calls,
      });
    } else {
      const building = buildSponsoredUserOp({
        chainId,
        safeAddress,
        magicEoa: session.magicEoa as Address,
        call: buildArgs.call,
        ...(creatorFeeValidUntil !== undefined ? { validUntil: creatorFeeValidUntil, signableUntilMs } : {}),
      });
      built = signableUntilMs === undefined ? await building : await withinSigningDeadline(building, signableUntilMs);
    }
    if (signableUntilMs !== undefined && Date.now() > signableUntilMs) {
      throw new SigningWindowExhaustedError('built');
    }
  } catch (e) {
    if (e instanceof SigningWindowExhaustedError) {
      await decrementForRefund({ userId: session.userId, chainId, bucket, day: limit.day });
      console.error('[aa.sponsor.creator_fee_signing_window_exhausted]', { stage: e.message });
      return Response.json({ error: 'VALIDATE_FAILED', reason: 'signing_window_exhausted' }, { status: 502 });
    }
    // Refund policy: PathXMismatch (pre-RPC code-side bug) refunds. All
    // Pimlico-side failures preserve the count (the user's attempt counted
    // against the local cap; Pimlico enforces dollar caps independently).
    if (isPathXMismatch(e)) {
      await decrementForRefund({ userId: session.userId, chainId, bucket, day: limit.day });
    }
    const summary = summarizeAaErrorWithCause(e);
    console.error('[aa.sponsor.build_failed]', summary);
    const mapped = mapBuildErrorToResponse(e);
    return Response.json(mapped.body, { status: mapped.status });
  }

  // Step 8b: the replacement exists, so retire the op it supersedes. If another request started sending that op
  // meanwhile, the retire misses, step 9's insert conflicts, and the caller gets IN_FLIGHT like any race loser.
  if (supersede) {
    await transitionPendingToExpired({ rowId: supersede.id, sessionUserId: session.userId });
  }

  // Step 9: INSERT pending row; partial unique index is the final
  // concurrency primitive.
  const expiresAt = new Date(Date.now() + PENDING_TTL_MS);
  const inserted = await insertPending({
    userId: session.userId,
    chainId,
    safeAddress,
    magicEoa: session.magicEoa as Address,
    userOp: built.userOp,
    nonceHex: toHex(storedToPacked(built.userOp).nonce),
    safeOpHash: built.safeOpHash,
    expiresAt,
    validAfter: built.validAfter,
    validUntil: built.validUntil,
  });

  if (inserted.kind === 'conflict') {
    // Lost the partial-index race. Refund this caller's increment; the
    // Pimlico spend on `built` is unrecoverable but logged.
    await decrementForRefund({ userId: session.userId, chainId, bucket, day: limit.day });
    console.warn('[aa.sponsor.race_lost]', {
      userId: session.userId,
      chainId,
      safeAddress,
      pimlicoSpendUnrecoverable: true,
    });

    const winner = await loadInFlightForSafe({ chainId, safeAddress });
    if (!winner) {
      // Edge case: the winner row got terminal between INSERT-conflict
      // and reload. Treat as transient — caller can retry.
      return Response.json(
        { error: 'IN_FLIGHT', message: 'in-flight row vanished mid-resolve' },
        { status: 409 },
      );
    }
    const result = serializeExistingInFlight({
      existing: winner,
      sessionUserId: session.userId,
      chainId,
      expectedCallData,
    });
    return Response.json(result.body, { status: result.status });
  }

  // Step 9b: the writes above have no deadline of their own (a cold database can take seconds). A creator-fee op that
  // no longer leaves CREATOR_FEE_MIN_SIGNING_S to sign is retired and refunded instead of handed back (adversary on
  // 5233406). If another tab already began sending it (it could have recovered it), the retire misses and that send
  // owns the op: no refund, and this request answers IN_FLIGHT.
  if (signableUntilMs !== undefined && Date.now() > signableUntilMs) {
    const retired = await transitionPendingToExpired({ rowId: inserted.id, sessionUserId: session.userId });
    console.error('[aa.sponsor.creator_fee_signing_window_exhausted]', { stage: 'stored', retired });
    if (retired === 'already_claimed') {
      return Response.json({ error: 'IN_FLIGHT', message: 'the claim is already being sent' }, { status: 409 });
    }
    await decrementForRefund({ userId: session.userId, chainId, bucket, day: limit.day });
    return Response.json({ error: 'VALIDATE_FAILED', reason: 'signing_window_exhausted' }, { status: 502 });
  }

  // Step 10: success — return the freshly-built signing payload.
  return Response.json({
    pendingUserOpId: inserted.id,
    userOp: built.userOp,
    safeOpHash: built.safeOpHash,
    userOpHash: built.userOpHash,
    validAfter: toHex(built.validAfter),
    validUntil: toHex(built.validUntil),
    expiresAt: inserted.expiresAt.toISOString(),
  });
}
