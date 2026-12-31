use std::{
    borrow::Cow,
    collections::{HashMap, HashSet},
    fmt,
};

use xmlparser::{ElementEnd, Token, Tokenizer};

pub const FEED_LIMIT: usize = 2 * 1024 * 1024;
const OPML_LIMIT: usize = 512 * 1024;
const ATOM: &str = "http://www.w3.org/2005/Atom";
const RSS1: &str = "http://purl.org/rss/1.0/";
const RDF: &str = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
const CONTENT: &str = "http://purl.org/rss/1.0/modules/content/";
const DC: &str = "http://purl.org/dc/elements/1.1/";
const XML: &str = "http://www.w3.org/XML/1998/namespace";
const XMLNS: &str = "http://www.w3.org/2000/xmlns/";

#[derive(Debug, PartialEq, Eq)]
pub enum ParseError {
    Size,
    Encoding,
    Xml,
    Doctype,
    Structure,
    MissingChannel,
    ExpectedFeed,
    ExpectedOpml,
    Outlines,
}

impl fmt::Display for ParseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Size => "XML exceeds size limit",
            Self::Encoding => "Invalid XML encoding",
            Self::Xml => "Invalid XML document",
            Self::Doctype => "DOCTYPE is not supported",
            Self::Structure => "XML structure exceeds limits",
            Self::MissingChannel => "RSS channel is missing",
            Self::ExpectedFeed => "Expected an RSS or Atom feed",
            Self::ExpectedOpml => "Expected an OPML document",
            Self::Outlines => "OPML contains too many outlines",
        })
    }
}

impl std::error::Error for ParseError {}

#[derive(Debug)]
#[cfg_attr(feature = "node", napi_derive::napi(object))]
pub struct Feed {
    pub title_html: String,
    pub links: Vec<Link>,
    pub bases: Vec<Base>,
    pub entries: Vec<Entry>,
}

#[derive(Debug)]
#[cfg_attr(feature = "node", napi_derive::napi(object))]
pub struct Base {
    pub value: String,
    pub parent: Option<u32>,
}

#[derive(Debug)]
#[cfg_attr(feature = "node", napi_derive::napi(object))]
pub struct Link {
    pub value: String,
    pub base: Option<u32>,
}

#[derive(Debug)]
#[cfg_attr(feature = "node", napi_derive::napi(object))]
pub struct Entry {
    pub guid: String,
    pub use_guid_as_url: bool,
    pub links: Vec<Link>,
    pub title: String,
    pub content: String,
    pub base: Option<u32>,
    pub dates: Vec<String>,
}

#[derive(Debug)]
#[cfg_attr(feature = "node", napi_derive::napi(object))]
pub struct Outline {
    pub address: String,
    pub title: String,
    pub text: String,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Name<'a> {
    prefix: &'a str,
    local: &'a str,
}

impl<'a> Name<'a> {
    fn new(prefix: &'a str, local: &'a str, source: &str) -> Result<Self, ParseError> {
        if prefix.is_empty() && source.starts_with(':') {
            return Err(ParseError::Xml);
        }
        Ok(Self { prefix, local })
    }
}

struct Element<'a> {
    name: Name<'a>,
    ns: usize,
    bindings: HashMap<&'a str, usize>,
    attrs: Vec<(Name<'a>, String)>,
    base: Option<u32>,
    children: Vec<Child<'a>>,
}

enum Child<'a> {
    Element(Element<'a>),
    Text(String),
}

