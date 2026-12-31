use snatch_article::feed_xml::{ParseError, parse_feed, parse_opml};

#[test]
fn reads_atom_with_inherited_bases_and_ordered_candidates() {
    let feed = parse_feed(
        br#"<atom:feed xmlns:atom="http://www.w3.org/2005/Atom" xml:base="../root/">
        <atom:title>Example &amp; Stuff</atom:title>
        <atom:entry xml:base="items/">
            <atom:id>urn:entry:one</atom:id><atom:link rel="self" href="ignore"/>
            <atom:link href="one"/><atom:link href="two"/>
            <atom:content src="missing"/><atom:summary>&lt;p&gt;summary&lt;/p&gt;</atom:summary>
            <atom:updated>second</atom:updated><atom:published>first</atom:published>
        </atom:entry>
        <entry><title>Ignored</title></entry>
    </atom:feed>"#,
    )
    .unwrap();
    assert_eq!(feed.title_html, "Example &amp; Stuff");
    assert_eq!(feed.entries.len(), 1);
    assert_eq!(feed.bases[0].value, "../root/");
    assert_eq!(feed.bases[1].parent, Some(0));
    let item = &feed.entries[0];
    assert_eq!(item.guid, "urn:entry:one");
    assert_eq!(item.links[0].value, "one");
    assert_eq!(item.links[1].value, "two");
    assert_eq!(item.links[0].base, Some(1));
    assert_eq!(item.content, "&lt;p&gt;summary&lt;/p&gt;");
    assert_eq!(item.dates, ["first", "second"]);
}

#[test]
fn reads_utf16_opml_in_document_order_and_rejects_limits() {
    let source = "\u{feff}<opml><body><outline><outline text='A' xmlUrl='https://example.invalid/a'/></outline>\
                  <outline text='B' xmlUrl='https://example.invalid/b'/></body></opml>";
    let bytes: Vec<u8> = source.encode_utf16().flat_map(u16::to_be_bytes).collect();
    let outlines = parse_opml(&bytes).unwrap();
    assert_eq!(
        outlines
            .iter()
            .map(|outline| outline.text.as_str())
            .collect::<Vec<_>>(),
        ["", "A", "B"]
    );
    assert_eq!(outlines[1].address, "https://example.invalid/a");
    assert_eq!(
        parse_opml(&bytes[..bytes.len() - 1]).unwrap_err(),
        ParseError::Encoding
    );
    assert_eq!(
        parse_opml(&vec![0; 512 * 1024 + 1]).unwrap_err(),
        ParseError::Size
    );
    assert_eq!(
        parse_feed(b"<!DOCTYPE rss><rss><channel/></rss>").unwrap_err(),
        ParseError::Doctype
    );
    let nested = format!(
        "<rss><channel>{}{}</channel></rss>",
        "<x>".repeat(47),
        "</x>".repeat(47)
    );
    assert_eq!(
        parse_feed(nested.as_bytes()).unwrap_err(),
        ParseError::Structure
    );
}
