import type { CryptoStrategyId } from "@shared/crypto";
import { getCryptoStrategy } from "@shared/crypto-strategies";
import { InfoHint } from "@/components/info-hint";
import { getCryptoParamHelp, SETTING_HELP, type SettingHelpKey } from "./help-catalog";
import { paramLabel, paramMetaLine, type StrategyParamSpec } from "./param-specs";

/** 일봉 전략 파라미터 설명 툴팁 — 여닫는 동작은 InfoHint 가 책임진다 */
export function ParamHint({ spec }: { spec: StrategyParamSpec }) {
  if (!spec.help) return null;

  return (
    <InfoHint label={`${paramLabel(spec)} 설명`}>
      <p className="leading-relaxed">{spec.help}</p>
      <p className="font-mono text-[10px] opacity-70">{paramMetaLine(spec)}</p>
    </InfoHint>
  );
}

/** 코인 전략·공통 리스크 파라미터 설명 툴팁 */
export function CryptoParamHint({
  strategyId,
  paramKey,
  label,
}: {
  strategyId: CryptoStrategyId;
  paramKey: string;
  label: string;
}) {
  const help = getCryptoParamHelp(strategyId, paramKey);
  if (!help) return null;

  return (
    <InfoHint label={`${label} 설명`}>
      <p className="leading-relaxed">{help.description}</p>
      <p className="font-mono text-[10px] opacity-70">{help.meta}</p>
    </InfoHint>
  );
}

/** 자금·리스크·체결 및 비용 가정 항목 설명 툴팁 */
export function SettingHint({
  settingKey,
  label,
}: {
  settingKey: SettingHelpKey;
  label: string;
}) {
  const text = SETTING_HELP[settingKey];
  if (!text) return null;

  return (
    <InfoHint label={`${label} 설명`}>
      <p className="leading-relaxed">{text}</p>
    </InfoHint>
  );
}

/** 전략 자체 설명 툴팁 (일봉·코인 공용) */
export function StrategyHint({
  name,
  description,
  regime,
  entry,
  exit,
  caution,
}: {
  name: string;
  description?: string;
  regime?: string;
  entry?: string;
  exit?: string;
  caution?: string;
}) {
  if (!description && !entry && !exit && !caution) return null;

  return (
    <InfoHint label={`${name} 전략 설명`}>
      <p className="font-medium">
        {name}
        {regime ? <span className="ml-1 font-normal opacity-80">({regime})</span> : null}
      </p>
      {description ? <p className="leading-relaxed">{description}</p> : null}
      {entry ? <p className="leading-relaxed opacity-90">진입: {entry}</p> : null}
      {exit ? <p className="leading-relaxed opacity-90">청산: {exit}</p> : null}
      {caution ? <p className="leading-relaxed opacity-80">유의: {caution}</p> : null}
    </InfoHint>
  );
}

/** 코인 전략 ID 기반 전략 설명 툴팁 */
export function CryptoStrategyHint({ strategyId }: { strategyId: CryptoStrategyId }) {
  const strategy = getCryptoStrategy(strategyId);
  return (
    <StrategyHint
      name={strategy.name}
      regime={strategy.regime}
      description={strategy.description}
      entry={strategy.entry}
      exit={strategy.exit}
      caution={strategy.caution}
    />
  );
}
