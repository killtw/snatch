declare module 'foliate-js/epub.js' {
  export class EPUB {
    constructor(loader: {
      loadText: (name: string) => Promise<string | null>;
      loadBlob: (name: string) => Promise<Blob | null>;
      getSize: (name: string) => number;
    });
    init(): Promise<this>;
    sections: { id: string; cfi: string; linear?: string }[];
    resolveCFI(cfi: string): { index: number; anchor: (doc: Document) => Range };
  }
}

declare module 'foliate-js/epubcfi.js' {
  export function fromRange(range: Range): string;
  export function joinIndir(...parts: string[]): string;
}

declare module 'foliate-js/vendor/zip.js' {
  interface Entry {
    filename: string;
    directory: boolean;
    uncompressedSize: number;
    getData<T>(writer: WritableStream<T> | { getData(): T | Promise<T> }, options: { useWebWorkers: boolean; useCompressionStream: boolean }): Promise<T>;
  }
  export class ZipReader {
    constructor(reader: BlobReader);
    getEntries(): Promise<Entry[]>;
  }
  export class BlobReader { constructor(blob: Blob); }
  export class TextWriter { getData(): string; }
  export class BlobWriter { constructor(type: string); getData(): Blob; }
}
