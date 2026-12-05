// Adversary pass on feat/order-signing 867c85b, goal 4 (OFFCHAIN_MATCHING_PLAN 8.3: "a new path that can make the
// embedded key sign or send must not appear without a reviewed change to the boundary test"). The boundary test walks
// src/ and scripts/ with allScripts(), which skips every directory named `node_modules` at any depth. A directory
// `src/lib/node_modules/` is still inside src/: a relative import './node_modules/x' from an ordinary module resolves
// to it (bundler resolution), and the import-root pin accepts it (the target path starts with `src/`). So a signing
// call placed there is invisible to every pin. Each case plants ONE module in a temp COPY of the repo, runs the real
// boundary test there in a child vitest and expects it to FAIL. A case that passes the boundary test is the defect.
import { spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '../../..');

function boundaryPassesWith(edit: (tmp: string) => void): { passed: boolean; resolves: boolean } {
  const tmp = mkdtempSync(join(tmpdir(), 'adv-867c85b-nm-'));
  try {
    cpSync(join(ROOT, 'src'), join(tmp, 'src'), { recursive: true });
    cpSync(join(ROOT, 'scripts'), join(tmp, 'scripts'), { recursive: true });
    symlinkSync(join(ROOT, 'node_modules'), join(tmp, 'node_modules'));
    writeFileSync(join(tmp, 'package.json'), '{"name":"adv-tmp","type":"module"}\n');
    writeFileSync(
      join(tmp, 'vitest.config.ts'),
      `import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { environment: 'node', include: ['src/lib/__tests__/inbox-signing-boundary.test.ts'] } });\n`,
    );
    edit(tmp);
    // The planted file is reachable from the app: the importing module resolves it the way Next does.
    const host = join(tmp, 'src/lib/user-op.ts');
    const res = ts.resolveModuleName('./node_modules/adv-signer', host, { moduleResolution: ts.ModuleResolutionKind.Bundler, allowJs: true }, ts.sys).resolvedModule;
    const r = spawnSync(join(ROOT, 'node_modules/.bin/vitest'), ['run', '--minWorkers=1', '--maxWorkers=2'], { cwd: tmp, encoding: 'utf8', timeout: 120_000 });
    if (!/inbox-signing-boundary/.test(`${r.stdout}${r.stderr}`)) throw new Error(`child run did not execute the boundary test:\n${r.stdout}\n${r.stderr}`);
    return { passed: r.status === 0, resolves: !!res?.resolvedFileName };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const SIGNER = `export const run = (p: { request(a: unknown): Promise<unknown> }) => p.request({ method: 'personal_sign', params: [] });\n`;

describe('a signing call hidden in a directory named node_modules under src/ must trip the boundary test', () => {
  it('control: the same module in an ordinary directory is caught', () => {
    const r = boundaryPassesWith((tmp) => {
      const f = join(tmp, 'src/lib/adv-signer-dir/adv-signer.ts');
      mkdirSync(dirname(f), { recursive: true });
      writeFileSync(f, SIGNER);
    });
    expect(r.passed).toBe(false);
  }, 150_000);

  it('src/lib/node_modules/adv-signer.ts, re-exported by an ordinary module', () => {
    const r = boundaryPassesWith((tmp) => {
      const f = join(tmp, 'src/lib/node_modules/adv-signer.ts');
      mkdirSync(dirname(f), { recursive: true });
      writeFileSync(f, SIGNER);
      appendFileSync(join(tmp, 'src/lib/user-op.ts'), `\nexport * from './node_modules/adv-signer';\n`);
    });
    expect(r.resolves, 'the planted module is reachable by a relative import').toBe(true);
    expect(r.passed, 'boundary test stayed green with a new personal_sign path in src/lib/node_modules').toBe(false);
  }, 150_000);
});
