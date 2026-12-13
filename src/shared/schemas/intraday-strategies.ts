import {
  intradayRequestSchema,
  isLegacyIntradayStrategyId,
  type IntradayRequest,
  type IntradayTimeframe,
} from "./intraday.js";

export type IntradayStrategyId = IntradayRequest["strategyId"];
export interface IntradayParameterField {
  key: string;
  label: string;
  min: number;
  max: number;
  step?: number;
}
export interface IntradayStrategyDefinition {
  id: IntradayStrategyId;
  version: string;
  defaultTimeframe: IntradayTimeframe;
  timeframes: readonly IntradayTimeframe[];
  /** 전략에 고정된 보유 정책(DAY_ONLY 또는 ALLOW_OVERNIGHT). 요청에서 임의 변경할 수 없다. */
  holdingPolicy: IntradayRequest["execution"]["holdingPolicy"];
  /** 폐기된 레거시 전략 여부(과거 저장 이력 표시 전용). */
  deprecated?: true;
  name: string;
  regime: string;
  description: string;
  caution: string;
  entry: string;
  exit: string;
  defaults: IntradayRequest["parameters"];
  fields: readonly IntradayParameterField[];
}

/** 신규 실행 가능한 주식 분봉 6전략 정의(A1~A3 당일 청산 고정, B1~B3 단기 스윙 고정, 5분봉 고정). */
export const INTRADAY_STRATEGIES: readonly IntradayStrategyDefinition[] = [
  {
    id: "intraday-vwap-pullback-reclaim",
    version: "1.0.0",
    defaultTimeframe: "5m",
    timeframes: ["5m"],
    holdingPolicy: "DAY_ONLY",
    name: "VWAP 눌림 회복 (A1)",
    regime: "당일 강세 첫 눌림",
    description:
      "개장 후 강세를 확인한 종목이 당일 VWAP 부근으로 얕게 눌렸다가 회복할 때 진입해 당일 청산합니다.",
    caution:
      "강세 종료의 시작에서 눌림이 나오면 손절로 이어질 수 있습니다. VWAP은 1분봉 대표가격((고+저+종)/3) 근사치입니다.",
    entry:
      "진입 시작 시각 이후 당일 고점이 시가 대비 +minExcursionPct 이상 도달(ARMED)한 뒤, 봉 저가가 VWAP+허용폭 이내로 터치(종가 > 시가)하고 이후 5분봉 종가가 VWAP 위·눌림 봉 고가를 돌파하며 고점 대비 낙폭이 maxDipFromHighPct 미만일 때 진입합니다.",
    exit:
      "5분봉 종가 기준 익절(+takeProfitPct), 손절(-stopLossPct 또는 눌림 저점 이탈), 최대 보유 시간 도달, 또는 15:15 종가 판정(15:16 시가 체결)으로 당일 청산합니다.",
    defaults: {
      entryStartMinutes: 15,
      entryDeadlineMinutes: 150,
      minExcursionPct: 1.5,
      pullbackToleranceBps: 30,
      maxDipFromHighPct: 3,
      takeProfitPct: 2.5,
      stopLossPct: 1,
      maxHoldingMinutes: 120,
      cooldownMinutes: 30,
      allocationPct: 50,
    },
    fields: [
      { key: "entryStartMinutes", label: "진입 시작 (분)", min: 0, max: 60 },
      { key: "entryDeadlineMinutes", label: "진입 마감 (분)", min: 60, max: 240 },
      { key: "minExcursionPct", label: "강세 확인 고점 (%)", min: 1, max: 5, step: 0.1 },
      { key: "pullbackToleranceBps", label: "VWAP 터치 여유 (bps)", min: 0, max: 100 },
      { key: "maxDipFromHighPct", label: "최대 눌림 폭 (%)", min: 1, max: 3, step: 0.1 },
      { key: "takeProfitPct", label: "익절 (%)", min: 1, max: 5, step: 0.1 },
      { key: "stopLossPct", label: "손절 (%)", min: 0.5, max: 2, step: 0.1 },
      { key: "maxHoldingMinutes", label: "최대 보유 (분)", min: 30, max: 240 },
      { key: "cooldownMinutes", label: "청산 후 재진입 대기 (분)", min: 0, max: 180 },
    ],
  },
  {
    id: "intraday-opening-range-breakout",
    version: "1.0.0",
    defaultTimeframe: "5m",
    timeframes: ["5m"],
    holdingPolicy: "DAY_ONLY",
    name: "오프닝 레인지 돌파 (A2)",
    regime: "당일 시초 첫 확장",
    description:
      "시초 레인지 폭이 적정 범위에 있는 종목이 거래량을 동반해 레인지 상단을 첫 돌파할 때 진입해 당일 청산합니다.",
    caution:
      "첫 돌파 봉에서 거래량 조건이 미달이면 당일 재시도하지 않습니다. 거짓 돌파와 장 초반 슬리피지에 유의하세요.",
    entry:
      "시초 레인지 폭이 minRangePct~maxRangePct 범위일 때, 레인지 상단+여유폭을 처음 종가 돌파한 5분봉의 분당 거래량이 시초 구간 분당 평균 거래량의 breakoutVolumeMultiple배 이상이면 진입합니다.",
    exit:
      "5분봉 종가 기준 min(takeProfitPct, 레인지폭×배수) 익절, 손절(-stopLossPct 또는 레인지 중간값 이탈), 최대 보유 시간, 또는 15:15 판정(15:16 시가 체결)으로 청산합니다.",
    defaults: {
      openingMinutes: 15,
      breakoutBufferBps: 10,
      minRangePct: 1,
      maxRangePct: 3,
      breakoutVolumeMultiple: 1.2,
      entryDeadlineMinutes: 90,
      takeProfitRangeMultiple: 1.5,
      takeProfitPct: 3,
      stopLossPct: 1.2,
      maxHoldingMinutes: 90,
      allocationPct: 50,
    },
    fields: [
      { key: "openingMinutes", label: "시초 범위 (분)", min: 5, max: 30, step: 5 },
      { key: "breakoutBufferBps", label: "돌파 여유 (bps)", min: 0, max: 50 },
      { key: "minRangePct", label: "최소 레인지 폭 (%)", min: 0.5, max: 2, step: 0.1 },
      { key: "maxRangePct", label: "최대 레인지 폭 (%)", min: 2, max: 5, step: 0.1 },
      { key: "breakoutVolumeMultiple", label: "시초 평균 대비 거래량 (배)", min: 1, max: 3, step: 0.1 },
      { key: "entryDeadlineMinutes", label: "진입 마감 (분)", min: 30, max: 180 },
      { key: "takeProfitRangeMultiple", label: "익절 레인지 배수 (배)", min: 0.5, max: 3, step: 0.1 },
      { key: "takeProfitPct", label: "익절 상한 (%)", min: 1, max: 6, step: 0.1 },
      { key: "stopLossPct", label: "손절 (%)", min: 0.5, max: 2.5, step: 0.1 },
      { key: "maxHoldingMinutes", label: "최대 보유 (분)", min: 30, max: 240 },
    ],
  },
  {
    id: "intraday-dip-reclaim",
    version: "1.0.0",
    defaultTimeframe: "5m",
    timeframes: ["5m"],
    holdingPolicy: "DAY_ONLY",
    name: "장중 급락 반등 (A3)",
    regime: "당일 급락 후 VWAP 회복",
    description:
      "강하게 상승한 종목이 고점 대비 크게 눌린 뒤 시가 위에서 당일 VWAP을 회복할 때 반등을 노려 당일 청산합니다.",
    caution:
      "A1과 달리 고점 대비 3% 이상 깊은 눌림만 대상으로 하며, 추세 붕괴 시 손절 위험이 있습니다.",
    entry:
      "당일 고점이 시가 대비 +minExcursionPct 이상 오른 뒤 고점 대비 dipFromHighPct 이상 급락이 발생했고, 이후 5분봉 종가가 당일 VWAP을 상향 돌파하며 시가 이상일 때 진입합니다.",
    exit:
      "5분봉 종가 기준 익절(+takeProfitPct), 손절(-stopLossPct 또는 급락 저점 이탈), 최대 보유 시간, 또는 15:15 판정(15:16 시가 체결)으로 청산합니다.",
    defaults: {
      minExcursionPct: 4,
      dipFromHighPct: 3,
      entryDeadlineMinutes: 270,
      takeProfitPct: 2.5,
      stopLossPct: 1,
      maxHoldingMinutes: 90,
      cooldownMinutes: 30,
      allocationPct: 50,
    },
    fields: [
      { key: "minExcursionPct", label: "강세 선행 고점 (%)", min: 2, max: 8, step: 0.1 },
      { key: "dipFromHighPct", label: "고점 대비 급락 폭 (%)", min: 3, max: 6, step: 0.1 },
      { key: "entryDeadlineMinutes", label: "진입 마감 (분)", min: 120, max: 330 },
      { key: "takeProfitPct", label: "익절 (%)", min: 1, max: 5, step: 0.1 },
      { key: "stopLossPct", label: "손절 (%)", min: 0.5, max: 2, step: 0.1 },
      { key: "maxHoldingMinutes", label: "최대 보유 (분)", min: 30, max: 240 },
      { key: "cooldownMinutes", label: "청산 후 재진입 대기 (분)", min: 0, max: 180 },
    ],
  },
  {
    id: "intraday-strong-close-continuation",
    version: "1.0.0",
    defaultTimeframe: "5m",
    timeframes: ["5m"],
    holdingPolicy: "ALLOW_OVERNIGHT",
    name: "강세 마감 익일 지속 (B1)",
    regime: "오버나잇 1박 모멘텀",
    description:
      "거래량 급증과 함께 고가 부근에서 강세 마감하는 종목에 장 막판 진입해 익일 시초 갭·오전 강세를 취합니다.",
    caution:
      "오버나잇 갭하락 리스크가 있으며, 직전 N거래일 동일 시각 누적 거래량 프로파일이 필요합니다.",
    entry:
      "entryStartMinutes 직후 확정된 단일 5분봉에서 전일 종가 대비 등락률 >= dayReturnMinPct, 당일 양봉, 종가 위치 >= closePositionMin, 동일 시각 누적 거래량이 최근 평균의 volumeSurgeMultiple배 이상이면 진입합니다.",
    exit:
      "익일 09:01 첫 1분봉에서 -gapStopPct 이하 시 즉시 갭 손절(09:02 시가 체결), 이후 09:00+exitDeadlineMinutes 구간 5분봉 익절·갭 손절, 미도달 시 exitDeadlineMinutes 확정 봉에서 전량 청산합니다.",
    defaults: {
      dayReturnMinPct: 3,
      closePositionMin: 0.8,
      volumeLookbackDays: 10,
      volumeSurgeMultiple: 1.5,
      entryStartMinutes: 360,
      exitDeadlineMinutes: 30,
      takeProfitPct: 2,
      gapStopPct: 1.5,
      allocationPct: 50,
    },
    fields: [
      { key: "dayReturnMinPct", label: "전일 대비 최소 상승률 (%)", min: 1, max: 8, step: 0.1 },
      { key: "closePositionMin", label: "최소 종가 위치 (0~1)", min: 0.5, max: 1, step: 0.05 },
      { key: "volumeLookbackDays", label: "거래량 비교 기간 (일)", min: 5, max: 20 },
      { key: "volumeSurgeMultiple", label: "동일 시각 거래량 배수 (배)", min: 1, max: 4, step: 0.1 },
      { key: "entryStartMinutes", label: "진입 판정 시작 (분)", min: 300, max: 365, step: 5 },
      { key: "exitDeadlineMinutes", label: "익일 청산 마감 (분)", min: 10, max: 60, step: 5 },
      { key: "takeProfitPct", label: "익절 (%)", min: 0.5, max: 4, step: 0.1 },
      { key: "gapStopPct", label: "익일 갭 손절 (%)", min: 0.5, max: 3, step: 0.1 },
    ],
  },
  {
    id: "intraday-trend-pullback-swing",
    version: "1.0.0",
    defaultTimeframe: "5m",
    timeframes: ["5m"],
    holdingPolicy: "ALLOW_OVERNIGHT",
    name: "추세 눌림 스윙 (B2)",
    regime: "오버나잇 2~5일 눌림 반등",
    description:
      "직전 5거래일 고점 대비 적정 폭 눌린 종목이 장중 VWAP 위에서 당일 고점을 갱신할 때 진입해 2~5일 스윙 보유합니다.",
    caution:
      "익절은 5분봉 장중, 손절·추적 손절은 일말(15:15) 종가 판정이므로 갭하락 관통 손실 꼬리를 확인해야 합니다.",
    entry:
      "당일 제외 직전 5거래일 최고가 대비 하락률이 pullbackMinPct~pullbackMaxPct 범위이고, 진입 시간대에서 5분봉 종가가 당일 VWAP 위이며 당일 고점을 갱신할 때 진입합니다.",
    exit:
      "장중 5분봉 익절(+takeProfitPct), 또는 거래일말 15:15 종가 판정(15:16 시가 체결)으로 손절(-stopLossPct)·최고 종가 대비 추적 손절(-trailingStopPct)·최대 보유일(진입일 포함) 만기 청산합니다.",
    defaults: {
      pullbackMinPct: 5,
      pullbackMaxPct: 12,
      entryStartMinutes: 30,
      entryDeadlineMinutes: 300,
      takeProfitPct: 6,
      stopLossPct: 3,
      trailingStopPct: 4,
      maxHoldingDays: 5,
      allocationPct: 50,
    },
    fields: [
      { key: "pullbackMinPct", label: "최소 눌림 폭 (%)", min: 2, max: 10, step: 0.5 },
      { key: "pullbackMaxPct", label: "최대 눌림 폭 (%)", min: 6, max: 20, step: 0.5 },
      { key: "entryStartMinutes", label: "진입 시작 (분)", min: 0, max: 120 },
      { key: "entryDeadlineMinutes", label: "진입 마감 (분)", min: 120, max: 360 },
      { key: "takeProfitPct", label: "익절 (%)", min: 3, max: 12, step: 0.5 },
      { key: "stopLossPct", label: "일말 손절 (%)", min: 1.5, max: 5, step: 0.1 },
      { key: "trailingStopPct", label: "일말 추적 손절 (%)", min: 2, max: 8, step: 0.1 },
      { key: "maxHoldingDays", label: "최대 보유 (일)", min: 2, max: 7 },
    ],
  },
  {
    id: "intraday-volatility-expansion-swing",
    version: "1.0.0",
    defaultTimeframe: "5m",
    timeframes: ["5m"],
    holdingPolicy: "ALLOW_OVERNIGHT",
    name: "변동성 확장 추종 스윙 (B3)",
    regime: "오버나잇 2~4일 변동성 확장",
    description:
      "변동성이 압축된 종목이 장중 상방으로 레인지를 강하게 확장할 때 진입해 2~4일 추적 손절로 추종합니다.",
    caution:
      "직전 20거래일 일별 프로파일이 필요하며, 확장 첫날이 고점이 되는 횡보장에서는 손절이 잦아질 수 있습니다.",
    entry:
      "직전 5일 평균 레인지/20일 평균 레인지 <= compressionRatio 상태에서, 당일 누적 레인지가 직전 5일 동일 시각 평균의 rangeExpansionMultiple배 이상이고 종가가 시가·VWAP 위이며 당일 고점을 갱신할 때 진입합니다.",
    exit:
      "거래일말 15:15 종가 판정(15:16 시가 체결)으로 초기 손절(-stopLossPct), 최고 종가 대비 추적 손절(-trailingStopPct), 또는 최대 보유일(진입일 포함) 만기 청산합니다.",
    defaults: {
      compressionRatio: 0.75,
      rangeExpansionMultiple: 1.4,
      entryStartMinutes: 60,
      entryDeadlineMinutes: 300,
      stopLossPct: 3,
      trailingStopPct: 5,
      maxHoldingDays: 4,
      allocationPct: 50,
    },
    fields: [
      { key: "compressionRatio", label: "5일/20일 압축 상한 (배)", min: 0.4, max: 1, step: 0.05 },
      { key: "rangeExpansionMultiple", label: "동일 시각 레인지 확장 (배)", min: 1.1, max: 2.5, step: 0.1 },
      { key: "entryStartMinutes", label: "진입 시작 (분)", min: 0, max: 120 },
      { key: "entryDeadlineMinutes", label: "진입 마감 (분)", min: 180, max: 360 },
      { key: "stopLossPct", label: "일말 초기 손절 (%)", min: 1.5, max: 5, step: 0.1 },
      { key: "trailingStopPct", label: "일말 추적 손절 (%)", min: 2, max: 8, step: 0.1 },
      { key: "maxHoldingDays", label: "최대 보유 (일)", min: 2, max: 7 },
    ],
  },
];

