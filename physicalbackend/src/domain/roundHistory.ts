// Round history validator (Stage 4G). Pure: no I/O, no framework. It rebuilds a round from its complete stored history and refuses
// any history that does not hold together. Used at boot before anything else runs (recovery, Stage 4G Checkpoints C and D).
//
// What it checks, in this order (the first failure is reported):
//   A. transitions, ordered by their explicit version (migration 0005), never by id: versions 1..N, the chain through the Stage 1
//      state machine, the round's state and version, the creation, start and end times, the cancel reason.
//   B. one audit record per transition, in the same order (audit seq): action, actor, exact payload. A pause has a reason only as
//      the recovery pause or the automatic pause (P5-E, plan §4.4).
//   C. draws, ordered by seq: count, sequence 1..n, range, uniqueness, source, no draws without a start.
//   E. the server ball order: present only for a started server drawn round, matching its commitment (verifyReveal), every drawn ball
//      following it, and the commitment published in round.started being the stored one. Manual-keyed rounds have no order at all.
//   C2. one draw.number audit record per draw, in the same order, with exactly {drawId, seq, ball, source}.
//   D. the merged audit stream (audit seq) replayed through the transitions: every draw happened while the round was drawing, and a
//      win detection (W1) names the draw just before it: the draw that completed the cards.
//
// A failure carries a code, where (round, transition, draw or audit) and a 1-based position. Never a ball, an order, a salt or a
// commitment: a position-based message must not reveal an undrawn ball.
import { BALL_COUNT, hasServerBallOrder, isBall, type DrawMode } from './draw.ts';
import { nextState, parseRoundCommand, parseRoundState, type RoundCommand, type RoundState } from './roundStateMachine.ts';

export const DAMAGE_CODES = [
  'transition_chain_broken',
  'state_mismatch',
  'version_mismatch',
  'timestamps_mismatch',
  'cancel_reason_mismatch',
  'audit_missing',
  'audit_extra',
  'audit_mismatch',
  'audit_order',
  'recovered_actor',
  'draw_sequence',
  'draw_duplicate',
  'draw_out_of_range',
  'draw_count',
  'draw_source',
  'draw_outside_drawing',
  'draws_without_start',
  'order_missing',
  'order_unexpected',
  'order_mismatch',
  'commitment_mismatch',
  'start_commitment_mismatch',
] as const;
export type DamageCode = (typeof DAMAGE_CODES)[number];
export type DamageAt = 'round' | 'transition' | 'draw' | 'audit';

// The audit actions each command may write. Mirrors physical_round_audit_actions() in migration 0002;
// test/pg.roundHistory.test.ts compares the two, and ROUND_AUDIT_ACTION in src/services/roundService.ts.
export const COMMAND_AUDIT_ACTIONS: Readonly<Record<RoundCommand | 'create', readonly string[]>> = {
  create: ['round.created'],
  start: ['round.started'],
  pause: ['round.paused', 'round.recovered'],
  resume: ['round.resumed'],
  cancel: ['round.cancelled'],
  detect_win: ['win.detected'],
  declare_win: ['win.determined'],
  reject_win: ['win.rejected'],
  settle: ['settlement.computed'],
};
export const ROUND_AUDIT_ACTIONS: ReadonlySet<string> = new Set(Object.values(COMMAND_AUDIT_ACTIONS).flat());
export const DRAW_AUDIT_ACTION = 'draw.number';
export const RECOVERED_ACTION = 'round.recovered';
export const RECOVERY_ACTOR = 'system';
export const RECOVERY_CAUSE = 'restart';
// The automatic pause (P5-E): round.paused by AUTO_DRAW_ACTOR, the cause as its transition reason and as payload `cause`.
export const AUTO_DRAW_ACTOR = 'system:autodraw';
export const AUTO_PAUSE_CAUSES = ['auto_heartbeat_lost', 'auto_late_tick', 'auto_slow_draw', 'auto_draw_failed'] as const;
export type AutoPauseCause = (typeof AUTO_PAUSE_CAUSES)[number];
export const isAutoPauseCause = (v: unknown): v is AutoPauseCause => typeof v === 'string' && (AUTO_PAUSE_CAUSES as readonly string[]).includes(v);

