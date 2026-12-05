// The boundary test's wallet-member pin must count a member name built only from literals, in element access and in
// destructuring (adversary on 867c85b, unproven suspicion, proven here). Each case plants ONE module in a temp COPY of
// the repo, runs the real boundary test there in a child vitest and expects it to FAIL.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '../../..');

function boundaryPassesWith(planted: string): boolean {
  const tmp = mkdtempSync(join(tmpdir(), 'boundary-members-'));
  try {
    cpSync(join(ROOT, 'src'), join(tmp, 'src'), { recursive: true });
    cpSync(join(ROOT, 'scripts'), join(tmp, 'scripts'), { recursive: true });
    symlinkSync(join(ROOT, 'node_modules'), join(tmp, 'node_modules'));
    writeFileSync(join(tmp, 'package.json'), '{"name":"boundary-tmp","type":"module"}\n');
    writeFileSync(
      join(tmp, 'vitest.config.ts'),
      `import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { environment: 'node', include: ['src/lib/__tests__/inbox-signing-boundary.test.ts'] } });\n`,
    );
    writeFileSync(join(tmp, 'src/lib/planted-member.ts'), planted);
    const r = spawnSync(join(ROOT, 'node_modules/.bin/vitest'), ['run', '--minWorkers=1', '--maxWorkers=1'], { cwd: tmp, encoding: 'utf8', timeout: 120_000 });
    if (!/inbox-signing-boundary/.test(`${r.stdout}${r.stderr}`)) throw new Error(`child run did not execute the boundary test:\n${r.stdout}\n${r.stderr}`);
    return r.status === 0;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const CASES: [string, string][] = [
  ['element access with a + chain', `export const f = (w: any, m: string) => w['sign' + 'Message'](m);\n`],
  ['element access with a template', "export const f = (w: any, m: string) => w[`sign${'Message'}`](m);\n"],
  ['destructuring with a quoted key', `export const f = (w: any) => { const { 'signMessage': s } = w; return s; };\n`],
  ['destructuring with a computed key', `export const f = (w: any) => { const { ['sign' + 'Message']: s } = w; return s; };\n`],
];

describe('a wallet member name built from literals trips the boundary test', () => {
  for (const [name, code] of CASES) {
    it(name, () => {
      expect(boundaryPassesWith(code), `boundary test stayed green with: ${code.trim()}`).toBe(false);
    }, 150_000);
  }
});
