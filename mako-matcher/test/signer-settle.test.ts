// The settler and the registered order signer (plan 4.5, 6.2 "Settle" and "Out of gas in a sent transaction"). A
// registered-signer party's signature check is the exchange's `isOwner` call on the party, not `isValidSignature`
// (the check frame of §6.2 rule 2), and its signature is the owner key's plain 65 bytes (v 27 or 28): the settler
// encodes it as stored. Signatures are the shared vectors' (T2b, regRevoked, regSwapped).
import { describe, expect, it } from 'vitest';
import type { Hex } from 'viem';
import { decodeMatch } from '../src/encode';
import { drive, prop, recOfReg, rows, withSettler } from './settle-helpers';
import { type Rig } from './settle-world';
import type { WireProposal } from '../src/encode';
import { regOwner, V } from './vectors';

const failures = (sql: SqlStorage) => rows<{ n: number }>(sql, 'SELECT n FROM failures');
const refused = (sql: SqlStorage) => rows<{ maker: string }>(sql, 'SELECT maker FROM refused_accounts');
const EVIL = `0x${'ee'.repeat(20)}` as Hex;

function regSafes(r: Rig, ...names: string[]) {
  for (const n of names) r.w.addSafe(V.safes[n].address, regOwner(n));
}

/// T2b: both parties registered Safes signing the owner key's plain form (a direct match, 100 shares).
function t2b(): WireProposal {
  const p = prop('regTakerBuy', ['regMakerSell'], ['100000000'], '100000000');
  return { ...p, taker: recOfReg('regTakerBuy'), makers: [recOfReg('regMakerSell')] };
}

describe('a registered-signer party settles (T2b)', () => {
  it('the match is sent with both plain signatures as stored, and nothing is dropped or counted', async () => {
    await withSettler(async (sql, r, mk) => {
      regSafes(r, 'safeRegTaker', 'safeRegMaker');
      const p = t2b();
      await drive(mk(sql), p);
      expect(r.w.sent).toHaveLength(1);
      const d = decodeMatch(r.w.sent[0].input)!;
      expect(d.takerSig).toBe(p.taker.signature);
      expect(d.makerSigs).toEqual([p.makers[0].signature]);
      expect(p.taker.signature).toMatch(/1[bc]$/); // 65 bytes, v 27 or 28: the registered form
      expect(r.outcomes[0].body.dropped ?? []).toEqual([]);
      expect(r.outcomes[0].body.applied).toHaveLength(2);
      expect(failures(sql)).toEqual([]);
      expect(r.alerts.map((a) => a.code)).not.toContain('check_frame_missing');
    });
  });
});

// A party lost to a lagging node's answer is dropped only on its second sighting (adversary R44/R46): the first look
// sends nothing and drops nothing, the second drops.
async function twice(s: Parameters<typeof drive>[0], p: Parameters<typeof drive>[1], r: Rig) {
  await drive(s, p);
  expect(r.w.sent, 'nothing is sent on the first sighting').toEqual([]);
  expect(r.outcomes.flatMap((o) => o.body.dropped ?? []), 'nothing is dropped on the first sighting').toEqual([]);
  await drive(s, p);
}

