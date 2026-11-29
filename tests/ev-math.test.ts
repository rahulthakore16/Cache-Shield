import { describe, expect, test } from 'claude-code/testing';
import {
  computeLeadMs,
  computePingCostUsd,
  computeRewritePenaltyUsd,
  detectConfiguredTtl,
  getModelPricing,
  getWriteMultiplier,
} from '../src/ev-math';
import { TTL_1H_MS, TTL_5M_MS } from '../src/types';

function close(actual: number, expected: number): void {
  expect(Math.abs(actual - expected) < 1e-9).toBe(true);
}

describe('CacheShield pricing and TTL math', () => {
  test('pricing table matches current Anthropic rates', () => {
    expect(getModelPricing('claude-opus-5-5')).toEqual({
      label: 'Opus 5.5',
      inputUsdPerMTok: 4,
      outputUsdPerMTok: 20,
      cacheReadMultiplier: 0.05,
    });
    expect(getModelPricing('claude-sonnet-5-5')).toEqual({
      label: 'Sonnet 5.5',
      inputUsdPerMTok: 2,
      outputUsdPerMTok: 10,
      cacheReadMultiplier: 0.05,
    });
    expect(getModelPricing('claude-haiku-5-5')).toEqual({
      label: 'Haiku 5.5',
      inputUsdPerMTok: 0.5,
      outputUsdPerMTok: 2.5,
      cacheReadMultiplier: 0.1,
    });
    expect(getModelPricing('claude-opus-4-6')).toEqual({
      label: 'Opus 4.5+',
      inputUsdPerMTok: 5,
      outputUsdPerMTok: 25,
      cacheReadMultiplier: 0.1,
    });
    expect(getModelPricing('claude-sonnet-4-6')).toEqual({
      label: 'Sonnet 4.6',
      inputUsdPerMTok: 3,
      outputUsdPerMTok: 15,
      cacheReadMultiplier: 0.1,
    });
    expect(getModelPricing('claude-opus-4-1').label).toBe('Opus 4');
    expect(getModelPricing('claude-opus-4-1').inputUsdPerMTok).toBe(15);
    expect(getModelPricing('claude-haiku-3-5').label).toBe('Haiku 3.5');
  });

  test('ping cost and rewrite penalty use each model cache-read multiplier', () => {
    // 1M cached tokens: Opus 5.5 reads at 5% of $4, Sonnet 4.6 at 10% of $3.
    close(computePingCostUsd(1_000_000, 'claude-opus-5-5'), 0.2 + (16 * 20) / 1_000_000);
    close(computePingCostUsd(1_000_000, 'claude-sonnet-4-6'), 0.3 + (16 * 15) / 1_000_000);
    close(computeRewritePenaltyUsd(1_000_000, 'claude-opus-5-5', TTL_5M_MS), 4.8);
    close(computeRewritePenaltyUsd(1_000_000, 'claude-opus-5-5', TTL_1H_MS), 7.8);
    close(computeRewritePenaltyUsd(1_000_000, 'claude-sonnet-4-6', TTL_1H_MS), 5.7);
  });

  test('TTL precedence: manual > env > settings > default', () => {
    expect(
      detectConfiguredTtl(
        { anthropicCacheTtl: '1h' },
        { cacheTtl: '5m' },
        TTL_5M_MS,
      ),
    ).toEqual({ ttlMs: TTL_5M_MS, ttlSource: 'manual' });

    expect(
      detectConfiguredTtl({ anthropicCacheTtl: '1h' }, { cacheTtl: '5m' }, null),
    ).toEqual({ ttlMs: TTL_1H_MS, ttlSource: 'auto-env' });

    expect(detectConfiguredTtl({}, { cacheTtl: '1h' }, null)).toEqual({
      ttlMs: TTL_1H_MS,
      ttlSource: 'auto-settings',
    });

    expect(
      detectConfiguredTtl({}, { env: { ANTHROPIC_CACHE_TTL: '1h' } }, null),
    ).toEqual({ ttlMs: TTL_1H_MS, ttlSource: 'auto-settings' });

    expect(detectConfiguredTtl({}, null, null)).toEqual({
      ttlMs: TTL_5M_MS,
      ttlSource: 'default',
    });
  });

  test('write multipliers and lead windows stay within bounds', () => {
    expect(getWriteMultiplier(TTL_5M_MS)).toBe(1.25);
    expect(getWriteMultiplier(TTL_1H_MS)).toBe(2);
    expect(computeLeadMs(TTL_5M_MS)).toBe(30_000);
    expect(computeLeadMs(TTL_1H_MS)).toBe(120_000);
  });
});
