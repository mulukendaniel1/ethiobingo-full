// Persistent settings a main admin approves (RULES.md). Pure: no I/O. Storage is src/db/settingsRepository.ts, decisions
// src/services/settingsService.ts. The keys and ranges below are mirrored by the CHECK in migration 0006; test/pg.settings.test.ts
// compares the two.
//
//   operator_commission_bp  the operator commission in basis points, 0 to 5000. NO default: without an approved value round creation
//                           is refused (RoundService, ApprovedCommissionSource).
//   auto_draw_interval_ms   the pause between two automatic draws, 1000 to 60000 ms. Default 2000 ms when none was approved
//                           (4000 ms until migration 0010).
// Price and player limit are not settings yet: RoundService snapshots its fixed ROUND_PRICE_SANTIM and ROUND_PLAYER_LIMIT.
export const SETTING_KEYS = ['operator_commission_bp', 'auto_draw_interval_ms'] as const;
export type SettingKey = (typeof SETTING_KEYS)[number];

export interface SettingRule {
  readonly min: number;
  readonly max: number;
  readonly fallback: number | null; // used when no value was approved; null = no default
}

export const SETTING_RULES: Readonly<Record<SettingKey, SettingRule>> = {
  operator_commission_bp: { min: 0, max: 5000, fallback: null },
  auto_draw_interval_ms: { min: 1000, max: 60000, fallback: 2000 },
};

// The SQL copy is physical_auto_draw_interval_default() (migration 0010); test/pg.interval.test.ts compares the two.
export const AUTO_DRAW_INTERVAL_DEFAULT_MS = 2000;

export function parseSettingKey(value: unknown): SettingKey | null {
  return typeof value === 'string' && (SETTING_KEYS as readonly string[]).includes(value) ? (value as SettingKey) : null;
}

export type SettingValueFailure = 'not_an_integer' | 'out_of_range';

export function checkSettingValue(key: SettingKey, value: unknown): { readonly ok: true; readonly value: number } | { readonly ok: false; readonly reason: SettingValueFailure } {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return { ok: false, reason: 'not_an_integer' };
  const rule = SETTING_RULES[key];
  if (value < rule.min || value > rule.max) return { ok: false, reason: 'out_of_range' };
  return { ok: true, value };
}
