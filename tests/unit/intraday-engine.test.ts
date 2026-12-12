import { INTRADAY_STRATEGIES, intradayRunRequestSchema } from "../../src/shared/schemas/intraday-strategies.js";
import { describe, expect, it } from "vitest";
import {
  aggregateIntradayBars,
  runIntradayBacktest,
} from "../../src/runtime/modules/intraday/domain/engine.js";
import {
  intradayRequestSchema,
  type IntradayBar,
  type IntradayRequest,
} from "../../src/shared/schemas/intraday.js";
import { backtestRequestSchema } from "../../src/shared/schemas/backtest-request.js";
import { computeMetrics } from "../../src/runtime/modules/backtest/domain/metrics.js";

const date = "2026-11-12";
const at = (time: string, day = date) => Date.parse(`${day}T${time}:00+09:00`);
function request(): Extract<IntradayRequest, { strategyId: "intraday-ema" }> {
  return {
    mode: "intraday",
    strategyId: "intraday-ema",
    symbol: "005930",
    period: { from: date, to: date },
    timeframe: "1m",
    initialCash: 100_000,
    parameters: {
      fast: 2,
      slow: 3,
      volumePeriod: 2,
      volumeMultiplier: 1,
      maxDailyEntries: 10,
      cooldownMinutes: 0,
      maxHoldingMinutes: 380,
      intradayDriftLookbackDays: 0,
      allocationPct: 95,
      stopLossPct: 50,
      takeProfitPct: 100,
    },
    execution: {
      holdingPolicy: "DAY_ONLY",
      commissionBps: 0,
      taxBps: 0,
      slippageBps: 0,
      latencyMs: 1,
      orderExpiryMinutes: 3,
      maxParticipationPct: 10,
    },
  };
}
function bars(day = date): IntradayBar[] {
  return Array.from({ length: 380 }, (_, i) => ({
    endMs: at("09:00", day) + (i + 1) * 60_000,
    open: i < 5 ? 1000 : 1010,
    high: i < 5 ? 1000 : 1010,
    low: i < 5 ? 1000 : 1010,
    close: i < 5 ? 1000 : 1010,
    volume: 1000,
  }));
}
const run = (data = bars(), req: IntradayRequest = request(), tradingDates = [date]) =>
  runIntradayBacktest({
    request: req,
    bars: data,
    tradingDates,
    dataRevision: "pinned",
  });

