// Two more things the watch says (Joshua 2026-11-28): a bot wallet running low, and a Rounds slot nobody booked.
//
// Wallets. Every run reads each bot wallet's balance, plus the house state a missed-slot alert reports, in ONE
// Multicall3 request. A wallet below its threshold (3 days of its measured burn, src/thresholds.ts) is said when first
// seen and again no sooner than every 6 hours while it stays below; a top-up clears it. A balance that could not be read
// changes nothing: it neither alerts nor clears, and the run is not reported "ok".
//
// Slots. Rounds are booked one every `intervalS` seconds on whole multiples of it (rounds-scheduler/src/plan.ts). A slot
// whose booking deadline (MIN_LEAD_S before its start: the contract refuses a later booking) has passed with no round
// starting then is said once, with what this run read of its house and of the active-round cap: facts with their time,
// never why the scheduler skipped it (Codex ROUNDS_WATCH R1 F2-F4; owner 2026-12-02).

import { decodeFunctionResult, encodeFunctionData, parseAbi, type Hex } from 'viem';
import { houseOf, MIN_LEAD_S } from '../../rounds-scheduler/src/plan';
import { aggregate, BLOCK_ABI, decodeAggregate, MULTICALL3 } from './multicall';
import { rpcBatch, type RpcCall } from './rpc';
import type { Net } from './net';

export const EXTRA_ABI = parseAbi([
  'function getEthBalance(address) view returns (uint256)',
  'function creatorActiveRound(address) view returns (uint256)',
  'function activeRoundCount() view returns (uint256)',
  'function MAX_ACTIVE_ROUNDS() view returns (uint256)',
]);

export interface WalletCfg {
  label: string;
  address: Hex;
  /// Below this (wei) the wallet is flagged.
  thresholdWei: bigint;
  /// The measured daily burn (wei) the threshold is derived from; used to say how long the balance lasts.
  dailyBurnWei: bigint;
}

/// A flagged wallet is said again no sooner than this while it stays below its threshold.
export const BALANCE_REPEAT_MS = 6 * 3600_000;
/// A balance at or above its threshold counts as a top-up (ending the alert) only once every read for this long has shown
/// it so: one stale read from a lagging node is not a top-up (owner 2026-12-02).
export const TOPUP_HOLD_MS = 15 * 60_000;
/// Seconds past a slot's booking deadline before it is judged, so a booking sent at the scheduler's last chance (it
/// stops 180 s before the contract's deadline) has landed in a block and been read.
export const SLOT_GRACE_S = 60;
/// Start times of rounds are remembered this long, and back to the last judged slot, so a booked slot is still known
/// once its round has finished, however long the watch was down.
export const STARTS_KEEP_S = 2 * 86_400;
/// Missed-slot alerts not yet confirmed by Telegram are kept until it does, at most this many (a week of 2-hourly slots);
/// beyond that the oldest are dropped and their number is said with the next delivered message (Codex ROUNDS_WATCH R1 F5).
/// After a watch outage every slot it missed joins them (owner 2026-12-02: say every missed slot).
export const SLOT_PENDING_MAX = 84;

export interface ExtraRead {
  /// Per wallet, in cfg order: the balance, or null when it could not be read.
  balances: (bigint | null)[];
  /// creatorActiveRound for each house, or null.
  houseActive: [bigint | null, bigint | null];
  activeCount: bigint | null;
  maxActive: bigint | null;
  /// The time of the block this read answered from.
  atS: number;
}

/// A block older than this by the Worker's clock is a node stuck in the past, not a view of the chain now (adversary
/// passes 14 and 15).
export const HEAD_STALE_S = 15 * 60;

/// The ONE Multicall3 request that reads every wallet balance and the house state, with the time of the block it read.
/// Null when the request failed as a whole, or when that block is more than HEAD_STALE_S from `nowS` (a different or
/// stuck node answered it: its balances could end a low-wallet alert early, adversary pass 15); any single read that
/// failed is null in its place, never zero.
export async function readExtras(
  nowS: number,
  net: Net,
  rpcUrl: string,
  roundsAddress: Hex,
  wallets: readonly WalletCfg[],
  houses: readonly [Hex, Hex],
): Promise<ExtraRead | null> {
  const reads: { target: Hex; data: Hex }[] = [
    ...wallets.map((wl) => ({ target: MULTICALL3, data: encodeFunctionData({ abi: EXTRA_ABI, functionName: 'getEthBalance', args: [wl.address] }) })),
    ...houses.map((h) => ({ target: roundsAddress, data: encodeFunctionData({ abi: EXTRA_ABI, functionName: 'creatorActiveRound', args: [h] }) })),
    { target: roundsAddress, data: encodeFunctionData({ abi: EXTRA_ABI, functionName: 'activeRoundCount' }) },
    { target: roundsAddress, data: encodeFunctionData({ abi: EXTRA_ABI, functionName: 'MAX_ACTIVE_ROUNDS' }) },
    { target: MULTICALL3, data: encodeFunctionData({ abi: BLOCK_ABI, functionName: 'getCurrentBlockTimestamp' }) },
  ];
  const call: RpcCall = aggregate(reads);
  const res = await rpcBatch(net, rpcUrl, [call]);
  if (!res.ok || !res.items[0].ok) return null;
  const out = decodeAggregate(res.items[0].result, reads.length);
  if (out === null) return null;
  const word = (i: number, fn: 'getEthBalance' | 'creatorActiveRound' | 'activeRoundCount' | 'MAX_ACTIVE_ROUNDS'): bigint | null => {
    if (!out[i].success) return null;
    try {
      return decodeFunctionResult({ abi: EXTRA_ABI, functionName: fn, data: out[i].returnData }) as bigint;
    } catch {
      return null;
    }
  };
  const n = wallets.length;
  if (!out[n + 4].success) return null;
  let atS: number;
  try {
    atS = Number(decodeFunctionResult({ abi: BLOCK_ABI, functionName: 'getCurrentBlockTimestamp', data: out[n + 4].returnData }) as bigint);
  } catch {
    return null;
  }
  if (Math.abs(nowS - atS) > HEAD_STALE_S) return null;
  return {
    balances: wallets.map((_, i) => word(i, 'getEthBalance')),
    houseActive: [word(n, 'creatorActiveRound'), word(n + 1, 'creatorActiveRound')],
    activeCount: word(n + 2, 'activeRoundCount'),
    maxActive: word(n + 3, 'MAX_ACTIVE_ROUNDS'),
    atS,
  };
}

