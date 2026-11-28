// The book's storage: one SQLite table in the market Durable Object. An order and its signature are ONE row
// (plan 6.2 step 4: "stored as one record and never separately"); the signature column is NOT NULL and has a
// length check, so a row without one cannot exist.
import { ALERTS_TABLE } from './alerts';
import type { Hex } from 'viem';
import { DAY_EDGE_SLACK_MS, REFUSED_DROP_KEEP_MS } from './config';
import type { OrderTuple } from './abi';

export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS orders (
     seq INTEGER PRIMARY KEY AUTOINCREMENT,
     hash TEXT NOT NULL UNIQUE,
     maker TEXT NOT NULL,
     salt TEXT NOT NULL,
     market_id TEXT NOT NULL,
     option INTEGER NOT NULL,
     is_buy INTEGER NOT NULL,
     price INTEGER NOT NULL,
     size TEXT NOT NULL,
     expiration INTEGER NOT NULL,
     nonce TEXT NOT NULL,
     signature TEXT NOT NULL CHECK (length(signature) >= 4),
     fee TEXT NOT NULL,
     filled TEXT NOT NULL DEFAULT '0',
     created_at INTEGER NOT NULL,
     in_flight INTEGER NOT NULL DEFAULT 0,
     refused INTEGER NOT NULL DEFAULT 0,
     remove_at_release INTEGER NOT NULL DEFAULT 0,
      -- 1: this booking may have a match it has not had its turn for: new, its last search found a match that was not
      -- handed off, or an older or the same booking came back on the book since (wakeFrom); every pass tries waiting
      -- bookings as takers in arrival order (adversary R29)
      waiting INTEGER NOT NULL DEFAULT 0,
      -- 1 when the signature recovers the maker itself (the contract's step 1): no order signer, owner or wallet code can
      -- change its verdict, so an OrderSignerSet log never re-checks it (adversary on 73fdca8). 0 = re-check it.
      self_signed INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE INDEX IF NOT EXISTS orders_maker ON orders (maker)`,
  // Bookings removed because their account is excluded, by `seq` (one booking; never reused). Intake answers from it
  // whenever and however the removal happened while it ran (Codex MATCHER R8 F2, F3); pruned by age in the tick.
  `CREATE TABLE IF NOT EXISTS refused_drops (seq INTEGER PRIMARY KEY, at INTEGER NOT NULL)`,
  // Each order's total fill as outcomes last reported it, by hash: an intake of the same signed order that read the
  // chain before that fill settled books it with this fill, or refuses it when filled whole, never with the old fill
  // (adversary R27: a whole fill; R28: a part fill whose booking was then removed). Pruned by age in the tick; an intake
  // that starts later reads the fill from the chain.
  `CREATE TABLE IF NOT EXISTS order_fills (hash TEXT PRIMARY KEY, filled TEXT NOT NULL, at INTEGER NOT NULL)`,
  // Hashes cancelled through the off-chain cancel, refused at intake until `until_s` (adversary R33). Pruned in the tick.
  `CREATE TABLE IF NOT EXISTS cancelled_orders (hash TEXT PRIMARY KEY, until_s INTEGER NOT NULL)`,
  // The highest outcome id applied, per settler storage epoch: one row per epoch, not one per outcome (adversary R37).
  `CREATE TABLE IF NOT EXISTS outcomes_seen (epoch TEXT PRIMARY KEY, n INTEGER NOT NULL)`,
  ALERTS_TABLE,
];

export function migrate(sql: SqlStorage): void {
  for (const s of SCHEMA) sql.exec(s);
}

/// A booked order: the signed fields, the signature that goes with them, and what is left of it.
export interface BookOrder extends OrderTuple {
  seq: number;
  hash: Hex;
  signature: Hex;
  /// feeOf(size, price) read at intake, for a buy; 0 for a sell.
  fee: bigint;
  filled: bigint;
  remaining: bigint;
  createdAt: number;
  /// In a proposal the settler accepted and has not yet reported on (survives a restart).
  inFlight: boolean;
  /// see the `waiting` column
  waiting: boolean;
}

type Row = {
  seq: number;
  hash: string;
  maker: string;
  salt: string;
  market_id: string;
  option: number;
  is_buy: number;
  price: number;
  size: string;
  expiration: number;
  nonce: string;
  signature: string;
  fee: string;
  filled: string;
  created_at: number;
  in_flight: number;
  waiting: number;
};

function fromRow(r: Row): BookOrder {
  const size = BigInt(r.size);
  const filled = BigInt(r.filled);
  return {
    seq: r.seq,
    hash: r.hash as Hex,
    maker: r.maker as Hex,
    salt: BigInt(r.salt),
    marketId: BigInt(r.market_id),
    option: r.option,
    isBuy: r.is_buy === 1,
    price: r.price,
    size,
    expiration: BigInt(r.expiration),
    nonce: BigInt(r.nonce),
    signature: r.signature as Hex,
    fee: BigInt(r.fee),
    filled,
    remaining: size - filled,
    createdAt: r.created_at,
    inFlight: r.in_flight !== 0,
    waiting: r.waiting !== 0,
  };
}

export function allOrders(sql: SqlStorage): BookOrder[] {
  return sql.exec<Row>(`SELECT * FROM orders ORDER BY seq ASC`).toArray().map(fromRow);
}

/// The book feed's orders: a booking flagged to go at release (cancelled, expired, nonce-bumped or refused while in
/// flight) can never be proposed again, so it is not shown (adversary R22).
export function feedOrders(sql: SqlStorage): BookOrder[] {
  return sql.exec<Row>(`SELECT * FROM orders WHERE remove_at_release = 0 AND refused = 0 ORDER BY seq ASC`).toArray().map(fromRow);
}

export function getOrder(sql: SqlStorage, hash: Hex): BookOrder | null {
  const r = sql.exec<Row>(`SELECT * FROM orders WHERE hash = ?`, hash).toArray()[0];
  return r ? fromRow(r) : null;
}

export function countOrders(sql: SqlStorage): number {
  return Number(sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM orders`).one().n);
}

