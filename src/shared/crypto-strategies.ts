import {
  cryptoBacktestRequestSchema,
  CRYPTO_STRATEGY_TIMEFRAMES,
  type CryptoBacktestRequest,
  type CryptoSignalReason,
  type CryptoStrategyId,
  type CryptoTimeframe,
} from "./crypto.js";

export interface CryptoParameterField {
  key: string;
  label: string;
  min: number;
  max: number;
  step?: number;
  hint?: string;
}

export interface CryptoStrategyDefinition {
  id: CryptoStrategyId;
  version: string;
  name: string;
  regime: string;
  defaultTimeframe: CryptoTimeframe;
  timeframes: readonly CryptoTimeframe[];
  description: string;
  caution: string;
  entry: string;
  exit: string;
  defaults: Record<string, number>;
  fields: readonly CryptoParameterField[];
}

/** 24/7 업비트 현물 KRW 시장 특성을 반영한 코인 트레이딩 전략 목록. */
export const CRYPTO_STRATEGIES: readonly CryptoStrategyDefinition[] = [
  {
    id: "crypto-donchian-breakout",
    version: "1.2.0",
    name: "돈치안 채널 돌파",
    regime: "추세 돌파 · 변동성 확대",
    defaultTimeframe: "1h",
    timeframes: CRYPTO_STRATEGY_TIMEFRAMES["crypto-donchian-breakout"],
    description:
      "24시간 연속 시장에서 최근 N봉 고점을 거래대금 증가와 함께 상향 돌파할 때 진입하고, 하단 채널 이탈 또는 트레일링 스탑으로 추세를 추종합니다.",
    caution:
      "박스권 횡보 구간에서는 거짓 돌파로 소액 손절이 반복될 수 있으며, 5m·15m 등 짧은 봉 주기에서는 거래 비용 누적이 커집니다.",
    entry:
      "종가가 직전 N봉 최고가 대비 돌파 여유(bps) 이상 상향 돌파하고, 장기 EMA 위에서 평균 거래대금 배수 조건을 만족하면 다음 봉 시가에 진입합니다.",
    exit: "종가가 청산 채널 최저가 아래로 내려가거나 손절·트레일링 스탑·익절·최대 보유 시간에 도달하면 청산합니다.",
    defaults: {
      breakoutBars: 40,
      exitChannelBars: 10,
      breakoutBps: 10,
      volumeBars: 20,
      volumeMultiplier: 2,
      trendEmaBars: 200,
      allocationPct: 80,
      stopLossPct: 2,
      takeProfitPct: 6,
      trailingStopPct: 2,
      cooldownMinutes: 30,
      maxHoldingMinutes: 1440,
      dailyLossLimitPct: 4,
      btcRegimeEmaDays: 0,
    },
    fields: [
      { key: "breakoutBars", label: "돌파 채널 (봉)", min: 5, max: 120 },
      { key: "exitChannelBars", label: "청산 채널 (봉)", min: 3, max: 60 },
      { key: "breakoutBps", label: "돌파 여유 (bps)", min: 0, max: 200, step: 1 },
      { key: "volumeBars", label: "거래대금 평균 (봉)", min: 5, max: 120 },
      { key: "volumeMultiplier", label: "평균 대비 거래대금 (배)", min: 0.5, max: 10, step: 0.1 },
      { key: "trendEmaBars", label: "추세 필터 EMA (봉, 0=끔)", min: 0, max: 240 },
    ],
  },
  {
    id: "crypto-vol-target-trend",
    version: "1.1.0",
    name: "변동성 타깃 추세추종",
    regime: "저회전 추세 · ATR 비중 조절",
    defaultTimeframe: "4h",
    timeframes: CRYPTO_STRATEGY_TIMEFRAMES["crypto-vol-target-trend"],
    description:
      "단기·장기 EMA 정렬로 중기 추세를 길게 타되, 최근 ATR 일일 변동성에 반비례해 투입 비중을 자동 조절하여 급등락 구간 MDD와 기간 편차를 줄입니다.",
    caution:
      "방향성 없는 긴 횡보장에서는 신호 빈도가 줄어들거나 소폭 손절이 발생할 수 있습니다. 회당 매수 비중은 최대 비중 상한으로 동작합니다.",
    entry:
      "단기 EMA가 장기 EMA 위에서 상승 기울기를 유지하고 종가가 장기 EMA 위에 있을 때, 목표 일일 변동성 기준으로 계산된 비중으로 다음 봉 시가에 진입합니다.",
    exit: "단기 EMA가 장기 EMA 아래로 이탈하거나 손절·트레일링 스탑·익절·최대 보유 시간에 도달하면 청산합니다.",
    defaults: {
      fastEmaBars: 20,
      slowEmaBars: 100,
      atrBars: 28,
      targetDailyVolPct: 2,
      minAllocationPct: 20,
      allocationPct: 90,
      stopLossPct: 4,
      takeProfitPct: 0,
      trailingStopPct: 4,
      cooldownMinutes: 240,
      maxHoldingMinutes: 0,
      dailyLossLimitPct: 5,
      btcRegimeEmaDays: 0,
    },
    fields: [
      { key: "fastEmaBars", label: "단기 EMA (봉)", min: 3, max: 60 },
      { key: "slowEmaBars", label: "장기 EMA (봉)", min: 10, max: 200 },
      { key: "atrBars", label: "ATR 기간 (봉)", min: 5, max: 60 },
      { key: "targetDailyVolPct", label: "목표 일일 변동성 (%)", min: 0.5, max: 10, step: 0.1 },
      { key: "minAllocationPct", label: "최소 매수 비중 (%)", min: 5, max: 100, step: 5 },
    ],
  },
  {
    id: "crypto-squeeze-breakout",
    version: "1.1.0",
    name: "변동성 스퀴즈 돌파",
    regime: "변동성 압축 해소 · 상향 돌파",
    defaultTimeframe: "4h",
    timeframes: CRYPTO_STRATEGY_TIMEFRAMES["crypto-squeeze-breakout"],
    description:
      "볼린저 밴드가 켈트너 채널 안으로 수축해 변동성이 응축된 직후, 거래대금을 동반해 상단 밴드를 상향 돌파하는 첫 확장 움직임만 선별합니다.",
    caution:
      "변동성이 이미 확대된 구간에서는 진입을 건너뛰므로 급등 추격 기회가 줄어들 수 있으며, 1h 이하 짧은 주기에서는 거래 비용 잠식이 큽니다.",
    entry:
      "최근 확인 기간 내에 볼린저 밴드가 켈트너 채널 내부로 압축된 이력이 있고, 종가가 직전 상단 밴드를 거래대금 조건·추세 EMA와 함께 상향 돌파하면 진입합니다.",
    exit: "종가가 직전 중심선(이동평균) 아래로 내려가거나 손절·트레일링 스탑·익절·최대 보유 시간에 도달하면 청산합니다.",
    defaults: {
      bandBars: 30,
      bbStdDev: 2.5,
      kcAtrMult: 1.5,
      squeezeLookbackBars: 6,
      volumeBars: 20,
      volumeMultiplier: 1.8,
      trendEmaBars: 200,
      allocationPct: 80,
      stopLossPct: 3,
      takeProfitPct: 8,
      trailingStopPct: 3,
      cooldownMinutes: 240,
      maxHoldingMinutes: 5760,
      dailyLossLimitPct: 4,
      btcRegimeEmaDays: 0,
    },
    fields: [
      { key: "bandBars", label: "밴드·채널 기간 (봉)", min: 10, max: 60 },
      { key: "bbStdDev", label: "볼린저 표준편차 배수", min: 1, max: 3.5, step: 0.1 },
      { key: "kcAtrMult", label: "켈트너 ATR 배수", min: 0.5, max: 3.5, step: 0.1 },
      { key: "squeezeLookbackBars", label: "압축 이력 확인 (봉)", min: 1, max: 24 },
      { key: "volumeBars", label: "거래대금 평균 (봉)", min: 5, max: 120 },
      { key: "volumeMultiplier", label: "평균 대비 거래대금 (배)", min: 0.5, max: 10, step: 0.1 },
      { key: "trendEmaBars", label: "추세 필터 EMA (봉, 0=끔)", min: 0, max: 240 },
    ],
  },
  {
    id: "crypto-btc-rs-breakout",
    version: "1.1.0",
    name: "BTC 상대강도 돌파",
    regime: "알트 상대 모멘텀 · 주도주 선별",
    defaultTimeframe: "4h",
    timeframes: CRYPTO_STRATEGY_TIMEFRAMES["crypto-btc-rs-breakout"],
    description:
      "KRW-BTC가 추세를 유지하는 구간에서 대상 알트코인의 BTC 대비 상대강도(ALT/BTC)가 최근 고점을 돌파할 때만 진입해 주도 알트 순환 구간을 포착합니다.",
    caution:
      "KRW-BTC 자체에는 적용할 수 없는 알트코인 전용 전략이며, 4h 기준 유동성이 충분한 주요 알트(ETH·XRP·SOL 등)에서 슬리피지 2배 비용 민감도를 반드시 확인하세요.",
    entry:
      "동일 주기 KRW-BTC가 추세 EMA 위에 있고, ALT/BTC 상대비율이 직전 N봉 고점을 여유(bps) 이상 상향 돌파하며 거래대금 조건을 만족하면 진입합니다.",
    exit: "ALT/BTC 상대비율이 청산 채널 최저치 아래로 약화되거나 손절·트레일링 스탑·익절·최대 보유 시간에 도달하면 청산합니다.",
    defaults: {
      rsBreakoutBars: 36,
      rsExitBars: 12,
      rsBreakoutBps: 100,
      btcTrendEmaBars: 50,
      volumeBars: 20,
      volumeMultiplier: 1,
      allocationPct: 70,
      stopLossPct: 3,
      takeProfitPct: 10,
      trailingStopPct: 3,
      cooldownMinutes: 240,
      maxHoldingMinutes: 5760,
      dailyLossLimitPct: 4,
      btcRegimeEmaDays: 50,
    },
    fields: [
      { key: "rsBreakoutBars", label: "상대강도 돌파 채널 (봉)", min: 5, max: 120 },
      { key: "rsExitBars", label: "상대강도 청산 채널 (봉)", min: 3, max: 60 },
      { key: "rsBreakoutBps", label: "상대강도 돌파 여유 (bps)", min: 0, max: 200, step: 1 },
      { key: "btcTrendEmaBars", label: "BTC 추세 필터 EMA (봉, 0=끔)", min: 0, max: 240 },
      { key: "volumeBars", label: "거래대금 평균 (봉)", min: 5, max: 120 },
      { key: "volumeMultiplier", label: "평균 대비 거래대금 (배)", min: 0.5, max: 10, step: 0.1 },
    ],
  },
  {
    id: "crypto-oversold-rebound",
    version: "1.0.0",
    name: "과매도 반등 (4h+)",
    regime: "하락·횡보 과매도 반등 · 저회전 평균회귀",
    defaultTimeframe: "4h",
    timeframes: CRYPTO_STRATEGY_TIMEFRAMES["crypto-oversold-rebound"],
    description:
      "4시간봉·일봉에서 가격 Z-Score와 Wilder RSI가 동시 과매도 구간에 진입한 뒤 양봉·RSI 상승 반등이 확인될 때만 보수적 비중으로 단기 평균회귀를 노립니다.",
    caution:
      "강한 하락 추세에서는 반등 실패로 손절이 발생할 수 있으므로 회당 비중을 보수적으로 유지하고 4h·1d 저회전 주기에서만 운용하세요.",
    entry:
      "최근 확인 기간 내에 직전 N봉 하단 밴드(Z-Score) 이하와 RSI 과매도가 동시 발생한 뒤, 종가가 직전 중심선 아래에서 양봉·직전 종가 상회·RSI 상승을 확인하면 다음 봉 시가에 진입합니다.",
    exit: "종가가 직전 중심선(이동평균)에 도달하거나 RSI가 청산 기준 이상으로 회복하거나 손절·익절·최대 보유 시간에 도달하면 청산합니다.",
    defaults: {
      bandBars: 20,
      zScoreEntry: 2,
      rsiPeriod: 14,
      rsiOversold: 30,
      rsiExit: 55,
      reboundWindowBars: 3,
      trendEmaBars: 0,
      maxBelowEmaPct: 25,
      allocationPct: 50,
      stopLossPct: 4,
      takeProfitPct: 8,
      trailingStopPct: 0,
      cooldownMinutes: 480,
      maxHoldingMinutes: 2880,
      dailyLossLimitPct: 4,
      btcRegimeEmaDays: 0,
    },
    fields: [
      { key: "bandBars", label: "평균·표준편차 기간 (봉)", min: 5, max: 120 },
      { key: "zScoreEntry", label: "과매도 Z-Score 배수", min: 1, max: 4, step: 0.1 },
      { key: "rsiPeriod", label: "RSI 기간 (봉)", min: 2, max: 60 },
      { key: "rsiOversold", label: "과매도 RSI", min: 5, max: 45 },
      { key: "rsiExit", label: "청산 RSI", min: 40, max: 85 },
      { key: "reboundWindowBars", label: "반등 확인 대기 (봉)", min: 1, max: 10 },
      { key: "trendEmaBars", label: "급락 필터 EMA (봉, 0=끔)", min: 0, max: 240 },
      { key: "maxBelowEmaPct", label: "EMA 하회 허용 (%)", min: 0, max: 50, step: 1 },
    ],
  },
];

