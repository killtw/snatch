import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream } from 'node:stream/web';

export type BookFile = { size: number; stream: ReadableStream<Uint8Array> };
export type BookIdentity = { tenantId: string; id: string };
export type BookAddress = BookIdentity & ({ variant: 'original' } | { variant: 'cover'; key?: string });

export interface StorageAdapter {
  get(address: BookAddress): Promise<BookFile | null>;
  put(address: BookAddress, file: BookFile): Promise<void>;
  remove(address: BookAddress): Promise<void>;
}

const bookDirectory = ({ tenantId, id }: BookIdentity) =>
  resolve(process.env.STORAGE_DIR || '/data', 'books', tenantId, id);

const objectPath = (address: BookAddress) =>
  resolve(bookDirectory(address), address.variant === 'cover' && address.key ? 'cover.' + address.key : address.variant);

export async function removeBookFiles(book: BookIdentity) {
  await rm(bookDirectory(book), { recursive: true, force: true });
}

export const bookStorage: StorageAdapter = {
  async get(address) {
    const path = objectPath(address);
    try {
      const { size } = await stat(path);
      return { size, stream: Readable.toWeb(createReadStream(path)) as ReadableStream<Uint8Array> };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  },
  async put(address, file) {
    const path = objectPath(address);
    const pending = path + '.' + randomUUID();
    const source = Readable.fromWeb(file.stream);
    try {
      if (address.variant === 'original') await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await pipeline(source, createWriteStream(pending, { flags: 'wx', mode: 0o600 }), { signal: AbortSignal.timeout(120_000) });
      await rename(pending, path);
    } finally {
      source.destroy();
      await rm(pending, { force: true }).catch(() => undefined);
    }
  },
  async remove(address) {
    await rm(objectPath(address), { force: true });
  },
};
