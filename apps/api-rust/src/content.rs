use std::borrow::Cow;

use dom_query::{Document, Selection};
use htmd::{
    HtmlToMarkdown,
    options::{CodeBlockFence, NestingDepthLimit, Options},
};
use snatch_article::DOCUMENT_LIMIT;
use url::Url;

const MAX_DEPTH: usize = 80;

pub fn clean_html(source: &str, base: Option<&Url>) -> String {
    let base = base.cloned();
    let relative = if base.is_some() {
        ammonia::UrlRelative::PassThrough
    } else {
        ammonia::UrlRelative::Deny
    };
    let cleaned = ammonia::Builder::default()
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
        .url_relative(relative)
        .url_schemes(["http", "https"].into_iter().collect())
        .attribute_filter(move |_, attribute, value| {
            if matches!(attribute, "href" | "src") {
                if base.is_some() && crate::items::trim_text(value).is_empty() {
                    return None;
                }
                let url = crate::feed_fetch::http_url(value, base.as_ref())?;
                return Some(Cow::Owned(url.into()));
            }
            Some(Cow::Borrowed(value))
        })
        .set_tag_attribute_value("img", "referrerpolicy", "no-referrer")
        .link_rel(Some("noopener noreferrer"))
        .clean(source)
        .to_string();
    let fragment = Document::fragment(cleaned);
    fragment.select("img:not([src])").remove();
    fragment.html_root().inner_html().replace('\0', "")
}

pub fn to_markdown(html: &str) -> Option<String> {
    let fragment = Document::fragment(html);
    let mut table_cells = 0;
    for table in fragment.select("table").nodes() {
        let rows = Selection::from(*table).select("tr");
        let columns = rows
            .nodes()
            .iter()
            .map(|row| {
                row.children_it(false)
                    .filter(|cell| cell.is_element())
                    .count()
            })
            .max()
            .unwrap_or_default();
        // Markdown pads ragged tables with empty cells.
        table_cells += (rows.nodes().len() + 1) * columns;
        if table_cells > DOCUMENT_LIMIT / 4 {
            return None;
        }
    }
    let mut markdown = HtmlToMarkdown::builder()
        .options(Options {
            code_block_fence: CodeBlockFence::Tildes,
            bare_pre_as_code_block: true,
            pad_table_cells: false,
            nesting_depth_limit: NestingDepthLimit::Omit(MAX_DEPTH),
            ..Options::default()
        })
        .build()
        .convert(html)
        .ok()?;
    markdown.retain(|ch| ch != '\0');
    Some(markdown)
}
