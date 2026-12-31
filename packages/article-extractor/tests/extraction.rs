use snatch_article::{DOCUMENT_LIMIT, extract_article};
use url::Url;

#[test]
fn extracts_safe_article_content() {
    let url = Url::parse("https://example.invalid/news/report").unwrap();
    let source = format!(
        r#"
        <title>Field report</title><base href="https://ignored.invalid/">
        <article><p>{}</p>
        <p><a href="../map">Map</a> <a href="https://reader@filtered.invalid/">Filtered</a></p>
        <img src="/lake.png" alt="Lake" onerror="void(0)"><img src="data:image/png,invalid">
        <pre><code>~~~
&lt;sample&gt;</code></pre>
        <table><tr><th>Site</th><th>Count</th></tr><tr><td>Lake</td><td>12</td></tr></table>
        <script>discardScript</script><svg><text>discardSvg</text></svg></article>
    "#,
        "Observers counted migrating birds by the lake early in the morning. ".repeat(13)
    );
    let article = extract_article(&source, &url).unwrap();
    assert_eq!(article.title, "Field report");
    let content = article.content.unwrap();
    for expected in [
        "https://example.invalid/map",
        "https://example.invalid/lake.png",
        "no-referrer",
        "<table>",
    ] {
        assert!(content.html.contains(expected), "{}", content.html);
    }
    for expected in [
        "[Map](https://example.invalid/map)",
        "![Lake](https://example.invalid/lake.png)",
        "~~~~\n~~~\n<sample>\n~~~~",
        "| Site | Count |",
        "| Lake | 12 |",
    ] {
        assert!(content.markdown.contains(expected), "{}", content.markdown);
    }
    for excluded in [
        "ignored.invalid",
        "filtered.invalid",
        "onerror",
        "data:image",
        "discardScript",
        "discardSvg",
    ] {
        assert!(!content.html.contains(excluded));
        assert!(!content.markdown.contains(excluded));
    }
}

#[test]
fn bounds_input_structure_and_content() {
    let url = Url::parse("https://example.invalid/").unwrap();
    let large = "x".repeat(DOCUMENT_LIMIT + 1);
    assert!(extract_article(&large, &url).unwrap().content.is_none());
    let title = "湖".repeat(600);
    let text = "湖邊的候鳥飛過寧靜的水面。".repeat(40);
    for body in [
        "<p>Short</p>".to_string(),
        format!("{}<p>{text}</p>", "<span></span>".repeat(35_001)),
        format!(
            "{}<p>{text}</p>{}",
            "<div>".repeat(100),
            "</div>".repeat(100)
        ),
        format!(
            "<p>{text}</p><table><tr>{}</tr>{}</table>",
            "<th>A</th>".repeat(1_500),
            "<tr><td>B</td></tr>".repeat(1_500)
        ),
        format!("<p>{}</p>", "<".repeat(DOCUMENT_LIMIT / 2)),
        format!("<p>{}</p>", "*".repeat(DOCUMENT_LIMIT / 2 + 1)),
    ] {
        let article = extract_article(&format!("<title>{title}</title>{body}"), &url).unwrap();
        assert_eq!(article.title, "湖".repeat(512));
        assert!(
            article.content.is_none(),
            "accepted body of {} bytes",
            body.len()
        );
    }
}
