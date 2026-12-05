// What the settler reports back to a market object about a proposal it accepted (plan 6.2: "Report back").
// Fills are applied, orders are dropped with a reason, in-flight marks are released, and a market may be stopped.
import type { Hex } from 'viem';
import { applyFill, deleteAll, deleteBelowNonce, deleteByHash, getOrder, recordRefused, releaseInFlight, setMeta } from './book';
import type { Alert } from './alerts';

export interface Outcome {
  /// `<settler storage epoch>-<outbox id>`. A retried delivery carries the same id; the market applies each id once.
  id: string;
  /// Fills that settled on chain.
  applied?: { hash: Hex; fill: string }[];
  /// Orders to remove, with the reason (`nonce` also removes the maker's older-nonce orders).
  dropped?: { hash: Hex; reason: string }[];
  /// Orders the chain shows filled to `filled` (a total, in base units) that a match reverted `Overfill` for, with a valid
  /// remainder left (Codex MATCHER R11, suspicion 4). A book BEHIND that total (settler storage was lost after a fill
  /// settled) moves to it and keeps the order; a book not behind it had a real matcher error, and the order is dropped.
  reconcile?: { hash: Hex; filled: string }[];
  /// Accounts the settlement refused for the UTC day. Reported by the settler; the market neither parses nor applies it: every market drops refused accounts' orders
  /// from the settler's dated rows (syncRefusals), scoped to the refusal's day. Applying it here would also delete an
  /// order booked after that day when the outcome is delivered late (adversary R16), and a malformed value would block
  /// the outcome's delivery (adversary R17).
  refusedMakers?: Hex[];
  /// TradingClosed: every order of this market is removed as closed.
  closed?: boolean;
  /// No party could be blamed, or no trace could be read: matching in this market stops until a person restarts it.
  stopMarket?: string;
  /// The in-flight marks to release (always the whole proposal).
  release: Hex[];
}

const HEX32 = /^0x[0-9a-f]{64}$/;

/// Parses the body the settler sends; anything off is refused whole.
export function parseOutcome(b: unknown): Outcome | null {
  if (typeof b !== 'object' || b === null) return null;
  const o = b as Record<string, unknown>;
  const hashes = (v: unknown): Hex[] | null => (Array.isArray(v) && v.every((x) => typeof x === 'string' && HEX32.test(x)) ? (v as Hex[]) : null);
  const release = hashes(o.release);
  if (!release) return null;
  if (typeof o.id !== 'string' || !/^[0-9a-f]{32}-[1-9][0-9]{0,14}$/.test(o.id)) return null;
  const out: Outcome = { id: o.id, release };
  if (o.applied !== undefined) {
    if (!Array.isArray(o.applied)) return null;
    out.applied = [];
    for (const a of o.applied as { hash?: unknown; fill?: unknown }[]) {
      if (typeof a?.hash !== 'string' || !HEX32.test(a.hash) || typeof a.fill !== 'string' || !/^[1-9][0-9]*$/.test(a.fill)) return null;
      out.applied.push({ hash: a.hash as Hex, fill: a.fill });
    }
  }
  if (o.dropped !== undefined) {
    if (!Array.isArray(o.dropped)) return null;
    out.dropped = [];
    for (const d of o.dropped as { hash?: unknown; reason?: unknown }[]) {
      if (typeof d?.hash !== 'string' || !HEX32.test(d.hash) || typeof d.reason !== 'string') return null;
      out.dropped.push({ hash: d.hash as Hex, reason: d.reason.slice(0, 60) });
    }
  }
  if (o.reconcile !== undefined) {
    if (!Array.isArray(o.reconcile)) return null;
    out.reconcile = [];
    for (const a of o.reconcile as { hash?: unknown; filled?: unknown }[]) {
      if (typeof a?.hash !== 'string' || !HEX32.test(a.hash) || typeof a.filled !== 'string' || !/^(0|[1-9][0-9]*)$/.test(a.filled)) return null;
      out.reconcile.push({ hash: a.hash as Hex, filled: a.filled });
    }
  }
  if (o.closed !== undefined) out.closed = o.closed === true;
  if (typeof o.stopMarket === 'string') out.stopMarket = o.stopMarket.slice(0, 120);
  return out;
}

export function applyOutcome(sql: SqlStorage, o: Outcome, alert: Alert, now: number): void {
  // Applied once, in the same synchronous block as the changes. A market's outcomes arrive in outbox-id order within an
  // epoch, one at a time: the settler takes no proposal from a market whose last outcome is undelivered (settle.ts
  // submit, outcome_undelivered), so a retry repeats only the newest id. An id at or below the highest applied for its
  // epoch is therefore a repeat, and one row per epoch replaces one row per outcome, which grew by one per hold tick
  // for as long as a hold lasted (adversary R37).
  const [epoch, n] = o.id.split('-');
  if (sql.exec(`INSERT INTO outcomes_seen (epoch, n) VALUES (?, ?) ON CONFLICT (epoch) DO UPDATE SET n = excluded.n WHERE excluded.n > n`, epoch, Number(n)).rowsWritten === 0) return;
  for (const a of o.applied ?? []) applyFill(sql, a.hash, BigInt(a.fill), now);
  for (const c of o.reconcile ?? []) {
    const ord = getOrder(sql, c.hash);
    if (!ord) continue;
    // Read where the Overfill was seen: above the book, the book was behind and moves to it; equal, the match passed the
    // book's own remainder (a matcher error) and the order goes; below, the read came from a node behind the book, so it
    // proves nothing and the order stays (Codex MATCHER R12 F1).
    if (BigInt(c.filled) > ord.filled) applyFill(sql, c.hash, BigInt(c.filled) - ord.filled, now);
    else if (BigInt(c.filled) === ord.filled) deleteByHash(sql, c.hash);
  }
  for (const d of o.dropped ?? []) {
    const ord = getOrder(sql, d.hash);
    deleteByHash(sql, d.hash);
    // the settler dropped it because its account is excluded for a day covering its booking
    if (d.reason === 'refused' && ord) recordRefused(sql, [{ seq: ord.seq }], now);
    // A nonce error means the chain's nonce is above this order's: every order of that maker at or below it is dead.
    if (d.reason === 'nonce' && ord) deleteBelowNonce(sql, ord.maker, ord.nonce + 1n);
  }
  if (o.closed) deleteAll(sql);
  if (o.stopMarket) {
    setMeta(sql, 'stopped', o.stopMarket);
    alert('market_stopped', o.stopMarket);
  }
  releaseInFlight(sql, o.release, now);
}
