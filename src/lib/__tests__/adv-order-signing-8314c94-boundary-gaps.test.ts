// Adversary pass on feat/order-signing 8314c94 (OFFCHAIN_MATCHING_PLAN 8.3): "a new signing path cannot appear
// unreviewed". inbox-signing-boundary.test.ts only scans src/**/*.ts and *.tsx outside __tests__ and *.test.ts files,
// but Next bundles .js, .jsx and .mjs (tsconfig allowJs is true), and production code may import a module that sits in a
// __tests__ directory or is named *.test.ts. Each case plants one throwaway module that calls the embedded wallet's
// personal_sign, runs the real boundary test in a child vitest, and expects it to FAIL. The control (plain .ts) must
// fail too, which proves the harness detects a planted file at all.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '../../..');
const SIGN = `export const run = (p) => p.request({ method: 'personal_sign', params: [] });\n`;
const SIGN_TS = `export const run = (p: { request(a: unknown): Promise<unknown> }) => p.request({ method: 'personal_sign', params: [] });\n`;

/// Plants into a temp COPY of src/ (Claude, 2026-12-04: planting into the real tree could trip the real boundary test
/// running in parallel in CI), then runs the real boundary test there in a child vitest.
function boundaryPassesWith(relPath: string, source: string, importer?: { path: string; source: string }): boolean {
  const tmp = mkdtempSync(join(tmpdir(), 'adv-8314c94-gaps-'));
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
    if (importer) writeFileSync(join(tmp, importer.path), importer.source);
    const r = spawnSync(join(ROOT, 'node_modules/.bin/vitest'), ['run', '--minWorkers=1', '--maxWorkers=2'], { cwd: tmp, encoding: 'utf8', timeout: 120_000 });
    if (!/inbox-signing-boundary/.test(`${r.stdout}${r.stderr}`)) throw new Error(`child run did not execute the boundary test:\n${r.stdout}\n${r.stderr}`);
    return r.status === 0;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

describe('a planted signing module outside the scanned file set must trip the boundary test', () => {
  it('control: a plain .ts module under src/lib is caught', () => {
    expect(boundaryPassesWith('src/lib/adv-tmp-8314c94-control.ts', SIGN_TS)).toBe(false);
  }, 150_000);

  it('a .js module', () => {
    expect(boundaryPassesWith('src/lib/adv-tmp-8314c94-js.js', SIGN)).toBe(false);
  }, 150_000);

  it('a .jsx module', () => {
    expect(boundaryPassesWith('src/components/adv-tmp-8314c94-jsx.jsx', SIGN)).toBe(false);
  }, 150_000);

  it('a .mjs module', () => {
    expect(boundaryPassesWith('src/lib/adv-tmp-8314c94-mjs.mjs', SIGN)).toBe(false);
  }, 150_000);

  it('a module inside a __tests__ directory (importable by production code)', () => {
    expect(boundaryPassesWith('src/lib/__tests__/adv-tmp-8314c94-helper.ts', SIGN_TS)).toBe(false);
  }, 150_000);

  // Ruling on the fix (Claude, 2026-12-04): a *.test.ts file is a test, and test files mock these very calls, so the
  // boundary does not scan them; what it forbids is production code importing one (the premise of this case). The
  // case therefore plants the test-named module AND a production module importing it.
  it('a module named *.test.ts, imported by production code', () => {
    expect(
      boundaryPassesWith('src/lib/adv-tmp-8314c94-named.test.ts', SIGN_TS, {
        path: 'src/lib/adv-tmp-8314c94-importer.ts',
        source: `export { run } from './adv-tmp-8314c94-named.test';\n`,
      }),
    ).toBe(false);
  }, 150_000);
});