/** 과거 저장 이력 표시·비교 안전성을 위한 폐기 5전략 메타데이터 폴백. */
const LEGACY_INTRADAY_STRATEGIES: readonly IntradayStrategyDefinition[] = [
  {
    id: "intraday-orb",
    version: "3.0.0",
    defaultTimeframe: "5m",
    timeframes: ["1m", "5m", "15m"],
    holdingPolicy: "DAY_ONLY",
    deprecated: true,
    name: "시초가 범위 돌파 (폐기)",
    regime: "폐기된 전략",
    description: "v4.0.0 개편으로 폐기된 기존 시초가 범위 돌파 전략입니다.",
    caution: "신규 실행이 차단되었습니다.",
    entry: "",
    exit: "",
    defaults: {
      maxDailyEntries: 1,
      cooldownMinutes: 30,
      maxHoldingMinutes: 120,
      intradayDriftLookbackDays: 0,
      openingMinutes: 15,
      entryWindowMinutes: 150,
      breakoutBps: 5,
      volumeMultiplier: 1,
      allocationPct: 50,
      stopLossPct: 1.5,
      takeProfitPct: 3,
    },
    fields: [
      { key: "openingMinutes", label: "시초 범위 (분)", min: 5, max: 60 },
      { key: "entryWindowMinutes", label: "개장 후 진입 제한 (분)", min: 15, max: 180 },
      { key: "breakoutBps", label: "돌파 여유 (bps)", min: 0, max: 100, step: 1 },
      { key: "volumeMultiplier", label: "시초 평균 대비 거래량 (배)", min: 1, max: 5, step: 0.1 },
    ],
  },
  {
    id: "intraday-vwap-reclaim",
    version: "3.0.0",
    defaultTimeframe: "15m",
    timeframes: ["15m"],
    holdingPolicy: "DAY_ONLY",
    deprecated: true,
    name: "VWAP 회복 (폐기)",
    regime: "폐기된 전략",
    description: "v4.0.0 개편으로 폐기된 기존 VWAP 회복 전략입니다.",
    caution: "신규 실행이 차단되었습니다.",
    entry: "",
    exit: "",
    defaults: {
      maxDailyEntries: 2,
      cooldownMinutes: 30,
      maxHoldingMinutes: 120,
      intradayDriftLookbackDays: 0,
      trendPeriod: 8,
      volumePeriod: 4,
      volumeMultiplier: 1.3,
      allocationPct: 50,
      stopLossPct: 1.5,
      takeProfitPct: 3,
    },
    fields: [
      { key: "trendPeriod", label: "추세 EMA (봉)", min: 3, max: 120 },
      { key: "volumePeriod", label: "평균 거래량 (봉)", min: 2, max: 60 },
      { key: "volumeMultiplier", label: "평균 대비 거래량 (배)", min: 1, max: 5, step: 0.1 },
    ],
  },
  {
    id: "intraday-bollinger-rsi",
    version: "3.0.0",
    defaultTimeframe: "5m",
    timeframes: ["1m", "5m", "15m"],
    holdingPolicy: "DAY_ONLY",
    deprecated: true,
    name: "볼린저·RSI 되돌림 (폐기)",
    regime: "폐기된 전략",
    description: "v4.0.0 개편으로 폐기된 기존 볼린저·RSI 되돌림 전략입니다.",
    caution: "신규 실행이 차단되었습니다.",
    entry: "",
    exit: "",
    defaults: {
      maxDailyEntries: 2,
      cooldownMinutes: 30,
      maxHoldingMinutes: 60,
      intradayDriftLookbackDays: 0,
      bandPeriod: 14,
      bandStdDev: 1.8,
      rsiPeriod: 7,
      oversold: 35,
      recoveryBars: 3,
      allocationPct: 40,
      stopLossPct: 1,
      takeProfitPct: 2,
    },
    fields: [
      { key: "bandPeriod", label: "볼린저 기간 (봉)", min: 3, max: 120 },
      { key: "bandStdDev", label: "표준편차 배수", min: 1, max: 3, step: 0.1 },
      { key: "rsiPeriod", label: "RSI 기간 (봉)", min: 2, max: 60 },
      { key: "oversold", label: "과매도 RSI", min: 5, max: 45 },
      { key: "recoveryBars", label: "회복 대기 (봉)", min: 1, max: 6 },
    ],
  },
  {
    id: "intraday-ema",
    version: "3.0.0",
    defaultTimeframe: "15m",
    timeframes: ["15m"],
    holdingPolicy: "DAY_ONLY",
    deprecated: true,
    name: "EMA 교차 (폐기)",
    regime: "폐기된 전략",
    description: "v4.0.0 개편으로 폐기된 기존 EMA 교차 전략입니다.",
    caution: "신규 실행이 차단되었습니다.",
    entry: "",
    exit: "",
    defaults: {
      maxDailyEntries: 2,
      cooldownMinutes: 30,
      maxHoldingMinutes: 120,
      intradayDriftLookbackDays: 0,
      fast: 4,
      slow: 10,
      volumePeriod: 4,
      volumeMultiplier: 1.3,
      allocationPct: 50,
      stopLossPct: 1.5,
      takeProfitPct: 3,
    },
    fields: [
      { key: "fast", label: "단기 EMA", min: 2, max: 119 },
      { key: "slow", label: "장기 EMA", min: 3, max: 120 },
      { key: "volumePeriod", label: "평균 거래량 (봉)", min: 2, max: 60 },
      { key: "volumeMultiplier", label: "평균 대비 거래량 (배)", min: 1, max: 5, step: 0.1 },
    ],
  },
  {
    id: "intraday-breakout-swing",
    version: "1.0.0",
    defaultTimeframe: "15m",
    timeframes: ["15m"],
    holdingPolicy: "ALLOW_OVERNIGHT",
    deprecated: true,
    name: "전고점 돌파 스윙 (폐기)",
    regime: "폐기된 전략",
    description: "v4.0.0 개편으로 폐기된 기존 전고점 돌파 스윙 전략입니다.",
    caution: "신규 실행이 차단되었습니다.",
    entry: "",
    exit: "",
    defaults: {
      maxDailyEntries: 1,
      cooldownMinutes: 0,
      maxHoldingMinutes: 380,
      intradayDriftLookbackDays: 0,
      breakoutDays: 20,
      atrDays: 14,
      stopAtrMultiplier: 2,
      trailAtrMultiplier: 2.5,
      trendMaDays: 20,
      maxHoldingDays: 10,
      cooldownDays: 5,
      riskPerTradePercent: 1,
      allocationPct: 20,
      stopLossPct: 50,
      takeProfitPct: 100,
    },
    fields: [
      { key: "breakoutDays", label: "돌파 기준 기간 (일)", min: 5, max: 60 },
      { key: "atrDays", label: "ATR 기간 (일)", min: 5, max: 60 },
      { key: "stopAtrMultiplier", label: "초기 손절 ATR (배)", min: 0.5, max: 10, step: 0.1 },
      { key: "trailAtrMultiplier", label: "추적 손절 ATR (배)", min: 0, max: 10, step: 0.1 },
      { key: "trendMaDays", label: "추세 이동평균 (일)", min: 0, max: 120 },
      { key: "maxHoldingDays", label: "최대 보유 (일)", min: 0, max: 60 },
      { key: "cooldownDays", label: "청산 후 재진입 대기 (일)", min: 0, max: 30 },
      { key: "riskPerTradePercent", label: "거래당 리스크 (%)", min: 0.1, max: 10, step: 0.1 },
    ],
  },
];

