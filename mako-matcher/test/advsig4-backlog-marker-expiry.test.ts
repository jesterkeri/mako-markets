// Adversary advsig4. Plan 6.2 "Cancels made on chain" (r31 d3, d4): the Worker reads OrderSignerSet and drops the account's
// orders that now fail, on a second sighting on a later tick. src/signers.ts keeps a first sighting only SIM_CONFIRM_MS
// (10 min) and queues the account again BEHIND everything already queued, SIGNER_ACCOUNTS_PER_TICK (5) accounts per tick,
// while the cancel sweep queues every account not re-checked within SIGNER_SWEEP_RECHECK_MS (10 min). A market with more
// accounts than the queue serves in ten minutes (5 per 10 s tick = 300 per 10 min) is therefore always backlogged: a revoke
// that arrives in that steady state waits behind the whole backlog for its first look, and again for its second look; the
// first sighting has aged out by then, so the second look is a first sighting again and the revoked key's order is never
// dropped by the re-check (it stays on the book and in GET /book).
import { beforeEach, describe, expect, it } from 'vitest';
import { MAX_BOOK_ORDERS, TICK_MS } from '../src/config';
import { fresh, type Harness } from './harness';
import { ids, regAccount, ZERO } from './advsig3-support';

let h: Harness;
beforeEach(async () => {
  h = await fresh('1');
});

describe('advsig4: a backlogged signer queue lets first sightings age out', () => {
  it('a revoke that arrives while a full book keeps the queue backlogged still drops the order within two hours', async () => {
    const n = MAX_BOOK_ORDERS; // one order per account: the most accounts a market can hold
    const victimAt = 500;
    let victim = await regAccount(h, 1);
    for (let i = 2; i <= n; i++) {
      const o = await regAccount(h, i);
      if (i === victimAt) victim = o;
    }
    // steady state: the sweep re-queues every account each 10 min, faster than 5 per tick can serve them
    for (let t = 0; t < 120; t++) {
      h.w.nowMs += TICK_MS;
      await h.tick();
    }
    h.w.orderSigner.delete(victim.order.maker);
    h.w.block += 10n;
    h.w.logSigner(victim.order.maker, ZERO, h.w.block - 5n);
    let goneAt = -1;
    for (let t = 1; t <= 720; t++) {
      h.w.nowMs += TICK_MS;
      await h.tick();
      if (!(await ids(h)).includes(victim.hash)) {
        goneAt = t;
        break;
      }
    }
    expect(goneAt, `the revoked key's order was still booked after 720 ticks (two hours) with ${n} accounts; first look and second look each wait behind the backlog`).toBeGreaterThan(0);
  }, 900_000);
});
