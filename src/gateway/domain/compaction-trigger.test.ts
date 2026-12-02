import { describe, expect, it } from "vitest";
import { resolveCompactionTrigger } from "./compaction-trigger.js";

const DEFAULT_POLICY = {
  budgetTokens: 400_000,
  outputReserveCeilingTokens: 65_536,
  wrapUpRoomFraction: 0.5,
};

describe("compaction-trigger", () => {
  it("computes warn, compact, hardFit, and outputReserve without double-subtracting output reserve", () => {
    expect(
      resolveCompactionTrigger({
        contextWindow: 1_000_000,
        maxOutputTokens: 128_000,
        policy: DEFAULT_POLICY,
      }),
    ).toEqual({
      warnThresholdTokens: 301_696,
      compactThresholdTokens: 334_464,
      hardFitLimitTokens: 934_464,
      outputReserveTokens: 65_536,
    });

    expect(
      resolveCompactionTrigger({
        contextWindow: 272_000,
        maxOutputTokens: 128_000,
        policy: DEFAULT_POLICY,
      }),
    ).toEqual({
      warnThresholdTokens: 173_696,
      compactThresholdTokens: 206_464,
      hardFitLimitTokens: 206_464,
      outputReserveTokens: 65_536,
    });
  });

  it("clamps small windows cleanly to zero instead of negative values", () => {
    expect(
      resolveCompactionTrigger({
        contextWindow: 4_000,
        maxOutputTokens: 8_000,
        policy: DEFAULT_POLICY,
      }),
    ).toEqual({
      warnThresholdTokens: 0,
      compactThresholdTokens: 0,
      hardFitLimitTokens: 0,
      outputReserveTokens: 8_000,
    });
  });
});
