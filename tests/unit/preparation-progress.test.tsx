import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { PreparationProgress } from '@/features/backtests/preparation-progress';
import {
  type BacktestPreparationJob,
} from '@/features/backtests/preparation-live';

function job(overrides: Partial<BacktestPreparationJob>): BacktestPreparationJob {
  return {
    id: 'prep_1',
    requestHash: 'hash_1',
    status: 'QUEUED',
    phase: 'MARKET_DATA',
    overallProgress: 0,
    doneSymbols: 0,
    totalSymbols: 0,
    savedFacts: 0,
    gapCount: 0,
    nextResumeAtMs: null,
    error: null,
    progressEpoch: 'server-one',
    progressRevision: 1,
    progress: null,
    ...overrides,
  };
}

describe('PreparationProgress', () => {
  it('QUEUED 는 0% 를 표시하지 않는다', () => {
    const html = renderToStaticMarkup(
      <PreparationProgress job={job({ status: 'QUEUED' })} onCancel={() => undefined} />,
    );
    expect(html).not.toContain('0%');
  });

  it('RUNNING 은 진행률 하나와 현재 항목을 표시한다', () => {
    const html = renderToStaticMarkup(
      <PreparationProgress
        job={job({
          status: 'RUNNING', phase: 'SYNCING_FACTS', doneSymbols: 3, totalSymbols: 10, overallProgress: 42,
          progress: {
            activity: 'COLLECTING_FINANCIALS', detail: null, actorKind: 'SERVER', actorId: null,
            actorName: '운영 서버', unit: 'SYMBOLS', completed: 3, total: 10, currentItem: '005930',
            attempt: null, retryCount: 0, startedAtMs: 1, lastProgressAtMs: 2,
            lastReceivedAtMs: 2, nextResumeAtMs: null,
          },
        })}
        onCancel={() => undefined}
      />,
    );
    expect(html).toContain('3 / 10');
    expect(html).toContain('aria-valuenow="30"');
    expect(html.match(/role="progressbar"/g)).toHaveLength(1);
    expect(html).toContain('005930');
  });

  it('실행 자원 대기 상세와 진행률을 표시한다', () => {
    const html = renderToStaticMarkup(
      <PreparationProgress
        job={job({
          status: 'RUNNING',
          progress: {
            activity: 'WAITING_FOR_MEMORY', detail: '필요 1,024 MiB · 사용 가능 512 MiB',
            actorKind: 'SERVER', actorId: null, actorName: '운영 서버',
            unit: 'SYMBOLS', completed: 4, total: 9, currentItem: null,
            attempt: null, retryCount: 0, startedAtMs: 1, lastProgressAtMs: 2,
            lastReceivedAtMs: 2, nextResumeAtMs: null,
          },
        })}
        onCancel={() => undefined}
      />,
    );
    expect(html).toContain('필요 1,024 MiB · 사용 가능 512 MiB');
    expect(html).toContain('4 / 9');
    expect(html).toContain('aria-valuenow="44"');
  });

  it('차단된 수집은 마지막 현재 종목 대신 원인 상세를 표시한다', () => {
    const html = renderToStaticMarkup(
      <PreparationProgress
        job={job({
          status: 'WAITING_DATA',
          phase: 'SYNCING_FACTS',
          progress: {
            activity: 'BLOCKED',
            detail: 'UNRESOLVED_FILING: 0126Z0:FINANCIAL_STATEMENT',
            actorKind: 'SERVER', actorId: null, actorName: '운영 서버',
            unit: 'SYMBOLS', completed: 104, total: 271, currentItem: '012330',
            attempt: null, retryCount: 0, startedAtMs: 1, lastProgressAtMs: 2,
            lastReceivedAtMs: 2, nextResumeAtMs: null,
          },
        })}
        onCancel={() => undefined}
      />,
    );
    expect(html).toContain('104 / 271');
    expect(html).not.toContain('012330');
    expect(html).toContain('UNRESOLVED_FILING: 0126Z0:FINANCIAL_STATEMENT');
  });

  it('detail 과 currentItem 이 같으면 한 번만 표시한다', () => {
    const html = renderToStaticMarkup(
      <PreparationProgress
        job={job({
          status: 'QUEUED',
          progress: {
            activity: 'ESTIMATING_JOB_MEMORY', detail: '배정 대상 계산 작업 3개 · 예상 메모리 확인',
            actorKind: 'SERVER', actorId: null, actorName: '운영 서버 배정기',
            unit: 'SYMBOLS', completed: 2, total: 4,
            currentItem: '배정 대상 계산 작업 3개 · 예상 메모리 확인',
            attempt: null, retryCount: 0, startedAtMs: 1, lastProgressAtMs: 2,
            lastReceivedAtMs: 2, nextResumeAtMs: null,
          },
        })}
        onCancel={() => undefined}
      />,
    );
    expect(html.match(/배정 대상 계산 작업 3개 · 예상 메모리 확인/g)).toHaveLength(1);
  });

  it('분모가 없으면 퍼센트 진행률을 표시하지 않는다', () => {
    const html = renderToStaticMarkup(
      <PreparationProgress
        job={job({
          status: 'RUNNING',
          progress: {
            activity: 'WAITING_FOR_SLOT', detail: '계산 슬롯을 기다리는 중',
            actorKind: 'SERVER', actorId: null, actorName: '운영 서버',
            unit: 'SYMBOLS', completed: null, total: null, currentItem: null,
            attempt: null, retryCount: 0, startedAtMs: 1, lastProgressAtMs: 2,
            lastReceivedAtMs: 2, nextResumeAtMs: null,
          },
        })}
        onCancel={() => undefined}
      />,
    );
    expect(html).not.toContain('role="progressbar"');
    expect(html).not.toContain('%');
  });

  it('quota 대기는 기존 퍼센트를 숨기고 다음 KST 재개 시각을 보여준다', () => {
    const waitingJob = job({
      status: 'WAITING_DAILY_QUOTA',
      phase: 'SYNCING_FACTS',
      overallProgress: 73,
      nextResumeAtMs: Date.UTC(2026, 7, 10, 15, 0, 0),
    });
    const html = renderToStaticMarkup(
      <PreparationProgress job={waitingJob} onCancel={() => undefined} />,
    );
    expect(html).not.toContain('73%');
    expect(html).toContain('8월 11일 00:00 (KST)');
  });

  it('COMPLETED 는 100% 를 표시하고 액션 버튼을 두지 않는다', () => {
    const html = renderToStaticMarkup(
      <PreparationProgress job={job({ status: 'COMPLETED' })} onCancel={() => undefined} />,
    );
    expect(html).toContain('100%');
    expect(html).not.toContain('<button');
  });

  it('FAILED 는 오류 원문을 표시한다', () => {
    const html = renderToStaticMarkup(
      <PreparationProgress
        job={job({ status: 'FAILED', error: '동기화 실패' })}
        onCancel={() => undefined}
        onRestart={() => undefined}
      />,
    );
    expect(html).toContain('동기화 실패');
  });
});