// Plain values read from the database. Times are exact (microseconds), as text, so equal times compare equal.
export interface HistoryRound {
  readonly id: string;
  readonly state: string;
  readonly drawMode: DrawMode;
  readonly version: number;
  readonly priceSantim: number;
  readonly winnersBp: number;
  readonly operatorBp: number;
  readonly playerLimit: number;
  readonly orderCommitment: string | null;
  readonly createdAt: string;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
  readonly cancelReason: string | null;
}

export interface HistoryTransition {
  readonly version: number;
  readonly fromState: string | null;
  readonly toState: string;
  readonly command: string;
  readonly actorId: string;
  readonly at: string;
  readonly reason: string | null;
}

export interface HistoryDraw {
  readonly id: string;
  readonly seq: number;
  readonly ball: number;
  readonly source: string;
  readonly drawnBy: string;
}

export interface HistoryAudit {
  readonly seq: number;
  readonly action: string;
  readonly actorId: string;
  readonly payload: unknown; // parsed JSON, or the raw text when it did not parse
}

// The sealed committed order (CommittedOrder in src/db/drawRepository.ts). It answers two questions and reveals nothing.
export interface SealedOrder {
  readonly commitment: string;
  matches(published: string | null): boolean;
  ballAfter(drawnCount: number): number | null;
}

export interface RoundHistory {
  readonly round: HistoryRound;
  readonly transitions: readonly HistoryTransition[]; // ordered by version
  readonly draws: readonly HistoryDraw[]; // ordered by seq
  readonly audits: readonly HistoryAudit[]; // this round's round and draw.number records, ordered by audit seq
  readonly order: SealedOrder | null | 'malformed';
}

export type HistoryCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: DamageCode; readonly at: DamageAt; readonly index: number | null };

const OK: HistoryCheck = { ok: true };
const fail = (code: DamageCode, at: DamageAt, index: number | null): HistoryCheck => ({ ok: false, code, at, index });