impl Element<'_> {
    fn at(&self, prefix: &str, local: &str) -> &str {
        self.attrs
            .iter()
            .find(|(name, _)| *name == Name { prefix, local })
            .map_or("", |(_, value)| value)
    }

    fn attr(&self, name: &str) -> &str {
        self.at("", name)
    }

    fn elements<'a>(&'a self, name: &'a str, ns: usize) -> impl Iterator<Item = &'a Self> {
        self.children.iter().filter_map(move |child| match child {
            Child::Element(element) if element.name.local == name && element.ns == ns => {
                Some(element)
            }
            _ => None,
        })
    }

    fn first(&self, name: &str) -> Option<&Self> {
        self.children.iter().find_map(|child| match child {
            Child::Element(element) if element.name.local == name && element.ns == self.ns => {
                Some(element)
            }
            _ => None,
        })
    }

    fn write_text(&self, out: &mut String) {
        for child in &self.children {
            match child {
                Child::Text(text) => out.push_str(text),
                Child::Element(element) => element.write_text(out),
            }
        }
    }

    fn text(&self) -> String {
        let mut text = String::new();
        self.write_text(&mut text);
        text
    }

    fn write_markup(&self, out: &mut String) {
        for child in &self.children {
            match child {
                Child::Text(text) => escape(text, out),
                Child::Element(element) => {
                    out.push('<');
                    out.push_str(element.name.local);
                    for (name, value) in &element.attrs {
                        out.push(' ');
                        if !name.prefix.is_empty() {
                            out.push_str(name.prefix);
                            out.push(':');
                        }
                        out.push_str(name.local);
                        out.push_str("=\"");
                        escape(value, out);
                        out.push('"');
                    }
                    out.push('>');
                    element.write_markup(out);
                    out.push_str("</");
                    out.push_str(element.name.local);
                    out.push('>');
                }
            }
        }
    }

    fn body(&self, atom: bool) -> String {
        if atom && matches!(self.attr("type"), "" | "text") {
            let mut out = String::new();
            escape(&self.text(), &mut out);
            out
        } else if self
            .children
            .iter()
            .any(|child| matches!(child, Child::Element(_)))
        {
            let mut out = String::new();
            self.write_markup(&mut out);
            out
        } else {
            self.text()
        }
    }

    fn links(&self, atom: bool) -> Vec<Link> {
        self.elements("link", self.ns)
            .filter(|link| !atom || matches!(link.attr("rel"), "" | "alternate"))
            .map(|link| Link {
                value: if atom {
                    link.attr("href").to_owned()
                } else {
                    link.text()
                },
                base: link.base,
            })
            .collect()
    }
}

fn escape(text: &str, out: &mut String) {
    for ch in text.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(ch),
        }
    }
}

fn trim(value: &str) -> &str {
    value.trim_matches(|c| matches!(c, '\t'..='\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'))
}

fn decode(body: &[u8], limit: usize) -> Result<Cow<'_, str>, ParseError> {
    if body.len() > limit {
        return Err(ParseError::Size);
    }
    let endian = match body {
        [0xfe, 0xff, ..] => u16::from_be_bytes,
        [0xff, 0xfe, ..] => u16::from_le_bytes,
        _ => {
            return std::str::from_utf8(body.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(body))
                .map(Cow::Borrowed)
                .map_err(|_| ParseError::Encoding);
        }
    };
    let (units, remainder) = body[2..].as_chunks::<2>();
    if !remainder.is_empty() {
        return Err(ParseError::Encoding);
    }
    char::decode_utf16(units.iter().copied().map(endian))
        .collect::<Result<String, _>>()
        .map(Cow::Owned)
        .map_err(|_| ParseError::Encoding)
}

fn xml_space(ch: char) -> bool {
    matches!(ch, ' ' | '\t' | '\r' | '\n')
}

fn line_endings(text: &str, xml11: bool) -> Cow<'_, str> {
    if !text.contains('\r') && !(xml11 && text.contains(['\u{85}', '\u{2028}'])) {
        return Cow::Borrowed(text);
    }
    let mut normalized = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\r' {
            chars.next_if(|&next| next == '\n' || (xml11 && next == '\u{85}'));
            normalized.push('\n');
        } else if xml11 && matches!(ch, '\u{85}' | '\u{2028}') {
            normalized.push('\n');
        } else {
            normalized.push(ch);
        }
    }
    Cow::Owned(normalized)
}

