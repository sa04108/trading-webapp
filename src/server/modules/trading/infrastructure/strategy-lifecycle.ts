/** 전략 자체의 백테스트 동작은 유지하고, 실제 주문 결과가 확정된 경계에서만 호출한다. */
export function reconcileState(id: string, value: unknown, input: { interrupted: boolean; positions: readonly string[]; symbols: readonly string[] }): void {
  if (!value || typeof value !== "object") throw new Error("전략 상태가 올바르지 않습니다");
  const state = value as Record<string, unknown>;
  const rank = ["cross-sectional-momentum", "earnings-acceleration-rank", "low-per-high-roe-rank"].includes(id);
  if (!rank) throw new Error("실거래 상태 동기화를 지원하지 않는 전략입니다");
  if (!Array.isArray(state.symbols) || !state.symbols.every((symbol) => typeof symbol === "string")) throw new Error("전략 종목 상태가 올바르지 않습니다");
  state.symbols = [...new Set([...state.symbols, ...input.symbols, ...input.positions])].sort();
  if (!("pendingTargets" in state) || !(state.pendingTargets === null || Array.isArray(state.pendingTargets))) throw new Error("전략 리밸런스 상태가 올바르지 않습니다");
  if (input.interrupted) state.pendingTargets = null;
}
