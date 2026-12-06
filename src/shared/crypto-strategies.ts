import {
  cryptoBacktestRequestSchema,
  type CryptoBacktestRequest,
  type CryptoSignalReason,
  type CryptoStrategyId,
  type CryptoTimeframe,
} from "./crypto-short-term.js";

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

/** 24/7 업비트 현물 KRW 시장 특성을 반영한 단기 트레이딩 전략 3종. */
export const CRYPTO_STRATEGIES: readonly CryptoStrategyDefinition[] = [
  {
    id: "crypto-donchian-breakout",
    version: "1.0.0",
    name: "돈치안 채널 돌파",
    regime: "추세 돌파 · 변동성 확대",
    defaultTimeframe: "15m",
    timeframes: ["5m", "15m", "1h"],
    description:
      "24시간 연속 시장에서 최근 N봉 고점을 거래대금 증가와 함께 상향 돌파할 때 진입하고, 하단 채널 이탈 또는 트레일링 스탑으로 추세를 추종합니다.",
    caution: "박스권 횡보 구간에서는 거짓 돌파로 소액 손절이 반복될 수 있습니다.",
    entry:
      "종가가 직전 N봉 최고가 대비 돌파 여유(bps) 이상 상향 돌파하고, 장기 EMA 위에서 평균 거래대금 배수 조건을 만족하면 다음 봉 시가에 진입합니다.",
    exit: "종가가 청산 채널 최저가 아래로 내려가거나 손절·트레일링 스탑·익절·최대 보유 시간에 도달하면 청산합니다.",
    defaults: {
      breakoutBars: 20,
      exitChannelBars: 10,
      breakoutBps: 10,
      volumeBars: 20,
      volumeMultiplier: 1.3,
      trendEmaBars: 50,
      allocationPct: 80,
      stopLossPct: 2,
      takeProfitPct: 6,
      trailingStopPct: 2,
      cooldownMinutes: 30,
      maxHoldingMinutes: 1440,
      dailyLossLimitPct: 4,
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
    id: "crypto-rolling-vwap",
    version: "1.0.0",
    name: "롤링 VWAP 추세 회복",
    regime: "상승 추세 눌림목 회복",
    defaultTimeframe: "15m",
    timeframes: ["5m", "15m", "1h"],
    description:
      "당일 초기화 대신 최근 N봉(기본 24시간) 롤링 거래대금 가중 평균가격을 회복하는 움직임을 상승 EMA와 거래대금으로 확인합니다.",
    caution: "VWAP 부근에서 방향성 없이 횡보할 경우 잦은 매매 비용이 누적될 수 있습니다.",
    entry:
      "직전 봉이 롤링 VWAP 이하이고 현재 봉이 롤링 VWAP 및 상승 중인 EMA 위로 회복하며 거래대금 조건을 만족하면 진입합니다.",
    exit: "종가가 롤링 VWAP 아래로 하락하거나 손절·트레일링 스탑·익절·최대 보유 시간에 도달하면 청산합니다.",
    defaults: {
      vwapBars: 96,
      trendEmaBars: 20,
      volumeBars: 12,
      volumeMultiplier: 1.2,
      allocationPct: 80,
      stopLossPct: 1.8,
      takeProfitPct: 4.5,
      trailingStopPct: 1.8,
      cooldownMinutes: 30,
      maxHoldingMinutes: 1440,
      dailyLossLimitPct: 4,
    },
    fields: [
      { key: "vwapBars", label: "롤링 VWAP 기간 (봉)", min: 12, max: 288 },
      { key: "trendEmaBars", label: "추세 EMA (봉)", min: 5, max: 200 },
      { key: "volumeBars", label: "거래대금 평균 (봉)", min: 3, max: 120 },
      { key: "volumeMultiplier", label: "평균 대비 거래대금 (배)", min: 0.5, max: 10, step: 0.1 },
    ],
  },
  {
    id: "crypto-bollinger-rsi",
    version: "1.0.0",
    name: "볼린저·RSI 단기 반등",
    regime: "변동성 과매도 되돌림",
    defaultTimeframe: "15m",
    timeframes: ["5m", "15m", "1h"],
    description:
      "볼린저 하단 이탈과 RSI 과매도 이후 밴드 내부로 복귀하는 단기 반등을 포착합니다. 급락장 칼날 잡기를 막기 위해 장기 EMA 이격 필터를 함께 적용합니다.",
    caution: "강한 하락 추세에서는 손절이 연속 발생할 수 있으므로 손절 기준과 장기 EMA 이격 한도를 보수적으로 설정하세요.",
    entry:
      "최근 회복 대기 봉 이내에 하단 밴드 이하·RSI 과매도를 확인한 뒤 밴드 안쪽(중심선 아래)으로 복귀하고 RSI가 반등하며 장기 EMA 이격 필터를 통과하면 진입합니다.",
    exit: "종가가 볼린저 중심선에 도달하거나 손절·트레일링 스탑·익절·최대 보유 시간에 도달하면 청산합니다.",
    defaults: {
      bandPeriod: 20,
      bandStdDev: 2,
      rsiPeriod: 14,
      oversold: 30,
      recoveryBars: 3,
      trendEmaBars: 100,
      maxBelowEmaPct: 5,
      allocationPct: 60,
      stopLossPct: 1.5,
      takeProfitPct: 3,
      trailingStopPct: 1.5,
      cooldownMinutes: 45,
      maxHoldingMinutes: 720,
      dailyLossLimitPct: 3,
    },
    fields: [
      { key: "bandPeriod", label: "볼린저 기간 (봉)", min: 5, max: 120 },
      { key: "bandStdDev", label: "표준편차 배수", min: 1, max: 3.5, step: 0.1 },
      { key: "rsiPeriod", label: "RSI 기간 (봉)", min: 2, max: 60 },
      { key: "oversold", label: "과매도 RSI", min: 5, max: 45 },
      { key: "recoveryBars", label: "회복 대기 (봉)", min: 1, max: 10 },
      { key: "trendEmaBars", label: "급락 필터 EMA (봉, 0=끔)", min: 0, max: 240 },
      { key: "maxBelowEmaPct", label: "EMA 하회 허용 (%)", min: 0, max: 30, step: 0.5 },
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
];

export const CRYPTO_MAJOR_MARKETS = ["KRW-BTC", "KRW-ETH", "KRW-SOL", "KRW-XRP"] as const;

export function getCryptoStrategy(id: CryptoStrategyId): CryptoStrategyDefinition {
  const strategy = CRYPTO_STRATEGIES.find((item) => item.id === id);
  if (!strategy) throw new Error(`지원하지 않는 코인 단기 전략입니다: ${id}`);
  return strategy;
}

export function resolveCryptoBacktestRequest(raw: unknown): CryptoBacktestRequest {
  return cryptoBacktestRequestSchema.parse(raw);
}

const REASON_LABELS: Readonly<Record<CryptoSignalReason, string>> = {
  DONCHIAN_BREAKOUT: "돈치안 상향 돌파",
  DONCHIAN_EXIT: "돈치안 하단 이탈",
  VWAP_RECLAIM: "롤링 VWAP 회복",
  VWAP_EXIT: "롤링 VWAP 이탈",
  BOLLINGER_RSI_ENTRY: "볼린저·RSI 과매도 반등",
  BOLLINGER_EXIT: "볼린저 중심선 도달",
  STOP_LOSS: "손절",
  TRAILING_STOP: "트레일링 스탑",
  TAKE_PROFIT: "익절",
  MAX_HOLD: "최대 보유 시간 초과",
};

export function cryptoReasonLabel(reason: CryptoSignalReason): string {
  return REASON_LABELS[reason] ?? reason;
}
