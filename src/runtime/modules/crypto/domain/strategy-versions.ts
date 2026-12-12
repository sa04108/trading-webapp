import {
  cryptoBacktestRequestSchema,
  type CryptoBacktestRequest,
  type CryptoStrategyId,
} from "../../../../shared/crypto.js";
import { getCryptoStrategy } from "../../../../shared/crypto-strategies.js";
import { cryptoWarmupBars } from "./signal-model.js";
import { advanceCryptoSession, runCryptoBacktest } from "./session-engine.js";

export interface CryptoStrategyRuntimeVersion {
  strategyId: CryptoStrategyId;
  version: string;
  /** 파라미터·보유 자산·체크포인트를 변환 없이 이어받을 수 있는 이전 버전 목록. */
  compatibleFrom: readonly string[];
  acceptsRequest(request: CryptoBacktestRequest): boolean;
  warmupBars(request: CryptoBacktestRequest): number;
  advanceSession: typeof advanceCryptoSession;
  runBacktest: typeof runCryptoBacktest;
}

const makeVersion = (
  strategyId: CryptoStrategyId,
  semver: string,
  compatibleFrom: readonly string[] = [],
): CryptoStrategyRuntimeVersion => ({
  strategyId,
  version: `${strategyId}@${semver}`,
  compatibleFrom,
  acceptsRequest: (request) =>
    request.strategyId === strategyId && cryptoBacktestRequestSchema.safeParse(request).success,
  warmupBars: cryptoWarmupBars,
  advanceSession: advanceCryptoSession,
  runBacktest: runCryptoBacktest,
});

/** 배포한 전략 버전은 보존하고, 새 버전은 목록 뒤에 추가해 호환 업그레이드를 지원한다. */
export const cryptoStrategyVersions: readonly CryptoStrategyRuntimeVersion[] = [
  makeVersion("crypto-donchian-breakout", "1.0.0"),
  makeVersion("crypto-donchian-breakout", "1.1.0", ["crypto-donchian-breakout@1.0.0"]),
  makeVersion("crypto-donchian-breakout", "1.2.0", [
    "crypto-donchian-breakout@1.0.0",
    "crypto-donchian-breakout@1.1.0",
  ]),
  makeVersion("crypto-donchian-breakout", getCryptoStrategy("crypto-donchian-breakout").version, [
    "crypto-donchian-breakout@1.0.0",
    "crypto-donchian-breakout@1.1.0",
    "crypto-donchian-breakout@1.2.0",
  ]),
  makeVersion("crypto-vol-target-trend", "1.0.0"),
  makeVersion("crypto-vol-target-trend", getCryptoStrategy("crypto-vol-target-trend").version, [
    "crypto-vol-target-trend@1.0.0",
  ]),
  makeVersion("crypto-squeeze-breakout", "1.0.0"),
  makeVersion("crypto-squeeze-breakout", "1.1.0", ["crypto-squeeze-breakout@1.0.0"]),
  makeVersion("crypto-squeeze-breakout", getCryptoStrategy("crypto-squeeze-breakout").version, [
    "crypto-squeeze-breakout@1.0.0",
    "crypto-squeeze-breakout@1.1.0",
  ]),
  makeVersion("crypto-btc-rs-breakout", "1.0.0"),
  makeVersion("crypto-btc-rs-breakout", "1.1.0", ["crypto-btc-rs-breakout@1.0.0"]),
  makeVersion("crypto-btc-rs-breakout", getCryptoStrategy("crypto-btc-rs-breakout").version, [
    "crypto-btc-rs-breakout@1.0.0",
    "crypto-btc-rs-breakout@1.1.0",
  ]),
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
