// Intake (plan 6.2 "Place an order", steps 1 to 4, and 4.6 "Where it is checked", point 2).
//
// Every refusal is a stable code. `copy` names the plan 7.4 user-facing text where the plan names one: C5 (this
// account's signature check cannot be used on Mako's own markets) and C7 (unsupported wallet). Nothing is stored
// or reserved by a refusal.
import type { Hex } from 'viem';
import type { OrderTuple } from './abi';
import { MARKET_STATUS_OPEN } from './abi';
import { allOrders, buyCost, getMeta, insertOrder, reservations, setMeta, type BookOrder, getOrder } from './book';
import { blockNumber, ChainError, getCode, getStorageAt, isValidOrderSignature, readIntake, type ChainCtx } from './chain';
import { LOT, MAX_BOOK_ORDERS, MAX_EXPIRY_AHEAD_S, MAX_OPEN_ORDERS, MAX_PRICE, MAX_SIG_LEN, MIN_PRICE, MIN_RESTING_SIZE, type Config } from './config';
import { alertEpisode, type Alert } from './alerts';
import { orderHash, parseOrderBody, recoverStrict, isSafeFormSignature } from './order';
import { classifyCode, FALLBACK_HANDLER_SLOT, isSupportedSafe } from './wallets';

export type Refusal = { ok: false; status: number; code: string; copy?: 'C5' | 'C7' };
export type IntakeResult = { ok: true; hash: Hex; order: BookOrder } | Refusal;

export interface IntakeDeps {
  sql: SqlStorage;
  cfg: Config;
  chain: ChainCtx;
  now(): number;
  alert: Alert;
  /// The market this Durable Object has proven it is (plan 6.1).
  marketId: bigint;
  /// Reads the settler's daily refusal list (plan 6.2: N = 1 / N = 3). True means refused for the rest of the UTC day.
  refusedToday(maker: Hex): Promise<boolean>;
  /// Checks the RPC endpoint is the exchange's chain, once per Durable Object lifetime.
  verifyChain(): Promise<void>;
}

const refuse = (code: string, status = 400, copy?: 'C5' | 'C7'): Refusal => ({ ok: false, status, code, ...(copy ? { copy } : {}) });

