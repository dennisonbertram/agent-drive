import { readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const defaultDir = join(root, 'apps/web/drizzle');

// Enforce lock-timeout and destructive-DDL rules starting at migration 0034 so
// historical applied migrations remain untouched while all new migrations are guarded.
const ENFORCE_FROM_NUMBER = 34;

function stripSqlComments(sql) {
  return sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
}

export function checkMigrationSql(filename, sql, { strictAdditive = false } = {}) {
  const errors = [];
  const allowDestructive =
    !strictAdditive && /--\s*allow-destructive-migration\s*:\s*\S+/i.test(sql);
  const body = stripSqlComments(sql);

  const destructivePatterns = [
    { name: 'DROP TABLE', re: /\bDROP\s+TABLE\b/i },
    { name: 'DROP COLUMN', re: /\bDROP\s+COLUMN\b/i },
    { name: 'TRUNCATE', re: /\bTRUNCATE\b/i },
    { name: 'ALTER COLUMN TYPE', re: /\bALTER\s+COLUMN\b[\s\S]{0,80}\bTYPE\b/i },
  ];

  for (const { name, re } of destructivePatterns) {
    if (re.test(body) && !allowDestructive) {
      errors.push(
        `${filename}: destructive DDL (${name}) requires an explicit '-- allow-destructive-migration: <reason>' comment and human review.`,
      );
    }
  }

  const takesTableLock =
    /\bALTER\s+TABLE\b/i.test(body) ||
    /\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+(?!CONCURRENTLY\b)/i.test(body);
  const hasLockTimeout = /\bSET\s+(?:LOCAL\s+)?lock_timeout\s*=/i.test(body);

  if (takesTableLock && !hasLockTimeout) {
    errors.push(
      `${filename}: ALTER TABLE / non-concurrent CREATE INDEX must set a short lock_timeout (e.g. SET LOCAL lock_timeout = '5s';).`,
    );
  }

  return errors;
}

export function checkMigrationsDir(dir = defaultDir, enforceFrom = ENFORCE_FROM_NUMBER) {
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  const errors = [];
  for (const file of files) {
    const match = /^(\d+)_/.exec(file);
    const num = match ? Number.parseInt(match[1], 10) : Number.POSITIVE_INFINITY;
    if (num < enforceFrom) continue;
    const sql = readFileSync(join(dir, file), 'utf8');
    errors.push(...checkMigrationSql(file, sql));
  }
  return errors;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const rawArgs = process.argv.slice(2);
  const strictAdditive = rawArgs.includes('--strict-additive');
  const cliFiles = rawArgs.filter((arg) => arg !== '--strict-additive');
  const errors =
    cliFiles.length > 0
      ? cliFiles.flatMap((file) =>
          checkMigrationSql(basename(file), readFileSync(file, 'utf8'), { strictAdditive }),
        )
      : checkMigrationsDir();
  if (errors.length > 0) {
    for (const err of errors) console.error(err);
    process.exitCode = 1;
  } else {
    console.log('Migration safety check passed.');
  }
}
