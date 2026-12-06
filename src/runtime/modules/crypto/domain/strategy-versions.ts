import {
  cryptoBacktestRequestSchema,
  type CryptoBacktestRequest,
  type CryptoStrategyId,
} from "../../../../shared/crypto-short-term.js";
import { getCryptoStrategy } from "../../../../shared/crypto-strategies.js";
import { cryptoWarmupBars } from "./signal-model.js";
import { advanceCryptoSession, runCryptoShortTermBacktest } from "./session-engine.js";

export interface CryptoStrategyRuntimeVersion {
  strategyId: CryptoStrategyId;
  version: string;
  /** 파라미터·보유 자산·체크포인트를 변환 없이 이어받을 수 있는 이전 버전 목록. */
  compatibleFrom: readonly string[];
  acceptsRequest(request: CryptoBacktestRequest): boolean;
  warmupBars(request: CryptoBacktestRequest): number;
  advanceSession: typeof advanceCryptoSession;
  runBacktest: typeof runCryptoShortTermBacktest;
}

const makeVersion = (strategyId: CryptoStrategyId): CryptoStrategyRuntimeVersion => {
  const def = getCryptoStrategy(strategyId);
  return {
    strategyId,
    version: `${strategyId}@${def.version}`,
    compatibleFrom: [],
    acceptsRequest: (request) =>
      request.strategyId === strategyId && cryptoBacktestRequestSchema.safeParse(request).success,
    warmupBars: cryptoWarmupBars,
    advanceSession: advanceCryptoSession,
    runBacktest: runCryptoShortTermBacktest,
  };
};

/** 배포한 전략 버전은 보존하고, 새 버전은 목록 뒤에 추가해 호환 업그레이드를 지원한다. */
export const cryptoStrategyVersions: readonly CryptoStrategyRuntimeVersion[] = [
  makeVersion("crypto-donchian-breakout"),
  makeVersion("crypto-rolling-vwap"),
  makeVersion("crypto-bollinger-rsi"),
];

export function latestCryptoStrategyVersion(strategyId: CryptoStrategyId): CryptoStrategyRuntimeVersion {
  const matches = cryptoStrategyVersions.filter((item) => item.strategyId === strategyId);
  const latest = matches.at(-1);
  if (!latest) throw new Error(`등록된 코인 전략 버전이 없습니다: ${strategyId}`);
  return latest;
}

export function findCryptoStrategyVersion(version: string): CryptoStrategyRuntimeVersion | undefined {
  return cryptoStrategyVersions.find((item) => item.version === version);
}
