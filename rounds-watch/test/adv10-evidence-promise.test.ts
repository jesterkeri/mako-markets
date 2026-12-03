// Adversary pass 10. An unsettled-round alert whose report check failed (Data Streams answered 503) says "Report
// availability could not be checked; the next check repeats it." But the unsettled alert is said once, and once it is
// delivered the round is no longer due, so nothing is ever checked again and nothing is ever said again. Rule broken: an
// evidence line must not promise something that will not happen (task goals; README: "what the Data Streams API
// returned for both of the round's seconds").
import { beforeEach, describe, expect, it } from 'vitest';
import { STATUS } from '../src/abi';
import { runWatch } from '../src/run';
import { DS, deps, freshWorld, makeFetch, type World } from './world';

let w: World;
let dsCalls = 0;
const start = 1_789_000_000;
const closeS = start + 900;

function run() {
  const d = deps(w);
  const base = makeFetch(w);
  d.net.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).startsWith(DS)) {
      dsCalls++;
      return new Response('overloaded', { status: 503 });
    }
    return base(input, init);
  }) as typeof fetch;
  return runWatch(
    {
      roundsAddress: '0x00000000000000000000000000000000000A11CE',
      rpcUrl: 'https://rpc.test',
      datastreamsUrl: DS,
      datastreamsKey: 'k',
      datastreamsSecret: 's',
      intervalS: 7200,
      houses: [
        '0xe490aB83c7f247BEC7d5E04Ce04bc48D6609b550',
        '0xf301DdF76efb3F342e8c6b3b9Eb52B6D9851d801',
      ],
      wallets: [],
    },
    d,
  );
}

beforeEach(() => {
  w = freshWorld();
  dsCalls = 0;
  w.rounds = [{ start, status: STATUS.Active, up: 1n, down: 1n }];
});

describe('adversary 10: an evidence line must not promise a check that never happens', () => {
  it('if the alert says the next check repeats, a later run checks again', async () => {
    w.now = (closeS + 31 * 60) * 1000;
    await run();
    const msg = w.messages.find((m) => m.includes('UNSETTLED'));
    expect(msg, 'the unsettled alert was sent').toBeDefined();
    expect(msg).toContain('could not be checked');
    const promised = /next check repeats/.test(msg!);

    // Much later the round is still unsettled and Data Streams is asked again only if the promise is kept.
    const before = dsCalls;
    w.now += 45 * 60_000;
    await run();
    w.now += 45 * 60_000;
    await run();
    const checkedAgain = dsCalls > before;
    expect(promised && !checkedAgain, 'alert promises "the next check repeats it" but no later run checks').toBe(false);
  });
});
