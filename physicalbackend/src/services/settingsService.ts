// Settings a main admin approves (RULES.md; operator dashboard B1). The route checks authorize(role, 'settings.change'): main admin
// only, fresh check and PIN. This service validates the key and value (src/domain/settings.ts) and writes the new value and its
// settings.changed audit record in one UnitOfWork transaction; migration 0006 refuses the COMMIT otherwise.
//
// The approved operator commission is what RoundService.create snapshots (ApprovedCommissionSource). It is read FOR SHARE inside the
// creation transaction, so a concurrent change waits and the round gets exactly the value approved at that moment.
import type { SqlQueryable } from '../db/pgTypes.ts';
import { PostgresSettingsRepository, type StoredSetting } from '../db/settingsRepository.ts';
import { checkSettingValue, parseSettingKey, SETTING_KEYS, SETTING_RULES, type SettingKey, type SettingValueFailure } from '../domain/settings.ts';
import type { TxRunner } from './cartelaService.ts';
import type { ApprovedCommissionSource } from './roundService.ts';

export const SETTINGS_CHANGED_ACTION = 'settings.changed';
const ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

export type SettingsServiceErrorCode = 'invalid_actor' | 'invalid_input' | 'version_conflict';

export class SettingsServiceError extends Error {
  readonly code: SettingsServiceErrorCode;
  constructor(code: SettingsServiceErrorCode, message: string) {
    super(message);
    this.name = 'SettingsServiceError';
    this.code = code;
  }
}

export class SettingInputError extends SettingsServiceError {
  readonly field: 'key' | 'value' | 'expectedVersion';
  readonly reason: 'unknown' | SettingValueFailure | 'invalid';
  constructor(field: SettingInputError['field'], reason: SettingInputError['reason'], message: string) {
    super('invalid_input', message);
    this.name = 'SettingInputError';
    this.field = field;
    this.reason = reason;
  }
}

// What the dashboard shows for one setting.
export interface SettingView {
  readonly key: SettingKey;
  readonly value: number | null; // the effective value: the approved one, else the default, else null
  readonly approved: boolean;
  readonly version: number; // 0 when never approved
  readonly min: number;
  readonly max: number;
  readonly defaultValue: number | null;
  readonly updatedBy: string | null;
  readonly updatedAt: string | null;
}

export interface SettingsServiceOptions {
  readonly uow: TxRunner;
  readonly db: SqlQueryable;
}

function view(key: SettingKey, s: StoredSetting | null): SettingView {
  const rule = SETTING_RULES[key];
  return {
    key,
    value: s?.value ?? rule.fallback,
    approved: s !== null,
    version: s?.version ?? 0,
    min: rule.min,
    max: rule.max,
    defaultValue: rule.fallback,
    updatedBy: s?.updatedBy ?? null,
    updatedAt: s?.updatedAt ?? null,
  };
}

export class SettingsService {
  readonly #uow: TxRunner;
  readonly #db: SqlQueryable;

  constructor(opts: SettingsServiceOptions) {
    this.#uow = opts.uow;
    this.#db = opts.db;
  }

  async list(): Promise<SettingView[]> {
    const stored = new Map((await new PostgresSettingsRepository(this.#db).list()).map((s) => [s.key, s]));
    return SETTING_KEYS.map((k) => view(k, stored.get(k) ?? null));
  }

  async get(key: SettingKey): Promise<SettingView> {
    return view(key, await new PostgresSettingsRepository(this.#db).get(key));
  }

  async autoDrawIntervalMs(): Promise<number> {
    return (await this.get('auto_draw_interval_ms')).value ?? SETTING_RULES.auto_draw_interval_ms.fallback!;
  }

  // expectedVersion: the version the main admin saw (0 = never approved). A different current version refuses the change, so two
  // admins never overwrite each other unknowingly.
  async update(cmd: { readonly actorId: string; readonly key: unknown; readonly value: unknown; readonly expectedVersion: unknown }): Promise<SettingView> {
    if (typeof cmd.actorId !== 'string' || !ID_RE.test(cmd.actorId)) throw new SettingsServiceError('invalid_actor', 'actor id must be 1 to 64 characters: letters, digits, _ . : -');
    const key = parseSettingKey(cmd.key);
    if (key === null) throw new SettingInputError('key', 'unknown', `setting must be one of: ${SETTING_KEYS.join(', ')}`);
    const checked = checkSettingValue(key, cmd.value);
    if (!checked.ok) {
      const rule = SETTING_RULES[key];
      throw new SettingInputError('value', checked.reason, `${key} must be a whole number from ${rule.min} to ${rule.max}`);
    }
    const expected = cmd.expectedVersion;
    if (typeof expected !== 'number' || !Number.isSafeInteger(expected) || expected < 0) {
      throw new SettingInputError('expectedVersion', 'invalid', 'expectedVersion must be the version shown (0 when never approved)');
    }
    const actorId = cmd.actorId;
    return this.#uow.run(async (tx) => {
      const repo = new PostgresSettingsRepository(tx);
      const current = await repo.get(key, { lock: 'update' });
      if ((current?.version ?? 0) !== expected) throw new SettingsServiceError('version_conflict', `${key} was changed meanwhile: reload and try again`);
      const saved = current === null ? await repo.insert(key, checked.value, actorId) : await repo.replace(key, checked.value, actorId, current.version);
      if (saved === null) throw new SettingsServiceError('version_conflict', `${key} was changed meanwhile: reload and try again`);
      await tx.audit.append({
        actorId,
        action: SETTINGS_CHANGED_ACTION,
        payload: { setting: key, from: current?.value ?? null, to: saved.value, version: saved.version },
      });
      return view(key, saved);
    });
  }

  // For RoundService: the approved commission, read FOR SHARE through the creation transaction. null = never approved.
  commissionSource(): ApprovedCommissionSource {
    return {
      approvedOperatorBp: async (db: SqlQueryable) => (await new PostgresSettingsRepository(db).get('operator_commission_bp', { lock: 'share' }))?.value ?? null,
    };
  }
}
