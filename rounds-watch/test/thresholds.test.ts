// The measured thresholds and the wallet addresses stay what the measurement and the other Workers say.
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { readEnv, type Env } from '../src/index';
import { WALLET_THRESHOLDS, WINDOW_GAS_WEI } from '../src/thresholds';
import keeperToml from '../../keeper/wrangler.toml?raw';
import schedulerToml from '../../rounds-scheduler/wrangler.toml?raw';
import watchdogToml from '../../watchdog/wrangler.toml?raw';
import watchToml from '../wrangler.toml?raw';

const valueOf = (toml: string, key: string) => new RegExp(`^${key}\\s*=\\s*"([^"]+)"`, 'm').exec(toml)?.[1];
const base = env as unknown as Env;
const full: Env = { ...base, TELEGRAM_BOT_TOKEN: '1:t', TELEGRAM_CHAT_ID: '1', HEALTHCHECKS_PING_URL: 'https://hc.example/x', DATASTREAMS_API_KEY: 'k', DATASTREAMS_API_SECRET: 's' };

describe('thresholds', () => {
  it('are 3 days of the burn measured over 7 days, per wallet', () => {
    const t = Object.fromEntries(WALLET_THRESHOLDS.map((w) => [w.label, w]));
    expect(Object.keys(t).sort()).toEqual(['house-1', 'house-2', 'keeper', 'resolver']);
    for (const [label, window] of Object.entries(WINDOW_GAS_WEI)) {
      expect(t[label].dailyBurnWei).toBe(window / 7n);
      expect(t[label].thresholdWei).toBe(3n * (window / 7n));
    }
    // 2026-11-28 measurement, MON: keeper 0.4106, houses 0.3325 / 0.3344, resolver 0.1012
    expect(Number(t.keeper.thresholdWei / 10n ** 14n) / 1e4).toBe(0.4105);
    expect(Number(t['house-1'].thresholdWei / 10n ** 14n) / 1e4).toBe(0.3324);
    expect(Number(t['house-2'].thresholdWei / 10n ** 14n) / 1e4).toBe(0.3343);
    expect(Number(t.resolver.thresholdWei / 10n ** 14n) / 1e4).toBe(0.1011);
  });
});

describe('wallet addresses', () => {
  it('match the keeper, the scheduler and the watchdog configs', () => {
    expect(valueOf(watchToml, 'KEEPER_ADDRESS')).toBe(valueOf(keeperToml, 'KEEPER_ADDRESS'));
    expect(valueOf(watchToml, 'HOUSE_1_ADDRESS')).toBe(valueOf(schedulerToml, 'HOUSE_1_ADDRESS'));
    expect(valueOf(watchToml, 'HOUSE_2_ADDRESS')).toBe(valueOf(schedulerToml, 'HOUSE_2_ADDRESS'));
    expect(valueOf(watchToml, 'RESOLVER_ADDRESS')).toBe(valueOf(watchdogToml, 'RESOLVER_ADDRESS'));
    expect(valueOf(watchToml, 'INTERVAL_S')).toBe(valueOf(schedulerToml, 'INTERVAL_S'));
    expect(valueOf(watchToml, 'ROUNDS_ADDRESS')).toBe(valueOf(schedulerToml, 'ROUNDS_ADDRESS'));
  });

  it('readEnv builds one watched wallet per threshold from them, and the houses in order', () => {
    const cfg = readEnv(full);
    expect(cfg.wallets.map((w) => w.label)).toEqual(['keeper', 'house-1', 'house-2', 'resolver']);
    expect(cfg.wallets.map((w) => w.address.toLowerCase())).toEqual([
      valueOf(keeperToml, 'KEEPER_ADDRESS')!.toLowerCase(),
      valueOf(schedulerToml, 'HOUSE_1_ADDRESS')!.toLowerCase(),
      valueOf(schedulerToml, 'HOUSE_2_ADDRESS')!.toLowerCase(),
      valueOf(watchdogToml, 'RESOLVER_ADDRESS')!.toLowerCase(),
    ]);
    expect(cfg.houses.map((h) => h.toLowerCase())).toEqual([cfg.wallets[1].address.toLowerCase(), cfg.wallets[2].address.toLowerCase()]);
    expect(cfg.intervalS).toBe(7200);
  });

  it('readEnv refuses a missing or malformed address or interval, naming the variable and never the value', () => {
    expect(() => readEnv({ ...full, KEEPER_ADDRESS: '' })).toThrow('KEEPER_ADDRESS is not set');
    expect(() => readEnv({ ...full, HOUSE_2_ADDRESS: '0x1234' })).toThrow('HOUSE_2_ADDRESS is not a valid address');
    expect(() => readEnv({ ...full, INTERVAL_S: '7210' })).toThrow('INTERVAL_S');
  });
});
