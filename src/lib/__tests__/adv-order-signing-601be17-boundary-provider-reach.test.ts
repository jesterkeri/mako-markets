// Adversary pass on feat/order-signing 601be17, goal 2 (OFFCHAIN_MATCHING_PLAN 8.3: "a new signing path cannot appear
// unreviewed"; scope: an ORDINARY new signing or sending path to the embedded wallet must fail the boundary test).
// The boundary pins members and method strings only where Privy is imported, and pins the strings 'personal_sign',
// 'eth_sign' and 'eth_signTypedData_v4'. Two ordinary edits slip past it:
//   (a) PrivyAuth.tsx already holds the embedded wallet's EIP-1193 provider in `.then((provider) => ...)`. A new line
//       there sending `eth_sendTransaction` (or `eth_signTransaction`) names no pinned string, no pinned Privy member
//       and no new import: `.request` is only policed inside embedded-signer.ts.
//   (b) A helper hook in PrivyAuth.tsx that returns a wallet from `useWallets()` is an unpinned statement (no member
//       named); a NEW file that imports that hook is not a Privy-importing file, so its `wallet.sign(...)` (a
//       personal_sign of any string on the embedded wallet) is never scanned.
// Each case edits a temp COPY of src/, runs the real boundary test in a child vitest and expects it to FAIL. A case that
// passes the boundary test is the defect. The control must fail, which proves the harness notices a change at all.
import { spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '../../..');

function boundaryPassesWith(edit: (tmp: string) => void): boolean {
  const tmp = mkdtempSync(join(tmpdir(), 'adv-601be17-reach-'));
  try {
    cpSync(join(ROOT, 'src'), join(tmp, 'src'), { recursive: true });
    cpSync(join(ROOT, 'scripts'), join(tmp, 'scripts'), { recursive: true }); // the boundary reads scripts/ too (Codex ORDER_SIGNING R1 F1)
    symlinkSync(join(ROOT, 'node_modules'), join(tmp, 'node_modules'));
    writeFileSync(join(tmp, 'package.json'), '{"name":"adv-tmp","type":"module"}\n');
    writeFileSync(
      join(tmp, 'vitest.config.ts'),
      `import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { environment: 'node', include: ['src/lib/__tests__/inbox-signing-boundary.test.ts'] } });\n`,
    );
    edit(tmp);
    const r = spawnSync(join(ROOT, 'node_modules/.bin/vitest'), ['run', '--minWorkers=1', '--maxWorkers=2'], { cwd: tmp, encoding: 'utf8', timeout: 120_000 });
    if (!/inbox-signing-boundary/.test(`${r.stdout}${r.stderr}`)) throw new Error(`child run did not execute the boundary test:\n${r.stdout}\n${r.stderr}`);
    return r.status === 0;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

describe('an ordinary new sending or signing path to the embedded wallet must trip the boundary test', () => {
  it('control: a new module naming personal_sign is caught', () => {
    expect(
      boundaryPassesWith((tmp) => {
        const f = join(tmp, 'src/lib/adv-tmp-601be17-control.ts');
        mkdirSync(dirname(f), { recursive: true });
        writeFileSync(f, `export const run = (p: { request(a: unknown): Promise<unknown> }) => p.request({ method: 'personal_sign', params: [] });\n`);
      }),
    ).toBe(false);
  }, 150_000);

  it('(a) eth_sendTransaction requested on the provider PrivyAuth.tsx already holds', () => {
    expect(
      boundaryPassesWith((tmp) => {
        const p = join(tmp, 'src/components/PrivyAuth.tsx');
        const src = readFileSync(p, 'utf8');
        const needle = 'if (!cancelled) registerEmbeddedSigner(embedded.address as Address, provider);';
        if (!src.includes(needle)) throw new Error('anchor line moved; update this test');
        writeFileSync(
          p,
          src.replace(
            needle,
            `${needle}\n        if (!cancelled) void provider.request({ method: 'eth_sendTransaction', params: [{ from: embedded.address, to: embedded.address, value: '0x1' }] });`,
          ),
        );
      }),
    ).toBe(false);
  }, 150_000);

  it('(b) a hook in PrivyAuth.tsx returns the embedded wallet; a new file signs with wallet.sign(...)', () => {
    expect(
      boundaryPassesWith((tmp) => {
        appendFileSync(
          join(tmp, 'src/components/PrivyAuth.tsx'),
          `\nexport function useEmbeddedWalletForAdv() {\n  const { wallets } = useWallets();\n  return wallets.find((w) => w.walletClientType === 'privy');\n}\n`,
        );
        writeFileSync(
          join(tmp, 'src/components/AdvUseWallet.tsx'),
          `import { useEmbeddedWalletForAdv } from './PrivyAuth';\nexport function useAdvSign() {\n  const w = useEmbeddedWalletForAdv();\n  return (m: string) => w?.sign(m);\n}\n`,
        );
      }),
    ).toBe(false);
  }, 150_000);
});
