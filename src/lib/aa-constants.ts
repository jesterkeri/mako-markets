// ----------------------------------------------------------------------------
// src/lib/aa-constants.ts
//
// Server-neutral AA timing + invariant constants. Deliberately separate from
// `aa-config.ts`, which is `import 'server-only'` because it composes the
// Pimlico API key into the bundler URL.
//
// This module MUST stay server-neutral:
//   - No `import 'server-only'`.
//   - No imports of `aa-config.ts` or anything else that imports
//     `server-only` (transitively pulls `server-only` into vitest, scripts,
//     and any cron context that doesn't run inside Next's server bundler).
//   - **Env access**: only `NEXT_PUBLIC_*` vars are permitted. Those are
//     statically inlined at build time and intentionally available on
//     both client and server, so reading them here doesn't violate the
//     server-neutral invariant. Secrets MUST live in `aa-config.ts`.
//     Reading `process.env.SOMETHING_PRIVATE` here would leak the
//     secret into the client bundle.
//
// Consumers: vitest, tsx scripts, server routes, future Vercel/CF cron
// handlers, client React components. Importing this file from a Node
// script must just work; importing from a "use client" component must
// not pull a server-only dependency.
//
// Anything that touches a secret stays in `aa-config.ts`. Server code may
// re-export from here; the inverse is forbidden.
// ----------------------------------------------------------------------------

/// Time after a row enters the `sending` state during which retries +
/// cron sweeps treat it as "fresh" (the original request might still be
/// mid-bundler-call) and skip the resolver. Past this threshold the row
/// is "stale" and resolveSubmittedOp is allowed to settle it via on-chain
/// receipt + nonce. 5 min is 3x the receipt poll timeout; crashes that
/// take longer to detect are operationally rare.
export const SENDING_RECOVERY_THRESHOLD_MS = 5 * 60_000;

/// How long `sendSignedUserOp` waits for `eth_getUserOperationReceipt` to
/// return a non-null result before giving up and returning
/// `submitted_unknown`. The bundler typically lands the bundle in <5s on
/// Monad testnet; 90s leaves slack for chain congestion without making
/// /api/aa/send hold the connection open longer than Vercel's 300s
/// function timeout (with margin to spare for the rest of the route).
export const RECEIPT_POLL_TIMEOUT_MS = 90_000;

/// Interval between receipt polls during the synchronous send-side wait.
/// Pimlico typically lands a Monad testnet bundle in <5s; polling every
/// 1s catches the receipt closer to landing without spamming the bundler
/// RPC (Pimlico has no per-call cost). Bumped from 3s on 2026-05-03
/// after Joshua observed Magic-flow UX feeling ~3x slower than wagmi —
/// this single-line drop is the documented "quick win" deferred from
/// the 1D wrapper hotfix follow-ups; the structural fix (async
/// /api/aa/send + /api/aa/status polling) is queued as Phase 1I.
///
/// Note: scripts/probe-pimlico.mts uses its own constant; this is the
/// production path only.
export const RECEIPT_POLL_INTERVAL_MS = 1_000;

/// Slow cron only resolves `submitted` rows older than this; they have
/// either landed on chain or been dropped by the bundler. 30 min is far
/// past the receipt poll timeout, so any well-behaved op has already
/// transitioned out of `submitted`. Leftovers are abandoned client tabs
/// or genuine bundler drops — both safe to resolve via on-chain truth.
export const SUBMITTED_RESOLVER_MAX_AGE_MS = 30 * 60_000;

/// SafeOp validity window upper bound: max uint48 (2^48 - 1). The probe
/// + sub-phase B builders use `validAfter=0, validUntil=VALIDITY_WINDOW_MAX_UINT48`
/// for "always valid" until the row's separate DB-side expires_at gates it.
/// uint48 fits below Number.MAX_SAFE_INTEGER, but keep this as bigint so
/// callers don't accidentally cast it through a lossy intermediate.
export const VALIDITY_WINDOW_MAX_UINT48 = 0xFFFFFFFFFFFFn;

/// DB-side TTL on a `pending` row: after this window the cron resolver flips
/// the row to `expired` and frees the partial unique index slot. 5 min covers
/// a leisurely user signing flow (Magic OTP + click-through) without leaving
/// abandoned rows occupying the in-flight slot indefinitely.
export const PENDING_TTL_MS = 5 * 60_000;

/// Daily sponsored-op cap per (user, chain). Count-based — Pimlico's policy
/// server enforces dollar caps independently. This second layer is coarse
/// and exists so a single user can't burn the global monthly budget through
/// repeated retries on the same day. Tunable. Bumped from 5 → 10 alongside
/// the wallet-createmarket-parity fix to accommodate users who routinely
/// hit cap during a single create + bet + claim session, then 10 → 20
/// (Joshua, 2026-10-15). Every user-facing count reads this constant.
export const SPONSOR_CAP_PER_USER_PER_DAY = 20;

