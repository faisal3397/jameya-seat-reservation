// Stops the embedded PostgreSQL started by global-setup.mjs and removes its files.
import { rm } from 'node:fs/promises';

export default async function globalTeardown() {
  const embedded = globalThis.__EMBEDDED_PG__;
  if (!embedded) {
    return;
  }
  await embedded.pg.stop();
  await rm(embedded.baseDir, { recursive: true, force: true });
}
