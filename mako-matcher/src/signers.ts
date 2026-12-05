// Plan 6.2 "Cancels made on chain", r31 d2 to d4: an `OrderSignerSet` log names an account whose resting orders are
// checked again as intake checks them (planSignature, then the exchange's own check), against the current state at the
// latest block and never the log's `signer`. A check that errors keeps the order and the account stays queued; the queue
// is in the book's own storage (meta `signer_pending`), so it outlives the cursor that has already moved past the log.
import type { Hex } from 'viem';
import { alertEpisode, type Alert } from './alerts';
import { encodeCall, decodeResult, type OrderTuple } from './abi';
import { allOrders, cancelOrder, delMeta, getMeta, getOrder, setMeta, type BookOrder } from './book';
import { ChainError, multicall, type ChainCtx } from './chain';
import { SIGNER_ACCOUNTS_PER_TICK, SIGNER_SWEEP_RECHECK_MS } from './config';
import { SIM_CONFIRM_MS } from './settle';
import { planSignature, type WalletMemo } from './intake';

/// Two queues (adversary advsig4 on cd7758c: with ~1,000 Safe accounts the sweep kept one queue full, so a logged
/// revoke waited behind it and its first sighting aged out before the second look): `signer_pending` holds accounts
/// named by an OrderSignerSet log and every retry, and is served first; `signer_sweep` holds the cancel sweep's
/// background re-checks and gets only the slots the first leaves.
const KEY = 'signer_pending';
const SWEEP_KEY = 'signer_sweep';
/// The accounts put at the front last tick for their second look (adversary advsig6 on fbb8524).
const FRONTED_KEY = 'signer_fronted';
const ADDR = /^0x[0-9a-f]{40}$/;

const readQueue = (sql: SqlStorage, key = KEY): Hex[] => (getMeta(sql, key) ?? '').split(',').filter((a): a is Hex => ADDR.test(a));

function writeQueue(sql: SqlStorage, accounts: Hex[], key = KEY): void {
  if (accounts.length === 0) delMeta(sql, key);
  else setMeta(sql, key, accounts.join(','));
}

const rechecks = (sql: SqlStorage, a: Hex) => sql.exec(`SELECT 1 FROM orders WHERE maker = ? AND self_signed = 0 LIMIT 1`, a).toArray().length > 0;

/// Queues the accounts that have a resting order now whose verdict the chain can change (an order booked later is judged by its own intake, on a state
/// that includes the log: intake starts the cursor at the block it read before its check).
export function queueSignerAccounts(sql: SqlStorage, accounts: Iterable<Hex>): void {
  const queue = readQueue(sql);
  for (const a of accounts) {
    if (queue.includes(a)) continue;
    // Only an order an order signer, owner or wallet code decides: a self-signed one keeps its verdict (book.ts).
    if (rechecks(sql, a)) queue.push(a);
  }
  writeQueue(sql, queue);
}

/// The cancel sweep's share (a revoke whose log a lagging log node never showed): queue only accounts not re-checked
/// within SIGNER_SWEEP_RECHECK_MS. Accounts named by an OrderSignerSet log are queued by queueSignerAccounts directly.
export function queueSweptAccounts(sql: SqlStorage, accounts: Iterable<Hex>, now: number): void {
  const first = readQueue(sql);
  const sweep = readQueue(sql, SWEEP_KEY);
  for (const a of accounts) {
    if (first.includes(a) || sweep.includes(a)) continue;
    const at = getMeta(sql, `signer_checked:${a}`);
    if ((at === null || Number(at) <= now - SIGNER_SWEEP_RECHECK_MS) && rechecks(sql, a)) sweep.push(a);
  }
  writeQueue(sql, sweep, SWEEP_KEY);
}

export function clearSignerQueue(sql: SqlStorage): void {
  delMeta(sql, KEY);
  delMeta(sql, SWEEP_KEY);
}

const tuple = (o: BookOrder): OrderTuple => ({ salt: o.salt, maker: o.maker, marketId: o.marketId, option: o.option, isBuy: o.isBuy, price: o.price, size: o.size, expiration: o.expiration, nonce: o.nonce });

type Verdict = 'pass' | 'fail' | 'error';

/// The verdict of each order of one account against intake's check now: pass, fail, or error (unknown: the order is kept
/// and tried again). Each order has its own verdict, so one order's error says nothing about another's pass.
async function verdicts(chain: ChainCtx & { verify(): Promise<void> }, orders: BookOrder[]): Promise<Map<Hex, Verdict>> {
  const memo: WalletMemo = {};
  const out = new Map<Hex, Verdict>();
  const views: BookOrder[] = [];
  for (const o of orders) {
    const plan = await planSignature({ chain, verifyChain: chain.verify }, o, o.hash, o.signature, memo);
    if (plan.refusal) out.set(o.hash, 'fail');
    else if (plan.view) views.push(o);
    else out.set(o.hash, 'pass');
  }
  if (views.length === 0) return out;
  // The exchange's own check for every such order of the account, in one read. Each may fail on its own; a failure is an
  // error, never an answer.
  const res = await multicall(chain, views.map((o) => ({ target: chain.exchange, data: encodeCall('isValidOrderSignature', [tuple(o), o.signature]) })));
  res.forEach((r, i) => {
    if (!r.success) {
      out.set(views[i].hash, 'error');
      return;
    }
    try {
      out.set(views[i].hash, decodeResult('isValidOrderSignature', r.returnData) === false ? 'fail' : 'pass');
    } catch {
      out.set(views[i].hash, 'error');
    }
  });
  return out;
}

