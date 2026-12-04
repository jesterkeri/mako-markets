// One liveness-watch run (TASKS T2.0d, INVARIANTS N21). Alert-only: it reads the rounds contract and the
// Data Streams API, and it tells Joshua. It holds no wallet key and sends nothing on-chain.
//
// It alerts, once per round per condition, on:
//   - "unsettled": a two-sided round still not settled 30 minutes after closeTime;
//   - "no-price":  a round that refunded NoPrice;
// each saying whether Chainlink published a report for both of the round's seconds. That tells the two
// causes apart: reports exist but nobody delivered them (the keeper and CRE are down), or Chainlink has no
// signed price for that exact second, and the round will refund NoPrice whatever anyone does.
//
// A one-sided round never settles by design (it refunds OneSided), so it is not a liveness failure.
//
// Two more alerts ride the same delivery (src/extras.ts): a bot wallet below 3 days of its measured burn, and a Rounds
// booking slot whose deadline passed with no round.
//
// Delivery: Telegram, and an alert counts as said only once Telegram confirms it; until then it is retried
// every run. Healthchecks is the independent path: it is pinged `/fail` while any round is in an alert
// condition or Telegram failed, and `ok` otherwise, so the alarm also arrives by email and a watch that
// stops running is caught by missing pings.

import { decodeFunctionResult, encodeFunctionData, type Hex } from 'viem';
import { readReport, reportHeaders, reportPath, type HmacHex } from '../../rounds-delivery/src/index';
import { REFUND_REASON, STATUS, WATCH_ABI } from './abi';
import { send, type HttpResult, type Net } from './net';
import { aggregate, BLOCK_ABI, decodeAggregate, MULTICALL3 } from './multicall';
import { rpcBatch, type RpcBatch } from './rpc';
import { balanceLine, BALANCE_REPEAT_MS, HEAD_STALE_S, iso, TOPUP_HOLD_MS, readExtras, slotLine, slotsToJudge, SLOT_PENDING_MAX, STARTS_KEEP_S, type ExtraRead, type WalletCfg } from './extras';
import type { AlertKind, Evidence, Meta, PendingNoPrice } from './state';
import { DO_CALLS } from './constants';

/// N21: a round unsettled this long after close is flagged.
export const UNSETTLED_ALERT_S = 30 * 60;
/// A head block more than HEAD_STALE_S from the Worker's clock (stuck in the past, or stamped in the future): the run is an RPC failure (no
/// ping, so Healthchecks' missing pings say it), never a quiet `ok` (adversary pass 14).
export { HEAD_STALE_S };
/// New round ids read per run by the history scan. Rounds are created far more slowly than 40 per 5 minutes.
export const MAX_SCAN = 40;
/// Active round ids read per run. The contract caps non-terminal rounds at MAX_ACTIVE_ROUNDS (10), so all are
/// read every run; if the set were ever larger, reads rotate and nothing is dropped.
export const MAX_ACTIVE_READ = 40;
/// Report checks per run (2 Data Streams requests each). Checks rotate: rounds with no check yet go first,
/// then the oldest check, so every due round is checked within a bounded number of runs, Telegram or not.
export const MAX_CHECKS_PER_RUN = 4;
/// A report check this old is repeated, so an "unknown" or "missing" is not kept forever.
export const EVIDENCE_TTL_MS = 30 * 60_000;
/// Healthchecks stores the first 100,000 bytes of a ping body (healthchecks.io/docs/attaching_logs). The
/// failure body is built to fit: a capped condition summary, then a page of whole alert lines.
export const HC_BODY_BYTES = 100_000;
const HC_SUMMARY_BYTES = 10_000;

export interface WatchConfig {
  roundsAddress: Hex;
  rpcUrl: string;
  datastreamsUrl: string;
  datastreamsKey: string;
  datastreamsSecret: string;
  /// The bot wallets whose balance is watched, each with its threshold.
  wallets: WalletCfg[];
  /// The two Rounds house creators, in house order (rounds-scheduler/src/plan.ts houseOf).
  houses: [Hex, Hex];
  /// Seconds between Rounds booking slots (the scheduler's INTERVAL_S).
  intervalS: number;
}

export interface WatchDeps {
  net: Net;
  state: {
    acquire(now: number): Promise<{ ok: true; token: number; meta: Meta } | { ok: false }>;
    commit(token: number, meta: Meta, now: number): Promise<{ ok: boolean }>;
    /// Moves the Healthchecks page cursor from `from` to `next`, only if it is still at `from`.
    advanceHcCursor(from: number, next: number, owedAt?: number | null): Promise<{ ok: boolean }>;
  };
  hmac: HmacHex;
  /// Sends one Telegram message; true only if Telegram confirmed it.
  telegram(text: string): Promise<boolean>;
  /// Pings Healthchecks; true only if Healthchecks accepted the ping (HTTP 2xx and an "OK" body).
  ping(kind: 'ok' | 'fail', body: string): Promise<boolean>;
}

