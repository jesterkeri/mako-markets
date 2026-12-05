// Adversary pass on feat/order-signing 3fc130c, goal 4 (OFFCHAIN_MATCHING_PLAN 8.3: a new path that can make the
// embedded key or a wallet sign or send must not reach production code without a reviewed change to the boundary test).
//
// The boundary test leaves test files (*.test.ts) out of every pin and guards that with "no production module imports
// a test file", and it reads only src/ and scripts/ and guards that with "production code loads scripts only from src/
// and scripts/". Both guards read module specifiers through specifiers(), which keeps only a STRING LITERAL argument. A
// specifier built from literals ('./x.' + 'test', '../../outside/' + 'sign') is the same constant to every bundler
// (esbuild, webpack and Turbopack fold it), but specifiers() drops it, although the same file already has fold() for
// exactly this (member names, RPC literals). So a signing call in a test-named module, or in a module outside src/ and
// scripts/, is bundled and no pin sees it.
//
// Each case plants ONE module in a temp COPY of the repo, runs the real boundary test there in a child vitest and
// expects it to FAIL. A case that passes the boundary test is the defect.
import { spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '../../..');

function boundaryPassesWith(edit: (tmp: string) => void): { passed: boolean; output: string } {
  const tmp = mkdtempSync(join(tmpdir(), 'adv-3fc130c-spec-'));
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
    const r = spawnSync(join(ROOT, 'node_modules/.bin/vitest'), ['run', '--minWorkers=1', '--maxWorkers=2'], { cwd: tmp, encoding: 'utf8', timeout: 150_000 });
    const output = `${r.stdout}${r.stderr}`;
    if (!/inbox-signing-boundary/.test(output)) throw new Error(`child run did not execute the boundary test:\n${output}`);
    return { passed: r.status === 0, output };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/// What the bundler sees: the constant the folded specifier evaluates to, resolved from the importing module.
const resolves = (tmp: string, host: string, specifier: string) =>
  !!ts.resolveModuleName(specifier, join(tmp, host), { moduleResolution: ts.ModuleResolutionKind.Bundler, allowJs: true }, ts.sys).resolvedModule;

const SEND = `export const run = (p: { request(a: unknown): Promise<unknown> }) => p.request({ method: 'eth_sendTransaction', params: [{}] });\n`;
const write = (tmp: string, rel: string, text: string) => {
  const f = join(tmp, rel);
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, text);
};

describe('a wallet send reached through a specifier built from literals must trip the boundary test', () => {
  it('control: a literal import of a test-named module is caught', () => {
    const r = boundaryPassesWith((tmp) => {
      write(tmp, 'src/lib/adv-hidden.test.ts', SEND);
      appendFileSync(join(tmp, 'src/lib/user-op.ts'), `\nexport const advLoad = () => import('./adv-hidden.test');\n`);
    });
    expect(r.passed).toBe(false);
  }, 200_000);

  it('control: a literal import of a module outside src/ and scripts/ is caught', () => {
    const r = boundaryPassesWith((tmp) => {
      write(tmp, 'adv-outside/send.ts', SEND);
      appendFileSync(join(tmp, 'src/lib/user-op.ts'), `\nexport const advLoad = () => import('../../adv-outside/send');\n`);
    });
    expect(r.passed).toBe(false);
  }, 200_000);

  it("a test-named module holding eth_sendTransaction, loaded by import('./adv-hidden.' + 'test')", () => {
    let reachable = false;
    const r = boundaryPassesWith((tmp) => {
      // Not a *.test.ts of its own accord: it carries a trivial test so a full-suite run does not fail on an empty file.
      write(tmp, 'src/lib/adv-hidden.test.ts', `import { it } from 'vitest';\n${SEND}it('noop', () => {});\n`);
      appendFileSync(join(tmp, 'src/lib/user-op.ts'), `\nexport const advLoad = () => import('./adv-hidden.' + 'test');\n`);
      reachable = resolves(tmp, 'src/lib/user-op.ts', './adv-hidden.test');
    });
    expect(reachable, 'the folded specifier is a real module the bundler loads').toBe(true);
    expect(r.passed, 'boundary test stayed green with a new eth_sendTransaction path in a test-named module').toBe(false);
  }, 200_000);

  it("a module outside src/ and scripts/ holding eth_sendTransaction, loaded by import('../../adv-outside/' + 'send')", () => {
    let reachable = false;
    const r = boundaryPassesWith((tmp) => {
      write(tmp, 'adv-outside/send.ts', SEND);
      appendFileSync(join(tmp, 'src/lib/user-op.ts'), `\nexport const advLoad = () => import('../../adv-outside/' + 'send');\n`);
      reachable = resolves(tmp, 'src/lib/user-op.ts', '../../adv-outside/send');
    });
    expect(reachable, 'the folded specifier is a real module the bundler loads').toBe(true);
    expect(r.passed, 'boundary test stayed green with a new eth_sendTransaction path outside the scanned roots').toBe(false);
  }, 200_000);
});
