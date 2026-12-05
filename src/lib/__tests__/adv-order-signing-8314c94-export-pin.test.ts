// Adversary pass on feat/order-signing 8314c94 (OFFCHAIN_MATCHING_PLAN 8.3): "A new test pins that embedded-signer.ts
// exports exactly signSafeOpHash and signOrderForSafe as signing functions" so that no function can sign "any 32 bytes"
// beside them. The pin in inbox-signing-boundary.test.ts lists only `export function` declarations whose NAME starts
// with "sign", and its no-hash check looks only at the text after signOrderForSafe. embedded-signer.ts is already
// allowed to contain personal_sign, so a function with another name, another export form or a differently named
// parameter reaches personal_sign with a caller-chosen digest and the boundary test stays green.
//
// Production code is never touched: each case copies src/ to a temp directory, appends the extra signer to the COPY of
// embedded-signer.ts, runs the real inbox-signing-boundary.test.ts there in a child vitest, and expects it to FAIL.
// The control (a hash-typed parameter after signOrderForSafe) must fail, which proves the copy is really scanned.
import { spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '../../..');

function boundaryPassesWithAppendedSigner(extra: string): boolean {
  const tmp = mkdtempSync(join(tmpdir(), 'adv-8314c94-'));
  try {
    cpSync(join(ROOT, 'src'), join(tmp, 'src'), { recursive: true });
    cpSync(join(ROOT, 'scripts'), join(tmp, 'scripts'), { recursive: true }); // the boundary reads scripts/ too (Codex ORDER_SIGNING R1 F1)
    symlinkSync(join(ROOT, 'node_modules'), join(tmp, 'node_modules'));
    writeFileSync(join(tmp, 'package.json'), '{"name":"adv-tmp","type":"module"}\n');
    writeFileSync(
      join(tmp, 'vitest.config.ts'),
      `import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { environment: 'node', include: ['src/lib/__tests__/inbox-signing-boundary.test.ts'] } });\n`,
    );
    appendFileSync(join(tmp, 'src/lib/embedded-signer.ts'), `\n${extra}\n`);
    const r = spawnSync(join(ROOT, 'node_modules/.bin/vitest'), ['run', '--minWorkers=1', '--maxWorkers=2'], { cwd: tmp, encoding: 'utf8', timeout: 120_000 });
    if (!/inbox-signing-boundary/.test(`${r.stdout}${r.stderr}`)) throw new Error(`child run did not execute the boundary test:\n${r.stdout}\n${r.stderr}`);
    return r.status === 0;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const BODY = (param: string) => `{
  const signer = await readySigner();
  return (await signer.provider.request({ method: 'personal_sign', params: [${param}, signer.address.toLowerCase()] })) as Hex;
}`;

describe('an extra personal_sign function in embedded-signer.ts must trip the boundary test', () => {
  it('control: a function named sign* taking `hash: Hex`, exported with `export async function`, after signOrderForSafe', () => {
    expect(boundaryPassesWithAppendedSigner(`export async function signAnything(hash: Hex): Promise<Hex> ${BODY('hash')}`)).toBe(false);
  }, 150_000);

  it('an exported function whose name does not start with "sign" signs a caller-chosen digest', () => {
    expect(boundaryPassesWithAppendedSigner(`export async function approveDigest(digest: Hex): Promise<Hex> ${BODY('digest')}`)).toBe(false);
  }, 150_000);

  it('a sign* function exported through an export list', () => {
    expect(boundaryPassesWithAppendedSigner(`async function signAnyDigest(digest: Hex): Promise<Hex> ${BODY('digest')}\nexport { signAnyDigest };`)).toBe(false);
  }, 150_000);

  it('a default export that signs a caller-chosen digest', () => {
    expect(boundaryPassesWithAppendedSigner(`export default async function (digest: Hex): Promise<Hex> ${BODY('digest')}`)).toBe(false);
  }, 150_000);
});
