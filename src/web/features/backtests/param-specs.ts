/**
 * 전략 파라미터 JSON 스키마 → 폼 스펙 변환.
 * 라벨·설명·기본값·범위는 모두 서버 스키마(zod `.meta()`, `.default()`)가 단일 소스다 —
 * 클라이언트에 사본을 두지 않는다. 위저드와 상세 페이지가 같이 쓴다.
 */
export interface BaseParamSpec {
  key: string;
  /** 서버 스키마의 `title` — 없으면 원본 키를 라벨로 쓴다 */
  label?: string;
  /** 서버 스키마의 `description` — 툴팁 본문 */
  help?: string;
  optional: boolean;
}

export interface NumberParamSpec extends BaseParamSpec {
  kind: "number";
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  /** 서버 전략 스키마가 선언한 기본값 — 클라이언트 사본을 두지 않는다 */
  defaultValue?: number;
  isInteger: boolean;
}

export interface BooleanParamSpec extends BaseParamSpec {
  kind: "boolean";
  defaultValue?: boolean;
}

export interface ChoiceParamSpec extends BaseParamSpec {
  kind: "choice";
  options: readonly (string | number | boolean)[];
  defaultValue?: string | number | boolean;
}

export interface StringParamSpec extends BaseParamSpec {
  kind: "string";
  minLength?: number;
  maxLength?: number;
  defaultValue?: string;
}

export type StrategyParamSpec =
  | NumberParamSpec
  | BooleanParamSpec
  | ChoiceParamSpec
  | StringParamSpec;

function isPrimitiveOption(value: unknown): value is string | number | boolean {
  return (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  );
}

/** 서버 전략 JSON Schema에서 모든 지원 파라미터(숫자·불리언·선택·문자열)를 선언 순서대로 추출한다. */
export function extractStrategyParams(
  schema: Record<string, unknown> | undefined,
): StrategyParamSpec[] {
  if (!schema) return [];
  const properties = (schema.properties ?? {}) as Record<
    string,
    Record<string, unknown>
  >;
  const required = new Set((schema.required as string[] | undefined) ?? []);
  const specs: StrategyParamSpec[] = [];

  for (const [key, def] of Object.entries(properties)) {
    const base: BaseParamSpec = {
      key,
      ...(typeof def.title === "string" ? { label: def.title } : {}),
      ...(typeof def.description === "string" ? { help: def.description } : {}),
      optional: !required.has(key),
    };

    if (Array.isArray(def.enum)) {
      const options = def.enum.filter(isPrimitiveOption);
      if (options.length > 0) {
        specs.push({
          ...base,
          kind: "choice",
          options,
          ...(isPrimitiveOption(def.default) ? { defaultValue: def.default } : {}),
        });
      }
      continue;
    }

    if (def.type === "boolean") {
      specs.push({
        ...base,
        kind: "boolean",
        ...(typeof def.default === "boolean" ? { defaultValue: def.default } : {}),
      });
      continue;
    }

    if (def.type === "number" || def.type === "integer") {
      specs.push({
        ...base,
        kind: "number",
        ...(typeof def.minimum === "number" ? { minimum: def.minimum } : {}),
        ...(typeof def.maximum === "number" ? { maximum: def.maximum } : {}),
        ...(typeof def.exclusiveMinimum === "number"
          ? { exclusiveMinimum: def.exclusiveMinimum }
          : {}),
        ...(typeof def.exclusiveMaximum === "number"
          ? { exclusiveMaximum: def.exclusiveMaximum }
          : {}),
        ...(typeof def.default === "number" ? { defaultValue: def.default } : {}),
        isInteger: def.type === "integer",
      });
      continue;
    }

    if (def.type === "string") {
      specs.push({
        ...base,
        kind: "string",
        ...(typeof def.minLength === "number" ? { minLength: def.minLength } : {}),
        ...(typeof def.maxLength === "number" ? { maxLength: def.maxLength } : {}),
        ...(typeof def.default === "string" ? { defaultValue: def.default } : {}),
      });
    }
  }

  return specs;
}

/** 기간검증 등 숫자 축만 필요한 호출부용 필터. */
export function extractNumberParams(
  schema: Record<string, unknown> | undefined,
): NumberParamSpec[] {
  return extractStrategyParams(schema).filter(
    (spec): spec is NumberParamSpec => spec.kind === "number",
  );
}

/** 표시용 라벨 — 서버가 title 을 주지 않으면 원본 키로 폴백 */
export function paramLabel(spec: BaseParamSpec): string {
  return spec.label ?? spec.key;
}

/** 화면 표시용 파라미터 값 포맷 — boolean 은 '사용'/'사용 안 함' 으로 통일한다. */
export function formatParamValue(value: unknown): string {
  if (value === undefined || value === null) return "—";
  if (typeof value === "boolean") return value ? "사용" : "사용 안 함";
  return String(value);
}

