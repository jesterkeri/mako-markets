// Two more things the watch says (Joshua 2026-11-28): a bot wallet running low, and a Rounds slot nobody booked.
//
// Wallets. Every run reads each bot wallet's balance, plus the house state needed to explain a missed slot, in ONE
// Multicall3 request. A wallet below its threshold (3 days of its measured burn, src/thresholds.ts) is said when first
// seen and again no sooner than every 6 hours while it stays below; a top-up clears it. A balance that could not be read
// changes nothing: it neither alerts nor clears, and the run is not reported "ok".
//
// Slots. Rounds are booked one every `intervalS` seconds on whole multiples of it (rounds-scheduler/src/plan.ts). A slot
// whose booking deadline (MIN_LEAD_S before its start: the contract refuses a later booking) has passed with no round
// starting then is said once. The alert also says whether the scheduler's own by-design skip rules (its house holds an
// unfinished round, or the active-round cap is reached) explain it, from the chain's state as of the alert.

import { decodeFunctionResult, encodeFunctionData, parseAbi, type Hex } from 'viem';
import { houseOf, LEAD_MARGIN_S, MIN_LEAD_S } from '../../rounds-scheduler/src/plan';
import { aggregate, decodeAggregate, MULTICALL3 } from './multicall';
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
/// Seconds past a slot's booking deadline before it is judged, so a booking sent at the scheduler's last chance (it
/// stops 180 s before the contract's deadline) has landed in a block and been read.
export const SLOT_GRACE_S = 60;
/// Only slots whose start is within this many seconds of now are judged, so a long outage cannot flood the chat.
export const SLOT_LOOKBACK_S = 6 * 3600;
/// Start times of rounds are remembered this long, so a booked slot is still known once its round has finished.
export const STARTS_KEEP_S = 2 * 86_400;

export interface ExtraRead {
  /// Per wallet, in cfg order: the balance, or null when it could not be read.
  balances: (bigint | null)[];
  /// creatorActiveRound for each house, or null.
  houseActive: [bigint | null, bigint | null];
  activeCount: bigint | null;
  maxActive: bigint | null;
}

/// The ONE Multicall3 request that reads every wallet balance and the house state. Null when the request failed as a
/// whole; any single read that failed is null in its place, never zero.
export async function readExtras(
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
  return {
    balances: wallets.map((_, i) => word(i, 'getEthBalance')),
    houseActive: [word(n, 'creatorActiveRound'), word(n + 1, 'creatorActiveRound')],
    activeCount: word(n + 2, 'activeRoundCount'),
    maxActive: word(n + 3, 'MAX_ACTIVE_ROUNDS'),
  };
}

/// What earlier runs saw of a house, oldest first: one entry per stretch of runs that saw it hold the same round (0 = no
/// unfinished round), with that round's start when a run read it and the first and last run that saw it.
export interface HouseSpan {
  round: number;
  start: number | null;
  from: number;
  to: number;
}
/// How long and how many spans are kept per house: enough to judge every slot still in SLOT_LOOKBACK_S (and somewhat
/// more); a pending slot older than this is said with "cannot say".
export const HOUSE_HISTORY_S = 12 * 3600;
export const HOUSE_SPANS = 12;

/// The scheduler's cron period (rounds-scheduler/wrangler.toml `*/5`).
export const SCHEDULER_PERIOD_S = 300;
/// The scheduler's last tick that can still book `slot`: it books only slots at least MIN_LEAD_S + LEAD_MARGIN_S ahead
/// (plan.ts upcomingSlots / too-soon), and it ticks on whole multiples of its period.
export const lastChance = (slot: number) => Math.floor((slot - MIN_LEAD_S - LEAD_MARGIN_S) / SCHEDULER_PERIOD_S) * SCHEDULER_PERIOD_S;

