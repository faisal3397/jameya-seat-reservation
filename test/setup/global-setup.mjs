// Jest global setup. Runs once before all test files.
//
// If DATABASE_URL is set, tests use that database (it must be a disposable
// database: tests truncate every table). Otherwise a throwaway PostgreSQL is
// started with the embedded-postgres package and DATABASE_URL is exported for
// the test files.
//
// PostgreSQL refuses to run as root. When the tests run as root (common in
// containers), embedded-postgres runs the server as a separate "postgres" OS
// user (createPostgresUser), creating it if it does not exist.
import { mkdtemp, chmod } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

export default async function globalSetup() {
  if (process.env.DATABASE_URL) {
    console.log('\nUsing DATABASE_URL from the environment for tests');
    return;
  }

  const { default: EmbeddedPostgres } = await import('embedded-postgres');
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

  // The data directory lives under a fresh temp dir. The temp dir must be
  // traversable by the "postgres" OS user when running as root.
  const baseDir = await mkdtemp(path.join(tmpdir(), 'jameya-test-pg-'));
  await chmod(baseDir, 0o755);
  const port = await findFreePort();

  const pg = new EmbeddedPostgres({
    databaseDir: path.join(baseDir, 'data'),
    port,
    user: 'postgres',
    password: 'postgres',
    persistent: false,
    createPostgresUser: isRoot,
    // Throwaway database: durability settings off for speed. Enough
    // connections for the concurrency tests.
    postgresFlags: [
      '-c', 'max_connections=200',
      '-c', 'fsync=off',
      '-c', 'synchronous_commit=off',
      '-c', 'full_page_writes=off',
    ],
    onLog: () => {},
    onError: (message) => console.error(message),
  });

  await pg.initialise();
  await pg.start();
  await pg.createDatabase('jameya_test');

  process.env.DATABASE_URL = `postgres://postgres:postgres@127.0.0.1:${port}/jameya_test`;
  globalThis.__EMBEDDED_PG__ = { pg, baseDir };
  console.log(`\nStarted embedded PostgreSQL on port ${port}`);
}