describe("분봉 정보 시각과 주문 생명주기", () => {
  // 기존 단일 거래일 체결 검사는 분봉 수익률 대신 거래일말 수익률로 Sharpe를 계산하는지 확인하지 못한다.
  it("분봉도 일봉과 같은 거래일말 수익률과 날짜별 무위험수익률로 Sharpe를 계산한다", () => {
    const data = bars();
    for (const bar of data.slice(10)) Object.assign(bar, { open: 900, high: 900, low: 900, close: 900 });
    const result = run([...data, ...bars("2026-11-13")], {
      ...request(), period: { from: date, to: "2026-11-13" },
    }, [date, "2026-11-13"]);
    const daily = [date, "2026-11-13"].map((day) => {
      const last = result.equity.filter((point) => point.endMs <= at("15:20", day)).at(-1)!;
      return { tsMs: last.endMs, equity: last.equity };
    });
    const expected = computeMetrics(daily, [], [], request().initialCash, 0);
    expect(expected.sharpe).not.toBeNull();
    expect(result.metrics.sharpe).toBeCloseTo(expected.sharpe!, 12);
    expect(result.metrics.sharpeBasis).toEqual(expected.sharpeBasis);
    expect(result.dailyEvaluation?.summary).toMatchObject({ isComplete: true, expectedDays: 2, evaluatedDays: 2 });
    expect(result.dailyEvaluation?.summary.sharpe).toBe(result.metrics.sharpe);
  });

  it("확정 봉 신호와 지연을 지난 시가 체결을 구별하며 현금과 청산을 보존한다", () => {
    const result = run();
    expect(result.signals[0]).toMatchObject({ atMs: at("09:06"), side: "BUY" });
    expect(result.fills[0]).toMatchObject({
      signalAtMs: at("09:06"),
      eligibleAtMs: at("09:06") + 1,
      atMs: at("09:07"),
      qty: 94,
      price: 1010,
    });
    expect(result.fills.at(-1)).toMatchObject({
      signalAtMs: at("15:15"),
      atMs: at("15:16"),
      side: "SELL",
    });
    expect(result.position.quantity).toBe(0);
    expect(result.metrics.pnl).toBe(0);
    expect(result.metrics.maxDrawdownPct).toBe(0);
    expect(result.metrics.dailyMaxDrawdownPct).toBe(0);
    expect(result.metrics.completedTrades).toBe(1);
    expect(result.equity.every((e) => e.cash >= 0)).toBe(true);
    expect(
      result.fills.every(
        (f) => f.atMs >= f.eligibleAtMs && f.atMs > f.signalAtMs,
      ),
    ).toBe(true);
  });
  // 기존 체결 검사는 장중·거래일말 최대 낙폭의 부호와 크기를 확인하지 않는다.
  it("고점 대비 손실을 장중과 거래일말 모두 음의 최대 낙폭으로 기록한다", () => {
    const data = bars();
    for (const bar of data.slice(10)) {
      Object.assign(bar, { open: 900, high: 900, low: 900, close: 900 });
    }
    const result = run(data);

    expect(result.metrics.pnl).toBe(-10_340);
    expect(result.metrics.maxDrawdownPct).toBeCloseTo(-10.34);
    expect(result.metrics.dailyMaxDrawdownPct).toBeCloseTo(-10.34);
  });
  it("미래 거래량으로 주문 수량을 늘리지 않고 부분체결 잔량을 만료시킨다", () => {
    const data = bars();
    for (const i of [3, 4, 5]) data[i]!.volume = 100;
    for (let i = 7; i < data.length; i++) data[i]!.volume = i <= 9 ? 20 : 0;
    const result = run(
      [...data, ...bars("2026-11-13")],
      { ...request(), period: { from: date, to: "2026-11-13" } },
      [date, "2026-11-13"],
    );
    expect(
      result.fills.filter((f) => f.side === "BUY").map((f) => f.qty),
    ).toEqual([2, 2, 2]);
    expect(result.orderEvents).toContainEqual(
      expect.objectContaining({ status: "EXPIRED", remainingQty: 4 }),
    );
    expect(result.position.quantity).toBe(6);
    expect(result.processedBars).toBe(380);
    expect(result.warnings.join(" ")).toContain("당일 청산에 실패");
    const generous = bars();
    for (const i of [3, 4, 5]) generous[i]!.volume = 100;
    generous[7]!.volume = 1_000_000;
    expect(run(generous).fills[0]!.qty).toBe(10);
  });
  it("매도 슬리피지가 최소 호가 아래로 내려가도 0원으로 체결하지 않는다", () => {
    const data = bars();
    for (let i = 10; i < data.length; i++)
      Object.assign(data[i]!, { open: 1, high: 1, low: 1, close: 1 });
    const req = request();
    req.execution.slippageBps = 5;
    const result = run(data, req),
      sells = result.fills.filter((f) => f.side === "SELL");
    expect(sells.length).toBeGreaterThan(0);
    expect(sells.every((f) => f.price === 1)).toBe(true);
  });
  it("불완전한 집계 봉은 생략하고 누락은 경고하되 중복 입력은 거부한다", () => {
    const data = bars();
    const first = aggregateIntradayBars(data, "5m")[0]!;
    expect(first).toMatchObject({
      endMs: at("09:05"),
      open: 1000,
      close: 1000,
      volume: 5000,
    });
    const incomplete = data.filter((_, i) => i !== 2);
    expect(aggregateIntradayBars(incomplete, "5m")[0]!.endMs).toBe(at("09:10"));
    const result = run(incomplete, { ...request(), timeframe: "5m" });
    expect(result.processedBars).toBe(379);
    expect(result.warnings.join(" ")).toContain("분봉 1개(1구간)가 누락");
    expect(result.signals.every((signal) => signal.atMs >= at("09:10"))).toBe(true);
    expect(result.equity.some((point) => point.endMs === at("09:03"))).toBe(false);
    expect(() => run([...data, data[0]!])).toThrow("중복");
  });
  // 날짜 예외를 제거해도 첫 수신 봉을 시초로 바꾸거나 빠진 시초 범위로 진입하면 안 된다.
  it.each(["2026-01-02", "2026-01-05"])("%s의 개장 구간 누락을 경고하고 ORB의 시초 범위를 이동하지 않는다", (day) => {
    const data = bars(day).slice(0, 320).map((bar) => ({ ...bar, endMs: bar.endMs + 60 * 60_000 }));
    const req = { ...request(), period: { from: day, to: day } };
    const result = run(data, req, [day]);
    expect(result.processedBars).toBe(320);
    expect(result.equity[0]!.endMs).toBe(at("10:01", day));
    expect(result.signals[0]).toMatchObject({ atMs: at("10:06", day), side: "BUY" });
    expect(result.fills.at(-1)).toMatchObject({ atMs: at("15:16", day), side: "SELL" });
    expect(result.warnings.join(" ")).toContain("분봉 60개(1구간)가 누락");
    const orb = run(data, {
      ...req,
      strategyId: "intraday-orb",
      parameters: { openingMinutes: 5, entryWindowMinutes: 15, breakoutBps: 0, volumeMultiplier: 1, allocationPct: 95, stopLossPct: 50, takeProfitPct: 100 },
    }, [day]);
    expect(orb.signals).toEqual([]);
    expect(orb.fills).toEqual([]);
    expect(orb.warnings.join(" ")).toContain("시초가 범위 돌파 진입을 생략");
    expect(aggregateIntradayBars(data, "5m")[0]!.endMs).toBe(at("10:05", day));
  });
  // 기존에는 결측 시 실행을 거부해 누락 뒤 체결·만료와 마지막 봉 누락 시 잔량 보존을 검사할 수 없었다.
  it.each([2, 5])("신호 뒤 %i분 누락 중에는 체결하지 않고 다음 봉에서 주문 유효시간을 적용한다", (missing) => {
    const data = bars().filter((_, i) => i < 6 || i >= 6 + missing);
    const result = run(data);
    expect(result.signals[0]).toMatchObject({ atMs: at("09:06"), side: "BUY" });
    expect(result.fills.every((fill) => data.some((bar) => bar.endMs - 60_000 === fill.atMs))).toBe(true);
    if (missing === 2) {
      expect(result.fills[0]).toMatchObject({ atMs: at("09:08"), side: "BUY" });
      expect(result.position.quantity).toBe(0);
    } else {
      expect(result.fills).toEqual([]);
      expect(result.orderEvents).toContainEqual(expect.objectContaining({ orderId: result.signals[0]!.id, status: "EXPIRED", atMs: at("09:09") + 1 }));
    }
  });
  it.each([
    { signalTime: "15:05", status: "EXPIRED", terminalAt: at("15:08") + 1 },
    { signalTime: "15:09", status: "CANCELLED", terminalAt: at("15:10") },
  ])("누락이 진입 마감을 넘겨도 $signalTime 매수의 첫 종료 조건을 기록한다", ({ signalTime, status, terminalAt }) => {
    const signalAt = at(signalTime);
    const beforeGap = bars().filter((bar) => bar.endMs <= signalAt).map((bar) => {
      const price = bar.endMs === signalAt ? 1010 : 1000;
      return { ...bar, open: price, high: price, low: price, close: price };
    });
    // 이후 봉이 아예 없어도, 마감 뒤에 다시 와도 같은 주문 종료 시각을 유지한다.
    for (const suffix of [[], bars().filter((bar) => bar.endMs >= at("15:12"))]) {
      const result = run([...beforeGap, ...suffix]);
      expect(result.signals).toHaveLength(1);
      expect(result.signals[0]).toMatchObject({ atMs: signalAt, side: "BUY" });
      expect(result.fills).toEqual([]);
      expect(result.orderEvents).toEqual([expect.objectContaining({ orderId: result.signals[0]!.id, status, atMs: terminalAt })]);
    }
  });
  it("마지막 봉 누락으로 청산하지 못하면 실제 잔량을 보존하고 다음 날 매매를 시작하지 않는다", () => {
    const nextDay = "2026-11-13";
    const data = bars().filter((bar) => bar.endMs <= at("15:15"));
    const result = run([...data, ...bars(nextDay)], { ...request(), period: { from: date, to: nextDay } }, [date, nextDay]);
    expect(result.processedBars).toBe(375);
    expect(result.fills).toHaveLength(1);
    expect(result.position).toMatchObject({ quantity: 94, lastPrice: 1010 });
    expect(result.orderEvents).toContainEqual(expect.objectContaining({ status: "EXPIRED", atMs: at("15:18") + 1, remainingQty: 94 }));
    expect(result.metrics.completedTrades).toBe(0);
    expect(result.metrics.pnl).toBe(0);
    expect(result.equity.at(-1)).toMatchObject({ endMs: at("15:15"), cash: 5060, quantity: 94, equity: 100000 });
    expect(result.warnings.join(" ")).toContain(`${date} 당일 청산에 실패해 94주가 남았습니다`);
    expect(result.dailyEvaluation?.days.map((day) => day.status)).toEqual(["EXIT_FAILED", "NOT_RUN"]);
    expect(result.dailyEvaluation?.days[0]).toMatchObject({ closingQuantity: 94, pnl: 0, missingMinutes: 5 });
    expect(result.dailyEvaluation?.days[1]).toMatchObject({ returnPct: null, observedBars: 0, missingMinutes: 0 });
    expect(result.dailyEvaluation?.summary).toMatchObject({ isComplete: false, evaluatedDays: 0, exitFailedDays: 1, notRunDays: 1, meanReturnPct: null, sharpe: null, earlyTermination: { date, remainingQuantity: 94 } });
  });
  // 봉 시가에서만 만료를 처리하면 봉 중간에 만료한 주문이 종가의 새 청산 신호를 막는다.
  it("봉 중간에 만료한 주문을 종가 신호 전에 종료해 청산을 다시 시도한다", () => {
    const data = bars().map((bar) => {
      const price = bar.endMs >= at("15:11") ? 900 : bar.close;
      const volume = bar.endMs >= at("15:12") && bar.endMs <= at("15:15") ? 0 : bar.volume;
      return { ...bar, open: price, high: price, low: price, close: price, volume };
    });
    const req = request();
    req.parameters.stopLossPct = 5;
    const result = run(data, req);
    expect(result.signals.filter((signal) => signal.side === "SELL").map((signal) => signal.atMs)).toEqual([at("15:11"), at("15:15")]);
    expect(result.orderEvents).toContainEqual(expect.objectContaining({ status: "EXPIRED", atMs: at("15:14") + 1 }));
    expect(result.fills.at(-1)).toMatchObject({ side: "SELL", signalAtMs: at("15:15"), atMs: at("15:16") });
    expect(result.position.quantity).toBe(0);
  });
  it("연속 지표 상태를 다음 거래일로 이어가고 장기 지표와 지원 모드를 검증한다", () => {
    const flat = (day: string, price: number) =>
      bars(day).map((b) => ({
        ...b,
        open: price,
        high: price,
        low: price,
        close: price,
      }));
    const result = run(
      [...flat(date, 1000), ...flat("2026-11-13", 10_000)],
      { ...request(), period: { from: date, to: "2026-11-13" } },
      [date, "2026-11-13"],
    );
    // 다일 지표 이월로 다음 날 첫 봉에서 즉시 EMA 골든크로스 신호가 발생한다.
    expect(result.signals[0]).toMatchObject({ atMs: at("09:01", "2026-11-13"), side: "BUY", reason: "EMA" });
    expect(
      intradayRequestSchema.safeParse({ ...request(), mode: "daily" }).success,
    ).toBe(false);
    expect(backtestRequestSchema.safeParse(request()).success).toBe(false);
    // 다일 워밍업 허용으로 15분봉에서 26봉 이상의 장기 EMA도 제출할 수 있다.
    expect(
      intradayRequestSchema.safeParse({
        ...request(),
        timeframe: "15m",
        parameters: { ...request().parameters, slow: 26 },
      }).success,
    ).toBe(true);
  });
  it.each([
    {
      strategyId: "intraday-orb",
      reason: "ORB",
      at: "09:06",
      parameters: {
        openingMinutes: 5,
        entryWindowMinutes: 15,
        breakoutBps: 0,
        volumeMultiplier: 1,
      },
      closes: [1000, 1000, 1000, 1000, 1000, 1010],
    },
    {
      strategyId: "intraday-vwap-reclaim",
      reason: "VWAP",
      at: "09:04",
      parameters: { trendPeriod: 3, volumePeriod: 2, volumeMultiplier: 1 },
      closes: [1000, 900, 800, 1000],
    },
    {
      strategyId: "intraday-bollinger-rsi",
      reason: "BOLLINGER_RSI",
      at: "09:04",
      parameters: { bandPeriod: 3, bandStdDev: 1, rsiPeriod: 2, oversold: 30 },
      closes: [1000, 1000, 800, 850, 900],
    },
  ])("$strategyId의 신호를 지연 체결과 결과에 연결한다", (fixture) => {
    const req = intradayRequestSchema.parse({
      ...request(),
      strategyId: fixture.strategyId,
      parameters: {
        ...fixture.parameters,
        allocationPct: 95,
        stopLossPct: 50,
        takeProfitPct: 100,
      },
    });
    const data = bars().map((b, i) => {
      const close = fixture.closes[i] ?? fixture.closes.at(-1)!;
      return { ...b, open: close, high: close, low: close, close };
    });
    const result = run(data, req);
    expect(result.request.strategyId).toBe(fixture.strategyId);
    expect(result.strategyVersion).toBe("3.0.0");
    expect(result.signals[0]).toMatchObject({
      reason: fixture.reason,
      atMs: at(fixture.at),
      side: "BUY",
    });
    expect(result.fills[0]).toMatchObject({
      reason: fixture.reason,
      atMs: at(fixture.at) + 60_000,
      side: "BUY",
    });
    expect(result.position.quantity).toBe(0);
    expect(result.metrics.pnl).toBe(0);
  });
  it("새 전략 기본값과 기존 EMA 요청을 보존하고 잘못 섞인 파라미터와 불가능한 준비 시간을 거부한다", () => {
    for (const definition of INTRADAY_STRATEGIES) {
      const parsed = intradayRunRequestSchema.parse({
        ...request(),
        timeframe: definition.defaultTimeframe,
        strategyId: definition.id,
        parameters: definition.defaults,
      });
      expect(parsed.parameters).toEqual(definition.defaults);
    }
    expect(intradayRequestSchema.parse(request())).toEqual(request());
    expect(
      intradayRequestSchema.safeParse({
        ...request(),
        strategyId: "intraday-orb",
      }).success,
    ).toBe(false);
    const bb = INTRADAY_STRATEGIES.find(
      (s) => s.id === "intraday-bollinger-rsi",
    )!;
    const boundary = {
      ...request(),
      timeframe: "15m",
      strategyId: bb.id,
      parameters: { ...bb.defaults, bandPeriod: 30 },
    };
    expect(intradayRequestSchema.safeParse(boundary).success).toBe(true);
    expect(
      intradayRequestSchema.safeParse({
        ...boundary,
        parameters: { ...boundary.parameters, bandPeriod: 121 },
      }).success,
    ).toBe(false);
  });
  // 기존 단일 진입 사례는 부분체결 중복 집계, 한도 초기화와 청산 후 재진입 대기를 구별하지 못한다.
  it("실제 포지션 개설만 하루 한도에 반영하고 다음 거래일에 초기화한다", () => {
    const oscillating = (day: string) => bars(day).map((bar, i) => {
      const close = i < 3 ? 990 : i < 18 && Math.floor((i - 3) / 3) % 2 === 0 ? 1010 : 990;
      return { ...bar, open: close, high: close, low: close, close, volume: i === 5 || i === 6 ? 20 : 1000 };
    });
    const nextDay = "2026-11-13";
    const data = [...oscillating(date), ...oscillating(nextDay)];
    const limited = run(data, { ...request(), period: { from: date, to: nextDay }, parameters: { ...request().parameters, maxDailyEntries: 2 } }, [date, nextDay]);
    for (const day of [date, nextDay]) {
      const buys = limited.fills.filter((fill) => fill.side === "BUY" && fill.atMs < at("15:20", day) && fill.atMs >= at("09:00", day));
      expect(buys.length).toBeGreaterThan(2);
      expect(new Set(buys.map((fill) => fill.orderId)).size).toBe(2);
      expect(limited.signals.filter((signal) => signal.side === "BUY" && signal.atMs >= at("09:00", day) && signal.atMs < at("15:20", day)).map((signal) => signal.atMs)).toEqual([at("09:04", day), at("09:10", day)]);
    }
    const unfilled = oscillating(date).map((bar, i) => i >= 5 && i <= 7 ? { ...bar, volume: 0 } : bar);
    const retried = run(unfilled, { ...request(), parameters: { ...request().parameters, maxDailyEntries: 1 } });
    expect(retried.fills.filter((fill) => fill.side === "BUY").map((fill) => fill.signalAtMs)).toEqual([at("09:10")]);
    const cooling = run(oscillating(date), { ...request(), parameters: { ...request().parameters, cooldownMinutes: 10 } });
    expect(cooling.signals.filter((signal) => signal.side === "BUY").map((signal) => signal.atMs)).toEqual([at("09:04")]);
    expect(cooling.position.quantity).toBe(0);
  });
  // 신호 봉 사이에도 최대 보유 시간이 지나지만 누락 구간에 가격·체결을 만들면 안 된다.
  it("최대 보유 시간에 관측된 1분봉으로 청산하고 누락·미체결 시 잔량을 보존한다", () => {
    const req = { ...request(), timeframe: "5m" as const, parameters: { ...request().parameters, maxHoldingMinutes: 5 } };
    const data = bars().map((bar, i) => {
      const close = i < 15 ? 1000 : 1010;
      return { ...bar, open: close, high: close, low: close, close };
    });
    const result = run(data, req);
    expect(result.fills[0]).toMatchObject({ side: "BUY", atMs: at("09:21") });
    expect(result.signals.find((signal) => signal.reason === "MAX_HOLD")).toMatchObject({ side: "SELL", atMs: at("09:26") });
    expect(result.fills.at(-1)).toMatchObject({ side: "SELL", atMs: at("09:27"), reason: "MAX_HOLD" });
    expect(result.position.quantity).toBe(0);
    const missing = run(data.filter((bar) => bar.endMs < at("09:26") || bar.endMs > at("09:29")), req);
    expect(missing.signals.find((signal) => signal.reason === "MAX_HOLD")?.atMs).toBe(at("09:30"));
    expect(missing.fills.at(-1)?.atMs).toBe(at("09:31"));
    const illiquid = run(data.map((bar) => bar.endMs >= at("09:26") ? { ...bar, volume: 0 } : bar), req);
    expect(illiquid.fills.every((fill) => fill.side === "BUY")).toBe(true);
    expect(illiquid.position.quantity).toBeGreaterThan(0);
    expect(illiquid.warnings.join(" ")).toContain("당일 청산에 실패");
  });
  it("기존 요청을 읽되 새 실행의 봉 주기와 불가능한 밴드 조합을 검증한다", () => {
    const old = request();
    expect(intradayRequestSchema.parse(old)).toEqual(old);
    expect(intradayRunRequestSchema.safeParse(old).success).toBe(false);
    const boll = { ...old, strategyId: "intraday-bollinger-rsi", parameters: { bandPeriod: 3, bandStdDev: 2, rsiPeriod: 2, oversold: 30, allocationPct: 50, stopLossPct: 1, takeProfitPct: 2 } };
    expect(intradayRequestSchema.safeParse(boll).success).toBe(true);
    expect(intradayRunRequestSchema.safeParse(boll).success).toBe(false);
  });

});

