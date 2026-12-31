import { serve } from '@hono/node-server';
import { fileURLToPath } from 'node:url';
import { ingest } from '@snatch/ingest';
import { createApp } from './app.js';
import { seedAdmin } from './auth.js';
import { Database, migrate } from './db.js';
import { createHttpApp } from './http.js';
import { startWorker } from './worker.js';
import { createRustIngestionClaim } from './ingestion-rust.js';
import { createRustRssClaim } from './rss-rust.js';
import { createRustOutboundClaim } from './outbound-rust.js';
import { createRustAiQueue } from './ai-rust.js';
import { createRustEbookQueue } from './ebook-rust.js';
import { createNodeEbookQueue, type EbookQueue } from './ebook-jobs.js';
import { createRustBookCleanupQueue } from './book-cleanup-rust.js';
import { createNodeBookCleanupQueue, type BookCleanupQueue } from './book-cleanup-jobs.js';

import { rssConcurrency } from './feeds.js';
import { extractOne } from './books.js';
import { cleanDeletedBook } from './mcp-items.js';
import { workAi, type AiJobQueue } from './ai-jobs.js';
import { deliverOne, type ClaimOutbound } from './outbound-worker.js';

async function main() {
  const rss = rssConcurrency();
  const config = {
    singleUser: (process.env.SINGLE_USER_MODE ?? 'true') !== 'false',
    allowSignup: process.env.ALLOW_SIGNUP === 'true',
    autoLogin: process.env.AUTO_LOGIN_SINGLE_USER === 'true',
  };
  const db = new Database();
  let claimIngestion;
  let claimRss;
  let claimOutbound: ClaimOutbound | undefined;
  let aiQueue: AiJobQueue | undefined;
  let ebookQueue: EbookQueue;
  let bookCleanupQueue: BookCleanupQueue;
  try {
    ebookQueue = process.env.SNATCH_RUST_EBOOK_WORKER
      ? createRustEbookQueue(db, process.env.SNATCH_RUST_EBOOK_WORKER)
      : createNodeEbookQueue(db);
    bookCleanupQueue = process.env.SNATCH_RUST_BOOK_CLEANUP_WORKER
      ? createRustBookCleanupQueue(db, process.env.SNATCH_RUST_BOOK_CLEANUP_WORKER)
      : createNodeBookCleanupQueue(db);
    if (process.env.SNATCH_RUST_INGESTION_WORKER) {
      claimIngestion = createRustIngestionClaim(db, process.env.SNATCH_RUST_INGESTION_WORKER);
    }
    if (process.env.SNATCH_RUST_RSS_WORKER) {
      claimRss = createRustRssClaim(db, process.env.SNATCH_RUST_RSS_WORKER);
    }
    if (process.env.SNATCH_RUST_OUTBOUND_WORKER) {
      claimOutbound = createRustOutboundClaim(db, process.env.SNATCH_RUST_OUTBOUND_WORKER);
    }
    if (process.env.SNATCH_RUST_AI_WORKER) {
      aiQueue = createRustAiQueue(db, process.env.SNATCH_RUST_AI_WORKER);
    }
    await migrate(db, process.env.SNATCH_RUST_MIGRATIONS);
    if (config.singleUser) await seedAdmin(db, { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD });
  } catch (error) {
    await db.end();
    throw error;
  }

  const root = fileURLToPath(new URL('../../web/dist/', import.meta.url));
  const app = createHttpApp(createApp(db, config), root);

  const server = serve({ fetch: app.fetch, port: 3000 });
  const stopWorker = startWorker(db, ingest, {
    interactive: [() => extractOne(db, undefined, ebookQueue), () => workAi(db, aiQueue), () => deliverOne(db, claimOutbound)],
    maintenance: [() => cleanDeletedBook(db, bookCleanupQueue)],
    rss,
    claimIngestion,
    claimRss,
  });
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