describe('a registered-signer party is checked like any contract party (plan 4.6)', () => {
  it('its check frame ran other code: the party is dropped, not counted, and the match is rebuilt without it', async () => {
    await withSettler(async (sql, r, mk) => {
      regSafes(r, 'safeRegMaker');
      r.w.addSafe(V.safes.safeRegTaker.address, regOwner('safeRegTaker'));
      const p = prop('directTakerBuy', ['regMakerSell', 'direct3Maker1Sell'], ['50000000', '50000000'], '100000000');
      p.makers[0] = recOfReg('regMakerSell');
      r.w.sim = (d) => (d!.makers.some((m) => m.maker.toLowerCase() === p.makers[0].order.maker) ? { extraRan: [EVIL], extraFor: p.makers[0].order.maker } : {});
      await twice(mk(sql), p, r);
      expect(r.w.sent).toHaveLength(1);
      expect(decodeMatch(r.w.sent[0].input)!.makers).toHaveLength(1);
      expect(r.outcomes.at(-1)!.body.dropped).toEqual([{ hash: p.makers[0].hash, reason: 'unsupported_wallet' }]);
      expect(failures(sql)).toEqual([]);
    });
  });

  it('a registered party whose Safe settings changed after intake is dropped before the simulation', async () => {
    await withSettler(async (sql, r, mk) => {
      regSafes(r, 'safeRegTaker', 'safeRegMaker');
      const p = t2b();
      r.w.storage.set(`${p.makers[0].order.maker}:0x${'0'.repeat(64)}`, `0x${'0'.repeat(24)}${'44'.repeat(20)}`);
      await twice(mk(sql), p, r);
      expect(r.w.sent).toEqual([]);
      expect(r.outcomes.at(-1)!.body.dropped).toEqual([{ hash: p.makers[0].hash, reason: 'unsupported_wallet' }]);
    });
  });

  it('a trace with no check frame for a registered party holds the match', async () => {
    await withSettler(async (sql, r, mk) => {
      regSafes(r, 'safeRegTaker', 'safeRegMaker');
      r.w.sim = () => ({ noFrames: true });
      await drive(mk(sql), t2b());
      expect(r.w.sent).toEqual([]);
      expect(r.alerts.map((a) => a.code)).toContain('check_frame_missing');
    });
  });
});

describe('a registration that is gone when the match is simulated or sent', () => {
  it('regRevoked found in the simulation: that order is dropped and nothing is counted', async () => {
    await withSettler(async (sql, r, mk) => {
      regSafes(r, 'safeRegTaker', 'safeRegRevoked');
      const p = prop('regTakerBuy', ['regRevokedMakerSell'], ['100000000'], '100000000');
      p.taker = recOfReg('regTakerBuy');
      p.makers = [recOfReg('regRevokedMakerSell')];
      r.w.sim = () => ({ revert: { name: 'BadSignature', args: [p.makers[0].hash] } });
      await twice(mk(sql), p, r);
      expect(r.w.sent).toEqual([]);
      expect(r.outcomes.at(-1)!.body.dropped).toEqual([{ hash: p.makers[0].hash, reason: 'bad_signature' }]);
      expect(failures(sql)).toEqual([]);
    });
  });

  it('a revoke landing between the simulation and the transaction: the sent revert is a counted maker fault, N = 1 (plan 4.5 "Revoke races")', async () => {
    await withSettler(async (sql, r, mk) => {
      regSafes(r, 'safeRegTaker', 'safeRegSwapped');
      const p = prop('regTakerBuy', ['regSwappedMakerSell'], ['100000000'], '100000000');
      p.taker = recOfReg('regTakerBuy');
      p.makers = [recOfReg('regSwappedMakerSell')];
      r.w.onSend = () => ({ revert: { name: 'BadSignature', args: [p.makers[0].hash] } });
      await drive(mk(sql), p);
      expect(r.outcomes[0].body.dropped).toEqual([{ hash: p.makers[0].hash, reason: 'bad_signature' }]);
      expect(r.outcomes[0].body.refusedMakers).toEqual([p.makers[0].order.maker]);
      expect(failures(sql)).toEqual([{ n: 1 }]);
      expect(refused(sql)).toEqual([{ maker: p.makers[0].order.maker }]);
    });
  });
});

describe('out of gas in a sent transaction, on the registered path (plan 6.2 rule 4, P1r (aj))', () => {
  it('a registered maker whose isOwner frame ran foreign code is blamed from that frame, dropped, counted once; the honest registered taker stays and the market does not stop', async () => {
    await withSettler(async (sql, r, mk) => {
      regSafes(r, 'safeRegTaker', 'safeRegMaker');
      r.over.gateGt = true;
      const p = t2b();
      r.w.onSend = () => ({ oog: true, extraRan: [EVIL], extraFor: p.makers[0].order.maker });
      await drive(mk(sql), p);
      expect(r.w.sent).toHaveLength(1);
      expect(r.outcomes[0].body.dropped).toEqual([{ hash: p.makers[0].hash, reason: 'out_of_gas_blame' }]);
      expect(r.outcomes[0].body.refusedMakers).toEqual([p.makers[0].order.maker]);
      expect(failures(sql)).toEqual([{ n: 1 }]);
      expect(r.outcomes[0].body.stopMarket).toBeUndefined();
    });
  });
});