// 재시작 시 부분 체결, 지표 집계와 주문 시계를 보존하는지 검증한다.
it("직렬화 후 이어 실행해도 단일 실행과 동일한 주문과 체결을 만든다", async () => {
  const { initialIntradayState, advanceIntradaySession } = await import("../../src/runtime/modules/intraday/domain/session-engine.js");
  const req = request();
  const data = bars();
  data[7]!.volume = 100;
  const one = advanceIntradaySession(req, initialIntradayState(req), data, { throughMs: at("15:20") });
  const first = advanceIntradaySession(req, initialIntradayState(req), data.slice(0, 8), { throughMs: data[7]!.endMs });
  expect(first.state.pending).toMatchObject({ requestedQty: 94, remainingQty: 84 });
  const second = advanceIntradaySession(req, JSON.parse(JSON.stringify(first.state)), data.slice(8), { throughMs: at("15:20") });
  expect([...first.signals, ...second.signals]).toEqual(one.signals);
  expect([...first.orders, ...second.orders]).toEqual(one.orders);
  expect([...first.fills, ...second.fills]).toEqual(one.fills);
  expect([...first.orderEvents, ...second.orderEvents]).toEqual(one.orderEvents);
  expect([...first.equity, ...second.equity]).toEqual(one.equity);
  expect(second.state).toEqual(one.state);
});

