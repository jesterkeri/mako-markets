// Codex ORDER_SIGNING R1 F1: the boundary read only src/, so a wrapper in scripts/ (or any other root) imported by
// src/ could hold a signing call no pin saw. Each case plants files in a temp COPY of the repo, runs the real boundary
// test in a child vitest and expects it to FAIL. The control must fail too, proving the harness notices a change.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '../../..');

function boundaryPassesWith(files: Record<string, string>): boolean {
  const tmp = mkdtempSync(join(tmpdir(), 'codex-os-r1-'));
  try {
    cpSync(join(ROOT, 'src'), join(tmp, 'src'), { recursive: true });
    cpSync(join(ROOT, 'scripts'), join(tmp, 'scripts'), { recursive: true });
    symlinkSync(join(ROOT, 'node_modules'), join(tmp, 'node_modules'));
    writeFileSync(join(tmp, 'package.json'), '{"name":"codex-tmp","type":"module"}\n');
    writeFileSync(
      join(tmp, 'vitest.config.ts'),
      `import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { environment: 'node', include: ['src/lib/__tests__/inbox-signing-boundary.test.ts'] } });\n`,
    );
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(dirname(join(tmp, rel)), { recursive: true });
      writeFileSync(join(tmp, rel), text);
    }
    const r = spawnSync(join(ROOT, 'node_modules/.bin/vitest'), ['run', '--minWorkers=1', '--maxWorkers=2'], { cwd: tmp, encoding: 'utf8', timeout: 120_000 });
    if (!/inbox-signing-boundary/.test(`${r.stdout}${r.stderr}`)) throw new Error(`child run did not execute the boundary test:\n${r.stdout}\n${r.stderr}`);
    return r.status === 0;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const USE_SIGNER = `import { useAdvSigner } from '../../scripts/adv-helper';\nexport const useOrderHelper = () => useAdvSigner();\n`;

describe('a signing call outside src/ cannot hide from the boundary', () => {
  it('control: unchanged tree passes', () => {
    expect(boundaryPassesWith({})).toBe(true);
  }, 150_000);

  it('a neutrally named wrapper in scripts/ around Privy useSignMessage, imported by src/', () => {
    expect(
      boundaryPassesWith({
        'scripts/adv-helper.ts': `import { useSignMessage } from '@privy-io/react-auth';\nexport function useAdvSigner() {\n  const { signMessage } = useSignMessage();\n  return (m: string) => signMessage({ message: m });\n}\n`,
        'src/lib/adv-order-helper.ts': USE_SIGNER,
      }),
    ).toBe(false);
  }, 150_000);

  it('a wrapper in scripts/ sending eth_sendTransaction through a provider it is handed', () => {
    expect(
      boundaryPassesWith({
        'scripts/adv-helper.ts': `export const useAdvSigner = () => (p: { request(a: unknown): Promise<unknown> }) => p.request({ method: 'eth_sendTransaction', params: [] });\n`,
        'src/lib/adv-order-helper.ts': USE_SIGNER,
      }),
    ).toBe(false);
  }, 150_000);

  it('a module in another root (not src/ or scripts/) imported by src/', () => {
    expect(
      boundaryPassesWith({
        'lib-extra/adv-helper.ts': `export const useAdvSigner = () => 1;\n`,
        'src/lib/adv-order-helper.ts': `import { useAdvSigner } from '../../lib-extra/adv-helper';\nexport const useOrderHelper = () => useAdvSigner();\n`,
      }),
    ).toBe(false);
  }, 150_000);
});
