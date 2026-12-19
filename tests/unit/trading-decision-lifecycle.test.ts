import { describe, expect, it } from "vitest";
import { reconcileState } from "../../src/server/modules/trading/infrastructure/strategy-lifecycle.js";

describe("live strategy lifecycle", () => {
  it("preserves two-phase targets when settled and clears them after interruption", () => {
    const state = { symbols: ["005930"], pendingTargets: [{ symbol: "005930" }] };
    reconcileState("cross-sectional-momentum", state, { interrupted: false, positions: [], symbols: ["000660"] });
    expect(state.pendingTargets).not.toBeNull();
    expect(state.symbols).toEqual(["000660", "005930"]);
    reconcileState("cross-sectional-momentum", state, { interrupted: true, positions: [], symbols: [] });
    expect(state.pendingTargets).toBeNull();
  });
  it("rejects retired strategies", () => {
    for (const id of ["range-breakout", "base-rebound-swing"]) {
      expect(() => reconcileState(id, {}, { interrupted: false, positions: [], symbols: [] })).toThrow("실거래 상태 동기화를 지원하지 않는 전략입니다");
    }
  });
});
