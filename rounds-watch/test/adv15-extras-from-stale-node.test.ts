// Adversary pass 15. Two nodes behind one URL: the head and round reads are answered by a fresh node, but the wallet-balance
// read (its own request, no block pinned, no block time asked) is answered by a replica stuck 6 h behind, whose balances are
// the old, pre-drain ones. The head check (pass 14) passes because the head request hit the fresh node, so the run is
// normal, and every stale balance counts as a "read" of the wallet: after 15 minutes of them a delivered low-wallet alert is
// ended, and when the balance is read from the fresh node again it is said a second time, 35 minutes after the first.
// Spec: "it ends only once every read for 15 minutes shows it at or above its threshold" and "again no sooner than 6 hours
// after the last delivered alert while it stays below", under faults "a lagging, stuck or load-balanced node (different
// requests answered by different nodes)". The stale node is modelled faithfully: it answers an older block's state AND its
// older time for every block view it is asked, so a fix that asks the balance read for its block time can see it.
import { decodeFunctionData, type Hex } from 'viem';
import { beforeEach, describe, expect, it } from 'vitest';
import { MAX_REQUESTS } from '../src/constants';
import { AGGREGATE3_ABI, MULTICALL3 } from '../src/multicall';
import { makeNet } from '../src/net';
import { runWatch } from '../src/run';
import { isExtra } from './extras-fake';
import { cfg, deps, freshWorld, HOUSE1, makeFetch, MON, RPC, type World } from './world';

let w: World;
let stale: World;

/// One URL, two nodes: any request carrying a balance or house-state read goes to the stale replica.
function balancer(): typeof fetch {
  const fresh = makeFetch(w);
  const old = makeFetch(stale);
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).startsWith(RPC)) {
      const c = JSON.parse(String(init?.body)) as { params: [{ to: Hex; data: Hex }] };
      const { to, data } = c.params[0];
      if (to.toLowerCase() === MULTICALL3.toLowerCase()) {
        const { args } = decodeFunctionData({ abi: AGGREGATE3_ABI, data });
        const calls = args![0] as readonly { callData: Hex }[];
        if (calls.some((x) => isExtra(x.callData))) return old(input, init);
      }
    }
    return fresh(input, init);
  }) as typeof fetch;
}

const run = () => {
  stale.now = w.now;
  const d = deps(w);
  d.net = makeNet(balancer(), () => w.now, async () => {}, w.now + 120_000, MAX_REQUESTS);
  return runWatch(cfg, d);
};

beforeEach(() => {
  w = freshWorld();
  stale = freshWorld();
  w.now = 1_789_000_000_000;
  stale.now = w.now;
  stale.headLagS = 6 * 3600;
  w.meta.slotSince = 4_000_000_000; // no slot is judged here
});

describe('adversary 15: a stale node answering only the balance read must not end a wallet alert', () => {
  it('says a wallet that stays low once in 6 hours, although 30 minutes of balance reads came from a 6-hour-old replica', async () => {
    // the replica still holds the old 50 MON; really house-1 holds 1 MON (threshold 1.5)
    stale.extras.balances[HOUSE1.toLowerCase()] = 50n * MON;
    // first run: the balance read is answered by the fresh node (the replica is not in the rotation yet)
    w.extras.balances[HOUSE1.toLowerCase()] = MON;
    const first = deps(w);
    await runWatch(cfg, first);
    expect(w.messages.filter((m) => m.includes('house-1'))).toHaveLength(1);

    for (let i = 0; i < 6; i++) {
      w.now += 300_000;
      await run();
    }

    // the replica leaves the rotation: the balance read is fresh again, and the wallet is still low
    stale.extras.balances[HOUSE1.toLowerCase()] = MON;
    stale.headLagS = 0;
    w.now += 300_000;
    await run();
    w.now += 300_000;
    await run();

    expect(w.messages.filter((m) => m.includes('house-1')), 'the wallet was repeated 35 minutes after its last delivery').toHaveLength(1);
  });
});
