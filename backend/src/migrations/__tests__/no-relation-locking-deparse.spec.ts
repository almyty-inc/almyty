import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';

const MIGRATIONS = join(__dirname, '..');

/**
 * No migration deparses catalog rows with a function that opens the table.
 *
 * pg_get_constraintdef, pg_get_indexdef, pg_get_expr (with a relation),
 * pg_get_triggerdef and pg_get_viewdef build a deparse context by opening
 * the relation with AccessShareLock. Used in a WHERE clause they run on
 * every catalog row the scan reaches, tables in other schemas included.
 * A migration that already holds AccessExclusiveLock on its own table
 * then waits on the same table in another schema, held the same way by a
 * second migration run, and Postgres reports "deadlock detected". The DB
 * integration specs migrate one schema per spec in parallel Jest workers,
 * so this failed CI intermittently (HostedRunners1791000200000, which
 * matched the workspaces status CHECK by its text). Match constraints and
 * indexes by conrelid/conkey or indrelid/indkey instead.
 */
const LOCKING_DEPARSE = /\bpg_get_(constraintdef|indexdef|expr|triggerdef|viewdef|ruledef)\s*\(/;

const files = readdirSync(MIGRATIONS).filter((f) => /^\d{13}-.*\.ts$/.test(f));

describe('migrations do not deparse catalog rows', () => {
  it('finds the migrations (a guard reading an empty directory proves nothing)', () => {
    expect(files.length).toBeGreaterThan(50);
  });

  it('never call a pg_get_*def function that locks the relation it describes', () => {
    const offenders = files.filter((f) => LOCKING_DEPARSE.test(readFileSync(join(MIGRATIONS, f), 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('catches the call that deadlocked', () => {
    expect(LOCKING_DEPARSE.test(`AND pg_get_constraintdef(c.oid) LIKE '%status%'`)).toBe(true);
  });
});
