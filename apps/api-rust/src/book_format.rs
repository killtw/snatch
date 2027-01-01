use std::{
    borrow::Cow,
    collections::HashMap,
    fs::File,
    io::{self, BufReader, Read, Seek},
    path::Path,
    process::Stdio,
    time::{Duration, Instant},
};

use dom_query::{Document as Html, NodeRef};
use flate2::bufread::DeflateDecoder;
use percent_encoding::{NON_ALPHANUMERIC, percent_decode_str, utf8_percent_encode};
use rawzip::{
    CompressionMethod, FileReader, RECOMMENDED_BUFFER_SIZE, ZipArchive, ZipArchiveEntryWayfinder,
    ZipFileHeaderRecord, extra_fields::ExtraFieldId,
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
const DC_NS: &str = "http://purl.org/dc/elements/1.1/";
const TEXT_LIMIT: usize = 500_000;
const COVER_LIMIT: u64 = 4 * MIB;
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
        return Ok(pdf_info(path.as_os_str(), Stdio::null())
            .await
            .map(|info| BookFormat::Pdf(info.pages)));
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

async fn poppler(
    command: &str,
    args: &[&std::ffi::OsStr],
    stdin: Stdio,
    limit: u64,
) -> Option<Vec<u8>> {
    async fn read_output(stream: impl AsyncRead + Unpin, limit: u64) -> io::Result<Vec<u8>> {
        let mut bytes = Vec::new();
        stream.take(limit + 1).read_to_end(&mut bytes).await?;
        if bytes.len() as u64 > limit {
            return Err(io::Error::other("Poppler output too large"));
        }
        Ok(bytes)
    }

    let executable = command;
    let mut command = if cfg!(target_os = "linux") {
        let mut command = Command::new("prlimit");
        command.args(["--as=1073741824", "--", executable]);
        command
    } else {
        Command::new(executable)
    };
    let mut child = command
        .args(args)
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap_or_default())
        .env("LC_ALL", "C")
        .stdin(stdin)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .ok()?;
    let stdout = child.stdout.take()?;
    let stderr = child.stderr.take()?;
    let (status, output, _) = timeout(Duration::from_secs(12), async {
        tokio::try_join!(
            child.wait(),
            read_output(stdout, limit),
            read_output(stderr, 64 * 1024)
        )
    })
    .await
    .ok()?
    .ok()?;
    status.success().then_some(output)
}

struct PdfInfo {
    pages: u32,
    title: Option<String>,
    author: Option<String>,
}

