// Adversary pass 13. A load-balanced RPC: the head read and the pinned round read are answered by a node a few minutes
// behind (it does not yet hold round 9, which the scheduler booked just after slot S's deadline), while the balances and
// house state request (unpinned, `latest`) lands on an up-to-date node that shows house 1 holding round 9.
// A real contract answers roundOf(9) on the old block with the all-zero struct. The watch keeps round 9 in meta.active
// (an earlier run saw it), reads it from the old block as a zero struct, and the slot line then says
// "house 1 held unfinished round 9 (start time 1970-01-01T00:00:00Z)": a start time nobody read.
// Spec: "A slot line states only facts the watch read, with the time it read them".
import { decodeFunctionData, type Hex } from 'viem';
import { beforeEach, describe, expect, it } from 'vitest';
import { STATUS } from '../src/abi';
import { MAX_REQUESTS } from '../src/constants';
import { AGGREGATE3_ABI } from '../src/multicall';
import { makeNet } from '../src/net';
import { runWatch } from '../src/run';
import { MIN_LEAD_S } from '../../rounds-scheduler/src/plan';
import { cfg, deps, freshWorld, INTERVAL, makeFetch, RPC, type R, type World } from './world';
import { isExtra } from './extras-fake';

const K = 248_548; // even: slot S belongs to house 1 (index 0)
const S = K * INTERVAL;
const deadline = S - MIN_LEAD_S;
const iso = (s: number) => new Date(s * 1000).toISOString().replace('.000Z', 'Z');

let fresh: World;
let old: World;

beforeEach(() => {
  fresh = freshWorld();
  old = freshWorld();
});

describe('adversary 13: a slot line never states a start time that was not read', () => {
  it('does not print the zero struct of a round the lagging block does not hold as its start time', async () => {
    // Eight settled rounds long before S, none starting at S. The old node holds only these eight.
    const settled: R[] = Array.from({ length: 8 }, (_, i) => ({ start: S - 40 * 3600 + i * INTERVAL, status: STATUS.Settled, up: 1n, down: 1n }));
    const zero: R = { start: 0, status: STATUS.None, up: 0n, down: 0n, open: 0 };
    // The old node's roundCount is 8; roundOf(9) answers the all-zero struct, as the contract does for an unknown id.
    old.rounds = new Proxy(settled, { get: (t, p, r) => (p === '8' ? zero : Reflect.get(t, p, r)) });
    // The earlier run saw round 9 active (booked just after the deadline); the watch is judging only slot S now.
    const nowS = deadline + 340;
    const meta = structuredClone(old.meta);
    meta.active = [9];
    meta.historyCursor = 9;
    meta.slotSince = S - 3600;
    meta.slotJudgedTo = S - INTERVAL;
    meta.starts = settled.map((r) => r.start);
    old.meta = meta;
    old.now = nowS * 1000;
    old.headLagS = 330; // head block time = deadline + 10 s: strictly past the deadline, before round 9 was booked
    fresh.now = nowS * 1000;
    fresh.extras.houseActive = [9n, 0n]; // the up-to-date node: house 1 holds round 9
    fresh.extras.activeCount = 1n;

    const oldFetch = makeFetch(old);
    const freshFetch = makeFetch(fresh);
    const router = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith(RPC)) {
        const c = JSON.parse(String(init?.body)) as { params: [{ data: Hex }] };
        const calls = decodeFunctionData({ abi: AGGREGATE3_ABI, data: c.params[0].data }).args![0] as readonly { callData: Hex }[];
        if (isExtra(calls[0].callData)) return freshFetch(input, init);
      }
      return oldFetch(input, init);
    }) as typeof fetch;
    const d = deps(old);
    d.net = makeNet(router, () => old.now, async () => {}, old.now + 120_000, MAX_REQUESTS);

    await runWatch(cfg, d);

    const line = old.messages.find((m) => m.includes(`slot ${iso(S)}`));
    expect(line, 'slot S had no round at the head block, so it is said').toBeDefined();
    expect(line, 'the watch never read a start time for round 9: only a zero struct from a block older than its booking').not.toContain('1970-01-01');
  });
});
