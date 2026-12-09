import {
  cryptoBacktestRequestSchema,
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
    timeframes: ["5m", "15m", "1h"],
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
  STOP_LOSS: "손절",
  TRAILING_STOP: "트레일링 스탑",
  TAKE_PROFIT: "익절",
  MAX_HOLD: "최대 보유 시간 초과",
};

export function cryptoReasonLabel(reason: CryptoSignalReason): string {
  return REASON_LABELS[reason] ?? reason;
}
