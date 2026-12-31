use std::{
    borrow::Cow,
    collections::HashMap,
    fs::File,
    io::{self, BufReader, Read},
    path::Path,
    process::Stdio,
    time::Duration,
};

use flate2::bufread::DeflateDecoder;
use percent_encoding::{NON_ALPHANUMERIC, percent_decode_str, utf8_percent_encode};
use rawzip::{
    CompressionMethod, RECOMMENDED_BUFFER_SIZE, ZipArchive, ZipFileHeaderRecord,
    extra_fields::ExtraFieldId,
};
use roxmltree::{Document, ParsingOptions};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::Command,
    time::timeout,
};
use url::Url;

const MIB: u64 = 1024 * 1024;
const EPUB_TYPE: &[u8] = b"application/epub+zip";
const CONTAINER_PATH: &str = "META-INF/container.xml";
const CONTAINER_NS: &str = "urn:oasis:names:tc:opendocument:xmlns:container";
const OPF_NS: &str = "http://www.idpf.org/2007/opf";

pub enum BookFormat {
    Pdf(u32),
    Epub,
}

impl BookFormat {
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Pdf(_) => "pdf",
            Self::Epub => "epub",
        }
    }

    pub fn page_count(&self) -> Option<u32> {
        match self {
            Self::Pdf(pages) => Some(*pages),
            Self::Epub => None,
        }
    }
}

pub async fn validate(path: &Path) -> io::Result<Option<BookFormat>> {
    let mut prefix = [0; 8];
    let mut file = tokio::fs::File::open(path).await?;
    if let Err(error) = file.read_exact(&mut prefix).await {
        return if error.kind() == io::ErrorKind::UnexpectedEof {
            Ok(None)
        } else {
            Err(error)
        };
    }
    if matches!(
        &prefix,
        [b'%', b'P', b'D', b'F', b'-', b'1' | b'2', b'.', b'0'..=b'9']
    ) {
        return Ok(pdf_pages(path).await.map(BookFormat::Pdf));
    }
    if prefix.starts_with(b"PK\x03\x04") {
        let file = file.into_std().await;
        return tokio::task::spawn_blocking(move || {
            Ok(validate_epub(file).map(|()| BookFormat::Epub))
        })
        .await
        .map_err(io::Error::other)?;
    }
    Ok(None)
}

async fn pdf_pages(path: &Path) -> Option<u32> {
    const OUTPUT_LIMIT: u64 = 64 * 1024;

    async fn read_output(stream: impl AsyncRead + Unpin) -> io::Result<Vec<u8>> {
        let mut bytes = Vec::new();
        stream
            .take(OUTPUT_LIMIT + 1)
            .read_to_end(&mut bytes)
            .await?;
        if bytes.len() as u64 > OUTPUT_LIMIT {
            return Err(io::Error::other("pdfinfo output too large"));
        }
        Ok(bytes)
    }

    let mut command = if cfg!(target_os = "linux") {
        let mut command = Command::new("prlimit");
        command.args(["--as=1073741824", "--", "pdfinfo"]);
        command
    } else {
        Command::new("pdfinfo")
    };
    let mut child = command
        .args(["-enc", "UTF-8"])
        .arg(path)
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap_or_default())
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .ok()?;
    let stdout = child.stdout.take()?;
    let stderr = child.stderr.take()?;
    let (status, output, _) = timeout(Duration::from_secs(12), async {
        tokio::try_join!(child.wait(), read_output(stdout), read_output(stderr))
    })
    .await
    .ok()?
    .ok()?;
    if !status.success() {
        return None;
    }
    let output = String::from_utf8_lossy(&output);
    let field = |key| {
        output
            .lines()
            .rev()
            .find_map(|line| line.strip_prefix(key))
            .map(|value| value.trim_start_matches([' ', '\t']))
    };
    let pages: u32 = field("Pages:")?.trim().parse().ok()?;
    (field("Encrypted:")? == "no" && (1..=100_000).contains(&pages)).then_some(pages)
}

