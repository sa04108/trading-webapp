import type { CryptoStrategyId } from "../../../shared/crypto.js";
import { CRYPTO_RISK_FIELDS, getCryptoStrategy } from "../../../shared/crypto-strategies.js";

/**
 * 코인 전략 파라미터·공통 리스크·자금 및 체결/비용 가정의 툴팁 사전.
 * 일봉 전략 파라미터는 서버 JSON Schema(`.meta({ description })`)를 단일 소스로 유지하고,
 * 스키마에 별도 설명이 없는 코인 파라미터와 자금·리스크·체결 가정 설명을 여기서 관리한다.
 */

/** 코인 공통 리스크·거래 제어 파라미터 설명. */
export const CRYPTO_COMMON_PARAM_HELP: Readonly<Record<string, string>> = {
  allocationPct:
    "회당 매수 시 가용 현금(포트폴리오 모드에서는 종목당 비중 상한 내 가용 현금)에서 투입할 비율(%)입니다.",
  stopLossPct:
    "진입가(평균 매수가) 대비 확정 봉 종가가 이 비율(%) 이상 하락하면 다음 봉 시가에 손절 청산합니다.",
  takeProfitPct:
    "진입가(평균 매수가) 대비 확정 봉 종가가 이 비율(%) 이상 상승하면 다음 봉 시가에 익절 청산합니다. 0이면 사용하지 않습니다.",
  trailingStopPct:
    "진입 후 확정 봉 종가 기준 최고가 대비 이 비율(%) 이상 하락하면 다음 봉 시가에 청산합니다. 0이면 사용하지 않습니다.",
  cooldownMinutes:
    "청산 체결 이후 동일 마켓에 다시 진입하기까지 대기하는 최소 시간(분)입니다.",
  maxHoldingMinutes:
    "포지션 진입 후 최대 보유 허용 시간(분)입니다. 초과 시 다음 봉 시가에 청산하며, 0이면 시간 제한 없이 전략·리스크 조건으로만 청산합니다.",
  dailyLossLimitPct:
    "UTC 일자 시작 자산 대비 당일 평가 손실률이 이 비율(%)에 도달하면 당일 신규 진입을 중단합니다. 0이면 비활성입니다.",
  btcRegimeEmaDays:
    "직전 확정 UTC 일봉 기준 KRW-BTC 종가가 N일 EMA 위에 있을 때만 신규 진입을 허용합니다. 0이면 레짐 필터를 끕니다.",
};

/** 코인 전략별 고유 파라미터 설명 (필요 시 공통 키의 전략별 의미도 재정의). */
export const CRYPTO_STRATEGY_PARAM_HELP: Readonly<
  Record<CryptoStrategyId, Readonly<Record<string, string>>>