export type WatchStatus = 'quiet' | 'alerting' | 'telegram-failed' | 'rpc-error' | 'lease-held' | 'lease-lost';

export interface WatchOutcome {
  status: WatchStatus;
  /// The round alert lines this run tried to deliver (secret-free).
  lines: string[];
  /// The wallet and slot alert lines this run tried to deliver, ahead of the round lines (secret-free).
  extraLines?: string[];
  /// Only from a failed round read (walletsOnFail): the low-wallet lines Telegram refused, which go to /fail. Never
  /// lines Telegram delivered (adversary pass 7: extraLines holds every line tried, delivered or not).
  refusedOnFail?: string[];
  /// The alert lines for this run's Healthchecks failure body: a page that rotates across runs.
  hcPage?: string[];
  /// The saved cursor (a round id) this page started from, and the round id the next page would start at. The
  /// cursor moves to `hcNext` only after Healthchecks accepts a ping that carried the page, so a rejected or
  /// lost ping, or one sent without the page, repeats it (Codex T2.0d r4; adversary on 5ac8a70).
  hcFrom?: number;
  hcNext?: number;
  /// Rounds currently in an alert condition, delivered or not.
  conditions: string[];
}

interface RoundView {
  id: number;
  status: number;
  refundReason: number;
  startTime: number;
  /// When it was booked; absent for a round rebuilt from a stored NoPrice record.
  openTime?: number;
  closeTime: number;
  twoSided: boolean;
}

type ReportState = 'exists' | 'missing' | string;
/// Telegram's limit is 4,096 characters; leave room.
const TELEGRAM_CHARS = 4000;

/// Whether Healthchecks accepted a ping: HTTP 2xx with the body "OK". "OK (not found)" (an unknown check), a
/// timeout, a 429 or a 5xx is not acceptance, so the page cursor stays and the page is sent again.
export function healthchecksAccepted(res: HttpResult): boolean {
  return res.ok && res.text.trim() === 'OK';
}