fn zip_name<'a>(entry: &'a ZipFileHeaderRecord<'_>) -> Option<Cow<'a, str>> {
    let raw = entry.file_path().as_bytes();
    let mut extra = entry.extra_fields();
    let mut unicode = None;
    for (id, data) in extra.by_ref() {
        if unicode.is_none()
            && id == ExtraFieldId::INFO_ZIP_UNICODE_PATH
            && let [1, a, b, c, d, name @ ..] = data
            && !name.is_empty()
            && u32::from_le_bytes([*a, *b, *c, *d]) == rawzip::crc32(raw)
        {
            unicode = Some(String::from_utf8_lossy(name));
        }
    }
    if !extra.remaining_bytes().is_empty() {
        return None;
    }
    if unicode.is_some() {
        return unicode;
    }
    if entry.flags().is_utf8() {
        return Some(String::from_utf8_lossy(raw));
    }
    Some(Cow::Owned(
        raw.iter()
            .map(|&byte| match byte {
                0..=31 => CP437_GRAPHICS[usize::from(byte)],
                127 => '\u{2302}',
                128.. => CP437[usize::from(byte - 128)],
                _ => char::from(byte),
            })
            .collect(),
    ))
}

fn valid_zip_path(name: &str) -> bool {
    !name.contains('\\')
        && !name.starts_with('/')
        && !matches!(name.as_bytes(), [b'a'..=b'z' | b'A'..=b'Z', b':', ..])
        && name.encode_utf16().count() <= 1024
        && !name.chars().any(char::is_control)
        && name
            .strip_suffix('/')
            .unwrap_or(name)
            .split('/')
            .all(|part| !matches!(part, "" | "." | ".."))
}

