import { ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { InfoHint } from "@/components/info-hint";
import { timeframeLabel } from "@/lib/format";
import type { CryptoRunDetail, CryptoStrategyId } from "@shared/crypto";
import { CRYPTO_RISK_FIELDS, getCryptoStrategy } from "@shared/crypto-strategies";
import { CryptoParamHint, CryptoStrategyHint, SettingHint } from "../backtests/param-hint";
import { ReproductionInfoCard, ReproductionInfoRows, type InfoRow } from "../backtests/reproduction-info-card";

const number = (value: number) =>
  value.toLocaleString("ko-KR", { maximumSignificantDigits: 15 });
const rate = (bps: number) => `${number(bps / 100)}% (${bps}bp)`;

function formatCryptoParameter(
  strategyId: CryptoStrategyId,
  key: string,
  value: number,
  fields: readonly { key: string; label: string }[],
): InfoRow {
  const withHint = (label: string, text: string): InfoRow => [
    label,
    text,
    <CryptoParamHint key={key} strategyId={strategyId} paramKey={key} label={label} />,
  ];

  if (key === "allocationPct") return withHint("매수 비중", `현재 현금의 ${number(value)}%`);
  if (key === "stopLossPct") return withHint("손절 기준", `평균 매수가 대비 −${number(value)}%`);
  if (key === "takeProfitPct")
    return withHint("익절 기준", value === 0 ? "사용 안 함" : `평균 매수가 대비 +${number(value)}%`);
  if (key === "trailingStopPct")
    return withHint("트레일링 스탑", value === 0 ? "사용 안 함" : `고점 대비 −${number(value)}%`);
  if (key === "cooldownMinutes") return withHint("재진입 대기", `${number(value)}분`);
  if (key === "maxHoldingMinutes")
    return withHint("최대 보유 시간", value === 0 ? "제한 없음" : `${number(value)}분`);
  if (key === "dailyLossLimitPct")
    return withHint("일일 손실 한도 (UTC)", value === 0 ? "사용 안 함" : `−${number(value)}%`);
  if (key === "breakoutBps") return withHint("돌파 여유", rate(value));

  const field = fields.find((candidate) => candidate.key === key);
  const label = field?.label.replace(/ \(([^)]+)\)$/, "") ?? key;
  const unitMatch = field?.label.match(/\((분|봉|배|회|%)\)$/);
  if ((key === "trendEmaBars" || key === "btcRegimeEmaDays" || key === "btcTrendEmaBars") && value === 0) {
    return withHint(label, "사용 안 함");
  }
  return withHint(label, `${number(value)}${unitMatch ? unitMatch[1] : ""}`);
}