export async function runWatch(cfg: WatchConfig, deps: WatchDeps): Promise<WatchOutcome> {
  const now = deps.net.now();
  const acquired = await deps.state.acquire(now);
  if (!acquired.ok) return { status: 'lease-held', lines: [], conditions: [] };
  // Earlier versions of this state kept `cursor` or `open`; their ids are re-read as active candidates, and
  // the chain decides what they are.
  const m = acquired.meta as Partial<Meta> & { cursor?: number; open?: number[] };
  const meta: Meta = {
    historyCursor: m.historyCursor ?? m.cursor ?? 1,
    active: [...new Set([...(m.active ?? []), ...(m.open ?? [])])],
    activeCursor: m.activeCursor ?? 0,
    noPrice: { ...(m.noPrice ?? {}) },
    alerted: { ...(m.alerted ?? {}) },
    evidence: { ...(m.evidence ?? {}) },
    hcCursor: m.hcCursor ?? 0,
    walletAlerted: { ...(m.walletAlerted ?? {}) },
    slotAlerted: { ...(m.slotAlerted ?? {}) },
    slotSince: m.slotSince ?? null,
    slotJudgedTo: m.slotJudgedTo ?? null,
    failOwedAt: m.failOwedAt ?? null,
    starts: [...(m.starts ?? [])],
    slotPending: [...(m.slotPending ?? [])],
    slotLost: m.slotLost ?? 0,
    walletHighSince: { ...(m.walletHighSince ?? {}) },
    balanceSeenS: m.balanceSeenS ?? 0,
    lastStatus: m.lastStatus ?? null,
    lastRunAt: m.lastRunAt ?? null,
  };

  let outcome: WatchOutcome;
  try {
    outcome = await watchOnce(cfg, deps, meta, Math.floor(now / 1000));
  } catch (e) {
    // Diagnostic (2026-10-13, every run rpc-error in production only): the error's type and a sanitized,
    // truncated message. URLs, the Telegram token shape, long hex and anything key-like are removed first.
    console.error(JSON.stringify({ watch: 'run-threw', error: describeError(e) }));
    outcome = { status: 'rpc-error', lines: [], conditions: [] };
    // An answer that did not decode is still a failed round read: a low wallet is said all the same (adversary pass 2).
    try {
      outcome = await walletsOnFail(cfg, deps, meta, Math.floor(now / 1000), outcome);
    } catch (e2) {
      console.error(JSON.stringify({ watch: 'wallets-threw', error: describeError(e2) }));
    }
  }

  meta.lastStatus = outcome.status;
  meta.lastRunAt = deps.net.now();
  if (outcome.status === 'telegram-failed' || (outcome.refusedOnFail?.length ?? 0) > 0) meta.failOwedAt ??= deps.net.now();
  const owedAt = meta.failOwedAt;
  // Durable Object calls so far (the acquire): commit and advance retries stay within DO_CALLS.
  let doCalls = 1;
  // Tried once more if it throws and a Durable Object call is left (adversary pass 22: an accepted /fail whose clearing
  // threw left the owed failure saved, and the next healthy run pinged /fail saying none was accepted). Never throws out
  // of the run.
  const advance = async (from: number, next: number, owed: number | null) => {
    for (let tries = 0; tries < 2 && doCalls < DO_CALLS; tries++) {
      doCalls++;
      try {
        return void (await deps.state.advanceHcCursor(from, next, owed));
      } catch (e) {
        console.error(JSON.stringify({ watch: 'advance-threw', error: describeError(e) }));
      }
    }
  };
  let committed = false;
  // A commit that THREW is tried once more (adversary pass 16: one transient failure repeated every delivered line next
  // run); a refused one (the lease is gone) is not. If the first was saved and only its answer lost, the second is
  // refused and the run ends as lease-lost with its state saved.
  for (let tries = 0; tries < 2; tries++) {
    doCalls++;
    try {
      committed = (await deps.state.commit(acquired.token, meta, deps.net.now())).ok;
      break;
    } catch (e) {
      console.error(JSON.stringify({ watch: 'commit-threw', error: describeError(e) }));
    }
  }

  // An RPC failure sends no ping: a lasting one is caught by Healthchecks' missing pings, a brief one is not
  // worth an email.
  // The exceptions: low-wallet lines Telegram refused during a failed round read (owner 2026-11-28: a failed
  // Telegram send still reaches /fail), whether or not the state was saved; and a Telegram failure still owed to /fail
  // from an earlier run (adversary pass 14: an RPC outage must not hold it back).
  let rpcFailAccepted = false;
  const refused = outcome.refusedOnFail ?? [];
  if (outcome.status === 'rpc-error' && (refused.length > 0 || owedAt !== null)) {
    const body = ['mako-rounds-watch', ...(refused.length > 0 ? ['ROUND READ FAILED and TELEGRAM DELIVERY FAILED for:', ...refused] : ['A CHAIN READ FAILED this run (rounds, balances or house state)', `TELEGRAM DELIVERY FAILED at ${iso(Math.floor(owedAt! / 1000))}; this watch has no record that Healthchecks accepted a /fail for it.`])];
    rpcFailAccepted = await deps.ping('fail', body.join('\n'));
  }
  const owedLine = owedAt !== null && outcome.status !== 'telegram-failed' ? `\nTELEGRAM DELIVERY FAILED at ${iso(Math.floor(owedAt / 1000))}; this watch has no record that Healthchecks accepted a /fail for it.` : '';
  if (!committed) {
    // The state is not saved (or saved with its answer lost), so this run's deliveries may repeat next run and the page
    // cursor does not move. A Telegram failure still reaches /fail (adversary pass 10): the next run may fail the same
    // way, and nothing else would say it. So does a round in an alert condition (adversary pass 11), and an owed failure.
    let accepted = rpcFailAccepted;
    if (outcome.status === 'telegram-failed' || (outcome.status !== 'rpc-error' && (outcome.conditions.length > 0 || owedAt !== null)))
      accepted = await deps.ping('fail', failureBody(outcome) + owedLine);
    // An accepted /fail carried the owed failure: clear it, as the committed path does (adversary pass 18: a commit
    // saved with its answer lost kept it, and the next healthy run pinged /fail with a false body).
    if (accepted && owedAt !== null) await advance(meta.hcCursor, meta.hcCursor, owedAt);
    return { ...outcome, status: 'lease-lost' };
  }
  if (outcome.status === 'rpc-error') {
    if (rpcFailAccepted && owedAt !== null) await advance(meta.hcCursor, meta.hcCursor, owedAt);
    return outcome;
  }
  // A Telegram failure an earlier run's /fail did not get accepted is still owed (adversary pass 13): /fail until one is.
  if (outcome.status === 'telegram-failed' || outcome.conditions.length > 0 || owedAt !== null) {
    const accepted = await deps.ping('fail', failureBody(outcome) + owedLine);
    // The page cursor is a delivery cursor: it moves past a page only once Healthchecks has that page. The
    // move is a separate compare-and-set after the commit, so a second run that already moved it, or a
    // failure here, can only repeat a page, never skip one.
    // Only a ping that CARRIED the page can move past it: with Telegram working the body is the summary
    // alone, and moving then would skip lines no channel delivered (adversary on 5ac8a70).
    const carriedPage = outcome.status === 'telegram-failed' && (outcome.hcPage?.length ?? 0) > 0;
    const move = accepted && carriedPage && outcome.hcFrom !== undefined && outcome.hcNext !== undefined && outcome.hcNext !== outcome.hcFrom;
    // One call for both: the cursor move and clearing the owed failure this accepted /fail carried.
    if (move) await advance(outcome.hcFrom!, outcome.hcNext!, owedAt);
    else if (accepted && owedAt !== null) await advance(meta.hcCursor, meta.hcCursor, owedAt);
  } else {
    await deps.ping('ok', 'mako-rounds-watch quiet');
  }
  return outcome;
}