/** 툴팁 하단 메타 줄: `원본키 · 범위/선택 · 기본값` */
export function paramMetaLine(spec: StrategyParamSpec): string {
  const parts = [spec.key];
  if (spec.kind === "number") {
    const low =
      spec.minimum !== undefined
        ? `${spec.minimum}`
        : spec.exclusiveMinimum !== undefined
          ? `>${spec.exclusiveMinimum}`
          : undefined;
    const high =
      spec.maximum !== undefined
        ? `${spec.maximum}`
        : spec.exclusiveMaximum !== undefined
          ? `<${spec.exclusiveMaximum}`
          : undefined;
    if (low !== undefined && high !== undefined) {
      parts.push(`${low}~${high}`);
    } else if (spec.minimum !== undefined) {
      parts.push(`${spec.minimum} 이상`);
    } else if (spec.exclusiveMinimum !== undefined) {
      parts.push(`${spec.exclusiveMinimum} 초과`);
    } else if (spec.maximum !== undefined) {
      parts.push(`${spec.maximum} 이하`);
    } else if (spec.exclusiveMaximum !== undefined) {
      parts.push(`${spec.exclusiveMaximum} 미만`);
    }
    if (spec.defaultValue !== undefined) parts.push(`기본 ${spec.defaultValue}`);
    else if (spec.optional) parts.push("선택 입력");
  } else if (spec.kind === "boolean") {
    if (spec.defaultValue !== undefined) {
      parts.push(`기본 ${formatParamValue(spec.defaultValue)}`);
    } else if (spec.optional) {
      parts.push("선택 입력");
    }
  } else if (spec.kind === "choice") {
    parts.push(spec.options.map((option) => formatParamValue(option)).join(" / "));
    if (spec.defaultValue !== undefined) {
      parts.push(`기본 ${formatParamValue(spec.defaultValue)}`);
    } else if (spec.optional) {
      parts.push("선택 입력");
    }
  } else {
    if (spec.defaultValue !== undefined) parts.push(`기본 ${spec.defaultValue}`);
    else if (spec.optional) parts.push("선택 입력");
  }
  return parts.join(" · ");
}

/**
 * 전략 파라미터 입력(문자열)을 서버가 받는 값(숫자·불리언·선택·문자열)으로 파싱한다.
 *
 * 검토 단계(`buildRequest`)와 유니버스 단계(미리보기 요청)가 같은 파싱을 쓴다 — 둘이
 * 각자 파싱하면, 값이 같아도 라운딩·범위 판단이 갈라져 미리보기 때 만든 준비 작업의
 * requestHash 와 실제 제출 requestHash 가 어긋날 수 있다.
 * 실패하면 사람이 읽을 오류 문장을 그대로 돌려준다.
 */
export function parseStrategyParameters(
  paramSpecs: readonly StrategyParamSpec[],
  parameters: Record<string, string>,
): Record<string, number | boolean | string> | string {
  const parsed: Record<string, number | boolean | string> = {};
  for (const spec of paramSpecs) {
    // 복제·구버전 초안처럼 키 자체가 빠진 경우에만 스키마 기본값으로 보완한다.
    const raw =
      spec.key in parameters
        ? (parameters[spec.key] ?? "")
        : spec.defaultValue !== undefined
          ? String(spec.defaultValue)
          : "";
    const label = paramLabel(spec);

    if (raw === "") {
      if (spec.optional) continue;
      return `${label} 을(를) 입력하세요`;
    }

    if (spec.kind === "boolean") {
      if (raw !== "true" && raw !== "false") {
        return `${label} 은(는) 사용 여부를 선택해야 합니다`;
      }
      parsed[spec.key] = raw === "true";
      continue;
    }

    if (spec.kind === "choice") {
      const matched = spec.options.find((option) => String(option) === raw);
      if (matched === undefined) {
        return `${label} 은(는) 허용된 선택지여야 합니다`;
      }
      parsed[spec.key] = matched;
      continue;
    }

    if (spec.kind === "string") {
      if (spec.minLength !== undefined && raw.length < spec.minLength) {
        return `${label} 은(는) ${spec.minLength}자 이상이어야 합니다`;
      }
      if (spec.maxLength !== undefined && raw.length > spec.maxLength) {
        return `${label} 은(는) ${spec.maxLength}자 이하여야 합니다`;
      }
      parsed[spec.key] = raw;
      continue;
    }

    const value = Number(raw);
    if (!Number.isFinite(value)) return `${label} 이(가) 숫자가 아닙니다`;
    if (spec.minimum !== undefined && value < spec.minimum) {
      return `${label} 은(는) ${spec.minimum} 이상이어야 합니다`;
    }
    if (spec.exclusiveMinimum !== undefined && value <= spec.exclusiveMinimum) {
      return `${label} 은(는) ${spec.exclusiveMinimum} 보다 커야 합니다`;
    }
    if (spec.maximum !== undefined && value > spec.maximum) {
      return `${label} 은(는) ${spec.maximum} 이하여야 합니다`;
    }
    if (spec.exclusiveMaximum !== undefined && value >= spec.exclusiveMaximum) {
      return `${label} 은(는) ${spec.exclusiveMaximum} 보다 작아야 합니다`;
    }
    parsed[spec.key] = spec.isInteger ? Math.round(value) : value;
  }
  return parsed;
}
