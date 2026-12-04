// Adversary advsig3. R41 (test/adv41-lagging-logs.test.ts) showed that a provider fronting several nodes can answer
// eth_blockNumber from a node ahead of the one that answers eth_getLogs, which returns an empty list (no error) for
// blocks it has not indexed, so the cursor moves past a cancel for good; the fix was a per-tick state sweep
// (sweepCancels) that finds cancels the logs missed. The same hole exists for `OrderSignerSet`: nothing but the log
// ever queues an account for a re-check, and the sweep reads only `orders(hash)` and `nonces(maker)`.
// Plan 6.2 "Cancels made on chain": an `OrderSignerSet` makes the account's resting orders be checked again, and §4.5:
// "Revoking, or replacing key A by key B, voids at once every resting order key A signed for that account".
import { beforeEach, describe, expect, it } from 'vitest';
import type { Hex } from 'viem';
import { fresh, type Harness } from './harness';
import { ids, regAccount, ZERO } from './advsig3-support';

let h: Harness;
beforeEach(async () => {
  h = await fresh('1');
});

/// The node answering eth_getLogs has indexed only up to `logHead`; for a range past it, it answers an empty list.
const logsBehind = (logHead: bigint) => async (method: string, params: unknown[]) => {
  if (method !== 'eth_getLogs') return null;
  const f = params[0] as { toBlock: Hex };
  if (BigInt(f.toBlock) <= logHead) return null;
  return { result: [] };
};

describe('advsig3: an OrderSignerSet mined in blocks the log node had not indexed', () => {
  it('control: a cancel mined there is found by the state sweep once the node answers the state', async () => {
    const a = await regAccount(h, 1);
    h.w.block = 5030n;
    h.w.logCancelled(a.hash, a.order.maker, 5025n);
    h.w.hooks = logsBehind(5010n);
    await h.tick();
    h.w.hooks = null;
    h.w.block = 5040n;
    for (let i = 0; i < 12; i++) {
      h.w.nowMs += 10_000;
      await h.tick();
    }
    expect(await ids(h)).toEqual([]);
  });

  it('a revoke mined there still takes the registered order off the book within a bounded number of ticks', async () => {
    const a = await regAccount(h, 1);
    // The chain is at 5030 and the Safe revoked its signer at 5025. The log node has indexed up to 5010.
    h.w.orderSigner.delete(a.order.maker);
    h.w.block = 5030n;
    h.w.logSigner(a.order.maker, ZERO, 5025n);
    h.w.hooks = logsBehind(5010n);
    await h.tick();
    expect(await ids(h)).toEqual([a.hash]); // not seen yet: expected, the node was behind

    // The log node catches up. The chain is quiet; later ticks must find the revoke through the state, as R41 does for
    // a cancel (the sweep covers a 1,000-order book in 8 ticks; 40 is far beyond any bound the plan allows).
    h.w.hooks = null;
    h.w.block = 5040n;
    for (let i = 0; i < 40; i++) {
      h.w.nowMs += 10_000;
      await h.tick();
    }
    expect(await ids(h), 'the revoked key\'s order is still resting although the contract refuses it').toEqual([]);
  });
});
