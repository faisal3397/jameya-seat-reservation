import { promises as fs } from 'fs';
import path from 'path';
import { Pool } from 'pg';

export const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');

// Arbitrary constant key for pg_advisory_lock, so two processes starting at the
// same time do not apply the same migration twice.
const MIGRATION_LOCK_KEY = 72310;

/**
 * Applies every migrations/*.sql file that has not been applied yet, in file
 * name order, each in its own transaction. Applied file names are recorded in
 * schema_migrations.
 */
export async function runMigrations(pool: Pool, directory = MIGRATIONS_DIR): Promise<string[]> {
  const client = await pool.connect();
  const applied: string[] = [];
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name        text PRIMARY KEY,
        applied_at  timestamptz NOT NULL DEFAULT now()
      )`);

    const done = await client.query<{ name: string }>('SELECT name FROM schema_migrations');
    const alreadyApplied = new Set(done.rows.map((row) => row.name));
    const files = (await fs.readdir(directory)).filter((file) => file.endsWith('.sql')).sort();

    for (const file of files) {
      if (alreadyApplied.has(file)) {
        continue;
      }
      const sql = await fs.readFile(path.join(directory, file), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
        await client.query('COMMIT');
        applied.push(file);
      } catch (error) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${file} failed: ${(error as Error).message}`);
      }
    }
  } finally {
    await client
      .query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY])
      .catch(() => undefined);
    client.release();
  }
  return applied;
}