async fn pdf_info(path: &std::ffi::OsStr, stdin: Stdio) -> Option<PdfInfo> {
    let output = poppler(
        "pdfinfo",
        &["-enc".as_ref(), "UTF-8".as_ref(), path],
        stdin,
        64 * 1024,
    )
    .await?;
    let output = String::from_utf8_lossy(&output);
    let field = |key| {
        output
            .lines()
            .rev()
            .find_map(|line| line.strip_prefix(key))
            .map(|value| value.trim_start_matches([' ', '\t']))
    };
    let pages: u32 = field("Pages:")?.trim().parse().ok()?;
    (field("Encrypted:")? == "no" && (1..=100_000).contains(&pages)).then(|| PdfInfo {
        pages,
        title: field("Title:").and_then(metadata),
        author: field("Author:").and_then(metadata),
    })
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

type ZipEntries = HashMap<String, (ZipArchiveEntryWayfinder, CompressionMethod)>;

struct EpubArchive {
    archive: ZipArchive<FileReader>,
    files: ZipEntries,
}

impl EpubArchive {
    fn open(file: File) -> Option<Self> {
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

        Some(Self { archive, files })
    }

    fn read_entry(&self, name: &str, capture_limit: u64) -> Option<Vec<u8>> {
        let &(locator, method) = self.files.get(name)?;
        let entry = self.archive.get_entry(locator).ok()?;
        let size = locator.uncompressed_size_hint();
        if entry.compressed_data_range().1 > self.archive.directory_offset()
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
    }

    fn entry_size(&self, name: &str) -> Option<u64> {
        Some(self.files.get(name)?.0.uncompressed_size_hint())
    }

    fn package(&self) -> Option<EpubPackage> {
        let (_, method) = self.files.get("mimetype")?;
        if *method != CompressionMethod::STORE
            || self.read_entry("mimetype", EPUB_TYPE.len() as u64)? != EPUB_TYPE
        {
            return None;
        }
        let container = self.read_entry(CONTAINER_PATH, 64 * 1024)?;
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
        let package = self.read_entry(&package_path, MIB)?;
        let package = xml(&package, OPF_NS, "package")?;
        let mut manifest = Vec::new();
        let mut spine = Vec::new();
        let mut title = None;
        let mut author = None;
        let mut cover_id = None;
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
                        manifest.push((
                            id,
                            ManifestItem {
                                path,
                                mime: item.attribute("media-type"),
                                cover: item.attribute("properties").is_some_and(|value| {
                                    value
                                        .split_whitespace()
                                        .any(|property| property == "cover-image")
                                }),
                            },
                        ));
                    }
                }
            } else if section.has_tag_name((OPF_NS, "spine")) {
                spine.extend(
                    section
                        .children()
                        .filter(|node| node.has_tag_name((OPF_NS, "itemref")))
                        .filter_map(|node| node.attribute("idref")),
                );
            } else if section.has_tag_name((OPF_NS, "metadata")) {
                for node in section.children() {
                    if title.is_none() && node.has_tag_name((DC_NS, "title")) {
                        title = metadata(
                            &node
                                .descendants()
                                .filter(|node| node.is_text())
                                .filter_map(|node| node.text())
                                .collect::<String>(),
                        );
                    } else if author.is_none() && node.has_tag_name((DC_NS, "creator")) {
                        author = metadata(
                            &node
                                .descendants()
                                .filter(|node| node.is_text())
                                .filter_map(|node| node.text())
                                .collect::<String>(),
                        );
                    } else if node.has_tag_name((OPF_NS, "meta"))
                        && node.attribute("name") == Some("cover")
                    {
                        cover_id = node.attribute("content");
                    }
                }
            }
        }
        let by_id: HashMap<_, _> = manifest.iter().map(|(id, item)| (*id, item)).collect();
        let mut seen = std::collections::HashSet::new();
        let chapters: Vec<_> = spine
            .into_iter()
            .filter_map(|id| by_id.get(id))
            .filter(|item| {
                matches!(item.mime, Some("application/xhtml+xml" | "text/html"))
                    && self.files.contains_key(&item.path)
                    && seen.insert(&item.path)
            })
            .map(|item| item.path.clone())
            .collect();
        if chapters.is_empty() {
            return None;
        }
        let cover_path = manifest
            .iter()
            .find(|(_, item)| item.cover)
            .map(|(_, item)| item)
            .or_else(|| by_id.get(cover_id?).copied())
            .map(|item| item.path.clone());
        Some(EpubPackage {
            package_path,
            title,
            author,
            chapters,
            cover_path,
        })
    }
}

struct ManifestItem<'a> {
    path: String,
    mime: Option<&'a str>,
    cover: bool,
}

struct EpubPackage {
    package_path: String,
    title: Option<String>,
    author: Option<String>,
    chapters: Vec<String>,
    cover_path: Option<String>,
}

fn validate_epub(file: File) -> Option<()> {
    let archive = EpubArchive::open(file)?;
    let package = archive.package()?;
    for name in archive.files.keys().filter(|name| {
        !["mimetype", CONTAINER_PATH, &package.package_path].contains(&name.as_str())
    }) {
        archive.read_entry(name, 0)?;
    }
    Some(())
}

pub struct Cover {
    pub bytes: Vec<u8>,
    pub mime: &'static str,
}

impl Cover {
    fn raster(bytes: Vec<u8>) -> Option<Self> {
        let mime = match bytes.as_slice() {
            [137, 80, 78, 71, 13, 10, 26, 10, ..] => "image/png",
            [255, 216, 255, ..] => "image/jpeg",
            [b'G', b'I', b'F', b'8', b'7' | b'9', b'a', ..] => "image/gif",
            [
                b'R',
                b'I',
                b'F',
                b'F',
                _,
                _,
                _,
                _,
                b'W',
                b'E',
                b'B',
                b'P',
                ..,
            ] => "image/webp",
            _ => return None,
        };
        Some(Self { bytes, mime })
    }
}

pub struct ExtractedBook {
    pub title: Option<String>,
    pub author: Option<String>,
    pub text: String,
    pub cover: Option<Cover>,
}

fn limited_chars(text: &str, limit: usize) -> String {
    let mut units = 0;
    text.chars()
        .take_while(|ch| {
            units += ch.len_utf16();
            units <= limit
        })
        .collect()
}

fn metadata(text: &str) -> Option<String> {
    let text = limited_chars(
        &text
            .replace('\0', "")
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" "),
        512,
    );
    (!text.is_empty()).then_some(text)
}