fn validate_epub(file: File) -> Option<()> {
    let mut buffer = vec![0; RECOMMENDED_BUFFER_SIZE];
    let archive = ZipArchive::from_file(file, &mut buffer).ok()?;
    let count = archive.entries_hint();
    if count > 2048 {
        return None;
    }
    let mut entries = archive.entries(&mut buffer);
    let mut files = HashMap::new();
    let mut total = 0;
    while let Some(entry) = entries.next_entry().ok()? {
        let name = zip_name(&entry)?;
        let size = entry.uncompressed_size_hint();
        let method = entry.compression_method();
        let mode = (entry.external_attributes() >> 16) & 0o170000;
        if files.len() as u64 >= count
            || !valid_zip_path(&name)
            || (name == "mimetype" && entry.local_header_offset() != 0)
            || size > 32 * MIB
            || entry.flags().is_encrypted()
            || entry.flags().has_strong_encryption()
            || !matches!(mode, 0 | 0o100000 | 0o040000)
            || !matches!(
                method,
                CompressionMethod::STORE | CompressionMethod::DEFLATE
            )
            || (method == CompressionMethod::STORE && entry.compressed_size_hint() != size)
        {
            return None;
        }
        total += size;
        if total > 256 * MIB
            || files
                .insert(name.into_owned(), (entry.wayfinder(), method))
                .is_some()
        {
            return None;
        }
    }
    if files.len() as u64 != count {
        return None;
    }

    let read_entry = |name: &str, capture_limit: u64| -> Option<Vec<u8>> {
        let &(locator, method) = files.get(name)?;
        let entry = archive.get_entry(locator).ok()?;
        let size = locator.uncompressed_size_hint();
        if entry.compressed_data_range().1 > archive.directory_offset()
            || (capture_limit != 0 && !(1..=capture_limit).contains(&size))
        {
            return None;
        }
        let reader = entry.reader();
        let mut reader: Box<dyn Read> = if method == CompressionMethod::STORE {
            Box::new(entry.verifying_reader(reader))
        } else {
            Box::new(entry.verifying_reader(DeflateDecoder::new(BufReader::new(reader))))
        };
        let mut output = Vec::new();
        let read = if capture_limit == 0 {
            io::copy(&mut reader, &mut io::sink()).ok()?
        } else {
            reader.read_to_end(&mut output).ok()? as u64
        };
        (read == size).then_some(output)
    };
    let (_, method) = files.get("mimetype")?;
    if *method != CompressionMethod::STORE
        || read_entry("mimetype", EPUB_TYPE.len() as u64)? != EPUB_TYPE
    {
        return None;
    }
    let container = read_entry(CONTAINER_PATH, 64 * 1024)?;
    let container = xml(&container, CONTAINER_NS, "container")?;
    let package_path = container
        .root_element()
        .children()
        .flat_map(|node| node.children())
        .filter(|node| {
            node.has_tag_name((CONTAINER_NS, "rootfile"))
                && node.attribute("media-type") == Some("application/oebps-package+xml")
        })
        .find_map(|node| internal_path(node.attribute("full-path")?, ""))?;
    let package = read_entry(&package_path, MIB)?;
    let package = xml(&package, OPF_NS, "package")?;
    let mut manifest = HashMap::new();
    let mut spine = Vec::new();
    for section in package.root_element().children() {
        if section.has_tag_name((OPF_NS, "manifest")) {
            for item in section
                .children()
                .filter(|node| node.has_tag_name((OPF_NS, "item")))
            {
                if let Some(id) = item.attribute("id").filter(|id| !id.is_empty())
                    && let Some(path) = item
                        .attribute("href")
                        .and_then(|href| internal_path(href, &package_path))
                {
                    manifest.insert(id, (path, item.attribute("media-type")));
                }
            }
        } else if section.has_tag_name((OPF_NS, "spine")) {
            spine.extend(
                section
                    .children()
                    .filter(|node| node.has_tag_name((OPF_NS, "itemref")))
                    .filter_map(|node| node.attribute("idref")),
            );
        }
    }
    if !spine.iter().any(|id| {
        manifest.get(id).is_some_and(|(path, mime)| {
            matches!(mime, Some("application/xhtml+xml" | "text/html")) && files.contains_key(path)
        })
    }) {
        return None;
    }
    for name in files
        .keys()
        .filter(|name| !["mimetype", CONTAINER_PATH, &package_path].contains(&name.as_str()))
    {
        read_entry(name, 0)?;
    }
    Some(())
}

fn xml<'a>(bytes: &'a [u8], namespace: &str, root: &str) -> Option<Document<'a>> {
    let source = std::str::from_utf8(bytes).ok()?;
    let doc = Document::parse_with_options(source, ParsingOptions::default()).ok()?;
    (doc.root_element().has_tag_name((namespace, root))
        && !doc
            .descendants()
            .filter(|node| node.is_element())
            .any(|node| node.ancestors().take(66).count() > 65))
    .then_some(doc)
}

pub fn decode_uri_component(value: &str) -> Option<Cow<'_, str>> {
    if value.as_bytes().split(|&byte| byte == b'%').skip(1)
        .any(|part| !matches!(part, [first, second, ..] if first.is_ascii_hexdigit() && second.is_ascii_hexdigit()))
    {
        return None;
    }
    percent_decode_str(value).decode_utf8().ok()
}

fn internal_path(href: &str, from: &str) -> Option<String> {
    let root = Url::parse("https://epub.invalid/").ok()?;
    let encoded = from
        .split('/')
        .map(|part| utf8_percent_encode(part, NON_ALPHANUMERIC).to_string())
        .collect::<Vec<_>>()
        .join("/");
    let target = root.join(&encoded).ok()?.join(href).ok()?;
    if href.is_empty()
        || target.origin() != root.origin()
        || matches!(href.as_bytes(), [b'/' | b'\\', b'/' | b'\\', ..])
        || href.split_once(':').is_some_and(|(scheme, _)| {
            matches!(scheme.as_bytes(), [first, rest @ ..] if first.is_ascii_alphabetic()
                && rest.iter().all(|byte| byte.is_ascii_alphanumeric() || b"+.-".contains(byte)))
        })
    {
        return None;
    }
    let mut parts = Vec::new();
    for part in target.path().strip_prefix('/')?.split('/') {
        let part = decode_uri_component(part)?;
        if part.is_empty() || part.contains(['/', '\\']) || part.chars().any(char::is_control) {
            return None;
        }
        parts.push(part);
    }
    Some(parts.join("/"))
}

