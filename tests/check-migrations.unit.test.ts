import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkMigrationsDir, checkMigrationSql } from '../scripts/check-migrations.mjs';

describe('check-migrations', () => {
  it('passes for additive migrations with SET LOCAL lock_timeout', () => {
    const sql = `
      SET LOCAL lock_timeout = '5s';
      ALTER TABLE "api_keys" ADD COLUMN "note" text;
      CREATE INDEX "api_keys_note_idx" ON "api_keys" ("note");
    `;
    expect(checkMigrationSql('0035_add_note.sql', sql)).toEqual([]);
  });

  it('rejects ALTER TABLE without lock_timeout', () => {
    const sql = `ALTER TABLE "api_keys" ADD COLUMN "note" text;`;
    const errors = checkMigrationSql('0035_missing_lock.sql', sql);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/lock_timeout/);
  });

  it('rejects destructive DDL unless explicitly acknowledged', () => {
    const sql = `
      SET LOCAL lock_timeout = '5s';
      ALTER TABLE "api_keys" DROP COLUMN "legacy";
    `;
    const errors = checkMigrationSql('0035_drop_col.sql', sql);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/DROP COLUMN/);

    const acked = `-- allow-destructive-migration: legacy column unused since v0.5\n${sql}`;
    expect(checkMigrationSql('0035_drop_col.sql', acked)).toEqual([]);
    expect(checkMigrationSql('0035_drop_col.sql', acked, { strictAdditive: true })).toHaveLength(1);
  });

  it('ignores DDL keywords inside SQL comments', () => {
    const sql = `
      -- Never DROP TABLE or TRUNCATE here; this only creates a new table.
      CREATE TABLE "example" ("id" uuid PRIMARY KEY);
    `;
    expect(checkMigrationSql('0035_comment_only.sql', sql)).toEqual([]);
  });

  it.each([
    'DELETE FROM "files";',
    'UPDATE "files" SET "path" = NULL;',
    'ALTER TABLE "files" RENAME COLUMN "path" TO "name";',
    'ALTER TABLE "files" ADD COLUMN "a" numeric(4,2), DROP CONSTRAINT "files_pk";',
    'ALTER TABLE "files" ADD COLUMN "a" text NOT NULL;',
    `ALTER TABLE "files" ADD COLUMN "a" text DEFAULT '--'; DELETE FROM "files";`,
    '-- note\rDELETE FROM files;',
    'DO $$ BEGIN DELETE FROM files; END $$;',
  ])('strict mode refuses %s', (statement) => {
    const sql = `SET LOCAL lock_timeout = '5s';\n${statement}`;
    expect(checkMigrationSql('0037_x.sql', sql, { strictAdditive: true })).toHaveLength(1);
  });

  it('strict mode accepts the additive 0036 migration', () => {
    const name = '0036_billing_alerts_leases_and_indexes.sql';
    const sql = readFileSync(join(__dirname, '../apps/web/drizzle', name), 'utf8');
    expect(checkMigrationSql(name, sql, { strictAdditive: true })).toEqual([]);
  });

  it('passes on the repository migrations directory', () => {
    expect(checkMigrationsDir()).toEqual([]);
  });
});
