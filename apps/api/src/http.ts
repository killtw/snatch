import { serveStatic } from '@hono/node-server/serve-static';
import { Hono, type Env } from 'hono';
import { compress } from 'hono/compress';

const viteAsset = /^\/assets\/[^/]+-[A-Za-z0-9_-]{8}\.[^/.]+$/;

export function createHttpApp<E extends Env>(api: Hono<E>, root: string) {
  const app = new Hono<E>();
  app.use(compress());
  app.route('/', api);
  const staticFile = serveStatic<E>({ root });
  app.get('*', async (c, next) => {
    const response = await staticFile(c, async () => { await next(); });
    if (!response) return;
    if (response.headers.get('Content-Type')?.startsWith('text/html')) {
      response.headers.set('Cache-Control', 'no-cache');
    } else if (viteAsset.test(c.req.path)) {
      response.headers.set('Cache-Control', 'public, max-age=31536000, immutable');
    }
    return response;
  });
  const index = serveStatic<E>({ root, path: 'index.html' });
  app.get('*', async (c, next) => {
    c.header('Vary', 'Accept', { append: true });
    if (!c.req.header('Accept')?.includes('text/html')) return next();
    const response = await index(c, async () => { await next(); });
    response?.headers.set('Cache-Control', 'no-cache');
    return response;
  });
  return app;
}
