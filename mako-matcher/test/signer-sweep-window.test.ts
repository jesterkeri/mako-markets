// The cancel sweep queues swept accounts for the order-signer re-check (advsig3: a revoke whose log a lagging log
// node never showed), but only an account not re-checked within SIGNER_SWEEP_RECHECK_MS. Without the window a quiet
// book re-checked five accounts, with their chain reads, on every tick.
import { beforeEach, describe, expect, it } from 'vitest';
import { SIGNER_SWEEP_RECHECK_MS } from '../src/config';
import { fresh, type Harness } from './harness';
import { regAccount } from './advsig3-support';

let h: Harness;
beforeEach(async () => {
  h = await fresh('1');
});

/// Chain reads aimed at `account` during one tick.
async function readsOf(h: Harness, account: string): Promise<number> {
  const before = h.w.calls.length;
  await h.tick();
  return h.w.calls.slice(before).filter((c) => (c.method === 'eth_getCode' || c.method === 'eth_getStorageAt') && c.address?.toLowerCase() === account.toLowerCase()).length;
}

describe('the sweep re-queues an account at most once per window', () => {
  it('a swept registered account is re-checked once, not again on the next ticks, and again after the window', async () => {
    const a = await regAccount(h, 1);
    const maker = a.order.maker;
    let first = 0;
    for (let i = 0; i < 9 && first === 0; i++) {
      h.w.nowMs += 10_000;
      first = await readsOf(h, maker);
    }
    expect(first, 'the sweep queued the account and the re-check read it').toBeGreaterThan(0);
    for (let i = 0; i < 9; i++) {
      h.w.nowMs += 10_000;
      expect(await readsOf(h, maker), `tick ${i} inside the window`).toBe(0);
    }
    h.w.nowMs += SIGNER_SWEEP_RECHECK_MS;
    let again = 0;
    for (let i = 0; i < 9 && again === 0; i++) {
      h.w.nowMs += 10_000;
      again = await readsOf(h, maker);
    }
    expect(again, 'read again once the window passed').toBeGreaterThan(0);
  });
});
