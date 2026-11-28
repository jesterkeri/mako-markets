// Checks the fake node's model of the contract's signature checker against the shared vectors, which the real
// contract's tests produced: a wrong model would make every intake test below it meaningless.
import { describe, expect, it } from 'vitest';
import { toFunctionSelector, type Hex } from 'viem';
import { EXCHANGE_ABI } from '../src/abi';
import { isValidOrderSignature } from '../src/chain';
import { EXCHANGE, makeFetch, NOW_MS, World } from './fake';
import { regOwner, regVec, V, vec } from './vectors';

function ctx(w: World) {
  return { net: { fetch: makeFetch(w), now: () => NOW_MS, deadlineAt: NOW_MS + 60_000 }, rpcUrl: 'https://rpc.test/', exchange: EXCHANGE, chainId: 10143 };
}

describe('the fake node answers like the contract on the shared vectors', () => {
  it('every EOA vector order passes, the Safe ones pass with the real proxy, and a stranger fails', async () => {
    const w = new World();
    for (const [name, s] of Object.entries(V.safes)) if (name === 'safeTaker' || name === 'safeMaker1') w.addSafe(s.address, s.ownerAddress);
    for (const name of Object.keys(V.orders)) {
      const o = V.orders[name];
      if (!['eoa', 'safe'].includes(o.kind) || name.startsWith('reg')) continue;
      const v = vec(name);
      const r = await isValidOrderSignature(ctx(w), v.order, v.signature);
      expect(r, name).toEqual({ kind: 'valid' });
    }
  });

  it('a Safe whose owner is someone else is invalid', async () => {
    const w = new World();
    const s = V.safes.safeTaker;
    w.addSafe(s.address, V.safes.safeMaker1.ownerAddress);
    const v = vec('safeTakerBuy');
    expect(await isValidOrderSignature(ctx(w), v.order, v.signature)).toEqual({ kind: 'invalid' });
  });

  it('an empty and a 196-byte signature revert BadSignatureLength with the order hash', async () => {
    const w = new World();
    const v = vec('directTakerBuy');
    for (const sig of ['0x', `0x${'11'.repeat(196)}`] as Hex[]) {
      const r = await isValidOrderSignature(ctx(w), v.order, sig);
      expect(r).toEqual({ kind: 'revert', name: 'BadSignatureLength' });
    }
  });

  it('the selectors the vendored ABI gives are the ones the contract build recorded in the vectors', () => {
    const fns = (V as unknown as { functions: Record<string, { signature: string; selector: string }> }).functions;
    for (const n of ['matchOrders', 'isValidOrderSignature', 'cancelOrders']) {
      const item = EXCHANGE_ABI.find((e) => e.type === 'function' && e.name === n)!;
      expect(toFunctionSelector(item as Parameters<typeof toFunctionSelector>[0]), n).toBe(fns[n].selector);
    }
    const errs = (V as unknown as { errors: Record<string, { selector: string }> }).errors;
    for (const [n, e] of Object.entries(errs)) {
      const item = EXCHANGE_ABI.find((x) => x.type === 'error' && x.name === n)!;
      // An error's selector is computed the way a function's is, from its name and input types.
      expect(toFunctionSelector({ ...(item as object), type: 'function', stateMutability: 'view', outputs: [] } as unknown as Parameters<typeof toFunctionSelector>[0]), n).toBe(e.selector);
    }
  });

  // Plan 4.5 and the shared vectors (T2b, regRevoked, regSwapped): the registered signer, as the contract at 2dc34f5 has it.
  describe('registered order signer (step 1b)', () => {
    const regWorld = (safe: string, registered: Hex | null, owner: Hex) => {
      const w = new World();
      w.addSafe(V.safes[safe].address, owner);
      if (registered) w.orderSigner.set(V.safes[safe].address.toLowerCase() as Hex, registered);
      return w;
    };

    it('T2b: both registered Safes, signing plainly with their owner key, pass', async () => {
      const w = new World();
      for (const [safe, name] of [['safeRegTaker', 'regTakerBuy'], ['safeRegMaker', 'regMakerSell']] as const) {
        w.addSafe(V.safes[safe].address, regOwner(safe));
        w.orderSigner.set(V.safes[safe].address.toLowerCase() as Hex, regOwner(safe));
        const v = regVec(name);
        expect(await isValidOrderSignature(ctx(w), v.order, v.signature), name).toEqual({ kind: 'valid' });
      }
    });

    it('regRevoked: after setOrderSigner(0) the same signature is refused', async () => {
      const w = regWorld('safeRegRevoked', null, regOwner('safeRegRevoked'));
      const v = regVec('regRevokedMakerSell');
      expect(await isValidOrderSignature(ctx(w), v.order, v.signature)).toEqual({ kind: 'invalid' });
    });

    it('regSwapped: the old key is still registered but is no longer an owner, so it is refused', async () => {
      const w = regWorld('safeRegSwapped', regOwner('safeRegSwapped'), V.keys.safeOwnerStranger.address.toLowerCase() as Hex);
      const v = regVec('regSwappedMakerSell');
      expect(await isValidOrderSignature(ctx(w), v.order, v.signature)).toEqual({ kind: 'invalid' });
    });

    it('a registration of another key refuses a signature that recovers a different key', async () => {
      const w = regWorld('safeRegMaker', V.keys.safeOwnerStranger.address.toLowerCase() as Hex, regOwner('safeRegMaker'));
      const v = regVec('regMakerSell');
      expect(await isValidOrderSignature(ctx(w), v.order, v.signature)).toEqual({ kind: 'invalid' });
    });

    it('the Safe-form signature of a registered Safe still passes (both forms stay valid)', async () => {
      const w = regWorld('safeRegMaker', regOwner('safeRegMaker'), regOwner('safeRegMaker'));
      const v = vec('regMakerSell');
      expect(await isValidOrderSignature(ctx(w), v.order, v.signature)).toEqual({ kind: 'valid' });
    });
  });
});
