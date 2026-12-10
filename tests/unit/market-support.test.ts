import { describe, expect, it } from 'vitest';
import {
  KR_SESSION,
  UnsupportedMarketSessionError,
  getSessionForMarket,
  hasMarketSession,
} from '../../src/runtime/modules/market-data/domain/exchange-session.js';
import { listMarketSupport } from '../../src/server/modules/market-data/domain/market-support.js';

describe('hasMarketSession', () => {
  it('KR 은 세션이 있고 US 는 없다', () => {
    expect(hasMarketSession('KR')).toBe(true);
    expect(hasMarketSession('US')).toBe(false);
  });
});

describe('getSessionForMarket', () => {
  it('KR 은 KR_SESSION 을 돌려준다', () => {
    expect(getSessionForMarket('KR')).toBe(KR_SESSION);
  });

  it('US 는 UnsupportedMarketSessionError 를 던진다', () => {
    expect(() => getSessionForMarket('US')).toThrow(UnsupportedMarketSessionError);
  });
});

describe('listMarketSupport', () => {
  it('KR 은 전부 지원이고 이유가 없다', () => {
    const kr = listMarketSupport().find((entry) => entry.market === 'KR');
    expect(kr).toEqual({
      market: 'KR',
      datasetsSupported: true,
      factsSupported: true,
      reason: null,
    });
  });

  it('US 는 전부 미지원이고 사유가 비어 있지 않다', () => {
    const us = listMarketSupport().find((entry) => entry.market === 'US');
    expect(us?.datasetsSupported).toBe(false);
    expect(us?.factsSupported).toBe(false);
    expect(us?.reason).toEqual(expect.any(String));
    expect(us?.reason?.length).toBeGreaterThan(0);
  });
});