/** 공통 리스크·거래 제어 UI 필드 목록. */
export const CRYPTO_RISK_FIELDS: readonly CryptoParameterField[] = [
  { key: "allocationPct", label: "회당 매수 비중 (%)", min: 10, max: 100, step: 5 },
  { key: "stopLossPct", label: "손절 기준 (%)", min: 0.2, max: 30, step: 0.1 },
  { key: "takeProfitPct", label: "익절 기준 (%, 0=끔)", min: 0, max: 100, step: 0.5 },
  { key: "trailingStopPct", label: "트레일링 스탑 (%, 0=끔)", min: 0, max: 30, step: 0.1 },
  { key: "cooldownMinutes", label: "재진입 대기 (분)", min: 0, max: 1440, step: 5 },
  { key: "maxHoldingMinutes", label: "최대 보유 (분, 0=무제한)", min: 0, max: 10_080, step: 30 },
  { key: "dailyLossLimitPct", label: "일일 손실 한도 (%, 0=끔)", min: 0, max: 50, step: 0.5 },
  { key: "btcRegimeEmaDays", label: "BTC 일봉 레짐 EMA (일, 0=끔)", min: 0, max: 200, step: 10 },
];

export const CRYPTO_MAJOR_MARKETS = ["KRW-BTC", "KRW-ETH", "KRW-SOL", "KRW-XRP"] as const;