const CP437_GRAPHICS: [char; 32] = [
    '\u{0}', '\u{263a}', '\u{263b}', '\u{2665}', '\u{2666}', '\u{2663}', '\u{2660}', '\u{2022}',
    '\u{25d8}', '\u{25cb}', '\u{25d9}', '\u{2642}', '\u{2640}', '\u{266a}', '\u{266b}', '\u{263c}',
    '\u{25ba}', '\u{25c4}', '\u{2195}', '\u{203c}', '\u{b6}', '\u{a7}', '\u{25ac}', '\u{21a8}',
    '\u{2191}', '\u{2193}', '\u{2192}', '\u{2190}', '\u{221f}', '\u{2194}', '\u{25b2}', '\u{25bc}',
];

const CP437: [char; 128] = [
    '\u{c7}', '\u{fc}', '\u{e9}', '\u{e2}', '\u{e4}', '\u{e0}', '\u{e5}', '\u{e7}', '\u{ea}',
    '\u{eb}', '\u{e8}', '\u{ef}', '\u{ee}', '\u{ec}', '\u{c4}', '\u{c5}', '\u{c9}', '\u{e6}',
    '\u{c6}', '\u{f4}', '\u{f6}', '\u{f2}', '\u{fb}', '\u{f9}', '\u{ff}', '\u{d6}', '\u{dc}',
    '\u{a2}', '\u{a3}', '\u{a5}', '\u{20a7}', '\u{192}', '\u{e1}', '\u{ed}', '\u{f3}', '\u{fa}',
    '\u{f1}', '\u{d1}', '\u{aa}', '\u{ba}', '\u{bf}', '\u{2310}', '\u{ac}', '\u{bd}', '\u{bc}',
    '\u{a1}', '\u{ab}', '\u{bb}', '\u{2591}', '\u{2592}', '\u{2593}', '\u{2502}', '\u{2524}',
    '\u{2561}', '\u{2562}', '\u{2556}', '\u{2555}', '\u{2563}', '\u{2551}', '\u{2557}', '\u{255d}',
    '\u{255c}', '\u{255b}', '\u{2510}', '\u{2514}', '\u{2534}', '\u{252c}', '\u{251c}', '\u{2500}',
    '\u{253c}', '\u{255e}', '\u{255f}', '\u{255a}', '\u{2554}', '\u{2569}', '\u{2566}', '\u{2560}',
    '\u{2550}', '\u{256c}', '\u{2567}', '\u{2568}', '\u{2564}', '\u{2565}', '\u{2559}', '\u{2558}',
    '\u{2552}', '\u{2553}', '\u{256b}', '\u{256a}', '\u{2518}', '\u{250c}', '\u{2588}', '\u{2584}',
    '\u{258c}', '\u{2590}', '\u{2580}', '\u{3b1}', '\u{df}', '\u{393}', '\u{3c0}', '\u{3a3}',
    '\u{3c3}', '\u{b5}', '\u{3c4}', '\u{3a6}', '\u{398}', '\u{3a9}', '\u{3b4}', '\u{221e}',
    '\u{3c6}', '\u{3b5}', '\u{2229}', '\u{2261}', '\u{b1}', '\u{2265}', '\u{2264}', '\u{2320}',
    '\u{2321}', '\u{f7}', '\u{2248}', '\u{b0}', '\u{2219}', '\u{b7}', '\u{221a}', '\u{207f}',
    '\u{b2}', '\u{25a0}', '\u{a0}',
];
