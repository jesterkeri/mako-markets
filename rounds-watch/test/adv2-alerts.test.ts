// Second adversary pass on e80f3b0 (low-wallet and missed-slot alerts). Each test names an alert the owner is owed, or a
// claim an alert makes, that the code gets wrong. Uses the package's own fake chain (world.ts); nothing leaves the machine.

import { decodeFunctionData, encodeFunctionData, encodeFunctionResult, type Hex } from 'viem';
import { beforeEach, describe, expect, it } from 'vitest';
import { STATUS, WATCH_ABI } from '../src/abi';
import { MAX_REQUESTS } from '../src/constants';
import { SLOT_GRACE_S } from '../src/extras';
import { AGGREGATE3_ABI, MULTICALL3 } from '../src/multicall';
import { makeNet } from '../src/net';
import { runWatch } from '../src/run';
import { MIN_LEAD_S } from '../../rounds-scheduler/src/plan';
import { cfg, deps, freshWorld, INTERVAL, KEEPER, makeFetch, MON, ROUNDS, RPC, type R, type World } from './world';

let w: World;
beforeEach(() => {
  w = freshWorld();
  w.now = 1_789_000_000_000;
});

const S = 248_547 * INTERVAL; // an odd slot index: house 2's slot (index 1 in cfg.houses)
const deadline = S - MIN_LEAD_S;
const at = (s: number) => (w.now = s * 1000);
const round = (start: number, status: number = STATUS.Active): R => ({ start, status, up: 1n, down: 1n });

/// The package's fake chain, except that `override` may answer a request first (return null to fall through).
function depsWith(override: (c: { id: number; params: [{ to: Hex; data: Hex }] }, n: number) => Response | null) {
  const base = makeFetch(w);
  let n = 0;
  const wrapped = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).startsWith(RPC)) {
      const c = JSON.parse(String(init?.body)) as { id: number; params: [{ to: Hex; data: Hex }] };
      const r = override(c, n++);
      if (r) return r;
    }
    return base(input, init);
  }) as typeof fetch;
  const d = deps(w);
  d.net = makeNet(wrapped, () => w.now, async () => {}, w.now + 120_000, MAX_REQUESTS);
  return d;
}

const roundCountData = encodeFunctionData({ abi: WATCH_ABI, functionName: 'roundCount' });

describe('a low wallet is said whenever the wallet read itself works', () => {
  it('says the low keeper when the rounds contract answers roundCount with empty data (a lagging or broken node)', async () => {
    w.meta.slotSince = 4_000_000_000;
    w.extras.balances[KEEPER.toLowerCase()] = MON; // threshold 3: really low
    // the first request is the head read (one Multicall3 call): roundCount answers success with empty data
    const d = depsWith((c, n) => {
      if (n !== 0) return null;
      const calls = decodeFunctionData({ abi: AGGREGATE3_ABI, data: c.params[0].data }).args![0] as readonly { target: Hex; callData: Hex }[];
      expect(calls[0].callData).toBe(roundCountData);
      return Response.json({
        jsonrpc: '2.0',
        id: c.id,
        result: encodeFunctionResult({ abi: AGGREGATE3_ABI, functionName: 'aggregate3', result: calls.map(() => ({ success: true, returnData: '0x' as Hex })) }),
      });
    });
    const o = await runWatch(cfg, d);
    expect(o.status).toBe('rpc-error'); // the round read is bad, so no ok ping: that part is right
    expect(w.messages.join('\n')).toContain('keeper'); // but the wallet really is low, and its read is a separate request
  });

  it('says the low keeper when roundOf returns data that does not decode', async () => {
    w.meta.slotSince = 4_000_000_000;
    w.rounds = [round(S - 3600)];
    w.extras.balances[KEEPER.toLowerCase()] = MON;
    // the second request is the round read (the head read is the first): answer success=true with data that is not a Round
    const d = depsWith((c, n) =>
      c.params[0].to.toLowerCase() === MULTICALL3.toLowerCase() && n === 1
        ? Response.json({
            jsonrpc: '2.0',
            id: c.id,
            result: encodeFunctionResult({ abi: AGGREGATE3_ABI, functionName: 'aggregate3', result: [{ success: true, returnData: '0x1234' }] }),
          })
        : null,
    );
    const o = await runWatch(cfg, d);
    expect(o.status).toBe('rpc-error');
    expect(w.messages.join('\n')).toContain('keeper');
  });
});

describe('a missed slot alert does not blame the scheduler for a skip the scheduler makes by design', () => {
  it('house busy at the scheduler last chance, freed minutes before the deadline: the skip is by design (too-soon)', async () => {
    // Slot S is house 2's. Its previous round (slot S - 4 h) was never refunded, so house 2 was busy at every scheduler
    // tick up to S - 15 min. The keeper refunds it at S - 700 s. The scheduler's next tick is then inside its lead margin
    // (rounds-scheduler/src/plan.ts: slot < now + MIN_LEAD_S + LEAD_MARGIN_S is skipped as 'too-soon'), so nothing is
    // booked, by design. The watch has SEEN the house busy a few minutes earlier.
    w.rounds = [{ start: S - 2 * INTERVAL, status: STATUS.Active, up: 1n, down: 0n }];
    w.extras.houseActive = [0n, 1n];
    at(S - 3600);
    await runWatch(cfg, deps(w));
    at(S - 900);
    await runWatch(cfg, deps(w)); // house 2 still busy: the scheduler skipped S as house-busy at this tick
    w.rounds = [{ start: S - 2 * INTERVAL, status: STATUS.Refunded, reason: 1, up: 1n, down: 0n }];
    w.extras.houseActive = [0n, 0n]; // refunded at S - 700 s
    at(deadline + SLOT_GRACE_S);
    await runWatch(cfg, deps(w));
    const said = w.messages.join('\n');
    expect(said).toContain('NO round');
    // Sending the owner to the scheduler's logs, DRY_RUN and key, and calling its behaviour a non-match, is false here.
    expect(said).not.toContain('does NOT match');
  });
});