/// Exit allowance (OFFCHAIN_MATCHING_PLAN §6.4, owner-approved 2026-10-24): `mx_cancel_all` and `mx_withdraw` count
/// against this separate 4 a day per account, never against the 20 above, and nothing else counts against the 4.
export const SPONSOR_EXIT_CAP_PER_USER_PER_DAY = 4;

/// Phase 1E send-USDC per-op cap, in USDC base units (6 decimals).
/// 100 USDC for testnet. Defends Pimlico's per-op sponsorship budget
/// against runaway-amount user error and limits blast radius if a
/// session is compromised. Tunable via this constant; mainnet rollout
/// should revisit alongside the contract restrictions on the Pimlico
/// dashboard.
export const SEND_USDC_MAX_PER_OP_BASE_UNITS = 100n * 1_000_000n;

/// Phase 1H create-market constants. Mirror of MakoMarketsV4 contract
/// guards plus a server-side landing buffer that intentionally sits
/// BELOW the UI's TX_LANDING_BUFFER_SEC (60s in market-timing.ts) so
/// the 5-minute crypto preset is robust against the typical ~10s
/// network/RPC delta between UI submit time and the sponsor route's
/// chain-time read. Equal buffers were proven flaky during plan
/// review.
///
/// Asymmetry: UI commits closeTime = clientNow + duration + 60.
/// Server requires closeTime - serverNow >= duration + 30. The 30s
/// gap absorbs delta; under pathological network failure the route
/// returns bad_create_timestamps rather than burning the user's
/// daily cap on a guaranteed simulation revert.
export const MAKO_V4_MIN_DURATION_SEC = 300n;
export const MAKO_V4_MAX_DURATION_SEC = 7n * 24n * 60n * 60n;
export const CREATE_MARKET_QUESTION_MAX_BYTES = 200;
export const CREATE_MARKET_MIN_SERVER_BUFFER_SEC = 30n;

/// v4 redeploy (slice 4b) — minimum USDC the creator must seed at market
/// creation as their first bet. Mirrors `MakoMarketsV4.MIN_CREATOR_SEED`
/// (1_000_000 base units = 1.00 USDC). NOT a fee — the seed lands in the
/// pool as the creator's first bet, claimable at resolution like any
/// other bet. Skipped entirely for MAKO-type markets (admin-curated,
/// `creatorSeed` must be exactly 0n; contract reverts otherwise).
export const MIN_CREATOR_SEED_USDC_BASE = 1_000_000n;

/// v4 redeploy (slice 4b) — admin Safe address that owns the MakoMarketsV4
/// contract post-rotation. Pinned at module load so the AA sponsor-time
/// validator can gate MAKO-type create operations to the admin Safe
/// without trusting body-supplied claims (see plan r7 M-2 / r4 M-1).
///
/// The deploy script (DeployV4.s.sol) rotates `owner` and `resolver` to
/// this address atomically with the broadcast. If env is unset, the
/// constant defaults to the zero address — AA validators MUST reject
/// MAKO creates when this matches, never silently succeed.
///
/// Env var `NEXT_PUBLIC_MAKO_ADMIN_SAFE_ADDRESS` is read here so it's
/// available both server-side and (intentionally) client-side: the
/// client-side `/create` page needs the same value to disable the MAKO
/// tab for non-admin sessions before they ever submit. The admin Safe
/// is a public on-chain address; exposing it client-side is not a leak.
export const MAKO_ADMIN_SAFE_ADDRESS = (
  process.env.NEXT_PUBLIC_MAKO_ADMIN_SAFE_ADDRESS ??
  '0x0000000000000000000000000000000000000000'
).toLowerCase() as `0x${string}`;

/// Phase 2C-1 — MakoPrivateMarketsV1 createMarket bounds. Pulled
/// directly from the contract's public constants at
/// MakoPrivateMarketsV1.sol lines 84-94. No duration constraints —
/// the contract enforces only `stakingOpensAt >= block.timestamp`
/// and `closeAt > stakingOpensAt`. The PM validator must NOT add
/// duration rules that the contract doesn't enforce (Codex r1 CRIT-1).
export const PM_MIN_STAKE_USDC_BASE_UNITS = 10_000n; // 0.01 USDC
export const PM_MAX_OPTIONS = 50;
export const PM_MAX_WINNERS = 10;
export const PM_MAX_ALLOWLIST = 100;
export const PM_MAX_TITLE_BYTES = 100;
export const PM_MAX_DESCRIPTION_BYTES = 2_000;
export const PM_MAX_OPTION_LABEL_BYTES = 80;
export const PM_MAX_STREAM_URL_BYTES = 256;
