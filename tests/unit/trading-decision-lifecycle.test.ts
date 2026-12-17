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
  it("reconciles base-rebound-swing holding state without symbols list", () => {
    const holding = { pendingEntry: true, exitPending: true, entryAtr: null, stopLevel: null, highestClose: null, barsHeld: 2 };
    const state = { bySymbol: new Map([["005930", { holding, atr: { atr: 15 }, recentBars: [] }]]) };
    reconcileState("base-rebound-swing", state, { interrupted: true, positions: ["005930"], symbols: ["005930"] });
    expect(holding).toMatchObject({ pendingEntry: false, exitPending: false, entryAtr: 15, stopLevel: null, barsHeld: 2 });
  });
  it("rejects retired strategies", () => {
    expect(() => reconcileState("range-breakout", {}, { interrupted: false, positions: [], symbols: [] })).toThrow("실거래 상태 동기화를 지원하지 않는 전략입니다");
  });
});
