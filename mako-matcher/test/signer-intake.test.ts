// Intake and the registered order signer (plan 4.5, 4.6, 6.2 step 2; mako-contracts 2dc34f5). Every signature here is
// a real vector the contract's own tests produced (T2b, regRevoked, regSwapped), or one made from those with a
// contract-refused form (a high-s twin, v 0/1). The fake node answers the exchange's checker as the contract does
// (test/model.test.ts proves that against the vectors).
import { beforeEach, describe, expect, it } from 'vitest';
import type { Hex } from 'viem';
import { fresh, fund, type Harness } from './harness';
import { regOwner, regVec, V, vec, type VecOrder } from './vectors';

const callList = (h: Harness) => h.w.calls.filter((c) => c.method !== 'eth_chainId').map((c) => c.method + (c.name ? `:${c.name}` : ''));
const rows = (h: Harness) => h.sql<{ hash: string }>('SELECT hash FROM orders');
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

let h: Harness;

/// A registered-signer vector Safe in the world: the real proxy code, one owner, and `registered` in the registry.
function regSafe(safe: string, o: { registered?: Hex | null; owner?: Hex } = {}) {
  const addr = V.safes[safe].address.toLowerCase() as Hex;
  h.w.addSafe(addr, o.owner ?? regOwner(safe));
  const reg = o.registered === undefined ? regOwner(safe) : o.registered;
  if (reg) h.w.orderSigner.set(addr, reg);
}

beforeEach(async () => {
  h = await fresh('1');
});

describe('a registered signer (T2b): the owner key signs the order hash itself', () => {
  it('books the T2b taker and maker: code, two slots, the block, then the exchange\'s own check, in that order', async () => {
    regSafe('safeRegTaker');
    regSafe('safeRegMaker');
    const t = regVec('regTakerBuy');
    fund(h.w, t.order);
    expect((await h.place(t)).status).toBe(200);
    expect(callList(h).slice(0, 6)).toEqual(['eth_getCode', 'eth_getStorageAt', 'eth_getStorageAt', 'eth_blockNumber', 'eth_call:isValidOrderSignature', 'eth_call:aggregate3']);
    // the view gets the same 1,000,000 gas allowance as any contract party
    expect(h.w.calls.find((c) => c.name === 'isValidOrderSignature')!.gas).toBe('0xf4240');
    const m = regVec('regMakerSell');
    fund(h.w, m.order);
    expect((await h.place(m)).status).toBe(200);
    expect((await rows(h)).map((r) => r.hash)).toEqual([t.hash, m.hash]);
    // no JSON-RPC array body anywhere
    expect(h.w.calls.some((c) => c.batch)).toBe(false);
  });

  it('the log cursor starts at the block read BEFORE the exchange check, not after: a registry change in between is read', async () => {
    regSafe('safeRegTaker');
    const t = regVec('regTakerBuy');
    fund(h.w, t.order);
    // the chain moves on while the exchange check is answered
    h.w.hooks = async (method, params) => {
      if (method === 'eth_call' && String((params[0] as { data: string }).data).startsWith('0x2d075cbf')) h.w.block = 5010n;
      return null;
    };
    expect((await h.place(t)).status).toBe(200);
    expect(await h.sql('SELECT v FROM meta WHERE k = ?', 'log_cursor')).toEqual([{ v: '5000' }]);
  });

  it('the Safe-form signature of a registered Safe is the existing path: no block read before the check', async () => {
    regSafe('safeRegMaker');
    const m = vec('regMakerSell');
    fund(h.w, m.order);
    expect((await h.place(m)).status).toBe(200);
    expect(callList(h).slice(0, 5)).toEqual(['eth_getCode', 'eth_getStorageAt', 'eth_getStorageAt', 'eth_call:isValidOrderSignature', 'eth_blockNumber']);
  });
});

