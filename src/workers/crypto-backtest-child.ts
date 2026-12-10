import fs from "node:fs";
import type { CryptoBacktestRequest, CryptoCandle } from "../shared/crypto.js";
import { latestCryptoStrategyVersion } from "../runtime/modules/crypto/domain/strategy-versions.js";

interface WorkerInput {
  request: CryptoBacktestRequest;
  candlesPath: string;
  btcDailyCandlesPath?: string;
  btcCandlesPath?: string;
}

process.on("disconnect", () => process.exit(0));
process.once("message", (message: WorkerInput) => {
  try {
    const candles = JSON.parse(fs.readFileSync(message.candlesPath, "utf8")) as CryptoCandle[];
    const btcDailyCandles = message.btcDailyCandlesPath
      ? (JSON.parse(fs.readFileSync(message.btcDailyCandlesPath, "utf8")) as CryptoCandle[])
      : undefined;
    const btcCandles = message.btcCandlesPath
      ? (JSON.parse(fs.readFileSync(message.btcCandlesPath, "utf8")) as CryptoCandle[])
      : undefined;
    const strategy = latestCryptoStrategyVersion(message.request.strategyId);
    const result = strategy.runBacktest(message.request, candles, { btcDailyCandles, btcCandles });
    if (process.connected) {
      process.send!({ status: "COMPLETED", result }, () => process.disconnect());
    }
  } catch (error) {
    if (process.connected) {
      process.send!(
        {
          status: "FAILED",
          error: (error instanceof Error ? error.message : String(error)).slice(0, 2000),
        },
        () => process.disconnect(),
      );
    }
  }
});