> = {
  "crypto-donchian-breakout": {
    breakoutBars:
      "직전 N봉의 최고가(돈치안 상단 채널)를 계산하는 기간(봉)입니다.",
    exitChannelBars:
      "직전 N봉의 최저가(돈치안 하단 청산 채널)를 계산하는 기간(봉)입니다. 돌파 채널보다 짧아야 합니다.",
    breakoutBps:
      "상단 채널 최고가 대비 추가로 요구하는 상향 돌파 여유폭(bps, 1bp = 0.01%)입니다.",
    volumeBars:
      "평균 거래대금을 산출할 직전 확정 봉 수입니다.",
    volumeMultiplier:
      "신호 봉 거래대금이 직전 평균 거래대금의 N배 이상일 때만 진입을 허용합니다.",
    trendEmaBars:
      "종가가 이 기간의 지수이동평균(EMA) 위에 있을 때만 진입을 허용합니다. 0이면 필터를 끕니다.",
  },
  "crypto-vol-target-trend": {
    fastEmaBars:
      "추세 방향과 기울기를 판단하는 단기 지수이동평균(EMA) 봉 수입니다. 장기 EMA보다 짧아야 합니다.",
    slowEmaBars:
      "중기 추세 기준선 역할을 하는 장기 지수이동평균(EMA) 봉 수입니다.",
    atrBars:
      "최근 가격 변동성을 측정할 ATR(Average True Range) 계산 봉 수입니다.",
    targetDailyVolPct:
      "포지션 목표 일일 변동성(%)입니다. 최근 ATR 기반 일일 변동성이 클수록 투입 비중을 자동으로 낮춥니다.",
    minAllocationPct:
      "변동성이 급등해 계산 비중이 낮아지더라도 유지할 최소 매수 비중(%)입니다. 회당 매수 비중 상한을 초과할 수 없습니다.",
    allocationPct:
      "변동성 타깃 계산으로 산출되는 회당 매수 비중의 최대 상한(%)입니다.",
  },
  "crypto-squeeze-breakout": {
    bandBars:
      "볼린저 밴드 중심선·표준편차와 켈트너 채널 계산에 공통으로 사용하는 기간(봉)입니다.",
    bbStdDev:
      "볼린저 밴드 상·하단 폭을 결정하는 표준편차 배수입니다.",
    kcAtrMult:
      "켈트너 채널 상·하단 폭을 결정하는 ATR 배수입니다. 볼린저 밴드가 켈트너 채널 안으로 들어가면 변동성 압축(스퀴즈)으로 판정합니다.",
    squeezeLookbackBars:
      "상단 밴드 돌파 직전 몇 봉 이내에 변동성 압축(스퀴즈) 이력이 있어야 진입을 허용할지 지정합니다.",
    volumeBars:
      "평균 거래대금을 산출할 직전 확정 봉 수입니다.",
    volumeMultiplier:
      "돌파 봉 거래대금이 직전 평균 거래대금의 N배 이상일 때만 진입을 허용합니다.",
    trendEmaBars:
      "종가가 이 기간의 지수이동평균(EMA) 위에 있을 때만 진입을 허용합니다. 0이면 필터를 끕니다.",
  },
  "crypto-btc-rs-breakout": {
    rsBreakoutBars:
      "ALT/BTC 상대강도 비율의 직전 N봉 최고가(돌파 채널)를 계산하는 기간(봉)입니다.",
    rsExitBars:
      "ALT/BTC 상대강도 비율의 직전 N봉 최저가(청산 채널)를 계산하는 기간(봉)입니다. 돌파 채널보다 짧아야 합니다.",
    rsBreakoutBps:
      "ALT/BTC 직전 고점 대비 추가로 요구하는 상향 돌파 여유폭(bps, 1bp = 0.01%)입니다.",
    btcTrendEmaBars:
      "동일 봉 주기의 KRW-BTC 종가가 이 기간의 EMA 위에 있을 때만 알트코인 진입을 허용합니다. 0이면 필터를 끕니다.",
    volumeBars:
      "대상 알트코인의 평균 거래대금을 산출할 직전 확정 봉 수입니다.",
    volumeMultiplier:
      "신호 봉 거래대금이 직전 평균 거래대금의 N배 이상일 때만 진입을 허용합니다.",
  },
};

/** 코인 전략 ID와 파라미터 키로 툴팁 설명과 메타 정보를 조회한다. */
export function getCryptoParamHelp(
  strategyId: CryptoStrategyId,
  key: string,
): { description: string; meta: string } | null {
  const description =
    CRYPTO_STRATEGY_PARAM_HELP[strategyId]?.[key] ?? CRYPTO_COMMON_PARAM_HELP[key];
  if (!description) return null;

  const strategy = getCryptoStrategy(strategyId);
  const field = [...strategy.fields, ...CRYPTO_RISK_FIELDS].find((item) => item.key === key);
  const defaultValue = strategy.defaults[key];
  const parts = [key];
  if (field) parts.push(`${field.min}~${field.max}`);
  if (defaultValue !== undefined) parts.push(`기본 ${defaultValue}`);
  return { description, meta: parts.join(" · ") };
}

/**
 * 자금·리스크·체결 및 비용 가정 항목의 툴팁 사전.
 * 백테스트 생성·결과·비교·설정 탐색·모의/실매매 화면에서 공통으로 사용한다.
 */