pub async fn extract_pdf(mut file: File) -> Option<ExtractedBook> {
    let mut prefix = [0; 8];
    file.read_exact(&mut prefix).ok()?;
    if !matches!(
        &prefix,
        [b'%', b'P', b'D', b'F', b'-', b'1' | b'2', b'.', b'0'..=b'9']
    ) {
        return None;
    }
    let mut stdin = || {
        file.rewind().ok()?;
        Some(Stdio::from(file.try_clone().ok()?))
    };
    let info = pdf_info("-".as_ref(), stdin()?).await?;
    let text = pdf_filter(
        "pdftotext",
        &["-enc", "UTF-8", "-nopgbrk", "-", "-"],
        stdin()?,
        16 * MIB,
    )
    .await?;
    let cover = pdf_filter(
        "pdftoppm",
        &[
            "-f",
            "1",
            "-l",
            "1",
            "-singlefile",
            "-scale-to",
            "480",
            "-png",
            "-",
        ],
        stdin()?,
        COVER_LIMIT,
    )
    .await
    .and_then(Cover::raster);
    let text = String::from_utf8_lossy(&text).replace('\0', "");
    Some(ExtractedBook {
        title: info.title,
        author: info.author,
        text: limited_chars(text.trim(), TEXT_LIMIT),
        cover,
    })
}

async fn pdf_filter(command: &str, args: &[&str], stdin: Stdio, limit: u64) -> Option<Vec<u8>> {
    let args: Vec<_> = args.iter().map(|arg| std::ffi::OsStr::new(*arg)).collect();
    poppler(command, &args, stdin, limit).await
}

pub fn extract_epub(file: File) -> Option<ExtractedBook> {
    let deadline = Instant::now() + Duration::from_secs(30);
    let archive = EpubArchive::open(file)?;
    let package = archive.package()?;
    let mut text = String::new();
    let mut units = 0;
    let mut bytes = 0;
    for path in package.chapters {
        if Instant::now() >= deadline {
            return None;
        }
        let size = archive.entry_size(&path)?;
        if size == 0 || size > 2 * MIB {
            continue;
        }
        bytes += size;
        if bytes > 24 * MIB || units >= TEXT_LIMIT {
            break;
        }
        let chapter = archive.read_entry(&path, 2 * MIB)?;
        let chapter = chapter_text(&chapter, TEXT_LIMIT - units);
        units += chapter.encode_utf16().count() + 2;
        text.push_str(&chapter);
        text.push_str("\n\n");
    }
    let mut cover = None;
    if let Some(path) = package.cover_path
        && archive
            .entry_size(&path)
            .is_some_and(|size| (1..=COVER_LIMIT).contains(&size))
    {
        cover = Cover::raster(archive.read_entry(&path, COVER_LIMIT)?);
    }
    (Instant::now() < deadline).then(|| ExtractedBook {
        title: package.title,
        author: package.author,
        text: limited_chars(text.trim(), TEXT_LIMIT),
        cover,
    })
}

fn chapter_text(bytes: &[u8], limit: usize) -> String {
    enum Event<'a> {
        Node(NodeRef<'a>),
        Break,
    }
    let source = String::from_utf8_lossy(bytes);
    let doc = Html::from(source.as_ref());
    let mut pending = vec![Event::Node(doc.root())];
    let mut text = String::new();
    let mut units = 0;
    while units < limit
        && let Some(event) = pending.pop()
    {
        match event {
            Event::Break => {
                text.push('\n');
                units += 1;
            }
            Event::Node(node) if node.is_text() => {
                for ch in node.text().chars().filter(|&ch| ch != '\0') {
                    units += ch.len_utf16();
                    if units > limit {
                        break;
                    }
                    text.push(ch);
                }
            }
            Event::Node(node) => {
                let name = node.node_name();
                match name.as_deref() {
                    Some(
                        "head" | "script" | "style" | "svg" | "noscript" | "template" | "iframe"
                        | "object",
                    ) => continue,
                    Some(
                        "address" | "article" | "aside" | "blockquote" | "br" | "dd" | "div" | "dl"
                        | "dt" | "figcaption" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "hr"
                        | "li" | "ol" | "p" | "pre" | "section" | "td" | "th" | "tr" | "ul",
                    ) => {
                        text.push('\n');
                        units += 1;
                        pending.push(Event::Break);
                    }
                    _ => {}
                }
                pending.extend(node.children_it(true).map(Event::Node));
            }
        }
    }
    static WHITESPACE: std::sync::LazyLock<(regex::Regex, regex::Regex)> =
        std::sync::LazyLock::new(|| {
            (
                regex::Regex::new(r"[\t\r ]+").unwrap(),
                regex::Regex::new(r"\n\s*\n+").unwrap(),
            )
        });
    let (horizontal, vertical) = &*WHITESPACE;
    vertical
        .replace_all(&horizontal.replace_all(&text, " "), "\n\n")
        .trim()
        .to_owned()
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