it("ORB는 활성화 이전 돌파로 당일 진입 기회를 소비하지 않고 재시작 후에도 경계를 보존한다", async () => {
  const { initialIntradayState, advanceIntradaySession } = await import("../../src/runtime/modules/intraday/domain/session-engine.js");
  const req = intradayRequestSchema.parse({ ...request(), strategyId: "intraday-orb", parameters: {
    openingMinutes: 5, entryWindowMinutes: 15, breakoutBps: 0, volumeMultiplier: 1,
    allocationPct: 95, stopLossPct: 50, takeProfitPct: 100,
  } });
  const data = bars().slice(0, 9).map((bar, i) => {
    const close = i === 5 || i === 7 ? 1010 : 1000;
    return { ...bar, open: close, high: close, low: close, close };
  });
  const options = { throughMs: at("09:09"), signalAfterMs: at("09:06") };
  const one = advanceIntradaySession(req, initialIntradayState(req), data, options);
  expect(one.signals).toMatchObject([{ atMs: at("09:08"), side: "BUY", reason: "ORB" }]);
  const first = advanceIntradaySession(req, initialIntradayState(req), data.slice(0, 7), { ...options, throughMs: at("09:07") });
  const second = advanceIntradaySession(req, JSON.parse(JSON.stringify(first.state)), data.slice(7), options);
  expect([...first.signals, ...second.signals]).toEqual(one.signals);
  expect([...first.fills, ...second.fills]).toEqual(one.fills);
});

