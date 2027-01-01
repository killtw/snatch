import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { accessSync, constants } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';

const rustBinary = process.env.SNATCH_RUST_API_BINARY;
assert.ok(rustBinary && isAbsolute(rustBinary), 'Set SNATCH_RUST_API_BINARY to the absolute path of the built Rust API');
accessSync(rustBinary, constants.X_OK);

const timeout = 5_000;
export const writable = { SNATCH_RUST_API_DATABASE_WRITE: 'true' };
export const page = '<!doctype html><title>Snatch</title><main>' + 'Snatch '.repeat(300) + '</main>';

export async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'snatch-rust-api-'));
  const children = [];
  t.after(async () => {
    for (const { child } of children) child.kill('SIGKILL');
    try {
      await Promise.all(children.map(({ closed }) => closed));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  const root = join(dir, 'reader');
  const storage = join(dir, 'storage');
  await mkdir(root);
  await mkdir(storage);
  await writeFile(join(root, 'index.html'), page);
  const defaults = { SNATCH_RUST_API_PORT: '0', SNATCH_WEB_ROOT: root };

  function run(args, env, status) {
    const result = spawnSync(rustBinary, args, {
      cwd: dir, env: { ...defaults, ...env },
      encoding: 'utf8', timeout, killSignal: 'SIGKILL',
    });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stderr);
    return result.stderr;
  }

  async function start(env = {}) {
    const child = spawn(rustBinary, [], {
      cwd: dir, env: { ...defaults, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const closed = once(child, 'close');
    children.push({ child, closed });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const lines = createInterface({ input: child.stdout });
    try {
      const [line] = await Promise.race([
        once(lines, 'line', { signal: AbortSignal.any([t.signal, AbortSignal.timeout(timeout)]) }),
        closed.then(([code, signal]) => {
          throw new Error('Rust API exited before startup: ' + (code ?? signal) + '\n' + stderr);
        }),
      ]);
      const address = new URL(line.split(' ').at(-1));
      assert.equal(address.protocol, 'http:');
      assert.equal(address.hostname, env.SNATCH_RUST_API_HOST ?? '127.0.0.1');
      const port = Number(address.port);
      assert.ok(port > 0);
      return { child, closed, port };
    } finally {
      lines.close();
      child.stdout.resume();
    }
  }

  return { dir, root, storage, run, start };
}
