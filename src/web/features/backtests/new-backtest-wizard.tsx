import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { DEFAULT_UNIVERSE_MARKETS } from "@shared/universe-markets";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Link,
  Navigate,
  useLocation,
  useNavigate,
} from "react-router";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import { api, ApiError, apiErrorMessage, isUnavailableApiError, postJson } from "@/lib/api-client";
import { cn } from "@/lib/utils";
import { formatKrw, timeframeLabel } from "@/lib/format";
import { wizardTimeframes } from "@/features/datasets/dataset-slices";
import { costProfileLabel, slippageProfileLabel } from "./profile-labels";
import { useStockNames } from "@/lib/use-stock-names";
import { isCloneStrategySchemaPending, requestToFormState } from "./prefill";
import { ParamHint, SettingHint, StrategyHint } from "./param-hint";
import {
  extractStrategyParams,
  formatParamValue,
  paramLabel,
  parseStrategyParameters,
  type StrategyParamSpec,
} from "./param-specs";
import { StrategyDataBadge } from "./strategy-data-badge";
import { useStrategies } from "./api";
import {
  STRATEGY_DATA_DETAILS,
  strategyDataRequirement,
} from "./strategy-data-requirement";
import { SymbolLabel } from "@/components/symbol-label";
import { formatUniverseRuleSummary } from "./universe-summary";
import {
  clampSymbolName,
  formatSymbolLabel,
  SYMBOL_SUMMARY_LIMIT,
} from "./symbol-summary";
import {
  sameUniverseParams,
  UniverseRuleStep,
  type PreviewParams,
  type UniversePreviewResponseDto,
} from "./universe-rule-step";
import type { BacktestWizardJob } from "../../../shared/schemas/backtest-wizard-draft.js";
import type { UniverseRule } from "../../../shared/schemas/universe-rule.js";
import { MAX_RANDOM_SEED } from "../../../shared/schemas/backtest-request.js";
import type { BacktestRequestBody } from "./types";
import { BacktestEditorShell } from "./backtest-editor-shell";
import {
  loadBacktestWizardDraft,
  saveBacktestWizardDraftStep,
  waitForPendingDraftSaves,
} from "./wizard-draft-api";

interface CommissionProfileSummary {
  id: string;
  version: string;
  buyCommissionRate: number;
  sellCommissionRate: number;
  sellTaxRate: number;
  sellTaxRateSchedule?: Array<{ fromTsMs: number; rate: number }>;
}

interface SlippageProfileSummary {
  id: string;
  version: string;
  bps: number;
  fixed: number;
}

// 마크업 테스트(universe-stage-editor-markup.test.tsx)도 이 두 값을 그대로 임포트해
// "신규 진입 기본값" 계약을 고정한다 — 위저드 밖에서 다시 선언하면 두 곳이 어긋날 수 있다.
export const DEFAULT_UNIVERSE_RULE: UniverseRule = {
  markets: [...DEFAULT_UNIVERSE_MARKETS],
  stages: [{ criterion: "MARKET_CAP", direction: "HIGH", limit: 200 }],
  rebalanceInterval: { value: 1, unit: "MONTH" },
};

// 스키마 기본값(risk.maxPositions default 40, max 200 — backtest-request.ts)과 같은 값이다.
export const DEFAULT_MAX_POSITIONS = "40";

export function shouldRejectSourceReuse(
  reuseSource: boolean,
  preparationErrorCode: "PREPARATION_REQUIRED" | "PREVIEW_REQUIRED",
): boolean {
  return reuseSource || preparationErrorCode === "PREVIEW_REQUIRED";
}

export function NewBacktestWizard() {
  const { search } = useLocation();
  const wizardId = new URLSearchParams(search).get("wizard");
  const query = useQuery({
    queryKey: ["backtests", "wizard", wizardId],
    queryFn: async () => {
      await waitForPendingDraftSaves(wizardId!);
      return api<{ wizard: BacktestWizardJob }>(`/backtests/wizards/${encodeURIComponent(wizardId!)}`);
    },
    enabled: !!wizardId,
    refetchOnMount: "always",
    refetchInterval: (query) => {
      const wizard = query.state.data?.wizard;
      return wizard?.recovery?.status === "PREPARING" ? 2000 : false;
    },
  });
  if (!wizardId) return <Navigate to={{ pathname: "/backtests/new", search }} replace />;
  // 재진입 때 캐시에 남은 작업으로 먼저 마운트하면 이전 단계·준비 작업을 복원한다.
  if (query.isPending || !query.isFetchedAfterMount) return <Skeleton className="mx-auto h-64 w-full max-w-2xl" />;
  if (query.isError && (!query.data || isUnavailableApiError(query.error))) return <Alert variant="destructive" role="alert"><AlertDescription>위저드를 불러오지 못했습니다. <Button variant="outline" onClick={() => void query.refetch()}>다시 시도</Button></AlertDescription></Alert>;
  if (query.data.wizard.link.startsWith("/backtests/") && !query.data.wizard.link.startsWith("/backtests/new/")) return <Navigate to={query.data.wizard.link} replace />;
  if (["COMPLETED", "CANCELLED", "INTERRUPTED"].includes(query.data.wizard.status)) return <Alert role="status"><AlertDescription>종료된 위저드입니다. <Button variant="outline" asChild><Link to="/jobs">작업 목록</Link></Button></AlertDescription></Alert>;
  return <><div>{query.isError ? <Alert variant="destructive" role="alert"><AlertDescription>위저드를 새로 불러오지 못했습니다. <Button variant="outline" onClick={() => void query.refetch()}>다시 시도</Button></AlertDescription></Alert> : null}</div><WizardSessionView key={wizardId} wizard={query.data.wizard} /></>;
}

