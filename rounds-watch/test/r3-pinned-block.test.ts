// Adversary pass 11 fix: the round reads are pinned to the block the head read ran at, so a later request served by
// another (older) node cannot mix its state with the head's count and time.
import { beforeEach, describe, expect, it } from 'vitest';
import { STATUS } from '../src/abi';
import { MAX_REQUESTS } from '../src/constants';
import { makeNet } from '../src/net';
import { runWatch } from '../src/run';
import { cfg, deps, freshWorld, makeFetch, RPC, type World } from './world';

let w: World;
beforeEach(() => {
  w = freshWorld();
  w.now = 1_789_000_000_000;
});

describe('round reads use the head read block', () => {
  it('the round read names the block number the head read answered, never latest', async () => {
    w.rounds = [{ start: 1_789_000_000 - 3000, status: STATUS.Active, up: 1n, down: 1n }];
    const chain = makeFetch(w);
    const tags: unknown[] = [];
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith(RPC)) tags.push((JSON.parse(String(init?.body)) as { params: unknown[] }).params[1]);
      return chain(input, init);
    }) as typeof fetch;
    await runWatch(cfg, { ...deps(w), net: makeNet(fetchFn, () => w.now, async () => {}, w.now + 120_000, MAX_REQUESTS) });
    // head (latest), rounds (pinned: the fake numbers each block by its time), balances (latest)
    expect(tags).toEqual(['latest', '0x' + (1_789_000_000).toString(16), 'latest']);
  });
});