/// The scheduler run that last decided `slot`. A run that finds its earlier send mined only clears it and plans nothing
/// (rounds-scheduler/src/index.ts, one booking per run), so when a booking was cleared at the last chance, the run that
/// sent it decided the slot, and it skipped it (adversary pass 5). `opened` are the bookings' openTimes.
/// shortcut: takes the send to be mined in its own scheduler period (Monad mines in seconds); a send rebroadcast over
/// later periods hides earlier non-planning runs, so the judgement could then be made a period or two late.
export function decidingTick(slot: number, opened: readonly number[]): number {
  let t = lastChance(slot);
  for (;;) {
    const sent = opened.find((o) => Math.floor(o / SCHEDULER_PERIOD_S) * SCHEDULER_PERIOD_S < t && t <= Math.ceil(o / SCHEDULER_PERIOD_S) * SCHEDULER_PERIOD_S);
    if (sent === undefined) return t;
    t = Math.floor(sent / SCHEDULER_PERIOD_S) * SCHEDULER_PERIOD_S;
  }
}

/// Records this run's view of each house.
export function noteHouses(seen: HouseSpan[][], x: ExtraRead | null, nowS: number, startOf: (id: number) => number | undefined = () => undefined): void {
  for (const h of [0, 1] as const) {
    const a = x?.houseActive[h] ?? null;
    if (a === null) continue;
    const round = Number(a);
    const start = round === 0 ? null : (startOf(round) ?? null);
    const spans = (seen[h] ??= []);
    const last = spans[spans.length - 1];
    if (last && last.round === round) {
      last.to = nowS;
      last.start ??= start;
    } else spans.push({ round, start, from: nowS, to: nowS });
    seen[h] = spans.filter((sp) => sp.to >= nowS - HOUSE_HISTORY_S).slice(-HOUSE_SPANS);
  }
}

/// Whether the active-round cap was reached, as seen by consecutive runs: [from, to] with the same answer throughout.
export interface CapSpan {
  full: boolean;
  from: number;
  to: number;
}

/// Records this run's view of the cap (an unread cap records nothing, so it leaves a gap).
export function noteCap(seen: CapSpan[], x: ExtraRead | null, nowS: number): void {
  if (!x || x.activeCount === null || x.maxActive === null) return;
  const full = x.activeCount >= x.maxActive;
  const last = seen[seen.length - 1];
  if (last && last.full === full && nowS - last.to <= 2 * SCHEDULER_PERIOD_S) last.to = nowS;
  else seen.push({ full, from: nowS, to: nowS });
  const keep = seen.filter((sp) => sp.to >= nowS - HOUSE_HISTORY_S).slice(-4 * HOUSE_SPANS);
  seen.splice(0, seen.length, ...keep);
}

/// The cap at time `t`: known only inside a span (runs before and after it saw the same answer); between two runs
/// that disagree, or with no run around it, unknown.
export function capAt(spans: readonly CapSpan[], t: number): 'full' | 'open' | 'unknown' {
  const sp = spans.find((s) => s.from <= t && t <= s.to);
  return sp === undefined ? 'unknown' : sp.full ? 'full' : 'open';
}