it("ORB의 실제 미체결 신호는 OFF 후 ON과 기존 체크포인트 재생에도 당일 다시 발생하지 않는다", async () => {
  const { initialIntradayState, advanceIntradaySession } = await import("../../src/runtime/modules/intraday/domain/session-engine.js");
  const req = intradayRequestSchema.parse({ ...request(), period: { from: date, to: "2026-11-13" }, initialCash: 10_000, strategyId: "intraday-orb", parameters: {
    openingMinutes: 5, entryWindowMinutes: 15, breakoutBps: 0, volumeMultiplier: 1,
    allocationPct: 95, stopLossPct: 50, takeProfitPct: 100,
  } });
  const data = bars().slice(0, 8).map((bar, i) => {
    const close = i === 5 || i === 7 ? 101_000 : 100_000;
    return { ...bar, open: close, high: close, low: close, close };
  });
  const first = advanceIntradaySession(req, initialIntradayState(req), data.slice(0, 6), { throughMs: at("09:06"), signalAfterMs: at("09:05") });
  expect(first.signals).toMatchObject([{ atMs: at("09:06"), reason: "ORB" }]);
  expect(first.orderEvents).toMatchObject([{ status: "UNFILLED", remainingQty: 0 }]);
  const second = advanceIntradaySession(req, JSON.parse(JSON.stringify(first.state)), data.slice(6), { throughMs: at("09:08"), signalAfterMs: at("09:07") });
  expect(second.signals).toEqual([]);
  const nextDay = data.map(bar => ({ ...bar, endMs: bar.endMs + 86_400_000 }));
  const nextSession = advanceIntradaySession(req, JSON.parse(JSON.stringify(second.state)), nextDay, { throughMs: at("09:08", "2026-11-13") });
  expect(nextSession.signals).toMatchObject([{ atMs: at("09:06", "2026-11-13"), side: "BUY", reason: "ORB" }]);
  const legacy = JSON.parse(JSON.stringify(first.state));
  delete legacy.signalCheckpoint;
  const restored = advanceIntradaySession(req, legacy, data.slice(6), { throughMs: at("09:08"), signalAfterMs: at("09:07") });
  expect(restored.signals).toEqual([]);
});

