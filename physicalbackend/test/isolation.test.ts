import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COLLECTIONS } from '../src/db/collections.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SRC = join(ROOT, 'src');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : [];
  });
}
const files = walk(SRC).map((p) => ({ rel: relative(SRC, p).split(sep).join('/'), text: readFileSync(p, 'utf8') }));

function importsOf(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)) out.push(m[1]!);
  for (const m of text.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)) out.push(m[1]!);
  return out;
}

describe('database isolation', () => {
  test('every collection name starts with physical_', () => {
    for (const [k, v] of Object.entries(COLLECTIONS)) assert.match(v, /^physical_[a-z]+$/, k);
    assert.equal(new Set(Object.values(COLLECTIONS)).size, Object.keys(COLLECTIONS).length);
  });
  test('no model declares a collection outside COLLECTIONS', () => {
    for (const f of files.filter((x) => x.rel.startsWith('models/'))) {
      for (const m of f.text.matchAll(/collection:\s*([^,}\n]+)/g)) {
        assert.match(m[1]!.trim(), /^COLLECTIONS\.[a-z]+$/, `${f.rel}: ${m[1]}`);
      }
      assert.ok(!/mongoose\.model\([^)]*['"](User|RoundProfit|RoundState|TransactionLedger|UserBetHistory)['"]/.test(f.text), `${f.rel} registers an online model name`);
    }
  });
  test('only db/mongo.ts and models/* import mongoose', () => {
    for (const f of files) {
      const uses = importsOf(f.text).includes('mongoose');
      const allowed = f.rel === 'db/mongo.ts' || f.rel.startsWith('models/');
      assert.equal(uses && !allowed, false, `${f.rel} imports mongoose`);
    }
  });
  test('only db/postgres.ts imports the PostgreSQL driver', () => {
    for (const f of files) {
      const uses = importsOf(f.text).includes('pg');
      assert.equal(uses && f.rel !== 'db/postgres.ts', false, `${f.rel} imports pg`);
    }
  });
  test('every table a migration creates starts with physical_', () => {
    const sqlFiles = readdirSync(join(SRC, 'db', 'migrations')).filter((n) => n.endsWith('.sql'));
    assert.ok(sqlFiles.length > 0);
    for (const n of sqlFiles) {
      const text = readFileSync(join(SRC, 'db', 'migrations', n), 'utf8');
      for (const m of text.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_."]+)/gi)) {
        assert.match(m[1]!, /^physical_[a-z0-9_]+$/, `${n} creates ${m[1]}`);
      }
    }
  });
  test('migrations never drop or create a database, schema or role', () => {
    for (const n of readdirSync(join(SRC, 'db', 'migrations')).filter((x) => x.endsWith('.sql'))) {
      const text = readFileSync(join(SRC, 'db', 'migrations', n), 'utf8');
      assert.ok(!/\b(DROP|CREATE|ALTER)\s+(DATABASE|SCHEMA|ROLE|USER)\b/i.test(text), `${n} changes a database, schema or role`);
    }
  });
  test('no silent MongoDB fallback: nothing outside the Mongo files imports the Mongo modules', () => {
    for (const f of files) {
      if (f.rel === 'db/mongo.ts' || f.rel.startsWith('models/')) continue;
      for (const spec of importsOf(f.text)) {
        assert.ok(!/(^|\/)db\/mongo(\.ts)?$|(^|\/)models\/|^mongodb$/.test(spec), `${f.rel} imports ${spec}`);
      }
      assert.ok(!/MongoAuditStore|connectPhysicalMongo|PhysicalAuditModel/.test(f.text), `${f.rel} references a Mongo audit symbol`);
    }
  });
  test('no dual audit writes: the only AuditStore built at start-up is the PostgreSQL one', () => {
    const boot = files.find((x) => x.rel === 'db/bootPostgres.ts');
    assert.ok(boot);
    assert.equal((boot.text.match(/new PostgresAuditStore\(/g) ?? []).length, 1);
    assert.equal((boot.text.match(/new AuditLog\(/g) ?? []).length, 1);
    // Stage 4G: src/server.ts composes the server (src/index.ts only calls startServer).
    const server = files.find((x) => x.rel === 'server.ts');
    assert.ok(server);
    assert.ok(/\?\? bootPostgres\)\(cfg,/.test(server.text), 'server.ts must start PostgreSQL');
    for (const rel of ['index.ts', 'server.ts']) {
      const f = files.find((x) => x.rel === rel);
      assert.ok(f);
      assert.ok(!/new AuditLog\(|AuditStore/.test(f.text), `${rel} must not build a second audit log`);
    }
  });
});

describe('no connection to the online game or wallet', () => {
  test('no import from online packages, apps or wallet modules', () => {
    for (const f of files) {
      for (const spec of importsOf(f.text)) {
        assert.ok(!/@bingogame|wallet|bingo-game-engine|botbackend|\.\.\/\.\.\/\.\.\//i.test(spec), `${f.rel} imports ${spec}`);
      }
    }
  });
  test('no call to online wallet or internal endpoints', () => {
    for (const f of files) {
      assert.ok(!/\/internal\/wallet|\/internal\/bingo|WalletClient|signPayload/.test(f.text), `${f.rel} references the online wallet API`);
    }
  });
});

describe('secrets and Redis stay behind their guards', () => {
  test('process.env is read only in config.ts', () => {
    for (const f of files) {
      if (f.rel === 'config.ts') continue;
      assert.ok(!/process\.env/.test(f.text), `${f.rel} reads process.env`);
    }
  });
  test('console.* is used only in lib/log.ts', () => {
    for (const f of files) {
      if (f.rel === 'lib/log.ts') continue;
      assert.ok(!/\bconsole\./.test(f.text), `${f.rel} calls console`);
    }
  });
  test('only the adapter files import ioredis, so nothing bypasses the prefix wrapper', () => {
    for (const f of files) {
      const uses = importsOf(f.text).includes('ioredis');
      const allowed = ['lib/redisAdapter.ts', 'lib/bootRedis.ts', 'server.ts'].includes(f.rel);
      assert.equal(uses && !allowed, false, `${f.rel} imports ioredis`);
    }
  });
  test('no hardcoded credential-looking literals in src', () => {
    for (const f of files) {
      assert.ok(!/(secret|token|password|apikey)[A-Za-z_]*['"]?\s*[:=]\s*['"][A-Za-z0-9+/=_.-]{16,}['"]/i.test(f.text), `${f.rel} has a credential-looking literal`);
      assert.ok(!/mongodb(\+srv)?:\/\/[^'"\s]*:[^'"\s]*@/.test(f.text), `${f.rel} has a URI with credentials`);
      assert.ok(!/postgres(ql)?:\/\/[^'"\s]*:[^'"\s]*@/i.test(f.text), `${f.rel} has a PostgreSQL URI with credentials`);
    }
  });
});
