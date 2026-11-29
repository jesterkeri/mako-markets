// Adversary R35. Plan 6.2 revert table: a stop "stops matching in that market and alerts". The market object keeps
// its alerts in a table bounded to the newest MAX_ALERT_ROWS (src/config.ts), and under a persistent node or settler
// outage the alarm tick writes a fresh `log_read_failed` and `refusal_list_unreadable` row on EVERY tick (10 s). A
// stop alert recorded before an outage is therefore pushed out of the table after MAX_ALERT_ROWS / 2 ticks (about
// 17 minutes), so an outage erases the record of the stop that the people who restart the market read.
import { beforeEach, describe, expect, it } from 'vitest';
import type { Hex } from 'viem';
import type { OrderTuple } from '../src/abi';
import { MAX_ALERT_ROWS } from '../src/config';
import { orderHash } from '../src/order';
import { EXCHANGE, NOW_MS } from './fake';
import { fresh, fund, type Harness } from './harness';
import { V, signWithKey, type VecOrder } from './vectors';

const NOW_S = Math.floor(NOW_MS / 1000);
let salt = 35_500n;
async function mk(key: string, over: Partial<OrderTuple> = {}): Promise<VecOrder> {
  const order: OrderTuple = { salt: salt++, maker: V.keys[key].address.toLowerCase() as Hex, marketId: 1n, option: 0, isBuy: true, price: 20, size: 10_000_000n, expiration: BigInt(NOW_S + 86_400), nonce: 0n, ...over };
  return { name: 'c', order, signature: await signWithKey(key, order), hash: orderHash(order, { chainId: 10143, exchange: EXCHANGE }) };
}
let h: Harness;
beforeEach(async () => {
  h = await fresh('1');
});

describe('adversary R35: an outage does not erase the record of a market stop', () => {
  it('market_stopped is still in the alerts table after an outage of MAX_ALERT_ROWS ticks', async () => {
    const a = await mk('eoaTaker');
    fund(h.w, a.order, 10n ** 9n);
    expect((await h.place(a)).status).toBe(200);
    expect((await h.call('POST', '/outcome', { body: { id: `${'ee'.repeat(16)}-1`, stopMarket: 'an unrecognised revert (none)', release: [] } })).status).toBe(200);
    expect((await h.alerts()).some((r) => r.code === 'market_stopped')).toBe(true);

    h.w.fail = () => 'down';
    h.settlerDown = true;
    for (let i = 0; i < MAX_ALERT_ROWS; i++) {
      h.w.nowMs += 10_000;
      await h.tick();
    }
    expect((await h.alerts()).some((r) => r.code === 'market_stopped')).toBe(true);
  });
});
