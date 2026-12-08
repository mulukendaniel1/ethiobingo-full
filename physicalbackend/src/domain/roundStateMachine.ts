// Round state machine. Pure functions, no I/O, no framework. The states and the allowed moves come from docs/physical-bingo/RULES.md
// ("Round states"): selling -> drawing <-> paused, drawing -> win_pending -> won -> settled, selling | drawing | paused -> cancelled,
// and win_pending -> cancelled (the rejection of a detected win).
// `settled` and `cancelled` are final. None of detect_win, declare_win, reject_win and settle is an operator command (see
// OPERATOR_COMMANDS): detect_win is made by the draw that completes a card (W1, RULES.md "Finding and declaring winners");
// declare_win and reject_win are the main admin's decision (W2); settle belongs to the money phase. A win_pending round takes no
// draw, pause, resume or ordinary cancel: it waits for the main admin.

export const ROUND_STATES = ['selling', 'drawing', 'paused', 'win_pending', 'won', 'settled', 'cancelled'] as const;
export type RoundState = (typeof ROUND_STATES)[number];

export const ROUND_COMMANDS = ['start', 'pause', 'resume', 'cancel', 'detect_win', 'declare_win', 'reject_win', 'settle'] as const;
export type RoundCommand = (typeof ROUND_COMMANDS)[number];

// The commands an operator can press on the dashboard. "End a round" before a win is `cancel`.
export const OPERATOR_COMMANDS: readonly RoundCommand[] = ['start', 'pause', 'resume', 'cancel'];

export const FINAL_STATES: readonly RoundState[] = ['settled', 'cancelled'];

const TRANSITIONS: Readonly<Record<RoundCommand, Readonly<Partial<Record<RoundState, RoundState>>>>> = {
  start: { selling: 'drawing' },
  pause: { drawing: 'paused' },
  resume: { paused: 'drawing' },
  cancel: { selling: 'cancelled', drawing: 'cancelled', paused: 'cancelled' },
  detect_win: { drawing: 'win_pending' },
  declare_win: { win_pending: 'won' },
  reject_win: { win_pending: 'cancelled' },
  settle: { won: 'settled' },
};

export interface TransitionContext {
  // Number of non-voided sales in the round. RULES.md: at least one sale is required before the first draw.
  readonly soldCount: number;
}

export type TransitionFailureCode = 'final_state' | 'invalid_transition' | 'no_sales';

export type TransitionResult =
  | { readonly ok: true; readonly from: RoundState; readonly command: RoundCommand; readonly to: RoundState; readonly closesSelling: boolean }
  | { readonly ok: false; readonly from: RoundState; readonly command: RoundCommand; readonly code: TransitionFailureCode; readonly message: string };

export function parseRoundState(value: unknown): RoundState | null {
  return typeof value === 'string' && (ROUND_STATES as readonly string[]).includes(value) ? (value as RoundState) : null;
}

export function parseRoundCommand(value: unknown): RoundCommand | null {
  return typeof value === 'string' && (ROUND_COMMANDS as readonly string[]).includes(value) ? (value as RoundCommand) : null;
}

export function isFinalState(state: RoundState): boolean {
  return FINAL_STATES.includes(state);
}

// Decides one move. It never changes anything. The caller must apply the result inside the same database transaction that
// checks the current state, so two operators cannot move the same round at the same time.
export function nextState(from: RoundState, command: RoundCommand, ctx: TransitionContext): TransitionResult {
  const to = TRANSITIONS[command][from];
  if (to === undefined) {
    if (isFinalState(from)) return { ok: false, from, command, code: 'final_state', message: `the round is ${from} and cannot change any more` };
    return { ok: false, from, command, code: 'invalid_transition', message: `cannot ${command} a round that is ${from}` };
  }
  if (command === 'start' && !(Number.isInteger(ctx.soldCount) && ctx.soldCount >= 1)) {
    return { ok: false, from, command, code: 'no_sales', message: 'at least one cartela must be sold before the round starts' };
  }
  return { ok: true, from, command, to, closesSelling: command === 'start' };
}

// The commands that would succeed right now. The dashboard uses this to enable or disable its buttons. The server still checks
// every request with nextState, so a stale button can never skip a rule.
export function allowedCommands(state: RoundState, ctx: TransitionContext, among: readonly RoundCommand[] = ROUND_COMMANDS): readonly RoundCommand[] {
  return among.filter((c) => nextState(state, c, ctx).ok);
}

export function canSell(state: RoundState): boolean {
  return state === 'selling';
}

// Draws are allowed only while the round is drawing. A paused round refuses draws, and so does a round with a win pending or won.
export function canDraw(state: RoundState): boolean {
  return state === 'drawing';
}
