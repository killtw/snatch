import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { ingest } from '@snatch/ingest';
import { createApp } from './app.js';
import { seedAdmin } from './auth.js';
import { migrate } from './db.js';
import { startWorker } from './worker.js';

import { pollOne } from './feeds.js';
import { extractOne } from './books.js';
import { cleanDeletedBook } from './mcp-items.js';
import { workAi } from './ai.js';
import { deliverOne } from './outbound.js';

async function main() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('Set DATABASE_URL before starting Snatch');
  const config = {
    singleUser: (process.env.SINGLE_USER_MODE ?? 'true') !== 'false',
    allowSignup: process.env.ALLOW_SIGNUP === 'true',
    autoLogin: process.env.AUTO_LOGIN_SINGLE_USER === 'true',
  };
  const db = new pg.Pool({ connectionString });
  db.on('error', () => console.error('An idle PostgreSQL connection failed'));
  try {
    await migrate(db);
    if (config.singleUser) await seedAdmin(db, { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD });
  } catch (error) {
    await db.end();
    throw error;
  }

  const app = createApp(db, config);
  const root = fileURLToPath(new URL('../../web/dist/', import.meta.url));
  app.get('*', serveStatic({ root }));
  app.get('*', (c, next) => {
    if (!c.req.header('Accept')?.includes('text/html')) return next();
    return serveStatic({ root, path: 'index.html' })(c, next);
  });

  const server = serve({ fetch: app.fetch, port: 3000 });
  const stopWorker = startWorker(db, ingest, [() => pollOne(db), () => extractOne(db), () => cleanDeletedBook(db), () => workAi(db), () => deliverOne(db)]);
  let shutdownStarted = false;
  async function shutdown() {
    if (shutdownStarted) return;
    shutdownStarted = true;
    await Promise.all([new Promise<void>((resolve) => server.close(() => resolve())), stopWorker()]);
    await db.end();
  }
  process.once('SIGTERM', () => void shutdown());
  process.once('SIGINT', () => void shutdown());
  server.on('error', () => {
    console.error('Could not listen on port 3000');
    process.exitCode = 1;
    void shutdown();
  });
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Snatch API could not start');
  process.exitCode = 1;
});
