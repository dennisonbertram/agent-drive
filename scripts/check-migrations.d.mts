export function checkMigrationSql(
  filename: string,
  sql: string,
  options?: { strictAdditive?: boolean },
): string[];
export function checkMigrationsDir(dir?: string, enforceFrom?: number): string[];
