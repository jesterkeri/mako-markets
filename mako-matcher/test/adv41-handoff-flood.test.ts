// Adversary R41. While the settler's /settle answer is lost or unreadable (a runtime error page, a cut body, a reset
// settler object: `deps.settle` throws), every hand-off writes its own `handoff_unconfirmed` row. A market hands off
// one proposal per pass and per request, and each unknown answer leaves its parties marked, so the NEXT disjoint
// pair is handed off at once: one alert row per pair, none of them an episode. 200 rows is the whole alerts table
// (MAX_ALERT_ROWS), so an important alert written before the outage is pushed out.
// Plan 6.2 / slice brief "Alerts": an alert the plan requires must not be recorded so often that it floods the table
// and pushes out an important one (R35 made every other repeated fault an episode: `alertEpisode`).
import { beforeEach, describe, expect, it } from 'vitest';
import { keccak256, toBytes, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { OrderTuple } from '../src/abi';
import { MAX_ALERT_ROWS } from '../src/config';
import { ORDER_TYPES, DOMAIN_NAME, DOMAIN_VERSION, orderHash } from '../src/order';
import { EXCHANGE, NOW_MS } from './fake';
import { fresh, fund, type Harness } from './harness';
import { body } from './vectors';

const NOW_S = Math.floor(NOW_MS / 1000);
let n = 0;

/// A wallet from a public label (it controls nothing), and an order signed by it.
async function signed(isBuy: boolean) {
  const acct = privateKeyToAccount(keccak256(toBytes(`adv41-flood-${n}`)));
  const order: OrderTuple = {
    salt: BigInt(41_000 + n++),
    maker: acct.address.toLowerCase() as Hex,
    marketId: 1n,
    option: 0,
    isBuy,
    price: 20,
    size: 10_000_000n,
    expiration: BigInt(NOW_S + 86_400),
    nonce: 0n,
  };
  const signature = await acct.signTypedData({ domain: { name: DOMAIN_NAME, version: DOMAIN_VERSION, chainId: 10143, verifyingContract: EXCHANGE }, types: ORDER_TYPES, primaryType: 'Order', message: order });
  void orderHash;
  return { order, signature };
}

let h: Harness;
beforeEach(async () => {
  h = await fresh('1');
});

describe('adv41: a lost hand-off answer must not flood the alerts table', () => {
  it('201 disjoint pairs handed off into an unreadable settler leave the earlier important alert in the table', async () => {
    // An important alert written before the outage (a routing fault), the oldest row in the table.
    await h.call('POST', '/orders', { body: {}, marketHeader: '7' });
    expect((await h.alerts()).map((a) => a.code)).toContain('market_identity_mismatch');

    h.deps.settle = async () => {
      throw new Error('settler answered with an error page');
    };
    for (let i = 0; i < MAX_ALERT_ROWS + 1; i++) {
      const sell = await signed(false);
      const buy = await signed(true);
      fund(h.w, sell.order);
      fund(h.w, buy.order);
      expect((await h.call('POST', '/orders', { body: body(sell.order, sell.signature) })).status).toBe(200);
      const r = await h.call('POST', '/orders', { body: body(buy.order, buy.signature) });
      expect(r.status).toBe(200);
    }
    const codes = (await h.alerts()).map((a) => a.code);
    expect(codes.filter((c) => c === 'handoff_unconfirmed').length).toBeLessThanOrEqual(2);
    expect(codes).toContain('market_identity_mismatch');
  }, 180_000);
});