export const iso = (s: number) => new Date(s * 1000).toISOString().replace('.000Z', 'Z');
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/// A MON amount with four decimals, exact (no float).
export function fmtMon(wei: bigint): string {
  const whole = wei / 10n ** 18n;
  const frac = (wei % 10n ** 18n) / 10n ** 14n;
  return `${whole}.${frac.toString().padStart(4, '0')}`;
}

export function balanceLine(wl: WalletCfg, balance: bigint): string {
  const days = wl.dailyBurnWei > 0n ? Number((balance * 100n) / wl.dailyBurnWei) / 100 : Infinity;
  return (
    `Wallet ${wl.label} ${short(wl.address)} holds ${fmtMon(balance)} MON, below its alert threshold of ${fmtMon(wl.thresholdWei)} MON ` +
    `(3 days of its measured burn of ${fmtMon(wl.dailyBurnWei)} MON a day). At that burn it lasts about ${days.toFixed(1)} days. ` +
    `Top it up; this repeats every 6 hours until it is.`
  );
}

/// The slot starts to judge now: every slot after `judgedTo` (the last slot already judged; null before the first) whose
/// deadline has passed (plus grace), with a deadline at or after `since`, the first moment this watch was looking (what
/// it remembers of earlier rounds begins there). No look-back window: a slot missed during a watch outage is still judged
/// (adversary pass 10; owner 2026-12-02). Only slots whose deadline is strictly before `headS`, the time of the block the
/// rounds were read at: the contract still accepts a booking in a block whose time equals the deadline and refuses it
/// after, so that block holds every booking the slot can have, and a lagging node's older block judges nothing it cannot
/// see (adversary passes 11 and 12).
export function slotsToJudge(nowS: number, intervalS: number, since: number, judgedTo: number | null, headS: number): number[] {
  const out: number[] = [];
  const first = Math.max(Math.ceil((since + MIN_LEAD_S) / intervalS) * intervalS, judgedTo === null ? -Infinity : judgedTo + intervalS);
  for (let s = first; s - MIN_LEAD_S + SLOT_GRACE_S <= nowS && s - MIN_LEAD_S < headS; s += intervalS) out.push(s);
  return out;
}

/// A slot with no round, and what this run read of its house and of the active-round cap, with the time it read them.
/// Only what was read, never why the scheduler skipped it: a run every few minutes cannot see the chain as the scheduler
/// saw it at its own run (Codex ROUNDS_WATCH R1 F2-F4; owner 2026-12-02: facts only). The scheduler's logs say why.
export function slotLine(slot: number, intervalS: number, houses: readonly [Hex, Hex], x: ExtraRead | null, readAtS: number, startOf: (id: number) => number | undefined = () => undefined): string {
  const h = houseOf(slot, intervalS);
  const active = x?.houseActive[h] ?? null;
  let house: string;
  if (active === null) house = `house ${h + 1} could not be read`;
  else if (active === 0n) house = `house ${h + 1} held no unfinished round`;
  else {
    const start = startOf(Number(active));
    house = `house ${h + 1} held unfinished round ${active}${start !== undefined ? ` (start time ${iso(start)})` : ''}`;
  }
  const cap = x && x.activeCount !== null && x.maxActive !== null ? `${x.activeCount} of at most ${x.maxActive} rounds were active` : 'the active-round count could not be read';
  return (
    `Rounds slot ${iso(slot)} has NO round: its booking deadline (${iso(slot - MIN_LEAD_S)}, ${MIN_LEAD_S / 60} min before the start) passed and no round starts then. ` +
    `It belonged to house ${h + 1} ${short(houses[h])}. At ${iso(readAtS)} this watch read: ${house}; ${cap}. ` +
    `That is what the chain showed then, not why the scheduler skipped the slot: its logs say why.`
  );
}
