// Adversary R24 on b76f607. Plan 2 (fill rules): "no fill leaves any party with 1 to 9 shares". The matcher proposes
// only legal fills, but the settler rebuilds a direct match without a party it drops (settle.ts `without`) by
// subtracting that maker's fill from the taker's fill and keeping every other fill. That can leave the TAKER with
// 1 to 9 shares on the book, and the rebuilt call is sent.
import { describe, expect, it } from 'vitest';
import type { Hex } from 'viem';
import { decodeMatch, type Rec, type WireProposal } from '../src/encode';
import { orderHash } from '../src/order';
import type { BookOrder } from '../src/book';
import { propose } from '../src/match';
import { drive, recOf, withSettler } from './settle-helpers';
import { EXCHANGE, NOW_MS } from './fake';
import { type Rig } from './settle-world';
import { signWithKey, V } from './vectors';

const MIN_RESTING = 10_000_000n;

async function eoaSell(key: string, over: { salt: string; price: number; size: string }): Promise<Rec> {
  const order = {
    salt: BigInt(over.salt),
    maker: V.keys[key].address.toLowerCase() as Hex,
    marketId: 1n,
    option: 0,
    isBuy: false,
    price: over.price,
    size: BigInt(over.size),
    expiration: 2_000_000_000n,
    nonce: 0n,
  };
  return {
    hash: orderHash(order, { chainId: 10143, exchange: EXCHANGE }),
    signature: await signWithKey(key, order),
    bookedAt: NOW_MS,
    order: { salt: over.salt, maker: order.maker, marketId: '1', option: 0, isBuy: false, price: over.price, size: over.size, expiration: '2000000000', nonce: '0' },
  };
}

function safes(r: Rig) {
  r.w.addSafe(V.safes.safeTaker.address, V.safes.safeTaker.ownerAddress);
  r.w.addSafe(V.safes.safeMaker1.address, V.safes.safeMaker1.ownerAddress);
}

const W = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Hex;
const SHARE = 1_000_000n;
function bo(seq: number, over: Partial<BookOrder>): BookOrder {
  const size = over.size ?? 100n * SHARE;
  return { seq, hash: `0x${seq.toString(16).padStart(64, '0')}` as Hex, salt: 1n, marketId: 1n, option: 0, expiration: 2_000_000_000n, nonce: 0n, signature: '0x11' as Hex, fee: 0n, createdAt: 0, filled: 0n, remaining: size, inFlight: false, size, ...over } as BookOrder;
}

describe('adversary R24: a rebuilt direct match must still obey the fill rules (plan 2)', () => {
  it('precondition: the matcher itself proposes [95, 5] for this book (so the settler really can receive it)', () => {
    const a = bo(1, { maker: W(1), isBuy: false, price: 50, size: 95n * SHARE });
    const b = bo(2, { maker: W(2), isBuy: false, price: 55 });
    const t = bo(3, { maker: W(3), isBuy: true, price: 60 });
    const pr = propose(t, [a, b, t], { nOptions: 3, nowSeconds: 1_999_900_000, blocked: () => false })!;
    expect(pr.kind).toBe('direct');
    expect(pr.fills).toEqual([95n * SHARE, 5n * SHARE]);
    expect(pr.takerFill).toBe(100n * SHARE);
  });

  it('dropping a Safe maker that filled 5 shares must not leave the taker 5 shares on the book', async () => {
    await withSettler(async (sql, r, mk) => {
      safes(r);
      const taker = recOf('directTakerBuy'); // buy 100 shares at 60
      const a = await eoaSell('eoaMaker1', { salt: '2401', price: 50, size: '95000000' }); // sell 95 at 50, filled whole
      const b = recOf('safeMakerSell'); // Safe, sell 100 at 55, fills 5 and keeps 95
      const p: WireProposal = { kind: 'direct', marketId: '1', taker, makers: [a, b], fills: ['95000000', '5000000'], takerFill: '100000000' };
      // legal as proposed: taker 0 left, a 0 left, b 95 left
      // the Safe's fallback handler changes before settlement: it is no longer a supported wallet and is dropped
      r.w.storage.set(`${b.order.maker}:0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5`, `0x${'0'.repeat(24)}${'33'.repeat(20)}`);
      await drive(mk(sql), p); // spec change (adversary R46): the first sighting of a lost wallet sends the parties back
      await drive(mk(sql), p);
      expect(r.outcomes.at(-1)!.body.dropped).toEqual([{ hash: b.hash, reason: 'unsupported_wallet' }]);
      // whatever the settler does next, no sent call may leave a party with 1 to 9 shares
      for (const s of r.w.sent) {
        const d = decodeMatch(s.input)!;
        const left = BigInt(taker.order.size) - d.takerFill;
        expect(left === 0n || left >= MIN_RESTING, `taker left with ${left} base units`).toBe(true);
      }
    });
  });
});
