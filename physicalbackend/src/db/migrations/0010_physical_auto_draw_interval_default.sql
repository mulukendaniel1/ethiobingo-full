-- 0010_physical_auto_draw_interval_default.sql
-- The automatic draw interval used when no value was approved: 2000 ms (was 4000 ms in 0009). Owner decision, 2026-12-02.
--
-- Only the default changes. An approved auto_draw_interval_ms setting row is untouched and still wins, and a started round keeps
-- the interval it copied at its start (0009). The range stays 1000 to 60000 ms (0006, 0009).
-- CREATE OR REPLACE keeps the function's owner, its grants and the 0009 start trigger that calls it.
-- The only SQL copy of the default: test/pg.interval.test.ts compares it with SETTING_RULES.auto_draw_interval_ms.fallback and
-- AUTO_DRAW_INTERVAL_DEFAULT_MS (src/domain/settings.ts).
-- NEVER edit this file after it has been applied. Add a new migration instead.

CREATE OR REPLACE FUNCTION physical_auto_draw_interval_default() RETURNS integer
LANGUAGE sql IMMUTABLE AS $f$
  SELECT 2000
$f$;