it("볼린저 회복은 ON 이전 신호를 주문에 소비하지 않되 회복 기한과 청산을 유지한다", async () => {
  const { initialIntradayState, advanceIntradaySession } = await import("../../src/runtime/modules/intraday/domain/session-engine.js");
  const req = intradayRequestSchema.parse({ ...request(), strategyId: "intraday-bollinger-rsi", parameters: {
    bandPeriod: 4, bandStdDev: 1, rsiPeriod: 2, oversold: 30, recoveryBars: 2,
    allocationPct: 95, stopLossPct: 50, takeProfitPct: 100,
  } });
  const closes = [1000, 1000, 1000, 800, 810, 820, 1000, 1000];
  const data = bars().slice(0, closes.length).map((bar, i) => ({ ...bar, open: closes[i]!, high: closes[i]!, low: closes[i]!, close: closes[i]! }));
  const options = { throughMs: at("09:08"), signalAfterMs: at("09:05") };
  const one = advanceIntradaySession(req, initialIntradayState(req), data, options);
  expect(one.signals).toMatchObject([{ atMs: at("09:06"), side: "BUY", reason: "BOLLINGER_RSI" }, { atMs: at("09:08"), side: "SELL", reason: "BOLLINGER_RSI" }]);
  const first = advanceIntradaySession(req, initialIntradayState(req), data.slice(0, 5), { ...options, throughMs: at("09:05") });
  const next = advanceIntradaySession(req, JSON.parse(JSON.stringify(first.state)), data.slice(5), options);
  expect([...first.signals, ...next.signals]).toEqual(one.signals);
  expect([...first.fills, ...next.fills]).toEqual(one.fills);
  const expiredReq = intradayRequestSchema.parse({ ...req, parameters: { ...req.parameters, recoveryBars: 1 } });
  const expired = advanceIntradaySession(expiredReq, initialIntradayState(expiredReq), data, options);
  expect(expired.signals).toEqual([]);
  const expiredFirst = advanceIntradaySession(expiredReq, initialIntradayState(expiredReq), data.slice(0, 5), { ...options, throughMs: at("09:05") });
  const expiredNext = advanceIntradaySession(expiredReq, JSON.parse(JSON.stringify(expiredFirst.state)), data.slice(5), options);
  expect(expiredNext.signals).toEqual([]);
  const activeFirst = advanceIntradaySession(req, initialIntradayState(req), data.slice(0, 5), { throughMs: at("09:05"), signalAfterMs: at("09:04") });
  expect(activeFirst.signals).toMatchObject([{ atMs: at("09:05"), side: "BUY", reason: "BOLLINGER_RSI" }]);
  const resumed = advanceIntradaySession(req, JSON.parse(JSON.stringify(activeFirst.state)), data.slice(5, 6), { throughMs: at("09:06"), signalAfterMs: at("09:05") });
  expect(resumed.signals).toEqual([]);
  const legacy = JSON.parse(JSON.stringify(first.state));
  delete legacy.signalCheckpoint;
  const restored = advanceIntradaySession(req, legacy, data.slice(5), options);
  expect(restored.signals).toEqual([]);
});

