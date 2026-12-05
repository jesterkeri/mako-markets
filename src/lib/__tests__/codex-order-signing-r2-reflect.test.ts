// Codex ORDER_SIGNING R2 F1: the boundary's member pin read property access, element access and destructuring, not
// reflective reads, so `Reflect.get(usePrivy(), 'signMessage')` added to PrivyAuth.tsx (a file already allowed to import
// usePrivy) left the boundary test green. Each case plants ONE change in a temp COPY of the repo, runs the real boundary
// test there in a child vitest and expects it to FAIL. Controls: the unchanged copy passes, the plain spelling fails.
import { spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '../../..');

function boundaryPassesWith(edit: (tmp: string) => void): boolean {
  const tmp = mkdtempSync(join(tmpdir(), 'codex-r2-reflect-'));
  try {
    cpSync(join(ROOT, 'src'), join(tmp, 'src'), { recursive: true });
    cpSync(join(ROOT, 'scripts'), join(tmp, 'scripts'), { recursive: true });
    symlinkSync(join(ROOT, 'node_modules'), join(tmp, 'node_modules'));
    writeFileSync(join(tmp, 'package.json'), '{"name":"codex-r2-tmp","type":"module"}\n');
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

const appendTo = (rel: string, text: string) => (tmp: string) => appendFileSync(join(tmp, rel), text);
const plant = (rel: string, text: string) => (tmp: string) => {
  const f = join(tmp, rel);
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, text);
};
const PRIVY_AUTH = 'src/components/PrivyAuth.tsx';

describe('a reflective read of a wallet signing member must trip the boundary test', () => {
  it('control: the unchanged copy passes', () => {
    expect(boundaryPassesWith(() => {})).toBe(true);
  }, 200_000);

  it('control: usePrivy().signMessage in PrivyAuth.tsx is caught', () => {
    expect(boundaryPassesWith(appendTo(PRIVY_AUTH, `\nexport function useAdvSign() {\n  const p = usePrivy();\n  return p.signMessage;\n}\n`))).toBe(false);
  }, 200_000);

  it("Reflect.get(usePrivy(), 'signMessage') in PrivyAuth.tsx (Codex's case)", () => {
    const passed = boundaryPassesWith(appendTo(PRIVY_AUTH, `\nexport function useAdvSign() {\n  const p = usePrivy();\n  return Reflect.get(p, 'signMessage');\n}\n`));
    expect(passed, 'boundary test stayed green with a reflective signMessage read').toBe(false);
  }, 200_000);

  it('an aliased Reflect with a key that is not a literal, in a new module', () => {
    const passed = boundaryPassesWith(plant('src/lib/adv-reflect.ts', `const R = Reflect;\nexport const pick = (o: object, k: string) => R.get(o, k);\n`));
    expect(passed, 'boundary test stayed green with a new reflective read').toBe(false);
  }, 200_000);

  it("Object.getOwnPropertyDescriptor(wallet, 'sign' + 'Message') in a new module", () => {
    const passed = boundaryPassesWith(plant('src/lib/adv-reflect.ts', `export const pick = (w: object) => Object.getOwnPropertyDescriptor(w, 'sign' + 'Message')?.value;\n`));
    expect(passed, 'boundary test stayed green with a descriptor read of signMessage').toBe(false);
  }, 200_000);
});