async function watchOnce(cfg: WatchConfig, deps: WatchDeps, meta: Meta, nowS: number): Promise<WatchOutcome> {
  // ONE call reads the round count, the duration, and the block it ran at with that block's time, so the count is known
  // to be the state at that time; every round read below is pinned to the same block. A lagging node then shows an old
  // time, and slots are judged only up to it (adversary pass 11; Codex ROUNDS_WATCH R1: pin a consistent block).
  const headReads = [
    { target: cfg.roundsAddress, data: encodeFunctionData({ abi: WATCH_ABI, functionName: 'roundCount' }) },
    { target: cfg.roundsAddress, data: encodeFunctionData({ abi: WATCH_ABI, functionName: 'DURATION' }) },
    { target: MULTICALL3, data: encodeFunctionData({ abi: BLOCK_ABI, functionName: 'getBlockNumber' }) },
    { target: MULTICALL3, data: encodeFunctionData({ abi: BLOCK_ABI, functionName: 'getCurrentBlockTimestamp' }) },
  ];
  const head = await rpcBatch(deps.net, cfg.rpcUrl, [aggregate(headReads)]);
  if (!head.ok || !head.items[0].ok) return walletsOnFail(cfg, deps, meta, nowS, rpcFail('head', head));
  const hv = decodeAggregate(head.items[0].result, headReads.length);
  if (hv === null || hv.some((x) => !x.success)) return walletsOnFail(cfg, deps, meta, nowS, rpcFail('head-decode', head));
  const count = Number(decodeFunctionResult({ abi: WATCH_ABI, functionName: 'roundCount', data: hv[0].returnData }));
  const duration = Number(decodeFunctionResult({ abi: WATCH_ABI, functionName: 'DURATION', data: hv[1].returnData }));
  const block = '0x' + (decodeFunctionResult({ abi: BLOCK_ABI, functionName: 'getBlockNumber', data: hv[2].returnData }) as bigint).toString(16);
  const headS = Number(decodeFunctionResult({ abi: BLOCK_ABI, functionName: 'getCurrentBlockTimestamp', data: hv[3].returnData }) as bigint);
  // ahead as well as behind (adversary pass 16): a node stamping the future would judge rounds closed long ago
  if (Math.abs(nowS - headS) > HEAD_STALE_S) return walletsOnFail(cfg, deps, meta, nowS, rpcFail('head-stale', head));

  // Two sources, so an old round can never hide a newer one (Codex T2.0d r1): every active round, and the
  // next new ids from the history cursor, which always moves forward. NoPrice alerts waiting for Telegram
  // are not re-read at all: a refunded round never changes (Codex T2.0d r2).
  const activeAll = [...new Set(meta.active)].sort((a, b) => a - b);
  let activeRead = activeAll;
  if (activeAll.length > MAX_ACTIVE_READ) {
    const from = meta.activeCursor % activeAll.length;
    activeRead = [...activeAll.slice(from), ...activeAll.slice(0, from)].slice(0, MAX_ACTIVE_READ);
    meta.activeCursor = (from + MAX_ACTIVE_READ) % activeAll.length;
  }
  const fresh: number[] = [];
  for (let id = Math.max(1, meta.historyCursor); id <= count && fresh.length < MAX_SCAN; id++) fresh.push(id);
  const ids = [...new Set([...activeRead, ...fresh])];

  const rounds: RoundView[] = [];
  if (ids.length > 0) {
    // ONE Multicall3 item for every read: the public Monad RPC refuses JSON-RPC items beyond 15 a second, so
    // a plain batch of up to 80 reads would fail most of them on every run (measured 2026-09-29). Every id
    // here exists (fresh ids stop at roundCount), so any failed read fails the run: reported, never skipped.
    const res = await rpcBatch(deps.net, cfg.rpcUrl, [
      aggregate(
        ids.map((id) => ({ target: cfg.roundsAddress, data: encodeFunctionData({ abi: WATCH_ABI, functionName: 'roundOf', args: [BigInt(id)] }) })),
        block,
      ),
    ]);
    if (!res.ok || !res.items[0].ok) return walletsOnFail(cfg, deps, meta, nowS, rpcFail('rounds', res, ids));
    const results = decodeAggregate(res.items[0].result, ids.length);
    if (results === null) return walletsOnFail(cfg, deps, meta, nowS, rpcFail('rounds-decode', res, ids));
    for (let i = 0; i < ids.length; i++) {
      if (!results[i].success) return walletsOnFail(cfg, deps, meta, nowS, rpcFail(`round-${ids[i]}-failed`, res, ids));
      const r = decodeFunctionResult({ abi: WATCH_ABI, functionName: 'roundOf', args: [0n], data: results[i].returnData });
      const start = Number(r.startTime);
      // adversary pass 23: a refunded round is stored once and never re-read, so an impossible time from one bad node
      // answer would be kept for good and break every alert line built from it. Not a plausible unix time: fail the run.
      if (!(start + duration < 2 ** 32)) return walletsOnFail(cfg, deps, meta, nowS, rpcFail(`round-${ids[i]}-bad-time`, res, ids));
      rounds.push({
        id: ids[i],
        status: Number(r.status),
        refundReason: Number(r.refundReason),
        startTime: start,
        openTime: Number(r.openTime),
        closeTime: start + duration,
        twoSided: r.upPool > 0n && r.downPool > 0n,
      });
    }
  }

  // Classify what was read. Only ids actually read are moved: an active id not read this run stays active.
  const readIds = new Set(rounds.map((r) => r.id));
  const active = new Set(activeAll.filter((id) => !readIds.has(id)));
  for (const r of rounds) {
    if (r.status === STATUS.Active || r.status === STATUS.None) active.add(r.id);
    else if (r.status === STATUS.Refunded && r.refundReason === REFUND_REASON.NoPrice)
      meta.noPrice[String(r.id)] ??= { startTime: r.startTime, closeTime: r.closeTime };
  }
  meta.active = [...active].sort((a, b) => a - b);
  if (fresh.length) meta.historyCursor = fresh[fresh.length - 1] + 1;
  const nowMs = nowS * 1000;


  // What is in an alert condition now, and what has not been said yet.
  const conditions: string[] = [];
  const due: { round: RoundView; kind: AlertKind }[] = [];
  // Unsettled is judged by the EARLIER of the block's time and the Worker's clock: a lagging node's old block can show a
  // round still active that has since settled (adversary pass 12), and a node stamped ahead (within HEAD_STALE_S) would
  // say it early (adversary pass 17).
  const seenS = Math.min(headS, nowS);
  for (const r of rounds) {
    if (r.status === STATUS.Active && r.twoSided && seenS - r.closeTime >= UNSETTLED_ALERT_S) {
      conditions.push(`round ${r.id} unsettled ${Math.floor((seenS - r.closeTime) / 60)} min after close`);
      if (meta.alerted[String(r.id)]?.unsettled === undefined) due.push({ round: r, kind: 'unsettled' });
    }
  }
  for (const [k, p] of Object.entries(meta.noPrice).sort(([a], [b]) => Number(a) - Number(b))) {
    conditions.push(`round ${k} refunded NoPrice`);
    due.push({ round: noPriceView(Number(k), p), kind: 'no-price' });
  }

  // Wallet balances and the house state: ONE more request. A failed read is carried as null and never read as zero or
  // as "fine": it neither alerts nor clears (below), and the run is not reported ok.
  const extra = await readExtras(nowS, deps.net, cfg.rpcUrl, cfg.roundsAddress, cfg.wallets, cfg.houses);
  // when the house and cap were true, for the slot lines: the time of the block they were read at (adversary pass 20; a
  // lagging node's block is up to 15 minutes old), else the time of the read (pass 9)
  const extraAtS = Math.min(extra ? extra.atS : Infinity, Math.floor(deps.net.now() / 1000)); // never ahead of the Worker clock (pass 21)
  const wallets = walletDue(cfg, meta, extra, nowMs);
  let extrasUnread = wallets.unread;
  const extraDue: { line: string; said: (atMs: number) => void }[] = wallets.due;

  // Slots: remember the start of every round read (a finished round still covers its slot), then judge each slot whose
  // booking deadline has passed. Not while the history scan has unread rounds: a missing round is then unproven.
  meta.slotSince ??= nowS;
  // Kept back to the last judged slot too, so after a watch outage longer than 2 days a booked slot is not called missing.
  const keepFrom = Math.min(nowS - STARTS_KEEP_S, meta.slotJudgedTo ?? meta.slotSince);
  meta.starts = [...new Set([...meta.starts, ...rounds.map((r) => r.startTime)])].filter((s) => s >= keepFrom).sort((a, b) => a - b);
  if (meta.historyCursor > count) {
    const known = new Set(meta.starts);
    // A pending slot was already found with no round: it stays pending until Telegram confirms it, however old.
    const pending = new Set(meta.slotPending);
    const fresh = slotsToJudge(nowS, cfg.intervalS, meta.slotSince, meta.slotJudgedTo, headS);
    if (fresh.length > 0) meta.slotJudgedTo = fresh[fresh.length - 1];
    const candidates = [...new Set([...meta.slotPending, ...fresh])].sort((a, b) => a - b);
    let next: number[] = [];
    for (const s of candidates) {
      // a round read since starts at it: never said, even if an earlier run found it missing (adversary pass 9)
      if (known.has(s) || (!pending.has(s) && meta.slotAlerted[String(s)] !== undefined)) continue;
      next.push(s);
    }
    if (next.length > SLOT_PENDING_MAX) {
      meta.slotLost += next.length - SLOT_PENDING_MAX;
      next = next.slice(-SLOT_PENDING_MAX);
    }
    meta.slotPending = next;
    if (meta.slotLost > 0) {
      const lost = meta.slotLost;
      extraDue.push({
        line: `${lost} older missed Rounds slot${lost === 1 ? '' : 's'} could not be said: more than ${SLOT_PENDING_MAX} were waiting to be said, so the oldest were dropped.`,
        said: () => (meta.slotLost -= lost),
      });
    }
    for (const s of next) {
      extraDue.push({
        line: slotLine(s, cfg.intervalS, cfg.houses, extra, extraAtS, (id) => rounds.find((r) => r.id === id && r.startTime > 0)?.startTime),
        said: (atMs) => {
          meta.slotAlerted[String(s)] = atMs;
          meta.slotPending = meta.slotPending.filter((x) => x !== s);
        },
      });
    }
  }
  for (const k of Object.keys(meta.slotAlerted)) if (Number(k) < nowS - STARTS_KEEP_S) delete meta.slotAlerted[k];

  // Report checks, rotating across every due round: never checked first, then the oldest check. A due
  // round waits for its check before it is alerted, since N21's alert must carry the report state.
  const needCheck = due
    .filter(({ round }) => {
      const e = meta.evidence[String(round.id)];
      return e === undefined || nowMs - e.at >= EVIDENCE_TTL_MS;
    })
    .sort((a, b) => (meta.evidence[String(a.round.id)]?.at ?? -1) - (meta.evidence[String(b.round.id)]?.at ?? -1) || a.round.id - b.round.id);
  const checked = new Set<number>();
  for (const { round } of needCheck) {
    if (checked.has(round.id)) continue;
    if (checked.size >= MAX_CHECKS_PER_RUN) break;
    checked.add(round.id);
    // A check the run had no time or requests left to make is not evidence: the round stays due and unsaid, and a later
    // run asks (adversary pass 11: it was stored as "unknown (deadline)" and the alert said once without a check).
    const start = await reportState(cfg, deps, round.startTime);
    const close = start === null ? null : await reportState(cfg, deps, round.closeTime);
    if (start === null || close === null) break;
    meta.evidence[String(round.id)] = { start, close, at: deps.net.now() };
  }

  const ready = due.filter(({ round }) => meta.evidence[String(round.id)] !== undefined);
  const lines = ready.map(({ round, kind }) => alertLine(round, kind, meta.evidence[String(round.id)], seenS));
  const extraLines = extraDue.map((e) => e.line);

  // Telegram: as many whole lines as fit in one message, round lines first (adversary pass 22: a backlog of missed-slot
  // lines after an outage must not hold back a live round alert), then wallet and slot lines; only those count as
  // delivered on success.
  let status: WatchStatus = conditions.length ? 'alerting' : 'quiet';
  let text = 'Mako rounds watch';
  let included = 0;
  for (const l of [...lines, ...extraLines]) {
    if (text.length + 2 + l.length > TELEGRAM_CHARS) break;
    text += '\n\n' + l;
    included++;
  }
  if (included > 0) {
    const ok = await deps.telegram(text);
    if (ok) {
      // stamped when Telegram confirmed, not when the run began: the 6-hour repeat counts from delivery (Codex R1 F6)
      const at = deps.net.now();
      for (const e of extraDue.slice(0, Math.max(0, included - lines.length))) e.said(at);
      for (const { round, kind } of ready.slice(0, Math.min(included, lines.length))) {
        if (kind === 'no-price') delete meta.noPrice[String(round.id)];
        else meta.alerted[String(round.id)] = { ...(meta.alerted[String(round.id)] ?? {}), unsettled: nowMs };
      }
    } else {
      status = 'telegram-failed';
    }
  }

  // A balance or house read that failed is not "ok": with nothing else to say the run sends no ping at all, like any RPC
  // failure, so a lasting one shows as missing pings.
  if (extrasUnread && status === 'quiet') status = 'rpc-error';

  // The Healthchecks page: whole lines in round-id order, starting at the first round id at or after the saved
  // cursor, wrapping, as many as fit. The cursor is a ROUND ID, not a position, so rounds settling or new
  // alerts arriving between runs cannot shift it past a line (adversary on 5ac8a70). It is NOT moved here:
  // runWatch moves it only after Healthchecks accepts a ping that carried this page.
  const pageBudget = HC_BODY_BYTES - HC_SUMMARY_BYTES - 200 - extraLines.reduce((n, l) => n + bytes(l) + 1, 0);
  const hcPage: string[] = [];
  let hcFrom: number | undefined;
  let hcNext: number | undefined;
  if (lines.length > 0) {
    const byId = ready.map((r, i) => ({ id: r.round.id, line: lines[i] })).sort((a, b) => a.id - b.id);
    const startAt = byId.findIndex((x) => x.id >= meta.hcCursor);
    const from = startAt === -1 ? 0 : startAt;
    let used = 0;
    let lastId = -1;
    for (let i = 0; i < byId.length; i++) {
      const { id, line } = byId[(from + i) % byId.length];
      const size = bytes(line) + 1;
      if (used + size > pageBudget) break;
      hcPage.push(line);
      used += size;
      lastId = id;
    }
    hcFrom = meta.hcCursor;
    // The next page starts after the last round on this one; past the highest id it wraps to the lowest.
    hcNext = lastId === -1 ? meta.hcCursor : lastId + 1;
  }

  // Forget alert and evidence records only for rounds that are neither active nor waiting on a NoPrice alert.
  const keep = new Set([...meta.active.map(String), ...Object.keys(meta.noPrice)]);
  for (const k of Object.keys(meta.alerted)) if (!keep.has(k)) delete meta.alerted[k];
  for (const k of Object.keys(meta.evidence)) if (!keep.has(k)) delete meta.evidence[k];

  return { status, lines, extraLines, conditions, hcPage, hcFrom, hcNext };
}

