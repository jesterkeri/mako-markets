// Resuming Rounds is one switch (ROUNDS_PAUSED = false): the terms must then describe Rounds as live, not paused
// (Codex ROUNDS_PAUSE R1 F1). legal-copy.test.ts covers the paused state.
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/rounds-status", async (orig) => ({
  ...(await orig<typeof import("@/lib/rounds-status")>()),
  ROUNDS_PAUSED: false,
}));

import { LEGAL_DOCS } from "../legal-copy";

describe("legal copy with Rounds live", () => {
  it("describes Rounds as live and never as paused", () => {
    const text = JSON.stringify(LEGAL_DOCS);
    expect(text).toMatch(
      /You can also call BTC UP or DOWN in a 15-minute round, settled on Chainlink prices\./,
    );
    expect(text).not.toMatch(/paused/i);
    expect(text).not.toMatch(/no new rounds open/);
  });
});
