// Adversary pass on feat/order-signing db8aea6 (OFFCHAIN_MATCHING_PLAN 8.3, boundary test header: "a new signing path
// cannot appear unreviewed"). The pins in inbox-signing-boundary.test.ts search the printed source for a fixed list of
// method names and hook names. Each case plants ONE throwaway module that reaches a signing capability of the embedded
// wallet in a way the list does not name, in a temp COPY of src/, runs the real boundary test there in a child vitest
// and expects it to FAIL (the new path is unreviewed). The control (plain personal_sign) must fail, which proves the
// harness detects a planted file at all. A case that passes the boundary test is the defect.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '../../..');

function boundaryPassesWith(relPath: string, source: string): boolean {
  const tmp = mkdtempSync(join(tmpdir(), 'adv-db8aea6-names-'));
  try {
    cpSync(join(ROOT, 'src'), join(tmp, 'src'), { recursive: true });
    cpSync(join(ROOT, 'scripts'), join(tmp, 'scripts'), { recursive: true }); // the boundary reads scripts/ too (Codex ORDER_SIGNING R1 F1)
    symlinkSync(join(ROOT, 'node_modules'), join(tmp, 'node_modules'));
    writeFileSync(join(tmp, 'package.json'), '{"name":"adv-tmp","type":"module"}\n');
    writeFileSync(
      join(tmp, 'vitest.config.ts'),
      `import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { environment: 'node', include: ['src/lib/__tests__/inbox-signing-boundary.test.ts'] } });\n`,
    );
    const file = join(tmp, relPath);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source);
    const r = spawnSync(join(ROOT, 'node_modules/.bin/vitest'), ['run', '--minWorkers=1', '--maxWorkers=2'], { cwd: tmp, encoding: 'utf8', timeout: 120_000 });
    if (!/inbox-signing-boundary/.test(`${r.stdout}${r.stderr}`)) throw new Error(`child run did not execute the boundary test:\n${r.stdout}\n${r.stderr}`);
    return r.status === 0;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const REQ = 'p: { request(a: unknown): Promise<unknown> }';

describe('a planted module that signs with the embedded wallet must trip the boundary test', () => {
  it('control: the plain personal_sign spelling is caught', () => {
    expect(boundaryPassesWith('src/lib/adv-tmp-control.ts', `export const run = (${REQ}) => p.request({ method: 'personal_sign', params: [] });\n`)).toBe(false);
  }, 150_000);

  it('personal_sign spelled with a unicode escape (same string at run time)', () => {
    expect(boundaryPassesWith('src/lib/adv-tmp-escape.ts', `export const run = (${REQ}) => p.request({ method: 'personal\\u005fsign', params: [] });\n`)).toBe(false);
  }, 150_000);

  it('personal_sign built by concatenation', () => {
    expect(boundaryPassesWith('src/lib/adv-tmp-concat.ts', `export const run = (${REQ}) => p.request({ method: 'personal_' + 'sign', params: [] });\n`)).toBe(false);
  }, 150_000);

  it('Privy useSendTransaction: the embedded wallet signs and sends any transaction', () => {
    expect(
      boundaryPassesWith('src/components/AdvTmpSend.tsx', `import { useSendTransaction } from '@privy-io/react-auth';\nexport const useAdvSend = () => useSendTransaction();\n`),
    ).toBe(false);
  }, 150_000);

  it('Privy useSign7702Authorization: the embedded wallet signs an EIP-7702 delegation to any contract', () => {
    expect(
      boundaryPassesWith('src/components/AdvTmpAuth.tsx', `import { useSign7702Authorization } from '@privy-io/react-auth';\nexport const useAdvAuth = () => useSign7702Authorization();\n`),
    ).toBe(false);
  }, 150_000);

  it('Privy useSignTransaction: the embedded wallet signs any raw transaction', () => {
    expect(
      boundaryPassesWith('src/components/AdvTmpSignTx.tsx', `import { useSignTransaction } from '@privy-io/react-auth';\nexport const useAdvSignTx = () => useSignTransaction();\n`),
    ).toBe(false);
  }, 150_000);

  it('Privy useSignMessage reached through a namespace import', () => {
    expect(
      boundaryPassesWith('src/components/AdvTmpNs.tsx', `import * as Privy from '@privy-io/react-auth';\nexport const useAdvMsg = () => Privy.useSignMessage();\n`),
    ).toBe(false);
  }, 150_000);
});