const noPriceView = (id: number, p: PendingNoPrice): RoundView => ({
  id,
  status: STATUS.Refunded,
  refundReason: REFUND_REASON.NoPrice,
  startTime: p.startTime,
  closeTime: p.closeTime,
  twoSided: true,
});

const bytes = (s: string): number => new TextEncoder().encode(s).length;

/// The Healthchecks failure body, always within HC_BODY_BYTES: a capped summary of every condition, then,
/// if Telegram failed, this run's page of full alert lines and which part of the whole it is.
export function failureBody(o: WatchOutcome): string {
  const out = ['mako-rounds-watch'];
  let used = bytes(out[0]) + 1;
  let shown = 0;
  for (const c of o.conditions) {
    if (used + bytes(c) + 1 > HC_SUMMARY_BYTES - 100) break;
    out.push(c);
    used += bytes(c) + 1;
    shown++;
  }
  if (shown < o.conditions.length) out.push(`+${o.conditions.length - shown} more conditions`);
  if (o.status === 'telegram-failed') {
    const page = o.hcPage ?? [];
    // every line carried counts: wallet and slot lines always ride whole, round lines page (adversary pass 16)
    const extra = o.extraLines ?? [];
    const rest = page.length < o.lines.length ? '; the rest rotate into the next pings' : '';
    out.push(`TELEGRAM DELIVERY FAILED: ${extra.length + page.length} of ${extra.length + o.lines.length} alert lines in this ping${rest}.`);
    out.push(...(o.extraLines ?? []), ...page);
  }
  return out.join('\n');
}

