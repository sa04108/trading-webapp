import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { strategySourceHash } from '../../src/runtime/modules/strategy/application/strategy-source-hash.js';
import { crossSectionalMomentumStrategy, crossSectionalMomentumParameters } from '../../src/runtime/modules/strategy/strategies/cross-sectional-momentum.js';
import type { AnyTradingStrategy } from '../../src/runtime/modules/strategy/domain/strategy.js';

describe('strategySourceHash', () => {
  it('문구를 바꿔도 해시는 그대로다', () => {
    const reworded = {
      ...crossSectionalMomentumStrategy,
      parameterSchema: crossSectionalMomentumParameters.extend({
        formationDays: crossSectionalMomentumParameters.shape.formationDays.meta({
          title: '완전히 다른 라벨', description: '완전히 다른 설명',
        }),
      }),
    } as unknown as AnyTradingStrategy;
    expect(strategySourceHash(reworded)).toBe(
      strategySourceHash(crossSectionalMomentumStrategy as AnyTradingStrategy),
    );
  });

  it('검증 규칙이 바뀌면 해시가 바뀐다', () => {
    const changed = {
      ...crossSectionalMomentumStrategy,
      parameterSchema: crossSectionalMomentumParameters.extend({
        formationDays: z.number().int().min(20).max(1000).default(252),
      }),
    } as unknown as AnyTradingStrategy;
    expect(strategySourceHash(changed)).not.toBe(
      strategySourceHash(crossSectionalMomentumStrategy as AnyTradingStrategy),
    );
  });
});
