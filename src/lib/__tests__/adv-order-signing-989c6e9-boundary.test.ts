// Adversary pass on feat/order-signing 989c6e9 (OFFCHAIN_MATCHING_PLAN 8.3): the boundary pins must fail when another
// module can sign with the embedded wallet. Each case plants one throwaway module under src/lib/, runs the real
// inbox-signing-boundary.test.ts in a child vitest, and expects it to FAIL (a new unreviewed signing path). The control
// plants the plain spelling and must fail, which proves the harness itself detects a planted file.
import { spawnSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '../../..');

function boundaryPassesWith(name: string, source: string): boolean {
  const file = join(ROOT, 'src/lib', `adv-tmp-989c6e9-${name}.ts`);
  writeFileSync(file, source);
  try {
    const r = spawnSync('npx', ['vitest', 'run', 'src/lib/__tests__/inbox-signing-boundary.test.ts', '--minWorkers=1', '--maxWorkers=2'], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 120_000,
    });
    return r.status === 0;
  } finally {
    rmSync(file, { force: true });
  }
}

describe('a planted third signing module must trip the boundary test', () => {
  it('control: the plain personal_sign spelling is caught', () => {
    expect(boundaryPassesWith('control', `export const run = (p: { request(a: unknown): Promise<unknown> }) => p.request({ method: 'personal_sign', params: [] });\n`)).toBe(false);
  }, 150_000);

  it('personal_sign written as a template literal is caught', () => {
    expect(boundaryPassesWith('backtick', 'export const run = (p: { request(a: unknown): Promise<unknown> }) => p.request({ method: `personal_sign`, params: [] });\n')).toBe(false);
  }, 150_000);

  it('eth_signTypedData_v4 after a string containing two slashes on the same line is caught', () => {
    expect(
      boundaryPassesWith('slashes', `export const run = (p: { request(a: unknown): Promise<unknown> }) => { const s = "a//b"; return p.request({ method: 'eth_signTypedData_v4', params: [s] }); };\n`),
    ).toBe(false);
  }, 150_000);

  it('raw eth_sign (signs any 32 bytes) is caught', () => {
    expect(boundaryPassesWith('ethsign', `export const run = (p: { request(a: unknown): Promise<unknown> }, h: string) => p.request({ method: 'eth_sign', params: [h] });\n`)).toBe(false);
  }, 150_000);
});