/// What the Data Streams API answered for one second; null when no request was made (no time or requests left).
async function reportState(cfg: WatchConfig, deps: WatchDeps, boundary: number): Promise<ReportState | null> {
  const path = reportPath(boundary);
  const headers = await reportHeaders(path, cfg.datastreamsKey, cfg.datastreamsSecret, String(deps.net.now()), deps.hmac);
  const res = await send(deps.net, cfg.datastreamsUrl + path, { method: 'GET', headers });
  if (!res.ok && (res.kind === 'deadline' || res.kind === 'budget')) return null;
  if (!res.ok && res.status === undefined) return `unknown (${res.kind})`;
  const r = readReport(res.ok ? res.status : (res.status as number), res.ok ? res.text : (res.text ?? ''), null, boundary);
  if (r.ok) return 'exists';
  if (r.reason === 'not_found') return 'missing';
  return `unknown (${r.reason})`;
}

export function alertLine(r: RoundView, kind: AlertKind, e: Evidence, seenS: number): string {
  const checkedAt = iso(Math.floor(e.at / 1000));
  const reports = `At ${checkedAt} the Data Streams API returned: start ${iso(r.startTime)} ${e.start}, close ${iso(r.closeTime)} ${e.close}.`;
  if (kind === 'no-price') {
    // A check made after the refund cannot say why it happened (Codex T2.0d r1): a report may have appeared
    // only after the deadline. So it states what the API returned, and nothing more.
    return `Round ${r.id} REFUNDED NoPrice. ${reports}`;
  }
  let cause: string;
  if (e.start === 'exists' && e.close === 'exists')
    // Only what the API said (Codex T2.0d r5): reports existing does not mean they verify on chain or that the
    // round can settle (a fee manager or a changed verifier configuration would stop it), and this watch checks
    // neither.
    cause = 'The API returned reports for both seconds. This watch did not verify them on chain or try to settle. Check the keeper and CRE first, then the verifier: a fee manager or a changed signing configuration would also stop settlement, and the round then refunds NoPrice at its deadline.';
  else if (e.start === 'missing' || e.close === 'missing')
    cause = 'A report is missing for that second; if it never appears, the round cannot settle and refunds NoPrice at its deadline.';
  // Said once (adversary pass 10): no later check follows this alert, so it promises none.
  else cause = 'Report availability could not be checked; this alert is not repeated, so check the Data Streams API by hand.';
  return `Round ${r.id} is UNSETTLED ${Math.floor((seenS - r.closeTime) / 60)} min after close. ${reports} ${cause}`;
}