fn expand(mut text: &str, attribute: bool, xml11: bool) -> Result<String, ParseError> {
    let mut out = String::with_capacity(text.len());
    let literal = |out: &mut String, value: &str| {
        if attribute {
            out.extend(value.chars().map(|c| if xml_space(c) { ' ' } else { c }));
        } else {
            out.push_str(value);
        }
    };
    while let Some((before, reference)) = text.split_once('&') {
        literal(&mut out, before);
        let (entity, after) = reference.split_once(';').ok_or(ParseError::Xml)?;
        let ch = match entity {
            "amp" => '&',
            "lt" => '<',
            "gt" => '>',
            "quot" => '"',
            "apos" => '\'',
            _ => {
                let digits = entity.strip_prefix('#').ok_or(ParseError::Xml)?;
                let (digits, radix) = digits.strip_prefix('x').map_or((digits, 10), |s| (s, 16));
                let digits = digits.trim_start_matches('0');
                if digits.is_empty() || !digits.chars().all(|ch| ch.is_digit(radix)) {
                    return Err(ParseError::Xml);
                }
                let ch = u32::from_str_radix(digits, radix)
                    .ok()
                    .and_then(char::from_u32)
                    .ok_or(ParseError::Xml)?;
                if matches!(ch, '\u{fffe}' | '\u{ffff}')
                    || ch == '\0'
                    || (!xml11 && ch < ' ' && !xml_space(ch))
                {
                    return Err(ParseError::Xml);
                }
                ch
            }
        };
        out.push(ch);
        text = after;
    }
    literal(&mut out, text);
    Ok(out)
}

fn declaration(text: &str) -> Cow<'_, str> {
    if text.starts_with("<?xml")
        && text
            .as_bytes()
            .get(5)
            .is_some_and(|&c| matches!(c, b'\t' | b'\r' | b'\n'))
    {
        let mut result = text.to_owned();
        result.replace_range(5..6, " ");
        Cow::Owned(result)
    } else {
        Cow::Borrowed(text)
    }
}

#[derive(Default)]
struct Namespaces(HashMap<String, usize>);

const NO_NS: usize = 0;
const XML_NS: usize = 1;
const XMLNS_NS: usize = 2;
const UNKNOWN_NS: usize = usize::MAX;

impl Namespaces {
    fn get(&self, uri: &str) -> usize {
        match uri {
            "" => NO_NS,
            XML => XML_NS,
            XMLNS => XMLNS_NS,
            _ => self.0.get(uri).copied().unwrap_or(UNKNOWN_NS),
        }
    }

    fn intern(&mut self, uri: &str) -> usize {
        let id = self.get(uri);
        if id != UNKNOWN_NS {
            return id;
        }
        let id = self.0.len() + 3;
        self.0.insert(uri.to_owned(), id);
        id
    }

