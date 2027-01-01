import { createRequire } from 'node:module';
import { join } from 'node:path';

if (!process.send) throw new Error('Run scripts/benchmark.mjs to start benchmark services');

const [service] = process.argv.slice(2);

function serveUntilStopped(close) {
  let stopping = false;
  async function stop() {
    if (stopping) return;
    stopping = true;
    try {
      await close();
    } finally {
      if (process.connected) process.disconnect();
    }
  }
  process.once('disconnect', stop);
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

if (service === 'browser') {
  const require = createRequire(new URL('../packages/ingest/package.json', import.meta.url));
  const { chromium } = require('playwright-core');
  const server = await chromium.launchServer({
    host: '127.0.0.1', port: 0, timeout: 20_000, env: process.env,
    executablePath: process.env.SNATCH_TEST_CHROMIUM,
    args: [
      '--proxy-server=http://127.0.0.1:9',
      '--proxy-bypass-list=<-loopback>',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--disable-quic',
    ],
  });
  serveUntilStopped(() => server.close());
  server.once('close', () => {
    if (process.connected) process.disconnect();
  });
  process.send({ endpoint: server.wsEndpoint(), chromiumPid: server.process().pid });
} else if (service === 'app') {
  const require = createRequire(new URL('../apps/api/package.json', import.meta.url));
  const { serve } = require('@hono/node-server');
  const { ingest, transportBackend } = await import('../packages/ingest/dist/index.js');
  const { Database, migrate } = await import('../apps/api/dist/db.js');
  const { createApp } = await import('../apps/api/dist/app.js');
  const { createHttpApp } = await import('../apps/api/dist/http.js');
  const { startWorker } = await import('../apps/api/dist/worker.js');
  const { rssConcurrency, rssHostConcurrency } = await import('../apps/api/dist/feeds.js');
  const { feedParser } = await import('../apps/api/dist/feed-xml.js');
  const { extractOne } = await import('../apps/api/dist/books.js');
  const { cleanDeletedBook } = await import('../apps/api/dist/mcp-items.js');
  const { workAi } = await import('../apps/api/dist/ai.js');
  const { deliverOne } = await import('../apps/api/dist/outbound.js');

  const rss = rssConcurrency();
  const db = new Database(join(process.env.STORAGE_DIR, 'snatch.db'));
  await migrate(db);
  const app = createApp(db, { singleUser: false, allowSignup: true, autoLogin: false });
  const http = createHttpApp(app, join(process.env.STORAGE_DIR, 'web'));
  const server = serve({ fetch: http.fetch, hostname: '127.0.0.1', port: 0 }, ({ port }) => {
    process.env.PORT = String(port);
    process.send({ port, feedParser, transportBackend, rss, rssHostConcurrency });
  });
  const stopWorker = startWorker(db, ingest, {
    interactive: [() => extractOne(db), () => workAi(db), () => deliverOne(db)],
    maintenance: [() => cleanDeletedBook(db)],
    rss,
  });
  serveUntilStopped(async () => {
    await Promise.all([new Promise(resolve => server.close(resolve)), stopWorker()]);
    await db.end();
  });
} else {
  throw new Error('Expected app or browser');
}