export function openCount(sql: SqlStorage, maker: Hex): number {
  return Number(sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM orders WHERE maker = ?`, maker).one().n);
}

export function insertOrder(sql: SqlStorage, o: OrderTuple, hash: Hex, signature: Hex, fee: bigint, filled: bigint, now: number, waiting = false, selfSigned = false): void {
  sql.exec(
    `INSERT INTO orders (hash, maker, salt, market_id, option, is_buy, price, size, expiration, nonce, signature, fee, filled, created_at, waiting, self_signed)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    hash,
    o.maker,
    o.salt.toString(),
    o.marketId.toString(),
    o.option,
    o.isBuy ? 1 : 0,
    o.price,
    o.size.toString(),
    Number(o.expiration),
    o.nonce.toString(),
    signature,
    fee.toString(),
    filled.toString(),
    now,
    waiting ? 1 : 0,
    selfSigned ? 1 : 0,
  );
}

/// Removes the bookings matching `where`, except that a booking in flight is only flagged and goes when its match
/// reports or its mark is released (releaseInFlight). Removing it earlier would free its hash for a new booking of the
/// same signed order, and the late outcome, which names orders by hash, would act on that new booking (adversary R20,
/// R21). Every removal outside an outcome goes through here: off-chain and on-chain cancels, nonce bumps, expiry.
function removeWhere(sql: SqlStorage, where: string, ...args: (string | number)[]): { removed: number; atRelease: number } {
  const atRelease = sql.exec(`UPDATE orders SET remove_at_release = 1 WHERE (${where}) AND in_flight > 0`, ...args).rowsWritten;
  const removed = sql.exec(`DELETE FROM orders WHERE (${where}) AND in_flight = 0`, ...args).rowsWritten;
  return { removed, atRelease };
}

