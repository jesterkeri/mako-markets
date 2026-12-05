// Adversary on 293ce45 (Rounds paused, owner 2026-12-04). Spec 4: resuming is ONE switch, ROUNDS_PAUSED in
// src/lib/rounds-status.ts, plus the cron line. The pause tests assert the PAUSED state against the real constant
// (`expect(ROUNDS_PAUSED).toBe(true)`, the notice text, the paused terms sentence), with no pin of their own. So the
// day the owner flips the switch the suite goes red in about twenty tests (measured: ROUNDS_PAUSED aliased to false
// failed 22 of them across 10 files), and the switch is no longer ONE change. A test that asserts the paused state must
// pin it with vi.mock('@/lib/rounds-status') (as rounds-paused-round-page.test.tsx does) or branch on the constant (as
// how-to-play.test.tsx does), so the live-again state is covered by the rounds-live-* tests alone.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const DIRS = ['src/lib/__tests__', 'src/lib/leaderboard/__tests__'];

/// A test file that asserts the paused state outright.
const ASSERTS_PAUSED = /control: paused|expect\(ROUNDS_PAUSED\)\.toBe\(true\)|isn't available for now|Rounds is paused:/;

/// Source with whole-line comments removed, so a comment cannot stand in for the pin.
const code = (src: string) =>
  src
    .split('\n')
    .filter((l) => !/^\s*\/\//.test(l))
    .join('\n');

const PINS_IT = /vi\.mock\(\s*['"]@\/lib\/rounds-status['"]/;

describe('Rounds pause tests do not depend on the constant staying true', () => {
  it('every test that asserts the paused state pins ROUNDS_PAUSED itself', () => {
    const unpinned: string[] = [];
    let scanned = 0;
    for (const dir of DIRS) {
      for (const f of readdirSync(dir)) {
        if (!/\.test\.tsx?$/.test(f) || f === 'adv-rounds-pause-293ce45-resume-suite.test.ts') continue;
        const body = code(readFileSync(join(dir, f), 'utf8'));
        scanned++;
        if (ASSERTS_PAUSED.test(body) && !PINS_IT.test(body)) unpinned.push(join(dir, f));
      }
    }
    // Control: the scan really read the suite.
    expect(scanned).toBeGreaterThan(100);
    expect(unpinned.sort()).toEqual([]);
  });
});
