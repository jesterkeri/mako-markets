// Plan 6.2 "Cancels made on chain", r31 d2 to d4: an `OrderSignerSet` log names an account whose resting orders are
// checked again as intake checks them (planSignature, then the exchange's own check), against the current state at the
// latest block and never the log's `signer`. A check that errors keeps the order and the account stays queued; the queue
// is in the book's own storage (meta `signer_pending`), so it outlives the cursor that has already moved past the log.
import type { Hex } from 'viem';
import type { Alert } from './alerts';
import { encodeCall, decodeResult, type OrderTuple } from './abi';
import { allOrders, cancelOrder, delMeta, getMeta, setMeta, type BookOrder } from './book';
import { ChainError, multicall, type ChainCtx } from './chain';
import { SIGNER_ACCOUNTS_PER_TICK } from './config';
import { planSignature, type WalletMemo } from './intake';

const KEY = 'signer_pending';
const ADDR = /^0x[0-9a-f]{40}$/;

const readQueue = (sql: SqlStorage): Hex[] => (getMeta(sql, KEY) ?? '').split(',').filter((a): a is Hex => ADDR.test(a));

function writeQueue(sql: SqlStorage, accounts: Hex[]): void {
  if (accounts.length === 0) delMeta(sql, KEY);
  else setMeta(sql, KEY, accounts.join(','));
}

/// Queues the accounts that have a resting order now whose verdict the chain can change (an order booked later is judged by its own intake, on a state
/// that includes the log: intake starts the cursor at the block it read before its check).
export function queueSignerAccounts(sql: SqlStorage, accounts: Iterable<Hex>): void {
  const queue = readQueue(sql);
  for (const a of accounts) {
    if (queue.includes(a)) continue;
    // Only an order an order signer, owner or wallet code decides: a self-signed one keeps its verdict (book.ts).
    if (sql.exec(`SELECT 1 FROM orders WHERE maker = ? AND self_signed = 0 LIMIT 1`, a).toArray().length > 0) queue.push(a);
  }
  writeQueue(sql, queue);
}

export function clearSignerQueue(sql: SqlStorage): void {
  delMeta(sql, KEY);
}

const tuple = (o: BookOrder): OrderTuple => ({ salt: o.salt, maker: o.maker, marketId: o.marketId, option: o.option, isBuy: o.isBuy, price: o.price, size: o.size, expiration: o.expiration, nonce: o.nonce });

/// The orders of one account that fail intake's check now, and whether any check errored (those orders are kept).
async function failing(chain: ChainCtx & { verify(): Promise<void> }, orders: BookOrder[]): Promise<{ drop: Hex[]; errored: boolean }> {
  const memo: WalletMemo = {};
  const drop: Hex[] = [];
  const views: BookOrder[] = [];
  for (const o of orders) {
    const plan = await planSignature({ chain, verifyChain: chain.verify }, o, o.hash, o.signature, memo);
    if (plan.refusal) drop.push(o.hash);
    else if (plan.view) views.push(o);
  }
  if (views.length === 0) return { drop, errored: false };
  // The exchange's own check for every such order of the account, in one read. Each may fail on its own; a failure is an
  // error, never an answer.
  const res = await multicall(chain, views.map((o) => ({ target: chain.exchange, data: encodeCall('isValidOrderSignature', [tuple(o), o.signature]) })));
  let errored = false;
  res.forEach((r, i) => {
    if (!r.success) {
      errored = true;
      return;
    }
    try {
      if (decodeResult('isValidOrderSignature', r.returnData) === false) drop.push(views[i].hash);
    } catch {
      errored = true;
    }
  });
  return { drop, errored };
}

/// One tick's share of the queue: at most SIGNER_ACCOUNTS_PER_TICK accounts, each once. Orders that fail go through
/// cancelOrder (an order in flight is flagged and goes at release). An account whose check errored is queued again
/// behind the others.
export async function recheckSigners(sql: SqlStorage, chain: ChainCtx & { verify(): Promise<void> }, alert: Alert): Promise<void> {
  const queue = readQueue(sql);
  if (queue.length === 0) return;
  const retry: Hex[] = [];
  for (const account of queue.slice(0, SIGNER_ACCOUNTS_PER_TICK)) {
    const orders = allOrders(sql).filter((o) => o.maker === account);
    if (orders.length === 0) continue;
    try {
      const r = await failing(chain, orders);
      for (const hash of r.drop) cancelOrder(sql, hash);
      if (r.errored) {
        retry.push(account);
        alert('signer_recheck_failed', 'an order-signer re-check did not answer; its orders are kept and checked again next tick');
      }
    } catch (err) {
      retry.push(account);
      alert('signer_recheck_failed', err instanceof ChainError ? `${err.method} ${err.kind}` : 'error');
    }
  }
  writeQueue(sql, [...queue.slice(SIGNER_ACCOUNTS_PER_TICK), ...retry]);
}
