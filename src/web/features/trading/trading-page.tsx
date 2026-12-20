import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { LoaderCircle, LockKeyhole } from "lucide-react";
import { Link, useLocation, useSearchParams } from "react-router";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { TargetModeBadge } from "@/components/strategy-track-tabs";
import { UniverseMarketSelect } from "@/components/universe-market-select";
import { api, ApiError } from "@/lib/api-client";
import {
  PAPER_TRADING_INITIAL_CASH_KRW,
  paperInitialCashSchema,
  tradingSetupSchema,
  type TradingArtifact,
  type TradingSetup,
  type TradingSnapshot,
} from "@shared/schemas/trading";
import type { RebalanceInterval } from "@shared/schemas/universe-rule";
import { DEFAULT_UNIVERSE_MARKETS } from "@shared/universe-markets";
import { ParamHint, SettingHint, StrategyHint } from "../backtests/param-hint";
import { extractStrategyParams } from "../backtests/param-specs";
import { UniverseStageEditor } from "../backtests/universe-stage-editor";
import { formatUniverseRuleSummary } from "../backtests/universe-summary";
import { PaperNavigation } from "../crypto/paper-navigation";
import { HoldingPriceDialog } from "./holding-price-dialog";
import { orderStatusLabel, tradingStatusLabel } from "./status-labels";
import { TradingEventsCard } from "./trading-events-section";
import {
  tradingKey,
  tradingPath,
  tradingPresetsKey,
  useTrading,
  useTradingArtifacts,
  useTradingPresets,
  useTradingSource,
} from "./api";

type Property = {
  type?: string;
  title?: string;
  default?: unknown;
  enum?: readonly (string | number | boolean)[];
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  minLength?: number;
  maxLength?: number;
  description?: string;
};

function properties(artifact: TradingArtifact | undefined): Record<string, Property> {
  const value = artifact?.parameterSchema.properties;
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, Property>)
    : {};
}

function defaults(artifact: TradingArtifact): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(properties(artifact))
      .filter(([, p]) => p.default !== undefined)
      .map(([key, p]) => [key, p.default]),
  );
}

function parameterError(
  artifact: TradingArtifact | undefined,
  params: Record<string, unknown>,
): string | null {
  if (!artifact) return "선택한 전략 버전을 찾을 수 없습니다.";
  const schema = properties(artifact);
  const required = Array.isArray(artifact.parameterSchema.required)
    ? artifact.parameterSchema.required
    : [];
  for (const [key, spec] of Object.entries(schema)) {
    const value = params[key];
    if (value === undefined && !required.includes(key)) continue;
    const label = spec.title ?? key;
    if (Array.isArray(spec.enum) && spec.enum.length > 0) {
      if (!spec.enum.some((option) => option === value)) {
        return `${label}: 허용된 선택지를 고르세요.`;
      }
    } else if (spec.type === "boolean") {
      if (typeof value !== "boolean") return `${label}: 참 또는 거짓을 선택하세요.`;
    } else if (spec.type === "number" || spec.type === "integer") {
      if (
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        (spec.type === "integer" && !Number.isInteger(value)) ||
        (spec.minimum !== undefined && value < spec.minimum) ||
        (spec.maximum !== undefined && value > spec.maximum) ||
        (spec.exclusiveMinimum !== undefined && value <= spec.exclusiveMinimum) ||
        (spec.exclusiveMaximum !== undefined && value >= spec.exclusiveMaximum)
      ) {
        return `${label}: 허용 범위의 숫자를 입력하세요.`;
      }
    } else if (spec.type === "string") {
      if (
        typeof value !== "string" ||
        (spec.minLength !== undefined && value.length < spec.minLength) ||
        (spec.maxLength !== undefined && value.length > spec.maxLength)
      ) {
        return `${label}: 올바른 문자열을 입력하세요.`;
      }
    } else {
      return `${label}: 지원하지 않는 파라미터 형식입니다.`;
    }
  }
  return null;
}

const baseSetup = (artifact: TradingArtifact): TradingSetup => {
  const parameters = defaults(artifact);
  const topN = parameters.topN;
  const maxPositions =
    typeof topN === "number" && Number.isInteger(topN) && topN > 0 && topN <= 200 ? topN : 10;
  return {
    strategyId: artifact.strategyId,
    artifactHash: artifact.artifactHash,
    parameters,
    universeRule: {
      markets: [...DEFAULT_UNIVERSE_MARKETS],
      stages: [{ criterion: "MARKET_CAP", direction: "HIGH", limit: Math.max(100, maxPositions) }],
      rebalanceInterval: { unit: "MONTH", value: 1 },
    },
    timeframe: "1d",
    budgetKrw: 10000000,
    maxPositions,
    maxPositionPercent: 100 / maxPositions,
    dailyLossLimitPercent: 3,
    maxOrderKrw: 1000000,
    maxSlippageBps: 50,
    randomSeed: 42,
    sourceJobId: null,
  };
};

const money = (v: number | null | undefined) => (v == null ? "—" : `${v.toLocaleString()}원`);
const date = (v: number | null) => (v === null ? "—" : new Date(v).toLocaleString());
const numericFields = [
  ["budgetKrw", "운용 예산 (원)"],
  ["maxPositions", "최대 보유 종목"],
  ["maxPositionPercent", "종목당 최대 비중 (%)"],
  ["dailyLossLimitPercent", "일일 손실 한도 (%)"],
  ["maxOrderKrw", "최대 주문 금액 (원, 1억원 미만)"],
  ["maxSlippageBps", "최대 슬리피지 (bps)"],
  ["randomSeed", "난수 시드"],
] as const;

