// Adversary advsig6. Plan 6.2 "Cancels made on chain" (r31 d3, d4) and the goal "one account's churn must not keep other
// accounts from their turn". src/signers.ts puts every account with a first sighting at the FRONT of the logged queue
// (`next = [...confirm, ...]`) so its second look is the next tick. A Safe with two owners K1 and K2 that holds one
// order signed by each and moves its registration (and with it the owner check) from K1 to K2 and back every tick, one
// `setOrderSigner` a tick, fails a different order on every look: a pass clears that order's marker, so the order that
// failed last tick passes now and the other one is a fresh first sighting again. The account is therefore a first
// sighting on EVERY tick and sits at the front for good. SIGNER_ACCOUNTS_PER_TICK such accounts take every slot of the
// logged queue, and an account queued behind them (its own revoke logged) is never looked at. The sweep does not rescue
// it either: queueSweptAccounts skips an account already in the logged queue and `waiting` excludes it, so a logged
// victim is served by neither queue, worse than a victim whose Safe emitted no log at all.
import { beforeEach, describe, expect, it } from 'vitest';
import type { Hex } from 'viem';
import type { OrderTuple } from '../src/abi';
import { SIGNER_ACCOUNTS_PER_TICK, TICK_MS } from '../src/config';
import { orderHash } from '../src/order';
import { fresh, fund, type Harness } from './harness';
import { EXCHANGE } from './fake';
import { signWithKey, V, type VecOrder } from './vectors';
import { ids, NOW_S, regAccount, ZERO } from './advsig3-support';

const K1 = V.keys.safeOwnerTaker.address.toLowerCase() as Hex;
const K2 = V.keys.safeOwnerStranger.address.toLowerCase() as Hex;
let salt = 4_000_000n;

let h: Harness;
beforeEach(async () => {
  h = await fresh('1');
});

/// The Safe's registration and owner check move together to `key` (a 2-owner Safe that swaps its registered key), one log.
function register(maker: Hex, key: Hex): void {
  h.w.orderSigner.set(maker, key);
  h.w.safeOwner.set(maker, key);
  h.w.logSigner(maker, key, h.w.block);
}

/// A Safe that holds one order signed by K1 (booked while K1 was registered) and one signed by K2 (booked while K2 was).
async function twoKeySafe(n: number): Promise<{ maker: Hex; o1: VecOrder; o2: VecOrder }> {
  const maker = `0x5afe${(0xa000 + n).toString(16).padStart(36, '0')}` as Hex;
  h.w.addSafe(maker, K1);
  const mk = async (keyName: string, price: number): Promise<VecOrder> => {
    const order: OrderTuple = { salt: salt++, maker, marketId: 1n, option: 0, isBuy: true, price, size: 10_000_000n, expiration: BigInt(NOW_S + 86_400), nonce: 0n };
    const o: VecOrder = { name: 'two-key', order, signature: await signWithKey(keyName, order), hash: orderHash(order, { chainId: 10143, exchange: EXCHANGE }) };
    fund(h.w, order, 10n ** 9n);
    return o;
  };
  register(maker, K1);
  const o1 = await mk('safeOwnerTaker', 21);
  expect((await h.place(o1)).status, 'K1 order booked while K1 is registered').toBe(200);
  register(maker, K2);
  const o2 = await mk('safeOwnerStranger', 22);
  expect((await h.place(o2)).status, 'K2 order booked while K2 is registered').toBe(200);
  return { maker, o1, o2 };
}

/// Ticks until the victim's order is off the book; returns the tick, or -1. `hog` accounts flip their key every tick.
async function run(hog: number, ticks: number): Promise<number> {
  const hogs: Hex[] = [];
  for (let i = 0; i < hog; i++) hogs.push((await twoKeySafe(i)).maker);
  const victim = await regAccount(h, 1);
  // every hog logs first (its registration stays K2), the victim's revoke is logged after them: the victim queues behind them
  h.w.block += 10n;
  for (const m of hogs) register(m, K2);
  h.w.orderSigner.delete(victim.order.maker);
  h.w.logSigner(victim.order.maker, ZERO, h.w.block);
  for (let t = 1; t <= ticks; t++) {
    h.w.nowMs += TICK_MS;
    await h.tick();
    if (!(await ids(h)).includes(victim.hash)) return t;
    // every hog moves its key the other way: the order that failed this tick passes next tick, the other fails
    h.w.block += 5n;
    for (const m of hogs) register(m, h.w.orderSigner.get(m) === K1 ? K2 : K1);
  }
  return -1;
}

describe('advsig6: first-sighting accounts must not hold the front of the logged queue for good', () => {
  it('control: with no flipping accounts a revoked registration is dropped within a few ticks', async () => {
    const t = await run(0, 20);
    expect(t, 'victim dropped without hogs').toBeGreaterThan(0);
  });

  it(`${SIGNER_ACCOUNTS_PER_TICK} two-owner Safes moving their registration every tick do not keep a revoked registration's order booked for 150 ticks`, async () => {
    const t = await run(SIGNER_ACCOUNTS_PER_TICK, 150);
    expect(t, 'the order of a Safe that revoked its registration (logged) is still booked after 150 ticks of the churn').toBeGreaterThan(0);
  }, 600_000);
});
