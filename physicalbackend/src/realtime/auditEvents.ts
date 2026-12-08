// Audit records -> live game events (Stage 4K-a). Pure functions, no I/O.
//
// PostgreSQL is the source of truth for live events: every state change already writes exactly one record to the append-only,
// hash-chained physical_audit table, and the record's seq becomes the event id. Why seq is safe as an SSE id:
//   - seq is not a PostgreSQL sequence or identity. It is head.seq + 1, computed after the transaction takes the audit advisory lock
//     (src/db/auditLock.ts), which PostgreSQL releases only at COMMIT or ROLLBACK. A rolled back transaction leaves no row, so the next
//     writer takes the same number: no gaps.
//   - The lock is held until COMMIT, so records become visible in seq order: when seq k is visible, every seq below k is visible too.
//     (The one lock-free writer, the boot record service.started / service.stopped, retries on a primary key conflict; it can make a
//     locked writer fail and roll back, never reorder.) The event hub still refuses to read past a gap, in case this ever breaks.
//   - Records are never updated or deleted (migration 0001 triggers), so ids survive restarts and never change meaning.
//
// Only the actions in EVENT_AUDIT_ACTIONS are read. PIN, operator, settings, cartela and service records never become events.
// From a payload only the named fields below are read (to, ball, seq, source, revision, cartelas; W1e: claimId, cartelaNumber,
// drawCount, result): never the cancel reason, the order commitment, the actor, prices, the selected patterns, a clientRequestId or
// anything else. Values the payload does not hold come from the same read snapshot (drawMode, drawnCount, soldCount).
import { buildDrawNumber, checkWinnerPatterns, type AnyGameEvent, type RoundPublic } from './events.ts';
import { CLAIM_RESULTS, type ClaimResult } from '../domain/claim.ts';
import { DRAW_MODES, isBall, type DrawMode, type DrawSource } from '../domain/draw.ts';
import { ROUND_STATES, type RoundState } from '../domain/roundStateMachine.ts';

export const EVENT_AUDIT_ACTIONS = [
  'round.created',
  'round.started',
  'round.paused',
  'round.resumed',
  'round.cancelled',
  'round.recovered', // the boot recovery pause: shown as round.paused, its cause stays out
  'draw.number',
  'sale.created', // shown as sales.changed (operator stream only): a count, never the sale
  'round.patterns.set', // P5-C: shown as patterns.changed (operator stream only): the revision, never the patterns or who saved them
  'win.detected', // W1d: shown as win.detected (operator stream); W1e: on the TV as win.detected without the cartelas
  'claim.checked', // W1e: shown as claim.checked (operator stream only): which check, never who checked or the patterns
  'claim.duplicate', // W1e: shown as claim.duplicate (operator stream only): the check it repeated, never the clientRequestId
  'win.determined', // W2: shown as win.determined: the round (won) and the winning cartelas; on the TV the round only
  'win.rejected', // W2: shown as win.rejected: the round (cancelled); never the reason
  'round.closed', // P5-H: the close's own record, shown as round.closed: the round (settled); never an amount
] as const;

const ROUND_EVENT_TYPE = {
  'round.created': 'round.created',
  'round.started': 'round.started',
  'round.paused': 'round.paused',
  'round.resumed': 'round.resumed',
  'round.cancelled': 'round.cancelled',
  'round.recovered': 'round.paused',
  'win.rejected': 'win.rejected',
  'round.closed': 'round.closed',
} as const;

// One audit record as src/db/eventReader.ts reads it, with the values of the same snapshot the payload lacks.
export interface AuditEventRow {
  readonly seq: number;
  readonly at: string; // ISO-8601 UTC, as stored
  readonly action: string;
  readonly roundId: string | null;
  readonly payload: string; // canonical JSON, as stored
  readonly drawMode: string | null; // the round's draw mode (fixed at creation)
  readonly drawnCount: number; // draw.number records of this round up to and including this record
  readonly soldCount: number; // sale.created records of this round up to and including this record
  // win.determined only (owner decision D1): the round's confirmed wins from physical_wins, read in the same snapshot.
  // Plan v4 (owner decision 2026-12-09): and the player label of each win's sale, for the operator stream only.
  readonly wins?: readonly { readonly cartela: number; readonly patterns: readonly string[]; readonly playerLabel?: string }[];
}

export type MappedEvent = { readonly ok: true; readonly event: AnyGameEvent } | { readonly ok: false; readonly why: string };

const ROUND_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const isState = (v: unknown): v is RoundState => typeof v === 'string' && (ROUND_STATES as readonly string[]).includes(v);
const isMode = (v: unknown): v is DrawMode => typeof v === 'string' && (DRAW_MODES as readonly string[]).includes(v);
const isSource = (v: unknown): v is DrawSource => v === 'server' || v === 'keyed';
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
// Ascending cartela numbers 1..400, at least one (the 0015 win.detected payload).
const isCartelaList = (v: unknown): v is number[] =>
  Array.isArray(v) && v.length > 0 && v.every((n, i) => typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 400 && (i === 0 || n > (v[i - 1] as number)));
const CLAIM_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/; // physical_claim_checks id rule
// Plan v4 patternCells (0020): one list per cartela, each 4 to 25 card positions (0 to 24), strictly ascending.
const isPatternCells = (v: unknown, n: number): boolean => Array.isArray(v) && v.length === n
  && v.every((l) => Array.isArray(l) && l.length >= 4 && l.length <= 25 && l.every((x, i) => typeof x === 'number' && Number.isInteger(x) && x >= 0 && x <= 24 && (i === 0 || x > (l[i - 1] as number))));
const isCartela = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 400;
const isClaimResult = (v: unknown): v is ClaimResult => typeof v === 'string' && (CLAIM_RESULTS as readonly string[]).includes(v);