function ParameterFields({
  artifact,
  value,
  onChange,
  disabled = false,
}: {
  artifact: TradingArtifact | undefined;
  value: Record<string, unknown>;
  onChange: (v: Record<string, unknown>) => void;
  disabled?: boolean;
}) {
  const specByKey = new Map(
    extractStrategyParams(artifact?.parameterSchema).map((spec) => [spec.key, spec]),
  );
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {Object.entries(properties(artifact)).map(([key, spec]) => {
        const paramSpec = specByKey.get(key);
        return (
          <div className="space-y-1" key={key}>
            <div className="flex items-center gap-1">
              <Label htmlFor={`param-${key}`}>{spec.title ?? key}</Label>
              {paramSpec ? <ParamHint spec={paramSpec} /> : null}
            </div>
            {Array.isArray(spec.enum) && spec.enum.length > 0 ? (
              <Select
                disabled={disabled}
                value={value[key] === undefined ? "" : String(value[key])}
                onValueChange={(next) => {
                  const matched = spec.enum!.find((option) => String(option) === next);
                  onChange({ ...value, [key]: matched });
                }}
              >
                <SelectTrigger id={`param-${key}`} className="w-full">
                  <SelectValue placeholder="선택하세요" />
                </SelectTrigger>
                <SelectContent>
                  {spec.enum.map((option) => {
                    const optionValue = String(option);
                    return (
                      <SelectItem key={optionValue} value={optionValue}>
                        {typeof option === "boolean" ? (option ? "사용" : "사용 안 함") : optionValue}
                      </SelectItem>
                    );
                  })}
                </SelectContent>
              </Select>
            ) : spec.type === "boolean" ? (
              <div className="flex h-9 items-center gap-2 rounded-md border border-input px-3">
                <Checkbox
                  disabled={disabled}
                  id={`param-${key}`}
                  checked={value[key] === true}
                  onCheckedChange={(checked) => onChange({ ...value, [key]: checked === true })}
                />
                <label htmlFor={`param-${key}`} className="cursor-pointer select-none text-sm">
                  {value[key] === true ? "사용" : "사용 안 함"}
                </label>
              </div>
            ) : spec.type === "string" ? (
              <Input
                disabled={disabled}
                id={`param-${key}`}
                type="text"
                value={typeof value[key] === "string" ? value[key] : ""}
                onChange={(e) =>
                  onChange({
                    ...value,
                    [key]: e.target.value === "" ? undefined : e.target.value,
                  })
                }
              />
            ) : (
              <Input
                disabled={disabled}
                id={`param-${key}`}
                type="number"
                step={spec.type === "integer" ? 1 : "any"}
                value={
                  typeof value[key] === "number" && Number.isFinite(value[key])
                    ? String(value[key])
                    : ""
                }
                onChange={(e) =>
                  onChange({
                    ...value,
                    [key]: e.target.value === "" ? undefined : Number(e.target.value),
                  })
                }
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

export function TradingPage() {
  const [search, setSearch] = useSearchParams();
  const location = useLocation();
  const sourceId = search.get("sourceJobId");
  const presetId = search.get("presetId");
  const state = location.state as { tradingRequestId?: string } | null;
  const requestId = state?.tradingRequestId ?? null;
  const autoOpen = search.get("settings") === "open";

  return (
    <div className="space-y-4">
      <PaperNavigation mode="daily" />
      <TradingSession
        key={JSON.stringify([sourceId, presetId, requestId])}
        sourceId={sourceId}
        presetId={presetId}
        requestId={requestId}
        autoOpen={autoOpen}
        selectPreset={(id, options) =>
          setSearch(
            id === null ? {} : { presetId: id, ...(options?.open ? { settings: "open" } : {}) },
            { replace: options?.replace },
          )
        }
        clearAutoOpen={() => setSearch(presetId ? { presetId } : {}, { replace: true })}
      />
    </div>
  );
}

function TradingSession({
  sourceId,
  presetId,
  requestId,
  autoOpen,
  selectPreset,
  clearAutoOpen,
}: {
  sourceId: string | null;
  presetId: string | null;
  requestId: string | null;
  autoOpen: boolean;
  selectPreset: (id: string | null, options?: { open?: boolean; replace?: boolean }) => void;
  clearAutoOpen: () => void;
}) {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const presets = useTradingPresets();
  const trackPresets = presets.data?.presets ?? [];
  const selectedId =
    presetId && trackPresets.some((preset) => preset.id === presetId)
      ? presetId
      : (trackPresets[0]?.id ?? null);
  const hasSelection = selectedId !== null;
  const snapshot = useTrading(selectedId);

  useEffect(() => {
    if (!presets.data || presets.isFetching || sourceId || requestId) return;
    if (presetId && !trackPresets.some((preset) => preset.id === presetId)) {
      selectPreset(trackPresets[0]?.id ?? null, { replace: true });
    } else if (!presetId && trackPresets[0]) {
      selectPreset(trackPresets[0].id, { replace: true });
    }
  }, [presetId, sourceId, requestId, presets.data, presets.isFetching, trackPresets, selectPreset]);

  const artifacts = useTradingArtifacts();
  const source = useTradingSource(sourceId);

  const client = useQueryClient();
  const createRequestId = useRef<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState("");
  const [draft, setDraft] = useState<TradingSetup | null>(null);
  const [initialCashKrw, setInitialCashKrw] = useState(PAPER_TRADING_INITIAL_CASH_KRW);
  const [initialized, setInitialized] = useState<string | null>(null);
  const [draftRevision, setDraftRevision] = useState<number | null>(null);
  const [dialogRevision, setDialogRevision] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<"remove" | "version" | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const handoffStarted = useRef(false);
  const [handoffError, setHandoffError] = useState<string | null>(null);
  const [toggleMode, setToggleMode] = useState<"on" | "off" | null>(null);
  const [holding, setHolding] = useState<{ symbol: string; name: string } | null>(null);
  const [versionParams, setVersionParams] = useState<Record<string, unknown>>({});

  const data = snapshot.data;
  const deployment = hasSelection ? data?.deployment ?? null : null;
  const list = artifacts.data?.strategies ?? [];
  const artifact = list.find(
    (a) => a.strategyId === draft?.strategyId && a.artifactHash === draft.artifactHash,
  );
  const latest = list.find((a) => a.strategyId === deployment?.strategyId && a.latest);
  const inactive = !deployment || deployment.status === "INACTIVE";
  const preparation = data?.dataPreparation;
  const preparing = preparation?.status === "RUNNING";
  const toggleJob = data?.toggleJob;
  const toggling = toggleJob?.status === "RUNNING";
  const enabling = toggling && toggleJob.action === "activate";
  const nextToggleMode = inactive && !enabling ? "on" : "off";
  const contextKey = deployment ? `deployment:${deployment.id}` : sourceId ? `source:${sourceId}` : "new";
  const contextChanged = initialized !== null && initialized !== contextKey;
  const hasOpenPositions = (data?.positions.length ?? 0) > 0;
  const canChangeTarget = creating || (inactive && !toggling && !hasOpenPositions);

  const openSettings = () => {
    if (!data || !artifacts.data) return;
    setCreating(false);
    setTitle(deployment?.title ?? "");
    if (deployment) {
      const parsed = tradingSetupSchema.safeParse(
        Object.fromEntries(
          Object.keys(tradingSetupSchema.shape).map((k) => [
            k,
            deployment[k as keyof typeof deployment],
          ]),
        ),
      );
      setDraft(parsed.success ? parsed.data : null);
    } else if (sourceId) {
      setDraft(source.data?.setup ?? null);
    } else {
      const first = list.find((a) => a.latest);
      setDraft(first ? baseSetup(first) : null);
    }
    setInitialCashKrw(data.paperCapital?.initialCashKrw ?? PAPER_TRADING_INITIAL_CASH_KRW);
    setDraftRevision(data.revision);
    setInitialized(contextKey);
    setError(null);
    setSettingsOpen(true);
  };

  const openNew = () => {
    createRequestId.current = crypto.randomUUID();
    setCreating(true);
    setError(null);
    setDraftRevision(0);
    setInitialized(contextKey);
    const first = list.find((a) => a.latest);
    const nextDraft = sourceId && source.data?.setup ? source.data.setup : first ? baseSetup(first) : null;
    setDraft(nextDraft);
    setTitle("");
    setInitialCashKrw(nextDraft?.budgetKrw ?? PAPER_TRADING_INITIAL_CASH_KRW);
    setSettingsOpen(true);
  };

  const handoff = async () => {
    if (!requestId || handoffStarted.current || !source.data?.setup) return;
    handoffStarted.current = true;
    setHandoffError(null);
    try {
      const body = {
        ...source.data.setup,
        initialCashKrw: source.data.setup.budgetKrw,
        expectedRevision: 0,
        requestId,
      };
      const result = await api<{ id: string; snapshot: TradingSnapshot }>(
        "/trading/presets",
        { method: "POST", body: JSON.stringify(body) },
      );
      client.setQueryData(tradingKey(result.id), result.snapshot);
      void client.invalidateQueries({ queryKey: tradingPresetsKey });
      if (mounted.current) selectPreset(result.id, { open: true, replace: true });
    } catch (e) {
      handoffStarted.current = false;
      if (mounted.current) setHandoffError(e instanceof Error ? e.message : "모의투자를 만들지 못했습니다.");
    }
  };

  useEffect(() => {
    if (requestId && sourceId && source.data?.setup) {
      void handoff();
    }
  }, [requestId, sourceId, source.data?.setup]);

  useEffect(() => {
    if (autoOpen && hasSelection && data && !!artifacts.data) {
      openSettings();
      clearAutoOpen();
    }
  }, [autoOpen, hasSelection, data, artifacts.data]);

  // URL에 ?sourceJobId=가 있고 requestId 없이 직접 열었을 때 생성 모달을 연다.
  const sourceModalOpened = useRef(false);
  useEffect(() => {
    if (requestId || sourceModalOpened.current) return;
    if (sourceId && source.data?.setup && artifacts.data) {
      sourceModalOpened.current = true;
      openNew();
    }
  }, [requestId, sourceId, source.data?.setup, artifacts.data]);

  const write = useMutation({
    mutationFn: async ({
      path,
      method,
      body,
      create,
    }: {
      path: string;
      method: string;
      body: unknown;
      create?: boolean;
    }) =>
      create
        ? api<{ id: string; snapshot: TradingSnapshot }>(path, {
            method,
            body: JSON.stringify(body),
          })
        : api<TradingSnapshot>(tradingPath(path, selectedId), {
            method,
            body: JSON.stringify(body),
            headers:
              path === "/trading/activate" || path === "/trading/deactivate"
                ? { Prefer: "respond-async" }
                : undefined,
          }),
    onSuccess: async (result, variables) => {
      if (variables.create) {
        const created = result as { id: string; snapshot: TradingSnapshot };
        client.setQueryData(tradingKey(created.id), created.snapshot);
        void client.invalidateQueries({ queryKey: tradingPresetsKey });
        void client.invalidateQueries({ queryKey: tradingKey(null), exact: true });
        setSettingsOpen(false);
        setCreating(false);
        if (mounted.current) selectPreset(created.id);
        return;
      }
      if (variables.path === "/trading/activate" || variables.path === "/trading/deactivate") {
        void client.invalidateQueries({ queryKey: ["jobs"] });
      }
      if (variables.path === "/trading/strategy" && variables.method === "DELETE") {
        const remaining = trackPresets.find((preset) => preset.id !== selectedId);
        await client.invalidateQueries({ queryKey: tradingPresetsKey });
        setDialog(null);
        if (mounted.current) selectPreset(remaining?.id ?? null, { replace: true });
        void client.invalidateQueries({ queryKey: tradingKey(null), exact: true });
        return;
      }
      await client.cancelQueries({ queryKey: tradingKey(selectedId), exact: true });
      client.setQueryData(tradingKey(selectedId), result as TradingSnapshot);
      void client.invalidateQueries({ queryKey: tradingPresetsKey });
      void client.invalidateQueries({ queryKey: tradingKey(null), exact: true });
      if (["/trading/strategy", "/trading/version"].includes(variables.path)) {
        setInitialized(null);
      }
      setError(null);
      setDialog(null);
      setToggleMode(null);
      if (["/trading/strategy", "/trading/title"].includes(variables.path)) {
        setSettingsOpen(false);
      }
    },
    onError: (e) => {
      setError(e instanceof Error ? e.message : "요청에 실패했습니다.");
      if (e instanceof ApiError && e.status === 409) {
        setError(`${e.message} 최신 상태를 다시 불러왔습니다. 내용을 확인한 뒤 다시 시도하세요.`);
        void client.invalidateQueries({ queryKey: tradingKey(selectedId) });
      }
    },
  });

  const submit = (path: string, method: string, body: object, create = false) => {
    if (write.isPending) return;
    if (!create && !data) return;
    write.mutate({ path, method, body, create });
  };

  const validation = draft ? tradingSetupSchema.safeParse(draft) : null;
  const paramError = draft ? parameterError(artifact, draft.parameters) : null;

  const save = () => {
    if (!draft || contextChanged || (!creating && (!inactive || toggling))) return;
    const canEditCapital = creating || Boolean(data?.paperCapital?.canEdit);
    const capitalValidation = canEditCapital
      ? paperInitialCashSchema.safeParse(initialCashKrw)
      : null;
    if (!validation?.success || paramError || (capitalValidation && !capitalValidation.success)) {
      setError(
        (capitalValidation && !capitalValidation.success
          ? "초기 모의자금은 10,000원 이상 1조원 이하의 정수로 입력하세요."
          : null) ??
          paramError ??
          validation?.error?.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join(", ") ??
          "설정을 확인하세요.",
      );
      return;
    }
    const body = {
      ...validation.data,
      title: title.trim() || undefined,
      ...(canEditCapital ? { initialCashKrw } : {}),
      ...(creating ? { requestId: createRequestId.current ?? crypto.randomUUID() } : {}),
      expectedRevision: creating ? 0 : (draftRevision ?? data!.revision),
    };
    submit(
      creating ? "/trading/presets" : "/trading/strategy",
      creating || !deployment ? "POST" : "PUT",
      body,
      creating,
    );
  };

  const setField = <K extends keyof TradingSetup>(key: K, value: TradingSetup[K]) =>
    setDraft((old) => (old ? { ...old, [key]: value } : old));

  const accountSelector = (
    <div className="flex flex-wrap items-center gap-2">
      <Label htmlFor="trading-preset">모의투자 선택</Label>
      <select
        id="trading-preset"
        className="max-w-full rounded-md border bg-background px-3 py-2 text-sm"
        value={selectedId ?? ""}
        disabled={write.isPending || trackPresets.length === 0}
        onChange={(event) => selectPreset(event.target.value)}
      >
        {trackPresets.length === 0 ? <option value="">선택할 모의투자 없음</option> : null}
        {trackPresets.map((preset) => (
          <option key={preset.id} value={preset.id}>
            {preset.title}
          </option>
        ))}
      </select>
      <Button
        variant="outline"
        disabled={write.isPending || !artifacts.data}
        onClick={openNew}
      >
        새 모의투자
      </Button>
    </div>
  );

  if (requestId) {
    const sourceFailed = sourceId
      ? source.isError || (source.isSuccess && !source.data?.setup)
      : true;
    return (
      <div className="space-y-3">
        {handoffError ? (
          <Alert variant="destructive" role="alert">
            <AlertDescription>
              {handoffError}{" "}
              <Button variant="outline" size="sm" onClick={() => void handoff()}>
                다시 시도
              </Button>
            </AlertDescription>
          </Alert>
        ) : sourceFailed ? (
          <Alert variant="destructive" role="alert">
            <AlertDescription>
              {source.data?.error ?? "완료된 백테스트 설정을 불러오지 못했습니다."}{" "}
              <Button
                variant="outline"
                size="sm"
                onClick={() => void source.refetch()}
              >
                다시 시도
              </Button>
            </AlertDescription>
          </Alert>
        ) : (
          <p role="status">백테스트 설정으로 모의투자를 준비하는 중…</p>
        )}
      </div>
    );
  }

  const fieldsDisabled = write.isPending || (!creating && (!inactive || toggling));
  const renameOnly = !creating && !inactive && deployment !== null;
  const savedTitle = deployment?.title ?? "";

  return (
    <div className="space-y-4">
      {accountSelector}
      {presets.error ? (
        <Alert variant="destructive">
          <AlertDescription>모의투자 목록을 불러오지 못했습니다.</AlertDescription>
        </Alert>
      ) : null}
      {hasSelection && snapshot.error ? (
        <Alert variant="destructive">
          <AlertDescription>최신 상태를 불러오지 못했습니다.</AlertDescription>
        </Alert>
      ) : null}
      {presets.data && trackPresets.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          등록된 주식 일봉 모의투자가 없습니다. 새 모의투자를 만들어 주세요.
        </p>
      ) : null}
      {hasSelection && !data ? (
        <p role="status" className="text-sm text-muted-foreground">
          불러오는 중…
        </p>
      ) : null}

      {hasSelection && data ? (
        <>
          <Card>
            <CardHeader>
              <CardTitle>모의투자 현황</CardTitle>
              {data.broker.selectedAccountId ? (
                <CardDescription>
                  모의계좌 · {data.broker.selectedAccountId}
                </CardDescription>
              ) : null}
            </CardHeader>
            <CardContent className="space-y-2 text-sm">
              <p>
                초기 모의자금 {money(data.paperCapital?.initialCashKrw)} · 최신 시세로 모의 체결하며
                수수료와 세금이 적용됩니다.
              </p>
              <p>
                주문 가능 {money(data.account?.cashBuyingPower)} · 보유 평가액{" "}
                {money(data.account?.marketValue)} · 평가손익 {money(data.account?.unrealizedPnl)} ·
                총 손익 {money(data.performance?.totalPnl)} · 추정 수익률{" "}
                {data.performance?.returnPercent == null
                  ? "—"
                  : `${data.performance.returnPercent.toFixed(2)}%`}
              </p>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <div className="flex flex-wrap items-center gap-2">
                <CardTitle>모의투자 운용</CardTitle>
                <TargetModeBadge track="daily" />
              </div>
              <CardDescription>
                {deployment
                  ? `${deployment.name} · v${deployment.version} · ${tradingStatusLabel[deployment.status]} · ${formatUniverseRuleSummary(deployment.universeRule)}${preparation ? "" : ` · ${deployment.activity}`}`
                  : "등록된 모의투자가 없습니다."}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              {preparation ? (
                <Alert
                  variant={preparation.status === "FAILED" ? "destructive" : "default"}
                  role={preparation.status === "FAILED" ? "alert" : "status"}
                >
                  <AlertDescription className="flex min-w-0 items-start gap-2">
                    {preparing ? (
                      <LoaderCircle
                        aria-hidden="true"
                        className="mt-0.5 size-4 shrink-0 animate-spin"
                      />
                    ) : null}
                    <span className="min-w-0 break-words">
                      <strong>
                        {preparing
                          ? "데이터 준비 중"
                          : preparation.status === "READY"
                            ? "데이터 준비 완료"
                            : "데이터 준비 실패"}
                      </strong>{" "}
                      · {preparation.message}
                      {preparation.status === "READY"
                        ? " 자동 매매를 켜려면 직접 ON을 선택하세요."
                        : null}
                    </span>
                  </AlertDescription>
                </Alert>
              ) : null}
              {toggleJob &&
              (toggling || toggleJob.status === "FAILED" || toggleJob.status === "INTERRUPTED") ? (
                <p role={toggling ? "status" : "alert"} className="text-sm">
                  {toggleJob.message}{" "}
                  <Button variant="link" asChild>
                    <Link to="/jobs">작업 목록</Link>
                  </Button>
                </p>
              ) : null}
              {deployment?.lastError &&
              deployment.lastError !== preparation?.message &&
              deployment.lastError !== toggleJob?.message ? (
                <p role="alert" className="break-words text-sm text-destructive">
                  {deployment.lastError}
                </p>
              ) : null}
              {error && !settingsOpen && !dialog && !toggleMode ? (
                <Alert variant="destructive" role="alert">
                  <AlertDescription className="break-words">{error}</AlertDescription>
                </Alert>
              ) : null}
              {data.blockers.map((b) => (
                <p key={b} className="text-sm text-destructive">
                  {b}
                </p>
              ))}
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="outline"
                  disabled={!artifacts.data}
                  onClick={openSettings}
                >
                  {!inactive ? <LockKeyhole aria-hidden="true" /> : null}
                  모의투자 설정
                </Button>
                {deployment ? (
                  <>
                    <Button
                      aria-pressed={deployment.status === "ACTIVE"}
                      className={
                        deployment.status === "ACTIVE"
                          ? "bg-emerald-100 text-emerald-900 hover:bg-emerald-200 dark:bg-emerald-950 dark:text-emerald-100 dark:hover:bg-emerald-900"
                          : "bg-amber-100 text-amber-900 hover:bg-amber-200 dark:bg-amber-950 dark:text-amber-100 dark:hover:bg-amber-900"
                      }
                      disabled={
                        write.isPending ||
                        (toggling && !enabling) ||
                        deployment.status === "STOPPING"
                      }
                      onClick={() => {
                        setError(null);
                        setDialogRevision(data.revision);
                        setToggleMode(nextToggleMode);
                      }}
                    >
                      {enabling
                        ? "자동 매매 켜기 취소"
                        : deployment.status === "ACTIVE"
                          ? "자동 매매 ON"
                          : "자동 매매 OFF"}
                    </Button>
                    {inactive ? (
                      <Button
                        variant="outline"
                        disabled={write.isPending || preparing || toggling}
                        onClick={() => {
                          setError(null);
                          submit("/trading/prepare", "POST", { expectedRevision: data.revision });
                        }}
                      >
                        {preparing
                          ? "데이터 준비 중"
                          : preparation?.status === "FAILED"
                            ? "데이터 복구 재시도"
                            : "데이터 확인·복구"}
                      </Button>
                    ) : null}
                    <Button
                      variant="outline"
                      disabled={
                        !inactive ||
                        toggling ||
                        write.isPending ||
                        !latest ||
                        latest.artifactHash === deployment.artifactHash
                      }
                      onClick={() => {
                        if (latest) {
                          setVersionParams({
                            ...defaults(latest),
                            ...Object.fromEntries(
                              Object.entries(deployment.parameters).filter(
                                ([key]) => key in properties(latest),
                              ),
                            ),
                          });
                        }
                        setError(null);
                        setDialogRevision(data.revision);
                        setDialog("version");
                      }}
                    >
                      전략 버전 업데이트
                    </Button>
                    <Button
                      variant="outline"
                      disabled={!inactive || toggling || write.isPending}
                      onClick={() => {
                        setError(null);
                        setDialogRevision(data.revision);
                        setDialog("remove");
                      }}
                    >
                      모의투자 삭제
                    </Button>
                  </>
                ) : null}
              </div>
              <p className="text-sm text-muted-foreground">
                {!inactive
                  ? "설정 수정, 수동 버전 업데이트 및 삭제는 자동 매매를 끈 후 가능합니다."
                  : "자동 매매가 꺼져 있으면 매수, 매도 및 손절이 실행되지 않습니다."}
              </p>
              {deployment ? (
                <p className="text-sm text-muted-foreground">
                  호환되는 전략 버전은 활성화할 때와 다음 실행 전에 자동 적용됩니다.
                </p>
              ) : null}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>보유 종목</CardTitle>
              <CardDescription>
                전략에 속하지 않은 보유 종목은 수동 관리합니다. 전략에 자동 편입되지 않습니다.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      {["종목", "관리", "수량", "현재가", "평가액", "평가손익"].map((x) => (
                        <TableHead key={x}>{x}</TableHead>
                      ))}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {data.positions.map((p) => (
                      <TableRow key={p.symbol}>
                        <TableCell>
                          <Button
                            variant="link"
                            className="h-auto p-0"
                            onClick={() => setHolding({ symbol: p.symbol, name: p.name })}
                          >
                            {p.name} ({p.symbol})
                          </Button>
                        </TableCell>
                        <TableCell>{p.deploymentId ? "전략" : "수동"}</TableCell>
                        <TableCell>{p.quantity}</TableCell>
                        <TableCell>{money(p.price)}</TableCell>
                        <TableCell>{money(p.marketValue)}</TableCell>
                        <TableCell>{money(p.unrealizedPnl)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
              {data.positions.length === 0 ? (
                <p className="mt-2 text-sm text-muted-foreground">표시할 보유 종목이 없습니다.</p>
              ) : null}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>주문 내역</CardTitle>
            </CardHeader>
            <CardContent>
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      {[
                        "시간",
                        "종목",
                        "방향",
                        "수량 / 체결",
                        "주문가 / 평균 체결가",
                        "상태",
                        "사유",
                      ].map((x) => (
                        <TableHead key={x}>{x}</TableHead>
                      ))}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {data.orders.map((o) => (
                      <TableRow key={o.id}>
                        <TableCell>{date(o.createdAtMs)}</TableCell>
                        <TableCell>{o.symbol}</TableCell>
                        <TableCell>{o.side === "BUY" ? "매수" : "매도"}</TableCell>
                        <TableCell>
                          {o.quantity} / {o.filledQuantity}
                        </TableCell>
                        <TableCell>
                          {money(o.price)} /{" "}
                          {o.averageFillPrice == null ? "—" : money(o.averageFillPrice)}
                        </TableCell>
                        <TableCell>{orderStatusLabel[o.status]}</TableCell>
                        <TableCell>
                          {o.reason}
                          {o.error ? ` · ${o.error}` : ""}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
              {data.orders.length === 0 ? (
                <p className="mt-2 text-sm text-muted-foreground">주문 내역이 없습니다.</p>
              ) : null}
            </CardContent>
          </Card>

          <TradingEventsCard
            presetId={presetId}
            events={data.events}
            counts={data.eventCounts}
          />
        </>
      ) : null}

      {artifacts.error ? (
        <Alert variant="destructive">
          <AlertDescription>전략 버전 목록을 불러오지 못했습니다.</AlertDescription>
        </Alert>
      ) : null}

      {/* 모의투자 설정 다이얼로그 */}
      <Dialog
        open={settingsOpen}
        onOpenChange={(open) => {
          setSettingsOpen(open);
          if (!open) setCreating(false);
        }}
      >
        <DialogContent className="flex max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] min-w-0 flex-col gap-0 overflow-hidden p-0 sm:max-w-6xl">
          <DialogHeader className="shrink-0 border-b px-5 py-4 pr-12 lg:px-7">
            <div className="flex flex-wrap items-center gap-2">
              <DialogTitle className="text-lg font-semibold">
                {creating ? "새 모의투자 설정" : "모의투자 설정"}
              </DialogTitle>
              <TargetModeBadge track="daily" />
            </div>
          </DialogHeader>
          <div className="min-h-0 min-w-0 space-y-5 overflow-y-auto overscroll-contain px-5 py-5 lg:px-7">
            <div className="grid gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] lg:items-start lg:gap-8">
              <DialogDescription className="leading-relaxed break-keep">
                일봉 전략은 거래일 09:00~09:10(KST)에 전일 확정 봉으로 판단합니다. 저장과 자동 매매 활성화는 별도 단계이며, 손실 한도는 주문 중지 기준입니다.
              </DialogDescription>
              <div className="min-w-0 space-y-2">
                <Label htmlFor="preset-title">모의투자 이름 (선택)</Label>
                <Input
                  id="preset-title"
                  maxLength={100}
                  value={title}
                  placeholder={artifact?.name ?? "전략 이름"}
                  disabled={write.isPending}
                  onChange={(e) => setTitle(e.target.value)}
                />
              </div>
            </div>

            {draft ? (
              <fieldset
                disabled={fieldsDisabled}
                className="grid min-w-0 gap-6 border-t pt-5 lg:grid-cols-2 lg:gap-8"
              >
                <section className="min-w-0 space-y-4">
                  <div className="space-y-3">
                    <h3 className="font-semibold">1. 전략 및 파라미터</h3>
                    <div className="space-y-2">
                      <div className="flex items-center gap-1">
                        <Label htmlFor="trading-strategy">전략 및 버전</Label>
                        {artifact ? (
                          <StrategyHint name={artifact.name} description={artifact.description} />
                        ) : null}
                      </div>
                      {!canChangeTarget ? (
                        <p className="break-all text-sm">
                          {artifact
                            ? `${artifact.name} · v${artifact.version}`
                            : `${draft.strategyId} · ${draft.artifactHash}`}
                        </p>
                      ) : (
                        <Select
                          disabled={fieldsDisabled}
                          value={`${draft.strategyId}:${draft.artifactHash}`}
                          onValueChange={(key) => {
                            const selected = list.find(
                              (a) => `${a.strategyId}:${a.artifactHash}` === key,
                            );
                            if (selected) {
                              setDraft((prev) =>
                                prev
                                  ? {
                                      ...prev,
                                      strategyId: selected.strategyId,
                                      artifactHash: selected.artifactHash,
                                      parameters: defaults(selected),
                                      sourceJobId: null,
                                    }
                                  : baseSetup(selected),
                              );
                            }
                          }}
                        >
                          <SelectTrigger id="trading-strategy" className="max-w-full">
                            <SelectValue placeholder="전략 선택" />
                          </SelectTrigger>
                          <SelectContent>
                            {list
                              .filter((a) => a.latest || a.artifactHash === draft.artifactHash)
                              .map((a) => (
                                <SelectItem
                                  key={`${a.strategyId}:${a.artifactHash}`}
                                  value={`${a.strategyId}:${a.artifactHash}`}
                                >
                                  {a.name} · v{a.version}
                                </SelectItem>
                              ))}
                          </SelectContent>
                        </Select>
                      )}
                      {!creating && !canChangeTarget ? (
                        <p className="text-xs text-muted-foreground">
                          보유 종목이 없을 때만 전략을 변경할 수 있습니다.
                        </p>
                      ) : null}
                      {!artifact ? (
                        <p role="alert" className="text-sm text-destructive">
                          원본의 정확한 전략 버전을 찾을 수 없습니다.
                        </p>
                      ) : null}
                    </div>
                    <ParameterFields
                      disabled={fieldsDisabled}
                      artifact={artifact}
                      value={draft.parameters}
                      onChange={(v) => setField("parameters", v)}
                    />
                  </div>

                  <div className="space-y-3 border-t pt-4">
                    <div className="flex items-center gap-2">
                      <h3 className="font-semibold">2. 투자 대상</h3>
                      <TargetModeBadge track="daily" />
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="trading-universe-market">유니버스 시장</Label>
                      <UniverseMarketSelect
                        id="trading-universe-market"
                        disabled={fieldsDisabled}
                        value={draft.universeRule.markets}
                        onChange={(markets) =>
                          setField("universeRule", { ...draft.universeRule, markets })
                        }
                      />
                      {fieldsDisabled ? (
                        <p className="break-words text-sm">
                          {formatUniverseRuleSummary(draft.universeRule)}
                        </p>
                      ) : (
                        <UniverseStageEditor
                          stages={draft.universeRule.stages}
                          onChange={(stages) =>
                            setField("universeRule", { ...draft.universeRule, stages })
                          }
                        />
                      )}
                    </div>
                    <div className="space-y-2">
                      <div className="flex items-center gap-1">
                        <Label htmlFor="trading-rebalance-value">리밸런스 주기</Label>
                        <SettingHint settingKey="rebalanceInterval" label="리밸런스 주기" />
                      </div>
                      <div className="flex gap-2">
                        <Input
                          id="trading-rebalance-value"
                          className="w-24"
                          type="number"
                          min={1}
                          value={draft.universeRule.rebalanceInterval.value}
                          disabled={["NONE", "YEAR"].includes(
                            draft.universeRule.rebalanceInterval.unit,
                          )}
                          onChange={(e) =>
                            setField("universeRule", {
                              ...draft.universeRule,
                              rebalanceInterval: {
                                ...draft.universeRule.rebalanceInterval,
                                value: Number(e.target.value),
                              } as RebalanceInterval,
                            })
                          }
                        />
                        <Select
                          disabled={fieldsDisabled}
                          value={draft.universeRule.rebalanceInterval.unit}
                          onValueChange={(unit) =>
                            setField("universeRule", {
                              ...draft.universeRule,
                              rebalanceInterval: { unit, value: 1 } as RebalanceInterval,
                            })
                          }
                        >
                          <SelectTrigger aria-label="리밸런스 주기 단위">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {[
                              ["NONE", "안 함"],
                              ["DAY", "일"],
                              ["WEEK", "주"],
                              ["MONTH", "개월"],
                              ["YEAR", "년"],
                            ].map(([v, label]) => (
                              <SelectItem key={v} value={v!}>
                                {label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    </div>
                  </div>
                </section>

                <section className="min-w-0 space-y-4 border-t pt-5 lg:border-t-0 lg:border-l lg:pt-0 lg:pl-8">
                  <h3 className="font-semibold">3. 자금 · 체결 및 리스크</h3>
                  <div className="space-y-2">
                    <div className="flex items-center gap-1">
                      <Label htmlFor="initialCashKrw">초기 모의자금 (원)</Label>
                      <SettingHint settingKey="initialCashKrw" label="초기 모의자금" />
                    </div>
                    <Input
                      id="initialCashKrw"
                      type="number"
                      min={10000}
                      max={1000000000000}
                      step={1}
                      disabled={fieldsDisabled || (!creating && !data?.paperCapital?.canEdit)}
                      value={Number.isFinite(initialCashKrw) ? initialCashKrw : ""}
                      onChange={(e) =>
                        setInitialCashKrw(e.target.value === "" ? NaN : Number(e.target.value))
                      }
                    />
                    <p className="text-xs break-keep text-muted-foreground">
                      초기 모의자금은 모의투자 전체의 시작 자금이며, 운용 예산은 전략의 별도 사용
                      한도입니다.{" "}
                      {!creating && !inactive
                        ? "자동매매 OFF 상태에서 변경할 수 있습니다."
                        : !creating && data?.paperCapital && !data.paperCapital.canEdit
                          ? "진행 중인 주문이 있거나 첫 체결 이후에는 초기 모의자금을 변경할 수 없습니다."
                          : null}
                    </p>
                  </div>
                  <div className="grid gap-3 sm:grid-cols-2">
                    {numericFields.map(([key, label]) => (
                      <div className="min-w-0 space-y-2" key={key}>
                        <div className="flex items-center gap-1">
                          <Label htmlFor={key}>{label}</Label>
                          <SettingHint settingKey={key} label={label} />
                        </div>
                        <Input
                          id={key}
                          type="number"
                          step="any"
                          value={Number.isFinite(draft[key]) ? draft[key] : ""}
                          onChange={(e) =>
                            setField(key, e.target.value === "" ? NaN : Number(e.target.value))
                          }
                        />
                      </div>
                    ))}
                  </div>
                </section>
              </fieldset>
            ) : (
              <p className="text-sm text-muted-foreground">설정을 불러올 수 없습니다.</p>
            )}
          </div>

          {error || contextChanged ? (
            <Alert
              variant="destructive"
              role="alert"
              className="max-h-[25dvh] shrink-0 overflow-y-auto rounded-none"
            >
              <AlertDescription>
                {error ??
                  "등록된 모의투자가 다른 화면에서 변경되었습니다. 최신 설정을 불러온 뒤 다시 저장해 주세요."}
                {!creating ? (
                  <Button
                    variant="outline"
                    size="sm"
                    className="ml-2"
                    disabled={snapshot.isFetching || snapshot.isError}
                    onClick={openSettings}
                  >
                    최신 설정 불러오기
                  </Button>
                ) : null}
              </AlertDescription>
            </Alert>
          ) : null}

          <DialogFooter className="mx-0 mb-0 shrink-0 flex-row justify-end gap-2 border-t px-5 py-3 lg:px-7">
            {renameOnly && deployment ? (
              <Button
                className="flex-1 sm:flex-none"
                disabled={write.isPending || contextChanged || title.trim() === savedTitle}
                onClick={() =>
                  submit("/trading/title", "PATCH", {
                    deploymentId: deployment.id,
                    expectedRevision: draftRevision,
                    expectedTitle: savedTitle,
                    title: title.trim(),
                  })
                }
              >
                이름 저장
              </Button>
            ) : (
              <Button
                type="button"
                className="flex-1 sm:flex-none"
                disabled={contextChanged || fieldsDisabled || !artifact}
                onClick={save}
              >
                설정 저장
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <HoldingPriceDialog holding={holding} onClose={() => setHolding(null)} />

      {/* 자동 매매 ON/OFF 확인 */}
      <AlertDialog
        open={toggleMode !== null}
        onOpenChange={(open) => {
          if (!open) setToggleMode(null);
        }}
      >
        <AlertDialogContent
          className={
            toggleMode === "on"
              ? "bg-emerald-50 dark:bg-emerald-950"
              : "bg-amber-50 dark:bg-amber-950"
          }
        >
          <AlertDialogTitle className="text-lg font-semibold">
            {toggleMode === "on" ? "자동 매매를 켤까요?" : "자동 매매를 끌까요?"}
          </AlertDialogTitle>
          <AlertDialogDescription className="text-sm text-muted-foreground">
            {toggleMode === "on"
              ? "저장된 설정으로 모의 자동 매매를 시작합니다. 필요한 데이터 준비와 검증을 마친 뒤 바로 자동 매매가 켜집니다."
              : deployment?.status === "ERROR"
                ? "오류 상태를 정리하고 자동 매매를 완전히 끕니다. 보유 종목은 자동으로 매도하지 않습니다."
                : "자동 매매를 중지합니다. 보유 종목은 자동으로 매도하지 않습니다."}
          </AlertDialogDescription>
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
          <div className="flex justify-end gap-2">
            <AlertDialogCancel asChild>
              <Button variant="outline">취소</Button>
            </AlertDialogCancel>
            <Button
              disabled={
                write.isPending ||
                (toggling && !enabling) ||
                toggleMode !== nextToggleMode ||
                (toggleMode === "on" && (data?.blockers.length ?? 0) > 0)
              }
              onClick={() =>
                submit(toggleMode === "on" ? "/trading/activate" : "/trading/deactivate", "POST", {
                  expectedRevision: dialogRevision ?? data!.revision,
                  acknowledged: true,
                })
              }
            >
              {toggleMode === "on" ? "켜기" : "끄기"}
            </Button>
          </div>
        </AlertDialogContent>
      </AlertDialog>

      {/* 모의투자 삭제 / 전략 버전 업데이트 */}
      <Dialog
        open={dialog !== null}
        onOpenChange={(open) => {
          if (!open) setDialog(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {dialog === "remove" ? "모의투자 삭제" : "전략 버전 업데이트"}
            </DialogTitle>
            <DialogDescription>
              {dialog === "remove"
                ? "이 모의투자 계좌와 주문 기록만 목록에서 삭제합니다. 전략과 기존 백테스트 이력은 삭제되지 않습니다."
                : "자동 매매가 꺼진 상태에서만 변경됩니다."}
            </DialogDescription>
          </DialogHeader>
          {dialog === "version" && deployment && latest ? (
            <div className="space-y-3">
              <p className="text-sm">
                v{deployment.version} → v{latest.version}
              </p>
              <ParameterFields
                disabled={!inactive}
                artifact={latest}
                value={versionParams}
                onChange={setVersionParams}
              />
              {parameterError(latest, versionParams) ? (
                <p className="text-sm text-destructive">
                  {parameterError(latest, versionParams)}
                </p>
              ) : null}
            </div>
          ) : null}
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <Button variant="outline" onClick={() => setDialog(null)}>
              취소
            </Button>
            {dialog === "remove" ? (
              <Button
                variant="destructive"
                disabled={!inactive || write.isPending}
                onClick={() =>
                  submit("/trading/strategy", "DELETE", {
                    expectedRevision: dialogRevision ?? data!.revision,
                  })
                }
              >
                모의투자 삭제
              </Button>
            ) : (
              <Button
                disabled={!inactive || !latest || !!parameterError(latest, versionParams) || write.isPending}
                onClick={() =>
                  latest &&
                  submit("/trading/version", "POST", {
                    expectedRevision: dialogRevision ?? data!.revision,
                    artifactHash: latest.artifactHash,
                    parameters: versionParams,
                  })
                }
              >
                전략 버전 업데이트
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