/** 코인 백테스트 결과의 전략 설정과 체결 가정을 2열 구성으로 보여준다. */
export function CryptoReproductionInfo({ run }: { run: CryptoRunDetail }) {
  const { request } = run;
  const strategy = getCryptoStrategy(request.strategyId);
  const allFields = [...strategy.fields, ...CRYPTO_RISK_FIELDS];
  const parameters = Object.entries(request.parameters).map(([key, value]) =>
    formatCryptoParameter(request.strategyId, key, value, allFields),
  );

  return (
    <ReproductionInfoCard>
      <div className="grid gap-6 md:grid-cols-2">
        <section className="min-w-0 space-y-3" aria-label="전략 설정">
          <h3 className="font-medium">전략 설정</h3>
          <ReproductionInfoRows
            rows={[
              [
                "전략",
                `${strategy.name} · v${run.strategyVersion}`,
                <CryptoStrategyHint key="strategy" strategyId={request.strategyId} />,
              ],
              [
                "실행 모드",
                request.mode === "PORTFOLIO"
                  ? `다종목 포트폴리오 (${request.markets?.length ?? 0}종목)`
                  : "단일 종목",
                <SettingHint key="mode" settingKey="cryptoMode" label="실행 모드" />,
              ],
              ...(request.mode === "PORTFOLIO"
                ? ([
                    ["대상 마켓", (request.markets ?? []).join(", ")],
                    [
                      "최대 동시 보유",
                      `${number(request.maxPositions ?? 5)}종목`,
                      <SettingHint key="maxPos" settingKey="cryptoMaxPositions" label="최대 동시 보유" />,
                    ],
                    [
                      "종목당 최대 비중",
                      `${number(request.maxPositionWeightPct ?? 20)}%`,
                      <SettingHint
                        key="maxWeight"
                        settingKey="cryptoMaxPositionWeightPct"
                        label="종목당 최대 비중"
                      />,
                    ],
                  ] as InfoRow[])
                : []),
              ["봉 주기", timeframeLabel(request.timeframe)],
              [
                "초기 자금",
                `${number(request.initialCash)}원`,
                <SettingHint key="cash" settingKey="cryptoInitialCash" label="초기 자금" />,
              ],
              ...parameters,
            ]}
          />
        </section>
        <section className="min-w-0 space-y-3" aria-label="체결 가정">
          <h3 className="flex items-center gap-1 font-medium">
            체결 가정
            <InfoHint label="체결 가정 설명">
              <p>
                24시간 연속 시장에서 확정된 분봉 종가로 신호를 평가하고 다음 확정 봉 시가 기준으로
                체결을 모사합니다.
              </p>
              <p>
                슬리피지는 매수 가격을 높이고 매도 가격을 낮추며 업비트 KRW 호가 단위, 최소
                주문금액 5,000원, 수량 소수 8자리 내림을 적용합니다.
              </p>
              <p>
                매수 주문 금액은 직전 봉과 체결 봉 거래대금 중 작은 값에 참여 한도를 곱해
                제한합니다.
              </p>
            </InfoHint>
          </h3>
          <ReproductionInfoRows
            rows={[
              [
                "보유 정책",
                "24시간 연속 보유",
                <SettingHint key="policy" settingKey="cryptoHoldingPolicy" label="보유 정책" />,
              ],
              [
                "수수료 (매수·매도)",
                rate(request.execution.feeBps),
                <SettingHint key="fee" settingKey="cryptoFeeBps" label="수수료" />,
              ],
              [
                "슬리피지",
                rate(request.execution.slippageBps),
                <SettingHint key="slip" settingKey="cryptoSlippageBps" label="슬리피지" />,
              ],
              [
                "거래대금 참여 한도",
                `확정 봉 거래대금의 ${number(request.execution.maxParticipationPct)}%`,
                <SettingHint
                  key="part"
                  settingKey="cryptoMaxParticipationPct"
                  label="거래대금 참여 한도"
                />,
              ],
              [
                "최소 주문금액",
                "5,000원 (업비트 KRW)",
                <SettingHint key="minOrder" settingKey="cryptoMinOrderKrw" label="최소 주문금액" />,
              ],
              [
                "수량·가격 규칙",
                "수량 소수 8자리 내림 · 업비트 호가 단위",
                <SettingHint key="tick" settingKey="cryptoTickQtyRule" label="수량·가격 규칙" />,
              ],
            ]}
          />
        </section>
      </div>
      <Collapsible className="border-t pt-3">
        <CollapsibleTrigger asChild>
          <Button variant="ghost" size="sm" className="data-[state=open]:[&_svg]:rotate-180">
            <ChevronDown className="transition-transform" />
            버전 식별자 보기
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent className="space-y-3 pt-3">
          <p className="text-xs text-muted-foreground">
            입력 캔들 자료와 전략 실행 버전이 같은지 비교하는 식별자입니다.
          </p>
          <ReproductionInfoRows
            rows={[
              ["실행 식별자", run.id],
              ["입력 자료 식별자", run.datasetHash ?? "기록 없음"],
              ["전략 버전", run.strategyVersion],
            ]}
            monospace
          />
        </CollapsibleContent>
      </Collapsible>
    </ReproductionInfoCard>
  );
}
