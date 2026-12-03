// Adversary R43: a fault that comes and goes. alertEpisode (alerts.ts) records ONE alert per episode and ends the
// episode at the step's next success, so that a node that is down for hours writes one row, not one per tick (R35).
// A node that fails every other tick (rate limiting, a flapping provider) ends the episode on each good tick, so the
// next bad tick starts a new one: a row per two ticks, and the 200-row table (MAX_ALERT_ROWS) turns over in minutes.
// Brief win condition: "an alert the plan requires not recorded, or recorded so often it floods the alerts table and
// pushes out an important one". Plan 6.2 "What a revert does" / 6.5: a market stopped by the settler is alerted, and
// the alert must still be there for the person who looks.
import type { Hex } from 'viem';
import { beforeEach, describe, expect, it } from 'vitest';
import { orderHash } from '../src/order';
import type { OrderTuple } from '../src/abi';
import { EXCHANGE, NOW_MS } from './fake';
import { fresh, fund, type Harness } from './harness';
import { V, signWithKey, type VecOrder } from './vectors';

const NOW_S = Math.floor(NOW_MS / 1000);

async function mk(key: string): Promise<VecOrder> {
  const order: OrderTuple = {
    salt: 43_000n,
    maker: V.keys[key].address.toLowerCase() as Hex,
    marketId: 1n,
    option: 0,
    isBuy: true,
    price: 20,
    size: 10_000_000n,
    expiration: BigInt(NOW_S + 86_400),
    nonce: 0n,
  };
  return { name: 'c', order, signature: await signWithKey(key, order), hash: orderHash(order, { chainId: 10143, exchange: EXCHANGE }) };
}

let h: Harness;
beforeEach(async () => {
  h = await fresh('1');
});

describe('adversary R43: a node that fails every other tick', () => {
  it('does not push the market_stopped alert out of the alerts table', async () => {
    const a = await mk('eoaTaker');
    fund(h.w, a.order, 10n ** 9n);
    expect((await h.place(a)).status).toBe(200);
    // the settler stops this market (an outcome the settler sends: plan 6.2 "no trace" / unknown revert rows)
    const res = await h.call('POST', '/outcome', { body: { id: `${'a'.repeat(32)}-1`, release: [], stopMarket: 'adversary sentinel: a sent transaction reverted and its trace could not be read' } });
    expect(res.status).toBe(200);
    expect((await h.alerts()).map((x) => x.code)).toContain('market_stopped');

    // the provider answers every other tick (the settler's refusal list flaps the same way)
    for (let i = 0; i < 420; i++) {
      const bad = i % 2 === 0;
      h.w.fail = bad ? () => 'down' : null;
      h.settlerDown = bad;
      h.w.nowMs += 10_000;
      await h.tick();
    }
    const codes = (await h.alerts()).map((x) => x.code);
    const rows = codes.length;
    expect(codes, `${rows} alert rows after 420 ticks; the table keeps 200`).toContain('market_stopped');
  });

  it('control: a node that stays down all that time writes one episode, and the alert stays (the R35 rule holds)', async () => {
    const a = await mk('eoaTaker');
    fund(h.w, a.order, 10n ** 9n);
    expect((await h.place(a)).status).toBe(200);
    await h.call('POST', '/outcome', { body: { id: `${'a'.repeat(32)}-1`, release: [], stopMarket: 'adversary sentinel' } });
    h.w.fail = () => 'down';
    h.settlerDown = true;
    for (let i = 0; i < 420; i++) {
      h.w.nowMs += 10_000;
      await h.tick();
    }
    expect((await h.alerts()).map((x) => x.code)).toContain('market_stopped');
  });
});