function WizardSessionView({ wizard }: { wizard: BacktestWizardJob }) {
  const wizardId = wizard.id;
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [strategyId, setStrategyId] = useState<string | null>(null);
  const [parameters, setParameters] = useState<Record<string, string>>({});
  /**
   * 유니버스 규칙 (스펙 2026-08-05) — 위저드는 더 이상 종목이나 데이터셋을 고르지
   * 않는다. 시장·단계(최대 5개)·리밸런스 주기만 고르면 실제 종목 구성은 제출 시점에
   * 서버가 리밸런스 날짜별로 재구성한다 (`UniverseRuleResolver`).
   */
  const [universeRule, setUniverseRule] = useState<UniverseRule>(
    DEFAULT_UNIVERSE_RULE,
  );
  /**
   * `UniverseRuleStep` 이 마지막으로 성공시킨 미리보기 원재료(그때 쓴 params·결과) —
   * **판정 결과가 아니라 원재료만** 저장한다(리뷰 fix). `universePreviewOk`·
   * `unionSymbols` 는 아래에서 이 값과 지금 값(universeRule·from·to)을
   * 매 렌더 비교해 도출한다 — state 로 따로 들고 있다가 규칙·기간이 바뀔 때마다 수동으로
   * false 로 되돌리는 방식은, `UniverseRuleStep` 이 화면에 없는 동안(다른 단계에 있는
   * 동안) 그 되돌림 자체가 일어날 기회가 없어 낡은 성공이 유효한 척 남는 버그가 있었다.
   */
  const [lastPreview, setLastPreview] = useState<{
    params: PreviewParams;
    result: UniversePreviewResponseDto;
  } | null>(null);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [initialCash, setInitialCash] = useState("10000000");
  // 스키마 기본값 40 (backtest-request.ts risk.maxPositions default) — 등록된 전략들의
  // topN 기본값(없음/10/20/최대 200)이 모두 이 값만으로 제출 게이트(topN > maxPositions
  // 422)를 통과한다.
  const [maxPositions, setMaxPositions] = useState(DEFAULT_MAX_POSITIONS);
  const [maxPositionWeightPercent, setMaxPositionWeightPercent] = useState("");
  const [commissionProfileId, setCommissionProfileId] =
    useState("kr-equity-default");
  const [slippageProfileId, setSlippageProfileId] = useState("fixed-5bps");
  const [randomSeed, setRandomSeed] = useState("42");
  const [stepError, setStepError] = useState<string | null>(null);
  // 제출 거절 사유는 단계 이동으로 지우지 않는다. 새 미리보기를 확인해야 해소된다.
  const [preparationIssue, setPreparationIssue] = useState<string | null>(null);
  // 사용자가 재확인을 선택했을 때만 올린다. 소비 기록도 부모에 두어 유니버스 단계가
  // 다시 마운트되어도 이미 처리한 요청을 재실행하지 않는다.
  const [previewRetryToken, setPreviewRetryToken] = useState(0);
  const consumedPreviewRetryToken = useRef(0);
  const consumePreviewRetry = useCallback((token: number): boolean => {
    if (token <= consumedPreviewRetryToken.current) return false;
    consumedPreviewRetryToken.current = token;
    return true;
  }, []);
  const [sourceReuseRejected, setSourceReuseRejected] = useState(false);
  const suppressDraftFlush = useRef(false);
  const pageHiding = useRef(false);

  const strategies = useStrategies();
  const schema = useQuery({
    queryKey: ["strategies", strategyId, "schema"],
    queryFn: () =>
      api<{ schema: Record<string, unknown> }>(
        `/strategies/${strategyId}/schema`,
      ),
    enabled: strategyId !== null,
  });

  const sourceJobId = wizard.sourceJobId;

  const wizardDraft = useQuery({
    queryKey: ["backtests", "wizard-draft", wizardId],
    queryFn: () => loadBacktestWizardDraft(wizardId),
    refetchOnMount: "always",
  });
  const hasStoredWizardDraft =
    wizardDraft.data !== undefined && Object.keys(wizardDraft.data).length > 0;
  const [restoredWizardDraftContext, setRestoredWizardDraftContext] = useState<
    string | null
  >(null);
  const [draftSaveError, setDraftSaveError] = useState<string | null>(null);

  const draft = useQuery({
    queryKey: ["backtests", sourceJobId, "clone-draft"],
    queryFn: () =>
      api<{
        request: BacktestRequestBody;
        warnings: string[];
        blockers: string[];
        reusablePreview: UniversePreviewResponseDto | null;
      }>(`/backtests/${sourceJobId}/clone-draft`),
    enabled: sourceJobId !== null,
    refetchOnMount: "always",
  });

  const selectedStrategy =
    strategies.data?.strategies.find((s) => s.id === strategyId) ?? null;
  const supportsRandomSeed = selectedStrategy?.supportsRandomSeed !== false;
  const paramSpecs = useMemo(
    () => extractStrategyParams(schema.data?.schema),
    [schema.data],
  );
  // 미리보기 요청·검토 단계 제출이 같은 파싱을 쓴다(위 parseStrategyParameters 주석
  // 참고) — 문자열이면 아직 파싱에 실패한 상태라는 뜻이다.
  const parsedParameters = useMemo(
    () => parseStrategyParameters(paramSpecs, parameters),
    [paramSpecs, parameters],
  );

  /**
   * 유니버스 미리보기 유효성 — `lastPreview` 와 지금 값을 매 렌더 비교해서 도출한다
   * (리뷰 fix). `UniverseRuleStep` 이 화면에 없어도(다른 단계에 있어도) 이 계산은
   * 항상 이 렌더의 최신 `universeRule`/`from`/`to` 를 본다 — 컴포넌트 마운트 여부와
   * 무관하다.
   *
   * 리밸런스 주기는 더 이상 전략 파라미터에서 도출하지 않는다(Task 9) — `universeRule.
   * rebalanceInterval` 이 그 자체로 완결된 값이라 여기서 따로 뽑을 것이 없다.
   *
   * strategyId·parameters 도 포함한다(Task 10) — 준비 작업(Task 6)의 requestHash 가
   * 이 둘까지 본다. 전략을 아직 못 골랐거나 파라미터가 아직 안 맞으면 빈 값으로
   * 채운다 — 어차피 그 상태에서는 `UniverseRuleStep` 이 미리보기 자체를 막는다.
   */
  const currentUniverseParams: PreviewParams = {
    universeRule,
    period: { from, to },
    strategyId: strategyId ?? "",
    parameters: typeof parsedParameters === "string" ? {} : parsedParameters,
  };
  const sourcePreview = useMemo(
    () =>
      !sourceReuseRejected && draft.isFetchedAfterMount && draft.data?.reusablePreview
        ? {
            params: {
              universeRule: draft.data.request.universeRule,
              period: draft.data.request.period,
              strategyId: draft.data.request.strategyId,
              parameters: draft.data.request.parameters,
            } satisfies PreviewParams,
            result: draft.data.reusablePreview,
          }
        : null,
    [sourceReuseRejected, draft.isFetchedAfterMount, draft.data],
  );
  const draftPreview = lastPreview ?? sourcePreview;
  const freshPreviewMatches =
    lastPreview !== null &&
    sameUniverseParams(lastPreview.params, currentUniverseParams);
  const sourcePreviewMatches =
    sourcePreview !== null &&
    sameUniverseParams(sourcePreview.params, currentUniverseParams);
  // 새 미리보기를 우선하고, 없으면 서버가 검증한 원본 결과를 쓴다. 관련 설정을 바꿨다가
  // 원본 값으로 되돌리면 sourcePreviewMatches가 다시 true가 되어 즉시 복원된다.
  const currentPreviewResult = freshPreviewMatches
    ? lastPreview.result
    : sourcePreviewMatches
      ? sourcePreview.result
      : null;
  const reusingSourcePreview =
    sourcePreviewMatches &&
    (!freshPreviewMatches ||
      (sourcePreview.result.preparationJobId !== undefined &&
        lastPreview?.result.preparationJobId ===
          sourcePreview.result.preparationJobId));
  const universePreviewOk =
    currentPreviewResult !== null &&
    currentPreviewResult.uncoveredDates.length === 0 &&
    currentPreviewResult.periodCovered &&
    currentPreviewResult.missingCandleSymbols.length === 0;
  /** 그 미리보기가 확정한 종목 목록 — 위저드 나머지 단계(재무 게이트·검토)가 본다 */
  const unionSymbols =
    currentPreviewResult !== null && universePreviewOk
      ? currentPreviewResult.unionSymbols
      : [];

  const stockNames = useStockNames(unionSymbols);
  const nameOf = (symbol: string): string | null =>
    stockNames.get(symbol)?.name ?? null;
  const symbolLabel = (symbol: string): string =>
    formatSymbolLabel(symbol, nameOf(symbol));

  // 스키마 기본값은 입력 상태에 한 번 심는다. 렌더 시점에 빈 값을 기본값으로 되돌리면
  // 필드를 비울 수 없어 (전체 선택 후 삭제 → 즉시 기본값 복귀) 지우고 다시 쓰기가 막힌다.
  const seededFor = useRef<string | null>(null);
  // 프리필은 원본 작업당 한 번만 — 사용자가 편집을 시작한 뒤 덮어쓰지 않는다.
  const prefilledFrom = useRef<string | null>(null);

  // 서버 초안 복원은 전략 스키마 기본값 시딩과 복제 프리필보다 먼저 한 번만 적용한다.
  useEffect(() => {
    if (!wizardDraft.isSuccess || !wizardDraft.isFetchedAfterMount) return;
    if (restoredWizardDraftContext === wizardId) return;
    const saved = wizardDraft.data;
    const savedStrategyId = saved.strategy?.strategyId ?? null;
    if (savedStrategyId !== null && !strategies.data && !strategies.isError)
      return;

    if (saved.strategy) {
      const strategyExists =
        savedStrategyId === null ||
        strategies.data?.strategies.some(
          (strategy) => strategy.id === savedStrategyId,
        ) === true;
      const restoredStrategyId = strategyExists ? savedStrategyId : null;
      setStrategyId(restoredStrategyId);
      setParameters(
        restoredStrategyId === null ? {} : saved.strategy.parameters,
      );
      // 복원한 파라미터를 뒤늦게 도착한 스키마 기본값이 덮어쓰지 못하게 한다.
      seededFor.current = restoredStrategyId;
    }
    if (saved.period) {
      setFrom(saved.period.from);
      setTo(saved.period.to);
    }
    if (saved.universe) {
      setUniverseRule(saved.universe.universeRule);
      setLastPreview(saved.universe.lastPreview);
    }
    if (saved.capital) {
      setInitialCash(saved.capital.initialCash);
      setMaxPositions(saved.capital.maxPositions);
      setMaxPositionWeightPercent(saved.capital.maxPositionWeightPercent ?? "");
      setCommissionProfileId(saved.capital.commissionProfileId);
      setSlippageProfileId(saved.capital.slippageProfileId);
      setRandomSeed(saved.capital.randomSeed);
    }
    if (hasStoredWizardDraft && sourceJobId !== null) {
      prefilledFrom.current = sourceJobId;
    }
    setRestoredWizardDraftContext(wizardId);
  }, [
    wizardDraft.isSuccess,
    wizardDraft.isFetchedAfterMount,
    wizardDraft.data,
    restoredWizardDraftContext,
    wizardId,
    hasStoredWizardDraft,
    strategies.data,
    strategies.isError,
    sourceJobId,
  ]);
  useEffect(() => {
    if (strategyId === null || paramSpecs.length === 0) return;
    if (seededFor.current === strategyId) return;
    seededFor.current = strategyId;
    setParameters(
      Object.fromEntries(
        paramSpecs.map((spec) => [
          spec.key,
          spec.defaultValue !== undefined ? String(spec.defaultValue) : "",
        ]),
      ),
    );
  }, [strategyId, paramSpecs]);

  const [prefillNotes, setPrefillNotes] = useState<string[]>([]);
  useEffect(() => {
    if (sourceJobId === null || !draft.data) return;
    if (wizardDraft.isPending || hasStoredWizardDraft) return;
    if (prefilledFrom.current === sourceJobId) return;
    // 카탈로그가 도착해야 사라진 참조를 판정할 수 있다
    if (!strategies.data) return;
    prefilledFrom.current = sourceJobId;

    const { state, notes } = requestToFormState(draft.data.request, {
      strategyIds: strategies.data.strategies.map((s) => s.id),
    });
    setStrategyId(state.strategyId);
    setParameters(state.parameters);
    // 원본 timeframe 은 옮기지 않는다 — 위저드가 만들 수 있는 값은 이제 '1d' 하나뿐이라
    // 옛 잡의 값('1m'·'1h')을 그대로 두면 고칠 UI 도 없이 제출이 막힌다.
    setUniverseRule(state.universeRule);
    // 원본의 유니버스 규칙만 옮긴다 — 실제 종목 구성은 이 화면에서 다시 미리보기해야
    // 얻는다(제출 시점에 서버가 새로 재구성하므로 옛 목록은 의미가 없다). lastPreview 를
    // 비워 두면 universePreviewOk 는 그 사실만으로 자연히 false 다(derive 위 참고).
    setLastPreview(null);
    setFrom(state.from);
    setTo(state.to);
    setInitialCash(state.initialCash);
    setMaxPositions(state.maxPositions);
    setMaxPositionWeightPercent(state.maxPositionWeightPercent);
    setCommissionProfileId(state.commissionProfileId);
    setSlippageProfileId(state.slippageProfileId);
    setRandomSeed(state.randomSeed);
    setPrefillNotes(notes);
    // 기본값 시딩 effect 가 원본 파라미터를 덮어쓰지 못하게 막는다.
    // 사용자가 전략을 직접 바꾸면 toggleStrategy 가 null 로 리셋해 정상 동작한다.
    seededFor.current = state.strategyId;
  }, [
    sourceJobId,
    draft.data,
    strategies.data,
    wizardDraft.isPending,
    hasStoredWizardDraft,
  ]);

  // 같은 카드를 다시 누르면 선택 해제 — 접힌 목록을 다시 펼치는 유일한 경로다
  const toggleStrategy = (id: string): void => {
    setStrategyId((prev) => (prev === id ? null : id));
    setParameters({}); // 스키마가 도착하면 위 effect 가 기본값을 심는다
    seededFor.current = null;
    setStepError(null);
  };

  const paramValue = (spec: StrategyParamSpec): string =>
    spec.key in parameters
      ? (parameters[spec.key] ?? "")
      : spec.defaultValue !== undefined
        ? String(spec.defaultValue)
        : "";

  // UniverseRuleStep 이 성공한 미리보기마다 그때 쓴 params·결과를 그대로 올려보낸다 —
  // 유효성 판정은 여기(부모)가 매 렌더 다시 한다(위 currentUniverseParams 주석 참고).
  const handlePreviewResolved = (
    params: PreviewParams,
    result: UniversePreviewResponseDto,
  ): void => {
    setLastPreview({ params, result });
    if (sameUniverseParams(params, currentUniverseParams)) {
      setPreparationIssue(null);
    }
  };

  // 위저드는 항상 timeframe 을 명시해 만든다(§9.5) — BacktestRequestBody 의 timeframe 이
  // optional 인 건 옛 잡과의 호환 때문이지, 이 화면이 만드는 요청과는 무관하다.
  const buildRequest = ():
    (BacktestRequestBody & { timeframe: "1d" }) | string => {
    if (!selectedStrategy) return "전략을 선택하세요";
    if (!universePreviewOk)
      return "유니버스 규칙을 미리보기하고 경고를 모두 해결하세요";
    if (!from || !to || from > to) return "기간이 올바르지 않습니다";
    const cash = Number(initialCash);
    if (!Number.isFinite(cash) || cash <= 0)
      return "초기 자본이 올바르지 않습니다";
    const positions = Number(maxPositions);
    // 상한 200 은 스키마(backtest-request.ts risk.maxPositions max)와 같은 값이다.
    if (!Number.isInteger(positions) || positions < 1 || positions > 200) {
      return "동시 보유 종목 상한은 1~200 이어야 합니다";
    }

    const weightText = maxPositionWeightPercent.trim();
    const weight = Number(weightText);
    if (weightText !== "" && (!Number.isFinite(weight) || weight <= 0 || weight > 100)) {
      return "종목별 최대 비중은 0보다 크고 100 이하여야 합니다";
    }

    if (typeof parsedParameters === "string") return parsedParameters;
    const seed = supportsRandomSeed ? Number(randomSeed) : 42;
    if (!Number.isInteger(seed) || seed < 0 || seed > MAX_RANDOM_SEED) {
      return `난수 시드는 0~${MAX_RANDOM_SEED.toLocaleString()} 사이의 정수여야 합니다`;
    }

    return {
      strategyId: selectedStrategy.id,
      parameters: parsedParameters,
      universeRule,
      // 항상 명시해 보낸다 — 결과·복제가 "무슨 봉으로 돌렸는지" 를 들고 다니게 (§9.5).
      // KRX 일봉이 유일한 출처라 고를 것 없이 이 값 하나로 고정한다.
      timeframe: wizardTimeframes[0],
      period: { from, to },
      capital: { initialCash: cash, currency: "KRW" },
      execution: {
        fillTiming: "NEXT_BAR_OPEN",
        commissionProfileId,
        slippageProfileId,
      },
      risk: {
        maxPositions: positions,
        ...(weightText === "" ? {} : { maxPositionWeightPercent: weight }),
      },
      randomSeed: seed,
    };
  };

  const submitMutation = useMutation({
    mutationFn: async ({
      body,
      reuseSource,
    }: {
      body: BacktestRequestBody;
      reuseSource: boolean;
    }) => {
      // 제출 직전 시작된 자동 저장까지 끝낸 뒤 서버의 원자적 초안 정리를 신뢰한다.
      suppressDraftFlush.current = true;
      await waitForPendingDraftSaves(wizardId);
      return postJson<{ job: { id: string }; warnings?: string[] }>(
        reuseSource && sourceJobId !== null
          ? `/backtests/${encodeURIComponent(sourceJobId)}/clone-configured?${new URLSearchParams({ wizardId })}`
          : `/backtests?${new URLSearchParams({ wizardId })}`,
        body,
      );
    },
    onSuccess: async (data) => {
      suppressDraftFlush.current = true;
      queryClient.removeQueries({
        queryKey: ["backtests", "wizard-draft", wizardId],
        exact: true,
      });
      void navigate(`/backtests/${data.job.id}`);
    },
    onError: (error: unknown, variables) => {
      // 제출이 실패하면 사용자가 수정할 수 있도록 자동 저장을 다시 켠다.
      suppressDraftFlush.current = false;
      // 준비 결과가 무효라면 실행 화면에 사유를 남긴다. 단계 이동과 재요청은
      // 사용자가 재확인 버튼을 눌렀을 때만 수행한다.
      if (
        error instanceof ApiError &&
        error.status === 409 &&
        (error.message === "PREPARATION_REQUIRED" ||
          error.message === "PREVIEW_REQUIRED")
      ) {
        setLastPreview(null);
        // 설정 복제는 원본 preview를 재사용하는 동안에도 enqueue 직전 데이터가 사라져
        // PREPARATION_REQUIRED가 날 수 있다. 이 경우 원본을 다시 열면 같은 stale pin으로
        // 즉시 되돌아가므로 두 409 코드 모두 source reuse를 끊는다.
        if (shouldRejectSourceReuse(variables.reuseSource, error.message)) {
          setSourceReuseRejected(true);
        }
        setStepError(null);
        setPreparationIssue(apiErrorMessage(
          error,
          "기존 유니버스 미리보기의 유효성을 확인할 수 없습니다. 다시 확인해 주세요.",
        ));
        return;
      }
      setStepError(
        error instanceof ApiError ? error.message : "제출에 실패했습니다",
      );
    },
  });

  const profiles = useQuery({
    queryKey: ["backtests", "profiles"],
    queryFn: () =>
      api<{
        commissionProfiles: CommissionProfileSummary[];
        slippageProfiles: SlippageProfileSummary[];
      }>("/backtests/profiles"),
  });

  // 검토 줄은 종목 하나가 한 줄을 쓴다 — 개수는 5개로 접고, 이름은 글자수로 줄이고,
  // 폭 맞춤은 SymbolLabel 이 한다(코드는 잘리지 않는다). 전체 목록은 title 로 남긴다.
  const reviewSymbols = unionSymbols;
  const reviewShownSymbols = reviewSymbols.slice(0, SYMBOL_SUMMARY_LIMIT);
  const reviewRestCount = reviewSymbols.length - reviewShownSymbols.length;
  const symbolsFullText = reviewSymbols.map(symbolLabel).join(", ");

  // 초안·전략 카탈로그·원본 전략 스키마 중 하나라도 실패하면 프리필 effect 는 영영
  // 끝나지 않는다. 오류를 드러내고 폼으로 돌아가 사용자가 직접 복구할 수 있게 한다.
  const prefillError =
    sourceJobId !== null &&
    (draft.isError ||
      strategies.isError ||
      (prefilledFrom.current === sourceJobId &&
        strategyId !== null &&
        schema.isError));

  // 초안이 먼저 들어오고 전략 스키마가 늦게 오는 경우도 프리필 중이다. 스키마 없이
  // 원본 파라미터를 파싱하면 {}가 되어 원본 미리보기 재사용과 검토 단계가 잘못 닫힌다.
  const cloneSchemaPending = isCloneStrategySchemaPending({
    sourceJobId,
    prefilledSourceJobId: prefilledFrom.current,
    strategyId,
    schemaReady: schema.data !== undefined,
    schemaFailed: schema.isError,
  });

  // 서버 초안과 전략 스키마가 모두 복원될 때까지 빈 기본값으로 URL을 좁히지 않는다.
  const draftRestorePending =
    wizardDraft.isPending ||
    !wizardDraft.isFetchedAfterMount ||
    (wizardDraft.isSuccess &&
      restoredWizardDraftContext !== wizardId);
  const storedDraftSchemaPending =
    hasStoredWizardDraft &&
    restoredWizardDraftContext === wizardId &&
    strategyId !== null &&
    schema.data === undefined &&
    !schema.isError;
  const prefilling =
    draftRestorePending ||
    storedDraftSchemaPending ||
    (sourceJobId !== null && !draft.isFetchedAfterMount) ||
    (sourceJobId !== null &&
      (prefilledFrom.current !== sourceJobId || cloneSchemaPending) &&
      !prefillError);
  const request = !prefilling ? buildRequest() : null;
  const canAutosave =
    wizardDraft.isSuccess &&
    restoredWizardDraftContext === wizardId &&
    !prefilling &&
    !submitMutation.isPending &&
    !submitMutation.isSuccess &&
    (sourceJobId === null ||
      hasStoredWizardDraft ||
      prefilledFrom.current === sourceJobId);
  const currentDraftSnapshot = {
    canAutosave,
    currentStep: "strategy" as const,
    strategyId,
    parameters,
    from,
    to,
    universeRule,
    lastPreview: draftPreview,
    initialCash,
    maxPositions,
    maxPositionWeightPercent,
    commissionProfileId,
    slippageProfileId,
    randomSeed,
  };
  const latestDraftSnapshot = useRef(currentDraftSnapshot);
  latestDraftSnapshot.current = currentDraftSnapshot;

  useEffect(() => {
    if (!canAutosave) return;
    const timer = window.setTimeout(() => {
      if (suppressDraftFlush.current) return;
      void saveBacktestWizardDraftStep(wizardId, "strategy", {
        strategyId,
        parameters,
        currentStep: "strategy",
      })
        .then(() => setDraftSaveError(null))
        .catch((error: unknown) =>
          setDraftSaveError(
            error instanceof ApiError
              ? error.message
              : "전략 설정 자동 저장에 실패했습니다.",
          ),
        );
    }, 300);
    return () => window.clearTimeout(timer);
  }, [canAutosave, sourceJobId, strategyId, parameters]);

  useEffect(() => {
    if (!canAutosave) return;
    const timer = window.setTimeout(() => {
      if (suppressDraftFlush.current) return;
      void saveBacktestWizardDraftStep(wizardId, "period", {
        from,
        to,
      })
        .then(() => setDraftSaveError(null))
        .catch((error: unknown) =>
          setDraftSaveError(
            error instanceof ApiError
              ? error.message
              : "기간 단계 자동 저장에 실패했습니다.",
          ),
        );
    }, 300);
    return () => window.clearTimeout(timer);
  }, [
    canAutosave,
    sourceJobId,
    from,
    to,
  ]);

  useEffect(() => {
    if (!canAutosave) return;
    const timer = window.setTimeout(() => {
      if (suppressDraftFlush.current) return;
      void saveBacktestWizardDraftStep(wizardId, "universe", {
        universeRule,
        lastPreview: draftPreview,
      })
        .then(() => setDraftSaveError(null))
        .catch((error: unknown) =>
          setDraftSaveError(
            error instanceof ApiError
              ? error.message
              : "유니버스 단계 자동 저장에 실패했습니다.",
          ),
        );
    }, 300);
    return () => window.clearTimeout(timer);
  }, [canAutosave, sourceJobId, universeRule, draftPreview]);

  useEffect(() => {
    if (!canAutosave) return;
    const timer = window.setTimeout(() => {
      if (suppressDraftFlush.current) return;
      void saveBacktestWizardDraftStep(wizardId, "capital", {
        initialCash,
        maxPositions,
        maxPositionWeightPercent,
        commissionProfileId,
        slippageProfileId,
        randomSeed,
      })
        .then(() => setDraftSaveError(null))
        .catch((error: unknown) =>
          setDraftSaveError(
            error instanceof ApiError
              ? error.message
              : "자본·비용 단계 자동 저장에 실패했습니다.",
          ),
        );
    }, 300);
    return () => window.clearTimeout(timer);
  }, [
    canAutosave,
    sourceJobId,
    initialCash,
    maxPositions,
    maxPositionWeightPercent,
    commissionProfileId,
    slippageProfileId,
    randomSeed,
  ]);

  // 디바운스가 끝나기 전에 새로고침해도 현재 화면의 4개 섹션 입력을 keepalive 요청으로 내보낸다.
  useEffect(() => {
    if (!canAutosave) return;
    const flushAllSections = (): void => {
      if (suppressDraftFlush.current) return;
      pageHiding.current = true;
      void saveBacktestWizardDraftStep(
        wizardId,
        "strategy",
        { strategyId, parameters, currentStep: "strategy" },
        { keepalive: true },
      ).catch(() => undefined);
      void saveBacktestWizardDraftStep(
        wizardId,
        "period",
        { from, to },
        { keepalive: true },
      ).catch(() => undefined);
      void saveBacktestWizardDraftStep(
        wizardId,
        "universe",
        { universeRule, lastPreview: draftPreview },
        { keepalive: true },
      ).catch(() => undefined);
      void saveBacktestWizardDraftStep(
        wizardId,
        "capital",
        {
          initialCash,
          maxPositions,
          maxPositionWeightPercent,
          commissionProfileId,
          slippageProfileId,
          randomSeed,
        },
        { keepalive: true },
      ).catch(() => undefined);
    };
    const restoreAfterPageShow = (): void => {
      pageHiding.current = false;
    };
    window.addEventListener("pagehide", flushAllSections);
    window.addEventListener("pageshow", restoreAfterPageShow);
    return () => {
      window.removeEventListener("pagehide", flushAllSections);
      window.removeEventListener("pageshow", restoreAfterPageShow);
    };
  }, [
    canAutosave,
    sourceJobId,
    strategyId,
    parameters,
    from,
    to,
    universeRule,
    draftPreview,
    initialCash,
    maxPositions,
    maxPositionWeightPercent,
    commissionProfileId,
    slippageProfileId,
    randomSeed,
  ]);
  // 라우터로 홈·목록 등 다른 페이지에 나가면 pagehide가 없으므로 unmount에서 즉시 저장한다.
  useEffect(
    () => () => {
      if (pageHiding.current || suppressDraftFlush.current) return;
      const saved = latestDraftSnapshot.current;
      if (!saved.canAutosave) return;
      void Promise.all([
        saveBacktestWizardDraftStep(wizardId, "strategy", {
          strategyId: saved.strategyId,
          parameters: saved.parameters,
          currentStep: saved.currentStep,
        }),
        saveBacktestWizardDraftStep(wizardId, "period", {
          from: saved.from,
          to: saved.to,
        }),
        saveBacktestWizardDraftStep(wizardId, "universe", {
          universeRule: saved.universeRule,
          lastPreview: saved.lastPreview,
        }),
        saveBacktestWizardDraftStep(wizardId, "capital", {
          initialCash: saved.initialCash,
          maxPositions: saved.maxPositions,
          maxPositionWeightPercent: saved.maxPositionWeightPercent,
          commissionProfileId: saved.commissionProfileId,
          slippageProfileId: saved.slippageProfileId,
          randomSeed: saved.randomSeed,
        }),
      ]).catch(() => undefined);
    },
    [],
  );

  const alerts = (
    <div className="space-y-3">
      {wizard.recovery ? (
        <Alert variant={wizard.recovery.error ? "destructive" : "default"} role={wizard.recovery.error ? "alert" : "status"}>
          <AlertDescription>{wizard.recovery.message}{wizard.recovery.error ? ` ${wizard.recovery.error}` : ""}</AlertDescription>
        </Alert>
      ) : wizard.error && (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{wizard.error} 다시 시도할 수 있습니다.</AlertDescription>
        </Alert>
      )}

      {prefillError ? (
        <Alert variant="destructive" role="alert">
          <AlertDescription>
            {draft.isError
              ? draft.error instanceof ApiError
                ? draft.error.message
                : "원본 설정을 불러올 수 없습니다"
              : strategies.isError
                ? "전략 목록을 불러올 수 없어 원본 설정을 채우지 못했습니다 — 처음부터 선택하세요."
                : "원본 전략의 파라미터 스키마를 불러올 수 없습니다 — 전략을 다시 선택하세요."}
          </AlertDescription>
        </Alert>
      ) : null}

      {wizardDraft.isError ? (
        <Alert variant="destructive" role="alert">
          <AlertDescription>
            저장된 작성 내용을 불러오지 못했습니다. 이 화면의 변경 내용은 자동 저장되지 않습니다.
          </AlertDescription>
        </Alert>
      ) : null}

      {draftSaveError !== null ? (
        <Alert variant="destructive" role="alert">
          <AlertDescription>
            작성 내용을 자동 저장하지 못했습니다 — {draftSaveError}
          </AlertDescription>
        </Alert>
      ) : null}

      {(draft.data?.blockers ?? []).length > 0 ? (
        <Alert variant="destructive">
          <AlertDescription>
            원본 그대로는 제출할 수 없습니다 — 아래를 고치세요.
            <ul className="mt-1 list-disc pl-5">
              {(draft.data?.blockers ?? []).map((blocker) => (
                <li key={blocker}>{blocker}</li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      ) : null}

      {[...(draft.data?.warnings ?? []), ...prefillNotes].length > 0 ? (
        <Alert>
          <AlertDescription>
            <ul className="list-disc pl-5">
              {[...(draft.data?.warnings ?? []), ...prefillNotes].map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      ) : null}

      {stepError ? (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{stepError}</AlertDescription>
        </Alert>
      ) : null}

      {!prefilling && preparationIssue !== null ? (
        <Alert variant="destructive" role="alert">
          <AlertTitle>유니버스 재확인이 필요합니다</AlertTitle>
          <AlertDescription className="space-y-2">
            <p>{preparationIssue}</p>
            <p>
              재확인 과정에서 필요한 데이터 준비와 유니버스 계산이 실행될 수
              있습니다. 완료 후 결과를 검토하고 백테스트를 실행해 주세요.
            </p>
            <Button
              variant="outline"
              onClick={() => {
                setPreviewRetryToken((token) => token + 1);
                document.getElementById("section-target")?.scrollIntoView({ behavior: "smooth" });
              }}
            >
              유니버스 다시 확인
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}
    </div>
  );

  if (prefilling) {
    return (
      <div className="space-y-4">
        {alerts}
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  return (
    <BacktestEditorShell
      mode="daily"
      subtitle={
        sourceJobId !== null
          ? "기존 백테스트 설정을 불러왔습니다. 필요한 항목을 수정한 뒤 다시 실행할 수 있습니다."
          : "KOSPI·KOSDAQ 시장과 선별 조건으로 유니버스를 구성해 정기 리밸런싱합니다."
      }
      alerts={alerts}
      strategySection={
        <div className="space-y-3">
          <div className="-mb-3">
            {(strategies.data?.strategies ?? []).map((strategy) => {
              const selected = strategyId === strategy.id;
              const collapsed = strategyId !== null && !selected;
              const requirement = strategyDataRequirement(strategy.requiresFundamentals);
              const dataDetail =
                selected && requirement !== null ? STRATEGY_DATA_DETAILS[requirement] : null;
              return (
                <div
                  key={strategy.id}
                  className={cn(
                    "grid transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none",
                    collapsed ? "grid-rows-[0fr] opacity-0" : "grid-rows-[1fr] opacity-100",
                  )}
                  inert={collapsed}
                >
                  <div className="overflow-hidden">
                    <div className="pb-3">
                      <button
                        type="button"
                        aria-pressed={selected}
                        onClick={() => toggleStrategy(strategy.id)}
                        className={cn(
                          "w-full rounded-xl border p-4 text-left transition-colors",
                          selected ? "border-primary bg-muted/50" : "hover:bg-muted/30",
                        )}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <p className="font-medium">
                            {strategy.name}{" "}
                            <span className="text-xs text-muted-foreground">v{strategy.version}</span>
                          </p>
                          <StrategyDataBadge requiresFundamentals={strategy.requiresFundamentals} />
                        </div>
                        <p className="mt-1 text-sm text-muted-foreground">{strategy.description}</p>
                        {dataDetail ? (
                          <p className="mt-2 text-xs text-muted-foreground">{dataDetail}</p>
                        ) : null}
                        {selected ? (
                          <p className="mt-3 text-xs text-muted-foreground">
                            다시 누르면 다른 전략을 선택할 수 있습니다
                          </p>
                        ) : null}
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
          {selectedStrategy && paramSpecs.length > 0 ? (
            <div className="space-y-3 border-t pt-4">
              <div>
                <h4 className="text-sm font-semibold">전략 파라미터</h4>
                <p className="text-xs text-muted-foreground">검증된 범위 내에서만 조정할 수 있습니다.</p>
              </div>
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                {paramSpecs.map((spec) => (
                  <div key={spec.key} className="space-y-1">
                    <div className="flex items-center gap-1">
                      <Label htmlFor={`param-${spec.key}`} className="text-xs">
                        {paramLabel(spec)}
                        {spec.optional ? " (선택)" : ""}
                      </Label>
                      <ParamHint spec={spec} />
                    </div>
                    {spec.kind === "boolean" ? (
                      <div className="flex h-10 items-center gap-2.5 rounded-md border border-input px-3">
                        <Checkbox
                          id={`param-${spec.key}`}
                          checked={paramValue(spec) === "true"}
                          onCheckedChange={(checked) =>
                            setParameters((prev) => ({
                              ...prev,
                              [spec.key]: checked === true ? "true" : "false",
                            }))
                          }
                        />
                        <label
                          htmlFor={`param-${spec.key}`}
                          className="cursor-pointer select-none text-sm"
                        >
                          {paramValue(spec) === "true" ? "사용" : "사용 안 함"}
                        </label>
                      </div>
                    ) : spec.kind === "choice" ? (
                      <Select
                        value={paramValue(spec)}
                        onValueChange={(value) =>
                          setParameters((prev) => ({
                            ...prev,
                            [spec.key]: value,
                          }))
                        }
                      >
                        <SelectTrigger id={`param-${spec.key}`} className="h-10 w-full">
                          <SelectValue placeholder="선택하세요" />
                        </SelectTrigger>
                        <SelectContent>
                          {spec.options.map((option) => {
                            const optionValue = String(option);
                            return (
                              <SelectItem key={optionValue} value={optionValue}>
                                {formatParamValue(option)}
                              </SelectItem>
                            );
                          })}
                        </SelectContent>
                      </Select>
                    ) : spec.kind === "string" ? (
                      <Input
                        id={`param-${spec.key}`}
                        type="text"
                        className="h-10"
                        value={paramValue(spec)}
                        onChange={(e) =>
                          setParameters((prev) => ({
                            ...prev,
                            [spec.key]: e.target.value,
                          }))
                        }
                      />
                    ) : (
                      <Input
                        id={`param-${spec.key}`}
                        type="number"
                        inputMode="decimal"
                        className="h-10"
                        min={spec.minimum}
                        max={spec.maximum}
                        step={spec.isInteger ? 1 : "any"}
                        value={paramValue(spec)}
                        onChange={(e) =>
                          setParameters((prev) => ({
                            ...prev,
                            [spec.key]: e.target.value,
                          }))
                        }
                      />
                    )}
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      }
      targetSection={
        <div className="space-y-4">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="from">시작일</Label>
              <Input
                id="from"
                type="date"
                className="h-10"
                value={from}
                onChange={(e) => {
                  setStepError(null);
                  setFrom(e.target.value);
                }}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="to">종료일</Label>
              <Input
                id="to"
                type="date"
                className="h-10"
                value={to}
                onChange={(e) => {
                  setStepError(null);
                  setTo(e.target.value);
                }}
              />
            </div>
          </div>

          <UniverseRuleStep
            value={universeRule}
            onChange={setUniverseRule}
            period={{ from, to }}
            strategyId={strategyId}
            sourceJobId={sourceJobId}
            wizardId={wizardId}
            initialPreparation={
              wizard.preparationJobId && wizard.preparationInput
                ? { id: wizard.preparationJobId, params: wizard.preparationInput as PreviewParams }
                : null
            }
            parameters={parsedParameters}
            initialResolved={lastPreview ?? sourcePreview}
            previewRetryToken={previewRetryToken}
            consumePreviewRetry={consumePreviewRetry}
            onPreviewResolved={handlePreviewResolved}
          />

          {reusingSourcePreview ? (
            <Alert role="status">
              <AlertDescription>
                원본 백테스트에 고정된 유니버스 구성을 재사용합니다. 기간·유니버스·전략 또는 전략
                파라미터를 바꾸면 새 미리보기가 필요합니다.
              </AlertDescription>
            </Alert>
          ) : sourcePreview !== null && !sourcePreviewMatches ? (
            <Alert variant="destructive" role="alert">
              <AlertDescription>
                유니버스 준비에 영향을 주는 설정이 변경되었습니다. 미리보기를 다시 실행하세요.
              </AlertDescription>
            </Alert>
          ) : null}
        </div>
      }
      executionSection={
        <div className="space-y-4">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="space-y-1">
              <div className="flex items-center gap-1">
                <Label htmlFor="cash">초기 자본 (KRW)</Label>
                <SettingHint settingKey="initialCash" label="초기 자본" />
              </div>
              <Input
                id="cash"
                type="number"
                inputMode="numeric"
                className="h-10"
                value={initialCash}
                onChange={(e) => setInitialCash(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <div className="flex items-center gap-1">
                <Label htmlFor="max-positions">동시 보유 종목 상한</Label>
                <SettingHint settingKey="maxPositions" label="동시 보유 종목 상한" />
              </div>
              <Input
                id="max-positions"
                type="number"
                inputMode="numeric"
                className="h-10"
                min={1}
                max={200}
                step={1}
                value={maxPositions}
                onChange={(e) => setMaxPositions(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <div className="flex items-center gap-1">
                <Label htmlFor="max-position-weight">종목별 최대 비중 (%)</Label>
                <SettingHint settingKey="maxPositionWeightPercent" label="종목별 최대 비중" />
              </div>
              <Input
                id="max-position-weight"
                type="number"
                inputMode="decimal"
                className="h-10"
                min={0}
                max={100}
                step="any"
                value={maxPositionWeightPercent}
                onChange={(e) => setMaxPositionWeightPercent(e.target.value)}
                aria-describedby="max-position-weight-help"
              />
              <p id="max-position-weight-help" className="text-xs text-muted-foreground">
                비우면 제한 없음. 총 평가자산 기준 매수 후 비중을 제한합니다.
              </p>
            </div>
            <div className="space-y-1">
              <div className="flex items-center gap-1">
                <Label htmlFor="seed">난수 시드</Label>
                <SettingHint settingKey="randomSeed" label="난수 시드" />
              </div>
              <Input
                id="seed"
                type="number"
                inputMode="numeric"
                className="h-10"
                min={0}
                max={MAX_RANDOM_SEED}
                disabled={!supportsRandomSeed}
                value={supportsRandomSeed ? randomSeed : ""}
                onChange={(e) => setRandomSeed(e.target.value)}
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 border-t pt-4 sm:grid-cols-2">
            <div className="space-y-1">
              <div className="flex items-center gap-1">
                <Label htmlFor="commission">수수료 프로파일</Label>
                <SettingHint settingKey="commissionProfile" label="수수료 프로파일" />
              </div>
              <Select value={commissionProfileId} onValueChange={setCommissionProfileId}>
                <SelectTrigger id="commission" className="h-10 w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {(profiles.data?.commissionProfiles ?? []).map((profile) => (
                    <SelectItem key={profile.id} value={profile.id}>
                      {profile.id} (v{profile.version}) — {costProfileLabel(profile)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <div className="flex items-center gap-1">
                <Label htmlFor="slippage">슬리피지 프로파일</Label>
                <SettingHint settingKey="slippageProfile" label="슬리피지 프로파일" />
              </div>
              <Select value={slippageProfileId} onValueChange={setSlippageProfileId}>
                <SelectTrigger id="slippage" className="h-10 w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {(profiles.data?.slippageProfiles ?? []).map((profile) => (
                    <SelectItem key={profile.id} value={profile.id}>
                      {profile.id} (v{profile.version}) — {slippageProfileLabel(profile)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
        </div>
      }
      reviewSection={
        <div className="space-y-3 text-sm">
          {reusingSourcePreview ? (
            <Alert role="status">
              <AlertDescription>
                원본 백테스트에 고정된 유니버스 구성을 재사용합니다.
              </AlertDescription>
            </Alert>
          ) : null}
          {typeof request === "string" ? (
            preparationIssue === null ? (
              <Alert>
                <AlertDescription>{request}</AlertDescription>
              </Alert>
            ) : null
          ) : request ? (
            <div className="space-y-2">
              <div className="flex justify-between gap-3">
                <span className="shrink-0 text-muted-foreground">전략</span>
                <span className="flex min-w-0 flex-wrap items-center justify-end gap-x-1.5 gap-y-1">
                  <span>
                    {selectedStrategy?.name ?? request.strategyId}
                    {selectedStrategy ? ` v${selectedStrategy.version}` : ""}
                  </span>
                  {selectedStrategy ? (
                    <StrategyHint
                      name={selectedStrategy.name}
                      description={selectedStrategy.description}
                    />
                  ) : null}
                  <StrategyDataBadge requiresFundamentals={selectedStrategy?.requiresFundamentals} />
                </span>
              </div>
              <Separator />
              <div className="flex justify-between gap-3">
                <span className="shrink-0 text-muted-foreground">유니버스</span>
                <span className="text-right">{formatUniverseRuleSummary(request.universeRule)}</span>
              </div>
              <Separator />
              <div className="flex justify-between gap-3">
                <span className="shrink-0 text-muted-foreground">확정 종목</span>
                <span className="flex min-w-0 flex-col items-end" title={symbolsFullText}>
                  {reviewShownSymbols.map((symbol) => (
                    <SymbolLabel
                      key={symbol}
                      symbol={symbol}
                      name={clampSymbolName(nameOf(symbol))}
                      className="max-w-full"
                    />
                  ))}
                  {reviewRestCount > 0 ? (
                    <span className="text-muted-foreground">외 {reviewRestCount}종목</span>
                  ) : null}
                </span>
              </div>
              <Separator />
              <div className="flex justify-between gap-3">
                <span className="shrink-0 text-muted-foreground">봉 주기</span>
                <span>{timeframeLabel(request.timeframe)}</span>
              </div>
              <Separator />
              <div className="flex justify-between gap-3">
                <span className="shrink-0 text-muted-foreground">기간</span>
                <span className="tabular-nums">
                  {request.period.from} ~ {request.period.to}
                </span>
              </div>
              <Separator />
              <div className="flex justify-between gap-3">
                <span className="shrink-0 text-muted-foreground">초기 자본</span>
                <span className="tabular-nums">{formatKrw(request.capital.initialCash)}</span>
              </div>
              <Separator />
              <div className="flex justify-between gap-3">
                <span className="shrink-0 text-muted-foreground">종목별 최대 비중</span>
                <span>
                  {request.risk.maxPositionWeightPercent == null
                    ? "제한 없음"
                    : `${request.risk.maxPositionWeightPercent}%`}
                </span>
              </div>
              <Separator />
              <div className="flex justify-between gap-3">
                <span className="shrink-0 text-muted-foreground">비용</span>
                <span className="text-right text-xs">
                  {request.execution.commissionProfileId} / {request.execution.slippageProfileId}
                </span>
              </div>
              <Separator />
              <div className="flex justify-between gap-3">
                <span className="shrink-0 text-muted-foreground">파라미터</span>
                <span className="text-right font-mono text-xs">
                  {Object.entries(request.parameters)
                    .map(([k, v]) => `${k}=${String(v)}`)
                    .join(" ")}
                </span>
              </div>
            </div>
          ) : null}

          <Button
            className="h-11 w-full"
            disabled={!request || typeof request === "string" || submitMutation.isPending}
            onClick={() => {
              if (request && typeof request !== "string") {
                submitMutation.mutate({ body: request, reuseSource: reusingSourcePreview });
              }
            }}
          >
            {submitMutation.isPending ? "제출 중…" : "백테스트 실행"}
          </Button>
        </div>
      }
    />
  );
}
