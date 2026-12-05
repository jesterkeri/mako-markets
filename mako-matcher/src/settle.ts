// The settlement logic (plan 6.1, 6.2 "Settle", the revert table and blame rules, 6.3 counters and wallet short,
// 6.5 "State the settler keeps"). It runs inside MatcherSettler, one transaction at a time, and it never signs or
// broadcasts anything itself: `signRaw` and `broadcast` are handed in by src/settler.ts, the only module that
// holds the operator key or names a send method.
//
// Everything fails closed. A value that is not there (K, the funder cap, the key, the primary RPC) means: send
// nothing, hold every market, alert. A read that fails means: try again next tick. A trace that cannot be read
// means: stop that market (sent transaction) or hold the match (simulation).
import { keccak256, type Hex } from 'viem';
import { ALERTS_TABLE, type Alert } from './alerts';
import {
  baseFee,
  ChainError,
  estimateGas,
  getBalance,
  getCode,
  getNonce,
  getReceipt,
  getStorageAt,
  getTxInput,
  priorityFee,
  readFunderCap,
  readIsOperator,
  readMakerNonce,
  readOrderStates,
  blockNumber,
  readPaused,
  traceCall,
  traceTransaction,
  type ChainCtx,
  type Receipt,
} from './chain';
import { DAY_EDGE_SLACK_MS, EXPIRY_MARGIN_S, MIN_RESTING_SIZE } from './config';
import { decodeMatch, encodeMatch, parseProposal, toTuple, type Rec, type WireProposal } from './encode';
import { orderHash, recoverStrict } from './order';
import type { Outcome } from './outcome';
import { checkFrames, outsiders, parseTrace, topRevert, type CallFrame, type RevertInfo } from './trace';
import { classifyCode, FALLBACK_HANDLER_SLOT, isSupportedSafe } from './wallets';

/// Plan 6.2 step 2: (3,000,000 + 11 x 60,000) x 1.10.
export const GAS_CEILING = 4_026_000n;
/// Plan 6.2: a counted `BadSignature` or gas blame refuses the account at the first one; the other reasons at 3.
export const REFUSE_AT_BADSIG = 1;
export const REFUSE_AT_OTHER = 3;
export const RECEIPT_POLLS = 8;
/// wrangler.toml [limits] subrequests: every node read, broadcast and report of one alarm counts, and the 51st throws.
/// A throw leaves `pending` as it was, so a step that always needs more would fail the same way every tick and stop all
/// settlement (adversary R25). The settler counts what it spends and stops optional work (receipt polls, reporting old
/// outcomes) before the limit; the rest of a settlement is bounded, pinned in test/settler-budget.test.ts.
export const SUBREQUESTS = 50;
/// Worst case of one settlement before its receipt polls (test/settler-budget.test.ts): chain id, paused, operator and
/// funder reads, 3 wallet reads for each of up to 11 contract parties (each read once per tick), then trace, estimate,
/// base fee, priority fee, balance, nonce and broadcast.
export const SETTLE_BEFORE_RECEIPT = 4 + 3 * 11 + 7;
/// One receipt poll, the two reads of a reverted receipt, and the outcome's report.
const RECEIPT_TAIL = 4;
export const RECEIPT_POLL_MS = 400;
/// How long the logged nonce must stay passed with no receipt before the transaction is stranded: a provider fronting
/// several nodes can show the nonce passed while the node answering receipts is a block or two behind (adversary R40).
export const STRAND_WAIT_MS = 120_000;
/// How long a simulated drop waits for a second simulation to show the same revert for the same order (adversary R44).
export const SIM_CONFIRM_MS = 10 * 60_000;
/// For this long after a receipt, the gas estimate is asked at that receipt's block, not at `latest`: a node behind the
/// receipt then has no such block and the match is held, instead of a clean simulation on the state before our own last
/// transaction (adversary R48; plan 6.2 "only after the previous transaction's receipt"). Later, `latest` again: an old
/// block would refuse a call that state since then allows.
export const SIM_FLOOR_MS = 60_000;
/// How many times one match is rebuilt without a party that failed a check, before it is held.
const MAX_REBUILDS = 4;

export const SETTLER_SCHEMA = [
  ALERTS_TABLE,
  `CREATE TABLE IF NOT EXISTS refused_accounts (maker TEXT NOT NULL, utc_day TEXT NOT NULL, reason TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (maker, utc_day))`,
  `CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)`,
  // One proposal waiting for its turn, and one transaction in flight: the settler holds at most one of each.
  `CREATE TABLE IF NOT EXISTS pending (id INTEGER PRIMARY KEY CHECK (id = 1), market_id TEXT NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS in_flight (id INTEGER PRIMARY KEY CHECK (id = 1), hash TEXT NOT NULL, sender TEXT NOT NULL, nonce INTEGER NOT NULL, gas_limit TEXT NOT NULL, max_fee TEXT NOT NULL, reserved TEXT NOT NULL, utc_day TEXT NOT NULL, raw TEXT NOT NULL, market_id TEXT NOT NULL, body TEXT NOT NULL)`,
  // Written BEFORE the transaction is broadcast; the charge is added on the receipt.
  `CREATE TABLE IF NOT EXISTS send_log (hash TEXT PRIMARY KEY, sender TEXT NOT NULL, nonce INTEGER NOT NULL, gas_limit TEXT NOT NULL, max_fee TEXT NOT NULL, reserved TEXT NOT NULL, charge TEXT, utc_day TEXT NOT NULL, market_id TEXT NOT NULL, status TEXT NOT NULL, at INTEGER NOT NULL)`,
  // Keyed by UTC day, never by key (plan 6.3, 6.5).
  `CREATE TABLE IF NOT EXISTS counters (utc_day TEXT PRIMARY KEY, sends INTEGER NOT NULL, mon_reserved TEXT NOT NULL, cap_wei TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS failures (maker TEXT NOT NULL, utc_day TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (maker, utc_day))`,
  // What still has to be told to a market object.
  // tried: 0 until a report of the row fails, then the turn of that failure (rising), so a failing market goes to the back
  `CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, market_id TEXT NOT NULL, body TEXT NOT NULL, tried INTEGER NOT NULL DEFAULT 0)`,
];

export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/// Runs `alert` once per reason per UTC day; earlier days' marks are dropped, so they never pile up. Shared by the
/// settler's holds and its object's unusable-configuration answer (adversary R34).
export function alertOncePerDay(sql: SqlStorage, nowMs: number, reason: string, alert: () => void): void {
  const day = utcDay(nowMs);
  sql.exec(`DELETE FROM meta WHERE k LIKE 'alerted:%' AND substr(k, -10) <> ?`, day);
  if (sql.exec(`INSERT OR IGNORE INTO meta (k, v) VALUES (?, '1')`, `alerted:${reason}:${day}`).rowsWritten > 0) alert();
}

export interface TxFields {
  chainId: number;
  nonce: number;
  gas: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  to: Hex;
  data: Hex;
}