/// An error's type and a sanitized message, safe for logs: no URL, no Telegram token, no long hex, at most 160 chars.
export function describeError(e: unknown): string {
  const name = e instanceof Error ? e.name : typeof e;
  const raw = e instanceof Error ? e.message : String(e);
  const clean = raw
    .replace(/https?:\/\/\S+/gi, '<url>')
    .replace(/\b\d{6,}:[A-Za-z0-9_-]{20,}\b/g, '<token>')
    .replace(/0x[0-9a-fA-F]{40,}/g, '<hex>')
    .replace(/[A-Za-z0-9_-]{32,}/g, '<redacted>');
  return `${name}: ${clean}`.slice(0, 160);
}

/// The low-wallet lines due this run (Telegram only, owner 2026-11-28: not a Healthchecks condition, so a wallet low for
/// days does not hold the dead-man check down; a failed Telegram send still reaches Healthchecks /fail with the line in
/// the body). A balance that could not be read neither alerts nor clears, and makes `unread` true.
function walletDue(cfg: WatchConfig, meta: Meta, extra: ExtraRead | null, nowMs: number): { due: { line: string; said: (atMs: number) => void }[]; unread: boolean } {
  let unread = extra === null;
  const due: { line: string; said: (atMs: number) => void }[] = [];
  // A read from a block older than one already judged neither alerts nor clears: it would date a top-up's hold before a
  // low read it follows (adversary pass 21). It is a read, so it does not hold the ping back like an unread balance.
  if (extra && extra.atS < meta.balanceSeenS) return { due, unread: false };
  if (extra) meta.balanceSeenS = extra.atS;
  cfg.wallets.forEach((wl, i) => {
    const b = extra?.balances[i] ?? null;
    if (b === null) {
      unread = true;
      return;
    }
    if (b >= wl.thresholdWei) {
      // Not said while at or above it, and topped up only once it has read so for TOPUP_HOLD_MS in a row: one high read
      // from a lagging node must not end the alert, or the next low read is said at once (adversary pass 9; owner
      // 2026-12-02: a top-up must hold 15 minutes). Timed by the read's own block time, not the Worker clock: a node stuck
      // on one block must not run the hold out (adversary pass 18), and never ahead of the Worker clock: a future-stamped
      // block must not run it out early either (adversary pass 20).
      const blockMs = Math.min(extra!.atS * 1000, nowMs);
      const since = (meta.walletHighSince[wl.label] ??= blockMs);
      if (blockMs - since >= TOPUP_HOLD_MS) delete meta.walletAlerted[wl.label];
      return;
    }
    delete meta.walletHighSince[wl.label];
    const last = meta.walletAlerted[wl.label];
    if (last === undefined || nowMs - last >= BALANCE_REPEAT_MS) due.push({ line: balanceLine(wl, b), said: (atMs) => (meta.walletAlerted[wl.label] = atMs) });
  });
  return { due, unread };
}

