// Codex MATCHER R12 F2: the settler reads a contract party's wallet once a tick and caches "supported" by maker, but
// cleared the earlier unsupported_wallet sighting only for the FIRST order of that maker. A second order of the same
// wallet kept its stale marker, so one later stale "unsupported" answer counted as its second sighting and dropped it,
// although the read in between had shown the wallet supported. Every order that benefits from the cached read must
// have its marker cleared.
import { describe, expect, it } from 'vitest';
import type { Hex } from 'viem';
import { orderHash } from '../src/order';
import type { Rec } from '../src/encode';
import { drive, prop, recOf, rows, withSettler } from './settle-helpers';
import type { Rig } from './settle-world';
import { V } from './vectors';

function safes(r: Rig) {
  r.w.addSafe(V.safes.safeTaker.address, V.safes.safeTaker.ownerAddress);
  r.w.addSafe(V.safes.safeMaker1.address, V.safes.safeMaker1.ownerAddress);
}
/// A second order of the same Safe maker (another salt), with its own hash.
function sibling(): Rec {
  const a = recOf('safeMakerSell');
  const order = { ...a.order, salt: (BigInt(a.order.salt) + 1n).toString() };
  const domain = { chainId: 10143, exchange: V.domains.testnet.verifyingContract as Hex };
  return { ...a, order, hash: orderHash(order as never, domain as never).toLowerCase() as Hex };
}
const markers = (sql: SqlStorage) => rows<{ k: string }>(sql, `SELECT k FROM meta WHERE k LIKE 'sim_drop:%:unsupported_wallet' ORDER BY k`).map((x) => x.k);

describe('a wallet read supported clears the unsupported sighting of every order of that wallet', () => {
  it('two maker orders of one Safe, both with an earlier sighting, an unrelated revert after the read: both cleared', async () => {
    await withSettler(async (sql, r, mk) => {
      safes(r);
      const p = prop('directTakerBuy', ['safeMakerSell'], ['50000000'], '50000000');
      const s2 = sibling();
      p.makers.push(s2);
      p.fills = ['50000000', '50000000'];
      p.takerFill = '100000000';
      const [m1, m2] = p.makers.map((m) => m.hash);
      expect(p.makers[0].order.maker).toBe(p.makers[1].order.maker);
      expect(m1).not.toBe(m2);
      const now = r.w.nowMs;
      for (const h of [m1, m2]) sql.exec(`INSERT INTO meta (k, v) VALUES (?, ?)`, `sim_drop:${h}:unsupported_wallet`, String(now));
      expect(markers(sql)).toHaveLength(2);
      // The simulation reverts for a reason unrelated to the wallets: the proposal goes back before any clean-trace clear.
      r.w.sim = () => ({ revert: { name: 'InsufficientGas', args: [] } });
      await drive(mk(sql), p, 1);
      expect(markers(sql), 'both orders of the wallet read supported lose their stale sighting').toEqual([]);
    });
  });
});