export const SETTING_HELP = {
  // 주식 일봉 백테스트·모의투자 공통
  initialCash:
    "백테스트 시작 시점의 초기 투자 원금(KRW)입니다.",
  maxPositions:
    "동시에 보유할 수 있는 최대 종목 수 상한입니다. 상한에 도달하면 기존 포지션이 청산되기 전까지 신규 매수를 제한합니다.",
  maxPositionWeightPercent:
    "현금과 보유 종목 평가액을 합한 총 평가자산 대비 단일 종목이 차지할 수 있는 최대 비중(%)입니다. 비우면 제한하지 않습니다.",
  commissionProfile:
    "매수·매도 체결 시 적용할 증권사 수수료 및 거래세 모델 프로파일입니다.",
  slippageProfile:
    "주문 시점 가격과 실제 체결가 사이의 불리한 가격 차이(슬리피지)를 모사하는 모델 프로파일입니다.",
  randomSeed:
    "전략에 난수 요소가 포함된 경우 동일한 실행 결과를 재현하기 위한 시드 값입니다.",

  // 주식 모의·실매매 전용 운용 한도
  initialCashKrw:
    "모의투자 계좌 전체의 시작 자금(원)입니다. 진행 중인 주문이 있거나 첫 체결 이후에는 변경할 수 없습니다.",
  budgetKrw:
    "이 전략이 사용할 수 있는 별도의 최대 운용 예산(원)입니다.",
  maxPositionPercent:
    "운용 기준 자산 대비 단일 종목에 배분할 수 있는 최대 비중(%)입니다.",
  dailyLossLimitPercent:
    "당일 손실률이 이 기준(%)을 초과하면 신규 매수 주문을 차단하는 일일 손실 한도입니다.",
  maxOrderKrw:
    "1회 주문으로 전송할 수 있는 최대 주문 금액 상한(원, 1억원 미만)입니다.",
  maxSlippageBps:
    "주문 체결 시 허용할 최대 슬리피지 한도(bps, 1bp = 0.01%)입니다.",
  rebalanceInterval:
    "유니버스 종목 구성을 다시 산출해 갱신하는 주기입니다.",

  // 코인 백테스트·모의투자 자금·리스크·체결 가정
  cryptoMode:
    "단일 종목(SINGLE)은 지정한 1개 마켓만 운용하며, 다종목 포트폴리오(PORTFOLIO)는 여러 마켓을 동시에 모니터링해 분산 진입합니다.",
  cryptoMaxPositions:
    "포트폴리오 모드에서 동시에 보유할 수 있는 최대 코인 종목 수입니다.",
  cryptoMaxPositionWeightPct:
    "포트폴리오 모드에서 총 평가자산 대비 단일 코인 종목이 차지할 수 있는 최대 비중(%)입니다.",
  cryptoInitialCash:
    "시뮬레이션 또는 모의투자 시작 시점의 초기 원화 자금(KRW)입니다.",
  cryptoFeeBps:
    "매수·매도 체결 시 각각 적용할 거래소 수수료율(bps, 1bp = 0.01%)입니다. 업비트 KRW 기본 수수료는 5bp(0.05%)입니다.",
  cryptoSlippageBps:
    "체결가 불리 방향(매수 가산·매도 차감)으로 적용할 모의 슬리피지(bps, 1bp = 0.01%)입니다.",
  cryptoMaxParticipationPct:
    "1회 매수 주문 금액을 직전 봉·체결 봉 거래대금 중 작은 값의 N% 이내로 제한하는 유동성 참여 한도(%)입니다.",
  cryptoHoldingPolicy:
    "코인 시장은 24시간 365일 연속 거래되므로 장 마감 강제 청산 없이 청산 조건 도달 시까지 포지션을 유지합니다.",
  cryptoMinOrderKrw:
    "업비트 KRW 마켓의 최소 주문 가능 금액(5,000원)입니다. 미만 주문은 건너뜁니다.",
  cryptoTickQtyRule:
    "체결가는 가격대별 업비트 KRW 호가 단위로 보수적 반올림(매수 올림·매도 내림)하고, 주문 수량은 소수 8자리에서 내림합니다.",
} as const;

export type SettingHelpKey = keyof typeof SETTING_HELP;