/// Plan 6.2 off-chain cancel (and an on-chain `OrderCancelled` log): see removeWhere.
export function cancelOrder(sql: SqlStorage, hash: Hex): 'removed' | 'at_release' | 'absent' {
  const r = removeWhere(sql, 'hash = ?', hash);
  return r.atRelease > 0 ? 'at_release' : r.removed > 0 ? 'removed' : 'absent';
}

/// Plan 6.2 off-chain cancel: the hash stays refused at intake until the order would expire anyway, so a re-sent copy of
/// the same signed order is never booked again (adversary R33). Call before cancelOrder, which removes the row. A hash
/// not on the book is kept long enough for an intake of it already running to see it.
export function recordCancel(sql: SqlStorage, hash: Hex, nowS: number): void {
  const row = sql.exec<{ e: number }>(`SELECT expiration AS e FROM orders WHERE hash = ?`, hash).toArray()[0];
  const until = row ? row.e : nowS + REFUSED_DROP_KEEP_MS / 1000;
  sql.exec(`INSERT INTO cancelled_orders (hash, until_s) VALUES (?, ?) ON CONFLICT (hash) DO UPDATE SET until_s = MAX(until_s, excluded.until_s)`, hash, until);
}

/// Immediate: only for an outcome, which reports on the bookings of its own match.
export function deleteByHash(sql: SqlStorage, hash: Hex): boolean {
  const c = sql.exec(`DELETE FROM orders WHERE hash = ?`, hash);
  return c.rowsWritten > 0;
}

/// Plan 6.2 "Cancels made on chain": a nonce bump drops every order of that maker below the new nonce.
export function deleteBelowNonce(sql: SqlStorage, maker: Hex, newNonce: bigint): number {
  let n = 0;
  for (const r of sql.exec<{ hash: string; nonce: string }>(`SELECT hash, nonce FROM orders WHERE maker = ?`, maker).toArray()) {
    if (BigInt(r.nonce) < newNonce) n += removeWhere(sql, 'hash = ?', r.hash).removed;
  }
  return n;
}

export function deleteExpired(sql: SqlStorage, nowSeconds: number): number {
  return removeWhere(sql, 'expiration <= ?', nowSeconds).removed;
}

/// What this market's resting orders of `maker` have reserved (plan 6.2 step 3, the scope as written: per market
/// Durable Object; cash is shared by all markets, so it is NOT reserved across them).
export function reservations(orders: BookOrder[], maker: Hex, option: number): { cash: bigint; shares: bigint } {
  let cash = 0n;
  let shares = 0n;
  for (const o of orders) {
    if (o.maker !== maker) continue;
    if (o.isBuy) cash += buyCost(o.remaining, o.price, o.fee, o.size);
    else if (o.option === option) shares += o.remaining;
  }
  return { cash, shares };
}

/// Cash a buy of `qty` base units at `price` cents needs: qty x price / 100 (exact, since qty is a multiple of
/// 10^4), plus the fee scaled to the quantity, rounded up.
export function buyCost(qty: bigint, price: number, feeForSize: bigint, size: bigint): bigint {
  const fee = size === 0n ? 0n : (feeForSize * qty + size - 1n) / size;
  return (qty * BigInt(price)) / 100n + fee;
}

export function getMeta(sql: SqlStorage, k: string): string | null {
  const r = sql.exec<{ v: string }>(`SELECT v FROM meta WHERE k = ?`, k).toArray()[0];
  return r ? r.v : null;
}

export function setMeta(sql: SqlStorage, k: string, v: string): void {
  sql.exec(`INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`, k, v);
}

export function delMeta(sql: SqlStorage, k: string): void {
  sql.exec(`DELETE FROM meta WHERE k = ?`, k);
}

/// The mark holds the time it was set (ms), so a mark the settler never heard of can be found and released.
export function markInFlight(sql: SqlStorage, hashes: Hex[], nowMs: number): void {
  for (const h of hashes) sql.exec(`UPDATE orders SET in_flight = ? WHERE hash = ?`, Math.max(1, nowMs), h);
}

