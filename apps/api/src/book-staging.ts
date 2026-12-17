import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream } from 'node:stream/web';
import type { BookFile } from './book-storage.js';

export class BookTooLarge extends Error {}

export function uploadLimit(): number {
  const mb = Number(process.env.MAX_UPLOAD_MB || 100);
  if (!Number.isInteger(mb) || mb <= 0 || mb > 1024) throw new Error('MAX_UPLOAD_MB must be an integer between 1 and 1024');
  return mb * 1024 * 1024;
}

export function streamFile(path: string, size: number): BookFile {
  return { size, stream: Readable.toWeb(createReadStream(path)) as ReadableStream<Uint8Array> };
}

export async function withStagedBook<T>(input: ReadableStream<Uint8Array> | Buffer, limit: number,
  run: (path: string, size: number) => Promise<T>, timeout = 120_000) {
  const temporary = await mkdtemp(join(tmpdir(), 'snatch-book-'));
  const path = join(temporary, 'original');
  let size = 0;
  try {
    const source = Buffer.isBuffer(input) ? Readable.from([input]) : Readable.fromWeb(input);
    await pipeline(source, async function* (chunks: AsyncIterable<Uint8Array>) {
      for await (const chunk of chunks) {
        size += chunk.length;
        if (size > limit) throw new BookTooLarge();
        yield chunk;
      }
    }, createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal: AbortSignal.timeout(timeout) });
    return await run(path, size);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