// 기존 테스트는 수수료·세금·슬리피지 분리 합계와 체결별 슬리피지 정합성을 검사하지 않는다.
it("총 비용을 수수료·세금·슬리피지로 분리 집계하고 체결별 슬리피지와 일치시킨다", () => {
  const req = request();
  req.execution.commissionBps = 1.5;
  req.execution.taxBps = 20;
  req.execution.slippageBps = 5;
  const result = run(bars(), req);
  expect(result.fills.length).toBe(2);
  const buy = result.fills[0]!;
  const sell = result.fills[1]!;
  // 매수 1010 * 1.0005 = 1010.505 → 호가(1원) 올림 1011원, 슬리피지 1원/주
  // 매도 1010 * 0.9995 = 1009.495 → 호가(1원) 내림 1009원, 슬리피지 1원/주
  expect(buy.price).toBe(1011);
  expect(sell.price).toBe(1009);
  expect(buy.slippage).toBe(buy.qty * 1);
  expect(sell.slippage).toBe(sell.qty * 1);
  const expectedCommission = buy.commission + sell.commission;
  const expectedTax = sell.tax;
  const expectedSlippage = (buy.slippage ?? 0) + (sell.slippage ?? 0);
  expect(result.metrics.commissionCosts).toBeCloseTo(expectedCommission, 8);
  expect(result.metrics.taxCosts).toBeCloseTo(expectedTax, 8);
  expect(result.metrics.slippageCosts).toBeCloseTo(expectedSlippage, 8);
  expect(result.metrics.totalCosts).toBeCloseTo(
    expectedCommission + expectedTax + expectedSlippage,
    8,
  );
});

// 기존 테스트는 거래량 탈락·장중 수익률 필터·진입 제어·ORB 시초 누락 진단 카운터를 검증하지 않는다.
it("진입 탈락 진단(거래량·장중 수익률 필터·진입 제어·ORB 시초 누락)을 정확히 집계한다", () => {
  // 1) ORB 거래량 탈락 + 시초 누락 일수
  const orbReq = intradayRequestSchema.parse({
    ...request(),
    period: { from: date, to: "2026-11-13" },
    strategyId: "intraday-orb",
    parameters: {
      openingMinutes: 5,
      entryWindowMinutes: 15,
      breakoutBps: 0,
      volumeMultiplier: 2,
      maxDailyEntries: 1,
      cooldownMinutes: 0,
      maxHoldingMinutes: 120,
      intradayDriftLookbackDays: 0,
      allocationPct: 95,
      stopLossPct: 50,
      takeProfitPct: 100,
    },
  });
  const day1 = bars(date).map((b, i) =>
    i === 5 ? { ...b, open: 1010, high: 1010, low: 1010, close: 1010, volume: 1000 } : b,
  );
  // 둘째 날은 09:01 봉을 제거해 시초 범위를 불완전하게 만든다.
  const day2 = bars("2026-11-13").slice(1);
  const orbRes = run([...day1, ...day2], orbReq, [date, "2026-11-13"]);
  expect(orbRes.signals).toEqual([]);
  expect(orbRes.diagnostics).toEqual({
    volumeRejectedSignals: 1,
    driftFilterRejectedSignals: 0,
    orbIncompleteOpeningDays: 1,
    entryControlBlockedSignals: 0,
    corporateActionAdjustments: 0,
  });

  // 2) 최근 N일 장중 수익률 필터 차단 후 양전 시 진입 허용
  const d1 = "2026-11-11", d2 = "2026-11-12", d3 = "2026-11-13";
  // d1: 장중 하락(1000 -> 900)
  const downDay = bars(d1).map((b, i) => {
    const close = i === 0 ? 1000 : 900;
    return { ...b, open: close, high: close, low: close, close };
  });
  // d2: 장중 상승(900 -> 1050) — d1 장중 수익률이 음수라 d2 진입 신호는 필터에 차단된다.
  const upDay = bars(d2).map((b, i) => {
    const close = i < 5 ? 900 : 1050;
    return { ...b, open: close, high: close, low: close, close };
  });
  // d3: 하락 후 반등 — 직전 1일(d2) 장중 수익률이 양수라 d3 진입은 허용된다.
  const thirdDay = bars(d3).map((b, i) => {
    const close = i < 3 ? 1000 : 1080;
    return { ...b, open: close, high: close, low: close, close };
  });
  const driftReq = {
    ...request(),
    period: { from: d1, to: d3 },
    parameters: { ...request().parameters, intradayDriftLookbackDays: 1 },
  };
  const driftRes = run([...downDay, ...upDay, ...thirdDay], driftReq, [d1, d2, d3]);
  expect(driftRes.diagnostics?.driftFilterRejectedSignals).toBeGreaterThanOrEqual(1);
  const buys = driftRes.signals.filter((s) => s.side === "BUY");
  expect(buys.every((s) => s.atMs >= at("09:00", d3))).toBe(true);
  expect(buys.length).toBeGreaterThanOrEqual(1);
});