/// A failing check drops an order only on its second sighting, on a later tick (adversary on 5bae408: one answer from
/// a node that has not seen the registration or the Safe's deployment yet dropped a valid order for good; the same rule
/// as the settler's simulated drops, adversary R44/R46). The first sighting is kept in meta `signer_fail:<hash>` (value
/// `<ms>:<booking seq>`) until it ages out after SIM_CONFIRM_MS, and the account is queued again so the second look comes
/// next tick. A check that passes clears it. A sighting belongs to one booking (Codex R1 F2): the same signed order booked
/// again has another `seq`, so an older booking's marker counts for nothing and is replaced. Limit (as in the settler): a
/// node lagging across both looks still drops.
function confirmedFailure(sql: SqlStorage, hash: Hex, seq: number, now: number): boolean {
  const key = `signer_fail:${hash}`;
  const seen = getMeta(sql, key);
  if (seen !== null && seen.split(':')[1] === String(seq)) return true;
  setMeta(sql, key, `${now}:${seq}`);
  return false;
}

/// One tick's share: at most SIGNER_ACCOUNTS_PER_TICK accounts, each once, the first queue before the sweep queue,
/// with one slot kept for the sweep queue whenever it has work.
/// Orders that fail twice go through cancelOrder (an order in flight is flagged and goes at release). An account with a
/// first sighting goes to the front of the first queue, so its second look is the next tick, long before the marker
/// ages out, but at most once in a row: one fronted last tick that shows another first sighting goes to the back
/// (adversary advsig6 on fbb8524: five Safes flipping their registration between two keys every tick showed a fresh
/// first sighting each tick, held every front slot, and a logged revoke behind them was never looked at). One whose
/// check errored goes to the back of the first queue, behind the others.
export async function recheckSigners(sql: SqlStorage, chain: ChainCtx & { verify(): Promise<void> }, alert: Alert, now: number): Promise<void> {
  sql.exec(`DELETE FROM meta WHERE k LIKE 'signer_fail:%' AND CAST(v AS INTEGER) <= ?`, now - SIM_CONFIRM_MS);
  sql.exec(`DELETE FROM meta WHERE k LIKE 'signer_checked:%' AND CAST(v AS INTEGER) <= ?`, now - SIGNER_SWEEP_RECHECK_MS);
  const queue = readQueue(sql);
  const sweep = readQueue(sql, SWEEP_KEY);
  if (queue.length === 0 && sweep.length === 0) return;
  // One slot a tick stays the sweep's while it has work (adversary advsig5 on 883549b: five accounts re-registering
  // their key every tick filled every slot, and a Safe that removed its owner, which logs nothing, was never looked at).
  const waiting = sweep.filter((a) => !queue.includes(a));
  const fromFirst = queue.slice(0, SIGNER_ACCOUNTS_PER_TICK - (waiting.length > 0 ? 1 : 0));
  const fromSweep = waiting.slice(0, SIGNER_ACCOUNTS_PER_TICK - fromFirst.length);
  const confirm: Hex[] = []; // a first sighting: looked at again on the very next tick, before its marker can age out
  const frontedLast = new Set(readQueue(sql, FRONTED_KEY));
  const retry: Hex[] = []; // a check that errored: back of the first queue, behind the others
  for (const account of [...fromFirst, ...fromSweep]) {
    const orders = allOrders(sql).filter((o) => o.maker === account);
    if (orders.length === 0) continue;
    setMeta(sql, `signer_checked:${account}`, String(now));
    try {
      const v = await verdicts(chain, orders);
      let firstSight = false;
      let errored = false;
      for (const o of orders) {
        const verdict = v.get(o.hash) ?? 'error';
        if (verdict === 'error') {
          errored = true;
          continue;
        }
        // The booking this look was taken on: a result for a booking that has gone, or been replaced by a newer booking of the
        // same signed order while the reads were awaited, is not applied to the replacement (Codex R1 F2).
        const current = getOrder(sql, o.hash);
        if (current === null || current.seq !== o.seq) continue;
        if (verdict === 'pass') {
          delMeta(sql, `signer_fail:${o.hash}`);
          continue;
        }
        if (confirmedFailure(sql, o.hash, o.seq, now)) {
          cancelOrder(sql, o.hash);
          delMeta(sql, `signer_fail:${o.hash}`);
        } else firstSight = true;
      }
      if (firstSight) (frontedLast.has(account) ? retry : confirm).push(account);
      else if (errored) retry.push(account);
      // One alert per episode, like every per-tick fault (adversary R35; on 5bae408 a re-check outage pushed the
      // market_stopped row out of the 200-row table).
      if (errored) alertEpisode(sql, now, alert, 'signer_recheck_failed', 'an order-signer re-check did not answer; its orders are kept and checked again next tick');
    } catch (err) {
      retry.push(account);
      alertEpisode(sql, now, alert, 'signer_recheck_failed', err instanceof ChainError ? `${err.method} ${err.kind}` : 'error');
    }
  }
  const next = [...new Set([...confirm, ...queue.slice(fromFirst.length), ...retry])];
  writeQueue(sql, next);
  writeQueue(sql, confirm, FRONTED_KEY);
  writeQueue(sql, sweep.filter((a) => !fromSweep.includes(a) && !next.includes(a)), SWEEP_KEY);
}
