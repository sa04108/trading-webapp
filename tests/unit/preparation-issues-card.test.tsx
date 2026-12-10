import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { PreparationIssueDetails, PreparationIssuesCard } from '@/features/backtests/preparation-issues-card';
import { ResultWarnings } from '@/features/backtests/result-warnings';
import { groupPreparationIssues, splitPreparationWarnings } from '@/features/backtests/preparation-issues';

const warnings = [
  'KRX 가격 정보를 온전히 확보할 수 없어 종목 000001을 매매 대상에서 제외했습니다 — 2026-01-05: DECLINE 계산에 필요한 20개 거래일 일봉 부족; 2026-02-05: DECLINE 계산에 필요한 60개 거래일 일봉 부족.',
  'KRX 가격 정보를 온전히 확보할 수 없어 종목 000002을 매매 대상에서 제외했습니다 — 2026-01-05: DECLINE 계산에 필요한 20개 거래일 일봉 부족.',
  '자본변동 정보를 온전히 확보할 수 없어 종목 000001을 매매 대상에서 제외했습니다 — 2025년/2025-01-03: 분류할 수 없는 발행형태: 원문값.',
];
const groups = groupPreparationIssues(splitPreparationWarnings(warnings).issues);

describe('준비 확인사항 표', () => {
  it('요약은 종목 코드 없이 고유 종목 수를 표시한다', () => {
    const html = renderToStaticMarkup(<PreparationIssuesCard warnings={warnings} />);
    expect(html).toContain('>2</td>');
    expect(html).toContain('>1</td>');
    expect(html).not.toContain('000001');
    expect(html).not.toContain('000002');
  });

  it('기본보기는 사유 기준으로 행을 합치고 종목코드부터 행을 나눈다', () => {
    const html = renderToStaticMarkup(<PreparationIssueDetails groups={groups} mode="reason" />);
    expect(html).toContain('rowSpan="2"');
    expect(html.match(/>000001<\/td>/g)).toHaveLength(2);
    expect(html).toContain('2026-02-05');
    expect(html).toContain('분류할 수 없는 발행형태: 원문값');
  });

  it('종목별보기는 종목코드 하나를 기준으로 모든 사유를 묶는다', () => {
    const html = renderToStaticMarkup(<PreparationIssueDetails groups={groups} mode="symbol" />);
    expect(html).toMatch(/rowSpan="2"[^>]*>000001/);
    expect(html.match(/>000001<\/td>/g)).toHaveLength(1);
  });

  it('결과 화면은 경고 요약에서 종목 코드를 노출하지 않고 한계 설명을 남긴다', () => {
    const html = renderToStaticMarkup(<ResultWarnings warnings={[
      ...warnings,
      '999999 매수 거부: 현금 부족 (2026-01-03T05:00:00.000Z)',
      '999999 매수 거부: 현금 부족 (2026-01-04T05:00:00.000Z)',
      '이 백테스트가 보정하지 않는 것: 배당',
    ]} />);
    expect(html).toContain('2건');
    expect(html).not.toContain('999999');
    expect(html).toContain('배당');
  });

  it('준비 경고나 실행 경고가 있으면 전체 원문 다운로드 링크를 표시한다', () => {
    const prepHtml = renderToStaticMarkup(
      <ResultWarnings warnings={[warnings[0]!]} jobId="job/one" />,
    );
    expect(prepHtml).toContain('href="/api/v1/backtests/job%2Fone/warnings"');
    expect(prepHtml).toContain('download=""');

    const execHtml = renderToStaticMarkup(
      <ResultWarnings warnings={['일반 실행 경고']} jobId="job-1" />,
    );
    expect(execHtml).toContain('href="/api/v1/backtests/job-1/warnings"');
  });

  it('경고가 비어 있으면 아무것도 렌더링하지 않는다', () => {
    expect(renderToStaticMarkup(<ResultWarnings warnings={[]} jobId="job-1" />)).toBe('');
    expect(renderToStaticMarkup(<PreparationIssuesCard warnings={[]} />)).toBe('');
  });
});