// 다일 지표 상태를 직렬화해 다음 거래일로 이어가도 단일 실행과 동일한 결과를 내야 한다.
it("다일 연속 지표와 장중 수익률 상태는 거래일 경계 직렬화 후 재개해도 단일 실행과 같다", async () => {
  const { initialIntradayState, advanceIntradaySession } = await import("../../src/runtime/modules/intraday/domain/session-engine.js");
  const d1 = "2026-11-12", d2 = "2026-11-13";
  const req = { ...request(), period: { from: d1, to: d2 }, parameters: { ...request().parameters, intradayDriftLookbackDays: 1 } };
  const day1 = bars(d1).map((b, i) => {
    const close = i < 5 ? 1000 : 1020;
    return { ...b, open: close, high: close, low: close, close };
  });
  const day2 = bars(d2).map((b, i) => {
    const close = i < 3 ? 1000 : 1050;
    return { ...b, open: close, high: close, low: close, close };
  });
  const combined = advanceIntradaySession(req, initialIntradayState(req), [...day1, ...day2], { throughMs: at("15:20", d2) });
  const part1 = advanceIntradaySession(req, initialIntradayState(req), day1, { throughMs: at("15:20", d1) });
  const part2 = advanceIntradaySession(req, JSON.parse(JSON.stringify(part1.state)), day2, { throughMs: at("15:20", d2) });
  expect([...part1.signals, ...part2.signals]).toEqual(combined.signals);
  expect([...part1.fills, ...part2.fills]).toEqual(combined.fills);
  expect(part2.state.diagnostics).toEqual(combined.state.diagnostics);
  expect(part2.state.commissionCosts).toBeCloseTo(combined.state.commissionCosts ?? 0, 8);
  expect(part2.state.taxCosts).toBeCloseTo(combined.state.taxCosts ?? 0, 8);
  expect(part2.state.slippageCosts).toBeCloseTo(combined.state.slippageCosts ?? 0, 8);
});

// 오버나잇 전고점 돌파 스윙의 다일 보유·추적 손절·최대 보유일·자본변동 보정을 검증한다.
it("ALLOW_OVERNIGHT 전고점 돌파 스윙은 다일 보유하며 추적 손절과 자본변동(2:1 분할)을 정상 보정한다", () => {
  const days = [
    "2026-11-02", "2026-11-03", "2026-11-04", "2026-11-05", "2026-11-06",
    "2026-11-09", "2026-11-10", "2026-11-11", "2026-11-12",
  ];
  const makeDay = (day: string, open: number, high: number, low: number, close: number): IntradayBar[] =>
    Array.from({ length: 380 }, (_, i) => ({
      endMs: at("09:00", day) + (i + 1) * 60_000,
      open: i === 0 ? open : close,
      high: i === 15 ? high : Math.max(open, close),
      low: i === 15 ? low : Math.min(open, close),
      close,
      volume: 5000,
    }));
  // 5일 워밍업(고가 1020, 저가 980 -> ATR=40), 6일차 1060 돌파 진입, 7일차 2:1 분할(가격 절반 560 -> 환산 1120 상승), 8일차 480 하락(추적 손절 이탈)
  const allBars = [
    ...makeDay(days[0]!, 1000, 1020, 980, 1000),
    ...makeDay(days[1]!, 1000, 1020, 980, 1000),
    ...makeDay(days[2]!, 1000, 1020, 980, 1000),
    ...makeDay(days[3]!, 1000, 1020, 980, 1000),
    ...makeDay(days[4]!, 1000, 1020, 980, 1010),
    ...makeDay(days[5]!, 1020, 1060, 1020, 1060),
    ...makeDay(days[6]!, 560, 580, 550, 570),
    ...makeDay(days[7]!, 560, 560, 480, 480),
    ...makeDay(days[8]!, 480, 490, 470, 480),
  ];
  const req = intradayRequestSchema.parse({
    mode: "intraday",
    strategyId: "intraday-breakout-swing",
    symbol: "005930",
    period: { from: days[0]!, to: days.at(-1)! },
    timeframe: "15m",
    initialCash: 10_000_000,
    parameters: {
      breakoutDays: 5,
      atrDays: 5,
      stopAtrMultiplier: 2,
      trailAtrMultiplier: 2,
      trendMaDays: 5,
      maxHoldingDays: 10,
      cooldownDays: 5,
      riskPerTradePercent: 1,
      allocationPct: 50,
      stopLossPct: 50,
      takeProfitPct: 100,
      maxDailyEntries: 1,
      cooldownMinutes: 0,
      maxHoldingMinutes: 380,
      intradayDriftLookbackDays: 0,
    },
    execution: {
      holdingPolicy: "ALLOW_OVERNIGHT",
      commissionBps: 0,
      taxBps: 0,
      slippageBps: 0,
      latencyMs: 1,
      orderExpiryMinutes: 3,
      maxParticipationPct: 10,
    },
  });
  const result = runIntradayBacktest({
    request: req,
    bars: allBars,
    tradingDates: days,
    dataRevision: "pinned",
    corporateActions: [{ effectiveTsMs: at("09:00", days[6]!), ratio: 2 }],
  });
  // 6일차 돌파 매수 후 7일차 2:1 분할 보정을 거쳐 8일차 15:15에 추적 손절 청산된다.
  const buys = result.fills.filter((f) => f.side === "BUY");
  const sells = result.fills.filter((f) => f.side === "SELL");
  const boughtQty = buys.reduce((sum, f) => sum + f.qty, 0);
  const soldQty = sells.reduce((sum, f) => sum + f.qty, 0);
  expect(buys[0]).toMatchObject({ reason: "BREAKOUT_SWING" });
  expect(sells[0]).toMatchObject({ reason: "TRAILING_STOP" });
  // 2:1 분할로 보유 수량이 2배가 되어 총 매도 수량이 총 매수 수량의 2배다.
  expect(soldQty).toBe(boughtQty * 2);
  expect(result.diagnostics?.corporateActionAdjustments).toBe(1);
  expect(result.position.quantity).toBe(0);
  // 6일차 진입(1060) → 7일차 분할 후 8일차 480 청산(분할 전 환산 960): 손실이지만 분할 가짜 -50% 폭락이 아니다.
  expect(result.metrics.pnl).toBeCloseTo((480 * 2 - 1060) * boughtQty, 4);
  expect(result.dailyEvaluation?.summary.exitFailedDays).toBe(0);
});
