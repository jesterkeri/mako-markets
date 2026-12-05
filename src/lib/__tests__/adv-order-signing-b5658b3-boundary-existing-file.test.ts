// Adversary pass on feat/order-signing b5658b3, goal 2 (OFFCHAIN_MATCHING_PLAN 8.3: "a new signing path cannot appear
// unreviewed"). The Privy import pin lists, per file, which names are imported; a file that already imports `usePrivy`
// or `useWallets` (src/components/PrivyAuth.tsx, src/components/signin/PrivyEmailBridge.tsx) can reach the embedded
// wallet's signing and sending through members of what those hooks return, with no new import, no method string and no
// getEthereumProvider call:
//   - `usePrivy().sendTransaction(...)` and `usePrivy().signMessage(...)` (Privy's own hook members),
//   - `wallet.sign(message)` on a ConnectedWallet from `useWallets()` (a personal_sign on the embedded wallet).
// Each case adds ONE ordinary statement to an already-allowed file in a temp COPY of src/, runs the real boundary test
// there in a child vitest and expects it to FAIL (the new path is unreviewed). The control (a new module that names
// personal_sign) must fail, which proves the harness detects a change at all. A case that passes the boundary test is
// the defect.
import { spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '../../..');

function boundaryPassesWith(edit: (tmp: string) => void): boolean {
  const tmp = mkdtempSync(join(tmpdir(), 'adv-b5658b3-existing-'));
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

const plant = (rel: string, text: string) => (tmp: string) => appendFileSync(join(tmp, rel), `\n${text}\n`);

describe('an ordinary new signing or sending call inside an already-allowed Privy file must trip the boundary test', () => {
  it('control: a new module naming personal_sign is caught', () => {
    expect(
      boundaryPassesWith((tmp) => {
        const f = join(tmp, 'src/lib/adv-tmp-b5658b3-control.ts');
        mkdirSync(dirname(f), { recursive: true });
        writeFileSync(f, `export const run = (p: { request(a: unknown): Promise<unknown> }) => p.request({ method: 'personal_sign', params: [] });\n`);
      }),
    ).toBe(false);
  }, 150_000);

  it('usePrivy().sendTransaction in PrivyAuth.tsx (sends any transaction from the embedded wallet)', () => {
    expect(
      boundaryPassesWith(
        plant('src/components/PrivyAuth.tsx', `export function useAdvSend() {\n  const { sendTransaction } = usePrivy();\n  return sendTransaction;\n}`),
      ),
    ).toBe(false);
  }, 150_000);

  it('usePrivy().signMessage in PrivyAuth.tsx (signs any message with the embedded wallet)', () => {
    expect(
      boundaryPassesWith(
        plant('src/components/PrivyAuth.tsx', `export function useAdvSignMsg() {\n  const { signMessage } = usePrivy();\n  return signMessage;\n}`),
      ),
    ).toBe(false);
  }, 150_000);

  it('wallet.sign(message) on a useWallets() wallet in PrivyAuth.tsx (a personal_sign on the embedded wallet)', () => {
    expect(
      boundaryPassesWith(
        plant('src/components/PrivyAuth.tsx', `export function useAdvWalletSign() {\n  const { wallets } = useWallets();\n  return (m: string) => wallets[0].sign(m);\n}`),
      ),
    ).toBe(false);
  }, 150_000);
});
