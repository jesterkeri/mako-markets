// R46 follow-up: the trace-caught "unsupported_wallet" drop is the same class as BadSignature in a simulation. The wallet
// read supported at the latest block, so outside code in one lagging node's trace is older state; it drops the party
// only when a second simulation within SIM_CONFIRM_MS shows it again.
import { describe, expect, it } from 'vitest';
import { drive, prop, SAFE_MATCH, withSettler } from './settle-helpers';
import { V } from './vectors';

const OUTSIDER = '0x00000000000000000000000000000000deadbeef';

describe('a party caught by one lagging trace is not dropped', () => {
  it('outside code in the first trace only: nothing dropped, the match settles on the next proposal', async () => {
    await withSettler(async (sql, r, mk) => {
      r.w.addSafe(V.safes.safeTaker.address, V.safes.safeTaker.ownerAddress);
      r.w.addSafe(V.safes.safeMaker1.address, V.safes.safeMaker1.ownerAddress);
      const p = SAFE_MATCH();
      let lagging = true;
      r.w.sim = () => {
        if (!lagging) return {};
        lagging = false;
        return { extraRan: [OUTSIDER], extraFor: p.makers[0].order.maker };
      };
      const s = mk(sql);
      await drive(s, p, 2);
      expect(r.w.sent).toEqual([]);
      await drive(s, p, 2);
      expect(r.outcomes.flatMap((o) => o.body.dropped ?? [])).toEqual([]);
      expect(r.w.sent).toHaveLength(1);
    });
  });

  it('control: outside code in two traces drops the party', async () => {
    await withSettler(async (sql, r, mk) => {
      r.w.addSafe(V.safes.safeTaker.address, V.safes.safeTaker.ownerAddress);
      r.w.addSafe(V.safes.safeMaker1.address, V.safes.safeMaker1.ownerAddress);
      const p = SAFE_MATCH();
      r.w.sim = () => ({ extraRan: [OUTSIDER], extraFor: p.makers[0].order.maker });
      const s = mk(sql);
      await drive(s, p, 2);
      await drive(s, p, 2);
      expect(r.outcomes.flatMap((o) => o.body.dropped ?? [])).toEqual([{ hash: p.makers[0].hash, reason: 'unsupported_wallet' }]);
    });
  });
});

describe('a sighting is kept while the match goes back for another party', () => {
  it('a wallet found lost one proposal after the others does not reset their sightings: all are dropped on the third', async () => {
    await withSettler(async (sql, r, mk) => {
      r.w.addSafe(V.safes.safeMaker1.address, V.safes.safeMaker1.ownerAddress);
      // an EOA maker, one supported Safe (safeMaker1) and three Safe-form makers with no Safe code (lost)
      const p = prop('directTakerBuy', ['direct3Maker1Sell', 'safeMakerSell', 'regMakerSell', 'regRevokedMakerSell', 'regSwappedMakerSell'], ['20000000', '20000000', '20000000', '20000000', '20000000'], '100000000');
      const late = p.makers[2].order.maker.toLowerCase();
      let proposal = 1;
      const orig = r.w.hooks!;
      // during the first proposal one of them answers as a supported Safe (a node ahead of a change), so it is first
      // seen lost on the second proposal, when the other three are confirmed
      const safe = V.safes.safeMaker1.address.toLowerCase() as `0x${string}`;
      r.w.hooks = async (m, params) => {
        if (proposal === 1 && String(params[0]).toLowerCase() === late) {
          if (m === 'eth_getCode') return { result: r.w.code.get(safe) ?? '0x' };
          if (m === 'eth_getStorageAt') return { result: r.w.storage.get(`${safe}:${String(params[1]).toLowerCase()}`) ?? `0x${'0'.repeat(64)}` };
        }
        return orig(m, params);
      };
      const s = mk(sql);
      await drive(s, p, 1);
      proposal = 2;
      await drive(s, p, 1);
      expect(r.outcomes.flatMap((o) => o.body.dropped ?? []), 'the second proposal still has a first sighting').toEqual([]);
      proposal = 3;
      await drive(s, p, 1);
      const dropped = r.outcomes.flatMap((o) => (o.body.dropped ?? []).map((d) => d.hash));
      for (const k of [2, 3, 4]) expect(dropped, `maker ${k}`).toContain(p.makers[k].hash);
      expect(dropped).not.toContain(p.makers[1].hash); // safeMakerSell is the supported Safe added above
    });
  });
});
