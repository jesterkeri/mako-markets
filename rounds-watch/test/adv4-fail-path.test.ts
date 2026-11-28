// Adversary pass 4 on 799ccb5. Owner amendment (2026-11-28): a wallet below its threshold is said on Telegram only, and "if the
// Telegram send fails, Healthchecks /fail must still be reached". The failed-round-read path (walletsOnFail) sends the low
// wallet to Telegram and, when Telegram refuses it, swallows that failure: the run stays 'rpc-error', which sends no ping.
import { decodeFunctionData, type Hex } from 'viem';
import { beforeEach, describe, expect, it } from 'vitest';
import { WATCH_ABI } from '../src/abi';
import { MAX_REQUESTS } from '../src/constants';
import { AGGREGATE3_ABI, MULTICALL3 } from '../src/multicall';
import { makeNet } from '../src/net';
import { runWatch } from '../src/run';
import { cfg, deps, freshWorld, KEEPER, makeFetch, MON, RPC, type World } from './world';

let w: World;
beforeEach(() => {
  w = freshWorld();
  w.now = 1_789_000_000_000;
  w.meta.slotSince = 4_000_000_000; // no slot is judged here
});

/// The package's fake chain, except that the Multicall3 round read (roundOf) is refused with HTTP 503 and the balance read works.
function depsRoundReadDown() {
  const base = makeFetch(w);
  const wrapped = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).startsWith(RPC)) {
      const c = JSON.parse(String(init?.body)) as { params: [{ to: Hex; data: Hex }] };
      if (c.params[0].to.toLowerCase() === MULTICALL3.toLowerCase()) {
        const calls = decodeFunctionData({ abi: AGGREGATE3_ABI, data: c.params[0].data }).args![0] as readonly { callData: Hex }[];
        let isRoundOf = false;
        try {
          isRoundOf = decodeFunctionData({ abi: WATCH_ABI, data: calls[0].callData }).functionName === 'roundOf';
        } catch {
          /* not a round read */
        }
        if (isRoundOf) return new Response('limited', { status: 503 });
      }
    }
    return base(input, init);
  }) as typeof fetch;
  const d = deps(w);
  d.net = makeNet(wrapped, () => w.now, async () => {}, w.now + 120_000, MAX_REQUESTS);
  return d;
}

describe('adversary 4: Telegram failing for a low wallet while the round read fails', () => {
  it('still reaches Healthchecks /fail (owner amendment 2026-11-28), not silence', async () => {
    w.rounds = [{ start: 1_789_000_000 - 3600, status: 1, up: 1n, down: 1n }]; // one round, so a round read is made
    w.extras.balances[KEEPER.toLowerCase()] = MON; // keeper below its 3 MON threshold
    w.telegramOk = false;
    const o = await runWatch(cfg, depsRoundReadDown());
    expect(o.status).toBe('rpc-error'); // the round read did fail
    expect(w.messages).toHaveLength(1); // the low keeper was tried on Telegram, and Telegram refused it
    expect(w.meta.walletAlerted).toEqual({}); // so it was not said
    expect(w.pings.map((p) => p.kind)).toContain('fail');
  });

  // Control added by the main session: when Telegram delivers the line, the failed read stays a plain rpc-error with no ping.
  it('control: Telegram delivers the low wallet during a failed round read, so no ping is sent', async () => {
    w.rounds = [{ start: 1_789_000_000 - 3600, status: 1, up: 1n, down: 1n }];
    w.extras.balances[KEEPER.toLowerCase()] = MON;
    const o = await runWatch(cfg, depsRoundReadDown());
    expect(o.status).toBe('rpc-error');
    expect(w.messages).toHaveLength(1);
    expect(Object.keys(w.meta.walletAlerted)).toHaveLength(1);
    expect(w.pings).toEqual([]);
  });
});
