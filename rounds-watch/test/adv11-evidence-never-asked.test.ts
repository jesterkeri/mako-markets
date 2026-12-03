// Adversary pass 11. Slow Data Streams and RPC (every answer takes 9 s, inside the 10 s timeout) and four rounds due
// at once. Reads stop 25 s before the run deadline, so the last report checks return kind 'deadline' without any request
// being sent. reportState stores that as evidence "unknown (deadline)", the round counts as checked, and the unsettled
// alert is delivered once: "At <time> the Data Streams API returned: start ... unknown (deadline) ... this alert is not
// repeated". The API was never asked, and no later run asks (the alert is said, the round is no longer due).
// Spec (brief): the round alerts are "each said once with what the Data Streams API returned for its two seconds"; a line
// must not "claim something the watch did not read".
import { beforeEach, describe, expect, it } from 'vitest';
import { STATUS } from '../src/abi';
import { MAX_REQUESTS } from '../src/constants';
import { makeNet } from '../src/net';
import { runWatch } from '../src/run';
import { cfg, deps, DS, freshWorld, makeFetch, type World } from './world';

let w: World;
const start = 1_789_000_000;
const closeOf = (s: number) => s + 900;

beforeEach(() => {
  w = freshWorld();
  // four two-sided rounds, all 31 minutes past close at the first run
  w.rounds = [0, 1, 2, 3].map(() => ({ start, status: STATUS.Active, up: 1n, down: 1n }));
});

function slowDeps() {
  const d = deps(w);
  const base = makeFetch(w);
  const wrapped = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const res = await base(input, init);
    w.now += 9_000; // every answer takes 9 s of the run's 120 s
    return res;
  }) as typeof fetch;
  d.net = makeNet(wrapped, () => w.now, async () => {}, w.now + 120_000, MAX_REQUESTS);
  return d;
}

describe('adversary 11: an alert is never said with report checks the watch did not make', () => {
  it('does not say "unknown (deadline)" for a round whose reports were never asked for, and still says every round once', async () => {
    void DS;
    w.now = (closeOf(start) + 31 * 60) * 1000;
    await runWatch(cfg, slowDeps());
    const said = w.messages.join('\n');
    expect(said, 'a line says the API returned something for a second the API was never asked about').not.toMatch(/unknown \((deadline|budget)\)/);
    // later, fast runs must still say each of the four rounds exactly once in total
    w.now += 300_000;
    await runWatch(cfg, deps(w));
    w.now += 300_000;
    await runWatch(cfg, deps(w));
    for (let id = 1; id <= 4; id++) {
      expect(w.messages.join('\n').split(`Round ${id} is UNSETTLED`).length - 1, `round ${id} said once`).toBe(1);
    }
  });
});