/// Whether the house blocked `slot` at the scheduler run that decided it (`last`, by default its last chance). A round
/// the house held then starts before the slot (any later round of that house is booked only after that chance), and a
/// house seen free stays free until the scheduler books it, which it cannot do for an earlier slot that late.
export function busyAtLastChance(spans: readonly HouseSpan[], slot: number, last = lastChance(slot)): 'busy' | 'free' | 'unknown' {
  if (spans.some((sp) => sp.round !== 0 && sp.start !== null && sp.start < slot && sp.to >= last)) return 'busy';
  const before = spans.filter((sp) => sp.from <= last);
  const p = before[before.length - 1];
  return p !== undefined && p.round === 0 ? 'free' : 'unknown';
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

/// The slot starts to judge now: deadline passed (plus grace), recent, and with a deadline at or after `since`, the first
/// moment this watch was looking (what it remembers of earlier rounds begins there).
export function slotsToJudge(nowS: number, intervalS: number, since: number): number[] {
  const out: number[] = [];
  const first = Math.ceil((nowS - SLOT_LOOKBACK_S) / intervalS) * intervalS;
  for (let s = first; s - MIN_LEAD_S + SLOT_GRACE_S <= nowS; s += intervalS) {
    if (s - MIN_LEAD_S >= since) out.push(s);
  }
  return out;
}

/// Whether the scheduler's own by-design skip rules explain a slot with no round (rounds-scheduler/src/plan.ts: it
/// books nothing for a slot whose house holds an unfinished round, or while the active-round cap is reached).
/// `startOf` gives a round's start when this run read it: a busy round that starts after the slot was booked after the
/// slot's deadline, so it cannot be why the slot was skipped (adversary on 43ffe84).
export function explainSkip(
  slot: number,
  intervalS: number,
  houses: readonly [Hex, Hex],
  x: ExtraRead | null,
  startOf: (id: number) => number | undefined = () => undefined,
  seen: readonly (HouseSpan[] | undefined)[] = [],
  opened: readonly number[] = [],
  capSeen: readonly CapSpan[] = [],
): string {
  const h = houseOf(slot, intervalS);
  const active = x?.houseActive[h] ?? null;
  if (x === null || active === null)
    return 'The house state could not be read, so this watch cannot say whether the scheduler\'s by-design skip rules explain it.';
  const start = active !== 0n ? startOf(Number(active)) : undefined;
  if (start !== undefined && start < slot)
    return `This MATCHES the scheduler's by-design house-busy skip: house ${h + 1} ${short(houses[h])} holds unfinished round ${active} (started ${iso(start)}), and the scheduler books nothing for a house with an unfinished round. Find out why that round is not finished (the keeper first).`;
  // Not explained by what it holds now: what matters is whether it was busy at the scheduler's last chance to book this
  // slot (adversary passes 2 and 3: freed after that chance, the slot is a by-design too-soon skip, even if the house
  // has since been booked for a later slot).
  const last = decidingTick(slot, opened);
  const then = busyAtLastChance(seen[h] ?? [], slot, last);
  if (then === 'busy')
    return `This MATCHES the scheduler's by-design house-busy skip: house ${h + 1} ${short(houses[h])} still held an unfinished round from before this slot at the scheduler's last run that could book it (${iso(last)}); it finished too late. Find out why that round finished late (the keeper first).`;
  if (then === 'unknown')
    return active !== 0n && start === undefined
      ? `House ${h + 1} ${short(houses[h])} holds unfinished round ${active} now, but this watch did not read when it starts, nor see the house free by the scheduler's last run that could book this slot (${iso(last)}), so it cannot say whether the scheduler's by-design house-busy skip explains it.`
      : `This watch did not see house ${h + 1} ${short(houses[h])} free by the scheduler's last run that could book this slot (${iso(last)}), so it cannot say whether the scheduler's by-design house-busy skip explains it.`;
  // The cap as the scheduler read it at that run, not as it is now (adversary pass 6).
  const cap = capAt(capSeen, last);
  if (cap === 'unknown')
    return `This watch did not see the active-round cap on both sides of the scheduler's last run that could book this slot (${iso(last)}), so it cannot say whether the scheduler's by-design cap skip explains it.`;
  if (cap === 'full')
    return `This MATCHES the scheduler's by-design cap skip: the contract's active-round cap was reached at the scheduler's last run that could book this slot (${iso(last)}).`;
  const now = active !== 0n ? ` (it now holds only round ${active}, which starts after this slot)` : '';
  return `This does NOT match the scheduler's by-design skips: house ${h + 1} ${short(houses[h])} was free${now} and the active-round cap was not reached at the scheduler's last run that could book this slot (${iso(last)}). Check the scheduler Worker: its logs, DRY_RUN, its house key and the house's gas.`;
}

export function slotLine(
  slot: number,
  intervalS: number,
  houses: readonly [Hex, Hex],
  x: ExtraRead | null,
  startOf?: (id: number) => number | undefined,
  seen?: readonly (HouseSpan[] | undefined)[],
  opened?: readonly number[],
  capSeen?: readonly CapSpan[],
): string {
  const h = houseOf(slot, intervalS);
  return (
    `Rounds slot ${iso(slot)} has NO round: its booking deadline (${iso(slot - MIN_LEAD_S)}, ${MIN_LEAD_S / 60} min before the start) passed and no round starts then. ` +
    `It belonged to house ${h + 1}. ${explainSkip(slot, intervalS, houses, x, startOf, seen, opened, capSeen)}`
  );
}