describe('what the contract refuses, intake refuses (regRevoked, regSwapped, and the forms around them)', () => {
  it('regRevoked: setOrderSigner(0) was called, so the registered-form signature is a bad signature', async () => {
    regSafe('safeRegRevoked', { registered: null });
    const m = regVec('regRevokedMakerSell');
    fund(h.w, m.order);
    expect((await h.place(m)).json).toEqual({ ok: false, code: 'bad_signature' });
    expect(await rows(h)).toEqual([]);
  });

  it('regSwapped: the old key is still registered but is no longer an owner: a bad signature', async () => {
    regSafe('safeRegSwapped', { owner: V.keys.safeOwnerStranger.address.toLowerCase() as Hex });
    const m = regVec('regSwappedMakerSell');
    fund(h.w, m.order);
    expect((await h.place(m)).json).toEqual({ ok: false, code: 'bad_signature' });
    expect(await rows(h)).toEqual([]);
  });

  it('a registration of another key: the owner key\'s signature is a bad signature, never passed on to EIP-1271', async () => {
    regSafe('safeRegMaker', { registered: V.keys.safeOwnerStranger.address.toLowerCase() as Hex });
    const m = regVec('regMakerSell');
    fund(h.w, m.order);
    expect((await h.place(m)).json).toEqual({ ok: false, code: 'bad_signature' });
    // the exchange's check ran once and is the only thing that decided
    expect(h.w.exchangeCalls('isValidOrderSignature')).toBe(1);
  });

  it('a key-recovering signature with no registration at all is a bad signature, not C5 or C7', async () => {
    regSafe('safeRegMaker', { registered: null });
    const m = regVec('regMakerSell');
    fund(h.w, m.order);
    expect((await h.place(m)).json).toEqual({ ok: false, code: 'bad_signature' });
  });

  it('a registered key signature on a contract that is not a supported Safe is C7, before any eth_call', async () => {
    regSafe('safeRegMaker');
    h.w.code.set(V.safes.safeRegMaker.address.toLowerCase() as Hex, '0x6080604052348015600f57600080fd5b50603f80601d6000396000f3fe');
    const m = regVec('regMakerSell');
    fund(h.w, m.order);
    expect((await h.place(m)).json).toEqual({ ok: false, code: 'unsupported_wallet', copy: 'C7' });
    expect(h.w.ethCallCount()).toBe(0);
  });

  it('a registered key on a Safe whose singleton or handler changed is C7, before any eth_call', async () => {
    regSafe('safeRegMaker');
    h.w.storage.set(`${V.safes.safeRegMaker.address.toLowerCase()}:0x${'0'.repeat(64)}`, `0x${'0'.repeat(24)}${'44'.repeat(20)}`);
    const m = regVec('regMakerSell');
    fund(h.w, m.order);
    expect((await h.place(m)).json).toEqual({ ok: false, code: 'unsupported_wallet', copy: 'C7' });
    expect(h.w.ethCallCount()).toBe(0);
  });

  it('a 7702-delegated address registered to the recovered key is a bad signature: it must pass step 1 itself', async () => {
    regSafe('safeRegMaker');
    h.w.code.set(V.safes.safeRegMaker.address.toLowerCase() as Hex, `0xef0100${'ab'.repeat(20)}`);
    const m = regVec('regMakerSell');
    fund(h.w, m.order);
    expect((await h.place(m)).json).toEqual({ ok: false, code: 'bad_signature' });
    expect(h.w.ethCallCount()).toBe(0);
  });

  it('an address with no code registered to the recovered key is a bad signature', async () => {
    h.w.orderSigner.set(V.safes.safeRegMaker.address.toLowerCase() as Hex, regOwner('safeRegMaker'));
    const m = regVec('regMakerSell');
    fund(h.w, m.order);
    expect((await h.place(m)).json).toEqual({ ok: false, code: 'bad_signature' });
    expect(h.w.ethCallCount()).toBe(0);
  });

  // The contract's own recovery rules (65 bytes, low s, v 27 or 28): a library's more lenient recovery would take
  // each of these to the same owner key and book an order the contract refuses.
  const lenient: [string, (s: Hex) => Hex][] = [
    ['a high-s twin', (s) => `0x${s.slice(2, 66)}${(N - BigInt(`0x${s.slice(66, 130)}`)).toString(16).padStart(64, '0')}${parseInt(s.slice(130, 132), 16) === 27 ? '1c' : '1b'}` as Hex],
    ['v 0 or 1 in place of 27 or 28', (s) => `${s.slice(0, 130)}${(parseInt(s.slice(130, 132), 16) - 27).toString(16).padStart(2, '0')}` as Hex],
    ['64 bytes (an EIP-2098 compact form)', (s) => s.slice(0, 130) as Hex],
    ['66 bytes', (s) => `${s}00` as Hex],
  ];
  for (const [name, mutate] of lenient) {
    it(`${name} of a registered signature is refused, as the contract's step 0 and 1 refuse it`, async () => {
      regSafe('safeRegMaker');
      const m = regVec('regMakerSell');
      fund(h.w, m.order);
      const r = await h.place({ ...m, signature: mutate(m.signature) } as VecOrder);
      expect(r.json).toMatchObject({ ok: false });
      expect((r.json as { code: string }).code).toMatch(/^(unsupported_wallet|bad_signature)$/);
      expect(h.w.exchangeCalls('isValidOrderSignature')).toBe(0);
      expect(await rows(h)).toEqual([]);
    });
  }

  it('a chain read that fails during the exchange check is a 503 and books nothing', async () => {
    regSafe('safeRegMaker');
    const m = regVec('regMakerSell');
    fund(h.w, m.order);
    h.w.fail = (method, name) => (method === 'eth_call' && name === 'isValidOrderSignature' ? 'down' : null);
    const r = await h.place(m);
    expect(r.status).toBe(503);
    expect(r.json).toMatchObject({ ok: false, code: 'chain_read_failed' });
    expect(await rows(h)).toEqual([]);
  });
});