export interface SettleDeps {
  sql: SqlStorage;
  chain: ChainCtx;
  /// Proves the endpoint is the exchange's chain (once per object lifetime).
  verifyChain(): Promise<void>;
  now(): number;
  sleep(ms: number): Promise<void>;
  /// The operator address, or null when no usable key is configured.
  sender: Hex | null;
  signRaw(tx: TxFields): Promise<Hex>;
  broadcast(raw: Hex): Promise<void>;
  /// K from [vars]; null when unset or not a positive integer.
  K: bigint | null;
  /// FUNDER_ADDRESS; null when unset.
  funder: Hex | null;
  /// GATE_GT_PASSED is exactly "true".
  gateGt: boolean;
  alert: Alert;
  report(marketId: string, body: Outcome): Promise<void>;
}

type Held = { held: true; reason: string };

const hexes = (p: WireProposal): Hex[] => [p.taker.hash, ...p.makers.map((m) => m.hash)];
const allRecs = (p: WireProposal): Rec[] => [p.taker, ...p.makers];

/// Rebuilds a direct match without one party. A set match needs every leg, and nothing is left without the taker.
function without(p: WireProposal, hash: Hex): WireProposal | null {
  if (p.taker.hash === hash) return null;
  const i = p.makers.findIndex((m) => m.hash === hash);
  if (i < 0) return p;
  if (p.kind !== 'direct' || p.makers.length === 1) return null;
  // The taker gets the dropped fill back. Under MIN_RESTING_SIZE that can leave it 1 to 9 shares (plan 2), and the wire
  // does not say what the taker held before, so such a match is abandoned and the market re-matches it (adversary R24).
  if (BigInt(p.fills[i]) < MIN_RESTING_SIZE) return null;
  const takerFill = BigInt(p.takerFill) - BigInt(p.fills[i]);
  if (takerFill <= 0n) return null;
  return { ...p, makers: p.makers.filter((_, j) => j !== i), fills: p.fills.filter((_, j) => j !== i), takerFill: takerFill.toString() };
}

export class Settler {
  /// Subrequests spent in this alarm (node reads and broadcasts through the chain's fetch, plus market reports).
  private spent = 0;

  constructor(private d: SettleDeps) {
    const net = d.chain.net;
    this.d = { ...d, chain: { ...d.chain, net: { ...net, fetch: (i, x) => (this.spent++, net.fetch(i, x)) } } };
  }

  // ------------------------------------------------------------------ storage helpers
  private meta(k: string): string | null {
    const r = this.d.sql.exec<{ v: string }>(`SELECT v FROM meta WHERE k = ?`, k).toArray()[0];
    return r ? r.v : null;
  }
  private setMeta(k: string, v: string) {
    this.d.sql.exec(`INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`, k, v);
  }
  /// A drop that rests on state a lagging node can show wrongly (a simulation, an eth_getCode at "latest") stands only
  /// on a second sighting of the same reason for the same order within SIM_CONFIRM_MS (adversary R44, R46).
  private secondSighting(h: Hex, why: string): boolean {
    const now = this.d.now();
    this.d.sql.exec(`DELETE FROM meta WHERE k LIKE 'sim_drop:%' AND CAST(v AS INTEGER) <= ?`, now - SIM_CONFIRM_MS);
    const key = `sim_drop:${h}:${why}`;
    if (this.meta(key) !== null) return true; // kept until it ages out, so a match returned for another party keeps it
    this.setMeta(key, String(now));
    return false;
  }
  /// A look that contradicts an earlier failure sighting ends it (Codex MATCHER R11 F2): two failures with a clean look
  /// between them are not a continuing defect. Only the named orders' markers go; other orders' pending first
  /// sightings stay. `except` keeps one reason (the trace-outsider sighting is judged by a different look).
  private clearSightings(hashes: Hex[], except?: string) {
    for (const h of hashes) {
      const prefix = `sim_drop:${h}:`;
      this.d.sql.exec(`DELETE FROM meta WHERE substr(k, 1, ?) = ? AND k <> ?`, prefix.length, prefix, except ? prefix + except : '');
    }
  }
  private today(): string {
    return utcDay(this.d.now());
  }
  /// One alert per reason per UTC day (a held settler would otherwise alert every tick).
  private alertOnce(reason: string, detail: string) {
    alertOncePerDay(this.d.sql, this.d.now(), reason, () => this.d.alert(reason, detail));
  }

