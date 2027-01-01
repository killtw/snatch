use dom_smoothie::dom_query::{Document, NodeRef};
use html5ever::{QualName, local_name, ns, parse_document, parse_fragment, tendril::TendrilSink};

pub fn page_metadata(html: &str) -> (String, Vec<String>) {
    let document = parse_document(Document::default(), Default::default()).one(html);
    let head = document.select_single("html > head");
    let mut title = String::new();
    let mut alternate = Vec::new();
    if let Some(head) = head.nodes().first() {
        for node in head.children_it(false) {
            match node.node_name().as_deref() {
                Some("title") if title.is_empty() => title = text_title(node),
                Some("link") => {
                    let rel = node.attr_or("rel", "");
                    let kind = node.attr_or("type", "");
                    let kind = kind.split(';').next().unwrap_or_default();
                    if rel
                        .split(js_space)
                        .any(|rel| rel.eq_ignore_ascii_case("alternate"))
                        && ["application/rss+xml", "application/atom+xml"]
                            .iter()
                            .any(|value| kind.trim_matches(js_space).eq_ignore_ascii_case(value))
                        && let Some(href) = node.attr("href")
                    {
                        alternate.push(href.to_string());
                    }
                }
                _ => {}
            }
        }
    }
    (title, alternate)
}

pub fn feed_title(html: &str) -> String {
    let document = parse_fragment(
        Document::fragment_sink(),
        Default::default(),
        QualName::new(None, ns!(html), local_name!("template")),
        Vec::new(),
        true,
    )
    .one(html);
    text_title(document.root())
}

fn text_title(root: NodeRef<'_>) -> String {
    let mut text = String::new();
    let mut pending = vec![root];
    while let Some(node) = pending.pop() {
        if node.is_text() {
            text.push_str(&node.text());
        } else if !matches!(
            node.node_name().as_deref(),
            Some("script" | "style" | "template" | "iframe" | "object" | "noscript")
        ) {
            pending.extend(node.children_it(true));
        }
    }
    text.retain(|ch| ch != '\0');
    let title: String = text.trim_matches(js_space).chars().take(512).collect();
    title.trim_end_matches(js_space).to_owned()
}

fn js_space(ch: char) -> bool {
    (ch.is_whitespace() && ch != '') || ch == '﻿'
}
