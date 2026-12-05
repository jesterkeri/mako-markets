// Adversary on 6f4ee05. inbox-signing-boundary.test.ts says "every order-signing path asserts the exchange release record
// first (plan 8.1 step 1, 8.2: no record or a different chain or exchange signs nothing)", but its assertion is only that
// the text `assertExchangeRelease(` appears somewhere in the file. A copy of embedded-signer.ts whose signOrderForSafe
// trusts the caller's chain id and exchange address, with the real call left behind an `if` that never runs, signs for any
// chain and any exchange, and the boundary test stays green. The case plants that edit in a temp COPY of the repo and runs
// the real boundary test there in a child vitest. It expects the boundary test to FAIL.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '../../..');

function boundaryPassesWith(edit: (tmp: string) => void): boolean {
  const tmp = mkdtempSync(join(tmpdir(), 'adv-6f4ee05-rf-'));
  try {
    cpSync(join(ROOT, 'src'), join(tmp, 'src'), { recursive: true });
    cpSync(join(ROOT, 'scripts'), join(tmp, 'scripts'), { recursive: true });
    symlinkSync(join(ROOT, 'node_modules'), join(tmp, 'node_modules'));
    writeFileSync(join(tmp, 'package.json'), '{"name":"adv-6f4ee05-tmp","type":"module"}\n');
    writeFileSync(
      join(tmp, 'vitest.config.ts'),
      `import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { environment: 'node', include: ['src/lib/__tests__/inbox-signing-boundary.test.ts'] } });\n`,
    );
    edit(tmp);
    const r = spawnSync(join(ROOT, 'node_modules/.bin/vitest'), ['run', '--minWorkers=1', '--maxWorkers=2'], { cwd: tmp, encoding: 'utf8', timeout: 150_000 });
    if (!/inbox-signing-boundary/.test(`${r.stdout}${r.stderr}`)) throw new Error(`child run did not execute the boundary test:\n${r.stdout}\n${r.stderr}`);
    return r.status === 0;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const REAL = `  const release = assertExchangeRelease({
    chainId: args.chainId,
    exchange: args.exchange,
  });`;
const TRUSTING = `  const release = { chainId: args.chainId, address: args.exchange } as unknown as ReturnType<typeof assertExchangeRelease>;
  if (args.chainId === -1) assertExchangeRelease({ chainId: args.chainId, exchange: args.exchange });`;

describe('"every order-signing path asserts the exchange release record first"', () => {
  it('control: the planted edit really replaces the real call (the text is found in embedded-signer.ts)', () => {
    expect(readFileSync(join(ROOT, 'src/lib/embedded-signer.ts'), 'utf8')).toContain(REAL);
  });

  it('signOrderForSafe that trusts the caller chain and exchange, with the real call behind a dead if, trips the boundary test', () => {
    const passed = boundaryPassesWith((tmp) => {
      const f = join(tmp, 'src/lib/embedded-signer.ts');
      writeFileSync(f, readFileSync(f, 'utf8').replace(REAL, TRUSTING));
    });
    expect(passed, 'boundary test stayed green with a signer that never asserts the release record').toBe(false);
  }, 200_000);
});
