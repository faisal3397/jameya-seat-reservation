import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import { Pool, PoolClient, QueryResultRow } from 'pg';
import { APP_CONFIG, AppConfig } from '../config/app-config';

/**
 * Something that can run a query: the pool itself, or a client that is inside
 * a transaction. Repository-style helpers accept this so the same function can
 * run standalone or as part of a caller's transaction.
 */
export type Queryable = Pick<PoolClient, 'query'>;

/**
 * Thin wrapper around a pg Pool. It offers exactly two things: a single query,
 * and a unit of work in a transaction.
 */
@Injectable()
export class DatabaseService implements OnModuleDestroy {
  private readonly pool: Pool;

  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    if (!config.databaseUrl) {
      throw new Error('DATABASE_URL is not set');
    }
    this.pool = new Pool({ connectionString: config.databaseUrl, max: config.databasePoolMax });
  }

  async query<T extends QueryResultRow>(sql: string, params: unknown[] = []): Promise<T[]> {
    const result = await this.pool.query<T>(sql, params);
    return result.rows;
  }

  /**
   * Runs work inside BEGIN/COMMIT on one pooled connection and rolls back if
   * it throws. Keep the work short and never make a network call inside it:
   * row locks are held until COMMIT, and a slow remote call would hold them
   * for its whole duration.
   */
  async withTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  getPool(): Pool {
    return this.pool;
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool.end();
  }
}