    fn resolve(stack: &[Element<'_>], element: &Element<'_>, prefix: &str) -> Option<usize> {
        match prefix {
            "xml" => Some(XML_NS),
            "xmlns" => Some(XMLNS_NS),
            _ => std::iter::once(element)
                .chain(stack.iter().rev())
                .find_map(|element| element.bindings.get(prefix).copied()),
        }
    }

    fn qualify<'a>(
        &mut self,
        element: &mut Element<'a>,
        stack: &[Element<'a>],
        xml11: bool,
    ) -> Result<(), ParseError> {
        for (name, value) in &element.attrs {
            if name.prefix == "xmlns" || name.prefix.is_empty() && name.local == "xmlns" {
                let prefix = if name.prefix.is_empty() {
                    ""
                } else {
                    name.local
                };
                let uri = trim(value);
                if prefix == "xmlns"
                    || uri == XMLNS
                    || (prefix == "xml") != (uri == XML)
                    || (!xml11 && !prefix.is_empty() && uri.is_empty())
                {
                    return Err(ParseError::Xml);
                }
                element.bindings.insert(prefix, self.intern(uri));
            }
        }
        let mut seen = HashSet::new();
        for (name, _) in &element.attrs {
            let uri = if name.prefix.is_empty() {
                NO_NS
            } else {
                Self::resolve(stack, element, name.prefix).ok_or(ParseError::Xml)?
            };
            if !seen.insert((name.prefix.is_empty(), uri, name.local)) {
                return Err(ParseError::Xml);
            }
        }
        let prefix = element.name.prefix;
        let uri = Self::resolve(stack, element, prefix).unwrap_or(NO_NS);
        if prefix == "xmlns" || !prefix.is_empty() && uri == NO_NS {
            return Err(ParseError::Xml);
        }
        element.ns = uri;
        Ok(())
    }
}

fn count(nodes: &mut usize) -> Result<(), ParseError> {
    *nodes += 1;
    if *nodes > 40_000 {
        Err(ParseError::Structure)
    } else {
        Ok(())
    }
}

fn document(text: &str) -> Result<(Element<'_>, Vec<Base>, Namespaces), ParseError> {
    let mut stack: Vec<Element<'_>> = Vec::new();
    let mut pending = None;
    let mut root = None;
    let mut bases = Vec::new();
    let mut namespaces = Namespaces::default();
    let mut nodes = 0;
    let mut last_end = 0;
    let mut xml11 = false;
    for token in Tokenizer::from(text) {
        let token = token.map_err(|_| ParseError::Xml)?;
        let span = token.span();
        // The tokenizer skips whitespace outside the root. Saxes counts it after the first markup.
        if last_end != 0 && last_end < span.start() && stack.is_empty() && pending.is_none() {
            count(&mut nodes)?;
        }
        last_end = span.end();
        let complete = match token {
            Token::Declaration {
                version, encoding, ..
            } => {
                if version.len() < 3
                    || encoding.is_some_and(|label| {
                        !label
                            .as_bytes()
                            .first()
                            .is_some_and(u8::is_ascii_alphabetic)
                    })
                {
                    return Err(ParseError::Xml);
                }
                xml11 = version.as_str() != "1.0";
                continue;
            }
            Token::ElementStart {
                prefix,
                local,
                span,
            } => {
                count(&mut nodes)?;
                if stack.len() >= 48 {
                    return Err(ParseError::Structure);
                }
                pending = Some(Element {
                    name: Name::new(prefix.as_str(), local.as_str(), &span.as_str()[1..])?,
                    ns: NO_NS,
                    bindings: HashMap::new(),
                    attrs: Vec::new(),
                    base: stack.last().and_then(|element| element.base),
                    children: Vec::new(),
                });
                continue;
            }
            Token::Attribute {
                prefix,
                local,
                value,
                span,
            } => {
                let element = pending.as_mut().ok_or(ParseError::Xml)?;
                let name = Name::new(prefix.as_str(), local.as_str(), span.as_str())?;
                element
                    .attrs
                    .push((name, expand(value.as_str(), true, xml11)?));
                continue;
            }
            Token::ElementEnd {
                end: ElementEnd::Close(prefix, local),
                span,
            } => {
                let element = stack.pop().ok_or(ParseError::Xml)?;
                if element.name != Name::new(prefix.as_str(), local.as_str(), &span.as_str()[2..])?
                {
                    return Err(ParseError::Xml);
                }
                element
            }
            Token::ElementEnd { end, .. } => {
                let mut element = pending.take().ok_or(ParseError::Xml)?;
                namespaces.qualify(&mut element, &stack, xml11)?;
                let base = element.at("xml", "base");
                if !base.is_empty() {
                    let index = bases.len() as u32;
                    bases.push(Base {
                        value: base.to_owned(),
                        parent: element.base,
                    });
                    element.base = Some(index);
                }
                if end == ElementEnd::Open {
                    stack.push(element);
                    continue;
                }
                element
            }
            Token::Text { text } | Token::Cdata { text, .. } => {
                count(&mut nodes)?;
                let value = if matches!(token, Token::Cdata { .. }) {
                    text.as_str().to_owned()
                } else {
                    expand(text.as_str(), false, xml11)?
                };
                stack
                    .last_mut()
                    .ok_or(ParseError::Xml)?
                    .children
                    .push(Child::Text(value));
                continue;
            }
            Token::ProcessingInstruction { target, span, .. } => {
                let separator = text.as_bytes()[target.end()];
                if target.contains(':')
                    || target.as_str().eq_ignore_ascii_case("xml")
                    || (!xml_space(char::from(separator))
                        && &text[target.end()..span.end()] != "?>")
                {
                    return Err(ParseError::Xml);
                }
                continue;
            }
            Token::Comment { .. } => continue,
            _ => return Err(ParseError::Doctype),
        };
        if let Some(parent) = stack.last_mut() {
            parent.children.push(Child::Element(complete));
        } else if root.replace(complete).is_some() {
            return Err(ParseError::Xml);
        }
    }
    if pending.is_some() || !stack.is_empty() {
        return Err(ParseError::Xml);
    }
    if last_end < text.len() {
        count(&mut nodes)?;
    }
    Ok((root.ok_or(ParseError::Xml)?, bases, namespaces))
}

fn normalize(text: &str) -> Result<Cow<'_, str>, ParseError> {
    let text = declaration(text);
    let xml11 = matches!(Tokenizer::from(text.as_ref()).next(), Some(Ok(Token::Declaration { version, .. })) if version.as_str() != "1.0");
    if xml11 && text.contains(|ch| matches!(ch, '\u{7f}'..='\u{84}' | '\u{86}'..='\u{9f}')) {
        return Err(ParseError::Xml);
    }
    Ok(match line_endings(&text, xml11) {
        Cow::Owned(normalized) => Cow::Owned(normalized),
        Cow::Borrowed(_) => text,
    })
}