// The message for a damaged round: round id, code and position only.
export function describeDamage(roundId: string, check: HistoryCheck): string {
  if (check.ok) return `the history of round ${roundId} is intact`;
  const where = check.at === 'round' || check.index === null ? '' : ` at ${check.at} ${check.index}`;
  return `draw history of round ${roundId} is damaged: ${check.code}${where}`;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const sameKeys = (o: Record<string, unknown>, keys: readonly string[]) => {
  const have = Object.keys(o).sort();
  const want = [...keys].sort();
  return have.length === want.length && have.every((k, i) => k === want[i]);
};
const wholeIn = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;

export function validateRoundHistory(h: RoundHistory): HistoryCheck {
  const { round, transitions: ts, draws } = h;
  const server = hasServerBallOrder(round.drawMode);

  // ---------------------------------------------------------------- A. transitions by version
  if (ts.length === 0) return fail('transition_chain_broken', 'transition', 1);
  for (const [i, t] of ts.entries()) if (t.version !== i + 1) return fail('version_mismatch', 'transition', i + 1);
  const t0 = ts[0]!;
  if (t0.command !== 'create' || t0.fromState !== null || t0.toState !== 'selling') return fail('transition_chain_broken', 'transition', 1);
  for (let i = 1; i < ts.length; i += 1) {
    const t = ts[i]!;
    const prev = ts[i - 1]!;
    const from = parseRoundState(t.fromState);
    const command = parseRoundCommand(t.command);
    if (from === null || command === null || t.fromState !== prev.toState) return fail('transition_chain_broken', 'transition', i + 1);
    const move = nextState(from, command, { soldCount: 1 }); // sales are not part of the history check
    if (!move.ok || move.to !== t.toState) return fail('transition_chain_broken', 'transition', i + 1);
  }
  const last = ts[ts.length - 1]!;
  if (round.version !== ts.length) return fail('version_mismatch', 'round', null);
  if (parseRoundState(round.state) === null || round.state !== last.toState) return fail('state_mismatch', 'round', null);

  // Times: each one is now() of the transaction that wrote the move, so it equals that transition's time exactly.
  const start = ts.find((t) => t.command === 'start');
  const end = ts.find((t) => t.toState === 'won' || t.toState === 'cancelled');
  if (round.createdAt !== t0.at) return fail('timestamps_mismatch', 'transition', 1);
  if (round.startedAt !== (start?.at ?? null)) return fail('timestamps_mismatch', start ? 'transition' : 'round', start?.version ?? null);
  if (round.endedAt !== (end?.at ?? null)) return fail('timestamps_mismatch', end ? 'transition' : 'round', end?.version ?? null);

  const cancel = ts.find((t) => t.command === 'cancel' || t.command === 'reject_win'); // W2: a rejected win cancels with its reason
  if (round.cancelReason !== (cancel?.reason ?? null) || (cancel !== undefined && cancel.reason === null)) {
    return fail('cancel_reason_mismatch', cancel ? 'transition' : 'round', cancel?.version ?? null);
  }
  for (const t of ts) {
    if (t.reason !== null && t.command !== 'cancel' && t.command !== 'reject_win' && t.command !== 'pause') return fail('cancel_reason_mismatch', 'transition', t.version);
  }

  // ---------------------------------------------------------------- B. transition audits
  for (let i = 1; i < h.audits.length; i += 1) if (!(h.audits[i]!.seq > h.audits[i - 1]!.seq)) return fail('audit_order', 'audit', i + 1);
  const roundAudits = h.audits.filter((a) => ROUND_AUDIT_ACTIONS.has(a.action));
  const drawAudits = h.audits.filter((a) => a.action === DRAW_AUDIT_ACTION);
  if (roundAudits.length < ts.length) return fail('audit_missing', 'transition', roundAudits.length + 1);
  if (roundAudits.length > ts.length) return fail('audit_extra', 'audit', ts.length + 1);
  // The audit stream must list the moves in version order: create first, then strictly increasing payload versions.
  if (roundAudits[0]!.action !== 'round.created') return fail('audit_order', 'transition', 1);
  for (let k = 2; k < roundAudits.length; k += 1) {
    const a = roundAudits[k - 1]!.payload;
    const b = roundAudits[k]!.payload;
    if (isRecord(a) && isRecord(b) && wholeIn(a['version'], 1, 1e9) && wholeIn(b['version'], 1, 1e9) && !(b['version'] > a['version'])) {
      return fail('audit_order', 'transition', k + 1);
    }
  }
  for (const [k, t] of ts.entries()) {
    const a = roundAudits[k]!;
    const at = k + 1;
    if (!(COMMAND_AUDIT_ACTIONS[t.command as RoundCommand | 'create'] ?? []).includes(a.action)) return fail('audit_mismatch', 'transition', at);
    if (a.action === RECOVERED_ACTION && a.actorId !== RECOVERY_ACTOR) return fail('recovered_actor', 'transition', at);
    if (a.actorId !== t.actorId) return fail('audit_mismatch', 'transition', at);
    // A pause carries a reason exactly when it is the recovery pause or an automatic pause (P5-E): round.paused by AUTO_DRAW_ACTOR
    // (transition and audit actor, equal above) with a reason in AUTO_PAUSE_CAUSES. Its payload cause is checked with the payload.
    if (t.command === 'pause' && !pauseReasonMatches(a, t)) return fail('audit_mismatch', 'transition', at);
    if (!transitionPayloadMatches(a, t, round, server)) return fail('audit_mismatch', 'transition', at);
  }

  // ---------------------------------------------------------------- C. draws by seq
  if (draws.length > BALL_COUNT) return fail('draw_count', 'round', null);
  const seen = new Set<number>();
  const source = server ? 'server' : 'keyed';
  for (const [i, d] of draws.entries()) {
    if (d.seq !== i + 1) return fail('draw_sequence', 'draw', i + 1);
    if (!isBall(d.ball)) return fail('draw_out_of_range', 'draw', i + 1);
    if (seen.has(d.ball)) return fail('draw_duplicate', 'draw', i + 1);
    seen.add(d.ball);
    if (d.source !== source) return fail('draw_source', 'draw', i + 1);
  }
  if (draws.length > 0 && start === undefined) return fail('draws_without_start', 'round', null);

  // ---------------------------------------------------------------- E. the server ball order and its commitment
  if (h.order === 'malformed') return fail('order_mismatch', 'round', null);
  if (!server || start === undefined) {
    if (h.order !== null || round.orderCommitment !== null) return fail('order_unexpected', 'round', null);
  } else {
    if (h.order === null || round.orderCommitment === null) return fail('order_missing', 'round', null);
    if (!h.order.matches(round.orderCommitment)) return fail('commitment_mismatch', 'round', null);
    for (const [i, d] of draws.entries()) if (d.ball !== h.order.ballAfter(i)) return fail('order_mismatch', 'draw', i + 1);
    const started = roundAudits[start.version - 1]!.payload;
    if (!isRecord(started) || started['orderCommitment'] !== round.orderCommitment) return fail('start_commitment_mismatch', 'transition', start.version);
  }

  // ---------------------------------------------------------------- C2. draw audits
  if (drawAudits.length < draws.length) return fail('audit_missing', 'draw', drawAudits.length + 1);
  if (drawAudits.length > draws.length) return fail('audit_extra', 'audit', null);
  for (const [i, d] of draws.entries()) {
    const a = drawAudits[i]!;
    const p = a.payload;
    if (a.actorId !== d.drawnBy || !isRecord(p) || !sameKeys(p, ['drawId', 'seq', 'ball', 'source'])
        || p['drawId'] !== d.id || p['seq'] !== d.seq || p['ball'] !== d.ball || p['source'] !== d.source) {
      return fail('audit_mismatch', 'draw', i + 1);
    }
  }

  // ---------------------------------------------------------------- D. replay: draws only while drawing
  let state: RoundState | null = null;
  let moves = 0;
  let drawn = 0;
  for (const a of h.audits) {
    if (ROUND_AUDIT_ACTIONS.has(a.action)) {
      const t = ts[moves]!;
      if (a.action === RECOVERED_ACTION && (a.payload as Record<string, unknown>)['drawCount'] !== drawn) return fail('audit_mismatch', 'transition', t.version);
      if (t.command === 'detect_win') {
        const p = a.payload as Record<string, unknown>;
        const d = draws[drawn - 1];
        if (d === undefined || p['seq'] !== d.seq || p['drawId'] !== d.id || p['ball'] !== d.ball) return fail('audit_mismatch', 'transition', t.version);
      }
      state = t.toState as RoundState;
      moves += 1;
    } else if (a.action === DRAW_AUDIT_ACTION) {
      if (state !== 'drawing') return fail('draw_outside_drawing', 'draw', drawn + 1);
      drawn += 1;
    }
  }
  return OK;
}

function pauseReasonMatches(a: HistoryAudit, t: HistoryTransition): boolean {
  if (a.action === RECOVERED_ACTION) return t.reason !== null;
  if (t.actorId === AUTO_DRAW_ACTOR) return isAutoPauseCause(t.reason);
  return t.reason === null;
}

// The payload a transition's audit record must carry, exactly: RoundService.create and #move, the recovery pause, the automatic pause,
// and the win detection (W1): the move fields plus the completing draw and the candidate cartela numbers, ascending, never a name.
// W2: the rejection carries its reason; the confirmation carries the winning cartela numbers and the settlement figures (0016).
function transitionPayloadMatches(a: HistoryAudit, t: HistoryTransition, round: HistoryRound, server: boolean): boolean {
  const p = a.payload;
  if (!isRecord(p)) return false;
  if (t.command === 'create') {
    return sameKeys(p, ['drawMode', 'priceSantim', 'winnersBp', 'operatorBp', 'playerLimit'])
      && p['drawMode'] === round.drawMode && p['priceSantim'] === round.priceSantim && p['winnersBp'] === round.winnersBp
      && p['operatorBp'] === round.operatorBp && p['playerLimit'] === round.playerLimit;
  }
  const keys = ['command', 'from', 'to', 'version'];
  if (t.command === 'cancel' || t.command === 'reject_win') keys.push('reason');
  // W2: from 0016 a declaration records the winning cartelas and the settlement figures; a declaration made before 0016 (W1, no
  // such rows) has neither and stays valid. 0016's commit check makes every new one the W2 form.
  const w2Declare = t.command === 'declare_win' && ('cartelas' in p || 'settlement' in p);
  if (w2Declare) keys.push('cartelas', 'settlement');
  // Plan v4 (migration 0020): from 0020 a declaration also records patternCells; one made under 0016 to 0019 has none and stays valid.
  const cellsDeclare = w2Declare && 'patternCells' in p;
  if (cellsDeclare) keys.push('patternCells');
  if (t.command === 'start' && server) keys.push('orderCommitment');
  if (a.action === RECOVERED_ACTION) keys.push('cause', 'drawCount');
  if (t.command === 'detect_win') keys.push('drawId', 'seq', 'ball', 'cartelas');
  const auto = t.command === 'pause' && a.action !== RECOVERED_ACTION && t.reason !== null; // pauseReasonMatches: an automatic pause
  if (auto) keys.push('cause');
  if (!sameKeys(p, keys)) return false;
  if (p['command'] !== t.command || p['from'] !== t.fromState || p['to'] !== t.toState || p['version'] !== t.version) return false;
  if ((t.command === 'cancel' || t.command === 'reject_win') && p['reason'] !== t.reason) return false;
  if (w2Declare && !(isCartelaList(p['cartelas']) && isSettlement(p['settlement']))) return false;
  if (cellsDeclare && !isPatternCells(p['patternCells'], (p['cartelas'] as unknown[]).length)) return false;
  if (auto && p['cause'] !== t.reason) return false;
  if (a.action === RECOVERED_ACTION && (p['cause'] !== RECOVERY_CAUSE || !wholeIn(p['drawCount'], 0, BALL_COUNT))) return false;
  if (t.command === 'start' && server && typeof p['orderCommitment'] !== 'string') return false;
  if (t.command === 'detect_win' && !(typeof p['drawId'] === 'string' && wholeIn(p['seq'], 1, BALL_COUNT) && isBall(p['ball']) && isCartelaList(p['cartelas']))) return false;
  return true;
}

// One or more cartela numbers (1 to 400), strictly ascending.
function isCartelaList(v: unknown): boolean {
  return Array.isArray(v) && v.length > 0 && v.every((n, i) => wholeIn(n, 1, 400) && (i === 0 || (n as number) > (v[i - 1] as number)));
}

// Plan v4 patternCells: one list per cartela, each 4 to 25 card positions (0 to 24), strictly ascending.
function isPatternCells(v: unknown, cartelas: number): boolean {
  return Array.isArray(v) && v.length === cartelas && v.every((l) => Array.isArray(l) && l.length >= 4 && l.length <= 25
    && l.every((n, i) => wholeIn(n, 0, 24) && (i === 0 || (n as number) > (l[i - 1] as number))));
}

// W2: the settlement figures of win.determined (0016 physical_settlement_figures), whole santim, the invariant holding.
const SETTLEMENT_KEYS = ['poolSantim', 'operatorBp', 'operatorBaseSantim', 'winnersPoolSantim', 'winnerCount', 'perWinnerSantim', 'leftoverSantim', 'operatorFinalSantim'];
function isSettlement(v: unknown): boolean {
  if (!isRecord(v) || !sameKeys(v, SETTLEMENT_KEYS) || !SETTLEMENT_KEYS.every((k) => wholeIn(v[k], 0, Number.MAX_SAFE_INTEGER))) return false;
  const n = (k: string) => v[k] as number;
  return n('winnerCount') >= 1 && n('perWinnerSantim') * n('winnerCount') + n('operatorFinalSantim') === n('poolSantim');
}