export async function intakeOrder(d: IntakeDeps, rawBody: unknown): Promise<IntakeResult> {
  const parsed = parseOrderBody(rawBody);
  if (!parsed.ok) return refuse('bad_request');
  const { order, signature } = parsed;

  // Step 1: the fields. The market first, so an order sent to another market's object is never booked here.
  if (order.marketId !== d.marketId) return refuse('wrong_market');
  const nowS = Math.floor(d.now() / 1000);
  if (order.expiration === 0n || order.expiration > BigInt(nowS + MAX_EXPIRY_AHEAD_S)) return refuse('bad_expiration');
  if (order.expiration <= BigInt(nowS)) return refuse('expired');
  if (order.price < MIN_PRICE || order.price > MAX_PRICE) return refuse('bad_price');
  if (order.size === 0n || order.size % LOT !== 0n) return refuse('bad_size');
  if (order.size < MIN_RESTING_SIZE) return refuse('size_below_minimum');
  const sigBytes = (signature.length - 2) / 2;
  if (sigBytes === 0) return refuse('bad_signature');
  if (sigBytes > MAX_SIG_LEN) return refuse('signature_too_long', 400, 'C5');

  const hash = orderHash(order, d.cfg);
  try {
    // Step 2: the signature. Local recovery with the contract's own step-1 rules first, for every maker; the chain
    // is asked only when that fails, and the endpoint is proven to be the right chain before it is believed.
    const sig = await checkSignature(d, order, hash, signature);
    if (sig.refusal) return sig.refusal;
    await d.verifyChain();

    // The log cursor must start no later than the state this order is judged on (plan 6.2: cancels made on chain).
    // Read for every order, not only when no cursor exists: another intake or the alarm can move or clear the cursor
    // while this one awaits the chain. A registered-signer order was judged on the registry too, so its block was read
    // before that check (`sig.from`): an `OrderSignerSet` after it is then read from the logs.
    const judgedFrom = sig.from ?? (await blockNumber(d.chain));

    // Step 3: one multicall: market, nonce, the order's own state, the maker's cash or shares.
    const chain = await readIntake(d.chain, order, hash);
    if (chain.market.status !== MARKET_STATUS_OPEN) return refuse('market_not_open');
    if (BigInt(nowS) >= chain.market.tradingClose) return refuse('market_closed');
    if (order.option >= chain.market.nOptions) return refuse('bad_option');
    if (order.nonce !== chain.nonce) return refuse('nonce_mismatch');
    if (chain.cancelled) return refuse('order_cancelled');
    if (chain.filled >= order.size) return refuse('order_filled');
    if (order.size - chain.filled < MIN_RESTING_SIZE) return refuse('size_below_minimum');

    // The settler's daily refusal list (Phase B writes it; the read side is here).
    let refused: boolean;
    try {
      refused = await d.refusedToday(order.maker);
    } catch {
      return refuse('refusal_list_unavailable', 503);
    }
    if (refused) return refuse('account_refused_today');

    // Step 4, in ONE synchronous block: nothing awaits between the checks below and the insert, so two orders in
    // flight at once cannot both pass the cap or the reservation check.
    // expired while this request awaited the chain or the settler (adversary R21): refused, not booked
    if (order.expiration <= BigInt(Math.floor(d.now() / 1000))) return refuse('expired');
    const live = allOrders(d.sql).filter((o) => o.expiration > BigInt(nowS));
    if (live.some((o) => o.hash === hash) || getOrder(d.sql, hash)) return refuse('duplicate_order');
    // cancelled off chain, before or while this request awaited (adversary R33)
    if (d.sql.exec(`SELECT 1 FROM cancelled_orders WHERE hash = ?`, hash).toArray().length > 0) return refuse('order_cancelled');
    // filled by an outcome while this request awaited: its chain read above is older than that fill (adversary R27, R28)
    const known = d.sql.exec<{ filled: string }>(`SELECT filled FROM order_fills WHERE hash = ?`, hash).toArray()[0];
    const filled = known && BigInt(known.filled) > chain.filled ? BigInt(known.filled) : chain.filled;
    if (filled >= order.size) return refuse('order_filled');
    if (order.size - filled < MIN_RESTING_SIZE) return refuse('size_below_minimum');
    if (live.filter((o) => o.maker === order.maker).length >= MAX_OPEN_ORDERS) return refuse('too_many_orders');
    // Codex MATCHER R3 F2: a market-wide cap, so the matcher's work per search and per tick has a bound.
    if (live.length >= MAX_BOOK_ORDERS) return refuse('book_full', 409);
    const remaining = order.size - filled;
    const res = reservations(live, order.maker, order.option);
    if (order.isBuy) {
      const need = buyCost(remaining, order.price, chain.fee, order.size);
      if (chain.balance < res.cash + need) return refuse('insufficient_cash');
    } else if (chain.balance < res.shares + remaining) {
      return refuse('insufficient_shares');
    }
    // waiting: a new booking is searched as a taker, in arrival order behind any older waiting booking (adversary R29)
    insertOrder(d.sql, order, hash, signature, chain.fee, filled, d.now(), true, sig.self);
    // The option count never changes after creation; the matcher needs it for set matches.
    setMeta(d.sql, 'n_options', String(chain.market.nOptions));
    // the close read on chain, so matching stops EXPIRY_MARGIN_S before it and the settler can check it (adversary R32)
    // only ever moved earlier: a read from a node behind an admin change must not move it back later (adversary R46)
    const storedClose = getMeta(d.sql, 'trading_close');
    if (storedClose === null || chain.market.tradingClose < BigInt(storedClose)) setMeta(d.sql, 'trading_close', chain.market.tradingClose.toString());
    // Moved back, never forward: re-reading a block's cancels is harmless (a cancelled hash is refused at intake, and a
    // live order's nonce is at least any logged one), skipping one is not.
    const cur = getMeta(d.sql, 'log_cursor');
    if (cur === null || BigInt(cur) > judgedFrom) setMeta(d.sql, 'log_cursor', judgedFrom.toString());
    return { ok: true, hash, order: getOrder(d.sql, hash)! };
  } catch (err) {
    if (err instanceof ChainError) {
      alertEpisode(d.sql, d.now(), d.alert, 'chain_read_failed', `${err.method} ${err.kind}`);
      return refuse('chain_read_failed', 503);
    }
    throw err;
  }
}