/// Parse the XML fields of an RSS or Atom feed. Links, dates and bases retain their source values.
pub fn parse_feed(body: &[u8]) -> Result<Feed, ParseError> {
    let decoded = decode(body, FEED_LIMIT)?;
    let source = normalize(&decoded)?;
    let (root, bases, ns) = document(&source)?;
    let (feed, parent, atom, item) = match (root.name.local, root.ns) {
        ("feed", uri) if uri == NO_NS || uri == ns.get(ATOM) => (&root, &root, true, "entry"),
        ("rss", NO_NS) => {
            let channel = root.first("channel").ok_or(ParseError::MissingChannel)?;
            (channel, channel, false, "item")
        }
        ("RDF", uri) if uri == ns.get(RDF) => {
            let channel = root
                .elements("channel", ns.get(RSS1))
                .next()
                .ok_or(ParseError::MissingChannel)?;
            (channel, &root, false, "item")
        }
        _ => return Err(ParseError::ExpectedFeed),
    };
    let entries = parent
        .elements(item, feed.ns)
        .take(250)
        .map(|node| entry(node, atom, &ns))
        .collect();
    Ok(Feed {
        title_html: feed
            .first("title")
            .map_or_else(String::new, |title| title.body(atom)),
        links: feed.links(atom),
        bases,
        entries,
    })
}

fn entry(node: &Element<'_>, atom: bool, ns: &Namespaces) -> Entry {
    let identifier = node.first(if atom { "id" } else { "guid" });
    let (primary_body, primary_ns, secondary_body) = if atom {
        ("content", node.ns, "summary")
    } else {
        ("encoded", ns.get(CONTENT), "description")
    };
    let content = node
        .elements(primary_body, primary_ns)
        .chain(node.elements(secondary_body, node.ns))
        .filter(|element| {
            !atom
                || element.attr("src").is_empty()
                    && matches!(element.attr("type"), "" | "text" | "html" | "xhtml")
        })
        .find_map(|element| {
            let value = element.body(atom);
            (!trim(&value).is_empty()).then_some((value, element.base))
        });
    let (content, base) = content.unwrap_or_else(|| (String::new(), node.base));
    let (primary_date, secondary_date, secondary_ns) = if atom {
        ("published", "updated", node.ns)
    } else {
        ("pubDate", "date", ns.get(DC))
    };
    let dates = node
        .elements(primary_date, node.ns)
        .chain(node.elements(secondary_date, secondary_ns))
        .map(Element::text)
        .collect();
    Entry {
        guid: identifier.map_or_else(String::new, Element::text),
        use_guid_as_url: !atom
            && !identifier.is_some_and(|id| id.attr("isPermaLink").eq_ignore_ascii_case("false")),
        title: node.first("title").map_or_else(String::new, Element::text),
        links: node.links(atom),
        content,
        base,
        dates,
    }
}

/// Parse OPML outlines in document order. URL and title normalization is left to the caller.
pub fn parse_opml(body: &[u8]) -> Result<Vec<Outline>, ParseError> {
    let decoded = decode(body, OPML_LIMIT)?;
    let source = normalize(&decoded)?;
    let (root, _, _) = document(&source)?;
    if root.name.local != "opml" || root.ns != NO_NS {
        return Err(ParseError::ExpectedOpml);
    }
    let body = root.first("body").ok_or(ParseError::ExpectedOpml)?;
    let mut outlines = Vec::new();
    read_outlines(body, &mut outlines)?;
    Ok(outlines)
}

fn read_outlines(parent: &Element<'_>, outlines: &mut Vec<Outline>) -> Result<(), ParseError> {
    for outline in parent.elements("outline", NO_NS) {
        if outlines.len() >= 500 {
            return Err(ParseError::Outlines);
        }
        outlines.push(Outline {
            address: outline.attr("xmlUrl").to_owned(),
            title: outline.attr("title").to_owned(),
            text: outline.attr("text").to_owned(),
        });
        read_outlines(outline, outlines)?;
    }
    Ok(())
}
