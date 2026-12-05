// Resuming Rounds is one switch (ROUNDS_PAUSED = false): the terms must then read exactly as before the pause, and never
// as paused (Codex ROUNDS_PAUSE R1 F1; adversary on 72c049e: resume must restore the pre-pause text, not new text).
// legal-copy.test.ts covers the paused state.
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/rounds-status", async (orig) => ({
  ...(await orig<typeof import("@/lib/rounds-status")>()),
  ROUNDS_PAUSED: false,
}));

import { LEGAL_DOCS } from "../legal-copy";

describe("legal copy with Rounds switched back on", () => {
  it("restores the pre-pause sentence and never says paused", () => {
    const text = JSON.stringify(LEGAL_DOCS);
    expect(text).toMatch(
      /a house question that Mako Market sets\. Rounds are coming and are not live yet\./,
    );
    expect(text).not.toMatch(/paused/i);
    expect(text).not.toMatch(/no new rounds open/);
  });
});
