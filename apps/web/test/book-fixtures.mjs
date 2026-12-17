import { crc32, deflateRawSync } from 'node:zlib';

const cover = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aCpoAAAAASUVORK5CYII=', 'base64');
const zipFiles = new Map([
  ['mimetype', 'application/epub+zip'],
  ['META-INF/container.xml', '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles>' +
    '<rootfile full-path="content/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'],
  ['content/book.opf', '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">' +
    '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">' +
    '<dc:identifier id="id">urn:uuid:7636c10c-04bb-4f68-a64c-8df35657ca37</dc:identifier>' +
    '<dc:title>\u958b\u653e\u96fb\u5b50\u66f8</dc:title><dc:creator>\u767d\u5c71</dc:creator><dc:language>zh-Hant</dc:language>' +
    '<meta property="dcterms:modified">2020-01-01T00:00:00Z</meta></metadata><manifest>' +
    '<item id="cover" href="../cover.png" media-type="image/png" properties="cover-image"/>' +
    '<item id="c1" href="chapter%20one.xhtml" media-type="application/xhtml+xml" properties="nav"/>' +
    '</manifest><spine><itemref idref="c1"/></spine></package>'],
  ['content/chapter one.xhtml', '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">' +
    '<head><title>Chapter 1</title><link rel="stylesheet" href="/unexpected-css"/><style>p { color: red; }</style></head><body><nav epub:type="toc"><ol><li>' +
    '<a href="#chapter">First chapter</a></li></ol></nav><p id="chapter">\u53f0\u7063\u6d77\u5cb8<span>\u5c0e\u89bd</span></p>' +
    '<img alt="Cover artwork" src="../cover.png"/><img alt="Remote image" src="/unexpected-image"/><a href="/unexpected-navigation" target="_parent">External reference</a>' +
    '<p>' + 'Several words in a single long paragraph. '.repeat(1500) + '</p>' +
    '<p>Past the long paragraph</p><script>document.title = "Script ran"</script></body></html>'],
  ['cover.png', cover],
]);

export function epub(files = zipFiles) {
  const local = [];
  const central = [];
  let offset = 0;
  for (const [name, value] of files) {
    const filename = Buffer.from(name);
    const content = Buffer.from(value);
    const method = name === 'mimetype' ? 0 : 8;
    const data = method === 0 ? content : deflateRawSync(content);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x800, 6);
    header.writeUInt16LE(method, 8);
    header.writeUInt32LE(crc32(content), 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(content.length, 22);
    header.writeUInt16LE(filename.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50);
    entry.writeUInt16LE(20, 4);
    header.copy(entry, 6, 4);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, filename);
    local.push(header, filename, data);
    offset += header.length + filename.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(files.size, 8);
  end.writeUInt16LE(files.size, 10);
  end.writeUInt32LE(central.reduce((sum, object) => sum + object.length, 0), 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}

export function pdf() {
  // Explicit ToUnicode mapping makes the PDF fixture independent of its host's fonts.
  const unicode = '/CIDInit /ProcSet findresource begin 12 dict begin begincmap ' +
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def ' +
    '/CMapName /Adobe-Identity-UCS def /CMapType 2 def 1 begincodespacerange <00> <FF> endcodespacerange ' +
    '4 beginbfchar <41> <95B1> <42> <8B80> <43> <5668> <44> <6E2C> endbfchar ' +
    'endcmap CMapName currentdict /CMap defineresource pop end end';
  const stream = (body) => '<< /Length ' + body.length + ' >>\nstream\n' + body + '\nendstream';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /ToUnicode 7 0 R >>',
    stream('BT /F1 18 Tf 15 160 Td (ABCD) Tj ET'),
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>',
    stream(unicode),
    '<< /Title (PDF Test Book) /Author (Test Author) >>',
  ];
  let document = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = document.length;
    document += (index + 1) + ' 0 obj\n' + object + '\nendobj\n';
    return offset.toString().padStart(10, '0') + ' 00000 n \n';
  });
  const xref = document.length;
  document += 'xref\n0 9\n0000000000 65535 f \n' + offsets.join('') +
    'trailer\n<< /Size 9 /Root 1 0 R /Info 8 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
  return Buffer.from(document);
}
