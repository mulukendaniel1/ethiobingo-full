// Read-only card deck tool (P5-B1, decision P-5): bun src/db/deckCli.ts show | show <deckId> | verify <deckId>
// Decks are created and activated only by the main admin through the dashboard routes (decision P-7, variant A). This tool only
// shows and verifies them: every read runs in one READ ONLY snapshot (src/db/readSnapshot.ts), so PostgreSQL refuses any write.
// It connects to PHYSICAL_DATABASE_URL (read by src/config.ts, as db:migrate does) and refuses a database whose name does not start
// with "physical". It never touches MongoDB or Redis and prints no credential.
//
//   show             every deck, newest first, and the active deck id
//   show <deckId>    one deck and how many cards and registrations it has
//   verify <deckId>  re-checks every stored card (layout, fingerprint) and the deck hash, in this code and in PostgreSQL
// Exit codes: 0 done (verify: the deck is intact), 1 verify found damage or the database failed, 2 usage or configuration error.
import { loadConfig } from '../config.ts';
import { DECK_SIZE, cardFingerprint, deckHash, isValidCells } from '../domain/cardDeck.ts';
import { log } from '../lib/log.ts';
import { PostgresDeckRepository, rowToDeck } from './deckRepository.ts';
import type { SqlPool, SqlQueryable } from './pgTypes.ts';
import { createPhysicalPool } from './postgres.ts';
import { readSnapshot } from './readSnapshot.ts';

export interface DeckCliIo {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

const USAGE = 'usage: bun src/db/deckCli.ts show | show <deckId> | verify <deckId>';

function deckIdArg(value: string | undefined): number | null {
  return value !== undefined && /^[1-9][0-9]{0,8}$/.test(value) ? Number(value) : null;
}

export interface VerifyReport {
  readonly deckId: number;
  readonly ok: boolean;
  readonly cardCount: number;
  readonly problems: readonly string[];
}

// Every check reads only. `q` is a read snapshot.
export async function verifyDeck(q: SqlQueryable, deckId: number): Promise<VerifyReport | null> {
  const deckRes = await q.query(
    'SELECT id, label, card_count, deck_hash, created_by, created_at, create_request_id, activated_at, activate_request_id, retired_at FROM physical_card_decks WHERE id = $1',
    [deckId],
  );
  const row = deckRes.rows[0];
  if (row === undefined) return null;
  const deck = rowToDeck(row);
  const problems: string[] = [];
  const cardsRes = await q.query('SELECT number, cells, fingerprint FROM physical_cards WHERE deck_id = $1 ORDER BY number', [deckId]);
  const cells: number[][] = [];
  const grids = new Set<string>();
  cardsRes.rows.forEach((r, k) => {
    const n = Number(r['number']);
    const c = Array.isArray(r['cells']) ? (r['cells'] as unknown[]).map(Number) : [];
    if (n !== k + 1) problems.push(`card ${k + 1} is missing or out of order (found ${n})`);
    if (!isValidCells(c)) problems.push(`card ${n}: the cells are not a valid card`);
    else if (cardFingerprint(deckId, n, c) !== String(r['fingerprint'])) problems.push(`card ${n}: the fingerprint does not match the cells`);
    if (grids.has(c.join(','))) problems.push(`card ${n}: the same grid as an earlier card`);
    grids.add(c.join(','));
    cells.push(c);
  });
  if (cells.length !== DECK_SIZE) problems.push(`the deck has ${cells.length} cards, not ${DECK_SIZE}`);
  if (deckHash(cells) !== deck.deckHash) problems.push('the deck hash computed here does not match the stored hash');
  const dbHash = await q.query('SELECT physical_deck_hash($1) AS h', [deckId]);
  if (String(dbHash.rows[0]?.['h']) !== deck.deckHash) problems.push('the deck hash computed by PostgreSQL does not match the stored hash');
  return { deckId, ok: problems.length === 0, cardCount: cells.length, problems };
}

// The tool without process handling, so tests can run it on a test pool.
export async function runDeckCli(args: readonly string[], pool: SqlPool, io: DeckCliIo): Promise<number> {
  const [cmd, arg, extra] = args;
  if (extra !== undefined || (cmd !== 'show' && cmd !== 'verify') || (cmd === 'verify' && arg === undefined)) {
    io.err(USAGE);
    return 2;
  }
  const deckId = arg === undefined ? null : deckIdArg(arg);
  if (arg !== undefined && deckId === null) {
    io.err('deck id must be a whole number from 1');
    return 2;
  }
  try {
    return await readSnapshot(pool, async (q) => {
      const repo = new PostgresDeckRepository(q);
      if (cmd === 'show' && deckId === null) {
        const decks = await repo.list();
        io.out(JSON.stringify({ activeDeckId: await repo.activeDeckId(), decks: decks.map((d) => ({ id: d.id, label: d.label, status: d.status, deckHash: d.deckHash, createdBy: d.createdBy, createdAt: d.createdAt, activatedAt: d.activatedAt, retiredAt: d.retiredAt })) }));
        return 0;
      }
      if (cmd === 'show') {
        const d = await repo.findById(deckId!);
        if (d === null) {
          io.err(`deck ${deckId} does not exist`);
          return 2;
        }
        const cards = await q.query('SELECT count(*)::int AS n FROM physical_cards WHERE deck_id = $1', [d.id]);
        io.out(JSON.stringify({ deck: { id: d.id, label: d.label, status: d.status, deckHash: d.deckHash, createdBy: d.createdBy, createdAt: d.createdAt, activatedAt: d.activatedAt, retiredAt: d.retiredAt }, cardCount: Number(cards.rows[0]?.['n']), registered: await repo.countRegistered(d.id) }));
        return 0;
      }
      const report = await verifyDeck(q, deckId!);
      if (report === null) {
        io.err(`deck ${deckId} does not exist`);
        return 2;
      }
      io.out(JSON.stringify(report));
      return report.ok ? 0 : 1;
    });
  } catch (err) {
    io.err(`database error: ${err instanceof Error ? err.name : 'unknown'}`);
    return 1;
  }
}

// The database name of a connection URL, refused unless it starts with "physical".
export function physicalDatabaseOf(url: string): string | null {
  try {
    const name = decodeURIComponent(new URL(url).pathname.replace(/^\//, ''));
    return /^physical[A-Za-z0-9_]*$/.test(name) ? name : null;
  } catch {
    return null;
  }
}

async function main(): Promise<number> {
  const url = loadConfig().databaseUrl;
  if (!url) {
    log.error('PHYSICAL_DATABASE_URL is not set.');
    return 2;
  }
  if (physicalDatabaseOf(url) === null) {
    log.error('refused: the database name must start with "physical".');
    return 2;
  }
  const pool = createPhysicalPool({ url, max: 1, applicationName: 'physicalbackend_deck_cli' });
  try {
    return await runDeckCli(process.argv.slice(2), pool, { out: (l) => void process.stdout.write(`${l}\n`), err: (l) => log.error(l) });
  } finally {
    await pool.end();
  }
}

if (/deckCli\.ts$/.test(process.argv[1] ?? '')) process.exit(await main());