  hasWork(): boolean {
    const n = (t: string) => Number(this.d.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t}`).one().n);
    return n('pending') + n('in_flight') + n('outbox') > 0;
  }

  /// A counter's row for today. Created on the first use of the UTC day, reading `cap` from the funder then.
  private async dayRow(): Promise<{ key: string; sends: number; reserved: bigint; cap: bigint } | null> {
    const day = this.today();
    const get = () => this.d.sql.exec<{ sends: number; mon_reserved: string; cap_wei: string }>(`SELECT sends, mon_reserved, cap_wei FROM counters WHERE utc_day = ?`, day).toArray()[0];
    let r = get();
    if (!r) {
      if (!this.d.funder) return null;
      const cap = await readFunderCap(this.d.chain, this.d.funder);
      if (cap === null) return null;
      this.d.sql.exec(`INSERT OR IGNORE INTO counters (utc_day, sends, mon_reserved, cap_wei) VALUES (?, 0, '0', ?)`, day, cap.toString());
      r = get();
    }
    return { key: day, sends: Number(r.sends), reserved: BigInt(r.mon_reserved), cap: BigInt(r.cap_wei) };
  }

  /// Status for people and for the release check (phase B's counters and what they are held to).
  async status() {
    const row = this.d.sql.exec<{ utc_day: string; sends: number; mon_reserved: string; cap_wei: string }>(`SELECT * FROM counters WHERE utc_day = ?`, this.today()).toArray()[0];
    return {
      day: this.today(),
      K: this.d.K === null ? null : this.d.K.toString(),
      funder: this.d.funder,
      gateGtPassed: this.d.gateGt,
      sender: this.d.sender,
      sends: row ? Number(row.sends) : 0,
      reservedWei: row ? row.mon_reserved : '0',
      capWei: row ? row.cap_wei : null,
      pending: this.d.sql.exec(`SELECT COUNT(*) AS n FROM pending`).one().n,
      inFlight: this.d.sql.exec(`SELECT COUNT(*) AS n FROM in_flight`).one().n,
    };
  }

  // ------------------------------------------------------------------ entry points
  /// The market object hands over a proposal. Accepted means: the settler has it, will settle or release it, and
  /// will report either way.
  async submit(body: unknown): Promise<{ accepted: boolean; reason?: string }> {
    const p = parseProposal(body);
    if (!p) return { accepted: false, reason: 'bad_proposal' };
    const gate = this.configHeld();
    if (gate) {
      this.alertOnce(gate.reason, 'the settler sends nothing until this is set');
      return { accepted: false, reason: gate.reason };
    }
    if (this.hasWorkInFlight()) return { accepted: false, reason: 'busy' };
    // An outcome this market has not taken yet: its book may not show those fills, so nothing new from it is settled.
    if (this.d.sql.exec(`SELECT 1 FROM outbox WHERE market_id = ?`, p.marketId).toArray().length > 0) return { accepted: false, reason: 'outcome_undelivered' };
    // Codex MATCHER R5 F1: a market proposes from a refusal list it read earlier; an account refused since is not
    // accepted. Checked here with no await before the insert, so no refusal this object writes can fall between the
    // check and the acceptance. The market releases its marks on this answer and its next pass reads the new list.
    if (allRecs(p).some((r) => this.isExcluded(r))) return { accepted: false, reason: 'party_refused' };
    this.d.sql.exec(`INSERT INTO pending (id, market_id, body, at) VALUES (1, ?, ?, ?)`, p.marketId, JSON.stringify(p), this.d.now());
    return { accepted: true };
  }

  private hasWorkInFlight(): boolean {
    return Number(this.d.sql.exec<{ n: number }>(`SELECT (SELECT COUNT(*) FROM pending) + (SELECT COUNT(*) FROM in_flight) AS n`).one().n) > 0;
  }

  /// K unset, the funder unset, or no key: nothing is sent (plan 10.1 [r28], the brief's fail-closed values).
  private configHeld(): Held | null {
    if (this.d.K === null) return { held: true, reason: 'held_k_unset' };
    if (this.d.funder === null) return { held: true, reason: 'held_funder_unset' };
    if (this.d.sender === null) return { held: true, reason: 'held_no_key' };
    return null;
  }

  /// One step of work: tell the markets, resolve a transaction in flight, or settle the pending proposal.
  async run(): Promise<void> {
    this.spent = 0;
    await this.flushOutbox(SUBREQUESTS - SETTLE_BEFORE_RECEIPT - RECEIPT_TAIL);
    try {
      this.spent++; // its one chain-id read goes through the deps' own fetch, not the counted chain
      await this.d.verifyChain();
    } catch (err) {
      if (err instanceof ChainError) {
        this.alertOnce('settler_rpc', `${err.method} ${err.kind}`);
        return; // a node that is not the exchange's chain is believed about nothing
      }
      throw err;
    }
    try {
      if (Number(this.d.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM in_flight`).one().n) > 0) {
        await this.recover();
      } else {
        const p = this.d.sql.exec<{ body: string }>(`SELECT body FROM pending`).toArray()[0];
        if (p) await this.processPending(parseProposal(JSON.parse(p.body))!);
      }
    } catch (err) {
      if (err instanceof ChainError) this.alertOnce('settler_rpc', `${err.method} ${err.kind}`);
      else throw err;
    }
    await this.flushOutbox(SUBREQUESTS);
  }

  // ------------------------------------------------------------------ reporting
  private finish(p: WireProposal, o: Partial<Omit<Outcome, 'id'>>) {
    const body: Omit<Outcome, 'id'> = { ...o, release: hexes(p) };
    this.d.sql.exec(`INSERT INTO outbox (market_id, body) VALUES (?, ?)`, p.marketId, JSON.stringify(body));
    this.d.sql.exec(`DELETE FROM pending`);
    this.d.sql.exec(`DELETE FROM in_flight`);
    this.d.sql.exec(`DELETE FROM meta WHERE k LIKE 'replace_tried:%'`);
  }

  /// Set once, when this storage first reports. Outbox ids restart at 1 if the settler's storage is ever lost; a
  /// random epoch per storage keeps a new outcome from reusing an id a market already applied.
  private epoch(): string {
    let e = this.meta('outbox_epoch');
    if (e === null) {
      e = crypto.randomUUID().replaceAll('-', '');
      this.setMeta('outbox_epoch', e);
    }
    return e;
  }

  /// Reports kept outcomes while fewer than `limit` subrequests are spent; the rest wait for the next tick. Each market's
  /// outcomes go in id order, and a market that does not take one gets none of its later ones this pass. Markets take
  /// turns: never-failed first, then by how long ago their oldest outcome last failed, so markets that keep failing cannot
  /// fill every pass's budget and leave a working market's outcome unsent (Codex MATCHER R9 F1).
  private async flushOutbox(limit: number) {
    const rows = this.d.sql.exec<{ id: number; market_id: string; body: string; tried: number }>(`SELECT id, market_id, body, tried FROM outbox ORDER BY id`).toArray();
    const byMarket = new Map<string, typeof rows>();
    for (const r of rows) byMarket.set(r.market_id, [...(byMarket.get(r.market_id) ?? []), r]);
    const queue = [...byMarket.values()].sort((a, b) => a[0].tried - b[0].tried || a[0].id - b[0].id);
    for (const market of queue) {
      for (const r of market) {
        if (this.spent >= limit) return;
        try {
          // The outbox id goes with the outcome: a retry after a lost answer carries the same id, and the market applies
          // each id once.
          this.spent++;
          await this.d.report(r.market_id, { ...(JSON.parse(r.body) as Outcome), id: `${this.epoch()}-${r.id}` });
          this.d.sql.exec(`DELETE FROM outbox WHERE id = ?`, r.id);
        } catch {
          this.d.sql.exec(`UPDATE outbox SET tried = (SELECT MAX(tried) FROM outbox) + 1 WHERE id = ?`, r.id);
          this.alertOnce('report_failed', `market ${r.market_id} did not take the outcome; it is kept and retried`);
          break;
        }
      }
    }
  }

  /// Nothing is sent and nothing is counted: the match goes back to the book. The hold itself drops nothing; parties
  /// already dropped for their own reason while the match was rebuilt (refused, unsupported wallet) are reported, so
  /// the next proposal is built without them and no order the market marked is left unreported.
  /// Alerted once per hold episode (and again each UTC day it lasts): a send ends every episode, so the same hold later
  /// the same day alerts again (plan 6.3 wallet short "holds every market and alerts"; adversary R31).
  private hold(p: WireProposal, reason: string, detail: string, dropped: { hash: Hex; reason: string }[] = []) {
    const key = `held:${reason}`;
    if (this.meta(key) !== this.today()) {
      this.setMeta(key, this.today());
      this.d.alert(reason, detail);
    }
    this.finish(p, dropped.length ? { dropped } : {});
  }

  // ------------------------------------------------------------------ building and simulating
  private async contractParties(p: WireProposal): Promise<Rec[]> {
    const out: Rec[] = [];
    for (const r of allRecs(p)) if ((await recoverStrict(r.hash, r.signature)) !== r.order.maker) out.push(r);
    return out;
  }

  private async processPending(p0: WireProposal) {
    const d = this.d;
    const gate = this.configHeld();
    if (gate) return this.hold(p0, gate.reason, 'the settler sends nothing until this is set');
    const sender = d.sender!;
    if (await readPaused(d.chain)) return this.hold(p0, 'held_paused', 'the exchange is paused; every market is held');
    if (!(await readIsOperator(d.chain, sender))) return this.hold(p0, 'not_operator', 'the key the settler sends from is not an operator on the exchange; nothing is sent');
    const day = await this.dayRow();
    if (!day) return this.hold(p0, 'held_funder_unreadable', 'the funder cap could not be read; nothing is sent');

    let p: WireProposal = p0;
    const supported = new Set<Hex>(); // contract parties read as supported wallets this tick
    const dropped: { hash: Hex; reason: string }[] = [];
    let data: Hex | null = null;
    let gasLimit = 0n;
    for (let round = 0; ; round++) {
      // Round 0 is the match as proposed; rounds 1 to MAX_REBUILDS are rebuilds. One more drop past that holds it.
      if (round > MAX_REBUILDS) return this.hold(p0, 'held_rebuild', 'a match kept losing parties; it is held', dropped);
      // An account refused for the rest of the UTC day is in no settlement (plan 6.2: refused accounts).
      const refusedParty = allRecs(p).find((r) => this.isExcluded(r));
      if (refusedParty) {
        dropped.push({ hash: refusedParty.hash, reason: 'refused' });
        const next = without(p, refusedParty.hash);
        if (!next) return this.finish(p0, { dropped, refusedMakers: [refusedParty.order.maker] });
        p = next;
        continue;
      }
      // An order about to expire could expire before the transaction's block (adversary R31): dropped, not counted.
      const expiring = allRecs(p).find((r) => BigInt(r.order.expiration) <= BigInt(Math.floor(d.now() / 1000) + EXPIRY_MARGIN_S));
      if (expiring) {
        dropped.push({ hash: expiring.hash, reason: 'expired' });
        const next = without(p, expiring.hash);
        if (!next) return this.finish(p0, { dropped });
        p = next;
        continue;
      }
      const enc = encodeMatch(p);
      if (!enc.ok) {
        // A maker from another market: build and send nothing, abandon, alert (drops and counts nothing).
        this.d.alert('market_mismatch', `maker ${enc.hash} is not in market ${p.taker.order.marketId}`);
        return this.finish(p0, {});
      }
      data = enc.data;

      // Before simulating: every contract party is still a supported wallet, read at the latest block (plan 4.6).
      const contract = await this.contractParties(p);
      const lost: Rec[] = [];
      for (const r of contract) {
        if (supported.has(r.order.maker)) {
          // read once a tick: a rebuild does not read the same wallet again, but every order of a wallet read supported
          // has its earlier 'lost' sighting contradicted, not only the first (Codex MATCHER R12 F2)
          this.d.sql.exec(`DELETE FROM meta WHERE k = ?`, `sim_drop:${r.hash}:unsupported_wallet`);
          continue;
        }
        const code = await getCode(d.chain, r.order.maker);
        const single = await getStorageAt(d.chain, r.order.maker, `0x${'0'.repeat(64)}`);
        const handler = await getStorageAt(d.chain, r.order.maker, FALLBACK_HANDLER_SLOT);
        if (classifyCode(code) !== 'contract' || !isSupportedSafe(code, single, handler)) lost.push(r);
        else {
          supported.add(r.order.maker);
          // read supported now: an earlier 'lost' sighting is contradicted (the trace sighting is judged by the trace)
          this.d.sql.exec(`DELETE FROM meta WHERE k = ?`, `sim_drop:${r.hash}:unsupported_wallet`);
        }
      }
      if (lost.length) {
        // A node before a Safe's deployment answers no code: a wallet is lost only on a second sighting (R46). Every lost
        // party is noted before the parties go back, so the next proposal drops them all at once.
        const firstSeen = lost.filter((r) => !this.secondSighting(r.hash, 'unsupported_wallet'));
        if (firstSeen.length) return this.finish(p0, dropped.length ? { dropped } : {});
        let next: WireProposal | null = p;
        for (const r of lost) {
          dropped.push({ hash: r.hash, reason: 'unsupported_wallet' });
          next = next && without(next, r.hash);
        }
        if (!next) return this.finish(p0, { dropped });
        p = next;
        continue;
      }

      // The simulation: debug_traceCall, only now that the previous transaction has its receipt.
      const trace = parseTrace(await traceCall(d.chain, sender, data));
      if (!trace) return this.hold(p0, 'simulation_unavailable', 'no call trace could be read for the simulation; the match is held', dropped);
      const rev = topRevert(trace);
      if (rev) return this.onRevert(p, rev, { sent: false, data, dropped, from: sender });
      this.d.sql.exec(`DELETE FROM meta WHERE k = 'insufficient_gas_streak'`); // "in a row": a clean simulation ends it
      // The call would not revert, so no party of it is failing on this state: earlier failure sightings of these orders
      // end here (the trace-outsider ones are judged below, by what this trace shows for each party).
      this.clearSightings(hexes(p), 'trace_outsider');

      // Every frame inside each contract party's check frame ran only allowlisted code.
      const frames = checkFrames(trace, d.chain.exchange, contract.map((r) => r.order.maker));
      const bad: Rec[] = [];
      for (const r of contract) {
        const f = frames.get(r.order.maker);
        if (!f) return this.hold(p0, 'check_frame_missing', `the trace shows no signature check for ${r.order.maker}; the match is held`, dropped);
        if (outsiders(f, r.order.maker).length > 0) bad.push(r);
      }
      this.clearSightings(contract.filter((r) => !bad.includes(r)).map((r) => r.hash));
      if (bad.length) {
        // The wallets read supported at the latest block, so outside code in a lagging node's trace is older state: a
        // party is dropped only on a second sighting (R46), and every one this trace shows is noted at once.
        const firstSeen = bad.filter((r) => !this.secondSighting(r.hash, 'trace_outsider'));
        if (firstSeen.length) return this.finish(p0, dropped.length ? { dropped } : {});
        let next: WireProposal | null = p;
        for (const r of bad) {
          dropped.push({ hash: r.hash, reason: 'unsupported_wallet' });
          next = next && without(next, r.hash);
        }
        if (!next) return this.finish(p0, { dropped });
        p = next;
        continue;
      }

      const floor = this.meta('sim_floor');
      const f = floor ? (JSON.parse(floor) as { block: string; at: number }) : null;
      const est = await estimateGas(d.chain, sender, data, f && d.now() - f.at < SIM_FLOOR_MS ? BigInt(f.block) : undefined);
      if (!est.ok) return this.hold(p0, 'estimate_failed', 'eth_estimateGas failed after a clean simulation; the match is held', dropped);
      gasLimit = (((est.gas * 11n + 9n) / 10n + 999n) / 1000n) * 1000n;
      break;
    }
    if (data === null) return;
    if (gasLimit > GAS_CEILING) {
      this.d.alert('gas_ceiling', `limit ${gasLimit} is above ${GAS_CEILING}; nothing is sent, nothing is dropped, matching in market ${p.marketId} stops`);
      return this.finish(p0, { stopMarket: `gas limit ${gasLimit} above the ceiling ${GAS_CEILING}`, dropped });
    }

    // Fees: type 2, maxFeePerGas at least twice the latest block's base fee.
    const base = await baseFee(d.chain);
    const prio = await priorityFee(d.chain);
    const maxFee = 2n * base + prio;
    const reserve = gasLimit * maxFee;

    // Wallet short: below the worst charge, send nothing, hold every market, drop and count nothing.
    if ((await getBalance(d.chain, sender)) < reserve) return this.hold(p0, 'wallet_short', 'the operator balance is below the worst charge; nothing is sent until it is funded', dropped);

    // The daily caps (plan 6.3): a send that would pass either is not sent.
    if (BigInt(day.sends) + 1n > d.K!) return this.hold(p0, 'cap_count', `today's count cap K = ${d.K} is reached`, dropped);
    if (day.reserved + reserve > day.cap) return this.hold(p0, 'cap_mon', `today's MON cap would be passed (${day.reserved + reserve} > ${day.cap})`, dropped);

    // The nonce is the chain's plus the log's: never below a logged one.
    const chainNonce = await getNonce(d.chain, sender, 'pending');
    const logged = d.sql.exec<{ n: number | null }>(`SELECT MAX(nonce) AS n FROM send_log WHERE sender = ?`, sender).one().n;
    const nonce = logged !== null && BigInt(logged) + 1n > chainNonce ? BigInt(logged) + 1n : chainNonce;
    const tx: TxFields = { chainId: d.chain.chainId, nonce: Number(nonce), gas: gasLimit, maxFeePerGas: maxFee, maxPriorityFeePerGas: prio, to: d.chain.exchange, data };
    const raw = await d.signRaw(tx);
    const hash = keccak256(raw);
    // The deadlines again, after every await above, signing included (adversary R32: about 40 slow reads can pass a
    // margin checked only before them; Codex MATCHER R10 F3: so can a slow signature): a party now within
    // EXPIRY_MARGIN_S of its expiry is dropped as expired, uncounted, and the match goes back; within the margin of the
    // trading close, nothing is sent and the orders go back. Nothing is logged yet, and no await follows before the log.
    const lateS = BigInt(Math.floor(d.now() / 1000) + EXPIRY_MARGIN_S);
    if (p.tradingClose !== undefined && lateS >= BigInt(p.tradingClose)) return this.finish(p0, dropped.length ? { dropped } : {});
    const late = allRecs(p).filter((r) => BigInt(r.order.expiration) <= lateS);
    if (late.length) return this.finish(p0, { dropped: [...dropped, ...late.map((r) => ({ hash: r.hash, reason: 'expired' }))] });

    // The caps above were checked against the counters of the UTC day read at the start. If midnight passed during
    // the reads since, nothing is sent: the orders go back and the next tick checks against the new day's row.
    if (this.today() !== day.key) return this.finish(p0, dropped.length ? { dropped } : {});
    // Log first, broadcast second, in one synchronous block (reservation, counters, log, in-flight row).
    const dayKey = day.key;
    d.sql.exec(`INSERT INTO send_log (hash, sender, nonce, gas_limit, max_fee, reserved, charge, utc_day, market_id, status, at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, 'sent', ?)`, hash, sender, tx.nonce, gasLimit.toString(), maxFee.toString(), reserve.toString(), dayKey, p.marketId, d.now());
    d.sql.exec(`INSERT INTO in_flight (id, hash, sender, nonce, gas_limit, max_fee, reserved, utc_day, raw, market_id, body) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, hash, sender, tx.nonce, gasLimit.toString(), maxFee.toString(), reserve.toString(), dayKey, raw, p.marketId, JSON.stringify(p));
    d.sql.exec(`UPDATE counters SET sends = sends + 1, mon_reserved = ? WHERE utc_day = ?`, (day.reserved + reserve).toString(), dayKey);
    d.sql.exec(`DELETE FROM pending`);
    if (dropped.length) this.setMeta('carry_dropped', JSON.stringify(dropped));
    else this.d.sql.exec(`DELETE FROM meta WHERE k = 'carry_dropped'`);
    this.alert70(day.sends + 1, day.reserved + reserve, day.cap);
    this.d.sql.exec(`DELETE FROM meta WHERE k LIKE 'held:%'`); // every hold episode is over: this one is sent

    try {
      this.spent++; // the broadcast goes through the deps' own fetch, not the counted chain
      await d.broadcast(raw);
    } catch {
      // Not knowing whether the node took it is not a reason to send again: recovery re-broadcasts the same
      // signed bytes (same hash), or finds it on chain.
      this.alertOnce('broadcast_unconfirmed', 'the node did not confirm the broadcast; the logged transaction is recovered from the chain');
    }
    await this.awaitReceipt();
  }

  private alert70(sends: number, reserved: bigint, cap: bigint) {
    const k = this.d.K!;
    if (BigInt(sends) * 100n >= k * 70n) this.alertOnce('cap_70_count', `${sends} of ${k} sends today`);
    if (cap > 0n && reserved * 100n >= cap * 70n) this.alertOnce('cap_70_mon', `${reserved} of ${cap} wei reserved today`);
  }

  // ------------------------------------------------------------------ the transaction in flight
  private inFlight() {
    return this.d.sql
      .exec<{ hash: Hex; sender: Hex; nonce: number; gas_limit: string; max_fee: string; reserved: string; utc_day: string; raw: Hex; market_id: string; body: string }>(`SELECT * FROM in_flight`)
      .toArray()[0];
  }

  /// The parties dropped while the match in flight was being built (set at its send).
  private carried(): { hash: Hex; reason: string }[] {
    const v = this.meta('carry_dropped');
    return v ? JSON.parse(v) : [];
  }

  private async awaitReceipt() {
    for (let i = 0; i < RECEIPT_POLLS; i++) {
      const row = this.inFlight();
      if (!row) return;
      // Out of subrequests: the transaction stays in flight and the next tick's recovery reads its receipt.
      if (this.spent + RECEIPT_TAIL > SUBREQUESTS) return;
      const r = await getReceipt(this.d.chain, row.hash);
      if (r) return this.onReceipt(row, r);
      await this.d.sleep(RECEIPT_POLL_MS);
    }
  }

  /// After a restart, or when the receipt was slow: resolve the one transaction in flight from the chain. Never
  /// builds a second one while this exists.
  private async recover() {
    const row = this.inFlight();
    if (!row) return;
    const d = this.d;
    const r = await getReceipt(d.chain, row.hash);
    if (r) return this.onReceipt(row, r);
    const p = parseProposal(JSON.parse(row.body))!;
    if (row.sender !== d.sender) {
      // A different key: wait for the old hash's receipt, or for the old key's nonce to pass it without one, or
      // for the exchange to stop listing the old key as an operator (plan 6.5).
      const passed = (await getNonce(d.chain, row.sender, 'latest')) > BigInt(row.nonce);
      const listed = await readIsOperator(d.chain, row.sender);
      if (passed || !listed) return this.strand(row, p, passed ? 'its nonce passed it' : 'the exchange no longer lists its key');
      return;
    }
    if ((await getNonce(d.chain, row.sender, 'latest')) > BigInt(row.nonce)) return this.strand(row, p, 'its nonce passed it with no receipt (replaced)');
    // The nonce reads as unused now: an earlier "passed" sighting (a node that was ahead) is contradicted, so the strand
    // wait starts over if it passes again (Codex MATCHER R11 F2, same rule as the simulation sightings).
    this.d.sql.exec(`DELETE FROM meta WHERE k LIKE 'strand_seen:%'`);
    const known = (await getTxInput(d.chain, row.hash)) !== null;
    // Logged but not known to the node: the same signed bytes go out again (same hash, same nonce), unless they would
    // now revert for a reason the settler can see: a deadline within EXPIRY_MARGIN_S by its own clock, the exchange
    // paused, or its key no longer an operator (adversary R38: the first broadcast failed and the node came back
    // later). Then a zero-value transfer to itself takes that nonce instead, so the call can never mine; the nonce
    // passing with no receipt for the logged hash strands it on a later tick and its orders go back.
    // The same check runs when the node still HAS the call (Codex MATCHER R11 F1): a pending call that ages past an
    // expiry or the close would otherwise be polled until it mines and reverts at the operator's cost. The replacement
    // is then only an attempt: until a receipt exists for that nonce neither transaction is known to have won, so the
    // marks stay held and nothing is reported. A late receipt for the original is applied as it is (onReceipt, at the
    // top of every recovery); the nonce passing with no receipt for it strands it (strand).
    // The chain reads first, the clock after them: no await sits between the clock check and the broadcast below
    // (adversary R44: the deadline was checked, then two slow reads ran, and the call went out expired).
    const stopped = (await readPaused(d.chain)) || !(await readIsOperator(d.chain, row.sender));
    const lateS = BigInt(Math.floor(d.now() / 1000) + EXPIRY_MARGIN_S);
    const doomed =
      stopped ||
      (p.tradingClose !== undefined && lateS >= BigInt(p.tradingClose)) ||
      allRecs(p).some((x) => BigInt(x.order.expiration) <= lateS);
    // A replacement the node accepted is broadcast again at most once per STRAND_WAIT_MS, whether or not the node still
    // shows the original (adversary on 943ef9d: once the node takes the replacement it drops the original, and every
    // tick re-sent the replacement and raised broadcast_unconfirmed on "already imported"). The time is stamped only
    // after a broadcast that did not throw, so a failed one is tried again next tick. A call the node does not know and
    // that is not doomed keeps its own every-tick re-broadcast.
    const tryKey = `replace_tried:${row.hash}`;
    const tried = this.meta(tryKey);
    const bounded = doomed && tried !== null && d.now() - Number(tried) < STRAND_WAIT_MS;
    if (!bounded && (!known || doomed)) {
      try {
        let raw = row.raw;
        if (doomed) {
          // Both fees 12.5% above the logged call's max fee (+1 wei): a node that still holds the call accepts a
          // same-nonce replacement only with both fees raised by at least 10% ("replacement transaction underpriced",
          // proven on anvil; integration/r11-replace.integration.test.ts). It costs at most 21,000 gas at that fee, far
          // under the logged call's reservation, which stays counted.
          const fee = (BigInt(row.max_fee) * 9n) / 8n + 1n;
          raw = await d.signRaw({ chainId: d.chain.chainId, nonce: row.nonce, gas: 21_000n, maxFeePerGas: fee, maxPriorityFeePerGas: fee, to: row.sender, data: '0x' });
          // Logged before it is broadcast, like every transaction the key signs (plan 6.3; adversary R42). Reserved 0:
          // it shares the logged call's nonce, so only one of the two can mine, and that call's reservation stays
          // counted. Status 'replacement' tells the reconciliation it is the settler's own zero-value transfer.
          d.sql.exec(
            `INSERT OR IGNORE INTO send_log (hash, sender, nonce, gas_limit, max_fee, reserved, charge, utc_day, market_id, status, at) VALUES (?, ?, ?, '21000', ?, '0', NULL, ?, ?, 'replacement', ?)`,
            keccak256(raw), row.sender, row.nonce, fee.toString(), row.utc_day, row.market_id, d.now(),
          );
          this.alertOnce('rebroadcast_replaced', `the logged call ${row.hash} would now revert; a zero-value transfer takes its nonce and its orders go back`);
        }
        this.spent++;
        await d.broadcast(raw);
        if (doomed) this.setMeta(tryKey, String(d.now()));
      } catch {
        this.alertOnce('broadcast_unconfirmed', 'the logged transaction could not be re-broadcast; trying again next tick');
      }
    }
    await this.awaitReceipt();
  }

  /// The transaction will never mine as logged. Its reservation stays counted (the charge is unknown, so the
  /// whole reservation is kept), and its orders go back to the book.
  private async strand(row: NonNullable<ReturnType<Settler['inFlight']>>, p: WireProposal, why: string) {
    // The receipt is read again AFTER the nonce: a transaction mined between the first receipt read and the nonce
    // read passed its own nonce, and stranding it would hand settled orders back to the book.
    const late = await getReceipt(this.d.chain, row.hash);
    if (late) return this.onReceipt(row, late);
    // Not on the first sighting: a mined call whose receipt a lagging node does not show yet would be stranded and its
    // fills never reported (adversary R40). Stranded only once it has looked so for STRAND_WAIT_MS; until then it stays
    // in flight and each tick reads the receipt again.
    const key = `strand_seen:${row.hash}`;
    const seen = this.meta(key);
    if (seen === null) return this.setMeta(key, String(this.d.now()));
    if (this.d.now() - Number(seen) < STRAND_WAIT_MS) return;
    this.d.sql.exec(`DELETE FROM meta WHERE k LIKE 'strand_seen:%'`);
    this.d.sql.exec(`UPDATE send_log SET status = 'stranded', charge = reserved WHERE hash = ?`, row.hash);
    this.d.alert('stranded_transaction', `${row.hash}: ${why}; its orders go back to the book`);
    // Parties left out when the match was rebuilt are dropped here too: the market marked them in flight as well.
    this.finish(p, { dropped: this.carried() });
  }

  private async onReceipt(row: NonNullable<ReturnType<Settler['inFlight']>>, r: Receipt) {
    const d = this.d;
    d.sql.exec(`DELETE FROM meta WHERE k LIKE 'strand_seen:%'`); // one transaction in flight at a time: any mark is its
    const p = parseProposal(JSON.parse(row.body))!;
    if (r.blockNumber != null) this.setMeta('sim_floor', JSON.stringify({ block: r.blockNumber.toString(), at: d.now() }));
    // Monad charges the gas limit: the charge replaces the reservation.
    const charge = BigInt(row.gas_limit) * (r.effectiveGasPrice ?? BigInt(row.max_fee));
    // Once per transaction: a reverted one reads the chain again below, and a failed read retries this whole step
    // next tick. Only the write that fills the charge moves the reservation to the charge.
    const first = d.sql.exec(`UPDATE send_log SET charge = ?, status = ? WHERE hash = ? AND charge IS NULL`, charge.toString(), r.status === 1 ? 'settled' : 'reverted', row.hash).rowsWritten === 1;
    const c = d.sql.exec<{ mon_reserved: string }>(`SELECT mon_reserved FROM counters WHERE utc_day = ?`, row.utc_day).toArray()[0];
    if (first && c) d.sql.exec(`UPDATE counters SET mon_reserved = ? WHERE utc_day = ?`, (BigInt(c.mon_reserved) - BigInt(row.reserved) + charge).toString(), row.utc_day);
    const dropped = this.carried();
    if (r.status === 1) {
      const applied = [{ hash: p.taker.hash, fill: p.takerFill }, ...p.makers.map((m, i) => ({ hash: m.hash, fill: p.fills[i] }))];
      return this.finish(p, { applied, dropped });
    }
    // A reverted settlement: the error comes from the mined transaction's own trace, never a replayed eth_call.
    const trace = parseTrace(await traceTransaction(d.chain, row.hash));
    const tx = await getTxInput(d.chain, row.hash);
    if (!trace || !tx) {
      this.d.alert('no_trace', `the revert of ${row.hash} cannot be read; matching in market ${p.marketId} stops and nothing is dropped or counted`);
      return this.finish(p, { stopMarket: 'a sent transaction reverted and its trace could not be read', dropped });
    }
    const rev = topRevert(trace) ?? { name: null, args: [], outOfGas: false };
    return this.onRevert(p, rev, { sent: true, data: tx.input, dropped, trace, from: tx.from, block: r.blockNumber });
  }

  // ------------------------------------------------------------------ the revert table (plan 6.2)
  private owner(p: WireProposal, hash: Hex): Rec | undefined {
    return allRecs(p).find((r) => r.hash === hash);
  }

  /// Plan 6.2: an account refused for a UTC day has every order it booked by the end of that day (plus
  /// DAY_EDGE_SLACK_MS) dropped. Decided here, where refusals are written and with no await before the caller acts, so no
  /// market's read, clock or delay can let such an order through (Codex MATCHER R7 F2). Covers today's refusals too.
  private isExcluded(r: Rec): boolean {
    return this.d.sql
      .exec<{ utc_day: string }>(`SELECT utc_day FROM refused_accounts WHERE maker = ?`, r.order.maker)
      .toArray()
      .some((x) => r.bookedAt < Date.parse(`${x.utc_day}T00:00:00Z`) + 86_400_000 + DAY_EDGE_SLACK_MS);
  }

  /// Counts one failure against `maker` for the UTC day; true when the account is now refused for the rest of it.
  private count(maker: Hex, kind: 'badsig' | 'other', reason: string): boolean {
    const day = this.today();
    this.d.sql.exec(`INSERT INTO failures (maker, utc_day, n) VALUES (?, ?, 1) ON CONFLICT(maker, utc_day) DO UPDATE SET n = n + 1`, maker, day);
    const n = Number(this.d.sql.exec<{ n: number }>(`SELECT n FROM failures WHERE maker = ? AND utc_day = ?`, maker, day).one().n);
    if (n < (kind === 'badsig' ? REFUSE_AT_BADSIG : REFUSE_AT_OTHER)) return false;
    this.d.sql.exec(`INSERT OR IGNORE INTO refused_accounts (maker, utc_day, reason, at) VALUES (?, ?, ?, ?)`, maker, day, reason, this.d.now());
    this.d.alert('account_refused', `${maker} is refused for ${day}: ${reason}`);
    return true;
  }

  /// A block at which the call reverts `Overfill(hash)`: the receipt's block for a sent call, else the head block, where
  /// the simulation is run again pinned to it. Null when neither can be shown (the order is kept and the match goes back).
  private async overfillBlock(hash: Hex, ctx: { sent: boolean; data: Hex; from?: Hex; block?: bigint | null }): Promise<bigint | null> {
    if (ctx.sent) return ctx.block ?? null;
    if (!ctx.from) return null;
    const head = await blockNumber(this.d.chain);
    const t = parseTrace(await traceCall(this.d.chain, ctx.from, ctx.data, `0x${head.toString(16)}`));
    const r = t ? topRevert(t) : null;
    const a0 = r?.args[0];
    return r?.name === 'Overfill' && typeof a0 === 'string' && a0.toLowerCase() === hash ? head : null;
  }

  private async onRevert(p: WireProposal, rev: RevertInfo, ctx: { sent: boolean; data: Hex; dropped: { hash: Hex; reason: string }[]; trace?: CallFrame; from?: Hex; block?: bigint | null }) {
    const dropped = [...ctx.dropped];
    const refusedMakers: Hex[] = [];
    // The order hash of the named bytes32 errors; anything else (a Panic's uint256, no argument) is no hash, and the
    // revert goes on to its row or to the unknown-revert stop (adversary R30: a Panic threw here and wedged the settler).
    const a0 = rev.args[0];
    const hash = typeof a0 === 'string' && /^0x[0-9a-fA-F]{64}$/.test(a0) ? (a0.toLowerCase() as Hex) : undefined;
    const drop = (h: Hex | undefined, reason: string, counted?: 'badsig' | 'other') => {
      if (!h) return;
      dropped.push({ hash: h, reason });
      const rec = this.owner(p, h);
      if (rec && counted && ctx.sent && this.count(rec.order.maker, counted, `${rev.name ?? 'revert'}`)) refusedMakers.push(rec.order.maker);
    };
    const done = (extra: Partial<Outcome> = {}) => this.finish(p, { dropped, ...(refusedMakers.length ? { refusedMakers } : {}), ...extra });
    const abandon = (why: string) => {
      this.d.alert('match_abandoned', `${rev.name ?? 'unknown revert'}: ${why}`);
      return done();
    };
    const name = rev.name;
    // A party's cash, shares, position or role can change either way, so a simulation answered by a node behind the
    // latest block can show an order unfunded or refused that is not (adversary R44, the class of R43's nonce drop). A
    // simulated drop for those reasons stands only when an earlier simulation within SIM_CONFIRM_MS showed the same
    // revert for the same order; the first time, the parties go back and a later tick tries again. A mined revert stands.
    const confirmed = (h: Hex | undefined): boolean => ctx.sent || !h || this.secondSighting(h, name ?? 'revert');

    // Out of gas, or InsufficientGas, in a SENT transaction: rules 1 to 5 (plan 6.2).
    // (a sent revert always has its trace here: with none, onReceipt has already stopped the market)
    if (ctx.sent && rev.outOfGas && ctx.trace) return this.onOutOfGas(p, dropped, ctx.trace);

    switch (name) {
      case 'NotOperator':
        this.alertOnce('not_operator', 'the exchange says the sending key is not an operator; nothing is sent until a deploy gives it one');
        return done();
      case 'Paused':
        this.alertOnce('held_paused', 'the exchange is paused; every market is held');
        return done();
      case 'TradingClosed':
        // A node that has not seen the market's creation reverts TradingClosed too (its stored close is 0). While the
        // proposal's close is still ahead, a simulation alone closes nothing: the parties go back, and a real early close
        // reaches the book through the market's own marketOf read (adversary R49). A mined revert, or a close passed, does.
        if (!ctx.sent && p.tradingClose !== undefined && BigInt(p.tradingClose) > BigInt(Math.floor(this.d.now() / 1000))) return done();
        return done({ closed: true });
      case 'InsufficientGas': {
        // In the simulation: hold, and look again next tick; alert on the third in a row.
        const n = Number(this.meta('insufficient_gas_streak') ?? 0) + 1;
        this.setMeta('insufficient_gas_streak', String(n));
        if (n === 3) this.d.alert('insufficient_gas_streak', `${n} simulations in a row ended in InsufficientGas`);
        return this.finish(p, dropped.length ? { dropped } : {});
      }
      case 'NonceMismatch': {
        // A simulation answered by a node behind the latest block can show the maker's older nonce (adversary R43). Plan
        // 6.2 drops for a nonce bump, so the order is dropped only once a read at the latest block shows the maker's nonce
        // above the order's (nonces only grow, so a lagging read can only keep it); otherwise, or unreadable, the parties
        // go back and the match is tried again. A mined revert stands as it is.
        const rec = hash ? this.owner(p, hash) : undefined;
        if (!ctx.sent && rec) {
          const now = await readMakerNonce(this.d.chain, rec.order.maker).catch(() => null);
          if (now === null || now <= BigInt(rec.order.nonce)) return done();
        }
        drop(hash, 'nonce');
        return done();
      }
      case 'OrderCancelled':
        drop(hash, 'cancelled');
        return done();
      case 'Overfill': {
        // After the settler lost its storage, the market's book can be behind the chain: a fill settled and its outcome
        // never came, so the match asks for more than the order has left. Dropping on that word would delete an order
        // with a valid remainder (Codex MATCHER R11, suspicion 4). The order's fill is read from the chain first. A
        // remainder is valid when it is zero-free and not 1 to 9 shares (plan 2: no fill leaves 1 to 9 shares); the market
        // moves its book to the chain's fill (`reconcile`) and keeps the order, or drops it when the book was not behind.
        // Cancelled, filled or an invalid remainder: dropped as the table says. An unreadable chain keeps the order.
        // A simulated Overfill stands only on its second sighting, like every drop for state a lagging node can show
        // wrongly (R44, R46): the market deletes the order on the chain read below when its book is not behind it, so one
        // stale answer must not decide that (adversary on 943ef9d, suspicion). A sent revert is a mined fact.
        if (!confirmed(hash)) return done();
        const rec = hash ? this.owner(p, hash) : undefined;
        if (!hash || !rec) {
          drop(hash, 'overfill');
          this.d.alert('match_order_dropped', `${name} ${hash ?? '(no hash)'}: a matcher error; the order is dropped`);
          return done();
        }
        // The fill is read at a block where this Overfill is seen: a sent revert's own block, or a block the simulation is
        // run again at, pinned. There the revert means the match asked for more than the fill read leaves, so a fill equal
        // to the market's book shows the book's own remainder was passed (a matcher error), whatever block it is; a read
        // from a node behind the book shows less than the book, which the market keeps (Codex MATCHER R12 F1).
        const at = await this.overfillBlock(hash, ctx).catch(() => null);
        let c: { filled: bigint; cancelled: boolean } | undefined;
        try {
          c = at === null ? undefined : (await readOrderStates(this.d.chain, [hash], 1, `0x${at.toString(16)}`)).get(hash);
        } catch {
          c = undefined;
        }
        if (!c) {
          this.alertOnce('overfill_unverified', 'a match reverted Overfill and the order could not be read from the chain; the order is kept and the match goes back');
          return done();
        }
        const left = BigInt(rec.order.size) - c.filled;
        if (c.cancelled || left < MIN_RESTING_SIZE) {
          drop(hash, 'overfill');
          this.d.alert('match_order_dropped', `${name} ${hash}: a matcher error; the order is dropped`);
          return done();
        }
        this.alertOnce('overfill_reconciled', `a match reverted Overfill for ${hash}; the chain shows ${c.filled} filled with a valid remainder, so the book is moved to it`);
        return done({ reconcile: [{ hash, filled: c.filled.toString() }] });
      }
      case 'Expired':
      case 'PartyRefused':
        if (name === 'PartyRefused' && !confirmed(hash)) return done();
        // plan 6.2: drops that order and alerts (a matcher error; adversary R31)
        drop(hash, name.toLowerCase());
        this.d.alert('match_order_dropped', `${name} ${hash ?? '(no hash)'}: a matcher error; the order is dropped`);
        return done();
      case 'SelfMatch':
      case 'PriceNotCrossed':
      case 'WrongKind':
        return abandon('a matcher error; the match is abandoned');
      case 'BadMakerCount':
      case 'LengthMismatch':
      case 'BadSignatureLength':
      case 'FillMismatch':
      case 'SetPriceSum':
      case 'BadOrderField':
      case 'MarketMismatch':
        return abandon('a matcher or settler bug; a person looks at it');
      case 'BadSignature': {
        // Blame comes from bytes, never from an eth_call: the pair at that hash in the calldata that was
        // simulated or mined must equal the stored record, byte for byte.
        const rec = hash ? this.owner(p, hash) : undefined;
        if (!rec || !hash || !this.pairEquals(ctx.data, hash, rec)) {
          this.d.alert('bad_signature_mismatch', 'the pair in the call differs from the stored record (a settler bug); the market stops');
          return this.finish(p, { stopMarket: 'BadSignature with a pair that differs from the stored record', dropped });
        }
        if (!confirmed(hash)) return done();
        drop(hash, 'bad_signature', 'badsig');
        return done();
      }
      case 'InsufficientCash':
      case 'InsufficientShares':
      case 'PositionCap':
        if (!confirmed(hash)) return done();
        drop(hash, name === 'PositionCap' ? 'position_cap' : name === 'InsufficientCash' ? 'insufficient_cash' : 'insufficient_shares', 'other');
        return done();
      default:
        // Not a row of the table (a panic, an empty revert, another error): stop and look.
        this.d.alert('unknown_revert', `${name ?? 'no decodable error'}; the market stops`);
        return this.finish(p, { stopMarket: `an unrecognised revert (${name ?? 'none'})`, dropped });
    }
  }

  /// Plan 6.2 rules 1 to 5. Only a party whose sent check frame ran code outside the allowlist is blamed, and only
  /// once gate G-T has passed; anything else stops the market and nothing is dropped, counted or re-sent.
  private onOutOfGas(p: WireProposal, dropped: { hash: Hex; reason: string }[], trace: CallFrame) {
    const stop = (why: string) => {
      this.d.alert('out_of_gas_unattributed', why);
      return this.finish(p, { stopMarket: why, dropped });
    };
    if (!this.d.gateGt) return stop('a sent transaction ran out of gas; gate G-T has not passed, so no party is blamed automatically');
    return this.blame(p, dropped, trace, stop);
  }

  private async blame(p: WireProposal, dropped: { hash: Hex; reason: string }[], trace: CallFrame, stop: (why: string) => void) {
    const contract = await this.contractParties(p);
    const frames = checkFrames(trace, this.d.chain.exchange, contract.map((r) => r.order.maker));
    const blamed = contract.filter((r) => {
      const f = frames.get(r.order.maker);
      return f !== undefined && outsiders(f, r.order.maker).length > 0;
    });
    if (blamed.length === 0) return stop('a sent transaction ran out of gas and no party\'s check frame ran code outside the allowlist');
    const refusedMakers: Hex[] = [];
    for (const r of blamed) {
      dropped.push({ hash: r.hash, reason: 'out_of_gas_blame' });
      if (this.count(r.order.maker, 'badsig', 'out of gas in a sent transaction')) refusedMakers.push(r.order.maker);
    }
    this.finish(p, { dropped, refusedMakers });
  }

  private pairEquals(data: Hex, hash: Hex, rec: Rec): boolean {
    const m = decodeMatch(data);
    if (!m) return false;
    const pairs = [
      { o: m.taker, s: m.takerSig },
      ...m.makers.map((o, i) => ({ o, s: m.makerSigs[i] })),
    ].filter((x) => orderHash(x.o, this.d.chain) === hash);
    if (pairs.length === 0) return false;
    const want = toTuple(rec.order);
    return pairs.every((x) => x.s.toLowerCase() === rec.signature.toLowerCase() && (Object.keys(want) as (keyof typeof want)[]).every((k) => (k === 'maker' ? String(x.o.maker).toLowerCase() === want.maker : x.o[k] === want[k])));
  }
}