export function getCryptoStrategy(id: CryptoStrategyId): CryptoStrategyDefinition {
  const strategy = CRYPTO_STRATEGIES.find((item) => item.id === id);
  if (!strategy) throw new Error(`지원하지 않는 코인 전략입니다: ${id}`);
  return strategy;
}

export function resolveCryptoBacktestRequest(raw: unknown): CryptoBacktestRequest {
  return cryptoBacktestRequestSchema.parse(raw);
}

const REASON_LABELS: Readonly<Record<CryptoSignalReason, string>> = {
  DONCHIAN_BREAKOUT: "돈치안 상향 돌파",
  DONCHIAN_EXIT: "돈치안 하단 이탈",
  TREND_EMA_ENTRY: "추세 EMA 상승 전환",
  TREND_EMA_EXIT: "추세 EMA 하락 이탈",
  SQUEEZE_BREAKOUT: "변동성 스퀴즈 돌파",
  SQUEEZE_EXIT: "스퀴즈 중심선 이탈",
  BTC_RS_BREAKOUT: "BTC 상대강도 돌파",
  BTC_RS_EXIT: "BTC 상대강도 이탈",
  OVERSOLD_REBOUND_ENTRY: "과매도 반등 진입",
  OVERSOLD_REBOUND_EXIT: "평균회귀 반등 청산",
  STOP_LOSS: "손절",
  TRAILING_STOP: "트레일링 스탑",
  TAKE_PROFIT: "익절",
  MAX_HOLD: "최대 보유 시간 초과",
};

export function cryptoReasonLabel(reason: CryptoSignalReason): string {
  return REASON_LABELS[reason] ?? reason;
}
