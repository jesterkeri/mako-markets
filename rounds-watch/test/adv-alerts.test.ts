// Adversary pass on 43ffe84 (low-wallet and missed-slot alerts). Each test names a claim a missed-slot alert makes, or an
// alert a low wallet is owed, that the code gets wrong. Uses the package's own fake chain (world.ts); nothing leaves the
// machine.

import { decodeFunctionData, decodeFunctionResult, encodeFunctionResult, type Hex } from 'viem';
import { beforeEach, describe, expect, it } from 'vitest';
import { STATUS } from '../src/abi';
import { MAX_REQUESTS } from '../src/constants';
import { EXTRA_ABI, SLOT_GRACE_S } from '../src/extras';
import { AGGREGATE3_ABI, MULTICALL3 } from '../src/multicall';
import { makeNet } from '../src/net';
import { runWatch } from '../src/run';
import { MIN_LEAD_S } from '../../rounds-scheduler/src/plan';
import { cfg, deps, freshWorld, INTERVAL, KEEPER, makeFetch, MON, RPC, type R, type World } from './world';

let w: World;
beforeEach(() => {
  w = freshWorld();
  w.now = 1_789_000_000_000;
});

const S = 248_547 * INTERVAL; // an odd slot index: house 2's slot (index 1 in cfg.houses)
const deadline = S - MIN_LEAD_S;
const at = (s: number) => (w.now = s * 1000);
const round = (start: number, status: number = STATUS.Active): R => ({ start, status, up: 1n, down: 1n });
const isoS = (s: number) => new Date(s * 1000).toISOString().replace('.000Z', 'Z');

type Inner = { target: Hex; callData: Hex };
const innerCalls = (data: Hex) => decodeFunctionData({ abi: AGGREGATE3_ABI, data }).args![0] as readonly Inner[];

/// The package's fake chain with a hook on every Multicall3 request: `failInner` makes single inner reads fail (the
/// Multicall3 call itself still answers), `failWhole` makes the whole request answer HTTP 503.
function depsWith(opts: { failInner?: (c: Inner) => boolean; failWhole?: (calls: readonly Inner[]) => boolean }) {
  const base = makeFetch(w);
  const wrapped = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).startsWith(RPC)) {
      const c = JSON.parse(String(init?.body)) as { id: number; params: [{ to: Hex; data: Hex }] };
      if (c.params[0].to.toLowerCase() === MULTICALL3.toLowerCase()) {
        const calls = innerCalls(c.params[0].data);
        if (opts.failWhole?.(calls)) return new Response('limited', { status: 503 });
        if (opts.failInner) {
          const body = (await (await base(input, init)).json()) as { result: Hex };
          const out = decodeFunctionResult({ abi: AGGREGATE3_ABI, functionName: 'aggregate3', data: body.result });
          const patched = out.map((r, i) => (opts.failInner!(calls[i]) ? { success: false, returnData: '0x' as Hex } : r));
          return Response.json({ jsonrpc: '2.0', id: c.id, result: encodeFunctionResult({ abi: AGGREGATE3_ABI, functionName: 'aggregate3', result: patched }) });
        }
      }
    }
    return base(input, init);
  }) as typeof fetch;
  const d = deps(w);
  d.net = makeNet(wrapped, () => w.now, async () => {}, w.now + 120_000, MAX_REQUESTS);
  return d;
}

const fnOf = (data: Hex): string | null => {
  try {
    return decodeFunctionData({ abi: EXTRA_ABI, data }).functionName;
  } catch {
    return null;
  }
};

describe('adversary: what a missed-slot alert says about the scheduler', () => {
  it('a round booked for a LATER slot of the same house, after the deadline, is not "the by-design house-busy skip"', async () => {
    // The scheduler fails to book slot S at its last chance (S - 15 min), is healthy again at S - 10 min, and then books
    // slot S + 4 h (the same house as S: house 2) because that house is free. A minute later the watch judges S: the house
    // now holds an unfinished round, but one that starts AFTER S, so it cannot be why S was skipped. The scheduler broke;
    // the alert must not send Joshua to the keeper.
    at(S - 3600);
    await runWatch(cfg, deps(w));
    w.rounds = [round(S + 2 * INTERVAL)];
    w.extras.houseActive = [0n, 1n]; // house 2 holds round 1
    at(deadline + SLOT_GRACE_S);
    await runWatch(cfg, deps(w));
    const said = w.messages.find((m) => m.includes(isoS(S)));
    expect(said).toBeDefined();
    expect(said).not.toContain('MATCHES');
  });

  it('an active-round cap that could not be read is not reported as "the cap is not reached"', async () => {
    at(S - 3600);
    await runWatch(cfg, deps(w));
    w.extras.activeCount = 10n; // the cap really is reached
    w.extras.maxActive = 10n;
    at(deadline + SLOT_GRACE_S);
    // MAX_ACTIVE_ROUNDS fails inside the Multicall3 call; everything else answers
    await runWatch(cfg, depsWith({ failInner: (c) => fnOf(c.callData) === 'MAX_ACTIVE_ROUNDS' }));
    const said = w.messages.find((m) => m.includes(isoS(S)));
    expect(said).toBeDefined();
    expect(said).not.toContain('cap is not reached');
  });
});

describe('adversary: a low wallet is said even when the round read of the same run fails', () => {
  it('the keeper below its threshold reaches Telegram although the Multicall3 round read was refused', async () => {
    w.meta.slotSince = 4_000_000_000;
    w.rounds = [round(w.now / 1000 + 3600)];
    w.extras.balances[KEEPER.toLowerCase()] = MON; // threshold 3 MON
    // the round read (a Multicall3 call whose first read is not a wallet or house read) is refused; the wallet read answers
    await runWatch(cfg, depsWith({ failWhole: (calls) => fnOf(calls[0].callData) === null }));
    expect(w.messages.join('\n')).toContain('keeper');
  });
});