export function getIntradayStrategy(
  id: IntradayStrategyId,
): IntradayStrategyDefinition {
  const strategy =
    INTRADAY_STRATEGIES.find((candidate) => candidate.id === id) ??
    LEGACY_INTRADAY_STRATEGIES.find((candidate) => candidate.id === id);
  if (!strategy) throw new Error(`지원하지 않는 분봉 전략입니다: ${id}`);
  return strategy;
}

/** 신규 6전략은 각 전략의 fields에 제어 필드를 명시하므로 공용 제어 필드는 비워 둔다. */
export const INTRADAY_TRADE_CONTROL_FIELDS: readonly IntradayParameterField[] = [];

export function resolveIntradayRequest(request: IntradayRequest): IntradayRequest {
  return intradayRequestSchema.parse({
    ...request,
    parameters: { ...getIntradayStrategy(request.strategyId).defaults, ...request.parameters },
  });
}

/** 새 실행에만 최신 전략·5분봉 고정·고정 보유 정책 제약을 적용하고 기존 저장 결과는 원형대로 읽는다. */
export const intradayRunRequestSchema = intradayRequestSchema
  .transform(resolveIntradayRequest)
  .superRefine((request, ctx) => {
    if (isLegacyIntradayStrategyId(request.strategyId)) {
      ctx.addIssue({
        code: "custom",
        path: ["strategyId"],
        message: "폐기된 분봉 전략입니다. 신규 분봉 전략(A1~A3, B1~B3)을 선택해 주세요.",
      });
      return;
    }
    const strategy = getIntradayStrategy(request.strategyId);
    if (!strategy.timeframes.includes(request.timeframe)) {
      ctx.addIssue({
        code: "custom",
        path: ["timeframe"],
        message: `${strategy.name}의 새 실행은 5분봉만 지원합니다.`,
      });
    }
    if (request.execution.holdingPolicy !== strategy.holdingPolicy) {
      const expectedLabel =
        strategy.holdingPolicy === "ALLOW_OVERNIGHT" ? "오버나잇 허용(ALLOW_OVERNIGHT)" : "당일 청산(DAY_ONLY)";
      ctx.addIssue({
        code: "custom",
        path: ["execution", "holdingPolicy"],
        message: `${strategy.name}의 보유 정책은 ${expectedLabel}으로 고정되어 있습니다.`,
      });
    }
  });