function parsePayload(text: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(text);
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function isEventAction(action: string): action is (typeof EVENT_AUDIT_ACTIONS)[number] {
  return (EVENT_AUDIT_ACTIONS as readonly string[]).includes(action);
}

// A record that is not an event action, or does not hold what its event needs, gives { ok: false } and is skipped by the hub.
export function mapAuditRow(row: AuditEventRow): MappedEvent {
  if (!Number.isSafeInteger(row.seq) || row.seq < 1) return { ok: false, why: 'seq' };
  if (!isEventAction(row.action)) return { ok: false, why: 'not_an_event' };
  if (typeof row.roundId !== 'string' || !ROUND_ID_RE.test(row.roundId)) return { ok: false, why: 'round_id' };
  if (!isCount(row.drawnCount) || !isCount(row.soldCount)) return { ok: false, why: 'counts' };
  const roundId = row.roundId;
  const p = parsePayload(row.payload);
  if (p === null) return { ok: false, why: 'payload' };
  const base = { id: row.seq, at: row.at } as const;

  if (row.action === 'draw.number') {
    const ball = p['ball'];
    const order = p['seq'];
    const source = p['source'];
    if (!isBall(ball) || !isSource(source) || typeof order !== 'number' || !Number.isSafeInteger(order) || order < 1) return { ok: false, why: 'draw_payload' };
    if (order !== row.drawnCount) return { ok: false, why: 'draw_count' }; // the record must be the round's draw number `order`
    return { ok: true, event: { ...base, type: 'draw.number', data: buildDrawNumber({ roundId, number: ball, order, source }) } };
  }

  if (row.action === 'sale.created') {
    if (row.soldCount < 1) return { ok: false, why: 'sold_count' };
    return { ok: true, event: { ...base, type: 'sales.changed', data: { roundId, soldCount: row.soldCount } } };
  }

  if (row.action === 'round.patterns.set') {
    const revision = p['revision'];
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) return { ok: false, why: 'patterns_payload' };
    if (p['roundId'] !== roundId) return { ok: false, why: 'patterns_round' }; // 0009 makes the payload name the record's round
    return { ok: true, event: { ...base, type: 'patterns.changed', data: { roundId, revision } } };
  }

  if (row.action === 'win.detected') {
    const order = p['seq'];
    const cartelas = p['cartelas'];
    if (p['to'] !== 'win_pending' || !isCartelaList(cartelas)) return { ok: false, why: 'win_payload' };
    if (order !== row.drawnCount || row.drawnCount < 1) return { ok: false, why: 'win_count' }; // the detecting draw is the round's last
    if (!isMode(row.drawMode)) return { ok: false, why: 'draw_mode' };
    return { ok: true, event: { ...base, type: 'win.detected', data: { roundId, state: 'win_pending', drawMode: row.drawMode, drawnCount: row.drawnCount, cartelas: [...cartelas] } } };
  }

  if (row.action === 'win.determined') {
    const cartelas = p['cartelas'];
    if (p['to'] !== 'won' || !isCartelaList(cartelas)) return { ok: false, why: 'win_payload' };
    if (!isMode(row.drawMode)) return { ok: false, why: 'draw_mode' };
    // D1: the patterns of each cartela, only when the wins read are exactly the cartelas of the record; otherwise none.
    const wins = row.wins;
    const same = wins !== undefined && wins.length === cartelas.length && wins.every((w, i) => w.cartela === cartelas[i]);
    const winnerPatterns = same ? checkWinnerPatterns(cartelas, wins.map((w) => w.patterns)) : null;
    // Plan v4: patternCells from the record itself (0020; a record from before 0020 has none); playerLabels only with every win read.
    const cells = isPatternCells(p['patternCells'], cartelas.length) ? (p['patternCells'] as number[][]).map((l) => [...l]) : null;
    const labels = same && wins.every((w) => typeof w.playerLabel === 'string') ? wins.map((w) => w.playerLabel as string) : null;
    return { ok: true, event: { ...base, type: 'win.determined', data: { roundId, state: 'won', drawMode: row.drawMode, drawnCount: row.drawnCount, cartelas: [...cartelas],
      ...(winnerPatterns === null ? {} : { winnerPatterns }), ...(cells === null ? {} : { patternCells: cells }), ...(labels === null ? {} : { playerLabels: labels }) } } };
  }

  if (row.action === 'claim.checked' || row.action === 'claim.duplicate') {
    const claimId = p['claimId'];
    const cartelaNumber = p['cartelaNumber'];
    const drawCount = p['drawCount'];
    if (typeof claimId !== 'string' || !CLAIM_ID_RE.test(claimId) || !isCartela(cartelaNumber)) return { ok: false, why: 'claim_payload' };
    if (drawCount !== row.drawnCount) return { ok: false, why: 'claim_count' }; // checked under the round lock: the round's draws so far
    if (row.action === 'claim.duplicate') return { ok: true, event: { ...base, type: 'claim.duplicate', data: { roundId, claimId, cartelaNumber, drawCount } } };
    const result = p['result'];
    if (!isClaimResult(result)) return { ok: false, why: 'claim_payload' };
    return { ok: true, event: { ...base, type: 'claim.checked', data: { roundId, claimId, cartelaNumber, drawCount, result } } };
  }

  if (!isMode(row.drawMode)) return { ok: false, why: 'draw_mode' };
  const state = row.action === 'round.created' ? 'selling' : p['to'];
  if (!isState(state)) return { ok: false, why: 'state' };
  const round: RoundPublic = { roundId, state, drawMode: row.drawMode, drawnCount: row.drawnCount };
  return { ok: true, event: { ...base, type: ROUND_EVENT_TYPE[row.action], data: round } as AnyGameEvent };
}
