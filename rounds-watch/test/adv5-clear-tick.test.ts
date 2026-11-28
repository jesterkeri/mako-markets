// Adversary pass 5: a missed slot the scheduler leaves BY DESIGN, through a rule the watch does not know, is said to be
// "NOT a by-design skip".
//
// rounds-scheduler/src/index.ts books at most ONE round per run (`plan.actions.slice(0, 1)`), and the run after a booking only
// clears its send intent and plans nothing ("Clearing is this run's one job: the next run books"). So if the tick before a
// slot's last chance (S - 1200) books some other slot, the last chance itself (S - 900) is spent clearing, and the slot is
// missed although its house was free.
//
// Sequence, all on the real tick grid (scheduler */5 on :00, watch on minutes 1,6,11,... so one minute after):
//   S - 1200  scheduler tick: house 1 (slot S's house) still holds its old round, house 2 is free, so slot S is skipped
//             house-busy and slot S + 2 h (house 2) is booked: round 3. Seconds later the keeper finishes house 1's round.
//   S - 1140  watch run: sees house 1 free and round 3 (opened at S - 1198).
//   S - 900   scheduler tick, the last that can book S: it only clears the intent for round 3. Nothing is booked.
//   S - 540   watch judges slot S: no round.
// The scheduler did nothing wrong, and the alert must not send the owner to "check the scheduler Worker: DRY_RUN, its key".
import { decodeFunctionData, decodeFunctionResult, encodeFunctionResult, type Hex } from 'viem';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { STATUS, WATCH_ABI } from '../src/abi';
import { MAX_REQUESTS } from '../src/constants';
import { AGGREGATE3_ABI, MULTICALL3 } from '../src/multicall';
import { makeNet } from '../src/net';
import { runWatch } from '../src/run';
import { planSchedule } from '../../rounds-scheduler/src/plan';
import { cfg, deps, freshWorld, INTERVAL, makeFetch, RPC, type World } from './world';

const S = 248_546 * INTERVAL; // even slot index: house 1 (cfg.houses[0])
const ROUND3_OPENED = S - 1198;

let w: World;
beforeEach(() => {
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => new AbortController().signal);
  w = freshWorld();
});

/// The package's fake chain, except that round 3 reads back with the openTime the scheduler's booking at S - 1200 gave it.
function depsWithOpenTimes() {
  const base = makeFetch(w);
  const wrapped = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const res = await base(input, init);
    if (!String(input).startsWith(RPC)) return res;
    const body = JSON.parse(String(init?.body)) as { id: number; params: [{ to: Hex; data: Hex }] };
    if (body.params[0].to.toLowerCase() !== MULTICALL3.toLowerCase()) return res;
    const calls = decodeFunctionData({ abi: AGGREGATE3_ABI, data: body.params[0].data }).args![0] as readonly { callData: Hex }[];
    const json = (await res.json()) as { result: Hex };
    const out = decodeFunctionResult({ abi: AGGREGATE3_ABI, functionName: 'aggregate3', data: json.result }).map((r, i) => {
      try {
        const d = decodeFunctionData({ abi: WATCH_ABI, data: calls[i].callData });
        if (d.functionName !== 'roundOf' || d.args![0] !== 3n) return r;
        const round = decodeFunctionResult({ abi: WATCH_ABI, functionName: 'roundOf', args: [0n], data: r.returnData });
        return { success: r.success, returnData: encodeFunctionResult({ abi: WATCH_ABI, functionName: 'roundOf', result: { ...round, openTime: BigInt(ROUND3_OPENED) } }) };
      } catch {
        return r;
      }
    });
    return Response.json({ jsonrpc: '2.0', id: body.id, result: encodeFunctionResult({ abi: AGGREGATE3_ABI, functionName: 'aggregate3', result: out }) });
  }) as typeof fetch;
  const d = deps(w);
  d.net = makeNet(wrapped, () => w.now, async () => {}, w.now + 120_000, MAX_REQUESTS);
  return d;
}

describe('adversary 5: the scheduler spends its last chance clearing an earlier booking', () => {
  it('the real planner at S - 1200 skips S (house busy) and books S + 2 h, so S - 900 only clears: the premise holds', () => {
    const plan = planSchedule(
      {
        nowS: S - 1200,
        houses: [
          { address: cfg.houses[0], activeRoundId: 1n, activeStart: S - 2 * INTERVAL },
          { address: cfg.houses[1], activeRoundId: 0n, activeStart: null },
        ],
        activeRoundCount: 1n,
        maxActiveRounds: 10n,
        scheduledStarts: [S - 2 * INTERVAL],
      },
      INTERVAL,
    );
    expect(plan.skips).toEqual([{ slot: S, reason: 'house-busy' }]);
    expect(plan.actions).toEqual([{ kind: 'schedule', house: 1, startTime: S + INTERVAL }]);
  });

  it('a slot skipped because that tick only cleared the intent for another booking is never called "NOT a by-design skip"', async () => {
    // before the S - 1200 tick: house 1 holds round 1 (stuck), house 2 holds round 2 until the keeper finishes it
    w.rounds = [
      { start: S - 2 * INTERVAL, status: STATUS.Active, up: 1n, down: 0n },
      { start: S - INTERVAL, status: STATUS.Active, up: 1n, down: 0n },
    ];
    w.extras.houseActive = [1n, 2n];
    w.extras.activeCount = 2n;
    w.now = (S - 1440) * 1000;
    await runWatch(cfg, depsWithOpenTimes());

    // keeper finishes round 2 at S - 1260; the scheduler tick at S - 1200 sees house 1 busy, house 2 free: books S + 2 h as round 3.
    // The keeper then finishes round 1 at S - 1198, just after the scheduler's read.
    w.rounds = [
      { start: S - 2 * INTERVAL, status: STATUS.Refunded, reason: 1, up: 1n, down: 0n },
      { start: S - INTERVAL, status: STATUS.Refunded, reason: 1, up: 1n, down: 0n },
      { start: S + INTERVAL, status: STATUS.Active, up: 1n, down: 0n },
    ];
    w.extras.houseActive = [0n, 3n];
    w.extras.activeCount = 1n;
    for (const t of [S - 1140, S - 840, S - 540]) {
      w.now = t * 1000;
      await runWatch(cfg, depsWithOpenTimes());
    }

    const said = w.messages.join('\n\n');
    expect(said).toContain('Rounds slot'); // the slot is missed and is said
    expect(said).not.toContain('does NOT match');
  });
});
