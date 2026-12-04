// Adversary advsig5. Plan 6.2 "Cancels made on chain" and goal "a revoked or removed key's order must not stay booked
// for good": the exchange emits no log when a Safe removes an owner, so the only way the Worker sees that a registered
// key is no longer an owner is the cancel sweep's background re-check (src/signers.ts queueSweptAccounts). That queue
// is served only with the slots the logged queue leaves (SIGNER_ACCOUNTS_PER_TICK - first.length). `setOrderSigner` is
// callable by any account for itself and emits on every call, so SIGNER_ACCOUNTS_PER_TICK accounts that each hold one
// resting registered order and each call it once per tick keep the logged queue full on every tick: the sweep queue is
// never served and an order whose Safe removed its owner is never re-checked.
import { beforeEach, describe, expect, it } from 'vitest';
import type { Hex } from 'viem';
import { SIGNER_ACCOUNTS_PER_TICK, TICK_MS } from '../src/config';
import { fresh, type Harness } from './harness';
import { ids, regAccount, OWNER } from './advsig3-support';

const OTHER_OWNER = '0x00000000000000000000000000000000000000b0' as Hex;

let h: Harness;
beforeEach(async () => {
  h = await fresh('1');
});

/// Returns the tick on which the victim's order left the book, or -1.
async function run(flooders: number, ticks: number): Promise<number> {
  const victim = await regAccount(h, 1);
  const attackers: Hex[] = [];
  for (let i = 0; i < flooders; i++) attackers.push((await regAccount(h, 100 + i)).order.maker);
  // the victim's Safe removes the registered key as an owner: no exchange log is emitted for that
  h.w.safeOwner.set(victim.order.maker, OTHER_OWNER);
  for (let t = 1; t <= ticks; t++) {
    h.w.nowMs += TICK_MS;
    h.w.block += 5n;
    // each attacker account calls setOrderSigner for itself, re-registering the same key (a legal call, one log)
    for (const a of attackers) h.w.logSigner(a, OWNER, h.w.block - 1n);
    await h.tick();
    if (!(await ids(h)).includes(victim.hash)) return t;
  }
  return -1;
}

describe('advsig5: logged re-checks must not starve the sweep that catches an owner removal', () => {
  it('control: with no flood the removed owner is caught by the sweep within 40 ticks', async () => {
    const t = await run(0, 40);
    expect(t, 'victim dropped without a flood').toBeGreaterThan(0);
  });

  it('control: one account fewer than the quota re-registering every tick still lets the sweep catch it', async () => {
    const t = await run(SIGNER_ACCOUNTS_PER_TICK - 1, 200);
    expect(t, 'victim dropped with a flood one below the quota').toBeGreaterThan(0);
  }, 300_000);

  it(`${SIGNER_ACCOUNTS_PER_TICK} accounts re-registering their key every tick do not keep the victim's order booked for 200 ticks`, async () => {
    const t = await run(SIGNER_ACCOUNTS_PER_TICK, 200);
    expect(t, 'the order of a Safe whose owner was removed is still booked after 200 ticks of the flood').toBeGreaterThan(0);
  }, 300_000);
});
