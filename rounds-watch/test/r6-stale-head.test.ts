// Adversary pass 14 fix: a head block more than HEAD_STALE_S behind the Worker clock is an RPC failure (no ping); at
// exactly HEAD_STALE_S it is still a view of the chain and a quiet run pings ok.
import { beforeEach, describe, expect, it } from 'vitest';
import { HEAD_STALE_S, runWatch } from '../src/run';
import { cfg, deps, freshWorld, type World } from './world';

let w: World;
beforeEach(() => {
  w = freshWorld();
  w.now = 1_789_000_000_000;
  for (const b of Object.keys(w.extras.balances)) delete w.extras.balances[b];
});

describe('r6: a stale head', () => {
  it('at HEAD_STALE_S behind: a view of the chain, ok', async () => {
    w.headLagS = HEAD_STALE_S;
    const out = await runWatch(cfg, deps(w));
    expect(out.status).toBe('quiet');
    expect(w.pings.map((p) => p.kind)).toEqual(['ok']);
  });
  it('one second more: an RPC failure, no ping', async () => {
    w.headLagS = HEAD_STALE_S + 1;
    const out = await runWatch(cfg, deps(w));
    expect(out.status).toBe('rpc-error');
    expect(w.pings).toEqual([]);
  });
});
