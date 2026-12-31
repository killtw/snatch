use std::{borrow::Cow, io};

use dom_smoothie::{Config, Readability, ReadabilityError, dom_query::Document};
use htmd::{
    HtmlToMarkdown,
    options::{CodeBlockFence, NestingDepthLimit, Options},
};
use url::Url;

pub mod feed_html;
pub mod feed_xml;
pub mod transport;

#[cfg(all(feature = "node", not(test)))]
mod node;

pub const DOCUMENT_LIMIT: usize = 5 * 1024 * 1024;
const MAX_ELEMENTS: usize = 35_000;
const MAX_DEPTH: usize = 80;
const MIN_ARTICLE_CHARACTERS: usize = 200;

#[derive(Debug, Default)]
#[cfg_attr(feature = "node", napi_derive::napi(object))]
pub struct Article {
    pub title: String,
    pub content: Option<Content>,
}

#[derive(Debug)]
#[cfg_attr(feature = "node", napi_derive::napi(object))]
pub struct Content {
    pub html: String,
    pub markdown: String,
}

/// Extract an article from decoded HTML. Unreadable or oversized documents may return only a title.
pub fn extract_article(source: &str, url: &Url) -> io::Result<Article> {
    if source.len() > DOCUMENT_LIMIT {
        return Ok(Article::default());
    }
    let document = Document::from(source);
    let mut title = truncate_title(&document.select("title").text());
    let without_content = |title| {
        Ok(Article {
            title,
            content: None,
        })
    };
    if exceeds_depth(&document) {
        return without_content(title);
    }
    document.select("base").remove();
    let config = Config {
        max_elements_to_parse: MAX_ELEMENTS,
        ..Config::default()
    };
    let extracted = match Readability::with_document(document, None, Some(config))
        .and_then(Readability::extract)
    {
        Ok(extracted) => extracted,
        Err(ReadabilityError::GrabFailed | ReadabilityError::TooManyElements(..)) => {
            return without_content(title);
        }
        Err(error) => return Err(io::Error::other(error)),
    };
    let article_title = truncate_title(&extracted.metadata.title);
    if !article_title.is_empty() {
        title = article_title;
    }
    let raw = extracted.root().html();
    if raw.len() > DOCUMENT_LIMIT {
        return without_content(title);
    }
    let cleaned = clean_html(&raw, url);
    if cleaned.len() > DOCUMENT_LIMIT {
        return without_content(title);
    }
    let fragment = Document::fragment(cleaned);
    fragment.select("img:not([src])").remove();
    let text = fragment.root().text();
    let mut length = 0;
    for word in text.split_whitespace() {
        length += usize::from(length > 0) + word.encode_utf16().count();
        if length >= MIN_ARTICLE_CHARACTERS {
            break;
        }
    }
    if length < MIN_ARTICLE_CHARACTERS {
        return without_content(title);
    }
    let html = fragment.root().inner_html().to_string();
    if html.len() > DOCUMENT_LIMIT {
        return without_content(title);
    }
    if oversized_tables(&fragment) {
        return without_content(title);
    }
    let markdown = HtmlToMarkdown::builder()
        .options(Options {
            code_block_fence: CodeBlockFence::Tildes,
            bare_pre_as_code_block: true,
            pad_table_cells: false,
            nesting_depth_limit: NestingDepthLimit::Omit(MAX_DEPTH),
            ..Options::default()
        })
        .build()
        .convert(html.as_str())?;
    if markdown.len() > DOCUMENT_LIMIT {
        return without_content(title);
    }
    Ok(Article {
        title,
        content: Some(Content { html, markdown }),
    })
}

fn truncate_title(title: &str) -> String {
    String::from_utf16_lossy(&title.trim().encode_utf16().take(512).collect::<Vec<_>>())
}

fn exceeds_depth(document: &Document) -> bool {
    let mut pending = vec![(document.root(), 0)];
    while let Some((node, depth)) = pending.pop() {
        if depth > MAX_DEPTH {
            return true;
        }
        pending.extend(node.children_it(false).map(|child| (child, depth + 1)));
    }
    false
}

// Ragged tables can expand to rows × columns in Markdown.
fn oversized_tables(document: &Document) -> bool {
    let mut table_cells = 0;
    for table in document.select("table").nodes() {
        let rows = dom_smoothie::dom_query::Selection::from(*table).select("tr");
        let (row_count, columns) = rows.nodes().iter().fold((0, 0), |(count, max), row| {
            let cells = row
                .children_it(false)
                .filter(|child| child.is_element())
                .count();
            (count + 1, max.max(cells))
        });
        table_cells += (row_count + 1) * columns;
        if table_cells > DOCUMENT_LIMIT / 4 {
            return true;
        }
    }
    false
}

fn clean_html(source: &str, base: &Url) -> String {
    let base = base.clone();
    ammonia::Builder::default()
        .tags(
            "address article aside footer header h1 h2 h3 h4 h5 h6 hgroup main nav section
               blockquote dd div dl dt figcaption figure hr li menu ol p pre ul a abbr b bdi bdo
               br cite code data dfn em i kbd mark q rb rp rt rtc ruby s samp small span strong
               sub sup time u var wbr caption col colgroup table tbody td tfoot th thead tr img"
                .split_ascii_whitespace()
                .collect(),
        )
        .clean_content_tags(
            [
                "script", "style", "textarea", "option", "xmp", "iframe", "object", "svg", "math",
                "template",
            ]
            .into_iter()
            .collect(),
        )
        .generic_attributes(Default::default())
        .tag_attributes(
            [
                ("a", ["href"].into_iter().collect()),
                ("img", ["src", "alt"].into_iter().collect()),
                ("ol", ["start"].into_iter().collect()),
                ("td", ["colspan", "rowspan"].into_iter().collect()),
                ("th", ["colspan", "rowspan"].into_iter().collect()),
            ]
            .into_iter()
            .collect(),
        )
        .url_schemes(["http", "https"].into_iter().collect())
        .attribute_filter(move |_, attribute, value| {
            if matches!(attribute, "href" | "src") {
                let url = base.join(value).ok()?;
                if value.trim().is_empty()
                    || !matches!(url.scheme(), "http" | "https")
                    || !url.username().is_empty()
                    || url.password().is_some()
                {
                    return None;
                }
                return Some(Cow::Owned(url.into()));
            }
            Some(Cow::Borrowed(value))
        })
        .set_tag_attribute_value("img", "referrerpolicy", "no-referrer")
        .link_rel(Some("noopener noreferrer"))
        .clean(source)
        .to_string()
}