export function marksOlderThan(sql: SqlStorage, beforeMs: number): Hex[] {
  return sql.exec<{ hash: Hex }>(`SELECT hash FROM orders WHERE in_flight > 0 AND in_flight < ?`, beforeMs).toArray().map((r) => r.hash);
}

export function releaseInFlight(sql: SqlStorage, hashes: Hex[], now: number): void {
  for (const h of hashes) {
    // flagged by dropRefused while in flight: dropped as refused once released
    recordRefused(sql, sql.exec<{ seq: number }>(`DELETE FROM orders WHERE hash = ? AND refused = 1 RETURNING seq`, h).toArray(), now);
    // cancelled or expired while in flight: removed now its match is over (removeWhere)
    sql.exec(`DELETE FROM orders WHERE hash = ? AND remove_at_release = 1`, h);
    const back = sql.exec<{ seq: number }>(`UPDATE orders SET in_flight = 0 WHERE hash = ? RETURNING seq`, h).toArray()[0];
    if (back) wakeFrom(sql, back.seq);
  }
}

/// A booking back on the book (released from a match, or part filled) can cross every NEWER booking, including ones
/// searched while it was in flight that found nothing: all of them are waiting again, so each takes its turn in arrival
/// order before any later order can take ahead of it or take it as a maker (adversary R29).
/// Also counts each return in meta `book_back`: a pass that read the book before one hands off nothing (Codex MATCHER
/// R10 F1).
export function wakeFrom(sql: SqlStorage, seq: number): void {
  sql.exec(`UPDATE orders SET waiting = 1 WHERE seq >= ?`, seq);
  sql.exec(`INSERT INTO meta (k, v) VALUES ('book_back', '1') ON CONFLICT (k) DO UPDATE SET v = CAST(v AS INTEGER) + 1`);
}

/// Records bookings removed as refused (see refused_drops).
export function recordRefused(sql: SqlStorage, rows: { seq: number }[], now: number): void {
  for (const r of rows) sql.exec(`INSERT OR REPLACE INTO refused_drops (seq, at) VALUES (?, ?)`, r.seq, now);
}

/// A settled fill. What is left stays booked and matchable, however small: it is dropped only when it is filled,
/// expires, is cancelled or is refused (never for its size; intake's 10-share rule is for NEW orders only).
export function applyFill(sql: SqlStorage, hash: Hex, fill: bigint, now: number): void {
  const o = getOrder(sql, hash);
  if (!o) return;
  const filled = o.filled + fill;
  sql.exec(`INSERT OR REPLACE INTO order_fills (hash, filled, at) VALUES (?, ?, ?)`, hash, filled.toString(), now);
  if (filled >= o.size) sql.exec(`DELETE FROM orders WHERE hash = ?`, hash);
  else {
    sql.exec(`UPDATE orders SET filled = ? WHERE hash = ?`, filled.toString(), hash);
    wakeFrom(sql, o.seq);
  }
}

/// Plan 6.2: an account refused for a UTC day has the orders it had booked by the end of that day dropped as refused,
/// in every market (Codex MATCHER R6 F1). `refusals` are the settler's rows since the market's last good read (so a day
/// turn while the settler is unreadable loses nothing, adversary R14). An order in flight is flagged instead and goes
/// when its mark is released (releaseInFlight), whatever the day by then. Every removal is recorded in refused_drops.
export function dropRefused(sql: SqlStorage, refusals: { maker: Hex; day: string }[], now: number): void {
  for (const { maker, day } of refusals) {
    const end = Date.parse(`${day}T00:00:00Z`) + 86_400_000 + DAY_EDGE_SLACK_MS;
    const m = maker.toLowerCase();
    recordRefused(sql, sql.exec<{ seq: number }>(`DELETE FROM orders WHERE maker = ? AND created_at < ? AND in_flight = 0 RETURNING seq`, m, end).toArray(), now);
    sql.exec(`UPDATE orders SET refused = 1 WHERE maker = ? AND created_at < ? AND in_flight > 0`, m, end);
  }
}

export function deleteAll(sql: SqlStorage): number {
  return sql.exec(`DELETE FROM orders`).rowsWritten;
}