/// What the signature check found, for one order. `refusal` is set when intake refuses; `view` is set when the verdict
/// belongs to the exchange's own check (the caller makes it, so a recheck can batch it); `registered` says the signature
/// recovers a key other than the maker, so the verdict is the registered signer's (plan 4.5), and `from` is then the
/// block read before that verdict.
export interface SigPlan {
  refusal: Refusal | null;
  view: boolean;
  registered: boolean;
  from: bigint | null;
}

const PLAN = (p: Partial<SigPlan> = {}): SigPlan => ({ refusal: null, view: false, registered: false, from: null, ...p });

/// What intake reads about a maker's account, so a recheck of several orders of one account reads it once.
export interface WalletMemo {
  code?: string;
  supported?: boolean;
}

/// Plan 6.2 step 2 and 4.6, up to (not including) the exchange's own check. `wantFrom`: read the block number before the
/// exchange check of a registered-signer signature (intake does; a recheck judges nothing against logs).
export async function planSignature(d: Pick<IntakeDeps, 'chain' | 'verifyChain'>, o: OrderTuple, hash: Hex, signature: Hex, memo: WalletMemo = {}, wantFrom = false): Promise<SigPlan> {
  const rec = await recoverStrict(hash, signature);
  if (rec === o.maker) return PLAN(); // step 1 of the contract passes: no wallet code will run, whatever code the address holds

  // The signature does not recover the maker. A maker with no code, or only a 7702 delegation, must pass step 1:
  // otherwise the contract would go on to run the delegation's code (plan 4.6).
  await d.verifyChain();
  memo.code ??= await getCode(d.chain, o.maker);
  const kind = classifyCode(memo.code);
  if (kind === 'none' || kind === 'delegation') return PLAN({ refusal: refuse('bad_signature') });

  // Other code: only a supported wallet, read with eth_getCode and eth_getStorageAt and never through the wallet's own
  // functions. A signature that recovers no key must be the Safe's plain form (v 31 or 32); one that recovers a key
  // other than the maker is judged by the registered signer alone (plan 4.5): the contract never takes it to EIP-1271.
  // C7, before any eth_call.
  if (rec === null && !isSafeFormSignature(signature)) return PLAN({ refusal: refuse('unsupported_wallet', 400, 'C7') });
  if (memo.supported === undefined) {
    const singleton = await getStorageAt(d.chain, o.maker, `0x${'0'.repeat(64)}`);
    const handler = await getStorageAt(d.chain, o.maker, FALLBACK_HANDLER_SLOT);
    memo.supported = isSupportedSafe(memo.code, singleton, handler);
  }
  if (!memo.supported) return PLAN({ refusal: refuse('unsupported_wallet', 400, 'C7') });

  const registered = rec !== null;
  const from = registered && wantFrom ? await blockNumber(d.chain) : null;
  return PLAN({ view: true, registered, from });
}

async function checkSignature(d: IntakeDeps, o: OrderTuple, hash: Hex, signature: Hex): Promise<{ refusal: Refusal | null; from: bigint | null; self?: boolean }> {
  const plan = await planSignature(d, o, hash, signature, {}, true);
  // No refusal and no view: the signature recovers the maker (step 1), the only verdict nothing on chain can change.
  if (plan.refusal || !plan.view) return { refusal: plan.refusal, from: plan.from, self: !plan.refusal };
  // The exchange's own check (the registry and the owner call included), so intake and settlement cannot disagree.
  // A refusal there is C5 when the address has code and signed the Safe's form; for a registered-signer signature the
  // key is stale, replaced or no longer an owner, so it is a bad signature (plan 6.2 step 2, r31 d2).
  const v = await isValidOrderSignature(d.chain, o, signature);
  if (v.kind === 'valid') return { refusal: null, from: plan.from };
  if (v.kind === 'invalid') return { refusal: plan.registered ? refuse('bad_signature') : refuse('signature_check_failed', 400, 'C5'), from: plan.from };
  if (v.name === 'BadSignatureLength') return { refusal: refuse('bad_signature'), from: plan.from };
  d.alert('signature_view_reverted', v.name);
  return { refusal: refuse('chain_read_failed', 503), from: plan.from };
}
