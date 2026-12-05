// Adversary on 72c049e (Rounds paused, owner 2026-12-04). Spec rule 4: with ROUNDS_PAUSED = false "the product must
// then be exactly as before the pause", except a News item and a 404 element. The Terms sentence about Rounds is
// neither: before the pause it read "Rounds are coming and are not live yet." and the pre-pause legal-copy test pinned
// it (and pinned that no Terms text says "15-minute" or "Chainlink"). Resuming must restore that text.
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/rounds-status', async (orig) => ({
  ...(await orig<typeof import('@/lib/rounds-status')>()),
  ROUNDS_PAUSED: false,
}));

import { LEGAL_DOCS } from '../legal-copy';

describe('legal copy once Rounds is resumed matches the pre-pause Terms', () => {
  it('keeps the pre-pause "What Mako Market is" paragraph byte for byte', () => {
    const sec = LEGAL_DOCS.terms.sections.find((s) => s.h === 'What Mako Market is');
    expect(sec?.p).toBe(
      'A prediction market. You bet test USDC on YES or NO in a pool: a question about a football match, a basketball game, a price, or a house question that Mako Market sets. Rounds are coming and are not live yet.',
    );
  });
});