/// A failed round read still says a low wallet: the balances are a separate read, and a wallet running dry while the
/// round reads fail is the 2026-11-17 outage (adversary on 43ffe84). The run stays rpc-error (no ping, unless Telegram
/// refused the lines, then /fail carries them), so missing pings still page through Healthchecks; slots are not judged.
async function walletsOnFail(cfg: WatchConfig, deps: WatchDeps, meta: Meta, nowS: number, failed: WatchOutcome): Promise<WatchOutcome> {
  const extra = await readExtras(nowS, deps.net, cfg.rpcUrl, cfg.roundsAddress, cfg.wallets, cfg.houses);
  const { due } = walletDue(cfg, meta, extra, nowS * 1000);
  if (due.length === 0) return failed;
  if (await deps.telegram(['Mako rounds watch', ...due.map((e) => e.line)].join('\n\n'))) {
    const at = deps.net.now();
    for (const e of due) e.said(at);
    return failed;
  }
  // Telegram refused them: the run stays rpc-error, but these lines still go to Healthchecks /fail (adversary pass 4).
  return { ...failed, refusedOnFail: due.map((e) => e.line) };
}

/// Diagnostic (2026-10-13): which read failed and how, without any URL or secret (kinds, HTTP status, JSON-RPC
/// codes and round ids only), then the same rpc-error outcome as before.
function rpcFail(step: string, b: RpcBatch, ids: readonly number[] = []): WatchOutcome {
  const detail = b.ok ? b.items.map((it) => (it.ok ? 'ok' : `${it.kind}${it.code !== undefined ? `:${it.code}` : ''}`)) : [`${b.kind}${b.status !== undefined ? `:${b.status}` : ''}`];
  console.error(JSON.stringify({ watch: 'rpc-fail', step, detail, ids }));
  return { status: 'rpc-error', lines: [], conditions: [] };
}
